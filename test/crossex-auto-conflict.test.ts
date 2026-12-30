import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { digest } from '../src/crossex/ledger.ts';
import { exchange, type Sim } from './crossex-ws-fixture.ts';

async function paired(t: TestContext, variant: 'first' | 'last' | 'split' | 'hedge' | 'partial' | 'trade' = 'first') {
  const last = variant === 'last';
  const split = !last && variant !== 'first';
  const waits: number[] = [];
  const hooks = { during: async () => {}, denyOpen: false };
  const f = await exchange(t, undefined, {
    checkL205() { if (hooks.denyOpen) throw new Error('blocked'); },
    async pause(ms) {
      if (ms !== 3000) return;
      waits.push(ms);
      await hooks.during();
      t.mock.timers.tick(ms);
    },
  });
  f.hooks.createOnFill = true;
  const id = await f.start({ qty: '400', slice: '200' });
  if (last) {
    await f.service.tick();
    t.mock.timers.tick(1000);
  }
  if (split) f.flags.onMaker = o => f.fill(o, '100');
  f.flags.onIoc = o => {
    const gate = f.orders[last ? 2 : 0];
    if (split && f.orders.length === 2) {
      f.fill(o, o.qty);
      t.mock.timers.tick(1);
      f.fill(gate, gate.qty);
      f.publish('BINANCE');
      return;
    }
    // An earlier conflicting push arrives while the full Gate fill is retained.
    if (variant === 'hedge') f.push('order', { ...f.orders[1], text: 'foreign' });
    else f.push('order', { ...gate, executed_avg_price: '9.98', update_time: String(Number(gate.update_time) - 10),
      ...(variant === 'partial' ? { state: 'PARTIALLY_FILLED', executed_qty: '100' } : {}) });
    if (variant === 'trade') f.push('usertrades', {
      user_id: gate.user_id, order_id: gate.order_id, text: gate.text, symbol: gate.symbol, side: gate.side,
      transaction_id: '999', price: gate.price, qty: gate.qty, create_time: gate.update_time,
    });
    f.fill(o, o.qty);
  };
  await f.service.tick();
  const s = f.ledger();
  assert.equal(s.job?.status, 'review', s.job?.message);
  assert.equal(s.pendingConflict, true, s.job?.message);
  assert.equal(s.job?.makerFilled, '200');
  const done = last ? '400' : '200';
  assert.equal(s.job?.done, done);
  assert.deepEqual(s.owned, { GATE: done, BINANCE: '-' + done, OKX: '0' });
  assert.equal(s.job?.ioc, null);
  f.flags.onIoc = o => f.fill(o, o.qty);
  f.rest.length = 0;
  return { f, waits, hooks, id };
}

test('KORU 满成挂单冲突按原号核实两腿，双读后零增量结清并按原间隔续批', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const { f, waits } = await paired(t);
  assert.equal((await f.state()).autoRecovering, true);
  await f.service.tick();
  const s = f.ledger();
  assert.equal(s.job?.status, 'running', s.job?.message);
  assert.deepEqual(waits, [3000]);
  assert.equal(s.pendingConflict, false);
  assert.equal(s.job?.pending, null);
  assert.equal(s.job?.done, '200');
  assert.equal(s.job?.batches, 1);
  assert.equal(s.job?.nextAt, Date.now() + 1000);
  assert.deepEqual(s.owned, { GATE: '200', BINANCE: '-200', OKX: '0' });
  assert.equal(f.orders.length, 2);
  assert.equal(f.flags.cancels, 0);
  assert.deepEqual(f.rest.filter(r => r.startsWith('GET orders/')), ['GET orders/100', 'GET orders/101']);
  assert.match(s.job!.pushChecks![0].result, /已自动核清挂单冲突/);
  await f.service.tick();
  assert.equal(f.orders.length, 2);
  t.mock.timers.tick(1000);
  await f.service.tick();
  assert.equal(f.ledger().job?.status, 'completed', f.ledger().job?.message);
  assert.equal(f.ledger().job?.done, '400');
  assert.equal(f.orders.length, 4);
});

function manual(f: Sim) {
  const s = f.ledger();
  assert.equal(s.job?.status, 'review', s.job?.message);
  assert.equal(s.pendingConflict, true);
  assert.equal(s.job?.pending?.text, f.orders[0].text);
  assert.equal(s.job?.done, '200');
  assert.equal(s.job?.batches, 0);
  assert.equal(s.job?.autoResume, undefined);
  assert.equal(f.orders.length, 2);
  assert.equal(f.flags.cancels, 0);
  assert.deepEqual(s.owned, { GATE: '200', BINANCE: '-200', OKX: '0' });
}

test('CX-KORU-CONFLICT-BASIS 满成冲突重启双读后只沿用本批原空腿，缺证、异号或错批不得续单', async t => {
  for (const scene of ['原仓', '原有依据', '缺证', '错批', '异任务', '异绑定', '已有异号',
    '建仓过早', '晚于首笔对冲', '双读间换回原号', '续批前换仓']) {
    await t.test(scene, async t => {
      t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
      const { f, hooks, waits } = await paired(t, 'split');
      const prior = f.ledger(), row = prior.pendingMakerRecheck!.positions!.BINANCE!;
      assert.deepEqual(row, [f.ids.BINANCE, f.orders[1].update_time]);
      const expected = digest(JSON.stringify([prior.binding!.uid, 'BINANCE', row]));
      const different = digest(JSON.stringify([prior.binding!.uid, 'BINANCE', ['799', row[1]]]));
      if (scene === '原有依据') f.mutateLedger(s => { s.job!.autoResume!.koruBasis!.short = expected; });
      if (scene === '缺证') f.mutateLedger(s => { delete s.pendingMakerRecheck!.positions!.BINANCE; });
      if (scene === '错批') f.mutateLedger(s => { s.job!.autoResume!.koruBasis!.text = 'koru-m-other'; });
      if (scene === '异任务') f.mutateLedger(s => { s.job!.autoResume!.koruBasis!.job = 'other'; });
      if (scene === '异绑定') f.mutateLedger(s => { s.job!.autoResume!.koruBasis!.binding = 'other'; });
      if (scene === '已有异号') f.mutateLedger(s => { s.job!.autoResume!.koruBasis!.short = different; });
      if (scene === '建仓过早' || scene === '晚于首笔对冲') {
        const created = scene === '建仓过早' ? String(Number(row[1]) - 1000) : f.orders[2].update_time;
        f.mutateLedger(s => { s.pendingMakerRecheck!.positions!.BINANCE![1] = created; });
        f.hooks.restPosition = p => p.symbol.startsWith('BINANCE_') ? { ...p, create_time: created } : p;
      }
      if (scene === '双读间换回原号') hooks.during = async () => {
        f.ids.BINANCE = '799';
        await f.state();
        f.ids.BINANCE = row[0];
      };
      f.restart();
      await f.service.tick();
      const checked = f.ledger();
      assert.equal(checked.job!.done, '200');
      assert.equal(f.orders.length, 3);
      const resume = scene === '原仓' || scene === '原有依据';
      if (resume || scene === '续批前换仓') {
        assert.deepEqual(waits, [3000]);
        assert.equal(checked.job!.autoResume?.koruBasis?.short, expected, checked.job!.message);
        assert.equal(checked.job!.pending, null);
        assert.equal(checked.job!.batches, 1);
        if (scene === '续批前换仓') f.ids.BINANCE = '799';
        f.flags.onMaker = o => f.fill(o, o.qty);
      } else {
        assert.equal(checked.job!.status, 'review', checked.job!.message);
        assert.equal(checked.job!.pending?.text, f.orders[0].text);
        assert.equal(checked.job!.autoResume, undefined);
        assert.ok(checked.pendingConflict);
        f.restart();
      }
      t.mock.timers.tick(1000);
      await f.service.tick();
      const after = f.ledger();
      assert.equal(f.orders.length, resume ? 5 : 3, after.job!.message);
      assert.equal(after.job!.done, resume ? '400' : '200');
      assert.deepEqual(after.owned, f.qty);
    });
  }
});

test('CX-KORU-CONFLICT-RESTART 满成冲突核清前后见到换仓立即撤权，重启读回原号也不得续批', async t => {
  for (const stage of ['核清前', '核清后', '核清后先重启']) for (const scene of ['BINANCE', 'GATE', '同仓'] as const) {
    await t.test(stage + ' ' + scene, async t => {
      t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
      const { f, waits } = await paired(t, 'split');
      const checked = stage !== '核清前';
      if (checked) {
        await f.service.tick();
        if (stage === '核清后先重启') {
          f.restart();
          await f.service.tick();
        }
        assert.equal(f.ledger().job!.status, 'running');
        assert.deepEqual(waits, [3000]);
      }
      t.mock.timers.tick(50);
      let observed = false;
      f.hooks.restPosition = p => {
        if (!p.symbol.startsWith((scene === '同仓' ? 'BINANCE' : scene) + '_')) return p;
        observed = true;
        if (scene === '同仓') return p;
        if (stage === '核清后先重启') return scene === 'GATE' ? { ...p, create_time: String(Date.now()) } : { ...p, position_id: '799' };
        return { ...p, position_id: '799', create_time: String(Date.now()) };
      };
      await f.state();
      assert.ok(observed);
      const seen = f.ledger();
      f.restart();
      f.hooks.restPosition = p => p;
      f.flags.onMaker = o => f.fill(o, o.qty);
      await f.service.tick();
      t.mock.timers.tick(2000);
      await f.service.tick();
      const after = f.ledger();
      assert.deepEqual(f.orders.map(o => [o.time_in_force, o.qty]), [
        ['POC', '200'], ['IOC', '100'], ['IOC', '100'], ...(scene === '同仓' ? [['POC', '200'], ['IOC', '200']] : []),
      ], after.job!.message);
      assert.equal(after.job!.done, scene === '同仓' ? '400' : '200');
      assert.deepEqual(after.owned, f.qty);
      if (scene === '同仓') {
        assert.ok(seen.job!.autoResume);
        assert.equal(after.job!.status, 'completed');
        assert.deepEqual(waits, [3000]);
        return;
      }
      for (const s of [seen, after]) {
        assert.equal(s.job!.autoResume, undefined);
        assert.equal(s.job!.status, 'review');
        assert.equal(s.pendingConflict, !checked);
        assert.equal(s.job!.pending?.text, checked ? undefined : f.orders[0].text);
        assert.equal(s.job!.batches, checked ? 1 : 0);
      }
    });
  }
});

test('满成冲突在重启后仍能核实。已达目标只结束，不多发一批', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const { f } = await paired(t, 'last');
  f.restart();
  await f.service.tick();
  const s = f.ledger();
  assert.equal(s.job?.status, 'completed', s.job?.message);
  assert.equal(s.job?.batches, 2);
  assert.equal(s.job?.done, '400');
  assert.equal(s.job?.pending, null);
  assert.equal(s.pendingConflict, false);
  assert.equal(f.orders.length, 4);
});

test('两笔增量对冲都须按原号复查，页面历史被截断也不会少算或重复入账', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const { f } = await paired(t, 'split');
  f.mutateLedger(s => { s.job!.lastOrders.length = 0; });
  f.restart();
  await f.service.tick();
  const s = f.ledger();
  assert.equal(s.job?.status, 'running', s.job?.message);
  assert.equal(s.job?.done, '200');
  assert.equal(s.job?.batches, 1);
  assert.equal(f.orders.length, 3);
  assert.deepEqual(f.rest.filter(r => r.startsWith('GET orders/')).sort(), ['GET orders/100', 'GET orders/101', 'GET orders/102']);
});

test('分两次各成交 100 股，冲突后补到一笔 200 股的逐笔不能按总量解除', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const { f } = await paired(t, 'split');
  const gate = f.orders[0];
  f.mutateLedger(s => {
    s.pendingTrades['trade-999'] = { tradeId: '999', orderId: gate.order_id, tradePrice: gate.price,
      filled: '200', at: Number(gate.update_time) };
  });
  f.restart();
  await f.service.tick();
  const s = f.ledger();
  assert.equal(s.job?.status, 'review', s.job?.message);
  assert.equal(s.pendingConflict, true);
  assert.equal(s.job?.autoResume, undefined);
});

for (const variant of ['hedge', 'partial', 'legacy', 'interrupted', 'trade'] as const) {
  test('旧冲突、同批已结清对冲身份冲突、分段成交均价矛盾均保留人工核验：' + variant, async t => {
    t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
    const { f } = await paired(t, variant === 'legacy' || variant === 'interrupted' ? 'first' : variant);
    if (variant === 'legacy' || variant === 'interrupted') f.mutateLedger(s => {
      delete s.pendingMakerRecheck;
      if (variant === 'interrupted') s.job!.status = 'running';
    });
    f.restart();
    await f.service.tick();
    const state = await f.state();
    assert.equal(state.autoRecovering, false);
    assert.equal(state.pendingConflict, true);
    assert.equal(state.job?.status, 'review');
    assert.doesNotMatch(state.job!.message, /正在自动核对/);
    assert.equal(f.rest.filter(path => path.includes('orders/')).length, 0);
  });
}

test('缺原持仓编号时，首次入账时间仍能证明现仓创建不晚于满成，允许原号回读时间变晚', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const { f } = await paired(t);
  assert.equal(f.ledger().pendingMakerRecheck?.firstGateFillAt, Number(f.orders[0].update_time));
  f.mutateLedger(s => { delete s.pendingMakerRecheck!.positions!.GATE; });
  f.restart();
  t.mock.timers.tick(6000);
  f.hooks.lookupReply = o => o === f.orders[0] ? { ...o, update_time: String(Date.now()) } : o;
  await f.service.tick();
  assert.equal(f.ledger().job?.status, 'running', f.ledger().job?.message);
});

for (const failure of ['查无', '原单非终态', '原单均价变化', '对冲回报不符', '挂单列表截断', '第二次读到挂单',
  '首次读取前同量换仓', '成交时持仓编号不同', '满成回读时间晚于换仓', '同身份创建晚于首次满成',
  '实仓不符', '同量换仓', '缺持仓身份', '持仓早于成交', '杠杆变化', 'L205 拒绝', '主动暂停', '急停', '授权到期', '核验中断重启'] as const) {
  test('满成冲突复核转人工且重启不重试：' + failure, async t => {
    t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
    const { f, id, hooks } = await paired(t);
    if (failure === '查无') f.flags.missing = 'POC';
    if (failure === '原单非终态') f.hooks.lookupReply = o => o === f.orders[0]
      ? { ...o, state: 'PARTIALLY_FILLED', executed_qty: '100' } : o;
    if (failure === '原单均价变化') f.hooks.lookupReply = o => o === f.orders[0] ? { ...o, executed_avg_price: '9.97' } : o;
    if (failure === '对冲回报不符') f.hooks.lookupReply = o => o === f.orders[1] ? { ...o, executed_avg_price: '9.97' } : o;
    if (failure === '挂单列表截断') f.hooks.openHeaders = { 'X-Pagination-Total': '2' };
    if (failure === '缺持仓身份') f.hooks.omitId = true;
    if (failure === '首次读取前同量换仓') {
      t.mock.timers.tick(5000);
      const created = String(Date.now());
      f.ids.BINANCE = '123';
      f.hooks.restPosition = r => r.symbol.startsWith('BINANCE_') ? { ...r, create_time: created } : r;
    }
    if (failure === '成交时持仓编号不同') {
      assert.equal(f.ledger().pendingMakerRecheck?.positions?.GATE?.[0], f.ids.GATE);
      f.ids.GATE = '123';
    }
    if (failure === '满成回读时间晚于换仓' || failure === '同身份创建晚于首次满成') {
      t.mock.timers.tick(5000);
      const created = String(Date.now());
      f.mutateLedger(s => {
        if (failure === '满成回读时间晚于换仓') delete s.pendingMakerRecheck!.positions!.GATE;
        else s.pendingMakerRecheck!.positions!.GATE = ['123', created];
      });
      f.restart();
      t.mock.timers.tick(1000);
      f.hooks.restPosition = r => r.symbol.startsWith('GATE_') ? { ...r, create_time: created, position_id: '123' } : r;
      f.hooks.lookupReply = o => o === f.orders[0] ? { ...o, update_time: String(Date.now()) } : o;
    }
    if (failure === '持仓早于成交') f.hooks.restPosition = r => ({ ...r, update_time: String(Date.now() - 1000) });
    if (failure === 'L205 拒绝') hooks.denyOpen = true;
    if (failure === '核验中断重启') {
      f.mutateLedger(s => { s.job!.autoResume!.checkingConflict = true; });
      f.restart();
    }
    hooks.during = async () => {
      if (failure === '第二次读到挂单') f.hooks.openOrders = () => [{ ...f.orders[0], state: 'OPEN', executed_qty: '0', executed_avg_price: '0' }];
      if (failure === '实仓不符') f.qty.GATE = '201';
      if (failure === '同量换仓') f.ids.BINANCE = '123';
      if (failure === '杠杆变化') f.flags.trackRisk = 'leverage';
      if (failure === '主动暂停') await f.pause(id);
      if (failure === '急停') f.service.preemptInFlight();
      if (failure === '授权到期') t.mock.timers.tick(86_400_000);
    };
    await f.service.tick();
    manual(f);
    if (failure === '主动暂停') assert.match(f.ledger().job!.message, /已停止自动恢复/);
    f.rest.length = 0;
    t.mock.timers.tick(60000);
    await f.service.tick();
    f.restart();
    await f.service.tick();
    manual(f);
    assert.equal(f.rest.filter(path => path.includes('orders/')).length, 0);
  });
}

test('身份冲突、未决对冲、非分批、证据回退或已撤销授权时不能启动满成冲突自动复核', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const { f } = await paired(t);
  const base = f.ledger();
  for (const edit of [
    (s: typeof base) => { s.pendingIdentityConflict = true; },
    (s: typeof base) => { s.pendingOrderRegressed = true; },
    (s: typeof base) => { s.pendingMakerRecheck = {}; },
    (s: typeof base) => { delete s.pendingMakerRecheck!.firstGateFillAt; },
    (s: typeof base) => { s.pendingReads = 1; },
    (s: typeof base) => { s.job!.plan.slice = '400'; },
    (s: typeof base) => { s.job!.ioc = s.job!.lastOrders[0]; },
    (s: typeof base) => { s.job!.makerFilled = '199'; },
    (s: typeof base) => { s.owned.BINANCE = '-199'; },
    (s: typeof base) => { delete s.job!.autoResume; },
  ]) {
    f.mutateLedger(s => { Object.assign(s, structuredClone(base)); edit(s); });
    f.restart();
    assert.equal((await f.state()).autoRecovering, false, String(edit));
  }
});
