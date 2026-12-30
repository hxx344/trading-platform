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
  for (const issue of ['原仓', '新仓', '无下单前空仓依据', '缺创建时间']) await t.test(issue, async t => {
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
