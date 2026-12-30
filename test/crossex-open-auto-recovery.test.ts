import assert from 'node:assert/strict';
import { createHmac, randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { createClient, ReadFailure } from '../src/crossex/client.ts';
import { capturePush, privateReads } from '../src/crossex/evidence.ts';
import { executePairBatch } from '../src/crossex/generic-exec.ts';
import { D } from '../src/crossex/guards.ts';
import { flat, openLedger, venues, type Ledger } from '../src/crossex/ledger.ts';
import { createMarket, type Quote, type Rule } from '../src/crossex/market.ts';
import { ownedQtyFor } from '../src/crossex/pair.ts';
import { openCrossEx, type Operation, type ServiceOptions } from '../src/crossex/service.ts';
import type { Account, CrossExClient, LegacyVenue, Order, PairConfig, Plan, Venue } from '../src/crossex/types.ts';

type Row = Record<string, string>;
const uid = '42';
const credentials = { key: 'isolated-key', secret: 'fictional-secret' };
const basePlan: Plan = {
  mode: 'maker', action: 'open', short: 'BINANCE', qty: '20', slice: '10', intervalSec: 1,
  spreadBps: '1', slippageBps: '5', capital: '100000', gateLeverage: '10', shortLeverage: '10', feeBps: '5', dividend: '0',
};
const symbol = (venue: Venue) => venue + '_FUTURE_KORU_USDT';
const result = { code: '100000' };

class Socket {
  readyState = 1;
  bufferedAmount = 0;
  onmessage?: (event: { data: string }) => void;
  onopen?: () => void;
  onclose?: (event: { code: number }) => void;
  send(_data: string) {}
  push(row: object) { this.onmessage?.({ data: JSON.stringify({ result, time_ms: Date.now(), ...row }) }); }
  close(code = 1000) { this.readyState = 3; this.onclose?.({ code }); }
}

async function exchange(t: TestContext, extraOptions?: Partial<ServiceOptions>) {
  const dir = mkdtempSync(join(tmpdir(), 'tp-cx-auto-rec-'));
  let privateWs!: Socket;
  let publicWs!: Socket;
  let locked = false;
  const created = String(Date.now() - 5000);
  const qty = flat();
  const orders: Row[] = [];
  const dispatched: Row[] = [];
  const flags = {
    login: 0, cancels: 0, writer: true, closing: false,
    onMaker: (o: Row) => fill(o, o.qty),
    onIoc: (o: Row) => fill(o, o.qty),
    onCancel: (o: Row) => cancel(o),
    asset: '100000', margin: '100000', mm: '0', skipAsset: false, skipPosition: false,
    depth: '10000', skipPush: '', gateBid: '', gateAsk: '', shortBid: '', shortAsk: '',
    depthOffline: false,
  };
  const ids = { GATE: '10', BINANCE: '11', OKX: '12' };
  const hooks = {
    detailResponse: undefined as undefined | ((o: Row) => Response | undefined),
    lookupReply: (o: Row): Row => o,
    accountResponse: undefined as undefined | (() => Response | undefined),
    positionsResponse: undefined as undefined | (() => Response | undefined),
    depthFailure: undefined as Response | undefined,
  };
  const position = (v: LegacyVenue) => ({
    user_id: uid, symbol: symbol(v), position_id: ids[v], position_side: 'NONE', position_qty: qty[v],
    position_value: new D(qty[v]).times(10).abs().toFixed(), margin_mode: 'CROSS', isolated_margin: '0',
    leverage: '10', max_leverage: '25', create_time: created, update_time: String(Date.now()),
  });
  const asset = () => ({
    user_id: uid, coin: 'USDT', exchange_type: 'CROSSEX', price: '1', equity: '100000', futures_initial_margin: '0',
    futures_maintenance_margin: flags.mm, borrowing_initial_margin: '0', borrowing_maintenance_margin: '0',
    available_balance: flags.asset, liability: '0',
  });
  const push = (channel: string, payload: object, time_ms = Date.now()) =>
    privateWs.push({ channel, event: 'subscribe', time_ms, payload });
  function depth(v: Venue) {
    if (v === 'GATE') {
      const ask = flags.gateAsk || (flags.gateBid ? new D(flags.gateBid).plus('0.01').toFixed() : '10');
      const bid = flags.gateBid || new D(ask).minus('0.002').toFixed();
      return { bids: [[bid, flags.depth]], asks: [[ask, flags.depth]] };
    }
    const bid = flags.shortBid || (flags.closing ? '9.97' : '10.01');
    const ask = flags.shortAsk && new D(flags.shortAsk).gt(bid)
      ? flags.shortAsk
      : new D(bid).plus('0.01').toFixed();
    return { bids: [[bid, flags.depth]], asks: [[ask, flags.depth]] };
  }
  function publish(v: Venue, at = Date.now()) {
    const { bids, asks } = depth(v);
    publicWs.push({ event: 'update', channel: v === 'OKX' ? 'order_book_5' : 'order_book_20',
      result: { s: symbol(v), ts: at, b: bids, a: asks } });
    publicWs.push({ event: 'update', channel: 'mark_price', time_ms: at, result: { s: symbol(v), mp: '10' } });
  }
  function fill(o: Row, filled: string, at = Date.now()) {
    const v = o.exchange_type as LegacyVenue;
    const change = new D(filled).minus(o.executed_qty).times(o.side === 'BUY' ? 1 : -1);
    qty[v] = new D(qty[v]).plus(change).toFixed();
    const fillPrice = o.price ?? (o.side === 'BUY' ? depth(v).asks[0][0] : depth(v).bids[0][0]);
    Object.assign(o, {
      state: filled === o.qty ? 'FILLED' : 'PARTIALLY_FILLED',
      executed_qty: filled,
      executed_avg_price: fillPrice,
      update_time: String(at),
    });
    const socket = privateWs, time_ms = Date.now();
    const pos = !flags.skipPosition && position(v), funds = !flags.skipAsset && asset();
    if (flags.skipPush !== o.time_in_force) push('order', o, time_ms);
    else push('usertrades', { user_id: uid, order_id: o.order_id, text: o.text, symbol: o.symbol, side: o.side,
      transaction_id: o.order_id, price: fillPrice, qty: change.abs().toFixed(), create_time: o.update_time }, time_ms);
    if (pos) socket.push({ channel: 'position', event: 'subscribe', time_ms, payload: pos });
    if (funds) socket.push({ channel: 'asset', event: 'subscribe', time_ms, payload: funds });
  }
  function cancel(o: Row) { o.state = 'CANCELLED'; o.update_time = String(Date.now()); push('order', o); }
  const byId = (id: string) => orders.find(o => o.order_id === id || o.text === id)!;
  function place(payload: Row) {
    const v = payload.symbol.split('_')[0] as Venue;
    const o: Row = {
      ...payload, reduce_only: String(payload.reduce_only), user_id: uid, exchange_type: v, business_type: 'FUTURE',
      attribute: 'COMMON', order_id: String(100 + orders.length), executed_qty: '0', executed_avg_price: '0',
      update_time: String(Date.now()), state: 'OPEN',
    };
    orders.push(o);
    return o;
  }
  const errors: unknown[] = [];
  function socket(url: string) {
    const ws = new Socket();
    if (url === 'wss://fstream.binance.com/public/ws/koruusdt@bookTicker') {
      return ws as unknown as WebSocket;
    }
    const isPublic = url === 'wss://api.gateio.ws/ws/crossex/public';
    if (isPublic) publicWs = ws;
    else { assert.equal(url, 'wss://api.gateio.ws/ws/crossex'); privateWs = ws; }
    ws.send = data => {
      if (data === 'ping') { ws.onmessage?.({ data: 'pong' }); return; }
      const msg = JSON.parse(data);
      const { event, channel, payload, request_id } = msg;
      if (isPublic) {
        if (channel === 'mark_price') for (const v of venues) publish(v);
        return;
      }
      if (event === 'ping') { ws.push({ event, channel: 'crossex.pong' }); return; }
      if (event === 'login') {
        flags.login++;
        const sign = createHmac('sha512', credentials.secret).update('channel=&event=login&time=' + msg.time).digest('hex');
        if (payload.sign !== sign || payload.api_key !== credentials.key) errors.push('invalid login');
        ws.push({ event, payload: { conn_id: 'test', user_id: uid } });
        return;
      }
      if (event === 'subscribe') {
        ws.push({ event, channel, payload });
        return;
      }
      if (!locked || !flags.writer || event !== 'api' || !request_id) errors.push('unauthorized write');
      const ack = { event, channel, request_id };
      if (channel === 'cancel_order') {
        flags.cancels++;
        flags.onCancel(byId(payload));
        ws.push(ack);
        return;
      }
      dispatched.push(payload);
      const o = place(payload);
      ws.push({ ...ack, payload: { text: o.text, order_id: o.order_id } });
      if (o.time_in_force === 'IOC') flags.onIoc(o);
      else flags.onMaker(o);
    };
    queueMicrotask(() => ws.onopen?.());
    return ws as unknown as WebSocket;
  }
  const fetchImpl: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    const path = url.pathname.replace('/api/v4/crossex/', ''), method = init?.method ?? 'GET';
    const now = Date.now(), json = Response.json;
    if (path === 'rule/symbols') return json(venues.map(v => ({
      exchange_type: v, symbol: symbol(v), business_type: 'FUTURE', state: 'live', support_rpi: true, support_cross: true,
      delist_time: '0', lot_size: '0.1', tick_size: '0.001', min_size: '0.1', min_notional: '5',
      max_limit_size: '50000', max_market_size: '1000', default_leverage: '10',
    })));
    if (path === 'rule/risk_limits') return json(venues.map(v => ({ symbol: symbol(v), tiers: [{
      tier: '1', min_risk_limit_value: '0', max_risk_limit_value: '999999',
      leverage_max: '25', maintenance_rate: '0.01', quick_cal_amount: '0',
    }] })));
    if (path === 'rule/open_capacity') return json([]);
    if (path.endsWith('/contracts/KORU_USDT')) return json({ name: 'KORU_USDT', type: 'direct', status: 'trading',
      in_delisting: false, quanto_multiplier: '1', mark_price: '10' });
    if (path.endsWith('/order_book')) return json({ ...depth('GATE'), update: now / 1000 });
    if (path.endsWith('/depth')) {
      if (hooks.depthFailure) return hooks.depthFailure;
      if (flags.depthOffline) return new Response('offline', { status: 503 });
      return json({ ...depth('BINANCE'), T: now });
    }
    if (path.endsWith('/premiumIndex')) return json({ symbol: 'KORUUSDT', markPrice: '10', time: now });
    if (method === 'GET' && url.href === 'https://fapi.binance.com/fapi/v1/fundingInfo') {
      return json([{ symbol: 'KORUUSDT', fundingIntervalHours: 4 }]);
    }
    if (path.startsWith('/api/v5/')) return json({ code: '0', data: [{ ...depth('OKX'), instId: 'KORU-USDT-SWAP',
      ts: String(now), ctType: 'linear', ctValCcy: 'KORU', state: 'live', ctVal: '1', markPx: '10' }] });
    if (path === 'accounts') {
      const override = hooks.accountResponse?.();
      if (override) return override;
      return json({ user_id: uid, account_mode: 'CROSS_EXCHANGE', position_mode: 'SINGLE', exchange_type: 'CROSSEX',
        maintenance_margin: '0', initial_margin: '0', initial_margin_rate: '0', maintenance_margin_rate: '0',
        available_margin: flags.margin, margin_balance: '100000', assets: [asset()] });
    }
    if (path === 'positions') {
      const override = hooks.positionsResponse?.();
      if (override) return override;
      return json(venues.filter(v => qty[v] !== '0').map(v => position(v)));
    }
    if (path === 'positions/leverage') return json(Object.fromEntries(venues.map(v => [symbol(v), '10'])));
    if (path === 'open_orders') return json(orders.filter(o => o.state === 'OPEN' || o.state === 'PARTIALLY_FILLED'));
    if (path === 'adl_rank') return json([{ user_id: uid, symbol: url.searchParams.get('symbol'),
      crossex_adl_rank: '5', exchange_adl_rank: '1' }]);
    if (path === 'history_orders' || path === 'history_trades') return json([]);
    if (path.startsWith('orders/')) {
      const o = byId(path.slice(7));
      if (!o) return json({ label: 'TRADE_ORDER_NOT_FOUND_ERROR' }, { status: 404 });
      if (method === 'DELETE') { flags.onCancel(o); return json(o); }
      return hooks.detailResponse?.(o) ?? json(hooks.lookupReply(o));
    }
    if (path === 'orders' && method === 'POST') {
      const o = place(JSON.parse(String(init!.body)));
      if (o.time_in_force === 'IOC') flags.onIoc(o);
      else flags.onMaker(o);
      return json({ text: o.text, order_id: o.order_id });
    }
    errors.push(path);
    throw new Error('unmocked exchange request: ' + path);
  };
  const options: ServiceOptions = {
    dir, market: createMarket(fetchImpl),
    clientFactory: (keys, _, guard, owner) => createClient(keys, fetchImpl, guard, owner, socket),
    pause: async ms => { await delay(ms >= 250 ? 10 : 2); },
    assertWriter() { if (!flags.writer) throw new Error('retired'); },
    holdLocks: async () => { assert.ok(!locked); locked = true; return { release() { locked = false; } }; },
    ...extraOptions,
  };
  let service = openCrossEx(options);
  t.after(() => {
    service.close(); rmSync(dir, { recursive: true, force: true }); assert.deepEqual(errors, []);
  });
  const command = (op: Operation, params: object) =>
    service.command(op, { requestId: randomUUID(), confirm: true, ...params }, 'session');
  const state = () => service.state('BINANCE');
  await command('setup', { bindingVersion: (await state()).bindingVersion, credentials });
  return {
    flags, hooks, ids, asset, position, orders, dispatched, qty, state, fill, push, cancel, publish,
    get ws() { return privateWs; },
    get service() { return service; },
    restart() { service.close(); locked = false; flags.writer = true; service = openCrossEx(options); },
    ledger() {
      const db = new DatabaseSync(join(dir, 'crossex-koru.sqlite'), { readOnly: true });
      try { return JSON.parse(String(db.prepare('SELECT payload FROM ledger').get()!.payload)) as Ledger; }
      finally { db.close(); }
    },
    mutateLedger(fn: (l: Ledger) => void) {
      const db = new DatabaseSync(join(dir, 'crossex-koru.sqlite'));
      try {
        const current = JSON.parse(String(db.prepare('SELECT payload FROM ledger').get()!.payload)) as Ledger;
        fn(current);
        db.prepare('UPDATE ledger SET payload = ?').run(JSON.stringify(current));
      } finally { db.close(); }
    },
    async start(patch: Partial<Plan> = {}) {
      flags.closing = patch.action === 'close';
      const preview = await service.preview({ ...basePlan, ...patch }, 'session');
      return (await command('start', { previewId: preview.previewId, mode: preview.plan.mode,
        ...(patch.makerLeg ? { makerLeg: patch.makerLeg } : {}) })).jobId!;
    },
    async tick() { await service.tick(); return state(); },
  };
}

test('R3 原场景回放：2463/9000 部分成交 usertrades 先于滞后 WS/REST 活单回报时配平不暂停，终态或同通道回退必进 review', async t => {
  // 1. 正向：复现用户截图（起仓 1000，已配对 1400 -> +63 = 2463/9000，净敞口 0）：
  //    usertrades 63 先到，随后收到滞后 WS OPEN(0) 与 PARTIALLY_FILLED(20)，且首次撤单复查 REST 也滞后返回 PARTIALLY_FILLED(20)，
  //    最终 CANCELLED(63) + Binance 市价对冲 63 股后任务保持 running 并继续完成后续批次。
  {
    t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
    t.after(() => t.mock.timers.reset());
    const f = await exchange(t, {
      pause: async ms => {
        t.mock.timers.tick(Math.min(ms, 80));
        await delay(2);
      },
    });
    f.qty.GATE = '1000';
    f.qty.BINANCE = '-1000';
    f.mutateLedger(l => {
      l.owned = { GATE: '1000', BINANCE: '-1000', OKX: '0' };
      l.ownedBySymbol = { GATE_FUTURE_KORU_USDT: '1000', BINANCE_FUTURE_KORU_USDT: '-1000' };
    });
    f.restart();
    await f.start({ mode: 'maker', qty: '8000', slice: '200', intervalSec: 1 });
    f.qty.GATE = '2400';
    f.qty.BINANCE = '-2400';
    f.mutateLedger(l => {
      l.owned = { GATE: '2400', BINANCE: '-2400', OKX: '0' };
      l.ownedBySymbol = { GATE_FUTURE_KORU_USDT: '2400', BINANCE_FUTURE_KORU_USDT: '-2400' };
      l.job!.done = '1400';
      l.job!.batches = 7;
      l.job!.status = 'paused';
    });
    f.restart();
    const resumed = f.ledger();
    await f.service.command('control', {
      requestId: randomUUID(), confirm: true, jobId: resumed.job!.id, action: 'resume',
      uid, remaining: '6600', revision: (await f.state()).revision, mode: 'maker',
    }, 'session');

    let gateBatchCalls = 0;
    let lagRestReads = 0;
    let cancelTriggered = false;
    let midBatchState: { done?: string; owned: Record<LegacyVenue, string>; secondQty: string } | undefined;
    let t0 = 0;
    f.flags.onMaker = o => {
      gateBatchCalls++;
      if (gateBatchCalls === 1) {
        t0 = Date.now();
        f.qty.GATE = '2463';
        Object.assign(o, {
          state: 'PARTIALLY_FILLED', executed_qty: '63', executed_avg_price: o.price, update_time: String(t0 + 50),
        });
        // (a) usertrades 63 股先到
        f.push('usertrades', {
          user_id: uid, order_id: o.order_id, text: o.text, symbol: o.symbol, side: o.side,
          transaction_id: '900063', price: o.price, qty: '63', create_time: String(t0 + 50),
        }, t0 + 50);
        // (b) 滞后 WS 活单快照 OPEN(0) 与 PARTIALLY_FILLED(20) 晚到
        f.push('order', {
          ...o, state: 'OPEN', executed_qty: '0', executed_avg_price: '0', update_time: String(t0),
        }, t0 + 51);
        f.push('order', {
          ...o, state: 'PARTIALLY_FILLED', executed_qty: '20', executed_avg_price: o.price, update_time: String(t0 + 10),
        }, t0 + 52);
        f.push('position', f.position('GATE'), t0 + 53);
        f.push('asset', f.asset(), t0 + 53);
        // (c) 对冲盘口跌破原挂单保护价触发主动撤单，复现 2463/9000 部分成交撤余
        setImmediate(() => {
          t.mock.timers.tick(60);
          f.flags.shortBid = '9.95';
          f.publish('GATE');
          f.publish('BINANCE');
        });
        return;
      }
      if (gateBatchCalls === 2) {
        const snap = f.ledger();
        midBatchState = { done: snap.job?.done, owned: { ...snap.owned }, secondQty: o.qty };
      }
      f.fill(o, o.qty);
    };
    f.hooks.lookupReply = o => {
      if (gateBatchCalls === 1 && o.exchange_type === 'GATE') {
        if (!cancelTriggered && lagRestReads === 0) {
          lagRestReads++;
          return {
            ...o, state: 'PARTIALLY_FILLED', executed_qty: '20', executed_avg_price: o.price, update_time: String(t0 + 10),
          };
        }
        if (cancelTriggered && lagRestReads < 2) {
          lagRestReads++;
          return {
            ...o, state: 'PARTIALLY_FILLED', executed_qty: '20', executed_avg_price: o.price, update_time: String(t0 + 15),
          };
        }
      }
      return o;
    };
    f.flags.onCancel = o => {
      cancelTriggered = true;
      Object.assign(o, {
        state: 'CANCELLED', executed_qty: '63', executed_avg_price: o.price, update_time: String(t0 + 70),
      });
      // 延迟推送终态，确保撤单复查（LiveDrain）必然读到一次滞后 PARTIALLY_FILLED(20) 后再拿到 CANCELLED(63)
      setTimeout(() => f.push('order', o, Date.now()), 8);
    };
    f.flags.onIoc = o => {
      f.fill(o, o.qty);
    };

    const s1 = await f.tick();
    assert.equal(s1.job?.status, 'running', s1.job?.message);
    assert.deepEqual(midBatchState, {
      done: '1463',
      owned: { GATE: '2463', BINANCE: '-2463', OKX: '0' },
      secondQty: '137',
    });
    assert.equal(f.ledger().inBatch, false);
    assert.equal(f.ledger().job?.done, '1600');
    assert.deepEqual(f.ledger().owned, { GATE: '2600', BINANCE: '-2600', OKX: '0' });
    assert.ok(lagRestReads >= 1);

    // 下一批正常继续开仓推进
    t.mock.timers.tick(1500);
    f.flags.shortBid = '10.01';
    f.publish('GATE');
    f.publish('BINANCE');
    const s2 = await f.tick();
    t.mock.timers.reset();
    assert.equal(s2.job?.status, 'running', s2.job?.message);
    assert.equal(f.ledger().job?.done, '1800');
    assert.deepEqual(f.ledger().owned, { GATE: '2800', BINANCE: '-2800', OKX: '0' });
  }

  // 2. 负向 A：终态 CANCELLED 的累计成交量（20）低于已见 usertrades（63），严禁按滞后放行，必进 review
  {
    const f = await exchange(t);
    let t0 = 0;
    f.flags.onMaker = o => {
      t0 = Date.now();
      f.push('usertrades', {
        user_id: uid, order_id: o.order_id, text: o.text, symbol: o.symbol, side: o.side,
        transaction_id: '900063', price: o.price, qty: '63', create_time: String(t0 + 50),
      }, t0 + 50);
      setTimeout(() => { f.flags.shortBid = '9.95'; f.publish('BINANCE'); }, 15);
    };
    f.flags.onCancel = o => {
      Object.assign(o, {
        state: 'CANCELLED', executed_qty: '20', executed_avg_price: o.price, update_time: String(t0 + 60),
      });
      f.push('order', o, t0 + 60);
    };
    await f.start({ mode: 'maker', qty: '200', slice: '100', intervalSec: 60 });
    const s = await f.tick();
    assert.equal(s.job?.status, 'review', s.job?.message);
    assert.ok(f.ledger().job?.pending);
    assert.equal(f.ledger().pendingFill, '63');
  }

  // 3. 负向 B：活单委托同源时间戳前进（T+10 -> T+30）但累计成交回退（40 -> 20），不被当作滞后活单放行，必进 review
  {
    const f = await exchange(t);
    let t0 = 0;
    f.flags.onMaker = o => {
      t0 = Date.now();
      f.push('order', {
        ...o, state: 'PARTIALLY_FILLED', executed_qty: '40', executed_avg_price: o.price, update_time: String(t0 + 10),
      }, t0 + 10);
      f.push('usertrades', {
        user_id: uid, order_id: o.order_id, text: o.text, symbol: o.symbol, side: o.side,
        transaction_id: '900063', price: o.price, qty: '63', create_time: String(t0 + 50),
      }, t0 + 50);
      Object.assign(o, {
        state: 'PARTIALLY_FILLED', executed_qty: '20', executed_avg_price: o.price, update_time: String(t0 + 30),
      });
      f.push('order', o, t0 + 52);
    };
    f.flags.onCancel = o => {
      // REST 仍返回累计回退后的冲突帧
      Object.assign(o, {
        state: 'PARTIALLY_FILLED', executed_qty: '20', executed_avg_price: o.price, update_time: String(t0 + 30),
      });
    };
    await f.start({ mode: 'maker', qty: '200', slice: '100', intervalSec: 60 });
    const s = await f.tick();
    assert.equal(s.job?.status, 'review', s.job?.message);
  }

  // 4. 负向 C（P1-1 / P3-2）：REST lookup 返回时间前进而成交倒退（40@T+10 -> 20@T+30），或滞后帧触发 invalidate(false) 后同刻同量均价冲突，merge 不覆盖高水位且必进 review
  {
    const restReg = await exchange(t);
    let t0 = 0;
    restReg.flags.onMaker = o => {
      t0 = Date.now();
      restReg.push('order', {
        ...o, state: 'PARTIALLY_FILLED', executed_qty: '40', executed_avg_price: o.price, update_time: String(t0 + 10),
      }, t0 + 10);
      restReg.push('usertrades', {
        user_id: uid, order_id: o.order_id, text: o.text, symbol: o.symbol, side: o.side,
        transaction_id: '900064', price: o.price, qty: '63', create_time: String(t0 + 50),
      }, t0 + 50);
      setTimeout(() => { restReg.flags.shortBid = '9.95'; restReg.publish('BINANCE'); }, 15);
    };
    restReg.hooks.lookupReply = o => (o.exchange_type === 'GATE'
      ? { ...o, state: 'PARTIALLY_FILLED', executed_qty: '20', executed_avg_price: o.price, update_time: String(t0 + 30) }
      : o);
    restReg.flags.onCancel = () => {};
    await restReg.start({ mode: 'maker', qty: '200', slice: '100', intervalSec: 60 });
    const sRest = await restReg.tick();
    assert.equal(sRest.job?.status, 'review', sRest.job?.message);
    assert.equal(restReg.ledger().pendingOrderRegressed, true);
    assert.equal(restReg.ledger().pendingOrderFill, '40');

    const avgConf = await exchange(t);
    let t1 = 0;
    avgConf.flags.onMaker = o => {
      t1 = Date.now();
      avgConf.push('order', {
        ...o, state: 'PARTIALLY_FILLED', executed_qty: '40', executed_avg_price: o.price, update_time: String(t1 + 10),
      }, t1 + 10);
      avgConf.push('usertrades', {
        user_id: uid, order_id: o.order_id, text: o.text, symbol: o.symbol, side: o.side,
        transaction_id: '900065', price: o.price, qty: '63', create_time: String(t1 + 50),
      }, t1 + 50);
      // 滞后 OPEN(0) 先触发 invalidate(false) 清空内存 reports，随后同刻同量但均价冲突的帧到达
      avgConf.push('order', {
        ...o, state: 'OPEN', executed_qty: '0', executed_avg_price: '0', update_time: String(t1),
      }, t1 + 51);
      avgConf.push('order', {
        ...o, state: 'PARTIALLY_FILLED', executed_qty: '40', executed_avg_price: '9.5', update_time: String(t1 + 10),
      }, t1 + 52);
    };
    avgConf.flags.onCancel = () => {};
    await avgConf.start({ mode: 'maker', qty: '200', slice: '100', intervalSec: 60 });
    const sAvg = await avgConf.tick();
    assert.equal(sAvg.job?.status, 'review', sAvg.job?.message);
    assert.equal(avgConf.ledger().pendingOrderRegressed, true);
  }

  // 5. 边界 D（P2-2）：单批即发计划（qty === slice）不属于 splitOpenPlan，不启用滞后非终态放宽
  {
    const single = await exchange(t);
    single.flags.onMaker = o => {
      const now = Date.now();
      single.push('usertrades', {
        user_id: uid, order_id: o.order_id, text: o.text, symbol: o.symbol, side: o.side,
        transaction_id: '900066', price: o.price, qty: '4', create_time: String(now + 20),
      }, now + 20);
      single.push('order', {
        ...o, state: 'OPEN', executed_qty: '0', executed_avg_price: '0', update_time: String(now),
      }, now + 21);
    };
    single.flags.onCancel = o => {
      Object.assign(o, { state: 'CANCELLED', executed_qty: '4', executed_avg_price: o.price, update_time: String(Date.now() + 40) });
      single.push('order', o);
    };
    await single.start({ mode: 'maker', qty: '10', slice: '10', intervalSec: 60 });
    const sSingle = await single.tick();
    assert.notEqual(sSingle.job?.status, 'running');
  }
});

test('R3 批间与 openRetry 闲置推送：无害资产/同仓位/已结清终态回声不误停，低余额收紧与外部异动立即拦截', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  t.after(() => t.mock.timers.reset());
  // 1. 正向：openRetry 等待期间收到合法 USDT asset、一致仓位与上一批终态 order 回声，不触发“专户状态有变化”暂停
  {
    const f = await exchange(t);
    await f.start({ mode: 'maker', qty: '20', slice: '10', intervalSec: 1 });
    await f.tick();
    assert.equal(f.ledger().job?.done, '10');

    // 第二批因深度不足进入 openRetry
    t.mock.timers.tick(1200);
    f.flags.depth = '1';
    f.publish('GATE');
    f.publish('BINANCE');
    await f.tick();
    assert.equal(f.ledger().job?.openRetry?.attempts, 1);

    // 闲置期收到无害回声推送
    f.flags.asset = '95000';
    f.push('asset', f.asset());
    f.push('position', f.position('GATE'));
    f.push('position', f.position('BINANCE'));
    const lastSettled = f.orders[0];
    f.push('order', lastSettled);

    // 恢复深度后自动完成第二批
    t.mock.timers.tick(2000);
    f.flags.depth = '10000';
    f.publish('GATE');
    f.publish('BINANCE');
    const done = await f.tick();
    assert.equal(done.job?.status, 'completed', done.job?.message);
    assert.equal(f.ledger().job?.done, '20');
  }

  // 2. 负向 A：闲置 asset 推送可用保证金骤降至 0.01，即使 REST accounts 仍滞后返回 100000，也须按收紧余额拦截并暂停
  {
    const f = await exchange(t);
    await f.start({ mode: 'maker', qty: '20', slice: '10', intervalSec: 1 });
    await f.tick();
    assert.equal(f.ledger().job?.done, '10');
    const ordersBefore = f.orders.length;

    t.mock.timers.tick(1200);
    f.flags.asset = '0.01';
    f.flags.margin = '100000'; // REST 仍滞后高余额
    f.push('asset', f.asset());

    f.publish('GATE');
    f.publish('BINANCE');
    const paused = await f.tick();
    assert.equal(paused.job?.status, 'paused', paused.job?.message);
    assert.match(paused.job!.message, /可用保证金不足/);
    assert.equal(f.orders.length, ordersBefore);
  }

  // 3. 负向 B：闲置 position 推送出现外部仓位变动（数量或 position_id 变化），立即递增 version 并暂停
  {
    const f = await exchange(t);
    await f.start({ mode: 'maker', qty: '20', slice: '10', intervalSec: 1 });
    await f.tick();
    t.mock.timers.tick(1200);
    f.flags.depth = '1';
    f.publish('GATE');
    f.publish('BINANCE');
    await f.tick();
    assert.equal(f.ledger().job?.openRetry?.attempts, 1);

    const ordersBefore = f.orders.length;
    f.push('position', { ...f.position('GATE'), position_qty: '12', position_value: '120' });
    t.mock.timers.tick(2000);
    f.flags.depth = '10000';
    f.publish('GATE');
    f.publish('BINANCE');
    const paused = await f.tick();
    assert.equal(paused.job?.status, 'paused', paused.job?.message);
    assert.match(paused.job!.message, /专户状态有变化/);
    assert.equal(f.orders.length, ordersBefore);
  }

  // 4. 负向 C（P1-2 / P2-1）：RPI 分批开仓批间低余额推送跨 WS 断线重连仍收紧滞后 REST；维持保证金突增立即递增 version 阻断 openRetry
  {
    const rpi = await exchange(t);
    await rpi.start({ mode: 'rpi', qty: '20', slice: '10', intervalSec: 1 });
    await rpi.tick();
    assert.equal(rpi.ledger().job?.done, '10');
    const ordersBefore = rpi.orders.length;

    t.mock.timers.tick(1200);
    rpi.flags.asset = '0.01';
    rpi.flags.margin = '100000';
    rpi.push('asset', rpi.asset());
    // 闲置期私有 WS 断线，下一批 prepareMaker 重连须继承 idleAvailable=0.01
    rpi.ws.close(1006);
    rpi.publish('GATE');
    rpi.publish('BINANCE');
    const pausedLow = await rpi.tick();
    assert.equal(pausedLow.job?.status, 'paused', pausedLow.job?.message);
    assert.match(pausedLow.job!.message, /可用保证金不足/);
    assert.equal(rpi.orders.length, ordersBefore);

    const mmSurge = await exchange(t);
    await mmSurge.start({ mode: 'rpi', qty: '20', slice: '10', intervalSec: 1 });
    await mmSurge.tick();
    t.mock.timers.tick(1200);
    mmSurge.flags.depth = '1';
    mmSurge.publish('GATE');
    mmSurge.publish('BINANCE');
    await mmSurge.tick();
    assert.equal(mmSurge.ledger().job?.openRetry?.attempts, 1);

    const mmOrdersBefore = mmSurge.orders.length;
    mmSurge.flags.asset = '95000';
    mmSurge.flags.mm = '5000';
    mmSurge.push('asset', mmSurge.asset());
    t.mock.timers.tick(2000);
    mmSurge.flags.depth = '10000';
    mmSurge.publish('GATE');
    mmSurge.publish('BINANCE');
    const pausedMm = await mmSurge.tick();
    assert.equal(pausedMm.job?.status, 'paused', pausedMm.job?.message);
    assert.match(pausedMm.job!.message, /专户状态有变化/);
    assert.equal(mmSurge.orders.length, mmOrdersBefore);
  }
});

test('R3 批内瞬时读故障、触价上限与 OKX 断线复查：无敞口自动恢复，L054 成交后核仓失败严守 review', async t => {
  // 1. 正向 A1：追踪期 GET /orders/:id 遇一次瞬时 503，走 requestOrderCheck + checkLatePush 复查原单后自动续挂不暂停
  {
    const f = await exchange(t);
    f.flags.skipAsset = true;
    let firstMaker = true;
    let transient503 = true;
    f.flags.onMaker = o => {
      if (firstMaker) {
        firstMaker = false;
        f.push('order', o);
        return;
      }
      f.fill(o, o.qty);
    };
    f.hooks.detailResponse = o => {
      if (o.exchange_type === 'GATE' && transient503) {
        transient503 = false;
        return new Response('offline', { status: 503 });
      }
      return undefined;
    };
    await f.start({ mode: 'maker', qty: '20', slice: '10', intervalSec: 1 });
    const s = await f.tick();
    assert.equal(s.job?.status, 'running', s.job?.message);
    assert.equal(f.ledger().job?.done, '10');
  }

  // 2. 正向 A2：子单 #1 成交 4 股对冲并完成核仓（unverifiedFill = false），子单 #2 零成交撤单后重读账户遇瞬时 503，
  //    advanceOrWaitOpen 干净收束本批已配对 4 股并推进下一批，绝不误入 review
  {
    t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
    const f = await exchange(t, {
      pause: async ms => {
        t.mock.timers.tick(Math.min(ms, 80));
        await delay(2);
      },
    });
    let subOrder = 0;
    let failNextIdleAccount = false;
    f.flags.onMaker = o => {
      subOrder++;
      if (subOrder === 1) {
        f.fill(o, '4');
        setImmediate(() => {
          t.mock.timers.tick(20);
          f.flags.shortBid = '9.95';
          f.publish('GATE');
          f.publish('BINANCE');
        });
        return;
      }
      if (subOrder === 2) {
        f.push('order', o);
        setImmediate(() => {
          t.mock.timers.tick(20);
          f.flags.shortBid = '9.95';
          f.publish('GATE');
          f.publish('BINANCE');
        });
        return;
      }
      f.fill(o, o.qty);
    };
    f.flags.onCancel = o => {
      f.cancel(o);
      if (subOrder === 2) {
        // 子单 #2 零成交终态结清后推进时钟超过 MAKER_ACCOUNT_REUSE_MAX_AGE_MS(3000ms)，令续挂子单 #3 前的空闲 readIdleAccount 遇瞬时 503
        t.mock.timers.tick(3200);
        failNextIdleAccount = true;
      } else {
        t.mock.timers.tick(20);
      }
      f.flags.shortBid = '10.01';
      f.publish('GATE');
      f.publish('BINANCE');
    };
    f.flags.onIoc = o => {
      f.fill(o, o.qty);
    };
    f.hooks.accountResponse = () =>
      (failNextIdleAccount && !f.ledger().job?.pending) ? new Response('offline', { status: 503 }) : undefined;

    await f.start({ mode: 'maker', qty: '20', slice: '10', intervalSec: 1 });
    const s1 = await f.tick();
    assert.equal(s1.job?.status, 'running', s1.job?.message);
    assert.equal(f.ledger().inBatch, false);
    assert.equal(f.ledger().job?.done, '4');

    failNextIdleAccount = false;
    t.mock.timers.tick(1500);
    f.publish('GATE');
    f.publish('BINANCE');
    const s2 = await f.tick();
    t.mock.timers.reset();
    assert.equal(s2.job?.status, 'running', s2.job?.message);
    assert.equal(f.ledger().job?.done, '14');
  }

  // 3. 负向 B（L054）：子单成交对冲后 readIdleAccount 连续 503 未能核实实仓（unverifiedFill = true），绝不自动恢复，必进 review
  {
    const f = await exchange(t);
    f.flags.onMaker = o => {
      f.fill(o, '4');
      setTimeout(() => { f.flags.shortBid = '9.95'; f.publish('BINANCE'); }, 15);
    };
    f.flags.onIoc = o => {
      f.fill(o, o.qty);
      f.hooks.accountResponse = () => new Response('offline', { status: 503 });
    };
    await f.start({ mode: 'maker', qty: '20', slice: '10', intervalSec: 1 });
    const s = await f.tick();
    assert.equal(s.job?.status, 'review', s.job?.message);
  }

  // 4. 正向 + 有界上限 C：分批开仓连续 Post-Only 触价拒绝转入 openRetry 自动复查，恢复后完成；超 8 次上限仍暂停
  {
    t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
    const f = await exchange(t);
    let rejectTouches = true;
    f.flags.onMaker = o => {
      if (rejectTouches) {
        o.state = 'REJECT';
        o.reason = 'ORDER_POC_IMMEDIATE';
        f.push('order', o);
        return;
      }
      f.fill(o, o.qty);
    };
    await f.start({ mode: 'maker', qty: '20', slice: '10', intervalSec: 1 });
    const s1 = await f.tick();
    assert.equal(s1.job?.status, 'running', s1.job?.message);
    assert.equal(f.ledger().job?.openRetry?.attempts, 1);

    rejectTouches = false;
    t.mock.timers.tick(2000);
    f.publish('GATE');
    f.publish('BINANCE');
    await f.tick();
    assert.equal(f.ledger().job?.done, '10');
    assert.equal(f.ledger().job?.openRetry, undefined);

    // 若连续 8 轮复查均未达成开仓，第 9 轮触发有界暂停（前 7 轮用深度不足快速推进，第 8、9 轮用混合触价撤拒验证封顶）
    let bounceSeq = 0;
    f.flags.onMaker = o => {
      bounceSeq++;
      if (bounceSeq % 4 === 1) {
        f.cancel(o);
      } else {
        o.state = 'REJECT';
        o.reason = 'ORDER_POC_IMMEDIATE';
        f.push('order', o);
      }
    };
    f.flags.depth = '1';
    for (let i = 1; i <= 7; i++) {
      t.mock.timers.tick(35_000);
      f.publish('GATE');
      f.publish('BINANCE');
      const si = await f.tick();
      assert.equal(si.job?.status, 'running', si.job?.message);
      assert.equal(f.ledger().job?.openRetry?.attempts, i);
    }
    f.flags.depth = '10000';
    t.mock.timers.tick(35_000);
    f.publish('GATE');
    f.publish('BINANCE');
    const s8 = await f.tick();
    assert.equal(s8.job?.status, 'running', s8.job?.message);
    assert.equal(f.ledger().job?.openRetry?.attempts, 8);

    bounceSeq = 0;
    t.mock.timers.tick(35_000);
    f.publish('GATE');
    f.publish('BINANCE');
    const capped = await f.tick();
    t.mock.timers.reset();
    assert.equal(capped.job?.status, 'paused', capped.job?.message);
    assert.match(capped.job!.message, /自动复查已达上限/);
  }

  // 5. 正向 D：普通 Maker 挂单跟踪期间按原号查单临时超时自动触发原单复查并继续；OKX 空腿分批开仓遇滞后非终态与触价拒单自动续批
  {
    const f = await exchange(t);
    let failOnce = true;
    f.flags.onMaker = o => {
      if (f.orders.filter(x => x.exchange_type === 'GATE').length === 1) {
        f.qty.GATE = '4';
        Object.assign(o, { state: 'PARTIALLY_FILLED', executed_qty: '4', executed_avg_price: o.price, update_time: String(Date.now()) });
        f.push('usertrades', {
          user_id: uid, order_id: o.order_id, text: o.text, symbol: o.symbol, side: o.side,
          transaction_id: '900091', price: o.price, qty: '4', create_time: String(Date.now()),
        });
        f.hooks.detailResponse = () => {
          if (failOnce) { failOnce = false; return new Response('offline', { status: 503 }); }
          return undefined;
        };
        return;
      }
      f.fill(o, o.qty);
    };
    f.flags.onCancel = o => {
      Object.assign(o, { state: 'CANCELLED', executed_qty: '4', executed_avg_price: o.price, update_time: String(Date.now()) });
      f.push('order', o);
    };
    await f.start({ mode: 'maker', qty: '20', slice: '10', intervalSec: 1 });
    const s1 = await f.tick();
    assert.equal(s1.job?.status, 'running', s1.job?.message);
    assert.equal(f.ledger().job?.done, '10');

    // 触价重试按交易所事件推进时间，隔离并发测试的调度耗时。
    t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
    const okx = await exchange(t);
    let okxMakerSeq = 0;
    let lagRead = false;
    okx.hooks.lookupReply = o => {
      if (o === okx.orders[0] && o.state === 'OPEN' && !lagRead) {
        lagRead = true;
        t.mock.timers.tick(5);
        okx.flags.shortBid = '9.95';
        okx.publish('OKX');
      }
      return o;
    };
    okx.flags.onMaker = o => {
      okxMakerSeq++;
      if (okxMakerSeq === 1) {
        const now = Date.now();
        t.mock.timers.tick(10);
        okx.qty.GATE = '4';
        okx.push('usertrades', {
          user_id: uid, order_id: o.order_id, text: o.text, symbol: o.symbol, side: o.side,
          transaction_id: '900092', price: o.price, qty: '4', create_time: String(now + 10),
        });
        okx.push('order', { ...o, state: 'OPEN', executed_qty: '0', executed_avg_price: '0', update_time: String(now + 5) });
        return;
      }
      if (okxMakerSeq <= 5) {
        t.mock.timers.tick(5);
        o.update_time = String(Date.now());
        o.state = 'REJECT';
        o.reason = 'ORDER_POC_IMMEDIATE';
        okx.push('order', o);
        return;
      }
      okx.fill(o, o.qty);
    };
    okx.flags.onCancel = o => {
      t.mock.timers.tick(20);
      Object.assign(o, { state: 'CANCELLED', executed_qty: '4', executed_avg_price: o.price, update_time: String(Date.now()) });
      okx.push('order', o);
      okx.flags.shortBid = '10.01';
      okx.publish('OKX');
    };
    await okx.start({ mode: 'maker', short: 'OKX', qty: '20', slice: '10', intervalSec: 1 });
    const okxS1 = await okx.tick();
    t.mock.timers.reset();
    assert.ok(lagRead);
    assert.equal(okxMakerSeq, 5);
    assert.equal(okxS1.job?.status, 'running', okxS1.job?.message);
    assert.equal(okx.ledger().job?.done, '4');
    assert.deepEqual(okx.ledger().owned, { GATE: '4', BINANCE: '0', OKX: '-4' });
  }

  // 6. 负向 E（P1-3）：空闲核仓首错含 partialReadRisk（accounts 已返回而 positions 503）或批末风控否决时，禁止误走自动恢复或伪造成功复查记录；recheckMakerGroup 临时失败时保留下批 accountCheck
  {
    t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
    const partialBlocked = await exchange(t, {
      pause: async ms => {
        t.mock.timers.tick(Math.min(ms, 80));
        await delay(2);
      },
    });
    let subSeq = 0;
    let triggerPartialFail = false;
    let failRecheckAccounts = false;
    partialBlocked.flags.onMaker = o => {
      subSeq++;
      if (subSeq <= 2) {
        if (subSeq === 1) partialBlocked.fill(o, '4');
        else partialBlocked.push('order', o);
        setImmediate(() => {
          t.mock.timers.tick(20);
          partialBlocked.flags.shortBid = '9.95';
          partialBlocked.publish('GATE');
          partialBlocked.publish('BINANCE');
        });
        return;
      }
      partialBlocked.fill(o, o.qty);
    };
    partialBlocked.flags.onCancel = o => {
      partialBlocked.cancel(o);
      if (subSeq === 2) {
        t.mock.timers.tick(3200);
        triggerPartialFail = true;
      } else {
        t.mock.timers.tick(20);
      }
      partialBlocked.flags.shortBid = '10.01';
      partialBlocked.publish('GATE');
      partialBlocked.publish('BINANCE');
    };
    partialBlocked.hooks.positionsResponse = () => {
      if (triggerPartialFail && !partialBlocked.ledger().job?.pending) {
        triggerPartialFail = false;
        failRecheckAccounts = true;
        return new Response('offline', { status: 503 });
      }
      return undefined;
    };
    partialBlocked.hooks.accountResponse = () =>
      (failRecheckAccounts && !partialBlocked.ledger().job?.pending) ? new Response('offline', { status: 503 }) : undefined;

    await partialBlocked.start({ mode: 'maker', qty: '20', slice: '10', intervalSec: 1 });
    const sBlocked = await partialBlocked.tick();
    assert.notEqual(sBlocked.job?.status, 'running');
    assert.equal(partialBlocked.ledger().job?.openRetry, undefined);
    assert.ok(!partialBlocked.ledger().job?.pushChecks?.some(c => c.result.includes('转入下批自动复查')));

    // recheckMakerGroup 也遇 503 时（!idleGroupChecked），转入下一批须携带 accountCheck 屏障
    const needBarrier = await exchange(t, {
      pause: async ms => {
        t.mock.timers.tick(Math.min(ms, 80));
        await delay(2);
      },
    });
    let seq2 = 0;
    let failAllIdle = false;
    needBarrier.flags.onMaker = o => {
      seq2++;
      if (seq2 <= 2) {
        if (seq2 === 1) needBarrier.fill(o, '4');
        else needBarrier.push('order', o);
        setImmediate(() => {
          t.mock.timers.tick(20);
          needBarrier.flags.shortBid = '9.95';
          needBarrier.publish('GATE');
          needBarrier.publish('BINANCE');
        });
        return;
      }
      needBarrier.fill(o, o.qty);
    };
    needBarrier.flags.onCancel = o => {
      needBarrier.cancel(o);
      if (seq2 === 2) {
        t.mock.timers.tick(3200);
        failAllIdle = true;
      } else {
        t.mock.timers.tick(20);
      }
      needBarrier.flags.shortBid = '10.01';
      needBarrier.publish('GATE');
      needBarrier.publish('BINANCE');
    };
    needBarrier.hooks.accountResponse = () =>
      (failAllIdle && !needBarrier.ledger().job?.pending) ? new Response('offline', { status: 503 }) : undefined;
    needBarrier.hooks.detailResponse = () =>
      (failAllIdle && !needBarrier.ledger().job?.pending) ? new Response('offline', { status: 503 }) : undefined;

    await needBarrier.start({ mode: 'maker', qty: '20', slice: '10', intervalSec: 1 });
    const sBarrier = await needBarrier.tick();
    assert.equal(sBarrier.job?.status, 'running', sBarrier.job?.message);
    assert.deepEqual(needBarrier.ledger().job?.openRetry?.accountCheck, {});

    failAllIdle = false;
    t.mock.timers.tick(1500);
    needBarrier.publish('GATE');
    needBarrier.publish('BINANCE');
    const sBarrierNext = await needBarrier.tick();
    t.mock.timers.reset();
    assert.equal(sBarrierNext.job?.status, 'running', sBarrierNext.job?.message);
    assert.equal(needBarrier.ledger().job?.done, '14');
    assert.equal(needBarrier.ledger().job?.openRetry, undefined);
  }
});

function genericRule(opts: Partial<Rule> = {}): Rule {
  return {
    step: '1', tick: '0.01', min: '1', minNotional: '5', maxLimit: '10000', maxMarket: '5000',
    defaultLeverage: '10', supportRpi: true, supportCross: true,
    tiers: [{ min: '0', max: '500000', leverage: '20', maintenance: '0.02', deduction: '0' }],
    ...opts,
  };
}

function genericQuote(venue: Quote['venue'], sym: string, mark: string, at: number, depthQty = '5000'): Quote {
  const m = Number(mark);
  const bid = (m - 0.01).toFixed(2), ask = (m + 0.01).toFixed(2);
  return {
    venue, symbol: sym, quoteCoin: 'USDT', at,
    bids: [[bid, depthQty]], asks: [[ask, depthQty]],
    bid, ask, mark, markAt: at, funding: '0', nextFunding: at + 3600_000,
    rule: genericRule(), ruleAt: at, capacity: null, capacityAt: at, capacityError: null, error: null,
  };
}

function genericAccount(at: number, symA: string, symB: string, extra: Partial<Account> = {}): Account {
  return {
    uid: '1001', at, equity: '100000', initialMargin: '0', maintenanceMargin: '0', available: '100000',
    leverage: { GATE: '10', BINANCE: '10', OKX: '10' },
    positions: { GATE: '0', BINANCE: '0', OKX: '0' },
    positionsBySymbol: { [symA]: '0', [symB]: '0' },
    leverageBySymbol: { [symA]: '10', [symB]: '10' },
    assetPrices: { USDT: '1' }, assetCoins: ['USDT'],
    openOrders: [], risks: {}, openBlocked: null, positionVersion: 'pv-g1',
    ...extra,
  };
}

test('R3 通用等量分批开仓（generic-exec）：瞬时读/深度故障与 Maker 滞后轮询自动恢复，pairWaitRisk 保证金不足立即否决', async t => {
  const symA = 'BYBIT_FUTURE_BTC_USDT', symB = 'BINANCE_FUTURE_BTC_USDT';
  const pair: PairConfig = {
    id: 'bybit-bn-btc-1x',
    label: 'Bybit BTC 多 + BN BTC 空 (1:1)',
    legA: { venue: 'BYBIT', symbol: symA, side: 'LONG' },
    legB: { venue: 'BINANCE', symbol: symB, side: 'SHORT' },
    ratioMode: 'qty',
    ratio: '1',
  };

  // 1. 正向 A + 负向 B：瞬时读取失败、盘口超过 2 秒时间差均自动进入 openRetry；但若同时保证金不足则被 pairWaitRisk 立即否决暂停
  {
    const dir = mkdtempSync(join(tmpdir(), 'cx-gen-auto-'));
    const book = openLedger(dir, () => {});
    t.after(() => { book.close(); rmSync(dir, { recursive: true, force: true }); });
    let clock = Date.now();
    let mode: 'transient-read' | 'skew' | 'book-down-low-margin' = 'transient-read';
    const plan: Plan = {
      mode: 'maker', makerLeg: 'A', action: 'open', short: 'BINANCE', pair,
      qty: '20', slice: '10', intervalSec: 5, spreadBps: '0', slippageBps: '20',
      capital: '100000', gateLeverage: '10', shortLeverage: '10', legALeverage: '10', legBLeverage: '10', feeBps: '5', dividend: '0',
    };
    book.update(s => {
      s.binding = { uid: '1001', fingerprint: 'fp' };
      s.activePair = pair;
      s.job = {
        id: 'job-gen-1', plan, status: 'running', message: '', done: '0', batches: 0,
        nextAt: clock, createdAt: clock, validUntil: clock + 86_400_000, updatedAt: clock, pending: null, lastOrders: [],
      };
    });
    const readPair = async () => ({
      gate: genericQuote('BYBIT', symA, '100', clock),
      short: mode === 'book-down-low-margin'
        ? { ...genericQuote('BINANCE', symB, '100.1', clock), bids: [], asks: [], bid: null, ask: null, bookUnavailable: true as const }
        : genericQuote('BINANCE', symB, '100.1', mode === 'skew' ? clock - 2500 : clock),
    });
    const run = () => executePairBatch({
      book, market: { read: readPair, readPair }, now: () => clock, reads: privateReads(book),
      client: (): CrossExClient => ({
        async account() {
          if (mode === 'transient-read') throw new ReadFailure('CrossEx 读取超时或连接异常', false, true);
          return genericAccount(clock, symA, symB, mode === 'book-down-low-margin' ? { available: '0.01' } : {});
        },
        async place() { throw new Error('unexpected place'); },
        async history() { return { orders: [], trades: [] }; },
        async lookup() { return null; },
        async proveMissing() {},
        async setLeverage() {},
      }),
      pause: async ms => { clock += ms; },
      stopping: () => false,
      cancelMaker: async () => {},
    });

    await run();
    assert.equal(book.state.job?.status, 'running');
    assert.equal(book.state.job?.openRetry?.attempts, 1);

    clock += 6000;
    mode = 'skew';
    await run();
    assert.equal(book.state.job?.status, 'running');
    assert.equal(book.state.job?.openRetry?.attempts, 2);

    clock += 6000;
    mode = 'book-down-low-margin';
    await run();
    assert.equal(book.state.job?.status, 'paused', book.state.job?.message);
    assert.match(book.state.job!.message, /可用保证金不足/);
  }

  // 2. 正向 C：通用 Maker 首腿收到 usertrades 成交推送后，首次 lookup 轮询滞后返回 OPEN(0) 不误入 review，终态结清并完成对冲推进下一批
  {
    const dir = mkdtempSync(join(tmpdir(), 'cx-gen-lag-'));
    const book = openLedger(dir, () => {});
    t.after(() => { book.close(); rmSync(dir, { recursive: true, force: true }); });
    let clock = Date.now();
    const positions: Record<string, string> = { [symA]: '0', [symB]: '0' };
    const orders = new Map<string, Order>();
    let firstLookups = 0;
    const plan: Plan = {
      mode: 'maker', makerLeg: 'A', action: 'open', short: 'BINANCE', pair,
      qty: '20', slice: '10', intervalSec: 5, spreadBps: '0', slippageBps: '20',
      capital: '100000', gateLeverage: '10', shortLeverage: '10', legALeverage: '10', legBLeverage: '10', feeBps: '5', dividend: '0',
    };
    book.update(s => {
      s.binding = { uid: '1001', fingerprint: 'fp' };
      s.activePair = pair;
      s.job = {
        id: 'job-gen-lag', plan, status: 'running', message: '', done: '0', batches: 0,
        nextAt: clock, createdAt: clock, validUntil: clock + 86_400_000, updatedAt: clock, pending: null, lastOrders: [],
      };
    });
    const readPair = async () => ({
      gate: genericQuote('BYBIT', symA, '100', clock),
      short: genericQuote('BINANCE', symB, '100.1', clock),
    });
    await executePairBatch({
      book, market: { read: readPair, readPair }, now: () => clock, reads: privateReads(book),
      client: (guard): CrossExClient => ({
        async account() {
          return genericAccount(clock, symA, symB, { positionsBySymbol: { ...positions } });
        },
        async place(intent) {
          guard?.();
          const id = String(10001 + orders.size);
          if (orders.size === 0) {
            // 首腿发出后私有成交通道先到达，而首轮 REST lookup 仍滞后在 OPEN(0)
            capturePush(book, {
              user_id: '1001', order_id: id, text: intent.text, symbol: intent.symbol,
              side: intent.side, transaction_id: '20001', qty: intent.qty, price: intent.price,
              create_time: String(clock + 20),
            }, true);
            orders.set(intent.text, {
              ...intent, id, at: clock + 30, terminal: true, filled: intent.qty, average: intent.price, status: 'FILLED',
            });
            positions[symA] = intent.qty;
            return id;
          }
          orders.set(intent.text, {
            ...intent, id, at: clock + 40, terminal: true, filled: intent.qty, average: intent.price, status: 'FILLED',
          });
          positions[symB] = '-' + intent.qty;
          return id;
        },
        async lookup(intent) {
          const finalOrder = orders.get(intent.text) ?? null;
          if (finalOrder && intent.symbol === symA && firstLookups++ === 0) {
            return { ...finalOrder, at: clock + 5, terminal: false, filled: '0', average: null, status: 'OPEN' };
          }
          return finalOrder;
        },
        async history() { return { orders: [], trades: [] }; },
        async proveMissing() {},
        async setLeverage() {},
      }),
      pause: async ms => { clock += ms; },
      stopping: () => false,
      cancelMaker: async () => {},
    });

    assert.equal(book.state.job?.status, 'running', book.state.job?.message);
    assert.equal(book.state.job?.done, '10');
    assert.equal(firstLookups, 2);
    assert.deepEqual([ownedQtyFor(book.state, symA), ownedQtyFor(book.state, symB)], ['10', '-10']);
  }

  // 3. 通用等量分批开仓并发核仓时 /accounts 临时 503，但同轮 /positions 已发现外部非本模块仓位：openReadCheck 立即否决自动重试并暂停
  {
    const dir = mkdtempSync(join(tmpdir(), 'tp-cx-generic-partial-veto-'));
    const book = openLedger(dir, () => {});
    t.after(() => { book.close(); rmSync(dir, { recursive: true, force: true }); });
    const clock = Date.now();
    const plan: Plan = {
      mode: 'fok', action: 'open', short: 'BINANCE', pair,
      qty: '20', slice: '10', intervalSec: 5, spreadBps: '0', slippageBps: '20',
      capital: '100000', gateLeverage: '10', shortLeverage: '10', legALeverage: '10', legBLeverage: '10', feeBps: '5', dividend: '0',
    };
    book.update(s => {
      s.binding = { uid: '1001', fingerprint: 'fp' };
      s.activePair = pair;
      s.job = {
        id: 'job-gen-partial-veto', plan, status: 'running', message: '', done: '0', batches: 0,
        nextAt: clock, createdAt: clock, validUntil: clock + 86_400_000, updatedAt: clock, pending: null, lastOrders: [],
      };
    });
    const fetchPartial: typeof fetch = async input => {
      const path = new URL(String(input)).pathname.replace('/api/v4/crossex/', '');
      if (path === 'accounts') return new Response('offline', { status: 503 });
      if (path === 'open_orders') return Response.json([]);
      if (path === 'positions/leverage') {
        return Response.json({
          GATE_FUTURE_KORU_USDT: '10', BINANCE_FUTURE_KORU_USDT: '10', OKX_FUTURE_KORU_USDT: '10',
          [symA]: '10', [symB]: '10',
        });
      }
      if (path === 'positions') {
        return Response.json([{
          user_id: '1001', symbol: symA, position_id: '501', position_side: 'NONE', position_qty: '5',
          position_value: '500', margin_mode: 'CROSS', isolated_margin: '0',
          leverage: '10', max_leverage: '20', create_time: String(clock - 1000), update_time: String(clock),
        }]);
      }
      throw new Error('unexpected path: ' + path);
    };
    const readPair = async () => ({
      gate: genericQuote('BYBIT', symA, '100', clock),
      short: genericQuote('BINANCE', symB, '100.1', clock),
    });
    await executePairBatch({
      book, market: { read: readPair, readPair }, now: () => clock, reads: privateReads(book),
      client: guard => createClient(credentials, fetchPartial, guard, '1001', undefined, () => [symA, symB]),
      pause: async () => {},
      stopping: () => false,
      cancelMaker: async () => {},
    });
    assert.equal(book.state.job?.status, 'paused', book.state.job?.message);
    assert.equal(book.state.job?.openRetry, undefined);
  }

  // 4. 有界上限 D（P2-3）：通用等量分批开仓连续 8 次瞬时读取失败自动退避，第 9 次严格触发上限暂停
  {
    const dir = mkdtempSync(join(tmpdir(), 'tp-cx-generic-cap-'));
    const book = openLedger(dir, () => {});
    t.after(() => { book.close(); rmSync(dir, { recursive: true, force: true }); });
    let clock = Date.now();
    const plan: Plan = {
      mode: 'maker', makerLeg: 'A', action: 'open', short: 'BINANCE', pair,
      qty: '20', slice: '10', intervalSec: 1, spreadBps: '0', slippageBps: '20',
      capital: '100000', gateLeverage: '10', shortLeverage: '10', legALeverage: '10', legBLeverage: '10', feeBps: '5', dividend: '0',
    };
    book.update(s => {
      s.binding = { uid: '1001', fingerprint: 'fp' };
      s.activePair = pair;
      s.job = {
        id: 'job-gen-cap', plan, status: 'running', message: '', done: '0', batches: 0,
        nextAt: clock, createdAt: clock, validUntil: clock + 86_400_000, updatedAt: clock, pending: null, lastOrders: [],
      };
    });
    const readPair = async () => ({
      gate: genericQuote('BYBIT', symA, '100', clock),
      short: genericQuote('BINANCE', symB, '100.1', clock),
    });
    const runCap = () => executePairBatch({
      book, market: { read: readPair, readPair }, now: () => clock, reads: privateReads(book),
      client: (): CrossExClient => ({
        async account() { throw new ReadFailure('CrossEx 读取超时或连接异常', false, true); },
        async place() { throw new Error('unexpected place'); },
        async history() { return { orders: [], trades: [] }; },
        async lookup() { return null; },
        async proveMissing() {},
        async setLeverage() {},
      }),
      pause: async ms => { clock += ms; },
      stopping: () => false,
      cancelMaker: async () => {},
    });
    for (let i = 1; i <= 8; i++) {
      await runCap();
      assert.equal(book.state.job?.status, 'running');
      assert.equal(book.state.job?.openRetry?.attempts, i);
      clock += 35_000;
    }
    await runCap();
    assert.equal(book.state.job?.status, 'paused', book.state.job?.message);
    assert.match(book.state.job!.message, /自动复查已达上限/);
  }
});
