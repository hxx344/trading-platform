import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { D } from '../src/crossex/guards.ts';
import { koruDispatchGuard, recordKoruBasis } from '../src/crossex/koru-basis.ts';
import type { Book } from '../src/crossex/ledger.ts';
import { legacyKoruPair, legacyKoruSymbol } from '../src/crossex/pair.ts';
import { projectAccount } from '../src/crossex/portfolio-account.ts';
import { withPositionEvidence } from './crossex-positions-fixture.ts';
import { exchange, type Sim } from './crossex-ws-fixture.ts';

// 走真实 HTTP 客户端解析 FOK，不生成挂单路径特有的私有 WS 帧。
async function fok(t: TestContext, autoResume = true, pause?: (ms: number) => Promise<void>) {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const f = await exchange(t, undefined, { autoResume, pause: pause ?? (async ms => t.mock.timers.tick(ms)) });
  f.flags.onMaker = o => {
    const v = o.exchange_type as 'GATE' | 'BINANCE';
    f.qty[v] = new D(f.qty[v]).plus(new D(o.qty).times(o.side === 'BUY' ? 1 : -1)).toFixed();
    Object.assign(o, { state: 'FILLED', executed_qty: o.qty, executed_avg_price: o.price, update_time: String(Date.now()) });
  };
  return f;
}

async function paired(f: Sim) {
  await f.start({ mode: 'fok', qty: '45', slice: '45' });
  await f.service.tick();
  assert.equal(f.ledger().job!.status, 'completed', f.ledger().job!.message);
  assert.deepEqual(f.ledger().owned, { GATE: '45', BINANCE: '-45', OKX: '0' });
}

test('本组尚未开仓时保留全户共享腿身份，同量换号不当成首次建仓', async t => {
  const f = await fok(t);
  await f.start({ mode: 'fok', qty: '30', slice: '15' });
  const state = f.ledger(), symbol = legacyKoruSymbol('GATE');
  const peer = { ...state, job: null, activePair: legacyKoruPair('OKX'),
    owned: { GATE: '6', BINANCE: '0', OKX: '-6' }, ownedBySymbol: undefined };
  const full = (id: string) => withPositionEvidence({
    uid: state.binding!.uid, at: Date.now(), equity: '200', available: '100', initialMargin: '0',
    positions: peer.owned, openOrders: [], openBlocked: null, risks: {}, leverage: { GATE: '10', BINANCE: '10', OKX: '10' },
  }, { [symbol]: [id, '1600000000000'] });
  let latest = await full('100');
  const scope = { self: () => state, peers: () => [peer], availableDebit: () => '0', observe() {} };
  const account = projectAccount(latest, scope);
  assert.equal(account.positions.GATE, '0');
  recordKoruBasis(state, { text: 'koru-f-11111111-1111-4111-8111-111111111111', venue: 'GATE',
    side: 'BUY', qty: '15', price: '10', reduceOnly: false, tif: 'FOK' }, account);
  assert.ok(state.job!.autoResume!.koruBasis!.gate);
  assert.equal(state.job!.autoResume!.koruBasis!.flatGate, false);
  let revoked = 0;
  const check = koruDispatchGuard({ book: { state } as Book, latestAccount: () => latest,
    positionEpoch: () => 0, positionStateEpoch: () => 0 }, () => { revoked++; });
  check(account);
  latest = await full('200');
  assert.throws(() => check(projectAccount(latest, scope)), /GATE 持仓编号/);
  assert.equal(revoked, 1);
});

test('CX-KORU-GUARD 首腿、双 FOK 对冲与挂单 IOC 临发遇换号均停发，独立于自动续跑', async t => {
  for (const mode of ['fok', 'maker', 'rpi'] as const) for (const side of ['首腿', '对冲'] as const) {
    await t.test(mode + side, async t => {
      const f = await fok(t);
      await paired(f);
      if (mode !== 'fok') f.flags.onMaker = o => f.fill(o, o.qty);
      await f.start({ mode, action: 'close', qty: '30', slice: '15' });
      const count = f.orders.length, venue = side === '首腿' ? 'GATE' : 'BINANCE';
      let seen = false;
      f.hooks.beforePlace = async i => {
        if (i.venue !== venue || seen) return;
        const job = f.ledger().job!;
        assert.equal((i.tif === 'IOC' ? job.ioc : job.pending)?.text, i.text);
        const original = f.ids[venue];
        f.ids[venue] = '9521';
        await f.state();
        f.ids[venue] = original;
        await f.state();
        seen = true;
      };
      await f.service.tick();
      const after = f.ledger();
      assert.ok(seen, after.job!.message);
      assert.equal(f.orders.length, count + (side === '首腿' ? 0 : 1), after.job!.message);
      assert.equal(after.job!.autoResume, undefined);
      assert.equal(after.job!.done, '0');
      f.restart();
      t.mock.timers.tick(4000);
      await f.service.tick();
      assert.equal(f.orders.length, count + (side === '首腿' ? 0 : 1));
    });
  }
  for (const single of [true, false]) await t.test(single ? '单批' : '关闭自动续跑', async t => {
    const f = await fok(t, single);
    await f.start({ mode: 'fok', qty: single ? '15' : '30', slice: '15' });
    assert.equal(f.ledger().job!.autoResume, undefined);
    f.hooks.beforePlace = async i => {
      if (i.venue !== 'BINANCE') return;
      f.ids.GATE = '9521';
      await f.state();
    };
    await f.service.tick();
    assert.equal(f.orders.length, 1, f.ledger().job!.message);
    assert.equal(f.ledger().owned.BINANCE, '0');
  });
});

test('CX-KORU-GUARD 只减取价或排队时 Gate 换号永久撤销回补，重启只可减原空腿', async t => {
  for (const phase of ['取价', '排队']) await t.test(phase, async t => {
    t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
    const f = await exchange(t);
    await f.start({ qty: '20', slice: '20' });
    await f.service.tick();
    f.flags.gateMinNotional = '1';
    await f.start({ action: 'close', qty: '20', slice: '10' }, true);
    f.flags.onIoc = o => { f.fill(o, '9.8'); f.cancel(o); f.flags.denied = 'IOC'; };
    await f.service.tick();
    f.flags.denied = '';
    assert.deepEqual(f.ledger().owned, { GATE: '10', BINANCE: '-10.2', OKX: '0' });
    let seen = false;
    const change = async () => {
      if (seen) return;
      f.ids.GATE = '9521';
      await f.state();
      seen = true;
    };
    if (phase === '取价') {
      const read = f.market.readQuote!.bind(f.market);
      f.market.readQuote = async (...args) => {
        const quote = await read(...args);
        await new Promise(resolve => setTimeout(resolve, 25));
        await change();
        return quote;
      };
    } else f.hooks.beforePlace = change;
    const attempts: string[] = [];
    f.hooks.restPlace = o => {
      attempts.push(o.side + ' ' + o.symbol + ' ' + o.qty);
      if (o.text.startsWith('koru-br-')) return Response.json({ label: 'TRADE_ORDER_AMOUNT_MIN_ERROR' }, { status: 422 });
    };
    await f.service.tick();
    assert.ok(seen);
    assert.equal(attempts.length, 0);
    const stopped = f.ledger().job!;
    f.ids.GATE = '10';
    f.restart();
    t.mock.timers.tick(4000);
    await f.service.tick();
    assert.deepEqual(attempts, ['BUY BINANCE_FUTURE_KORU_USDT 0.2'], f.ledger().job!.message);
    assert.equal(stopped.autoResume!.restoreClose, undefined);
    f.hooks.restPlace = () => undefined;
    t.mock.timers.tick(4000);
    await f.service.tick();
    assert.equal(f.ledger().owned.BINANCE, '-10');
    assert.equal(f.ledger().job!.autoResume, undefined);
  });
});

test('CX-KORU-GUARD 首批配平后先验原仓和更新时间，换号或缺证不得平下一批', async t => {
  for (const issue of ['GATE', 'BINANCE', '缺证', '滞后', '同仓'] as const) await t.test(issue, async t => {
    const f = await fok(t);
    await paired(f);
    await f.start({ mode: 'fok', action: 'close', qty: '30', slice: '15' });
    await f.service.tick();
    assert.equal(f.ledger().job!.done, '15', f.ledger().job!.message);
    const count = f.orders.length;
    if (issue === 'GATE' || issue === 'BINANCE') f.ids[issue] = '200';
    if (issue === '缺证') f.hooks.omitId = true;
    if (issue === '滞后') f.hooks.restPosition = o => ({ ...o, update_time: o.create_time });
    t.mock.timers.tick(1500);
    await f.service.tick();
    assert.equal(f.orders.length, count + (issue === '同仓' ? 2 : 0), f.ledger().job!.message);
    assert.equal(f.ledger().job!.done, issue === '同仓' ? '30' : '15');
    if (issue === 'GATE' || issue === 'BINANCE') assert.equal(f.ledger().job!.autoResume, undefined);
  });
});

test('CX-KORU-WAIT 空仓首成交等待核仓时换号，不得按最后读数重新建立原仓依据', async t => {
  for (const rewind of [true, false]) await t.test(rewind ? '同毫秒读回原号' : '换号', async t => {
    const f = await fok(t, true, async ms => {
      if (ms !== 250 || f.qty.GATE !== '0') return;
      f.qty.GATE = '15';
      f.ids.GATE = '100';
      await f.state();
      f.ids.GATE = '200';
      if (rewind) {
        await f.state();
        f.ids.GATE = '100';
      }
    });
    await f.start({ mode: 'fok', qty: '30', slice: '15' });
    const fill = f.flags.onMaker;
    f.flags.onMaker = o => { fill(o); if (o.exchange_type === 'GATE') f.qty.GATE = '0'; };
    await f.service.tick();
    assert.equal(f.qty.GATE, '15');
    assert.equal(f.orders.length, 1, f.ledger().job!.message);
    assert.equal(f.ledger().job!.autoResume, undefined);
  });
});

test('CX-KORU-PRIVATE 私有快路 IOC 临发核对全户换号及数量反证，原仓不增加查仓', async t => {
  for (const mode of ['maker', 'rpi'] as const) for (const scene of ['换号', '减量', '意外空腿', '同仓', '仅推送']) {
    await t.test(mode + ' ' + scene, async t => {
      t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
      const f = await exchange(t);
      await f.start({ mode, qty: '20', slice: '10' });
      let checked = false;
      f.hooks.beforePlace = async intent => {
        if (intent.tif !== 'IOC') return;
        assert.equal(f.ledger().job!.ioc?.text, intent.text);
        assert.equal(f.ledger().owned.GATE, '10');
        if (scene === '换号') f.ids.GATE = '731';
        if (scene === '减量') f.qty.GATE = '3';
        if (scene === '意外空腿') f.qty.BINANCE = '-4';
        if (scene !== '仅推送') await f.state();
        checked = true;
      };
      await f.service.tick();
      const { job, owned } = f.ledger();
      assert.ok(checked, job!.message);
      if (scene === '同仓' || scene === '仅推送') {
        assert.equal(f.orders.length, 2, job!.message);
        assert.equal(job!.done, '10');
        assert.equal(job!.status, 'running');
        assert.ok(job!.autoResume);
        assert.equal(owned.BINANCE, '-10');
        if (scene === '仅推送') assert.deepEqual(f.reads, [[]]);
        return;
      }
      assert.equal(f.orders.length, 1, job!.message);
      assert.equal(job!.done, '0');
      assert.equal(job!.autoResume, undefined);
      assert.equal(job!.status, 'review');
      assert.deepEqual(owned, { GATE: '10', BINANCE: '0', OKX: '0' });
      f.ids.GATE = '10';
      f.qty.GATE = '10';
      f.qty.BINANCE = '0';
      f.restart();
      t.mock.timers.tick(4000);
      await f.service.tick();
      assert.equal(f.orders.length, 1);
    });
  }
});

test('同毫秒私有分段对冲只核新到的全户反证，首个 IOC 前快照不否决后续增量', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const f = await exchange(t);
  f.flags.onMaker = o => f.fill(o, '6');
  f.flags.onIoc = o => {
    f.fill(o, o.qty);
    if (o.qty === '6') f.fill(f.orders[0], '10');
  };
  await f.start({ mode: 'maker', qty: '20', slice: '10' });
  let count = 0;
  f.hooks.beforePlace = async intent => {
    if (intent.tif === 'IOC' && ++count === 1) await f.state();
  };
  await f.service.tick();
  const { job, owned } = f.ledger();
  assert.deepEqual(f.orders.map(o => o.qty), ['10', '6', '4'], job!.message);
  assert.deepEqual(owned, { GATE: '10', BINANCE: '-10', OKX: '0' });
  assert.equal(job!.done, '10');
  assert.ok(job!.autoResume);
});

test('CX-KORU-ZERO-TIME 已有仓位零成交撤单不产生新的成交时间，保留原暂停原因', async t => {
  for (const mode of ['maker', 'rpi'] as const) await t.test(mode, async t => {
    t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
    const f = await exchange(t);
    await f.start({ mode, qty: '10', slice: '10' });
    await f.service.tick();
    assert.equal(f.ledger().job!.status, 'completed');
    const updated = String(Date.now());
    f.hooks.restPosition = row => ({ ...row, update_time: updated });
    t.mock.timers.tick(100);
    await f.start({ mode, qty: '20', slice: '10' });
    f.flags.onMaker = o => {
      f.push('order', o);
      setTimeout(() => { t.mock.timers.tick(2500); f.cancel(o); }, 20);
    };
    await f.service.tick();
    const { job, owned } = f.ledger();
    assert.equal(f.orders.length, 3, job!.message);
    assert.equal(f.orders.at(-1)!.executed_qty, '0');
    assert.deepEqual(owned, { GATE: '10', BINANCE: '-10', OKX: '0' });
    assert.equal(job!.status, 'paused', job!.message);
    assert.match(job!.message, /提前结束/);
    assert.equal(job!.done, '0');
    assert.equal(job!.autoResume?.koruBasis?.gateAt, undefined);
  });
});

test('已有配对持仓在平仓首读缺号，核实前不发首腿，重启后也不追认新号', async t => {
  const f = await exchange(t);
  await f.start({ qty: '20', slice: '20' });
  await f.service.tick();
  const before = f.orders.length;
  assert.deepEqual(f.ledger().owned, { GATE: '20', BINANCE: '-20', OKX: '0' });
  await f.start({ action: 'close', qty: '20', slice: '10' }, false);
  f.hooks.omitId = true;
  await f.service.tick();
  const stopped = f.ledger().job!;
  assert.equal(f.orders.length, before, stopped.message);
  assert.equal(stopped.status, 'review');
  assert.equal(stopped.autoResume, undefined);
  assert.match(stopped.message, /持仓编号或创建时间/);
  f.hooks.omitId = false;
  f.ids.BINANCE = '731';
  f.restart();
  await f.service.tick();
  assert.equal(f.orders.length, before);
  assert.equal(f.ledger().job!.done, '0');
  assert.deepEqual(f.ledger().owned, { GATE: '20', BINANCE: '-20', OKX: '0' });
});

test('CX-KORU-SEGMENT 全平重开逐腿固定首次非空回报，首见旧号后换仓或补证不得放行', async t => {
  for (const scene of ['同毫秒换仓', '跨毫秒换仓', '关闭自动续跑', '空腿换仓', '缺仓号', '缺创建时间',
    '二次归零', '合法新号', '合法沿用原号']) await t.test(scene, async t => {
    const target = scene === '空腿换仓' ? 'BINANCE' : 'GATE';
    const valid = scene.startsWith('合法');
    let waiting = false, observed = false, created = '';
    const f = await fok(t, scene !== '关闭自动续跑', async ms => {
      if (!waiting || ms !== 250 || observed) return;
      const quantity = target === 'GATE' ? '15' : '-15';
      f.qty[target] = quantity;
      const fresh = scene === '合法新号' || scene.startsWith('缺');
      f.hooks.restPosition = row => {
        if (!row.symbol.startsWith(target)) return row;
        if (fresh || (observed && scene !== '合法沿用原号')) {
          row.position_id = '731';
          row.create_time = created;
        }
        if (!observed && scene === '缺仓号') delete row.position_id;
        if (!observed && scene === '缺创建时间') delete row.create_time;
        return row;
      };
      await f.state();
      observed = true;
      if (scene === '跨毫秒换仓') t.mock.timers.tick(8);
      if (scene === '二次归零') {
        f.qty[target] = '0';
        await f.state();
        f.qty[target] = quantity;
      }
    });
    f.ids[target] = '701';
    await paired(f);
    await f.start({ mode: 'fok', action: 'close', qty: '45', slice: '45' });
    await f.service.tick();
    assert.equal(f.ledger().job!.status, 'completed');
    assert.equal(f.qty[target], '0');
    const previous = f.orders.length, fill = f.flags.onMaker;
    await f.start({ mode: 'fok', qty: '30', slice: '15' });
    f.flags.onMaker = order => {
      fill(order);
      if (order.exchange_type !== target || waiting) return;
      created = order.update_time;
      f.qty[target] = '0';
      waiting = true;
    };
    await f.service.tick();
    const first = f.ledger().job!;
    assert.ok(observed, first.message);
    const pairedFirst = valid || target === 'BINANCE';
    assert.equal(f.orders.length - previous, pairedFirst ? 2 : 1, first.message);
    assert.equal(first.done, pairedFirst ? '15' : '0');
    if (valid) {
      assert.ok(first.autoResume?.koruBasis?.gate);
      assert.ok(first.autoResume.koruBasis.short);
    } else {
      assert.equal(first.autoResume, undefined, first.message);
      f.hooks.restPosition = row => row;
      f.restart();
    }
    t.mock.timers.tick(4000);
    await f.service.tick();
    const after = f.ledger();
    assert.equal(f.orders.length - previous, valid ? 4 : pairedFirst ? 2 : 1, after.job!.message);
    assert.equal(after.owned.GATE, valid ? '30' : '15');
    assert.equal(after.owned.BINANCE, valid ? '-30' : pairedFirst ? '-15' : '0');
  });
});

test('CX-KORU-WAIT 第五次核仓成功即保存首仓，随后刷新盘口失败或过期可按原仓恢复', async t => {
  for (const kind of ['失败', '过期', '正常']) await t.test(kind, async t => {
    let elapsed = 0;
    const f = await fok(t, true, async ms => {
      t.mock.timers.tick(ms);
      elapsed += ms;
      if (elapsed === 2500) f.qty.GATE = '15';
    });
    await f.start({ mode: 'fok', qty: '30', slice: '15' });
    const fill = f.flags.onMaker;
    f.flags.onMaker = o => {
      fill(o);
      if (o.exchange_type === 'GATE' && !elapsed) f.qty.GATE = '0';
    };
    const read = f.market.readQuote!.bind(f.market);
    let refreshed = false;
    f.market.readQuote = async (...args) => {
      if (elapsed === 2500 && !refreshed) {
        refreshed = true;
        if (kind === '失败') throw new Error('quote failed');
        if (kind === '过期') t.mock.timers.tick(6100);
      }
      return read(...args);
    };
    await f.service.tick();
    assert.ok(refreshed);
    assert.ok(f.ledger().job!.autoResume?.koruBasis?.gate, f.ledger().job!.message);
    assert.equal(f.orders.length, kind === '正常' ? 2 : 1);
    for (let i = 0; i < 5 && f.ledger().job!.status !== 'completed'; i++) {
      t.mock.timers.tick(1500);
      await f.service.tick();
    }
    assert.equal(f.ledger().job!.done, '30', f.ledger().job!.message);
    assert.equal(f.orders.length, 4);
  });
});

test('CX-KORU-WAIT 待核首腿重启只在原号成交与首仓时间相符时恢复，不得凭重启现场追认新仓', async t => {
  for (const issue of ['原仓', '新仓', '无下单前空仓依据', '缺创建时间', '重启首读缺号', '重启首读异号']) await t.test(issue, async t => {
    const f = await fok(t);
    await f.start({ mode: 'fok', qty: '30', slice: '15' });
    f.flags.missing = 'FOK';
    const at = Date.now();
    await f.service.tick();
    const entry = f.ledger().job!.pending!;
    assert.equal(entry.text, f.orders[0].text);
    assert.equal(f.orders.length, 1);
    if (issue === '无下单前空仓依据') f.mutateLedger(s => { delete s.job!.autoResume!.koruBasis!.flatGate; });
    f.flags.missing = '';
    f.hooks.restPosition = o => {
      if (o.symbol.startsWith('GATE')) {
        o.create_time = String(at + (issue === '新仓' ? 1 : 0));
        if (issue === '缺创建时间') delete o.create_time;
      }
      return o;
    };
    f.restart();
    if (issue === '重启首读缺号' || issue === '重启首读异号') {
      const position = f.hooks.restPosition;
      f.hooks.restPosition = row => {
        if (issue === '重启首读缺号') delete row.position_id;
        return position(row);
      };
      f.ids.GATE = '701';
      await f.state();
      f.hooks.restPosition = position;
      f.ids.GATE = '731';
    }
    for (let i = 0; i < 6; i++) {
      t.mock.timers.tick(1500);
      await f.service.tick();
    }
    const after = f.ledger();
    assert.equal(after.job!.pending, null);
    assert.equal(f.orders.filter(o => o.text === entry.text).length, 1);
    assert.equal(f.orders.length, issue === '原仓' ? 4 : 1, after.job!.message);
    assert.equal(after.owned.GATE, issue === '原仓' ? '30' : '15');
    assert.equal(after.owned.BINANCE, issue === '原仓' ? '-30' : '0');
  });
});

test('CX-KORU-SHORT-RECOVER 首次空腿原号跨重启核清，只有原仓证据完整才续批或补齐余量', async t => {
  for (const scene of ['满额', '分段', '缺空仓依据', '创建偏晚', '创建偏早', '异号', '首腿换号', '分段缺空仓依据', '分段创建偏晚']) {
    await t.test(scene, async t => {
      const f = await fok(t);
      await f.start({ mode: 'fok', qty: '30', slice: '15' });
      const read = f.market.readQuote!.bind(f.market), fill = f.flags.onMaker;
      const partial = scene.startsWith('分段');
      if (partial) f.market.readQuote = async (...args) => {
        const q = await read(...args);
        return args[0] === 'BINANCE' ? { ...q, bids: [[q.bid!, '6']] } : q;
      };
      f.flags.onMaker = o => {
        fill(o);
        if (o.exchange_type === 'BINANCE') f.flags.missing = 'FOK';
      };
      await f.service.tick();
      f.flags.onMaker = fill;
      f.market.readQuote = read;
      const pending = f.ledger().job!.pending!;
      assert.match(pending.text, /^koru-h-/);
      assert.equal(pending.qty, partial ? '6' : '15');
      assert.equal(f.orders.length, 2);
      assert.equal(f.ledger().owned.BINANCE, '0');
      if (scene.endsWith('缺空仓依据')) f.mutateLedger(s => { delete s.job!.autoResume!.koruBasis!.flatShort; });
      const at = Number(f.orders[1].update_time);
      f.hooks.restPosition = row => {
        if (row.symbol.startsWith('BINANCE')) {
          row.create_time = String(at + (scene.endsWith('创建偏晚') ? 1 : scene === '创建偏早' ? -1 : 0));
        }
        return row;
      };
      f.restart();
      await f.service.tick();
      assert.equal(f.ledger().job!.pending?.text, pending.text);
      assert.equal(f.orders.length, 2);
      if (scene === '异号') {
        await f.state();
        f.ids.BINANCE = '731';
      }
      if (scene === '首腿换号') f.ids.GATE = '731';
      f.flags.missing = '';
      const valid = scene === '满额' || scene === '分段';
      for (let i = 0; i < 12; i++) {
        t.mock.timers.tick(4000);
        await f.service.tick();
        if (f.ledger().job!.status === 'completed') break;
      }
      const { job, owned } = f.ledger();
      assert.equal(job!.pending, null, job!.message);
      assert.equal(f.orders.filter(o => o.text === pending.text).length, 1);
      assert.equal(f.orders.some(o => o.text.startsWith('koru-br-')), false);
      assert.deepEqual(f.orders.slice(2).map(o => o.side + o.qty),
        valid ? [...(scene === '分段' ? ['SELL9'] : []), 'BUY15', 'SELL15'] : [], job!.message);
      assert.equal(job!.done, valid ? '30' : pending.qty);
      assert.deepEqual(owned, valid ? { GATE: '30', BINANCE: '-30', OKX: '0' } : { GATE: '15', BINANCE: '-' + pending.qty, OKX: '0' });
    });
  }
});

test('CX-KORU-FIRST-SEEN 首次建空数量未齐就固定首份非空身份，核清后重启只接受同一仓', async t => {
  for (const mode of ['同步 FOK', '迟到 FOK', '迟到 IOC']) {
    for (const scene of ['同仓', '异号', '缺号', '创建早', '创建晚']) {
      await t.test(mode + ' ' + scene, async t => {
        const ioc = mode === '迟到 IOC', sync = mode === '同步 FOK';
        const f = await fok(t);
        await f.start({ mode: ioc ? 'rpi' : 'fok', qty: '30', slice: ioc ? '10' : '15' });
        const read = f.market.readQuote!.bind(f.market), fill = f.flags.onMaker;
        if (ioc) {
          f.flags.onMaker = o => f.fill(o, o.qty);
          f.flags.restIoc = true;
          f.flags.onIoc = o => {
            f.flags.skipPosition = true;
            f.fill(o, '6');
            f.flags.skipPosition = false;
            f.cancel(o);
            f.flags.missing = 'IOC';
          };
        } else {
          f.market.readQuote = async (...args) => {
            const q = await read(...args);
            return args[0] === 'BINANCE' ? { ...q, bids: [[q.bid!, '6']] } : q;
          };
          f.flags.onMaker = o => {
            fill(o);
            if (o.exchange_type !== 'BINANCE') return;
            if (sync) f.qty.BINANCE = '-4';
            else f.flags.missing = 'FOK';
          };
        }
        let first = true, observations = 0;
        f.hooks.restPosition = row => {
          if (row.symbol.startsWith('BINANCE')) {
            const at = Number(f.orders[1].update_time);
            row.create_time = String(at + (first && scene === '创建早' ? -1 : first && scene === '创建晚' ? 1 : 0));
            if (first) {
              observations++;
              if (scene === '异号') row.position_id = '921';
              if (scene === '缺号') delete row.position_id;
            }
          }
          return row;
        };
        await f.service.tick();
        f.flags.onMaker = fill;
        f.market.readQuote = read;
        const short = f.orders[1];
        assert.equal(short.executed_qty, '6');
        if (!sync) {
          assert.equal((ioc ? f.ledger().job!.ioc : f.ledger().job!.pending)?.text, short.text);
          f.restart();
          f.flags.missing = '';
          f.qty.BINANCE = '-4';
          t.mock.timers.tick(4000);
          await f.service.tick();
        }
        assert.ok(observations > 0);
        const after = f.ledger();
        assert.equal(after.job!.done, '6', after.job!.message);
        assert.equal(after.job!.pending, null);
        assert.ok(!after.job!.ioc);
        assert.equal(after.owned.BINANCE, '-6');
        assert.equal(f.orders.length, 2);
        first = false;
        f.qty.BINANCE = '-6';
        f.restart();
        for (let i = 0; i < 8 && f.orders.length === 2; i++) {
          t.mock.timers.tick(4000);
          await f.service.tick();
        }
        const { job, owned } = f.ledger(), valid = scene === '同仓';
        assert.deepEqual(f.orders.slice(2).map(o => [o.side, o.qty, o.reduce_only]),
          valid ? [['SELL', ioc ? '4' : '9', 'false']] : [], job!.message);
        assert.equal(f.orders.filter(o => o.text === short.text).length, 1);
        assert.equal(job!.done, valid ? (ioc ? '10' : '15') : '6');
        assert.equal(owned.BINANCE, '-' + job!.done);
        if (!valid) assert.equal(job!.autoResume, undefined);
      });
    }
  }
});

test('CX-KORU-FIRST-SEEN 原号查无时全户读数不能代替终态，先见异号不得在核清后重认', async t => {
  for (const scene of ['同仓', '异号', '再归零']) await t.test(scene, async t => {
    const f = await fok(t);
    const fill = f.flags.onMaker;
    f.flags.onMaker = o => { fill(o); if (o.exchange_type === 'BINANCE') f.flags.missing = 'FOK'; };
    await f.start({ mode: 'fok', qty: '30', slice: '15' });
    await f.service.tick();
    const short = f.orders[1];
    f.hooks.restPosition = row => {
      if (row.symbol.startsWith('BINANCE')) row.create_time = short.update_time;
      return row;
    };
    f.qty.BINANCE = '-4';
    const id = f.ids.BINANCE;
    if (scene === '异号') f.ids.BINANCE = '921';
    await f.state();
    if (scene === '再归零') {
      f.qty.BINANCE = '0';
      await f.state();
    }
    const seen = f.ledger();
    assert.equal(seen.job!.pending?.text, short.text);
    assert.equal(seen.job!.autoResume!.koruBasis!.firstShort?.text, short.text);
    assert.equal(seen.job!.autoResume!.koruBasis!.short, undefined);
    assert.equal(seen.owned.BINANCE, '0');
    f.restart();
    f.flags.onMaker = fill;
    f.flags.missing = '';
    f.ids.BINANCE = id;
    f.qty.BINANCE = '-15';
    for (let i = 0; i < 10 && f.orders.length === 2; i++) {
      t.mock.timers.tick(4000);
      await f.service.tick();
    }
    const { job, owned } = f.ledger();
    assert.equal(job!.pending, null);
    assert.equal(f.orders.filter(o => o.text === short.text).length, 1);
    assert.equal(f.orders.length, scene === '同仓' ? 4 : 2, job!.message);
    assert.equal(owned.BINANCE, scene === '同仓' ? '-30' : '-15');
    if (scene !== '同仓') assert.equal(job!.autoResume, undefined);
  });
});

test('CX-KORU-SHORT-MISSING 首次空腿核清后读失败或数量落后不算补齐失败，重启按原号确认后只补余量', async t => {
  for (const error of ['读取失败', '数量滞后']) for (const scene of ['换仓', '原仓', '重启原仓', '重启换仓', '重启缺关联']) {
    await t.test(error + ' ' + scene, async t => {
      const f = await fok(t);
      await f.start({ mode: 'fok', qty: '30', slice: '15' });
      const read = f.market.readQuote!.bind(f.market), fill = f.flags.onMaker;
      f.market.readQuote = async (...args) => {
        const q = await read(...args);
        return args[0] === 'BINANCE' ? { ...q, bids: [[q.bid!, '6']] } : q;
      };
      f.flags.onMaker = o => { fill(o); if (o.exchange_type === 'BINANCE') f.flags.missing = 'FOK'; };
      await f.service.tick();
      f.flags.onMaker = fill;
      f.market.readQuote = read;
      const short = f.orders[1], valid = scene.endsWith('原仓');
      assert.equal(f.ledger().job!.pending?.text, short.text);
      assert.equal(short.executed_qty, '6');
      f.restart();
      f.flags.missing = '';
      let stale = true;
      f.hooks.restPosition = row => {
        if (row.symbol.startsWith('BINANCE')) {
          if (stale) throw Error('测试替身首次读取中断');
          row.create_time = String(Number(short.update_time) + (scene.endsWith('换仓') ? 1 : 0));
        }
        return row;
      };
      if (error === '数量滞后') f.qty.BINANCE = '0';
      t.mock.timers.tick(4000);
      await f.service.tick();
      const after = f.ledger();
      assert.equal(after.job!.pending, null);
      assert.equal(after.job!.done, '6');
      assert.deepEqual(after.owned, { GATE: '15', BINANCE: '-6', OKX: '0' });
      const proof = after.job!.autoResume!.koruBasis!.shortCheck!;
      assert.equal(proof.text, short.text);
      assert.equal(proof.id, short.order_id);
      assert.equal(proof.sentAt, Number(short.update_time));
      assert.equal(f.orders.length, 2);
      if (scene === '重启缺关联') f.mutateLedger(s => { delete s.job!.autoResume!.koruBasis!.shortCheck; });
      if (scene.startsWith('重启')) f.restart();
      stale = false;
      f.qty.BINANCE = '-6';
      for (let i = 0; i < 10 && f.orders.length === 2; i++) {
        t.mock.timers.tick(4000);
        await f.service.tick();
      }
      const { job, owned } = f.ledger();
      assert.deepEqual(f.orders.slice(2).map(o => [o.side, o.qty, o.reduce_only]),
        valid ? [['SELL', '9', 'false']] : [], job!.message);
      assert.equal(after.job!.autoResume?.tries ?? 0, 0);
      assert.equal(f.orders.filter(o => o.text === short.text).length, 1);
      assert.equal(job!.done, valid ? '15' : '6');
      assert.equal(owned.BINANCE, valid ? '-15' : '-6');
      if (!valid) assert.equal(job!.autoResume, undefined);
      else assert.equal(job!.autoResume!.koruBasis!.shortCheck, undefined);
    });
  }
});

test('CX-KORU-SHORT-RECOVER Maker 和 RPI 首次空腿 IOC 迟到只按同批发送时间核实，新仓与缺证均转人工', async t => {
  for (const mode of ['maker', 'rpi'] as const) for (const scene of ['原仓', '旧账本', '时间不符']) {
    await t.test(mode + ' ' + scene, async t => {
      t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
      const f = await exchange(t);
      await f.start({ mode, qty: '20', slice: '10' });
      f.flags.restIoc = true;
      f.flags.onIoc = o => {
        f.flags.skipPosition = true;
        f.fill(o, '6');
        f.flags.skipPosition = false;
        f.cancel(o);
        f.flags.missing = 'IOC';
      };
      await f.service.tick();
      const pending = f.ledger().job!.ioc!;
      assert.equal(pending.text, f.orders[1].text);
      const at = Number(f.orders[1].update_time);
      f.hooks.restPosition = row => {
        if (row.symbol.startsWith('BINANCE')) row.create_time = String(at + (scene === '时间不符' ? 1 : 0));
        return row;
      };
      if (scene === '旧账本') f.mutateLedger(s => { delete s.job!.autoResume!.koruBasis!.firstIoc; });
      f.restart();
      await f.service.tick();
      assert.equal(f.ledger().job!.ioc?.text, pending.text);
      assert.equal(f.orders.length, 2);
      f.flags.missing = '';
      for (let i = 0; i < 6 && f.orders.length === 2; i++) {
        t.mock.timers.tick(4000);
        await f.service.tick();
      }
      const { job, owned } = f.ledger();
      assert.equal(job!.ioc, null);
      assert.equal(f.orders.filter(o => o.text === pending.text).length, 1);
      assert.equal(f.orders.length, scene === '原仓' ? 3 : 2, job!.message);
      assert.equal(owned.BINANCE, scene === '原仓' ? '-10' : '-6');
      if (scene === '原仓') {
        assert.equal(f.orders[2].side, 'SELL');
        assert.equal(f.orders[2].qty, '4');
        assert.ok(job!.autoResume?.koruBasis?.short);
      } else {
        assert.equal(job!.autoResume, undefined);
        assert.equal(job!.status, 'review');
      }
    });
  }
});

test('CX-KORU-SHORT-REPAIR Maker 和 RPI 核零后自动 FOK 首次建空，仅按原批次和实际成交时间认仓', async t => {
  for (const mode of ['maker', 'rpi'] as const) for (const scene of ['原仓', '换仓']) {
    await t.test(mode + ' ' + scene, async t => {
      t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
      const f = await exchange(t);
      await f.start({ mode, qty: '20', slice: '10' });
      f.flags.onIoc = o => f.cancel(o);
      await f.service.tick();
      assert.equal(f.ledger().owned.BINANCE, '0');
      f.flags.missing = 'FOK';
      await f.service.tick();
      const pending = f.ledger().job!;
      assert.match(pending.pending?.text ?? '', /^koru-bh-/, pending.message);
      const order = f.orders.at(-1)!;
      assert.equal(order.text, pending.autoResume?.koruHedge);
      assert.equal(order.executed_qty, '10');
      f.hooks.restPosition = row => {
        if (row.symbol.startsWith('BINANCE')) {
          row.position_id = order.order_id;
          row.create_time = String(Number(order.update_time) + (scene === '换仓' ? 1 : 0));
        }
        return row;
      };
      f.restart();
      const count = f.orders.length;
      await f.service.tick();
      assert.equal(f.ledger().job!.pending?.text, order.text);
      f.flags.missing = '';
      f.restart();
      for (let i = 0; i < 6 && f.ledger().job!.pending; i++) {
        t.mock.timers.tick(4000);
        await f.service.tick();
      }
      const { job, owned } = f.ledger();
      assert.equal(job!.pending, null);
      assert.equal(job!.done, '10');
      assert.equal(f.orders.length, count);
      assert.equal(!!job!.autoResume?.koruBasis?.short, scene === '原仓', job!.message);
      assert.deepEqual(owned, { GATE: '10', BINANCE: '-10', OKX: '0' });
    });
  }
});

test('首腿重启仍查无时保留原号，核清后沿用已证实的非空仓号', async t => {
  for (const changed of [false, true]) await t.test(changed ? '更换多腿' : '沿用多腿', async t => {
    const f = await fok(t);
    await paired(f);
    await f.start({ mode: 'fok', qty: '30', slice: '15' });
    f.flags.missing = 'FOK';
    await f.service.tick();
    const entry = f.ledger().job!.pending!.text;
    const count = f.orders.length;
    f.restart();
    await f.service.tick();
    assert.equal(f.ledger().job!.pending?.text, entry);
    assert.equal(f.orders.length, count);
    if (changed) f.ids.GATE = '9521';
    f.flags.missing = '';
    for (let i = 0; i < 6; i++) {
      t.mock.timers.tick(4000);
      await f.service.tick();
    }
    const after = f.ledger();
    assert.equal(after.job!.pending, null);
    assert.equal(f.orders.filter(o => o.text === entry).length, 1);
    assert.equal(f.orders.length, changed ? count : count + 3, after.job!.message);
    assert.equal(after.owned.GATE, changed ? '60' : '75');
    assert.equal(after.owned.BINANCE, changed ? '-45' : '-75');
  });
});

test('CX-KORU-BOTH 空仓起开后部分空腿已经成交，重启换号不得再卖，原仓只补余量', async t => {
  for (const mode of ['fok', 'maker', 'rpi'] as const) for (const change of [true, false]) {
    await t.test(mode + (change ? ' 换仓' : ' 原仓'), async t => {
      const f = mode === 'fok' ? await fok(t) : await exchange(t);
      const slice = mode === 'fok' ? '15' : '10';
      await f.start({ mode, qty: '30', slice });
      if (mode === 'fok') {
        const read = f.market.readQuote!.bind(f.market);
        f.market.readQuote = async (...args) => {
          const q = await read(...args);
          return args[0] === 'BINANCE' ? { ...q, bids: [[q.bid!, '6']] } : q;
        };
        await f.service.tick();
        f.market.readQuote = read;
      } else {
        f.flags.onIoc = o => { f.fill(o, '6'); f.cancel(o); };
        await f.service.tick();
        f.flags.onIoc = o => f.fill(o, o.qty);
      }
      const before = f.ledger();
      assert.deepEqual(before.owned, { GATE: slice, BINANCE: '-6', OKX: '0' }, before.job!.message);
      const count = f.orders.length;
      if (change) f.ids.BINANCE = '9521';
      f.restart();
      await f.service.tick();
      assert.equal(f.orders.length, count + (change ? 0 : 1), f.ledger().job!.message);
      assert.ok(before.job!.autoResume!.koruBasis!.short);
      if (change) assert.equal(f.ledger().job!.autoResume, undefined);
      else assert.equal(f.orders.at(-1)!.qty, mode === 'fok' ? '9' : '4');
    });
  }
});
