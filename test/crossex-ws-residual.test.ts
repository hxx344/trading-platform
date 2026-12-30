import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { D } from '../src/crossex/guards.ts';
import { LIVE_REREAD_MAX } from '../src/crossex/types.ts';
import { type Row, type Sim, exchange, usdcCash, usdcDebt, poolRows } from './crossex-ws-fixture.ts';

async function closeGap(f: Sim, restore = true, beforeClose?: () => void) {
  await f.start({ qty: '20', slice: '20' });
  await f.service.tick();
  assert.equal(f.ledger().job!.status, 'completed', f.ledger().job!.message);
  f.flags.gateMinNotional = '1';
  const id = await f.start({ action: 'close', qty: '20', slice: '10' }, restore);
  f.flags.onIoc = o => {
    f.fill(o, '9.8');
    f.cancel(o);
    f.flags.denied = 'IOC';
  };
  beforeClose?.();
  await f.service.tick();
  f.flags.denied = '';
  f.flags.onIoc = o => f.fill(o, o.qty);
  const { job, owned } = f.ledger();
  assert.equal(job!.status, 'review', job!.message);
  assert.deepEqual(owned, { GATE: '10', BINANCE: '-10.2', OKX: '0' });
  assert.equal(job!.done, '9.8');
  const attempts: Row[] = [];
  f.hooks.restPlace = order => {
    attempts.push(order);
    if (order.text.startsWith('koru-br-')) return Response.json({ label: 'TRADE_ORDER_AMOUNT_MIN_ERROR' }, { status: 422 });
  };
  return { id, attempts };
}

test('CX-KORU-TRUNCATED 补空、回补和只减的截断列表只可否决，重启不可绕过异号', async t => {
  for (const path of ['补空前', '回补前', '补空后首仓', '补空后原仓', '只减后原仓']) {
    const scenes = ['同仓', '异号'];
    if (path === '补空前') scenes.push('挂单截断异号', '单字段异号', '单字段同号', '缺行', '其他户', '其他合约');
    for (const scene of scenes) await t.test(path + scene, async t => {
      t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
      const f = await exchange(t);
      const post = path.includes('后'), restore = path === '回补前';
      let attempts: Row[] = [];
      if (restore) attempts = (await closeGap(f, true)).attempts;
      else if (path === '只减后原仓') {
        await closeGap(f, false);
        f.hooks.restPlace = () => undefined;
      } else await enterAutoRepair(f);
      const initial = f.orders.length;
      let injected = 0;
      if (scene === '挂单截断异号') f.hooks.openHeaders = { 'x-pagination-total': '1' };
      f.hooks.beforePositions = async () => {
        if ((restore && !attempts.length) || (post && f.orders.length === initial)) return;
        const target = path === '补空后首仓' ? 'BINANCE' : 'GATE';
        const row: Row = f.position(scene === '其他合约' ? 'OKX' : target);
        if (target === 'BINANCE') row.create_time = f.orders.at(-1)!.update_time;
        if (scene.endsWith('异号') || scene.startsWith('其他')) row.position_id = '9521';
        if (scene === '其他户') row.user_id = '43';
        if (scene === '其他合约') Object.assign(row, { position_qty: '-10', position_value: '100' });
        if (scene.startsWith('单字段')) delete row.create_time;
        f.hooks.positionsFailure = Response.json(scene === '缺行' ? [] : [row],
          scene === '挂单截断异号' ? {} : { headers: { 'x-pagination-total': '3' } });
        injected++;
      };
      await f.service.tick();
      assert.ok(injected > 0);
      const before = f.ledger(), count = f.orders.length;
      assert.equal(count, initial + Number(post), before.job!.message);
      assert.equal(before.job!.pending, null);
      const short = f.orders.at(-1)!;
      if (path === '补空后首仓') assert.equal(before.job!.autoResume?.koruBasis?.short, undefined);
      f.hooks.beforePositions = async () => {};
      f.hooks.positionsFailure = undefined;
      f.hooks.openHeaders = undefined;
      if (path.startsWith('补空后')) f.hooks.restPosition = row => {
        if (row.symbol.startsWith('BINANCE')) row.create_time = short.update_time;
        return row;
      };
      f.restart();
      const sent = f.dispatched.length;
      if (post) f.flags.denied = 'POC'; // 只检查是否已发出下一批，避免再次成交。
      for (let i = 0; i < 10 && f.orders.length === count && f.dispatched.length === sent; i++) {
        t.mock.timers.tick(4000);
        await f.service.tick();
      }
      const { job, owned } = f.ledger();
      if (scene.endsWith('异号')) {
        assert.equal(f.orders.length, count, job!.message);
        assert.equal(f.dispatched.length, sent);
        assert.deepEqual(owned, before.owned);
        assert.equal(job!.done, before.job!.done);
        if (restore) assert.equal(job!.autoResume?.restoreClose, undefined);
        else assert.equal(job!.autoResume, undefined);
      } else if (post) {
        assert.equal(f.dispatched.length, sent + 1, job!.message);
        assert.match(f.dispatched.at(-1)!.text, /^koru-m-/);
      } else {
        assert.deepEqual(f.orders.slice(count).map(o => [o.side, o.qty]), [restore ? ['BUY', '0.2'] : ['SELL', '10']], job!.message);
      }
    });
  }
});

test('CX-KORU-TRUNCATED 只减下单前两腿都在截断列表也要等完整核仓，重启只减一次', async t => {
  for (const kind of ['平仓', '平仓可回补', '开仓回退']) await t.test(kind, async t => {
    t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
    const f = await exchange(t);
    const opening = kind === '开仓回退';
    if (opening) {
      await enterAutoRepair(f);
      f.hooks.restPlace = o => o.text.startsWith('koru-bh-')
        ? Response.json({ label: 'TRADE_ORDER_AMOUNT_MIN_ERROR' }, { status: 422 }) : undefined;
      for (let i = 0; i < 6 && (f.ledger().job!.autoResume?.tries ?? 0) < 3; i++) {
        t.mock.timers.tick(4000);
        await f.service.tick();
      }
      assert.equal(f.ledger().job!.autoResume?.tries, 3);
      t.mock.timers.tick(4000);
    } else {
      await closeGap(f, kind === '平仓可回补');
      f.hooks.restPlace = () => undefined;
    }
    const count = f.orders.length, prior = f.ledger();
    const rows = opening ? [f.position('GATE')] : [f.position('GATE'), f.position('BINANCE')];
    f.hooks.positionsFailure = Response.json(rows, { headers: { 'x-pagination-total': '3' } });
    await f.service.tick();
    assert.equal(f.orders.length, count, f.ledger().job!.message);
    assert.deepEqual(f.ledger().owned, prior.owned);
    f.hooks.positionsFailure = undefined;
    f.restart();
    for (let i = 0; i < 10 && f.orders.length === count; i++) {
      t.mock.timers.tick(4000);
      await f.service.tick();
    }
    assert.deepEqual(f.orders.slice(count).map(o => [o.side, o.qty, o.reduce_only]),
      [opening ? ['SELL', '10', 'true'] : ['BUY', '0.2', 'true']], f.ledger().job!.message);
  });
});

test('CX-POS-KORU 关闭回补后重启也不得只减同量换号的空仓', async t => {
  const f = await exchange(t);
  const { attempts } = await closeGap(f, false);
  assert.equal(f.ledger().job!.autoResume!.restoreClose, undefined);
  f.ids.BINANCE = '121';
  f.hooks.restPlace = o => { attempts.push(o); return undefined; };
  f.restart();
  await f.service.tick();
  const { job, owned } = f.ledger();
  assert.deepEqual(attempts, [], job!.message);
  assert.deepEqual(owned, { GATE: '10', BINANCE: '-10.2', OKX: '0' });
  assert.equal(job!.done, '9.8');
  assert.equal(job!.status, 'review');
  assert.match(job!.message, /持仓编号或创建时间/);
});

test('CX-POS-KORU 确认只减目标已换仓后，迟到的原仓快照跨重启不能恢复自动发单', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  for (const restore of [false, true]) {
    const f = await exchange(t);
    const { attempts } = await closeGap(f, restore);
    f.hooks.restPlace = o => { attempts.push(o); return undefined; };
    f.ids.BINANCE = '9521';
    f.restart();
    t.mock.timers.tick(500);
    await f.service.tick();
    const stopped = f.ledger().job!;
    assert.equal(attempts.length, 0);
    f.ids.BINANCE = '11';
    f.restart();
    t.mock.timers.tick(4000);
    await f.service.tick();
    const { job, owned } = f.ledger();
    assert.deepEqual(attempts, [], stopped.message);
    assert.match(stopped.message, /BINANCE 持仓编号或创建时间.*已停止自动恢复/);
    assert.equal(stopped.autoResume, undefined);
    assert.equal(job!.autoResume, undefined);
    assert.equal(job!.status, 'review');
    assert.equal(job!.done, '9.8');
    assert.deepEqual(job!.pendingHedge, stopped.pendingHedge);
    assert.deepEqual(owned, { GATE: '10', BINANCE: '-10.2', OKX: '0' });
  }
});

test('只减核仓短暂读取失败或持仓更新落后于原成交时不发单，新鲜同仓可继续只减', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const f = await exchange(t);
  const { attempts } = await closeGap(f, false);
  f.hooks.restPlace = o => { attempts.push(o); return undefined; };
  f.hooks.positionsFailure = Response.json({}, { status: 503 });
  await f.service.tick();
  assert.equal(attempts.length, 0);
  assert.ok(f.ledger().job!.autoResume);
  f.hooks.positionsFailure = undefined;
  f.hooks.restPosition = o => ({ ...o, update_time: o.create_time });
  t.mock.timers.tick(1000);
  await f.service.tick();
  assert.equal(attempts.length, 0);
  assert.ok(f.ledger().job!.autoResume);
  assert.match(f.ledger().job!.message, /早于已确认成交/);
  f.hooks.restPosition = o => o;
  t.mock.timers.tick(1000);
  await f.service.tick();
  assert.deepEqual(attempts.map(o => [o.side, o.qty, o.reduce_only]), [['BUY', '0.2', 'true']]);
  assert.equal(f.ledger().job!.done, '10');
});

test('只减待核原号重启后先核零，首次核仓确认换仓不能被同轮旧读数覆盖', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const f = await exchange(t, undefined, { pause: async () => {} });
  const { attempts } = await closeGap(f, false);
  f.hooks.restPlace = o => { attempts.push(o); return undefined; };
  f.flags.onMaker = o => { o.state = 'CANCELLED'; };
  f.flags.missing = 'FOK';
  await f.service.tick();
  const pending = f.ledger().job!.pending!;
  assert.equal(pending.text, attempts[0].text);
  f.restart();
  f.flags.missing = '';
  f.flags.onMaker = o => f.fill(o, o.qty);
  let reads = 0;
  f.hooks.beforePositions = async () => { f.ids.BINANCE = ++reads === 1 ? '9521' : '11'; };
  t.mock.timers.tick(500);
  await f.service.tick();
  const { job, owned } = f.ledger();
  assert.equal(attempts.length, 1, job!.message);
  assert.equal(job!.pending, null);
  assert.equal(job!.lastOrders[0].text, pending.text);
  assert.equal(job!.lastOrders[0].filled, '0');
  assert.equal(job!.autoResume, undefined);
  assert.match(job!.message, /BINANCE 持仓编号或创建时间/);
  assert.deepEqual(owned, { GATE: '10', BINANCE: '-10.2', OKX: '0' });
});

test('人工核对时仓量尚未同步但已证实换仓，保留残腿且不得由后续旧快照恢复只减', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const f = await exchange(t);
  const { attempts, id } = await closeGap(f, true);
  f.ids.BINANCE = '9521';
  f.hooks.restPosition = row => row.symbol.startsWith('BINANCE') ? { ...row, position_qty: '-20' } : row;
  await assert.rejects(f.service.command('control',
    { requestId: 'manual-change-check', confirm: true, jobId: id, action: 'reconcile' }, 'session'), /BINANCE 持仓编号/);
  assert.equal(f.ledger().job!.autoResume, undefined);
  f.ids.BINANCE = '11';
  f.hooks.restPosition = row => row;
  f.restart();
  t.mock.timers.tick(4000);
  await f.service.tick();
  assert.equal(attempts.length, 0);
  assert.equal(f.ledger().job!.autoResume, undefined);
  assert.deepEqual(f.ledger().owned, { GATE: '10', BINANCE: '-10.2', OKX: '0' });
});

for (const restore of [false, true]) {
  test('平仓原空仓身份不变，重启后只减一次且保持回补选择 ' + restore, async t => {
    const f = await exchange(t);
    const { attempts } = await closeGap(f, restore);
    f.hooks.restPlace = o => { attempts.push(o); return undefined; };
    f.restart();
    await f.service.tick();
    const { job, owned } = f.ledger();
    assert.deepEqual(attempts.map(o => [o.symbol, o.side, o.qty, o.reduce_only]),
      [['BINANCE_FUTURE_KORU_USDT', 'BUY', '0.2', 'true']], job!.message);
    assert.equal(!!job!.autoResume!.restoreClose, restore);
    assert.equal(job!.pending, null);
    assert.equal(job!.done, '10');
    assert.deepEqual(owned, { GATE: '10', BINANCE: '-10', OKX: '0' });
  });
}

test('只减不得用恢复时的仓位补认本批依据 首读缺号', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const f = await exchange(t);
  await f.start({ qty: '20', slice: '20' });
  await f.service.tick();
  assert.equal(f.ledger().job!.status, 'completed');
  assert.equal(f.dispatched.length, 2);
  await f.start({ action: 'close', qty: '20', slice: '10' }, false);
  f.hooks.omitId = true;
  await f.service.tick();
  const assertStopped = () => {
    const { job, owned } = f.ledger();
    assert.equal(f.dispatched.length, 2, job!.message);
    assert.equal(f.rest.filter(r => r === 'POST orders').length, 0);
    assert.deepEqual(owned, { GATE: '20', BINANCE: '-20', OKX: '0' });
    assert.equal(job!.status, 'review');
    assert.equal(job!.pending, null);
    assert.equal(job!.done, '0');
    assert.equal(job!.autoResume, undefined);
    assert.match(job!.message, /持仓编号或创建时间.*已停止自动恢复/);
  };
  assertStopped();
  f.hooks.omitId = false;
  f.restart();
  t.mock.timers.tick(12000);
  await f.service.tick();
  assertStopped();
});

for (const fault of ['旧账本', '残腿缺原空仓依据', '丢失创建时间', '同号重建', '合约错配', '授权代次变化']) {
  test('只减不得用恢复时的仓位补认本批依据 ' + fault, async t => {
    const f = await exchange(t);
    const { attempts } = await closeGap(f, false);
    f.hooks.restPlace = o => { attempts.push(o); return undefined; };
    if (fault === '同号重建' || fault === '丢失创建时间') {
      f.hooks.restPosition = row => {
        if (fault === '同号重建') row.create_time = String(Date.now() - 1000);
        else delete row.create_time;
        return row;
      };
    }
    f.mutateLedger(s => {
      const grant = s.job!.autoResume!;
      if (fault === '旧账本') delete grant.koruBasis;
      if (fault === '残腿缺原空仓依据') delete grant.koruBasis!.short;
      if (fault === '合约错配') grant.koruBasis!.pair = grant.koruBasis!.pair.replace('BINANCE', 'OKX');
      if (fault === '授权代次变化') grant.koruBasis!.binding = 'old';
    });
    f.restart();
    await f.service.tick();
    const { job, owned } = f.ledger();
    assert.deepEqual(attempts, [], job!.message);
    assert.equal(job!.autoResume?.restoreClose, undefined);
    assert.equal(job!.done, '9.8');
    assert.deepEqual(owned, { GATE: '10', BINANCE: '-10.2', OKX: '0' });
    assert.match(job!.message, /持仓身份依据|持仓编号或创建时间/);
    assert.doesNotMatch(job!.message, /重新预览一键平衡/);
  });
}

test('平仓回补 0.2 股仅在只减明确拒单后等量买开 Gate，不增加已平进度，下一批按实仓继续', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const f = await exchange(t);
  const { attempts } = await closeGap(f);
  await f.service.tick();
  const { job, owned } = f.ledger();
  assert.deepEqual(attempts.map(o => [o.symbol, o.side, o.qty, o.time_in_force, String(o.reduce_only)]), [
    ['BINANCE_FUTURE_KORU_USDT', 'BUY', '0.2', 'FOK', 'true'],
    ['GATE_FUTURE_KORU_USDT', 'BUY', '0.2', 'FOK', 'false'],
  ], job!.message);
  assert.deepEqual(owned, { GATE: '10.2', BINANCE: '-10.2', OKX: '0' });
  assert.equal(job!.done, '9.8');
  assert.equal(job!.pendingHedge, null);
  assert.equal(job!.autoResume!.restoreClose!.sent, 1);
  assert.match(job!.pushChecks![0]!.result, /平仓进度保持 9.8/);
  for (let i = 0; i < 6 && f.ledger().job!.status !== 'completed'; i++) {
    t.mock.timers.tick(1000);
    await f.service.tick();
  }
  assert.equal(f.ledger().job!.status, 'completed', f.ledger().job!.message);
  assert.deepEqual(f.ledger().owned, { GATE: '0', BINANCE: '0', OKX: '0' });
});

test('平仓回补 Gate 只成交 0.2 股后撤余，重启核清后可等量买回', async t => {
  const f = await exchange(t);
  await f.start({ qty: '20', slice: '20' });
  await f.service.tick();
  f.flags.gateMinNotional = '1';
  await f.start({ action: 'close', qty: '20', slice: '10' }, true);
  f.flags.onMaker = o => f.fill(o, '0.2');
  f.flags.denied = 'IOC';
  await f.service.tick();
  assert.equal(f.ledger().owned.GATE, '19.8', f.ledger().job!.message);
  assert.ok(f.ledger().job!.lastOrders.some(o => o.status === 'CANCELLED' && o.filled === '0.2'));
  f.flags.denied = '';
  f.flags.onMaker = o => f.fill(o, o.qty);
  const attempts: Row[] = [];
  f.hooks.restPlace = o => {
    attempts.push(o);
    if (o.text.startsWith('koru-br-')) return Response.json({ label: 'TRADE_ORDER_AMOUNT_MIN_ERROR' }, { status: 422 });
  };
  f.restart();
  await f.service.tick();
  assert.deepEqual(attempts.map(o => [o.symbol.split('_')[0], o.qty]), [['BINANCE', '0.2'], ['GATE', '0.2']], f.ledger().job!.message);
  assert.deepEqual(f.ledger().owned, { GATE: '20', BINANCE: '-20', OKX: '0' });
  assert.equal(f.ledger().job!.done, '0');
});

test('平仓回补只认原号核清的零成交规则拒单，不用相同文案或权限错误切换', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const f = await exchange(t);
  const { attempts } = await closeGap(f);
  const label = 'TRADE_ORDER_AMOUNT_MIN_ERROR';
  f.hooks.restPlace = o => {
    attempts.push(o);
    if (attempts.length === 1) return Response.json({ label }, { status: 403 });
    if (attempts.length === 2) return Response.json({ label, error: 'unknown' }, { status: 422 });
  };
  for (let n = 1; n <= 2; n++) {
    await f.service.tick();
    assert.equal(attempts.length, n);
    assert.ok(attempts.every(o => o.text.startsWith('koru-br-')));
    t.mock.timers.tick(1000);
  }
  f.flags.onMaker = o => {
    if (o.text.startsWith('koru-br-')) {
      Object.assign(o, { state: 'REJECT', reason: label });
      f.push('order', o);
      f.push('order', o);
    }
    else f.fill(o, o.qty);
  };
  await f.service.tick();
  assert.deepEqual(attempts.map(o => o.text.slice(0, 7)), ['koru-br', 'koru-br', 'koru-br', 'koru-bh'], f.ledger().job!.message);
  assert.equal(f.ledger().owned.GATE, '10.2');
});

for (const kind of ['旧授权', '旧有效期', '归属基数变化', '两边均低于下限', '资产不足', '私有推送收紧', '杠杆变化', '盘口容量失效', '原仓换号'] as const) {
  test('平仓回补拦截 ' + kind + '，不放大差额且保留只减出口', async t => {
    t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
    const f = await exchange(t);
    const { attempts } = await closeGap(f, kind !== '旧授权');
    if (kind === '旧有效期' || kind === '归属基数变化') {
      f.mutateLedger(s => {
        const grant = s.job!.autoResume!.restoreClose!;
        if (kind === '旧有效期') grant.until--;
        else grant.base = '21';
      });
      f.restart();
    }
    if (kind === '两边均低于下限') f.flags.gateMinNotional = '5';
    if (kind === '资产不足') f.flags.blocked = true;
    if (kind === '私有推送收紧') f.push('asset', { ...f.asset(), available_balance: '0' });
    if (kind === '杠杆变化') f.flags.trackRisk = 'leverage';
    if (kind === '盘口容量失效') f.flags.capacityFail = true;
    if (kind === '原仓换号') f.ids.GATE = '101';
    await f.service.tick();
    const { job, owned } = f.ledger();
    assert.ok(attempts.every(o => o.text.startsWith('koru-br-')), job!.message);
    assert.deepEqual(owned, { GATE: '10', BINANCE: '-10.2', OKX: '0' });
    if (kind === '两边均低于下限') {
      assert.equal(attempts.length, 1);
      assert.match(job!.message, /委托金额低于合约下限.*Gate 回补未完成.*最小委托量/);
    }
    f.hooks.restPlace = () => undefined;
    f.flags.trackRisk = '';
    f.flags.blocked = f.flags.capacityFail = false;
    f.ids.GATE = '10';
    t.mock.timers.tick(1000);
    await f.service.tick();
    assert.equal(f.ledger().owned.BINANCE, '-10', f.ledger().job!.message);
    assert.equal(f.ledger().job!.done, '10');
  });
}

for (const [prior, restored] of [['99990', true], ['0.01', false]] as const) {
  test('平仓回补沿用本批较低可用额 ' + prior + '，后续释放保证金不放大额度', async t => {
    const f = await exchange(t);
    const { attempts } = await closeGap(f, true, () => {
      f.flags.onMaker = o => {
        f.flags.asset = prior;
        f.fill(o, o.qty);
        f.flags.asset = '100000';
      };
    });
    await f.service.tick();
    assert.equal(attempts.length, restored ? 2 : 1, f.ledger().job!.message);
  });
}

test('平仓回补发单前资产推送收紧，释放单腿额度，不发送买开委托', async t => {
  let veto: (() => void) | undefined, reserved = 0, released = 0;
  const f = await exchange(t, undefined, { checkL205(input) {
    if (!input.reserve || !veto) return;
    reserved++;
    veto();
    return () => { released++; };
  } });
  const { attempts } = await closeGap(f);
  veto = () => f.push('asset', { ...f.asset(), available_balance: '0' });
  await f.service.tick();
  assert.deepEqual([reserved, released, attempts.length], [1, 1, 1]);
  assert.equal(f.ledger().job!.pending, null);
  assert.equal(f.ledger().reservation, undefined);
  assert.deepEqual(f.service.pendingQuotas(), []);
  assert.equal(f.ledger().owned.GATE, '10');
});

test('平仓回补审计期间暂停全部开仓，撤销回补权限，保留只减', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const f = await exchange(t);
  const { attempts } = await closeGap(f);
  f.hooks.beforeCapacity = async () => {
    f.hooks.beforeCapacity = async () => {};
    const s = f.service.readonlyState();
    await f.service.command('portfolio', { confirm: true, requestId: 'pause-all-close-restore', action: 'pause-opens',
      bindingVersion: s.bindingVersion, version: s.portfolio!.version }, 'session');
  };
  await f.service.tick();
  assert.equal(f.ledger().job!.autoResume!.restoreClose, undefined, f.ledger().job!.message);
  t.mock.timers.tick(1000);
  await f.service.tick();
  assert.equal(attempts.length, 2);
  assert.ok(attempts.every(o => o.text.startsWith('koru-br-')));
});

for (const lost of ['只减', '回补']) {
  test('平仓回补遇到' + lost + '未决，重启只核原号，不重复下单', async t => {
    t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
    const f = await exchange(t, undefined, { pause: async () => {} });
    const { attempts } = await closeGap(f);
    f.flags.missing = 'FOK';
    if (lost === '只减') f.hooks.restPlace = o => { attempts.push(o); return undefined; };
    await f.service.tick();
    const pending = f.ledger().job!.pending!;
    assert.equal(pending.venue, lost === '只减' ? 'BINANCE' : 'GATE');
    if (lost === '回补') assert.ok(f.ledger().reservation);
    f.restart();
    await f.service.tick();
    assert.equal(f.ledger().job!.pending!.text, pending.text);
    f.flags.missing = '';
    t.mock.timers.tick(1000);
    await f.service.tick();
    const settled = f.ledger();
    assert.equal(settled.job!.pending, null, settled.job!.message);
    assert.equal(settled.job!.done, lost === '只减' ? '10' : '9.8');
    assert.ok(new D(settled.owned.GATE).plus(settled.owned.BINANCE).isZero());
    assert.equal(attempts.length, lost === '只减' ? 1 : 2);
    assert.equal(settled.reservation, undefined);
  });
}

test('平仓回补连续拒单，同一已平进度只尝试三次买开，重启不重置预算', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const f = await exchange(t);
  const { attempts } = await closeGap(f, true, () => { f.flags.asset = '99990'; });
  f.flags.asset = '100000';
  f.hooks.restPlace = o => {
    attempts.push(o);
    return Response.json({ label: 'TRADE_ORDER_AMOUNT_MIN_ERROR' }, { status: 422 });
  };
  for (let i = 0; i < 5; i++) {
    if (i === 3) f.restart();
    await f.service.tick();
    assert.equal(f.ledger().reservation, undefined);
    assert.deepEqual(f.service.pendingQuotas(), []);
    t.mock.timers.tick(1000);
  }
  assert.deepEqual(attempts.map(o => o.symbol.split('_')[0]),
    ['BINANCE', 'GATE', 'BINANCE', 'GATE', 'BINANCE', 'GATE', 'BINANCE', 'BINANCE']);
  assert.equal(f.ledger().job!.autoResume!.restoreClose!.sent, 3);
  assert.equal(f.ledger().job!.autoResume!.attempts, 5);
  assert.match(f.ledger().job!.message, /已达回补上限/);
});

test('平仓回补三次配平但没有新增已平量，停止续批，防止原地反复卖出又买开', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const f = await exchange(t);
  const { attempts } = await closeGap(f);
  f.flags.denied = 'IOC';
  for (let i = 0; i < 15 && f.ledger().job!.autoResume; i++) {
    t.mock.timers.tick(2000);
    await f.service.tick();
  }
  const { job, owned } = f.ledger();
  assert.equal(job!.autoResume, undefined, job!.message);
  assert.match(job!.message, /已配平.*回补上限/);
  assert.deepEqual(attempts.filter(o => o.text.startsWith('koru-bh-')).map(o => o.qty), ['0.2', '10', '10']);
  assert.equal(job!.done, '9.8');
  assert.deepEqual(owned, { GATE: '10.2', BINANCE: '-10.2', OKX: '0' });
});

test('平仓回补遇到 L205 否决或平仓核仓时的低可用额度，不发送 Gate 新开仓', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  let attemptsToReserve = 0, deny = false;
  const f = await exchange(t, undefined, { checkL205(input) {
    if (deny && input.reserve) {
      attemptsToReserve++;
      throw new Error('L205 busy');
    }
  } });
  const { attempts } = await closeGap(f);
  deny = true;
  await f.service.tick();
  assert.equal(attemptsToReserve, 1);
  assert.equal(attempts.length, 1);
  deny = false;
  let reads = 0;
  f.hooks.beforeAccount = async () => { f.flags.margin = ++reads === 1 ? '0.01' : '100000'; };
  t.mock.timers.tick(1000);
  await f.service.tick();
  assert.equal(attempts.length, 2);
  assert.ok(attempts.every(o => o.text.startsWith('koru-br-')), f.ledger().job!.message);
  assert.equal(reads, 2);
  assert.equal(f.ledger().job!.autoResume!.restoreClose!.sent, 0);
});

for (const timing of ['停机期间', '拒单后', '仅首读换号'] as const) {
  test('平仓回补重启后拦截同量换仓 ' + timing, async t => {
    const f = await exchange(t);
    const { attempts } = await closeGap(f);
    if (timing !== '拒单后') f.ids.GATE = '101';
    f.restart();
    const place = f.hooks.restPlace;
    f.hooks.restPlace = o => {
      f.ids.GATE = timing === '仅首读换号' ? '10' : '101';
      return place(o);
    };
    await f.service.tick();
    assert.equal(attempts.length, 1);
    assert.match(f.ledger().job!.message, /持仓编号/);
    assert.equal(f.ledger().owned.GATE, '10');
  });
}

test('平仓回补保留只减首读的逐币低额，第二次高读数不授予额外额度', async t => {
  const f = await exchange(t);
  const { attempts } = await closeGap(f);
  let reads = 0;
  f.hooks.beforeAccount = async () => { f.flags.asset = ++reads === 1 ? '0.01' : '100000'; };
  await f.service.tick();
  assert.equal(reads, 2);
  assert.equal(attempts.length, 1);
  assert.match(f.ledger().job!.message, /保证金不足/);
});

for (const leg of ['koru-br-', 'koru-bh-']) for (const channel of ['order', 'usertrades']) {
  test('平仓回补重启后同原号正成交推送与 HTTP 拒单冲突，保留待核 ' + leg + channel, async t => {
    t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
    const f = await exchange(t, undefined, { pause: async () => {} });
    const { attempts } = await closeGap(f);
    f.restart();
    const reject = f.hooks.restPlace;
    f.hooks.restPlace = o => {
      if (!o.text.startsWith(leg)) return reject(o);
      attempts.push(o);
      const trade = { user_id: '42', symbol: o.symbol, side: o.side, text: o.text, order_id: '987654', price: o.price, qty: o.qty };
      f.push(channel, channel === 'order'
        ? { ...o, ...trade, exchange_type: o.symbol.split('_')[0], business_type: 'FUTURE', attribute: 'COMMON',
          state: 'FILLED', executed_qty: o.qty, executed_avg_price: o.price, update_time: String(Date.now()) }
        : { ...trade, transaction_id: '6789', create_time: String(Date.now()) });
      return Response.json({ label: 'TRADE_ORDER_AMOUNT_MIN_ERROR' }, { status: 422 });
    };
    await f.service.tick();
    const pending = f.ledger();
    assert.equal(pending.job!.pending?.text, attempts.at(-1)!.text, pending.job!.message);
    assert.ok(pending.pendingPositive || pending.pendingConflict);
    assert.equal(!!pending.reservation, leg === 'koru-bh-');
    f.restart();
    t.mock.timers.tick(2000);
    await f.service.tick();
    assert.equal(f.ledger().job!.pending?.text, pending.job!.pending?.text);
    assert.equal(attempts.length, leg === 'koru-bh-' ? 2 : 1);
  });
}

test('平仓回补重启后不只减同量换号的 Binance 空仓', async t => {
  const f = await exchange(t);
  const { attempts } = await closeGap(f);
  f.ids.BINANCE = '121';
  f.restart();
  f.hooks.restPlace = o => { attempts.push(o); return undefined; };
  await f.service.tick();
  assert.equal(attempts.length, 0);
  assert.match(f.ledger().job!.message, /BINANCE 持仓编号/);
  assert.equal(f.ledger().job!.done, '9.8');
});

for (const first of ['权限拒绝', '持仓读取失败', '持仓 403', '残留终态', '订阅失败', '低额后重启']) {
  test('平仓回补跨轮保留只减核仓的逐币低额 ' + first, async t => {
    t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
    const f = await exchange(t);
    const { attempts } = await closeGap(f);
    f.flags.asset = '0.01';
    const reject = f.hooks.restPlace;
    if (first === '订阅失败') {
      f.restart();
      f.hooks.beforeAssetAck = () => f.ws.close(1006);
    }
    if (first === '持仓读取失败') f.hooks.beforePositions = async () => { throw new Error('offline'); };
    else if (first === '持仓 403') f.hooks.positionsFailure = Response.json({ label: 'DENIED' }, { status: 403 });
    else if (first === '残留终态') f.hooks.openOrders = () => [f.orders[0]!];
    else f.hooks.restPlace = o => {
      attempts.push(o);
      return Response.json({ label: 'TRADE_ORDER_AMOUNT_MIN_ERROR' }, { status: 403 });
    };
    await f.service.tick();
    assert.equal(attempts.length, ['权限拒绝', '订阅失败', '低额后重启'].includes(first) ? 1 : 0, f.ledger().job!.message);
    if (first === '低额后重启') f.restart();
    f.hooks.beforeAssetAck = () => {};
    f.hooks.positionsFailure = undefined;
    f.hooks.openOrders = rows => rows;
    f.hooks.beforePositions = async () => {};
    f.hooks.restPlace = reject;
    f.flags.asset = '100000';
    t.mock.timers.tick(1000);
    await f.service.tick();
    assert.ok(attempts.length && attempts.every(o => o.text.startsWith('koru-br-')));
    assert.match(f.ledger().job!.message, /保证金不足/);
    t.mock.timers.tick(6000);
    await f.service.tick();
    assert.equal(attempts.at(-1)!.symbol, 'GATE_FUTURE_KORU_USDT', f.ledger().job!.message);
    assert.equal(f.ledger().owned.GATE, '10.2');
  });
}

test('平仓回补未完成的核仓跨重启禁买六秒，次低额独立到期', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const f = await exchange(t);
  const { attempts } = await closeGap(f);
  f.mutateLedger(s => { s.job!.autoResume!.restoreClose!.reading = true; });
  f.restart();
  await f.service.tick();
  assert.equal(attempts.length, 1);
  assert.equal(f.ledger().job!.autoResume!.restoreClose!.limits![0]!.value, '0');
  t.mock.timers.tick(2000);
  f.flags.asset = '0.01';
  await f.service.tick();
  assert.equal(attempts.length, 2);
  f.flags.asset = '100000';
  f.restart();
  t.mock.timers.tick(4000);
  await f.service.tick();
  assert.equal(attempts.length, 3, f.ledger().job!.message);
  assert.equal(f.ledger().job!.autoResume!.restoreClose!.limits![0]!.value, '0.01');
  t.mock.timers.tick(2000);
  await f.service.tick();
  assert.equal(attempts.length, 5, f.ledger().job!.message);
  assert.equal(f.ledger().owned.GATE, '10.2');
});

test('平仓回补人工核单期间新到的核零反证不能被配平快照清除', async t => {
  const f = await exchange(t, undefined, { pause: async () => {} });
  const { id, attempts } = await closeGap(f);
  let prior: Row | undefined;
  f.hooks.restPlace = o => { attempts.push(o); return undefined; };
  f.flags.onMaker = o => {
    if (o.text.startsWith('koru-bh-')) {
      f.flags.missing = 'FOK';
      return f.fill(o, o.qty);
    }
    prior = o;
    Object.assign(o, { state: 'REJECT', reason: 'TRADE_ORDER_AMOUNT_MIN_ERROR' });
    f.push('order', o);
  };
  await f.service.tick();
  assert.equal(f.ledger().job!.pending?.venue, 'GATE');
  f.flags.missing = '';
  f.hooks.beforeAccount = async () => {
    f.hooks.beforeAccount = async () => {};
    const o = prior!;
    f.push('usertrades', { user_id: '42', symbol: o.symbol, side: o.side, text: o.text, order_id: o.order_id,
      price: o.price, qty: o.qty, transaction_id: '6789', create_time: String(Date.now()) });
  };
  const reconcile = (requestId: string) => f.service.command('control',
    { requestId, confirm: true, jobId: id, action: 'reconcile' }, 'session');
  await assert.rejects(reconcile('late-confirm-one'), /迟到推送|委托.*变化/);
  const s = f.ledger();
  assert.equal(s.owned.GATE, '10.2');
  assert.equal(s.closeReview, prior!.text);
  assert.equal(s.job!.status, 'review');
  assert.equal(s.job!.autoResume, undefined);
  assert.ok(s.inBatch);
  f.restart();
  await f.service.tick();
  assert.equal(f.ledger().closeReview, prior!.text);
  await reconcile('late-confirm-two');
  assert.equal(f.ledger().closeReview, undefined);
  assert.equal(f.ledger().job!.status, 'paused');
  assert.equal(attempts.length, 2);
});

test('CX-BALANCE-SOURCE 自动平仓回补撤权后仅核原号，重启区分已成、核零和缺失来源', async t => {
  for (const mode of ['在途撤权', '已成无未决', '核零', '旧账缺来源', '同量异单']) {
    await t.test(mode, async t => {
      const f = await exchange(t, undefined, { pause: async () => {} });
      const { id, attempts } = await closeGap(f);
      const pending = mode === '在途撤权' || mode === '核零';
      let prior!: Row;
      const late = () => f.push('usertrades', { user_id: '42', symbol: prior.symbol, side: prior.side,
        text: prior.text, order_id: prior.order_id, price: prior.price, qty: prior.qty,
        transaction_id: '6789', create_time: String(Date.now()) });
      f.hooks.restPlace = o => { attempts.push(o); return undefined; };
      f.flags.onMaker = o => {
        if (o.text.startsWith('koru-br-')) {
          prior = o;
          Object.assign(o, { state: 'REJECT', reason: 'TRADE_ORDER_AMOUNT_MIN_ERROR' });
          return f.push('order', o);
        }
        if (pending) f.flags.missing = 'FOK';
        else f.hooks.beforeAccount = async () => { f.hooks.beforeAccount = async () => {}; late(); };
        if (mode === '核零') f.cancel(o);
        else f.fill(o, o.qty);
      };
      await f.service.tick();
      if (pending) late();
      const before = f.ledger();
      assert.equal(attempts.length, 2);
      assert.equal(before.closeReview, prior.text);
      assert.equal(before.job!.autoResume, undefined);
      assert.equal(before.job!.pending?.text, pending ? attempts[1]!.text : undefined);
      assert.equal(before.owned.GATE, pending ? '10' : '10.2');
      if (mode === '旧账缺来源') f.mutateLedger(s => { delete s.job!.autoCloseSource; });
      if (mode === '同量异单') f.mutateLedger(s => { s.job!.lastOrders[0].id = '888888'; });
      f.flags.missing = '';
      f.restart();
      await f.service.tick();
      assert.equal(f.ledger().closeReview, prior.text);
      const reconcile = f.service.command('control',
        { requestId: 'review', confirm: true, jobId: id, action: 'reconcile' }, 'session');
      const blocked = mode === '旧账缺来源' || mode === '同量异单';
      if (blocked) await assert.rejects(reconcile, /持仓身份/);
      else if (mode === '核零') await assert.rejects(reconcile, /残腿/);
      else await reconcile;
      const after = f.ledger(), job = after.job!;
      assert.equal(job.lastOrders[0].text, attempts[1]!.text);
      assert.equal(job.lastOrders[0].filled, mode === '核零' ? '0' : '0.2');
      assert.equal(job.pending, null);
      assert.equal(job.done, '9.8');
      assert.equal(after.owned.GATE, mode === '核零' ? '10' : '10.2');
      assert.equal(job.autoResume, undefined);
      const held = blocked || mode === '核零';
      assert.equal(after.inBatch, held);
      assert.equal(after.closeReview, held ? prior.text : undefined);
      assert.equal(job.status, held ? 'review' : 'paused');
      if (!blocked) assert.equal(job.autoCloseSource, undefined);
      await f.service.tick();
      assert.equal(attempts.length, 2);
    });
  }
});

test('平仓回补重启时钟回拨仍遵守前一轮低额', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const f = await exchange(t);
  const { attempts } = await closeGap(f);
  t.mock.timers.tick(10000);
  f.flags.asset = '0.01';
  const reject = f.hooks.restPlace;
  f.hooks.restPlace = o => {
    attempts.push(o);
    return Response.json({ label: 'TRADE_ORDER_AMOUNT_MIN_ERROR' }, { status: 403 });
  };
  await f.service.tick();
  assert.equal(attempts.length, 1);
  t.mock.timers.setTime(Date.now() - 2000);
  f.flags.asset = '100000';
  f.hooks.restPlace = reject;
  f.restart();
  await f.service.tick();
  assert.equal(attempts.length, 2, f.ledger().job!.message);
  assert.ok(attempts.every(o => o.text.startsWith('koru-br-')));
  assert.equal(f.ledger().owned.GATE, '10');
  // 回拨后又读到同样的低额，不能用较早到期的样本替换回拨前的读数。
  t.mock.timers.tick(1000);
  f.flags.asset = '0.01';
  await f.service.tick();
  assert.equal(attempts.length, 3);
  f.flags.asset = '100000';
  t.mock.timers.tick(6000);
  f.restart();
  await f.service.tick();
  assert.equal(attempts.length, 4, f.ledger().job!.message);
  assert.ok(attempts.every(o => o.text.startsWith('koru-br-')));
  t.mock.timers.tick(1000);
  await f.service.tick();
  assert.equal(attempts.length, 6, f.ledger().job!.message);
  assert.equal(f.ledger().owned.GATE, '10.2');
});

test('平仓回补在不同合约复用数字订单号时按客户端号归属', async t => {
  const f = await exchange(t);
  const { attempts } = await closeGap(f);
  let prior: Row | undefined;
  f.hooks.restPlace = o => { attempts.push(o); return undefined; };
  f.flags.onMaker = o => {
    if (o.text.startsWith('koru-br-')) {
      prior = o;
      Object.assign(o, { state: 'REJECT', reason: 'TRADE_ORDER_AMOUNT_MIN_ERROR' });
      f.push('order', o);
      return;
    }
    // 替身按数字单号查详情。旧单已核零，让新合约的查询返回本单。
    o.order_id = prior!.order_id;
    prior!.order_id = '777777';
    f.fill(o, o.qty);
  };
  await f.service.tick();
  const { job, owned } = f.ledger();
  assert.equal(attempts.length, 2, job!.message);
  assert.equal(job!.lastOrders[0]!.id, job!.lastOrders[1]!.id);
  assert.equal(owned.GATE, '10.2');
  assert.ok(job!.autoResume, job!.message);
});

for (const timing of ['只减后取价', '回补拒单后', '回补在途', '原号已核零', '成交后核仓', '成交后核仓异常', '成交后原号已核零']) {
  test('平仓回补迟到的同号成交触发人工待核 ' + timing, async t => {
    t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
    const f = await exchange(t, undefined, { pause: async () => {} });
    const { attempts } = await closeGap(f);
    const late = (o: Row) => f.push('usertrades', { user_id: '42', symbol: o.symbol, side: o.side, text: o.text,
      order_id: o.order_id ?? '987654', price: o.price, qty: o.qty, transaction_id: '6789', create_time: String(Date.now()) });
    let prior: Row | undefined;
    if (timing === '只减后取价') f.hooks.beforeCapacity = async () => { late(attempts[0]!); };
    if (timing === '回补拒单后') f.hooks.restPlace = o => {
      attempts.push(o);
      return Response.json({ label: 'TRADE_ORDER_AMOUNT_MIN_ERROR' }, { status: 422 });
    };
    if (timing === '回补在途') {
      f.flags.missing = 'FOK';
      f.flags.onMaker = () => late(attempts[0]!);
    }
    if (timing === '原号已核零') {
      f.hooks.restPlace = o => { attempts.push(o); return undefined; };
      f.flags.onMaker = o => { prior = o; f.cancel(o); };
    }
    if (timing.startsWith('成交后')) {
      if (timing === '成交后原号已核零') {
        f.hooks.restPlace = o => { attempts.push(o); return undefined; };
        f.flags.onMaker = o => {
          if (o.text.startsWith('koru-bh-')) return f.fill(o, o.qty);
          prior = o;
          Object.assign(o, { state: 'REJECT', reason: 'TRADE_ORDER_AMOUNT_MIN_ERROR' });
          f.push('order', o);
        };
      }
      let reads = 0;
      f.hooks.beforeAccount = async () => {
        if (++reads !== 3) return;
        late(prior ?? attempts[0]!);
        if (timing.endsWith('异常')) throw new Error('offline');
      };
    }
    await f.service.tick();
    if (timing === '回补拒单后') late(attempts[1]!);
    if (timing === '原号已核零') late(prior!);
    const s = f.ledger(), original = attempts[timing === '回补拒单后' ? 1 : 0]!;
    assert.equal(s.job!.autoResume, undefined);
    assert.equal(s.job!.status, 'review', s.job!.message);
    assert.ok(s.inBatch);
    assert.ok(s.job!.pushChecks!.some(c => (c.reason + c.result).includes(original.text)));
    if (timing.endsWith('原号已核零')) {
      assert.equal(s.job!.pending, null);
      if (timing.startsWith('成交后')) assert.equal(s.owned.GATE, '10.2');
    }
    else {
      assert.equal(s.job!.pending?.text, timing === '回补在途' ? attempts.at(-1)!.text : original.text);
      if (timing !== '回补在途') assert.equal(s.pendingPositive, true);
      if (timing.startsWith('成交后')) {
        assert.equal(s.owned.GATE, '10.2');
        assert.match(s.job!.message, /迟到推送/);
      } else assert.equal(!!s.reservation, attempts.length === 2);
    }
    const n = attempts.length;
    t.mock.timers.tick(2000);
    await f.service.tick();
    f.restart();
    t.mock.timers.tick(2000);
    await f.service.tick();
    assert.equal(attempts.length, n);
    assert.equal(f.ledger().job!.autoResume, undefined);
    assert.equal(f.ledger().job!.status, 'review');
    assert.equal(f.ledger().closeReview, original.text);
    assert.equal(f.ledger().job!.done, '9.8');
  });
}

for (const echo of ['只减撤单', '回补撤单', '拒单仅客户端号']) {
  test('平仓回补核零回声不阻塞下轮，撤单本身不换腿 ' + echo, async t => {
    t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
    const f = await exchange(t);
    const { attempts } = await closeGap(f);
    const rule = f.hooks.restPlace;
    if (echo !== '回补撤单') f.hooks.restPlace = o => { attempts.push(o); return undefined; };
    f.flags.onMaker = o => {
      if (echo !== '拒单仅客户端号') {
        f.push('order', { ...o });
        return f.cancel(o);
      }
      if (o.text.startsWith('koru-bh-')) return f.fill(o, o.qty);
      Object.assign(o, { state: 'REJECT', reason: 'TRADE_ORDER_AMOUNT_MIN_ERROR' });
      f.push('order', { ...o, text: '', client_order_id: o.text });
    };
    await f.service.tick();
    if (echo !== '拒单仅客户端号') {
      assert.equal(attempts.length, echo === '只减撤单' ? 1 : 2);
      assert.equal(f.ledger().owned.GATE, '10');
      f.hooks.restPlace = rule;
      f.flags.onMaker = o => f.fill(o, o.qty);
      t.mock.timers.tick(1000);
      await f.service.tick();
    }
    assert.equal(f.ledger().owned.GATE, '10.2', f.ledger().job!.message);
    assert.equal(f.ledger().job!.done, '9.8');
  });
}

test('平仓回补只减拒单的 WS 回声与原单不一致时不买开', async t => {
  const f = await exchange(t);
  const { attempts } = await closeGap(f);
  f.hooks.restPlace = o => { attempts.push(o); return undefined; };
  f.flags.onMaker = o => {
    Object.assign(o, { state: 'REJECT', reason: 'TRADE_ORDER_AMOUNT_MIN_ERROR' });
    f.push('order', { ...o, reason: 'TRADE_ORDER_QUANTITY_MIN_ERROR' });
  };
  await f.service.tick();
  assert.equal(attempts.length, 1);
  assert.equal(f.ledger().owned.GATE, '10');
  assert.match(f.ledger().job!.message, /推送已变化|未确认|待核对/);
});

test('平仓回补前零成交挤出 20 条显示记录，仍查验本批依据，回补未决重启核零释放预留', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const f = await exchange(t, undefined, { pause: async () => {} });
  const { attempts } = await closeGap(f);
  const rule = f.hooks.restPlace;
  f.hooks.restPlace = o => { attempts.push(o); return undefined; };
  f.flags.onMaker = o => { o.state = 'CANCELLED'; };
  for (let i = 0; i < 21; i++) {
    await f.service.tick();
    t.mock.timers.tick(60_000);
  }
  assert.ok(f.ledger().job!.lastOrders.every(o => o.text.startsWith('koru-br-')));
  f.hooks.restPlace = rule;
  f.flags.missing = 'FOK';
  await f.service.tick();
  assert.ok(f.ledger().job!.pending?.text.startsWith('koru-bh-'), f.ledger().job!.message);
  assert.equal(f.service.pendingQuotas().length, 1);
  f.restart();
  f.flags.missing = '';
  f.hooks.restPlace = o => { attempts.push(o); return Response.json({ label: 'TRADE_INVALID_TIME_IN_FORCE' }, { status: 422 }); };
  await f.service.tick();
  assert.equal(f.ledger().job!.pending, null);
  assert.equal(f.ledger().reservation, undefined);
  assert.deepEqual(f.service.pendingQuotas(), []);
  assert.equal(attempts.filter(o => o.text.startsWith('koru-bh-')).length, 1);
});

// 只看批次结束时两腿是否配平，便于用同一份用例对比不同版本的残腿数。
for (const [fault, count] of [
  ...[1, 2, 3, 4, 5, 6, 7, 8].map(n => ['asset', n] as const),
  ...[1, 2, 3, 4, 5, 6, 7, 8].map(n => ['read', n] as const),
  ...[1, 2, 3, 4, 5, 6, 7, 8].map(n => ['field', n] as const),
  ...(['partial-asset', 'partial-read', 'partial-field'] as const).flatMap(k => [1, 2, 3, 4, 5, 6, 7, 8].map(n => [k, n] as const)),
  ...[2500, 5000, 10_000, 20_000].map(n => ['dust', n] as const),
] as const) {
  test('残腿故障回放 ' + fault + ' ' + count, { timeout: 15_000 }, async t => {
    t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
    const f = await exchange(t, undefined, { pause: async ms => {
      t.mock.timers.tick(ms);
      await delay(1);
      f.publish('GATE'); f.publish('BINANCE');
    } });
    await f.start({ qty: '20' });
    f.flags.initial = '20';
    f.hooks.restAssets = poolRows;
    let reads = 0, clock: ReturnType<typeof setInterval> | undefined;
    t.after(() => clearInterval(clock));
    f.flags.onMaker = o => {
      if (fault === 'dust') {
        const from = Date.now();
        f.fill(o, '0.4');
        clock = setInterval(() => {
          t.mock.timers.tick(100);
          f.publish('GATE'); f.publish('BINANCE');
          if (o.state === 'PARTIALLY_FILLED' && Date.now() - from >= count) f.fill(o, o.qty);
        }, 10);
        return;
      }
      const partial = fault.startsWith('partial-');
      f.fill(o, partial ? '6' : o.qty);
      if (partial) clock = setInterval(() => {
        t.mock.timers.tick(20);
        f.publish('GATE'); f.publish('BINANCE');
        if (reads > count && o.state === 'PARTIALLY_FILLED') f.fill(o, o.qty);
      }, 20);
      f.hooks.beforeAccount = async () => {
        if (++reads > count) return;
        if (fault.endsWith('asset')) f.push('asset', usdcCash);
        if (fault.endsWith('read')) throw new Error('offline');
      };
      if (fault.endsWith('field')) f.hooks.restAssets = row => {
        const rows = poolRows(row);
        if (reads <= count) delete (rows[2] as Partial<Row>).liability;
        return rows;
      };
    };
    await f.service.tick();
    clearInterval(clock);
    const s = f.ledger();
    const note = JSON.stringify([s.job!.message, s.job!.pushChecks]);
    const partial = fault.startsWith('partial-');
    if (!partial) assert.equal(s.owned.GATE, '10', note);
    assert.ok(new D(s.owned.GATE).gte('6') && new D(s.owned.GATE).plus(s.owned.BINANCE).isZero(), note);
    assert.equal(s.job!.status, 'running', note);
    const hedges = f.dispatched.filter(o => o.type === 'MARKET');
    assert.equal(hedges.reduce((sum, o) => sum.plus(o.qty), new D(0)).toFixed(), s.owned.GATE, note);
    if (!partial) assert.equal(f.dispatched.length, 2, note);
  });
}

test('残腿落账后立即补齐，本地从发现到发单不超过 0.1 秒', { timeout: 20_000 }, async t => {
  const samples: number[] = [];
  for (let i = 0; i < 20; i++) {
    const f = await exchange(t);
    await f.start({ qty: '20' });
    f.flags.denied = 'IOC';
    await f.service.tick();
    assert.equal(f.ledger().job!.status, 'review');
    assert.deepEqual([f.qty.GATE, f.qty.BINANCE], ['10', '0']);
    const found = performance.now();
    let sent = 0;
    f.flags.onMaker = o => { sent = performance.now(); f.fill(o, o.qty); };
    await f.service.tick();
    assert.ok(sent, f.ledger().job!.message);
    samples.push(sent - found);
    assert.deepEqual([f.qty.GATE, f.qty.BINANCE], ['10', '-10']);
    assert.equal(f.orders.filter(o => o.text.startsWith('koru-bh-')).length, 1);
  }
  const sorted = samples.toSorted((a, b) => a - b);
  // 个别样本会受测试机负载影响，中位数按要求设门槛，高分位只防明显变慢。
  t.diagnostic('本地发现到发单 ms：中位 ' + sorted[10].toFixed(1) + '，最大 ' + sorted[19].toFixed(1));
  assert.ok(sorted[10] <= 100 && sorted[18] <= 250, JSON.stringify(sorted));
});

const repairGap = (existing: boolean) => existing
  ? { GATE: '20', BINANCE: '-10', OKX: '0' }
  : { GATE: '10', BINANCE: '0', OKX: '0' };

async function enterAutoRepair(f: Sim, existing = false) {
  const id = await f.start({ qty: '20' });
  f.flags.denied = 'IOC';
  await f.service.tick();
  const { job, owned } = f.ledger();
  assert.equal(job!.status, 'review', job!.message);
  assert.ok(job!.autoResume);
  assert.deepEqual(owned, repairGap(existing));
  f.flags.denied = '';
  return id;
}

function assertNoRepair(f: Sim, existing = false) {
  const { job, owned } = f.ledger();
  assert.equal(f.rest.filter(r => r === 'POST orders').length, 0, job!.message);
  assert.equal(f.dispatched.length, existing ? 4 : 2);
  assert.equal(job!.pending, null);
  assert.equal(job!.status, 'review');
  assert.deepEqual(owned, repairGap(existing));
  return job!;
}

test('CX-KORU-BOTH 分批增仓后重启核对已有空腿，换号或多仓缺证均不得补空', async t => {
  for (const mode of ['maker', 'rpi'] as const) for (const issue of ['空仓换号', '多仓缺证', '成交滞后', '同仓']) {
    await t.test(mode + ' ' + issue, async t => {
      const f = await exchange(t);
      await f.start({ mode });
      await f.service.tick();
      await f.start({ mode, qty: '20' });
      f.flags.denied = 'IOC';
      await f.service.tick();
      const before = f.ledger();
      assert.deepEqual(before.owned, { GATE: '20', BINANCE: '-10', OKX: '0' });
      assert.ok(before.job!.autoResume!.koruBasis!.short);
      f.flags.denied = '';
      if (issue === '空仓换号') f.ids.BINANCE = '9521';
      if (issue === '多仓缺证') f.mutateLedger(s => { delete s.job!.autoResume!.koruBasis!.gate; });
      if (issue === '成交滞后') f.hooks.restPosition = o => ({ ...o, update_time: o.create_time });
      f.restart();
      await f.service.tick();
      const after = f.ledger();
      assert.equal(f.orders.filter(o => o.text.startsWith('koru-bh-')).length, issue === '同仓' ? 1 : 0, after.job!.message);
      assert.equal(after.owned.BINANCE, issue === '同仓' ? '-20' : '-10');
      if (issue === '空仓换号') assert.equal(after.job!.autoResume, undefined);
      if (issue === '成交滞后') assert.ok(after.job!.autoResume);
    });
  }
});

test('CX-KORU-WAIT Maker 和 RPI 撤零续挂保留双腿身份，同仓只减，重启换仓禁止补空', async t => {
  for (const mode of ['maker', 'rpi'] as const) for (const changed of [true, false]) {
    await t.test(mode + (changed ? ' 重启换仓' : ' 原仓只减'), async t => {
      t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
      const f = await exchange(t);
      await f.start({ mode });
      await f.service.tick();
      assert.equal(f.ledger().job!.status, 'completed');
      await f.start({ mode, qty: '20' });
      let orders = 0;
      f.flags.onMaker = o => {
        if (!orders++) {
          f.cancel(o);
          t.mock.timers.tick(300);
        } else {
          f.flags.denied = 'IOC';
          f.fill(o, o.qty);
        }
      };
      await f.service.tick();
      const basis = f.ledger().job!.autoResume!.koruBasis!;
      assert.equal(orders, 2);
      assert.equal(basis.before, '10');
      assert.deepEqual(f.ledger().owned, { GATE: '20', BINANCE: '-10', OKX: '0' });
      f.flags.denied = '';
      if (changed) {
        f.ids.GATE = '1001';
        f.restart();
      } else {
        f.flags.asset = '1';
        f.hooks.restPlace = o => o.text.startsWith('koru-bh-') ? Response.json({ label: 'TRADE_ORDER_LOT_SIZE_ERROR' }, { status: 422 }) : undefined;
      }
      for (let i = 0; i < 5; i++) {
        await f.service.tick();
        t.mock.timers.tick(1000);
      }
      assert.equal(f.orders.filter(o => o.text.startsWith('koru-bh-')).length, 0);
      assert.equal(f.orders.filter(o => o.text.startsWith('koru-br-')).length, changed ? 0 : 1);
      assert.deepEqual(f.ledger().owned, { GATE: changed ? '20' : '10', BINANCE: '-10', OKX: '0' });
      assert.ok(basis.gate && basis.short);
      if (changed) assert.equal(f.ledger().job!.autoResume, undefined);
    });
  }
});

for (const [kind, reason] of [
  ['available', /可用保证金不足/], ['balance', /可用保证金不足/], ['debt', /liability|负债|借款/],
  ['error', /错误或拒绝/], ['uid', /user_id/], ['missing', /缺少资产/], ['partial', /positions.*错误或拒绝/],
  ['identity', /持仓编号/], ['stale', /早于已确认成交/], ['idle', /available_balance/], ['overlap', /推送已变化/], ['disconnect', /连接/],
] as const) {
  test('普通 Maker 自动补齐逐币核仓拦截 ' + kind, async t => {
    // 固定准备阶段的行情时钟，断链等故障只在已核实首腿成交及 IOC 被拒后注入。
    t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
    const f = await exchange(t);
    await enterAutoRepair(f);
    assert.deepEqual(f.dispatched.map(o => o.time_in_force), ['POC', 'IOC'], f.ledger().job!.message);
    t.mock.timers.tick(10);
    assert.equal(f.flags.margin, '100000');
    if (kind === 'available') f.flags.asset = '1';
    if (kind === 'balance') f.hooks.restAssets = row => {
      const { available_balance, ...rest } = row;
      return [{ ...rest, balance: '1', upnl: '99999' }];
    };
    if (kind === 'debt') f.hooks.restAssets = row => [{ ...row, liability: '10' }];
    if (kind === 'error' || kind === 'partial') f.hooks.restAssets = row => [{ ...row, error: 'private-test-code' }];
    if (kind === 'uid') f.hooks.restAssets = row => [{ ...row, user_id: '43' }];
    if (kind === 'missing') f.hooks.restAssets = () => [];
    if (kind === 'partial') f.hooks.beforePositions = async () => { throw new Error('offline'); };
    if (kind === 'identity') f.ids.GATE = '500';
    if (kind === 'stale') f.hooks.restPosition = row => ({ ...row, update_time: row.create_time });
    if (kind === 'idle') f.push('asset', { ...f.asset(), available_balance: '1' });
    if (kind === 'overlap') f.hooks.beforeAccount = async () => f.push('asset', usdcDebt);
    if (kind === 'disconnect') f.hooks.beforeAccount = async () => f.ws.close(1006);
    await f.service.tick();
    const job = assertNoRepair(f);
    assert.match(job.message, reason);
    assert.doesNotMatch(JSON.stringify(job), /private-test-code/);
  });
}

test('原批次中另一币种待核不能覆盖较低的 USDT 额度', async t => {
  const f = await exchange(t);
  f.hooks.onPlaceSend = o => {
    if (o.time_in_force === 'IOC') {
      f.push('asset', { ...f.asset(), available_balance: '1' });
      f.push('asset', usdcCash);
    }
  };
  await enterAutoRepair(f);
  f.flags.initial = '20';
  f.hooks.restAssets = poolRows;
  await f.service.tick();
  assert.match(assertNoRepair(f).message, /可用保证金不足|available_balance/);
});

for (const kind of ['low', 'conflict', 'conflict-with-position'] as const) {
  test('普通 Maker 原批次结束时仍未核实的资产推送阻止下一轮补齐 ' + kind, async t => {
    const f = await exchange(t);
    const existing = kind === 'conflict-with-position';
    if (existing) {
      await f.start({});
      await f.service.tick();
      assert.equal(f.ledger().job!.status, 'completed');
      assert.deepEqual(f.ledger().owned, { GATE: '10', BINANCE: '-10', OKX: '0' });
    }
    f.hooks.onPlaceSend = o => {
      if (o.time_in_force === 'IOC') {
        const change = kind === 'low' ? { available_balance: '1' } : { error: 'private-test-code' };
        f.push('asset', { ...f.asset(), ...change });
      }
    };
    await enterAutoRepair(f, existing);
    const prior = f.ledger().job!;
    if (kind !== 'low') {
      assert.match(prior.message, /资产推送.*错误或拒绝/);
      assert.doesNotMatch(prior.message, /private-test-code/);
    }
    await f.service.tick();
    const job = assertNoRepair(f, existing);
    if (existing) assert.ok(prior.autoResume?.koruBasis?.gate && prior.autoResume.koruBasis.short);
    assert.match(job.message, kind === 'low' ? /可用保证金不足|available_balance/ : /资产推送.*错误或拒绝/);
    assert.doesNotMatch(job.message, /private-test-code/);
  });
}

for (const kind of ['partial', 'overlap', 'debt', 'terminal', 'expiry', 'duringQuote'] as const) {
  test('自动补齐失败的账户读取仍约束紧随其后的高额度 ' + kind, async t => {
    t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
    const f = await exchange(t);
    await enterAutoRepair(f);
    if (kind === 'debt') f.hooks.restAssets = row => [{ ...row, liability: '10' }];
    else f.flags.asset = '1';
    if (kind === 'terminal') f.hooks.openOrders = () => [f.orders[0]!];
    else if (kind === 'overlap') f.hooks.beforeAccount = async () => f.push('asset', { ...f.asset(), available_balance: '100000' });
    else f.hooks.beforePositions = async () => { throw new Error('offline'); };
    await f.service.tick();
    assertNoRepair(f);
    if (kind === 'expiry' || kind === 'duringQuote') {
      f.flags.asset = '2';
      t.mock.timers.tick(kind === 'duringQuote' ? 5500 : 5900);
      await f.service.tick();
      assertNoRepair(f);
    }
    f.flags.asset = '100000';
    f.hooks.openOrders = active => active;
    f.hooks.beforePositions = f.hooks.beforeAccount = async () => {};
    f.hooks.restAssets = row => [row];
    if (kind === 'duringQuote') {
      const read = f.market.readQuote!;
      f.market.readQuote = async (...args) => {
        const quote = await read(...args);
        if (args[0] === 'BINANCE') { await delay(5); t.mock.timers.tick(300); }
        return quote;
      };
    }
    t.mock.timers.tick(kind === 'expiry' || kind === 'duringQuote' ? 300 : 200);
    await f.service.tick();
    assert.match(assertNoRepair(f).message, kind === 'debt' ? /liability|负债|借款/ : /可用保证金不足|available_balance/);
  });
}

test('普通 Maker 自动补齐核仓时暂停，原连接关闭且授权失效', async t => {
  const f = await exchange(t);
  const id = await enterAutoRepair(f);
  f.hooks.beforeAccount = async () => {
    f.hooks.beforeAccount = async () => {};
    await f.pause(id);
  };
  await f.service.tick();
  assert.equal(f.ws.readyState, 3);
  assert.equal(f.ledger().job!.autoResume, undefined);
  assert.equal(f.orders.length, 1);
});

test('逐币核仓通过后、自动补齐临发前收到更低余额，未发单且释放本次预留', async t => {
  let inject: (() => void) | undefined, reserved = 0, released = 0;
  const f = await exchange(t, undefined, { checkL205(input) {
    if (input.reserve && inject) {
      reserved++;
      inject();
      return () => { released++; };
    }
  } });
  await enterAutoRepair(f);
  inject = () => f.push('asset', { ...f.asset(), available_balance: '1' });
  await f.service.tick();
  const job = assertNoRepair(f);
  assert.deepEqual([reserved, released], [1, 1]);
  assert.match(job.message, /发送前检查未通过/);
});

test('普通 Maker 补齐额度不足时保留原退避与只减仓出口', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const f = await exchange(t);
  await enterAutoRepair(f);
  f.flags.asset = '1';
  for (let i = 0; i < 4; i++) {
    await f.service.tick();
    assertNoRepair(f);
    t.mock.timers.tick(1000);
  }
  await f.service.tick();
  assert.deepEqual(f.orders.slice(1).map(o => [o.side, o.reduce_only, o.exchange_type, o.qty]), [['SELL', 'true', 'GATE', '10']]);
  assert.deepEqual(f.ledger().owned, { GATE: '0', BINANCE: '0', OKX: '0' });
});

test('开仓补齐失败后重启，同量换号的 Gate 多仓不可自动只减', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const f = await exchange(t);
  await enterAutoRepair(f);
  assert.ok(f.ledger().job!.autoResume!.koruBasis!.gate);
  f.flags.asset = '1';
  f.ids.GATE = '1001';
  f.restart();
  for (let i = 0; i < 5; i++) {
    await f.service.tick();
    t.mock.timers.tick(1000);
  }
  const stopped = assertNoRepair(f);
  assert.match(stopped.message, /GATE 持仓编号或创建时间/);
  assert.equal(stopped.autoResume, undefined);
  f.ids.GATE = '10';
  f.flags.asset = '100000';
  f.restart();
  t.mock.timers.tick(4000);
  await f.service.tick();
  assert.equal(assertNoRepair(f).autoResume, undefined);
});

test('普通 Maker 分批开仓补齐后继续原计划，第二批完成不重复补齐', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const f = await exchange(t);
  await enterAutoRepair(f);
  for (let i = 0; i < 10 && f.ledger().job!.status !== 'completed'; i++) {
    t.mock.timers.tick(1000);
    await f.service.tick();
  }
  assert.equal(f.ledger().job!.status, 'completed', f.ledger().job!.message);
  assert.equal(f.orders.filter(o => o.text.startsWith('koru-bh-')).length, 1);
  assert.deepEqual(f.ledger().owned, { GATE: '20', BINANCE: '-20', OKX: '0' });
});

test('重启核对部分成交撤余单时拒绝更早的持仓', async t => {
  const f = await exchange(t);
  await f.start({ qty: '20' });
  f.flags.onMaker = o => f.fill(o, '6');
  f.flags.denied = 'IOC';
  await f.service.tick();
  assert.equal(f.ledger().owned.GATE, '6');
  assert.ok(f.ledger().job!.lastOrders.some(o => o.status === 'CANCELLED' && o.filled === '6'));
  f.flags.denied = '';
  f.flags.onMaker = o => f.fill(o, o.qty);
  f.restart();
  f.hooks.restPosition = row => ({ ...row, update_time: row.create_time });
  await f.service.tick();
  assert.equal(f.rest.filter(r => r === 'POST orders').length, 0, f.ledger().job!.message);
  assert.match(f.ledger().job!.message, /早于已确认成交/);
  assert.equal(f.ledger().owned.BINANCE, '0');
});

test('普通 Maker 重启恢复重新订阅，完整多币账户按原授权仅补齐一次', async t => {
  const f = await exchange(t);
  await enterAutoRepair(f);
  f.restart();
  f.flags.initial = '20';
  f.hooks.restAssets = poolRows;
  await f.service.tick();
  assert.equal(f.flags.login, 2, f.ledger().job!.message);
  assert.deepEqual(f.orders.slice(1).map(o => [o.side, o.reduce_only, o.exchange_type, o.qty]), [['SELL', 'false', 'BINANCE', '10']]);
  assert.deepEqual(f.ledger().owned, { GATE: '10', BINANCE: '-10', OKX: '0' });
});

test('CX-KORU-GUARD 只减、回补和补空取价时全户已换仓，读回原号和重启也不能放行', async t => {
  for (const kind of ['只减', '回补', '补空']) for (const rewind of [false, true]) {
    await t.test(kind + (rewind ? ' 同毫秒读回原号' : ' 新读数'), async t => {
      t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
      const f = await exchange(t);
      if (kind === '补空') await enterAutoRepair(f);
      else {
        await closeGap(f, kind === '回补');
        if (kind === '只减') f.hooks.restPlace = () => undefined;
      }
      const before = f.ledger(), sent = f.rest.filter(x => x === 'POST orders').length;
      const venue = kind === '只减' ? 'BINANCE' : 'GATE', prev = f.ids[venue];
      const read = f.market.readQuote!.bind(f.market);
      let checked = false;
      f.market.readQuote = async (...args) => {
        const quote = await read(...args);
        if (!checked && args[0] === (kind === '补空' ? 'BINANCE' : venue)) {
          await delay(25);
          if (!rewind) t.mock.timers.tick(25);
          f.ids[venue] = '9521';
          await f.state();
          if (rewind) {
            f.ids[venue] = prev;
            await f.state();
          }
          checked = true;
        }
        return quote;
      };
      await f.service.tick();
      assert.ok(checked);
      const remaining = f.ledger();
      const expected = sent + (kind === '回补' ? 1 : 0);
      assert.equal(f.rest.filter(x => x === 'POST orders').length, expected, remaining.job!.message);
      assert.deepEqual(remaining.owned, before.owned);
      assert.equal(remaining.job!.autoResume, undefined);
      assert.equal(remaining.job!.pending, null);
      assert.equal(remaining.job!.status, 'review');
      f.ids[venue] = prev;
      f.restart();
      t.mock.timers.tick(4000);
      await f.service.tick();
      assert.equal(f.rest.filter(x => x === 'POST orders').length, expected);
    });
  }
});

for (const list of ['own', 'foreign', 'two', 'other-id', 'truncated'] as const) {
  test('余额读取失败时只认本任务原号活单 ' + list, { timeout: 8000 }, async t => {
    t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
    const f = await exchange(t, undefined, { autoResume: false });
    await f.start({ qty: '20' });
    f.flags.initial = '20';
    f.hooks.restAssets = poolRows;
    let reads = 0;
    f.flags.onMaker = o => {
      f.fill(o, '6');
      f.hooks.beforeAccount = async () => { if (!reads++) throw new Error('offline'); };
      if (list === 'truncated') f.hooks.openHeaders = { 'x-pagination-total': '2' };
      if (list !== 'own' && list !== 'truncated') f.hooks.openOrders = rows => {
        const other = { ...o, order_id: '998', text: list === 'other-id' ? o.text : 'external' };
        return list === 'two' ? [...rows, other] : [other];
      };
    };
    await f.service.tick();
    const markets = f.dispatched.filter(o => o.type === 'MARKET').map(o => o.qty);
    const { job } = f.ledger();
    if (list === 'own') {
      assert.deepEqual(markets, ['6'], job!.message);
      assert.equal(job!.status, 'running', job!.message);
    } else {
      assert.deepEqual(markets, [], job!.message);
      assert.notEqual(job!.status, 'running');
    }
  });
}

// 线上形态：成交会推动本户资产更新，恰好与核仓读取重叠。快照作废，但不代表账户恶化。
for (const [filled, races] of (['0.4', '6'] as const).flatMap(q => [1, 2, 3].map(n => [q, n] as const))) {
  test('成交伴随自身资产推送不撤单也不留残腿 ' + filled + ' ' + races, { timeout: 15_000 }, async t => {
    t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
    const f = await exchange(t, undefined, { autoResume: false, pause: async ms => {
      t.mock.timers.tick(ms);
      await delay(1);
      f.publish('GATE'); f.publish('BINANCE');
    } });
    await f.start({ qty: '20' });
    f.flags.initial = '20';
    let used = 0, pushed = 0, clock: ReturnType<typeof setInterval> | undefined;
    t.after(() => clearInterval(clock));
    const row = () => ({ ...poolRows(f.asset())[1], futures_initial_margin: String(18 + pushed) });
    f.hooks.restAssets = r => poolRows(r).map(x => x.coin === 'USDT' ? row() : x);
    f.flags.onMaker = o => {
      const from = Date.now();
      f.fill(o, filled);
      f.hooks.beforeAccount = async () => {
        if (used++ < races) { pushed++; f.push('asset', row()); }
      };
      clock = setInterval(() => {
        t.mock.timers.tick(100);
        f.publish('GATE'); f.publish('BINANCE');
        if (o.state === 'PARTIALLY_FILLED' && Date.now() - from >= 6000) f.fill(o, o.qty);
      }, 10);
    };
    await f.service.tick();
    clearInterval(clock);
    const s = f.ledger();
    const note = JSON.stringify([f.flags.cancels, s.owned, s.job!.message, s.job!.pushChecks]);
    t.diagnostic(note);
    assert.equal(s.job!.status, 'running', note);
    assert.deepEqual([s.owned.GATE, s.owned.BINANCE], ['10', '-10'], note);
    assert.equal(f.flags.cancels, 0, note);
    assert.equal(s.job!.pushChecks?.length ?? 0, 0, note);
    assert.equal(f.dispatched.filter(o => o.type === 'MARKET').reduce((n, o) => n.plus(o.qty), new D(0)).toFixed(), '10', note);
  });
}

// 同一次核仓里，账户已读完、行情仍在途时到达的推送也只作废本次结果。
for (const [kind, filled] of (['pooled', 'position', 'single', 'pooled-low', 'pooled-margin', 'pooled-enough', 'leverage', 'single-low', 'single-churn'] as const).flatMap(k => (['0.4', '6'] as const).map(q => [k, q] as const))) {
  test('跟踪核仓途中账户读完后到达的推送 ' + kind + ' ' + filled, { timeout: 15_000 }, async t => {
    t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
    const f = await exchange(t, undefined, { autoResume: false, pause: async ms => {
      t.mock.timers.tick(ms);
      await delay(1);
      f.publish('GATE'); f.publish('BINANCE');
    } });
    // 推送后估算可用额约 16：10 股的委托和对冲够用，40 股不够。
    await f.start(kind === 'pooled-margin' ? { qty: '80', slice: '40' } : { qty: '20' });
    const pooled = kind.startsWith('pooled');
    if (pooled) { f.flags.initial = '20'; f.hooks.restAssets = poolRows; }
    if (kind === 'position' || kind === 'leverage') f.flags.skipPosition = true;
    const hostile = !['pooled', 'pooled-enough', 'position', 'single'].includes(kind);
    let sent = 0, clock: ReturnType<typeof setInterval> | undefined;
    t.after(() => clearInterval(clock));
    f.flags.onMaker = o => {
      if (clock) return f.fill(o, o.qty); // 撤单并核清后，剩余数量可以正常重挂。
      const from = Date.now();
      f.fill(o, filled);
      const update = () => {
        if (o.state !== 'PARTIALLY_FILLED') return;
        sent++;
        if (kind === 'position') f.push('position', f.position('GATE'));
        else if (kind === 'leverage') f.push('position', { ...f.position('GATE'), max_leverage: '5' });
        else if (pooled) f.push('asset', { ...poolRows(f.asset())[1], futures_initial_margin: kind === 'pooled-margin' || kind === 'pooled-enough' ? '99980' : String(18 + sent),
          ...(kind === 'pooled-low' ? { available_balance: '1' } : {}) });
        else f.push('asset', { ...f.asset(), futures_initial_margin: String(sent),
          ...(kind === 'single-low' ? { available_balance: '1' } : {}) });
      };
      if (kind === 'single-churn') f.hooks.afterAccount = update;
      else f.hooks.beforeCapacity = async () => { await delay(5); update(); };
      clock = setInterval(() => {
        t.mock.timers.tick(100);
        f.publish('GATE'); f.publish('BINANCE');
        if (o.state === 'PARTIALLY_FILLED' && Date.now() - from >= 6000) f.fill(o, o.qty);
      }, 10);
    };
    await f.service.tick();
    clearInterval(clock);
    const s = f.ledger();
    const note = JSON.stringify([kind, sent, f.flags.cancels, s.owned, s.job!.message, s.job!.pushChecks]);
    t.diagnostic(note);
    assert.ok(sent, note);
    if (hostile) {
      assert.equal(f.flags.cancels, 1, note);
      assert.ok(sent <= (kind === 'single-churn' ? 2 * LIVE_REREAD_MAX : 1), note);
      if (kind === 'single-churn' && filled === '6') assert.deepEqual([s.job!.status, s.owned.GATE, s.owned.BINANCE], ['running', '10', '-10'], note);
      else assert.deepEqual([s.owned.GATE, s.owned.BINANCE], [filled, filled === '6' ? '-6' : '0'], note);
      return;
    }
    assert.equal(f.flags.cancels, 0, note);
    assert.equal(s.job!.status, kind === 'pooled-enough' ? 'paused' : 'running', note);
    if (kind === 'pooled-enough') assert.match(s.job!.message, /可用保证金不足（含剩余计划.*双腿已配平/, note);
    assert.deepEqual([s.owned.GATE, s.owned.BINANCE], ['10', '-10'], note);
  });
}

for (const [kind, filled] of (['persistent', 'debt', 'negative', 'empty', 'blocked'] as const).flatMap(k => (['0.4', '6'] as const).map(q => [k, q] as const))) {
  test('活单期间资产持续变化或变差仍撤单 ' + kind + ' ' + filled, { timeout: 15_000 }, async t => {
    t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
    const f = await exchange(t, undefined, { autoResume: false, pause: async ms => {
      t.mock.timers.tick(ms);
      await delay(1);
      f.publish('GATE'); f.publish('BINANCE');
    } });
    await f.start({ qty: '20' });
    f.flags.initial = '20';
    f.hooks.restAssets = poolRows;
    let live = 0, clock: ReturnType<typeof setInterval> | undefined;
    t.after(() => clearInterval(clock));
    f.flags.onMaker = o => {
      f.fill(o, filled);
      f.hooks.beforeAccount = async () => {
        if (f.flags.cancels) return;
        live++;
        if (kind === 'persistent') f.push('asset', { ...usdcCash, price: String(1 + live / 1e6) });
        if (kind === 'debt') f.push('asset', { ...usdcDebt, liability: '11', balance: '-11', available_balance: '-11', equity: '-11' });
        if (kind === 'negative') f.push('asset', { ...usdcCash, coin: 'BTC', balance: '-1', available_balance: '-1', equity: '-1' });
        if (kind === 'empty') f.push('asset', { ...usdcCash, available_balance: '0' });
        if (kind === 'blocked') { f.flags.margin = '0'; f.push('asset', usdcCash); }
      };
      clock = setInterval(() => { t.mock.timers.tick(20); f.publish('GATE'); f.publish('BINANCE'); }, 10);
    };
    await f.service.tick();
    clearInterval(clock);
    const note = JSON.stringify([kind, live, f.flags.cancels, f.ledger().job!.message, f.ledger().job!.pushChecks]);
    assert.equal(f.flags.cancels, 1, note);
    assert.ok(live <= (kind === 'persistent' ? LIVE_REREAD_MAX + 1 : 1), note);
    assert.equal(f.dispatched.filter(o => o.type !== 'MARKET').length, 1, note);
    assert.ok(f.dispatched.filter(o => o.type === 'MARKET').reduce((n, o) => n.plus(o.qty), new D(0)).lte(filled), note);
  });
}

for (const [kind, extra] of [['price', ''], ['expire', ''], ['stop', ''], ['adverse', '']] as const) {
  test('零头等待期间价格、到期、停止和逆价 ' + kind + extra, { timeout: 15_000 }, async t => {
    t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
    const f = await exchange(t, undefined, { autoResume: false, pause: async ms => {
      t.mock.timers.tick(ms);
      await delay(1);
      f.publish('GATE'); f.publish('BINANCE');
    } });
    const id = await f.start({ qty: '20', slippageBps: '100' });
    let clock: ReturnType<typeof setInterval> | undefined, from = 0, cancelledAt = 0, acted: Promise<unknown> | undefined;
    t.after(() => clearInterval(clock));
    // 最低名义额 5，成交 0.5 股在买一 9.99 时不足，买一 10.01 时足够。
    if (kind === 'price') { f.flags.gateAsk = '9.97'; f.flags.shortBid = '9.98'; }
    f.flags.onCancel = o => { cancelledAt ||= Date.now(); f.cancel(o); };
    f.flags.onMaker = o => {
      from = Date.now();
      f.fill(o, kind === 'price' ? '0.5' : '0.4');
      clock = setInterval(() => {
        t.mock.timers.tick(100);
        const waited = Date.now() - from;
        if (kind === 'price' && waited >= 4000) f.flags.shortBid = '10.02';
        if (kind === 'adverse' && waited >= 4000) f.flags.shortBid = '9.5';
        if (kind === 'stop' && waited >= 4000) acted ??= f.stop(id);
        f.publish('GATE'); f.publish('BINANCE');
        if (kind === 'price' && f.dispatched.length > 1 && o.state === 'PARTIALLY_FILLED') f.fill(o, o.qty);
      }, 10);
    };
    await f.service.tick();
    clearInterval(clock);
    await acted;
    const s = f.ledger(), markets = f.dispatched.filter(o => o.type === 'MARKET').map(o => o.qty);
    const note = JSON.stringify([kind, cancelledAt - from, markets, s.owned, s.job!.message, s.job!.pushChecks]);
    if (kind === 'price') {
      assert.equal(markets[0], '0.5', note);
      assert.ok(new D(s.owned.GATE).plus(s.owned.BINANCE).isZero(), note);
      return;
    }
    assert.equal(f.flags.cancels, 1, note);
    assert.deepEqual(markets, [], note);
    assert.deepEqual([s.owned.GATE, s.owned.BINANCE], ['0.4', '0'], note);
    const waited = cancelledAt - from;
    if (kind === 'expire') assert.ok(waited >= 29_000 && waited < 35_000, note);
    else assert.ok(waited >= 4000 && waited < 6000, note);
  });
}
