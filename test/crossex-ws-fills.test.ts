import assert from 'node:assert/strict';
import { test } from 'node:test';
import { venues } from '../src/crossex/ledger.ts';
import { createMarket } from '../src/crossex/market.ts';
import { executionPrices } from '../src/crossex/maker-market.ts';
import { type Plan } from '../src/crossex/types.ts';
import { type Row, type Sim, uid, plan, symbol, result, Socket, exchange } from './crossex-ws-fixture.ts';

test('WS cancel_order 空字符串载荷竞态满成与活单满成跨通道偏移/重复推均正常结清', async t => {
  // 1) 撤单与满成竞态：cancel_order 返回 code=100001 + payload:''，不记身份冲突，REST 复核全成后正常对冲完成
  {
    const f = await exchange(t);
    f.flags.gateAsk = '10.10';
    f.flags.shortBid = '10.05';
    f.flags.onMaker = o => {
      f.push('order', o);
      setTimeout(() => { f.flags.depth = '0.1'; f.publish('BINANCE'); }, 20);
    };
    f.flags.onCancel = o => {
      f.flags.depth = '10000';
      f.publish('BINANCE');
      f.fill(o, o.qty);
    };
    f.hooks.cancelReply = () => ({ result: { code: '100001', label: 'TRADE_ORDER_NOT_FOUND_ERROR' }, payload: '' });
    await f.start({ mode: 'maker', qty: '10', slice: '10', intervalSec: 60 });
    const s = await f.tick();
    assert.equal(s.job?.status, 'completed', s.job?.message);
    assert.deepEqual(s.owned, { GATE: '10', BINANCE: '-10', OKX: '0' });
    assert.equal(f.ledger().pendingIdentityConflict, false);
    assert.equal(f.ledger().pendingConflict, false);
  }

  // 2) 正常撤单改价：cancel_order 返回 code=100000 + payload:''，顺利重挂子单 #2 并完成
  {
    const f = await exchange(t);
    f.flags.gateAsk = '10.10';
    f.flags.shortBid = '10.05';
    let gateCount = 0;
    f.flags.onMaker = o => {
      gateCount++;
      if (gateCount === 1) {
        f.push('order', o);
        setTimeout(() => { f.flags.shortBid = '10.01'; f.publish('BINANCE'); }, 20);
      } else {
        f.fill(o, o.qty);
      }
    };
    f.hooks.cancelReply = () => ({ result: { code: '100000' }, payload: '' });
    await f.start({ mode: 'maker', qty: '10', slice: '10', intervalSec: 60 });
    const s = await f.tick();
    assert.equal(gateCount, 2);
    assert.equal(s.job?.status, 'completed', s.job?.message);
    assert.deepEqual(s.owned, { GATE: '10', BINANCE: '-10', OKX: '0' });
  }

  // 3a) 活单满成后仅收到较晚 Gate usertrades（T+20，不推更晚 order），真实经过 fetchedFullFill/staleTime 分支且 0 REST 查单结清
  {
    const f = await exchange(t);
    let gateOrder!: Row;
    let pushedTrade = false;
    f.flags.onMaker = o => {
      gateOrder = o;
      f.fill(o, o.qty);
    };
    f.flags.onIoc = o => {
      const gateAt = Number(gateOrder.update_time);
      if (!pushedTrade) {
        pushedTrade = true;
        f.push('usertrades', {
          user_id: uid, order_id: gateOrder.order_id, text: gateOrder.text, symbol: gateOrder.symbol,
          exchange_type: 'GATE', business_type: 'FUTURE', position_side: '', side: gateOrder.side,
          transaction_id: '900002', qty: gateOrder.qty, price: gateOrder.executed_avg_price, create_time: String(gateAt + 20),
        });
      }
      f.fill(o, o.qty);
    };
    await f.start({ mode: 'maker', qty: '10', slice: '10', intervalSec: 60 });
    const s = await f.tick();
    assert.equal(pushedTrade, true);
    assert.equal(s.job?.status, 'completed', s.job?.message);
    assert.deepEqual(s.owned, { GATE: '10', BINANCE: '-10', OKX: '0' });
    assert.equal(f.ledger().pendingConflict, false);
    assert.deepEqual(f.rest.filter(r => r.includes('orders/')), []);
  }

  // 3b) 连续两笔增量对冲（5+5）期间：Binance 第 1 笔（5/5）结清微任务前收到自身重复 FILLED（T1+50），
  //     Gate 10/10 满成后紧跟重复 FILLED（T2-10 与 T2+50）及同毫秒 NEW/PARTIALLY_FILLED，
  //     第 2 笔对冲期间再收到已结清第 1 笔的延迟 usertrades（T1+5）与重复终态（T1+50），
  //     验证 reports 引用、gateAt、dispatch()、fast.credit() 与 revision 全部稳定且 0 REST 查单完成
  {
    const f = await exchange(t);
    let gateOrder!: Row;
    let iocCount = 0;
    let firstBn!: Row;
    f.flags.onMaker = o => {
      gateOrder = o;
      f.fill(o, '5');
    };
    f.flags.onIoc = o => {
      iocCount++;
      f.fill(o, o.qty);
      if (iocCount === 1) {
        firstBn = o;
        const bnAt = Number(o.update_time);
        // 活单 ioc 结清微任务前注入重复终态（T1+50），验证 fast.credit 不误触发 invalidate()
        f.push('order', { ...o, update_time: String(bnAt + 50) });
        setImmediate(() => {
          f.publish('GATE');
          f.publish('BINANCE');
          f.fill(gateOrder, '10');
          const gateAt = Number(gateOrder.update_time);
          // 活单 pending 满成后注入重复满成（T2-10/T2+50）与同毫秒历史非终态，验证 dispatch() 与 reports 引用稳定
          f.push('order', { ...gateOrder, update_time: String(gateAt - 10) });
          f.push('order', { ...gateOrder, update_time: String(gateAt + 50) });
          f.push('order', { ...gateOrder, state: 'NEW', text: '', client_order_id: gateOrder.text, executed_qty: '', executed_avg_price: '', update_time: String(gateAt) });
          f.push('order', { ...gateOrder, state: 'PARTIALLY_FILLED', executed_qty: '5', update_time: String(gateAt) });
        });
      } else if (iocCount === 2) {
        // 第 2 笔对冲期间注入已结清第 1 笔的延迟 usertrades（T1+5）与重复终态（T1+50）
        const bnAt = Number(firstBn.update_time);
        f.push('usertrades', {
          user_id: uid, order_id: firstBn.order_id, text: firstBn.text, symbol: firstBn.symbol,
          exchange_type: 'BINANCE', business_type: 'FUTURE', position_side: '', side: firstBn.side,
          transaction_id: '900003', qty: firstBn.qty, price: firstBn.executed_avg_price, create_time: String(bnAt + 5),
        });
        f.push('order', { ...firstBn, update_time: String(bnAt + 50) });
      }
    };
    await f.start({ mode: 'maker', qty: '10', slice: '10', intervalSec: 60 });
    const s = await f.tick();
    assert.equal(iocCount, 2);
    assert.equal(s.job?.status, 'completed', s.job?.message);
    assert.deepEqual(s.owned, { GATE: '10', BINANCE: '-10', OKX: '0' });
    assert.equal(f.ledger().pendingConflict, false);
    assert.deepEqual(f.rest.filter(r => r.includes('orders/')), []);
  }

  // 3d) 在途 readAccount / guardHedge 期间收到已结清子单延迟推送不递增 revision，不会误触发重试或残腿
  {
    const f = await exchange(t);
    f.flags.gateAsk = '10.10';
    f.flags.shortBid = '10.05';
    f.flags.skipPosition = true;
    let gateCount = 0;
    let firstGate!: Row;
    let injectedDuringAccount = false;
    f.flags.onMaker = o => {
      gateCount++;
      if (gateCount === 1) {
        firstGate = o;
        f.push('order', o);
        setTimeout(() => { f.flags.shortBid = '10.01'; f.publish('BINANCE'); }, 20);
      } else {
        f.fill(o, o.qty);
      }
    };
    f.hooks.beforeAccount = async () => {
      if (gateCount === 2 && !injectedDuringAccount) {
        injectedDuringAccount = true;
        const t1 = Number(firstGate.update_time);
        for (let i = 0; i < 4; i++) {
          f.push('order', { ...firstGate, state: 'CANCELLED', update_time: String(t1 + 10 + i) });
        }
      }
    };
    await f.start({ mode: 'maker', short: 'OKX', qty: '10', slice: '10', intervalSec: 60 });
    const s = await f.tick();
    assert.equal(injectedDuringAccount, true);
    assert.equal(s.job?.status, 'completed', s.job?.message);
    assert.deepEqual(s.owned, { GATE: '10', BINANCE: '0', OKX: '-10' });
  }

  // 3c) 活单撤单终态（0 成交 CANCELLED 与部分成交 4/10 CANCELLED）后紧跟同毫秒非终态旧推（NEW 空 executed_qty / 同量同均价 PARTIALLY_FILLED），
  //     不误写 pendingConflict、不禁用流，子单 #2 顺利重挂完成
  for (const partial of [false, true]) {
    const f = await exchange(t);
    f.flags.gateAsk = '10.10';
    f.flags.shortBid = '10.05';
    let gateCount = 0;
    f.flags.onMaker = o => {
      gateCount++;
      if (gateCount === 1) {
        if (partial) f.fill(o, '4');
        else f.push('order', o);
        setTimeout(() => { f.flags.shortBid = '10.01'; f.publish('BINANCE'); }, 30);
      } else {
        f.fill(o, o.qty);
      }
    };
    f.flags.onCancel = o => {
      f.cancel(o);
      f.push('order', { ...o });
      if (partial) {
        f.push('order', { ...o, state: 'PARTIALLY_FILLED', executed_qty: '4', update_time: o.update_time });
      } else {
        f.push('order', { ...o, state: 'NEW', text: '', client_order_id: o.text, executed_qty: '', executed_avg_price: '', update_time: o.update_time });
      }
    };
    await f.start({ mode: 'maker', qty: '10', slice: '10', intervalSec: 60 });
    const s = await f.tick();
    assert.equal(gateCount, 2, String(partial));
    assert.equal(s.job?.status, 'completed', `${partial}: ${s.job?.message}`);
    assert.deepEqual(s.owned, { GATE: '10', BINANCE: '-10', OKX: '0' });
    assert.equal(f.ledger().pendingConflict, false, String(partial));
  }

  // 3e) 活单非满成终态（CANCELLED 0/10 与 4/10）收到更晚时间戳（T+50）的一致终态重复推且交易所订单时间戳同步推进至 T+50：
  //     更新 reports 与 pendingUpdate 对齐，REST 回查通过且子单 #2 顺利完成，不误入 review
  for (const partial of [false, true]) {
    const f = await exchange(t);
    f.flags.gateAsk = '10.10';
    f.flags.shortBid = '10.05';
    let gateCount = 0;
    f.flags.onMaker = o => {
      gateCount++;
      if (gateCount === 1) {
        if (partial) f.fill(o, '4');
        else f.push('order', o);
        setTimeout(() => { f.flags.shortBid = '10.01'; f.publish('BINANCE'); }, 30);
      } else {
        f.fill(o, o.qty);
      }
    };
    f.flags.onCancel = o => {
      f.cancel(o);
      o.update_time = String(Number(o.update_time) + 50);
      f.push('order', { ...o });
    };
    await f.start({ mode: 'maker', qty: '10', slice: '10', intervalSec: 60 });
    const s = await f.tick();
    assert.equal(gateCount, 2, String(partial));
    assert.equal(s.job?.status, 'completed', `${partial}: ${s.job?.message}`);
    assert.deepEqual(s.owned, { GATE: '10', BINANCE: '-10', OKX: '0' });
    assert.equal(f.ledger().pendingConflict, false, String(partial));
  }
});

test('已结清延迟推送与活单重复推 fail-closed 红线：越界时间/非满成延迟逐笔/矛盾均价或状态/超量逐笔/错号撤单均必入 review', async t => {
  // A. 已结清 Binance FILLED（6 股）收到以下任一非法帧必置 pendingConflict=true 并进入 review：
  //    1) 非终态 OPEN 且 update_time > known.at；2) 终态均价矛盾；3) 终态状态矛盾 CANCELLED；
  //    4) usertrades 超过未来 1s；5) usertrades 累计超量（4+3 > 6）或同 tradeId 改价。
  const settledCases: { name: string; inject: (f: Sim, bn: Row) => void }[] = [
    {
      name: 'non-terminal newer than settled',
      inject: (f, bn) => f.push('order', { ...bn, state: 'OPEN', executed_qty: '0', executed_avg_price: '0', update_time: String(Number(bn.update_time) + 1) }),
    },
    {
      name: 'terminal avg mismatch',
      inject: (f, bn) => f.push('order', { ...bn, executed_avg_price: '9.99', update_time: String(Number(bn.update_time) + 50) }),
    },
    {
      name: 'terminal status mismatch',
      inject: (f, bn) => f.push('order', { ...bn, state: 'CANCELLED', update_time: String(Number(bn.update_time) + 50) }),
    },
    {
      name: 'trade >1s in future',
      inject: (f, bn) => f.push('usertrades', {
        user_id: uid, order_id: bn.order_id, text: bn.text, symbol: bn.symbol,
        exchange_type: 'BINANCE', business_type: 'FUTURE', position_side: '', side: bn.side,
        transaction_id: '900011', qty: bn.qty, price: bn.executed_avg_price, create_time: String(Date.now() + 2000),
      }),
    },
    {
      name: 'overfill cumulative trades',
      inject: (f, bn) => {
        const at = String(Number(bn.update_time) + 5);
        const baseTrade = { user_id: uid, order_id: bn.order_id, text: bn.text, symbol: bn.symbol, exchange_type: 'BINANCE', business_type: 'FUTURE', position_side: '', side: bn.side, price: bn.executed_avg_price, create_time: at };
        f.push('usertrades', { ...baseTrade, transaction_id: '900021', qty: '4' });
        f.push('usertrades', { ...baseTrade, transaction_id: '900022', qty: '3' });
      },
    },
    {
      name: 'mutated duplicate tradeId',
      inject: (f, bn) => {
        const at = String(Number(bn.update_time) + 5);
        const baseTrade = { user_id: uid, order_id: bn.order_id, text: bn.text, symbol: bn.symbol, exchange_type: 'BINANCE', business_type: 'FUTURE', position_side: '', side: bn.side, qty: '5', create_time: at };
        f.push('usertrades', { ...baseTrade, transaction_id: '900031', price: bn.executed_avg_price });
        f.push('usertrades', { ...baseTrade, transaction_id: '900031', price: '9.99' });
      },
    },
  ];
  for (const c of settledCases) {
    const f = await exchange(t);
    let injected = false;
    f.flags.onMaker = o => { f.fill(o, '6'); };
    f.flags.onIoc = o => {
      f.fill(o, o.qty);
      setTimeout(() => {
        const l = f.ledger();
        if (l.job?.pending && !l.job.ioc && !injected) {
          injected = true;
          c.inject(f, o);
        }
      }, 15);
    };
    await f.start({ mode: 'maker', qty: '10', slice: '10', intervalSec: 60 });
    const s = await f.tick();
    assert.equal(injected, true, c.name);
    assert.equal(s.job?.status, 'review', `${c.name}: ${s.job?.message}`);
    assert.equal(f.ledger().pendingConflict, true, c.name);
  }

  // B. 已结清非满成 CANCELLED（4/10）：(1) 延迟 usertrades（T+5）必拒；(2) 同毫秒同量但均价不同的 PARTIALLY_FILLED 必拒
  for (const kind of ['late-trade', 'same-ms-avg-mismatch'] as const) {
    const f = await exchange(t);
    f.flags.gateAsk = '10.10';
    f.flags.shortBid = '10.05';
    let gateCount = 0;
    let firstGate!: Row;
    f.flags.onMaker = o => {
      gateCount++;
      if (gateCount === 1) {
        firstGate = o;
        f.fill(o, '4');
        setTimeout(() => { f.flags.shortBid = '10.01'; f.publish('BINANCE'); }, 30);
      } else {
        f.push('order', o);
        const t1 = Number(firstGate.update_time);
        if (kind === 'late-trade') {
          f.push('usertrades', {
            user_id: uid, order_id: firstGate.order_id, text: firstGate.text, symbol: firstGate.symbol,
            exchange_type: 'GATE', business_type: 'FUTURE', position_side: '', side: firstGate.side,
            transaction_id: '900041', qty: '4', price: firstGate.executed_avg_price, create_time: String(t1 + 5),
          });
        } else {
          f.push('order', {
            ...firstGate, state: 'PARTIALLY_FILLED', executed_qty: '4', executed_avg_price: '9.98', update_time: String(t1),
          });
        }
      }
    };
    await f.start({ mode: 'maker', qty: '10', slice: '10', intervalSec: 60 });
    const s = await f.tick();
    assert.equal(gateCount, 2, kind);
    assert.equal(s.job?.status, 'review', `${kind}: ${s.job?.message}`);
    assert.equal(f.ledger().pendingConflict, true, kind);
  }

  // C. 已结清满成超过 10s 偏移窗（非未来时间，仅超 known.at + 10_000）：usertrades 与重复终态均必触发 pendingConflict
  for (const isTrade of [true, false]) {
    const f = await exchange(t);
    t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
    f.flags.gateAsk = '10.10';
    f.flags.shortBid = '10.05';
    let gateCount = 0;
    let firstBn!: Row;
    f.flags.onIoc = o => {
      if (!firstBn) firstBn = o;
      f.fill(o, o.qty);
    };
    f.flags.onMaker = o => {
      gateCount++;
      if (gateCount === 1) {
        f.fill(o, '4');
        setTimeout(() => { f.flags.shortBid = '10.01'; f.publish('BINANCE'); }, 30);
      } else {
        f.push('order', o);
        const bnAt = Number(firstBn.update_time);
        t.mock.timers.tick(10_500);
        f.publish('GATE');
        f.publish('BINANCE');
        if (isTrade) {
          f.push('usertrades', {
            user_id: uid, order_id: firstBn.order_id, text: firstBn.text, symbol: firstBn.symbol,
            exchange_type: 'BINANCE', business_type: 'FUTURE', position_side: '', side: firstBn.side,
            transaction_id: '900051', qty: firstBn.qty, price: firstBn.executed_avg_price, create_time: String(bnAt + 10_001),
          });
        } else {
          f.push('order', { ...firstBn, update_time: String(bnAt + 10_001) });
        }
      }
    };
    await f.start({ mode: 'maker', qty: '10', slice: '10', intervalSec: 60 });
    const s = await f.tick();
    t.mock.timers.reset();
    assert.equal(s.job?.status, 'review', `over-10s(${isTrade}): ${s.job?.message}`);
    assert.equal(f.ledger().pendingConflict, true, `over-10s(${isTrade})`);
  }

  // D. 活单终态 fail-closed：
  //    1) 满成后收到矛盾均价终态重复推（T-10）必写 pendingConflict；
  //    2) 满成后仅收到超 10s 偏移窗的 Gate usertrades（T+10_001，非未来时间）必拒绝进入 review；
  //    3) 活单撤单 CANCELLED(4/10, T) 后收到 update_time>T 的 OPEN、超量 PARTIALLY_FILLED(6/10) 或同毫秒均价矛盾 PARTIALLY_FILLED(4/10) 必写 pendingConflict；
  //    4) 错号 cancel_order 载荷必写 pendingIdentityConflict。
  {
    const f = await exchange(t);
    let gateOrder!: Row;
    f.flags.onMaker = o => { gateOrder = o; f.fill(o, o.qty); };
    f.flags.onIoc = o => {
      const gateAt = Number(gateOrder.update_time);
      f.push('order', { ...gateOrder, executed_avg_price: '9.98', update_time: String(gateAt - 10) });
      f.fill(o, o.qty);
    };
    await f.start({ mode: 'maker', qty: '10', slice: '10', intervalSec: 60 });
    const s = await f.tick();
    assert.equal(s.job?.status, 'review', s.job?.message);
    assert.equal(f.ledger().pendingConflict, true);
  }
  {
    t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
    const f = await exchange(t);
    let gateOrder!: Row;
    f.flags.onMaker = o => { gateOrder = o; f.fill(o, o.qty); };
    f.flags.onIoc = o => {
      const gateAt = Number(gateOrder.update_time);
      t.mock.timers.tick(10_500);
      f.push('usertrades', {
        user_id: uid, order_id: gateOrder.order_id, text: gateOrder.text, symbol: gateOrder.symbol,
        exchange_type: 'GATE', business_type: 'FUTURE', position_side: '', side: gateOrder.side,
        transaction_id: '900061', qty: gateOrder.qty, price: gateOrder.executed_avg_price, create_time: String(gateAt + 10_001),
      });
      f.fill(o, o.qty);
    };
    await f.start({ mode: 'maker', qty: '10', slice: '10', intervalSec: 60 });
    const s = await f.tick();
    t.mock.timers.reset();
    assert.equal(s.job?.status, 'review', s.job?.message);
  }
  for (const kind of ['newer-open', 'overfill-partial', 'avg-mismatch'] as const) {
    const f = await exchange(t);
    f.flags.gateAsk = '10.10';
    f.flags.shortBid = '10.05';
    f.flags.onMaker = o => {
      f.fill(o, '4');
      setTimeout(() => { f.flags.shortBid = '10.01'; f.publish('BINANCE'); }, 30);
    };
    f.flags.onCancel = o => {
      f.cancel(o);
      if (kind === 'newer-open') {
        f.push('order', { ...o, state: 'OPEN', executed_qty: '0', executed_avg_price: '0', update_time: String(Number(o.update_time) + 1) });
      } else if (kind === 'overfill-partial') {
        f.push('order', { ...o, state: 'PARTIALLY_FILLED', executed_qty: '6', update_time: o.update_time });
      } else {
        f.push('order', { ...o, state: 'PARTIALLY_FILLED', executed_qty: '4', executed_avg_price: '9.98', update_time: o.update_time });
      }
    };
    await f.start({ mode: 'maker', qty: '10', slice: '10', intervalSec: 60 });
    const s = await f.tick();
    assert.equal(s.job?.status, 'review', `${kind}: ${s.job?.message}`);
    assert.equal(f.ledger().pendingConflict, true, kind);
  }
  // D.4 活单非满成终态（CANCELLED 4/10，时间戳 T）收到更晚时间戳（T+50）的重复 CANCELLED 推，
  //     而 REST 回查仍返回旧时间戳 T：validateReport 严守非满成 order.at >= pendingUpdate 红线，必入 review
  {
    const f = await exchange(t);
    f.flags.gateAsk = '10.10';
    f.flags.shortBid = '10.05';
    f.flags.onMaker = o => {
      f.fill(o, '4');
      setTimeout(() => { f.flags.shortBid = '10.01'; f.publish('BINANCE'); }, 30);
    };
    f.flags.onCancel = o => {
      f.cancel(o);
      f.push('order', { ...o, update_time: String(Number(o.update_time) + 50) });
    };
    await f.start({ mode: 'maker', qty: '10', slice: '10', intervalSec: 60 });
    const s = await f.tick();
    assert.equal(s.job?.status, 'review', s.job?.message);
  }
  {
    const f = await exchange(t);
    f.flags.gateAsk = '10.10';
    f.flags.shortBid = '10.05';
    f.flags.onMaker = o => {
      f.push('order', o);
      setTimeout(() => { f.flags.depth = '0.1'; f.publish('BINANCE'); }, 20);
    };
    f.hooks.cancelReply = () => ({ result: { code: '100001', label: 'TRADE_ORDER_NOT_FOUND_ERROR' }, payload: '999999' });
    await f.start({ mode: 'maker', qty: '10', slice: '10', intervalSec: 60 });
    const s = await f.tick();
    assert.equal(s.job?.status, 'review', s.job?.message);
    assert.equal(f.ledger().pendingIdentityConflict, true);
    assert.equal(f.ledger().pendingConflict, true);
  }
});

test('CrossEx 执行行情按所拆频道，Gate 与 OKX 张数各自转股，换规格拒绝旧序列和旧报价', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: 1_800_000_000_000 });
  const ws = new Socket(), messages: { channel: string; payload: string[] }[] = [];
  ws.send = data => { messages.push(JSON.parse(data)); };
  const watch = [symbol('GATE'), symbol('OKX'), 'BYBIT_FUTURE_BTC_USDT', symbol('BINANCE')];
  const prices = executionPrices(() => ws as unknown as WebSocket, watch);
  t.after(() => prices.close());
  ws.onopen!();
  assert.deepEqual(messages.find(m => m.channel === 'order_book_1')?.payload, [watch[2]]);
  assert.deepEqual(messages.find(m => m.channel === 'order_book_5')?.payload, [watch[1]]);
  assert.deepEqual(messages.find(m => m.channel === 'order_book_20')?.payload, [watch[0], watch[3]]);
  const p: Plan = { ...plan, short: 'OKX' };
  let multiplier = '0.1', okxValue = '0.01', age = '0', failCapacity = false, stamp = Date.now();
  let pending: Promise<void> | undefined;
  const feed = createMarket(async input => {
    const path = new URL(String(input)).pathname;
    if (path.endsWith('/symbols')) return Response.json(venues.map(v => ({
      exchange_type: v, symbol: symbol(v), business_type: 'FUTURE', state: 'live', delist_time: '0',
      lot_size: '0.01', min_size: '0.01', tick_size: '0.001', min_notional: null,
      max_limit_size: '100', max_market_size: '100', default_leverage: '5', support_cross: true,
    })));
    if (path.endsWith('/risk_limits')) return Response.json(venues.map(v => ({ symbol: symbol(v), tiers: [{
      tier: '1', min_risk_limit_value: '0', max_risk_limit_value: '50000', maintenance_rate: '0.01', leverage_max: '20', quick_cal_amount: '0',
    }] })));
    if (path.endsWith('/open_capacity')) return failCapacity ? new Response(null, { status: 503 }) : Response.json([]);
    if (path.endsWith('/contracts/KORU_USDT')) return Response.json({ name: 'KORU_USDT', type: 'direct', mark_price: '10.5',
      in_delisting: false, status: 'trading', quanto_multiplier: multiplier, enable_decimal: true });
    if (path.endsWith('/instruments')) {
      const ctVal = okxValue;
      if (pending) await pending;
      return Response.json({ code: '0', data: [{ instId: 'KORU-USDT-SWAP', ctType: 'linear',
        ctValCcy: 'KORU', state: 'live', ctVal, settleCcy: 'USDT' }] }, { headers: { Age: age } });
    }
    const depth = { bids: [['10', '2']], asks: [['11', '3']] };
    if (path.endsWith('/order_book')) return Response.json({ update: stamp / 1000, ...depth });
    if (path.endsWith('/books')) return Response.json({ code: '0', data: [{ ts: stamp, ...depth }] });
    if (path.endsWith('/mark-price')) return Response.json({ code: '0', data: [{ instId: 'KORU-USDT-SWAP', markPx: '10.5', ts: Date.now() }] });
    return new Response(null, { status: 503 });
  });
  function push() {
    for (const [i, s] of watch.slice(0, 2).entries()) {
      ws.push({ event: 'update', channel: i ? 'order_book_5' : 'order_book_20',
        result: { s, ts: Date.now(), b: [['10', '12.3']], a: [['11', '75.55']] } });
      ws.push({ event: 'update', channel: 'mark_price', result: { s, mp: '10.5' } });
    }
  }
  push();
  const first = await prices.read(feed, p);
  assert.equal(first.gate.asks[0][1], '7.555');
  assert.equal(first.short.bids[0][1], '0.123');
  assert.equal(prices.latest(first, p).gate.asks[0][1], '7.555');
  prices.guard(first.gate, first.short);
  // 换规前收到、尚未取用、源时刻略领先的旧张数。后续只有新标记价，不能借它恢复深度。
  ws.push({ event: 'update', channel: 'order_book_20',
    result: { s: watch[0], ts: Date.now() + 200, b: [['10', '2']], a: [['11', '3']] } });
  multiplier = '100';
  t.mock.timers.tick(10);
  // REST 返回有效但早于换规的深度，不能把原始张数用新面值重算。
  const fallback = await prices.read(feed, p, false, true);
  assert.equal(fallback.gate.bid, null);
  assert.equal(prices.snapshot(p), undefined);
  assert.throws(() => prices.guard(first.gate), /已变化/);
  t.mock.timers.tick(250);
  ws.push({ event: 'update', channel: 'mark_price', result: { s: watch[0], mp: '10.6' } });
  const buffered = await prices.read(feed, p, false, true);
  assert.equal(buffered.gate.bid, null);
  assert.equal(prices.snapshot(p), undefined);
  assert.throws(() => prices.guard(buffered.gate), /已变化/);
  t.mock.timers.tick(751);
  push();
  const next = await prices.read(feed, p, false, true);
  assert.equal(next.gate.asks[0][1], '7555');
  assert.equal(next.short.bids[0][1], '0.123');
  t.mock.timers.tick(20);
  push();
  assert.throws(() => prices.guard(next.short), /已变化/);
  stamp = Date.now();
  const rest = await feed.read('OKX', true);
  assert.equal(rest.short.bids[0][1], '0.02');
  const tracking = new Socket();
  const tracked = executionPrices(() => tracking as unknown as WebSocket, watch);
  t.after(() => tracked.close());
  assert.throws(() => tracked.track(feed, p, { gate: rest.short, short: rest.gate }), /合约不一致/);
  tracked.track(feed, p, rest);
  assert.equal(tracked.snapshot(p), undefined, '初始化保护信息不能把 REST 深度当成推送');
  for (const [i, s] of watch.slice(0, 2).entries()) {
    tracking.push({ event: 'update', channel: i ? 'order_book_5' : 'order_book_20',
      result: { s, ts: Date.now(), b: [['10', '12.3']], a: [['11', '75.55']] } });
    tracking.push({ event: 'update', channel: 'mark_price', result: { s, mp: '10.5' } });
  }
  assert.equal(tracked.snapshot(p)?.short.bids[0][1], '0.123');
  assert.equal(tracked.snapshot(p)?.gate.asks[0][1], '7555');
  assert.equal(tracked.snapshot(p)?.gate.capacityAt, rest.gate.capacityAt);
  prices.guard(rest.short);
  assert.equal(feed.isMarkCurrent!({ ...rest.short, bids: [], asks: [], at: 0 }), true);
  const independent = () => feed.readQuote!('OKX', { fresh: true, capacity: false, funding: false });
  t.mock.timers.tick(10);
  let release!: () => void;
  pending = new Promise<void>(resolve => { release = resolve; });
  const late = independent();
  pending = undefined;
  okxValue = '1';
  const changed = await prices.read(feed, p, false, true);
  assert.equal(changed.short.bid, null);
  assert.equal((await independent()).bid, null);
  assert.throws(() => prices.latest(rest, p), /已失效/);
  assert.throws(() => prices.guard(rest.short), /已变化/);
  assert.equal(tracked.snapshot(p), undefined, '换规后不再采用原规格的跟踪盘口');
  assert.equal(feed.isMarkCurrent!(rest.short), false);
  t.mock.timers.tick(10);
  stamp = Date.now();
  release();
  assert.equal((await late).bid, null);
  // 同毫秒两种面值无法判先后，重新确认规格后也要等更新的源时刻。
  assert.equal((await independent()).bid, null);
  t.mock.timers.tick(1001);
  stamp = Date.now();
  assert.equal((await independent()).bids[0][1], '2');
  push();
  await prices.read(feed, p, false, true);
  assert.equal(prices.snapshot(p)?.short.bids[0][1], '12.3');
  // 规格与账户容量分别返回，不能因后者失败丢弃已经核实的缩乘数。
  failCapacity = true;
  okxValue = '0.01';
  t.mock.timers.tick(10);
  await prices.read(feed, p, false, true);
  t.mock.timers.tick(10);
  push();
  assert.equal(prices.snapshot(p), undefined);
  failCapacity = false;
  t.mock.timers.tick(1001);
  push();
  stamp = Date.now();
  assert.equal((await prices.read(feed, p, false, true)).short.bids[0][1], '0.123');
  // 请求较晚但源规格更早，不能覆盖已接受的新面值。
  age = '5';
  okxValue = '1';
  t.mock.timers.tick(20);
  stamp = Date.now();
  assert.equal((await independent()).bid, null);
  push();
  assert.equal(prices.snapshot(p), undefined);
  age = '0';
  okxValue = '0.01';
  assert.equal((await independent()).bid, null);
  t.mock.timers.tick(1001);
  stamp = Date.now();
  assert.equal((await independent()).bids[0][1], '0.02');
  multiplier = '0';
  await prices.read(feed, p, false, true);
  assert.equal(prices.snapshot(p), undefined);
  ws.push({ event: 'update', channel: 'order_book_1', result: { s: watch[2], ts: Date.now(),
    b: [['10', '1'], ['9', '1']], a: [['11', '1']] } });
  assert.equal(ws.readyState, 3);
});
