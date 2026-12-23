import assert from 'node:assert/strict';
import { createHmac, randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { createClient } from '../src/crossex/client.ts';
import { D } from '../src/crossex/guards.ts';
import { analyzeCrossExHistory } from '../src/crossex/history.ts';
import { conflict, flat, venues, type Ledger } from '../src/crossex/ledger.ts';
import { createMarket } from '../src/crossex/market.ts';
import { pairKey } from '../src/crossex/pair.ts';
import { executionPrices } from '../src/crossex/maker-market.ts';
import { openCrossEx, type Operation, type ServiceOptions } from '../src/crossex/service.ts';
import { LIVE_REREAD_MAX, type LegacyVenue, type Plan, type Venue } from '../src/crossex/types.ts';

type Row = Record<string, string>;
const uid = '42', credentials = { key: 'isolated-key', secret: 'fictional-secret' };
const plan: Plan = {
  mode: 'maker', action: 'open', short: 'BINANCE', qty: '10', slice: '10', intervalSec: 1,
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

// Run the real service, signing client, parsers, market and FULL SQLite ledger.
// Both network constructors terminate at these in-process exchange substitutes.
async function exchange(t: TestContext, commits?: number[], extraOptions?: Partial<ServiceOptions>) {
  const dir = mkdtempSync(join(tmpdir(), 'tp-crossex-ws-'));
  let privateWs: Socket, publicWs: Socket, locked = false, firstFill = 0;
  const adlSockets: Socket[] = [];
  const tickers: Socket[] = [];
  const created = String(Date.now() - 5000);
  const qty = flat(), orders: Row[] = [], rest: string[] = [], dispatched: Row[] = [];
  const elapsed: number[] = [], reads: string[][] = [];
  const writeTimes: number[] = [], writeCounts: number[] = [];
  let firstCommit = 0;
  const delayedFrames = new Set<ReturnType<typeof setTimeout>>();
  const flags = {
    login: 0, cancels: 0, writer: true, closing: false, lag: 0, missing: '', slow: false, trackRisk: '', gateTier: false, dropPong: false,
    badAck: '', noAck: '', throwAfter: '', restIoc: false, denied: '', delayedAck: 0,
    onMaker: (o: Row) => fill(o, o.qty), onIoc: ((o: Row) => fill(o, o.qty)) as (o: Row) => void | Promise<void>, onCancel: (o: Row) => cancel(o),
    asset: '100000', margin: '100000', equity: '100000', initial: '0', skipAsset: false, skipPosition: false, depth: '10000', skipPush: '', blocked: false, capacity: '', capacityFail: false, maxMarket: '1000',
    gateBid: '', gateAsk: '', shortBid: '', shortAsk: '', depthOffline: false,
  };
  const ids = { GATE: '10', BINANCE: '11', OKX: '12' };
  const hooks = {
    reply: undefined as undefined | Record<string, unknown>, beforeReject: (_payload: Row) => {},
    beforePositions: async () => {}, onDepthRead: () => {}, onCapacity: () => {}, beforeCapacity: async () => {},
    depthFailure: undefined as Response | undefined, capacityFailure: undefined as Response | undefined,
    restPosition: (row: Row): Row => row,
    restAssets: (row: Row): Row[] => [row], beforeAssetAck: () => {}, onAssetsSubscribed: () => {},
    onLookup: (_o: Row) => {},
    detailResponse: undefined as undefined | (() => Response | undefined),
    lookupReply: (o: Row): Row => o,
    beforeAccount: async () => {}, afterAccount: () => {}, beforeDepth: async () => {}, omitId: false,
    onCancelSend: (_at: number) => {}, onPlaceSend: (_payload: Row, _at: number) => {},
    cancelReply: undefined as undefined | ((o: Row) => Record<string, unknown> | undefined),
    deliverCancelReply: (deliver: () => void) => deliver(),
    restCancelReply: undefined as Response | undefined,
    openOrders: (active: Row[]) => active,
    openHeaders: undefined as Record<string, string> | undefined,
  };
  const position = (v: LegacyVenue) => ({
    user_id: uid, symbol: symbol(v), position_id: ids[v], position_side: 'NONE', position_qty: qty[v],
    position_value: new D(qty[v]).times(10).abs().toFixed(), margin_mode: 'CROSS', isolated_margin: '0',
    leverage: '10', max_leverage: '25', create_time: created, update_time: String(Date.now()),
  });
  const asset = () => ({
    user_id: uid, coin: 'USDT', exchange_type: 'CROSSEX', price: '1', equity: flags.equity, futures_initial_margin: flags.initial,
    futures_maintenance_margin: '0', borrowing_initial_margin: '0', borrowing_maintenance_margin: '0',
    available_balance: flags.asset, liability: '0',
  });
  const push = (channel: string, payload: object) => privateWs.push({ channel, event: 'subscribe', payload });
  function depth(v: Venue) {
    if (v === 'GATE') {
      // 追价、核仓与超时基线默认只留一个可插入价位，防止主动让价改变被测事件的顺序。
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
  function fill(o: Row, filled: string, at = Date.now(), average?: string) {
    const v = o.exchange_type as LegacyVenue;
    const change = new D(filled).minus(o.executed_qty).times(o.side === 'BUY' ? 1 : -1);
    qty[v] = new D(qty[v]).plus(change).toFixed();
    const fillPrice = average ?? o.price ?? (o.side === 'BUY' ? depth(v).asks[0][0] : depth(v).bids[0][0]);
    Object.assign(o, { state: filled === o.qty ? 'FILLED' : 'PARTIALLY_FILLED', executed_qty: filled,
      executed_avg_price: fillPrice, update_time: String(at) });
    if (v === 'GATE') {
      if (flags.restIoc) privateWs.bufferedAmount = 1;
      reads.push([]);
    }
    // Freeze the original connection, source times and quantities. A delayed
    // frame cannot borrow the next fill's positions or a reconnected socket.
    const socket = privateWs, time_ms = Date.now();
    const pos = !flags.skipPosition && position(v), funds = !flags.skipAsset && asset();
    const account = () => {
      if (pos) socket.push({ channel: 'position', event: 'subscribe', time_ms, payload: pos });
      if (funds) socket.push({ channel: 'asset', event: 'subscribe', time_ms, payload: funds });
    };
    const delayed = flags.lag && v === 'GATE';
    if (delayed) {
      const timer = setTimeout(() => { delayedFrames.delete(timer); account(); }, flags.lag);
      delayedFrames.add(timer);
    }
    if (v === 'GATE') {
      firstCommit = commits?.length ?? 0;
      firstFill = performance.now();
    }
    if (flags.skipPush !== o.time_in_force) push('order', o);
    else push('usertrades', { user_id: uid, order_id: o.order_id, text: o.text, symbol: o.symbol, side: o.side,
      transaction_id: o.order_id, price: fillPrice, qty: change.abs().toFixed(), create_time: o.update_time });
    if (!delayed) account();
  }
  function cancel(o: Row) { o.state = 'CANCELLED'; o.update_time = String(Date.now()); push('order', o); }
  const byId = (id: string) => orders.find(o => o.order_id === id || o.text === id)!;
  function place(payload: Row, ws: boolean, start: number) {
    const v = payload.symbol.split('_')[0] as Venue;
    if (v !== 'GATE' && firstFill) {
      if (ws) elapsed.push(start - firstFill);
      if (ws && commits) {
        const writes = commits.slice(firstCommit);
        writeTimes.push(writes.reduce((a, b) => a + b, 0));
        writeCounts.push(writes.length);
      }
      firstFill = 0;
    }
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
      tickers.push(ws);
      return ws as unknown as WebSocket;
    }
    const isPublic = url === 'wss://api.gateio.ws/ws/crossex/public';
    const previous = privateWs;
    if (isPublic) publicWs = ws;
    else { assert.equal(url, 'wss://api.gateio.ws/ws/crossex'); privateWs = ws; }
    ws.send = data => {
      const start = performance.now();
      if (data === 'ping') { ws.onmessage?.({ data: 'pong' }); return; }
      const msg = JSON.parse(data);
      const { event, channel, payload, request_id } = msg;
      if (isPublic) {
        if (channel === 'mark_price') for (const v of venues) publish(v);
        return;
      }
      if (event === 'ping') { if (!flags.dropPong) ws.push({ event, channel: 'crossex.pong' }); return; }
      if (event === 'login') {
        flags.login++;
        const sign = createHmac('sha512', credentials.secret).update('channel=&event=login&time=' + msg.time).digest('hex');
        if (payload.sign !== sign || payload.api_key !== credentials.key) errors.push('invalid login');
        ws.push({ event, payload: { conn_id: 'test', user_id: uid } });
        return;
      }
      if (event === 'subscribe') {
        if (channel === 'order' && JSON.stringify(payload) === JSON.stringify([symbol('GATE'), symbol('BINANCE')])) {
          privateWs = previous;
          adlSockets.push(ws);
        } else if (JSON.stringify(payload) !== JSON.stringify(channel === 'asset' ? ['!all'] : venues.map(symbol))) errors.push(channel);
        if (channel === 'asset') hooks.beforeAssetAck();
        ws.push({ event, channel, payload });
        if (channel === 'asset') hooks.onAssetsSubscribed();
        return;
      }
      if (!locked || !flags.writer || event !== 'api' || !request_id) errors.push('unauthorized write');
      const ack = { event, channel, request_id };
      if (channel === 'cancel_order') {
        flags.cancels++;
        hooks.onCancelSend(start);
        flags.onCancel(byId(payload));
        if (flags.throwAfter === 'cancel') throw new Error('ambiguous cancellation');
        const reply = hooks.cancelReply?.(byId(payload));
        hooks.deliverCancelReply(() => ws.push(reply ? { ...ack, ...reply } : ack));
        return;
      }
      const isMarket = payload.type === 'MARKET';
      const validType = isMarket
        ? payload.symbol === symbol('BINANCE') && payload.time_in_force === 'IOC' && !('price' in payload)
        : payload.type === 'LIMIT' && typeof payload.price === 'string' && payload.price.length > 0;
      if (channel !== 'place_order' || typeof payload.reduce_only !== 'boolean' || payload.position_side !== 'NONE' ||
          !validType) errors.push('wrong order');
      hooks.onPlaceSend(payload, start);
      dispatched.push(payload);
      if (hooks.reply) { hooks.beforeReject(payload); ws.push({ ...ack, ...hooks.reply }); return; }
      if (flags.denied === payload.time_in_force) {
        ws.push({ ...ack, result: { code: '100002', label: 'TRADE_ORDER_TICK_SIZE_ERROR' } });
        return;
      }
      const o = place(payload, true, start);
      const acknowledge = () => ws.push({ ...ack, payload: { text: o.text, order_id: flags.badAck === o.time_in_force ? '9000' : o.order_id } });
      if (flags.throwAfter === o.time_in_force) throw new Error('lost during write');
      if (flags.noAck !== o.time_in_force) {
        if (flags.delayedAck) setTimeout(acknowledge, flags.delayedAck);
        else acknowledge();
      }
      if (o.time_in_force === 'IOC') flags.onIoc(o);
      else flags.onMaker(o);
    };
    queueMicrotask(() => ws.onopen?.());
    return ws as unknown as WebSocket;
  }
  const fetchImpl: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    const path = url.pathname.replace('/api/v4/crossex/', ''), method = init?.method ?? 'GET';
    rest.push(method + ' ' + path);
    if (firstFill) reads.at(-1)!.push(path);
    const now = Date.now(), json = Response.json;
    if (path === 'rule/symbols') return json(venues.map(v => ({
      exchange_type: v, symbol: symbol(v), business_type: 'FUTURE', state: 'live', support_rpi: true, support_cross: true,
      delist_time: '0', lot_size: '0.1', tick_size: '0.001', min_size: '0.1', min_notional: '5',
      max_limit_size: '50000', max_market_size: v === 'BINANCE' ? flags.maxMarket : '1000', default_leverage: '10',
    })));
    if (path === 'rule/risk_limits') return json(venues.map(v => ({ symbol: symbol(v), tiers: [{
      tier: '1', min_risk_limit_value: '0', max_risk_limit_value: flags.gateTier && v === 'GATE' ? '120' : '999999',
      leverage_max: '25', maintenance_rate: '0.01', quick_cal_amount: '0',
    }, ...(flags.gateTier && v === 'GATE' ? [{ tier: '2', min_risk_limit_value: '120', max_risk_limit_value: '999999',
      leverage_max: '2', maintenance_rate: '0.01', quick_cal_amount: '0' }] : [])] })));
    if (path === 'rule/open_capacity') {
      hooks.onCapacity();
      await hooks.beforeCapacity();
      if (hooks.capacityFailure) return hooks.capacityFailure;
      if (flags.capacityFail) return new Response('unavailable', { status: 503 });
      return json(flags.capacity
        ? [{ symbol: symbol('BINANCE'), position_side: 'SHORT', available_to_open_notional: flags.capacity }]
        : []);
    }
    if (path.endsWith('/contracts/KORU_USDT')) return json({ name: 'KORU_USDT', type: 'direct', status: 'trading',
      in_delisting: false, quanto_multiplier: '1', mark_price: '10' });
    if (path.endsWith('/order_book')) return json({ ...depth('GATE'), update: now / 1000 });
    if (path.endsWith('/depth')) {
      if (hooks.depthFailure) return hooks.depthFailure;
      if (flags.depthOffline) return new Response('offline', { status: 503 });
      hooks.onDepthRead();
      if (firstFill) await hooks.beforeDepth();
      if (firstFill && flags.slow) await delay(80);
      return json({ ...depth('BINANCE'), T: now });
    }
    if (path.endsWith('/premiumIndex')) return json({ symbol: 'KORUUSDT', markPrice: '10', time: now });
    if (path.startsWith('/api/v5/')) return json({ code: '0', data: [{ ...depth('OKX'), instId: 'KORU-USDT-SWAP',
      ts: String(now), ctType: 'linear', ctValCcy: 'KORU', state: 'live', ctVal: '1', markPx: '10' }] });
    if (url.origin !== 'https://api.gateio.ws' || !new Headers(init?.headers).has('SIGN')) errors.push(path);
    if (path === 'accounts') {
      await hooks.beforeAccount();
      if (firstFill && flags.slow) await delay(30);
      hooks.afterAccount();
      return json({ user_id: uid, account_mode: 'CROSS_EXCHANGE', position_mode: 'SINGLE', exchange_type: 'CROSSEX',
        maintenance_margin: flags.trackRisk === 'blocked' ? '1' : '0', initial_margin: flags.initial, initial_margin_rate: flags.initial === '0' ? '0' : '2.27', maintenance_margin_rate: '0',
        available_margin: flags.blocked || flags.trackRisk === 'empty-margin' ? '0' : flags.margin, margin_balance: flags.equity,
        assets: flags.trackRisk === 'missing-asset' ? [] : hooks.restAssets(asset()) });
    }
    if (path === 'positions') {
      await hooks.beforePositions();
      return json(venues.filter(v => qty[v] !== '0').map(v =>
      hooks.omitId ? { ...position(v), position_id: undefined } : flags.trackRisk === 'tier' && v === 'BINANCE' ?
        { ...position(v), risk_limits: [{ symbol: symbol(v), tiers: [{
          tier: '1', min_risk_limit_value: '0', max_risk_limit_value: '999999', leverage_max: '2',
          maintenance_rate: '0.01', quick_cal_amount: '0',
        }] }] } : hooks.restPosition(position(v))));
    }
    if (path === 'positions/leverage') return json(Object.fromEntries(venues.map(v =>
      [symbol(v), flags.trackRisk === 'leverage' && v === 'BINANCE' ? '5' : '10'])));
    if (path === 'open_orders') return json(hooks.openOrders(orders.filter(o => o.state === 'OPEN' || o.state === 'PARTIALLY_FILLED')),
      { headers: hooks.openHeaders });
    if (path === 'adl_rank') return json([{ user_id: uid, symbol: url.searchParams.get('symbol'),
      crossex_adl_rank: '5', exchange_adl_rank: '1' }]);
    if (path === 'history_orders' && url.searchParams.get('attributes') === 'ADL') {
      return json(orders.filter(o => o.attribute === 'ADL'));
    }
    if (path === 'history_orders' || path === 'history_trades') return json([]);
    if (path.startsWith('orders/')) {
      const o = byId(path.slice(7));
      if (firstFill && flags.slow) await delay(60);
      if (!o || o.time_in_force === flags.missing) return json({ label: 'TRADE_ORDER_NOT_FOUND_ERROR' }, { status: 404 });
      if (method === 'DELETE') { flags.onCancel(o); return hooks.restCancelReply ?? json(o); }
      hooks.onLookup(o);
      return hooks.detailResponse?.() ?? json(hooks.lookupReply(o));
    }
    if (path === 'orders' && method === 'POST') {
      const o = place(JSON.parse(String(init!.body)), false, performance.now());
      if (o.time_in_force === 'IOC') await flags.onIoc(o);
      else flags.onMaker(o);
      return json({ text: o.text, order_id: o.order_id });
    }
    errors.push(path);
    throw new Error('unmocked exchange request');
  };
  const options: ServiceOptions = {
    dir, market: createMarket(fetchImpl), clientFactory: (keys, _, guard, owner) => createClient(keys, fetchImpl, guard, owner, socket),
    // Keep the production tracking cadence, only elide backoff between failed
    // recovery attempts. ACK, WS evidence and benchmark timers are real.
    pause: async ms => { if (ms === 500) await delay(ms); },
    assertWriter() { if (!flags.writer) throw new Error('retired'); },
    holdLocks: async () => { assert.ok(!locked); locked = true; return { release() { locked = false; } }; },
    ...extraOptions,
  };
  let service = openCrossEx(options);
  t.after(() => {
    for (const timer of delayedFrames) clearTimeout(timer);
    service.close(); rmSync(dir, { recursive: true, force: true }); assert.deepEqual(errors, []);
  });
  const command = (op: Operation, params: object) => service.command(op, { requestId: randomUUID(), confirm: true, ...params }, 'session');
  const state = () => service.state('BINANCE');
  await command('setup', { bindingVersion: (await state()).bindingVersion, credentials });
  return {
    flags, hooks, ids, asset, position, elapsed, writeTimes, writeCounts, reads, rest, orders, dispatched, qty, state, fill, push, cancel, publish,
    adlSockets, tickers, market: options.market!, get ws() { return privateWs; }, get prices() { return publicWs; }, get service() { return service; },
    restart() { service.close(); flags.writer = true; service = openCrossEx(options); },
    ledger() {
      const db = new DatabaseSync(join(dir, 'crossex-koru.sqlite'), { readOnly: true });
      try { return JSON.parse(String(db.prepare('SELECT payload FROM ledger').get()!.payload)) as Ledger; }
      finally { db.close(); }
    },
    rejectCheckLog() {
      const db = new DatabaseSync(join(dir, 'crossex-koru.sqlite'));
      try {
        db.exec("CREATE TRIGGER no_check_log BEFORE UPDATE ON ledger WHEN json_extract(new.payload,'$.job.pushChecks') IS NOT NULL BEGIN SELECT RAISE(ABORT,'test busy'); END");
      } finally { db.close(); }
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
      const preview = await service.preview({ ...plan, ...patch }, 'session');
      return (await command('start', { previewId: preview.previewId, mode: preview.plan.mode,
        ...(patch.makerLeg ? { makerLeg: patch.makerLeg } : {}) })).jobId!;
    },
    async tick() { await service.tick(); return state(); },
    resume: async (jobId: string, remaining: string) => command('control', { jobId, action: 'resume',
      uid, remaining, revision: (await state()).revision, mode: 'maker' }),
    pause: (jobId: string) => command('control', { jobId, action: 'pause' }),
    stop: (jobId: string) => command('control', { jobId, action: 'stop' }),
  };
}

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
    assert.equal(f.ledger().job!.status, 'paused', cause + f.ledger().job!.message);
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

type Sim = Awaited<ReturnType<typeof exchange>>;
function bookTicker(b: string, a: string, u = 1) {
  return { e: 'bookTicker', s: 'KORUUSDT', b, a, B: '100', A: '100', u, T: Date.now(), E: Date.now() };
}

test('KORU 原生一档限制标的、源时间、顺序与连接代次，断线不影响主行情', async t => {
  const { koruTicker } = await import('../src/crossex/koru-ticker.ts');
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() });
  const sockets: Socket[] = [];
  let signals = 0;
  const ticker = koruTicker(() => {
    const ws = new Socket();
    sockets.push(ws);
    return ws as unknown as WebSocket;
  }, () => signals++);
  ticker.ensure();
  const ws = sockets[0];
  const adverse = () => ticker.adverseAt(plan, '10', 0);
  const bbo = bookTicker('10', '10.01', 3);
  for (const patch of [{ s: 'BTCUSDT' }, { e: 'depthUpdate' }, { u: 0 }, { T: Date.now() - 500 },
    { E: Date.now() + 1000 }, { b: '1e-3' }, { b: '10.02' }, { A: '0' }]) ws.push({ ...bbo, ...patch });
  assert.equal(signals, 0);
  ws.push(bbo);
  assert.equal(adverse(), Date.now());
  assert.equal(ticker.adverseAt({ ...plan, mode: 'rpi' }, '10', 0), undefined);
  assert.equal(ticker.adverseAt({ ...plan, action: 'close' }, '10.02', 0), undefined);
  assert.equal(ticker.adverseAt(plan, '10', Date.now() + 1), undefined);
  ws.push(bookTicker('10.01', '10.02', 2));
  ws.push({ ...bbo, T: Date.now() - 1, u: 4 });
  assert.equal(signals, 1);
  t.mock.timers.tick(500);
  assert.equal(adverse(), undefined);
  const late = ws.onmessage!;
  ws.close();
  t.mock.timers.tick(5000);
  assert.equal(sockets.length, 2);
  late({ data: JSON.stringify(bookTicker('9', '10', 6)) });
  assert.equal(adverse(), undefined);
  sockets[1].push(bookTicker('9', '10', 5));
  assert.equal(adverse(), Date.now());
  ticker.close();
  t.mock.timers.tick(60000);
  assert.equal(adverse(), undefined);
  assert.equal(sockets.length, 2);
});

test('KORU 改参后逆价撤单，零成交旧活单晚到须复查再按新计划继续', { timeout: 8000 }, async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const f = await exchange(t);
  Object.assign(f.flags, { gateBid: '6.9', gateAsk: '6.905', shortBid: '6.904', shortAsk: '6.905' });
  await f.start({ qty: '1000', slice: '1000' });
  assert.equal((await f.tick()).job?.status, 'completed');
  const params = { qty: '9000', slice: '200', slippageBps: '10' };
  const jobId = await f.start({ ...params, spreadBps: '0', intervalSec: 5 });
  for (let i = 0; i < 8; i++) {
    if (i) { t.mock.timers.tick(5000); f.publish('GATE'); f.publish('BINANCE'); }
    await f.service.tick();
  }
  await f.pause(jobId);
  const before = await f.state(), offset = f.orders.length;
  assert.equal(before.job?.done, '1600');
  assert.equal(before.job?.startOwned, '1000');
  const control = (action: string, revision: number, fields = {}) => f.service.command('control', {
    action, requestId: randomUUID(), jobId, confirm: true, mode: 'maker', uid, remaining: '7400', revision, ...fields,
  }, 'session');
  await control('edit-plan', before.revision, { ...params, bindingVersion: before.bindingVersion, spreadBps: '1', intervalSec: 1 });
  const saved = await f.state();
  assert.equal(saved.job?.status, 'paused');
  assert.equal(f.orders.length, offset);
  await control('resume', saved.revision);

  let reads = 0;
  const events: string[] = [];
  f.flags.onMaker = o => {
    if (f.orders.length > offset + 1) { events.push('repost'); f.fill(o, o.qty); return; }
    f.push('order', o);
    const open = { ...o };
    setImmediate(() => {
      t.mock.timers.tick(30);
      // 对冲买一等于挂价。旧门槛允许保留，新门槛要求立即撤余。
      f.tickers.at(-1)!.push(bookTicker(o.price, '6.905'));
    });
    f.flags.onCancel = row => {
      f.cancel(row);
      t.mock.timers.tick(1);
      f.publish('BINANCE');
      f.hooks.lookupReply = current => {
        if (current.text !== open.text) return current;
        if (++reads === 1) { events.push('old'); return open; }
        events.push('terminal');
        f.hooks.beforePositions = async () => { events.push('positions'); };
        return current;
      };
    };
  };
  const s = await f.tick();
  assert.equal(s.job?.status, 'running', s.job?.message);
  assert.equal(f.orders[offset].price, '6.901');
  assert.equal(f.flags.cancels, 1);
  assert.deepEqual(events.slice(0, 4), ['old', 'terminal', 'positions', 'repost']);
  assert.deepEqual(f.orders.slice(offset).map(o => [o.type, o.qty, o.state]), [
    ['LIMIT', '200', 'CANCELLED'], ['LIMIT', '200', 'FILLED'], ['MARKET', '200', 'FILLED'],
  ]);
  assert.equal(s.job?.done, '1800');
  assert.equal(s.owned.GATE, '2800');
  assert.deepEqual(s.owned, f.qty);
});

for (const kind of ['persistent', 'missing', 'timeout', 'wrong-id', 'late-fill', 'position', 'no-cancel-push', 'in-flight', 'resting', 'venue-cancel'] as const) {
  test('KORU 撤单旧活单与原号复查 ' + kind, { timeout: 8000 }, async t => {
    t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
    const f = await exchange(t);
    let queries = 0;
    f.flags.onMaker = o => {
      if (f.orders.length > 1) { f.fill(o, o.qty); return; }
      const open = { ...o };
      const adverse = () => {
        t.mock.timers.tick(20);
        f.tickers[0].push(bookTicker('9.97', '9.98'));
      };
      if (kind === 'venue-cancel') {
        // 首份 GET 在途，尚未核到可撤委托。交易所自行结束订单，旧读不得发出首次撤单。
        f.hooks.onLookup = row => {
          f.hooks.onLookup = () => {};
          adverse();
          f.cancel(row);
          f.flags.shortBid = '9.97';
          f.publish('BINANCE');
        };
        f.hooks.lookupReply = row => ++queries === 1 ? open : row;
        return;
      }
      f.push('order', o);
      if (kind === 'resting') {
        // 模拟挂单静置后完成一次跟踪刷新，OPEN 仍带下单时的交易所更新时间。
        setImmediate(() => { t.mock.timers.tick(2500); f.publish('BINANCE'); f.publish('GATE'); });
        f.hooks.beforePositions = async () => {
          f.hooks.beforePositions = async () => {};
          setImmediate(adverse);
        };
      } else if (kind === 'in-flight') {
        // 跟踪查单尚未返回时先撤单。第一份 GET 返回撤单前的快照。
        setImmediate(() => { t.mock.timers.tick(1550); });
        f.hooks.onLookup = () => { f.hooks.onLookup = () => {}; adverse(); };
      } else setImmediate(adverse);
      f.flags.onCancel = row => {
        if (kind === 'no-cancel-push') {
          row.update_time = String(Date.now());
          f.push('order', row);
          row.state = 'CANCELLED';
        } else f.cancel(row);
        f.flags.shortBid = '9.97';
        f.publish('BINANCE');
        f.hooks.lookupReply = current => {
          if (current.text !== open.text) return current;
          if (++queries === 1 || kind === 'persistent' || (kind === 'resting' && queries === 2)) {
            if (kind === 'missing') f.flags.missing = 'POC';
            return kind === 'wrong-id' ? { ...open, order_id: '999999' } : open;
          }
          if (kind === 'timeout' && queries === 2) throw new Error('private lookup failed');
          if (kind === 'position') f.qty.BINANCE = '-1';
          if (kind === 'late-fill') {
            f.qty.GATE = '4';
            Object.assign(current, { executed_qty: '4', executed_avg_price: current.price });
          }
          return current;
        };
      };
    };
    await f.start();
    const startReads = f.rest.length;
    await f.service.tick();
    const s = f.ledger(), rest = f.rest.slice(startReads);
    const detailReads = rest.filter(path => path === 'GET orders/' + f.orders[0].order_id).length;
    assert.ok(detailReads >= 2 && detailReads <= 8, String(detailReads));
    if (kind === 'missing') {
      assert.equal(rest.filter(path => path === 'GET history_orders').length, detailReads - 1);
    }
    assert.equal(f.flags.cancels, kind === 'venue-cancel' ? 0 : 1);
    assert.equal(f.flags.login, 1);
    if (kind === 'in-flight' || kind === 'resting') {
      assert.equal(s.job?.status, 'completed', s.job?.message);
      assert.deepEqual(f.orders.map(o => o.state), ['CANCELLED', 'FILLED', 'FILLED']);
      assert.ok(queries >= (kind === 'resting' ? 3 : 2));
      return;
    }
    assert.equal(f.orders.filter(o => o.type === 'LIMIT').length, 1);
    if (kind === 'persistent' || kind === 'missing' || kind === 'wrong-id') {
      assert.equal(s.job?.status, 'review', s.job?.message);
      assert.equal(s.job.pending?.text, f.orders[0].text);
      assert.equal(f.orders.length, 1);
    } else if (kind === 'position') {
      assert.equal(s.job?.status, 'review', s.job?.message);
      assert.equal(f.orders.length, 1);
    } else {
      assert.equal(s.job?.status, 'paused', s.job?.message);
      assert.match(s.job.message, kind === 'venue-cancel' ? /Gate 挂单跟踪/ : /Gate 撤单复查/);
      assert.equal(s.job.pending, null);
      assert.equal(s.job.done, kind === 'late-fill' ? '4' : '0');
      assert.deepEqual(f.orders.slice(1).map(o => [o.type, o.qty]), kind === 'late-fill' ? [['MARKET', '4']] : []);
      assert.deepEqual(s.owned, f.qty);
    }
  });
}

for (const action of ['open', 'close'] as const) test('KORU 原生一档先撤、撤中成交立即市价对冲且只重挂剩余 ' + action, async t => {
  const f = await exchange(t);
  const close = action === 'close';
  if (close) {
    await f.start({ mode: 'rpi' });
    assert.equal((await f.tick()).job?.status, 'completed');
    assert.equal(f.tickers.length, 0);
  }
  let quotes = 0;
  const before = f.orders.length;
  f.flags.onMaker = o => {
    if (++quotes > 1) { f.fill(o, o.qty); return; }
    f.push('order', o);
    setTimeout(() => {
      const ticker = f.tickers[0];
      ticker.push(close ? bookTicker('9.999', '10') : bookTicker('10.01', '10.02'));
      if (close) return;
      ticker.push(bookTicker('9.97', '9.98', 2));
    }, 30);
  };
  f.flags.onCancel = o => {
    // No CrossEx price move before the cancel request. Match 4 during cancellation.
    f.fill(o, '4');
    f.cancel(o);
    f.flags.shortBid = close ? '10.01' : '9.97';
    f.publish('BINANCE');
  };
  await f.start({ action });
  const state = await f.tick();
  assert.equal(state.job?.status, 'completed', state.job?.message);
  assert.equal(f.flags.cancels, 1);
  assert.deepEqual(f.orders.slice(before).map(o => [o.type, o.qty, o.reduce_only]), [
    ['LIMIT', '10'], ['MARKET', '4'], ['LIMIT', '6'], ['MARKET', '6'],
  ].map(row => [...row, String(close)]));
  assert.equal(state.job?.done, '10');
  assert.deepEqual(state.owned, f.qty);
});

for (const timing of ['before-send', 'before-ack', 'before-ack-partial', 'tracking', 'tracking-partial'] as const) test('KORU 原生逆价 ' + timing, { timeout: 9000 }, async t => {
  const partial = timing.endsWith('partial'), beforeAck = timing.startsWith('before-ack');
  if (!timing.startsWith('tracking')) t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const f = await exchange(t);
  await f.start();
  const adverse = () => f.tickers[0].push(bookTicker('9.97', '9.98'));
  if (timing === 'before-send') {
    f.hooks.beforeAccount = async () => {
      if (!f.tickers.length) return;
      f.hooks.beforeAccount = async () => {};
      adverse();
    };
    const waiting = await f.tick();
    assert.equal(waiting.job?.status, 'running', waiting.job?.message);
    assert.equal(f.orders.length, 0);
    t.mock.timers.tick(1000);
    f.flags.shortBid = '9.97';
    f.publish('BINANCE');
    assert.equal((await f.tick()).job?.status, 'completed');
    return;
  }
  let expired = false, release!: () => void;
  const hold = new Promise<void>(resolve => { release = resolve; });
  if (beforeAck) f.flags.delayedAck = 90;
  f.flags.onMaker = o => {
    if (o.qty === '6') { f.fill(o, o.qty); return; }
    f.push('order', o);
    if (beforeAck) {
      f.flags.delayedAck = 0;
      if (partial) f.fill(o, '4');
      adverse();
      t.mock.timers.tick(510);
    } else {
      f.hooks.beforePositions = async () => {
        f.hooks.beforePositions = async () => {};
        await Promise.resolve();
        f.publish('GATE'); f.publish('BINANCE');
        adverse();
        const timer = setTimeout(() => { expired = true; release(); }, 1800);
        await hold;
        clearTimeout(timer);
      };
    }
  };
  f.flags.onCancel = o => {
    if (!partial) { f.fill(o, o.qty); return; }
    if (!beforeAck) f.fill(o, '4');
    f.cancel(o);
    f.flags.shortBid = '9.97';
    f.publish('BINANCE');
  };
  f.flags.onIoc = o => { f.fill(o, o.qty); setImmediate(release); };
  const state = await f.tick();
  assert.equal(expired, false);
  assert.equal(f.flags.cancels, 1);
  assert.equal(state.job?.status, 'completed', state.job?.message);
  assert.deepEqual(f.orders.map(o => [o.type, o.qty]), partial
    ? [['LIMIT', '10'], ['MARKET', '4'], ['LIMIT', '6'], ['MARKET', '6']]
    : [['LIMIT', '10'], ['MARKET', '10']]);
});

for (const timing of ['before-ack', 'before-ack-old', 'during-lookup', 'during-lookup-old'] as const) {
  test('KORU 原生逆价首次撤单前收到同毫秒撤单推送 ' + timing, async t => {
    t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
    const f = await exchange(t);
    await f.start();
    f.flags.delayedAck = 60;
    let reads = 0;
    f.flags.onMaker = o => {
      if (f.orders.length > 1) { f.fill(o, o.qty); return; }
      const open = { ...o };
      f.push('order', o);
      if (timing.startsWith('before-ack')) f.cancel(o);
      f.tickers[0].push(bookTicker('9.97', '9.98'));
      f.flags.shortBid = '9.97';
      f.publish('BINANCE');
      f.hooks.lookupReply = row => {
        if (++reads === 1) {
          if (timing.startsWith('during-lookup')) f.cancel(o);
          if (timing.endsWith('-old')) return open;
        }
        return row;
      };
    };
    f.flags.onCancel = () => {};
    await f.service.tick();
    const s = f.ledger();
    assert.equal(f.flags.cancels, 0);
    assert.equal(f.orders.length, 1);
    assert.equal(s.job?.status, 'paused', s.job?.message);
    assert.equal(s.job.pending, null);
    assert.equal(s.job.done, '0');
    assert.equal(reads, timing.endsWith('-old') ? 2 : 1);
  });
}

for (const kind of [
  'clears', 'persistent', 'foreign', 'foreign-symbol', 'no-push', 'wrong-id', 'wrong-time', 'late-fill', 'missing',
  'position', 'risk', 'missing-asset', 'listed-missing-asset', 'venue-first', 'read-error', 'cancel-error',
  'disconnect', 'pause', 'post-position', 'venue-first-old',
] as const) {
  test('KORU 跟踪核仓撞上零成交撤单 ' + kind, { timeout: 9000 }, async t => {
    t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
    const f = await exchange(t, undefined, { pause: async () => { await new Promise<void>(resolve => setImmediate(resolve)); } });
    const events: string[] = [];
    const venueFirst = kind === 'venue-first' || kind === 'venue-first-old';
    let pause: Promise<unknown> | undefined;
    if (kind === 'clears') {
      await f.start({ qty: '1000', slice: '1000' });
      assert.equal((await f.tick()).job?.status, 'completed');
    }
    const jobId = await f.start({ qty: '9000', slice: '200', slippageBps: '10' });
    if (kind === 'clears') {
      for (let i = 0; i < 8; i++) {
        await f.service.tick();
        t.mock.timers.tick(1000);
        f.publish('GATE'); f.publish('BINANCE');
      }
      assert.equal(f.ledger().job?.done, '1600');
      assert.equal(f.qty.GATE, '2600');
    }
    const offset = f.orders.length;
    f.flags.onMaker = o => {
      if (f.orders.length > offset + 1) { events.push('repost'); f.fill(o, o.qty); return; }
      f.push('order', o);
      const open = { ...o };
      setImmediate(() => { t.mock.timers.tick(2100); f.publish('GATE'); f.publish('BINANCE'); });
      if (kind === 'cancel-error') f.hooks.cancelReply = () => ({ result: { code: '100004' }, payload: '' });
      f.flags.onCancel = row => {
        events.push('cancel');
        if (kind === 'no-push') Object.assign(row, { state: 'CANCELLED', update_time: String(Date.now()) });
        else if (!venueFirst) f.cancel(row);
        f.flags.shortBid = '9.97';
        f.publish('BINANCE');
      };
      f.hooks.openOrders = active => {
        if (!events.length) {
          if (venueFirst) f.cancel(o);
          f.tickers.at(-1)!.push(bookTicker('9.97', '9.98'));
          events.push('list-' + o.state);
          if (kind === 'missing') f.flags.missing = 'POC';
          if (kind === 'risk') f.flags.trackRisk = 'blocked';
          if (kind === 'missing-asset') { f.flags.trackRisk = 'missing-asset'; return []; }
          if (kind === 'listed-missing-asset') f.flags.trackRisk = 'missing-asset';
          if (kind === 'position') f.qty.BINANCE = '-1';
          if (kind === 'disconnect') f.ws.close(1006);
          if (kind === 'read-error') throw new Error('private-test-data');
          if (kind === 'foreign') return [o, { ...o, text: 'foreign', order_id: '9999' }];
          if (kind === 'foreign-symbol') return [o, {
            ...o, symbol: 'GATE_FUTURE_BTC_USDT', text: 'foreign', order_id: '9999', state: 'OPEN',
          }];
          if (kind === 'wrong-id') return [{ ...o, order_id: '9999' }];
          if (kind === 'wrong-time') return [{ ...o, update_time: String(Date.now() - 1) }];
          return [o];
        }
        events.push('account');
        return kind === 'persistent' ? [o] : active;
      };
      if (kind === 'venue-first-old') f.hooks.lookupReply = row =>
        events.filter(e => e === 'detail').length === 1 ? open : row;
      f.hooks.onLookup = row => {
        if (row !== o || !events.length) return;
        events.push('detail');
        if (kind === 'pause') pause ??= f.pause(jobId);
        if (kind === 'post-position') f.qty.BINANCE = '-1';
        if (kind === 'late-fill') {
          f.qty.GATE = '4';
          Object.assign(row, { executed_qty: '4', executed_avg_price: row.price });
        }
      };
    };
    await f.service.tick();
    await pause;
    const state = f.ledger(), orders = f.orders.slice(offset);
    if (venueFirst) {
      assert.deepEqual(events.slice(0, 2), ['list-CANCELLED', 'detail']);
      assert.equal(f.flags.cancels, 0);
    } else {
      assert.deepEqual(events.slice(0, 2), ['cancel', 'list-CANCELLED']);
      assert.equal(f.flags.cancels, 1);
    }
    if (kind === 'clears') {
      assert.equal(state.job?.status, 'running', state.job?.message);
      assert.deepEqual(events.slice(2, 5), ['detail', 'account', 'repost']);
      assert.deepEqual(orders.map(o => [o.type, o.qty, o.state]), [
        ['LIMIT', '200', 'CANCELLED'], ['LIMIT', '200', 'FILLED'], ['MARKET', '200', 'FILLED'],
      ]);
      assert.equal(state.job.done, '1800');
      assert.deepEqual(state.owned, f.qty);
      return;
    }
    assert.equal(orders.filter(o => o.type === 'LIMIT').length, 1);
    const paused = kind === 'late-fill' || kind === 'pause' || kind === 'cancel-error';
    assert.equal(state.job?.status, paused ? 'paused' : 'review', state.job?.message);
    if (kind === 'late-fill') {
      assert.deepEqual(orders.map(o => [o.type, o.executed_qty]), [['LIMIT', '4'], ['MARKET', '4']]);
      assert.deepEqual(state.owned, f.qty);
    } else assert.equal(orders.length, 1);
    if (kind === 'missing') assert.equal(state.job.pending?.text, orders[0].text);
    if (kind === 'wrong-id') assert.equal(state.pendingIdentityConflict, true);
    if (kind === 'cancel-error') assert.match(state.job.message, /撤单回执异常/);
    if (kind === 'post-position') assert.deepEqual(events.slice(2, 4), ['detail', 'account']);
    if (kind === 'persistent') assert.equal(events.filter(e => e === 'account').length, 5);
    if (kind === 'foreign' || kind === 'foreign-symbol' || kind === 'no-push') {
      assert.match(state.job.message, /挂单列表/);
      assert.ok(!events.includes('account'));
    }
    if (kind === 'risk') assert.match(state.job.message, /保证金|风险/);
    if (kind === 'missing-asset' || kind === 'listed-missing-asset') {
      assert.match(state.job.message, /单一 USDT/);
      const check = state.job.pushChecks?.[0];
      assert.ok(check);
      assert.match(check.reason, /accounts\.assets/);
      assert.doesNotMatch(check.result, /复查通过/);
      const reads = events.filter(e => e === 'account').length;
      assert.ok(reads > 0 && reads <= 5, JSON.stringify(events));
    }
    if (kind === 'position') assert.match(state.job.message, /持仓不符|持仓与|无法由本批/);
    if (kind === 'read-error') {
      assert.match(state.job.message, /读取/);
      assert.doesNotMatch(state.job.message, /private-test-data/);
    }
  });
}

const zeroUsdc: Row = {
  coin: 'USDC', exchange_type: 'CROSSEX', user_id: uid, price: '0.99953', balance: '0', upnl: '-0.0000',
  equity: '0.00', available_balance: '0', liability: '0', borrowing_initial_margin: '0', borrowing_maintenance_margin: '0',
  futures_initial_margin: '0', futures_maintenance_margin: '0',
};

// Synthetic, not an exchange balance. Both venues carry USDC. The USDT row
// alone explains neither the account's equity nor its margin requirements.
const usdcCash = { ...zeroUsdc, exchange_type: 'GATE', price: '1', balance: '30', available_balance: '30', equity: '30' };
const usdcDebt = { ...zeroUsdc, exchange_type: 'HYPERLIQUID', price: '1', balance: '-10', available_balance: '-10', equity: '-10',
  liability: '10', borrowing_initial_margin: '2', borrowing_maintenance_margin: '0.5' };
function poolRows(row: Row): Row[] {
  return [{ ...usdcCash }, { ...row, balance: '99980', upnl: '1', equity: '99981', available_balance: '99980',
    futures_initial_margin: '18', futures_maintenance_margin: '1' }, { ...usdcDebt }];
}

// 单次重叠只重读活单。先耗尽重读次数，让用例进入撤余单后的场景。
function liveOverlap(f: Awaited<ReturnType<typeof exchange>>) {
  const { cancels } = f.flags;
  let reads = 0;
  const drain = () => {
    drain.busy = reads < LIVE_REREAD_MAX && f.flags.cancels === cancels && f.orders.findLast(o => o.type !== 'MARKET')?.state === 'PARTIALLY_FILLED';
    if (drain.busy) f.push('asset', { ...usdcCash, price: String(1 + ++reads / 1e6) });
    return drain.busy;
  };
  drain.busy = false;
  return drain;
}

// Replay the same portfolio update on both sides of the original-ID barrier.
// Neither the initial fill nor the subsequent market hedge may be credited twice.
const settledUpdates = ['partial', 'filled-on-cancel', 'full', 'final-read', 'both', 'already-done', 'missing-cancel',
  'position-echo', 'both-positions', 'single', 'single-echo', 'single-direct', 'repeat'];
for (const event of [...settledUpdates, 'low-first', 'new-debt', 'foreign', 'changed-id', 'unmatched', 'filtered', 'new-order',
  'expired', 'stop', 'offline', 'churn', 'echo-id', 'echo-risk', 'single-low', 'single-cost', 'single-partial-low',
  'lookup-changed', 'concurrent-order', 'position-replaced']) {
  test('KORU 分批配平后资产更新 ' + event, { timeout: 8000 }, async t => {
    t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
    const f = await exchange(t);
    const single = event.startsWith('single');
    const full = single || ['full', 'already-done', 'missing-cancel'].includes(event);
    const filled = full || event === 'filled-on-cancel' ? '200' : '199.5';
    const id = await f.start({ qty: event === 'already-done' ? '400' : '300', slice: '200', intervalSec: 5 });
    if (event === 'already-done') {
      await f.service.tick();
      t.mock.timers.tick(5000);
      f.publish('GATE'); f.publish('BINANCE');
    }
    const offset = f.orders.length;
    let endReads = 0, beforeHedge = 0, stopped: Promise<unknown> | undefined;
    if (event === 'both-positions' || event === 'position-replaced') f.flags.skipPosition = true;
    if (single) {
      f.flags.skipPosition = true;
      if (event === 'single' || event === 'single-echo') f.hooks.restAssets = row => endReads === 1 ? [] : [row];
    } else {
      f.flags.initial = '20';
      f.hooks.restAssets = poolRows;
    }
    const lookups: string[] = [];
    const drain = liveOverlap(f);
    f.flags.onMaker = o => {
      if (event === 'missing-cancel') {
        f.push('order', o);
        setImmediate(() => f.tickers.at(-1)!.push(bookTicker(o.price, '10.02')));
      } else f.fill(o, full ? o.qty : '199.5');
      f.hooks.beforeAccount = async () => {
        if (f.orders[offset + 1]?.state !== 'FILLED') {
          if (!full && !drain() && !beforeHedge++) f.push('asset', usdcCash);
          return;
        }
        endReads++;
        t.mock.timers.tick(10);
        if (single) {
          if (event === 'single' || event === 'single-echo') {
            if (endReads === 2 || (endReads > 2 && event === 'single-echo')) f.push('asset', f.asset());
          } else if (endReads === 1 || event === 'single-direct') {
            f.push('asset', event === 'single-cost' ? { ...f.asset(), futures_initial_margin: '99999' } :
              { ...f.asset(), price: event === 'single-partial-low' ? undefined : '1', available_balance: event.endsWith('low') ? '1' : '90000' });
          }
        } else if (event === 'churn') f.push('asset', { ...usdcCash, price: String(1 + endReads / 1000) });
        else if (event === 'repeat') f.push('asset', usdcCash);
        else if (event === 'final-read' ? endReads === 2 : endReads === 1 || (event === 'both' && endReads === 3)) {
          f.push('asset', event === 'new-debt' ? { ...usdcDebt, liability: '11', balance: '-11', available_balance: '-11', equity: '-11' } : usdcCash);
        }
        if (event === 'low-first') f.flags.margin = endReads === 1 ? '1' : '100000';
        if (endReads === 1) {
          const pos = f.position('GATE');
          if (event === 'position-echo') f.push('position', pos);
          if (event === 'both-positions' || event === 'position-replaced') {
            f.push('position', pos);
            f.push('position', f.position('BINANCE'));
          }
          if (event === 'echo-id') f.push('position', { ...pos, position_id: '999' });
          if (event === 'echo-risk') f.push('position', { ...pos, max_leverage: '2' });
          if (event === 'concurrent-order') f.push('order', { ...o, order_id: '998', text: 'external' });
          if (event === 'lookup-changed') f.hooks.lookupReply = row => ({ ...row, executed_qty: '1' });
        }
        if (endReads === 2) {
          if (event === 'changed-id') f.ids.GATE = '999';
          if (event === 'position-replaced') f.ids.BINANCE = '999';
          if (event === 'unmatched') f.qty.BINANCE = '-219.5';
          if (event === 'filtered') f.hooks.openHeaders = { 'x-pagination-total': '1' };
          if (event === 'new-order') f.push('order', { ...o, order_id: '993', text: 'external' });
          if (event === 'foreign') f.hooks.openOrders = () => [{ ...o, state: 'OPEN', text: 'external', order_id: '991',
            executed_qty: '0', executed_avg_price: '0' }];
          if (event === 'stop') stopped = f.stop(id);
          if (event === 'expired') t.mock.timers.tick(86_400_000);
          if (event === 'offline') throw new Error('private-test-data');
        }
      };
    };
    if (event === 'filled-on-cancel' || event === 'missing-cancel') f.flags.onCancel = o => f.fill(o, o.qty);
    if (event === 'missing-cancel') f.hooks.cancelReply = () => ({
      result: { code: '100001', label: 'TRADE_ORDER_NOT_FOUND_ERROR' }, payload: '',
    });
    f.hooks.onLookup = o => { if (endReads) lookups.push(o.exchange_type); };
    await f.service.tick();
    await stopped;
    const s = f.ledger(), first = s.job!;
    const note = JSON.stringify([first.message, first.pushChecks, endReads, lookups]);
    assert.doesNotMatch(note, /private-test-data|fictional/);
    assert.deepEqual(f.orders.slice(offset).map(o => [o.type, o.executed_qty]), [['LIMIT', filled], ['MARKET', filled]], note);
    const done = event === 'already-done' ? '400' : filled;
    assert.equal(first.done, done, note);
    assert.equal(first.pending, null);
    assert.equal(first.ioc, null);
    assert.ok(endReads >= 1 && endReads <= 4, note);
    if (!settledUpdates.includes(event)) {
      assert.match(first.status, /^(paused|stopped|review)$/, note);
      if (event === 'stop') assert.doesNotMatch(note, /单一 USDT|当前模式不使用多条资产记录/);
      if (!['echo-id', 'echo-risk', 'concurrent-order'].includes(event)) assert.ok(endReads >= 2, note);
      if (event === 'churn') assert.equal(endReads, 3, note);
      if (event === 'low-first' || single) assert.match(note, /保证金|可用|余额/);
      if (event === 'new-debt') assert.match(note, /liability/);
      if (event === 'lookup-changed') assert.match(note, /原单与已核实的成交不符/);
      t.mock.timers.tick(6000);
      await f.service.tick();
      assert.equal(f.orders.length, offset + 2, note);
      return;
    }
    assert.deepEqual(s.owned, f.qty);
    assert.equal(s.inBatch, false, note);
    if (event !== 'missing-cancel') assert.deepEqual(lookups.sort(), ['BINANCE', 'GATE'], note);
    assert.ok(endReads >= 2, note);
    if (event === 'both' || event === 'repeat') assert.equal(endReads, 4, note);
    if (event === 'final-read' || event === 'single' || event === 'single-echo') assert.equal(endReads, 3, note);
    if (event === 'already-done') {
      assert.equal(first.status, 'completed', note);
      assert.equal(first.nextAt, null);
      return;
    }
    assert.equal(first.status, 'running', note);
    assert.equal(first.nextAt, Date.now() + 5000, note);
    f.flags.onMaker = o => f.fill(o, o.qty);
    f.hooks.beforeAccount = async () => {};
    t.mock.timers.tick(4999);
    await f.service.tick();
    assert.equal(f.orders.length, offset + 2);
    t.mock.timers.tick(1);
    f.publish('GATE'); f.publish('BINANCE');
    await f.service.tick();
    const left = new D(300).minus(filled).toFixed();
    const last = f.ledger().job!;
    assert.deepEqual(f.orders.slice(offset + 2).map(o => [o.type, o.qty]), [['LIMIT', left], ['MARKET', left]], last.message);
    assert.equal(last.done, '300');
    assert.equal(last.status, 'completed');
  });
}

for (const stage of ['repost', 'single-repost', 'single-quote', 'quote', 'quote-debt', 'quote-low']) {
  test('KORU 分批重挂核仓与取价期间资产更新 ' + stage, { timeout: 8000 }, async t => {
    t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
    const f = await exchange(t);
    f.flags.gateAsk = '10.10';
    f.flags.shortBid = '10.05';
    await f.start({ qty: '20', slice: '10', intervalSec: 5 });
    if (!stage.startsWith('single-')) {
      f.flags.initial = '20';
      f.hooks.restAssets = poolRows;
    }
    let pushed = false;
    const asset = () => {
      pushed = true;
      f.push('asset', stage === 'single-quote' ? { ...f.asset(), available_balance: '90000' } : stage === 'quote-debt'
        ? { ...usdcDebt, liability: '12', balance: '-12', available_balance: '-12', equity: '-12' } : usdcCash);
    };
    f.flags.onMaker = o => f.fill(o, f.orders.length === 1 ? '4' : o.qty);
    f.flags.onIoc = o => {
      f.fill(o, o.qty);
      if (o.qty === '4') setImmediate(() => { f.flags.shortBid = '10.01'; f.publish('BINANCE'); });
    };
    f.flags.onCancel = o => {
      f.cancel(o);
      f.hooks.beforeAccount = async () => {
        if (stage === 'single-repost') {
          pushed = true;
          f.push('asset', { ...f.asset(), available_balance: '90000' });
          return;
        }
        f.hooks.beforeAccount = async () => {
          if (stage === 'quote-low') f.flags.margin = '1';
          f.hooks.beforeAccount = async () => { f.flags.margin = '100000'; };
        };
        if (stage === 'repost') return asset();
        await new Promise<void>(resolve => setImmediate(resolve));
        t.mock.timers.tick(1100);
        f.hooks.onDepthRead = () => { f.hooks.onDepthRead = () => {}; asset(); };
      };
    };
    await f.service.tick();
    const j = f.ledger().job!;
    assert.ok(pushed, j.message);
    assert.deepEqual(f.orders.map(o => o.qty), ['10', '4'], j.message);
    assert.equal(j.done, '4');
    if (stage === 'quote-debt' || stage === 'quote-low') {
      assert.match(j.status, /paused|review/, j.message);
      assert.match(j.message, stage === 'quote-debt' ? /liability/ : /保证金|余额/);
      return;
    }
    assert.equal(j.status, 'running', j.message);
    assert.equal(j.nextAt, Date.now() + 5000);
    assert.match(JSON.stringify(j.pushChecks), /复查通过/);
    f.hooks.beforeAccount = async () => {};
    t.mock.timers.tick(4999);
    await f.service.tick();
    assert.equal(f.orders.length, 2);
    t.mock.timers.tick(1);
    f.publish('GATE'); f.publish('BINANCE');
    await f.service.tick();
    assert.deepEqual(f.orders.map(o => o.qty), ['10', '4', '10', '10'], f.ledger().job!.message);
  });
}

for (const leg of ['GATE', 'BINANCE'] as const) {
  for (const mode of ['catch-up', 'fresh', 'fresh-after', 'zero', 'two-old', 'future', 'stale-id']) {
    test('KORU 分批普通核仓逐次确认成交时序 ' + leg + '/' + mode, async t => {
      t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
      const f = await exchange(t, undefined, { autoResume: false });
      await f.start({ qty: '300', slice: '200', intervalSec: 5 });
      f.flags.initial = '20';
      f.flags.skipPosition = true;
      f.hooks.restAssets = poolRows;
      const hedge = leg === 'GATE';
      let reads = 0;
      f.hooks.restPosition = row => {
        if (!f.orders.length || row.symbol !== symbol(leg) || f.orders.length !== (hedge ? 1 : 2)) return row;
        if (++reads > (mode === 'fresh-after' || mode === 'two-old' ? 2 : 1)) return row;
        const reduced = mode === 'fresh' || (mode === 'fresh-after' && reads === 2);
        const filledAt = Number(f.orders[hedge ? 0 : 1].update_time);
        if (reduced) t.mock.timers.tick(10);
        const qty = mode === 'zero' ? 0 : reduced ? 100 : 120;
        return { ...row, position_qty: String(hedge ? qty : -qty),
          update_time: String(filledAt + (reduced || mode === 'future' ? 10 : -100)),
          position_id: mode === 'stale-id' && reads === 1 ? '999' : row.position_id };
      };
      await f.service.tick();
      const j = f.ledger().job!;
      const note = JSON.stringify([reads, j.message, j.pushChecks]);
      const safe = mode === 'catch-up' || mode === 'two-old';
      assert.equal(j.done, safe || !hedge ? '200' : '0', note);
      if (safe) {
        assert.equal(reads, mode === 'catch-up' ? 2 : 3, note);
        assert.equal(j.status, 'running', note);
        assert.equal(j.nextAt, Date.now() + 5000, note);
      } else {
        assert.match(j.status, /paused|review/, note);
        assert.equal(reads, mode === 'fresh-after' || mode === 'stale-id' ? 2 : 1, note);
      }
      f.hooks.restPosition = row => row;
      t.mock.timers.tick(5000);
      f.publish('GATE'); f.publish('BINANCE');
      await f.service.tick();
      assert.deepEqual(f.orders.map(o => o.executed_qty), safe ? ['200', '200', '100', '100'] : hedge ? ['200'] : ['200', '200'], note);
    });
  }
}

for (const leg of ['GATE', 'BINANCE'] as const) {
  for (const mode of ['good', 'missing', 'last', 'bad-copy', 'future', 'bad-price', 'adl']) {
    test('KORU 分批应答前无客户端单号的逐笔 ' + leg + '/' + mode, async t => {
      t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
      const f = await exchange(t, undefined, { autoResume: false });
      await f.start({ qty: '300', slice: '200', intervalSec: 5 });
      if (mode === 'last') {
        await f.service.tick();
        t.mock.timers.tick(5000);
        f.publish('GATE'); f.publish('BINANCE');
      }
      f.flags.delayedAck = 40;
      const beforeAck = (o: Row) => {
        const row = { user_id: uid, order_id: o.order_id, symbol: o.symbol, side: o.side,
          transaction_id: mode === 'missing' || mode === 'last' ? '' : '771', qty: o.qty,
          price: ['bad-price', 'missing', 'last'].includes(mode) ? '8' : o.price ?? '10',
          create_time: String(Date.now() + (mode === 'future' ? 1001 : 0)) };
        if (mode === 'bad-copy') f.push('usertrades', row);
        f.push('usertrades', { ...row, price: mode === 'bad-copy' ? '' : row.price,
          attribute: mode === 'adl' ? 'ADL' : 'COMMON' });
        f.fill(o, o.qty, Date.now(), o.price ?? '10');
      };
      if (leg === 'GATE') f.flags.onMaker = beforeAck;
      else f.flags.onIoc = beforeAck;
      await f.service.tick();
      const job = f.ledger().job!;
      if (mode === 'good') {
        assert.equal(job.status, 'running', job.message);
        assert.equal(job.done, '200');
        assert.equal(job.nextAt, Date.now() + 5000);
        assert.equal(f.orders.length, 2);
      } else {
        assert.equal(job.status, 'review', job.message);
        const count = (mode === 'last' ? 2 : 0) + (leg === 'GATE' ? 1 : 2);
        assert.equal(f.orders.length, count, job.message);
        t.mock.timers.tick(5000);
        f.publish('GATE'); f.publish('BINANCE');
        await f.service.tick();
        assert.equal(f.orders.length, count);
      }
    });
  }
}

for (const mode of ['early', 'early-last', 'disputed', 'disputed-last', 'clean']) {
  test('KORU 分批结清前的撤单回报 ' + mode, { timeout: 7000 }, async t => {
    t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
    const f = await exchange(t, undefined, { pause: async ms => {
      t.mock.timers.tick(Math.min(ms, 300));
      await delay(2);
    } });
    await f.start({ qty: '400', slice: '200', intervalSec: 5 });
    if (mode.endsWith('last')) {
      await f.service.tick();
      t.mock.timers.tick(5000);
      f.publish('GATE'); f.publish('BINANCE');
    }
    const prior = f.orders.length;
    f.flags.onIoc = o => {
      f.fill(o, o.qty);
      t.mock.timers.tick(100);
      f.publish('GATE'); f.publish('BINANCE');
      f.tickers.at(-1)!.push(bookTicker('10.01', '10.02'));
    };
    f.flags.onMaker = o => {
      if (f.orders.length > prior + 1) return f.fill(o, o.qty);
      f.push('order', o);
      setImmediate(() => {
        t.mock.timers.tick(2000);
        f.publish('GATE'); f.publish('BINANCE');
        f.tickers.at(-1)!.push(bookTicker(o.price, '10.02'));
      });
    };
    f.flags.onCancel = o => {
      const at = Date.now();
      f.fill(o, '120', at - (mode.startsWith('early') ? 1500 : 0));
      o.state = 'CANCELLED';
      f.push('order', o);
      o.update_time = String(at);
      if (mode.startsWith('disputed')) {
        o.executed_qty = '150';
        f.qty.GATE = String(prior ? 350 : 150);
      } else f.push('order', o);
    };
    await f.service.tick();
    const j = f.ledger().job!;
    assert.equal(f.flags.cancels, 1, j.message);
    if (mode === 'clean') {
      assert.equal(j.status, 'running', j.message);
      assert.deepEqual(f.orders.map(o => o.executed_qty), ['120', '120', '80', '80']);
      assert.equal(j.done, '200');
      assert.equal(j.nextAt, Date.now() + 5000);
    } else {
      assert.match(j.status, /review|paused/, j.message);
      assert.equal(f.orders.filter(o => o.exchange_type === 'GATE').length, prior / 2 + 1, j.message);
      t.mock.timers.tick(5000);
      f.publish('GATE'); f.publish('BINANCE');
      await f.service.tick();
      assert.equal(f.orders.filter(o => o.exchange_type === 'GATE').length, prior / 2 + 1);
    }
  });
}

for (const offset of [0, 1, -1]) {
  test('KORU 分批同量撤单不能推迟已确认的部分成交 ' + offset, { timeout: 8000 }, async t => {
    const f = await exchange(t);
    let failOnce = true;
    f.flags.onMaker = o => {
      if (f.orders.length !== 1) return f.fill(o, o.qty);
      f.qty.GATE = '4';
      const at = Date.now();
      Object.assign(o, { state: 'PARTIALLY_FILLED', executed_qty: '4', executed_avg_price: o.price, update_time: String(at) });
      f.push('usertrades', {
        user_id: uid, order_id: o.order_id, text: o.text, symbol: o.symbol, side: o.side,
        transaction_id: '900091', price: o.price, qty: '4', create_time: String(at + offset),
      });
      f.hooks.detailResponse = () => {
        if (failOnce) { failOnce = false; return new Response('offline', { status: 503 }); }
        return undefined;
      };
    };
    f.flags.onCancel = o => {
      Object.assign(o, { state: 'CANCELLED', update_time: String(Date.now()) });
      f.push('order', o);
    };
    await f.start({ qty: '20', slice: '10', intervalSec: 5 });
    await f.service.tick();
    const j = f.ledger().job!;
    assert.equal(failOnce, false);
    assert.equal(j.status, 'running', j.message);
    assert.equal(j.done, '10');
    assert.deepEqual(f.orders.map(o => o.executed_qty), ['4', '4', '6', '6']);
  });
}

for (const mode of ['partial', 'full', 'cancel-filled', 'partial-quantity', 'partial-pushed', 'full-quantity', 'partial-stale',
  'full-stale', 'partial-stale-short', 'full-stale-short', 'partial-reduced', 'full-reduced', 'partial-low', 'full-low', 'partial-id', 'full-id', 'partial-expired', 'full-expired']) {
  test('KORU 分批对冲前补读持仓时间 ' + mode, async t => {
    t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
    const f = await exchange(t, undefined, { autoResume: false });
    await f.start({ qty: '300', slice: '200', intervalSec: 5 });
    f.flags.initial = '20';
    f.flags.skipPosition = mode !== 'partial-pushed';
    f.hooks.restAssets = poolRows;
    const full = mode.startsWith('full');
    const paired = full || mode === 'cancel-filled' ? '200' : '199.5';
    let reads = 0, positions = 0;
    const drain = liveOverlap(f);
    f.flags.onMaker = o => {
      f.fill(o, full ? o.qty : '199.5');
      f.hooks.beforeAccount = async () => {
        if (f.orders[1] || drain()) return;
        if (++reads === 1) f.push('asset', usdcCash);
        if (mode.endsWith('low')) f.flags.margin = reads === 2 ? '1' : '100000';
        if (mode.endsWith('expired') && reads === 2) t.mock.timers.tick(10000);
      };
    };
    if (mode === 'cancel-filled') f.flags.onCancel = o => f.fill(o, o.qty);
    f.hooks.restPosition = row => {
      if (row.symbol !== symbol('GATE') || f.orders[1] || drain.busy) return row;
      positions++;
      if (positions === 2 || (positions > 2 && mode.endsWith('stale')) || (positions === 3 && mode.endsWith('stale-short'))) {
        row.update_time = String(Number(f.orders[0].update_time) - 100);
        if (mode.endsWith('quantity') || mode === 'partial-pushed') row.position_qty = '120';
        if (mode.endsWith('reduced')) {
          t.mock.timers.tick(10);
          row.position_qty = '100';
          row.update_time = String(Date.now());
        }
        if (mode.endsWith('id')) row.position_id = '999';
      }
      return row;
    };
    await f.service.tick();
    const j = f.ledger().job!;
    const note = JSON.stringify([reads, positions, j.message, j.pushChecks]);
    // 持续落后时补读有界且不发单，短暂落后恢复后只对冲一次。
    if (mode.endsWith('stale')) assert.ok(positions > 3 && positions <= 10, note);
    else assert.ok(positions >= 2 && positions <= (mode.endsWith('stale-short') ? 4 : 3), note);
    if (['partial-stale-short', 'full-stale-short', 'partial', 'full', 'cancel-filled', 'partial-quantity', 'partial-pushed', 'full-quantity'].includes(mode)) {
      assert.equal(positions, mode.endsWith('stale-short') ? 4 : 3, note);
      assert.deepEqual(f.orders.map(o => o.executed_qty), [paired, paired], note);
      assert.equal(j.status, 'running', note);
      assert.equal(j.done, paired);
      assert.equal(j.nextAt, Date.now() + 5000, note);
    } else {
      assert.equal(j.status, 'review', note);
      assert.equal(j.done, '0', note);
      if (mode.endsWith('reduced')) assert.equal(positions, 2, note);
      assert.equal(f.orders.length, 1, note);
      t.mock.timers.tick(5000);
      await f.service.tick();
      assert.equal(f.orders.length, 1, note);
    }
  });
}

for (const mode of ['first', 'second', 'strict', 'twice', 'uncaught', 'fresh', 'fresh-after', 'extra', 'replaced', 'low', 'missing-time']) {
  test('KORU 分批资产更新与持仓延迟重叠 ' + mode, async t => {
    t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
    const f = await exchange(t);
    await f.start({ qty: '300', slice: '200', intervalSec: 5 });
    f.flags.initial = '20';
    f.flags.skipPosition = true;
    f.hooks.restAssets = poolRows;
    let reads = 0, before = 0, positions = 0;
    const filled = mode === 'strict' ? '199.5' : '200';
    const drain = liveOverlap(f);
    f.flags.onMaker = o => {
      f.fill(o, filled);
      f.hooks.beforeAccount = async () => {
        if (f.orders[1]?.state !== 'FILLED') {
          if (mode === 'strict' && !drain() && !before++) f.push('asset', usdcCash);
          return;
        }
        if (++reads <= (mode === 'fresh-after' ? 1 : 2)) f.push('asset', { ...usdcCash, price: reads === 1 ? '1' : '1.01' });
        if (mode === 'low') f.flags.margin = reads === 1 ? '1' : '100000';
      };
    };
    f.hooks.restPosition = row => {
      if (row.symbol !== symbol('BINANCE') || f.orders[1]?.state !== 'FILLED') return row;
      positions++;
      if (mode === 'replaced' && positions > 1) return { ...row, position_id: '999' };
      if (mode === 'fresh-after' && positions === 2) {
        t.mock.timers.tick(10);
        return { ...row, position_qty: '-100', update_time: String(Date.now()) };
      }
      if (mode === 'uncaught' || (mode === 'second' ? positions === 2 : positions <= (mode === 'twice' ? 2 : 1))) {
        row.position_qty = mode === 'extra' ? '-201' : '-120';
        row.update_time = String(Date.now() - (mode === 'fresh' ? 0 : 100));
        if (mode === 'missing-time') delete row.update_time;
      }
      return row;
    };
    await f.service.tick();
    const j = f.ledger().job!;
    const note = JSON.stringify([reads, positions, j.message, j.pushChecks]);
    assert.equal(j.done, filled, note);
    assert.deepEqual(f.orders.map(o => o.executed_qty), [filled, filled], note);
    // A risk pause also verifies the account at exit. It grants no retry.
    assert.ok(positions > 0 && positions <= (mode === 'low' ? 5 : 4), note);
    assert.ok((j.pushChecks ?? []).filter(c => c.result.includes('补读完整专户')).length <= 2, note);
    const safe = ['first', 'second', 'strict', 'twice'].includes(mode);
    if (safe) {
      assert.equal(j.status, 'running', note);
      assert.ok(positions >= 3, note);
      assert.equal(j.nextAt, Date.now() + 5000);
    } else {
      assert.match(j.status, /paused|review/, note);
      if (mode === 'uncaught') assert.equal(positions, 3, note);
      if (mode === 'fresh-after') assert.equal(positions, 2, note);
      if (mode === 'low') assert.match(note, /保证金|可用/);
      if (['fresh', 'extra', 'missing-time'].includes(mode)) assert.equal(positions, 1, note);
    }
    f.hooks.beforeAccount = async () => {};
    f.hooks.restPosition = row => row;
    f.flags.onMaker = o => f.fill(o, o.qty);
    t.mock.timers.tick(5000);
    f.publish('GATE'); f.publish('BINANCE');
    await f.service.tick();
    const left = new D(300).minus(filled).toFixed();
    assert.deepEqual(f.orders.slice(2).map(o => o.qty), safe ? [left, left] : [], f.ledger().job!.message);
  });
}

for (const when of ['before-full', 'after-full', 'during-check']) {
  test('KORU 分批整单逐笔不能跨越更早的累计成交 ' + when, async t => {
    t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
    const f = await exchange(t);
    await f.start({ qty: '300', slice: '200', intervalSec: 5 });
    f.flags.initial = '20';
    f.hooks.restAssets = poolRows;
    let reads = 0;
    f.flags.onMaker = o => {
      t.mock.timers.tick(50);
      const trade = { user_id: uid, order_id: o.order_id, text: o.text, symbol: o.symbol, side: o.side,
        transaction_id: '777', price: o.price, qty: o.qty, create_time: String(Date.now()) };
      if (when === 'before-full') f.push('usertrades', trade);
      f.fill(o, o.qty);
      if (when !== 'before-full') f.push('usertrades', trade);
      const earlier = { ...o, executed_qty: '20', state: 'PARTIALLY_FILLED', update_time: String(Date.now() - 30) };
      if (when !== 'during-check') f.push('order', earlier);
      f.hooks.beforeAccount = async () => {
        if (++reads === 1) f.push('asset', usdcCash);
        if (when === 'during-check' && reads === 2) f.push('order', earlier);
      };
    };
    await f.service.tick();
    const job = f.ledger().job!;
    if (when === 'during-check') assert.ok(reads >= 2, job.message);
    assert.equal(job.status, 'review', job.message);
    assert.equal(job.done, '0');
    assert.equal(f.orders.length, 1);
  });
}

for (const mode of ['caught', 'behind', 'changed']) {
  test('KORU 分批撤余后原号查询追赶已见撤单 ' + mode, async t => {
    t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
    const f = await exchange(t);
    await f.start({ qty: '300', slice: '200', intervalSec: 5 });
    f.flags.initial = '20';
    f.hooks.restAssets = poolRows;
    let reads = 0, lookups = 0, cancels = 0;
    const drain = liveOverlap(f);
    f.flags.onMaker = o => {
      f.fill(o, '199.5');
      f.hooks.beforeAccount = async () => {
        t.mock.timers.tick(10);
        if (drain()) return;
        if (++reads === 1) f.push('asset', usdcCash);
      };
    };
    f.flags.onCancel = o => {
      cancels++;
      f.cancel(o);
      const update_time = String(Number(o.update_time) + 1);
      f.push('order', { ...o, update_time });
      f.hooks.lookupReply = r => {
        if (r !== o || ++lookups === 1 || mode === 'behind') return r;
        return { ...o, update_time, executed_avg_price: mode === 'changed' ? '8' : o.executed_avg_price };
      };
    };
    await f.service.tick();
    const j = f.ledger().job!;
    assert.equal(cancels, 1, j.message);
    assert.ok(lookups >= 2, j.message);
    const safe = mode === 'caught';
    assert.deepEqual(f.orders.map(o => o.qty), safe ? ['200', '199.5'] : ['200'], j.message);
    assert.equal(j.status, safe ? 'running' : 'review', j.message);
    if (safe) assert.equal(j.nextAt, Date.now() + 5000);
  });
}

for (const mode of ['good', 'bad-price', 'bad-id']) {
  test('KORU 分批未撤余的部分成交对冲前逐笔核验 ' + mode, { timeout: 10000 }, async t => {
    const f = await exchange(t);
    f.flags.gateAsk = '10.1';
    f.flags.shortBid = '10.05';
    await f.start({ qty: '20', slice: '10', intervalSec: 5 });
    f.flags.initial = '20';
    f.hooks.restAssets = poolRows;
    f.flags.onMaker = o => {
      f.fill(o, '4');
      f.push('usertrades', { user_id: uid, order_id: o.order_id, text: o.text, symbol: o.symbol, side: o.side,
        transaction_id: mode === 'bad-id' ? '' : '777', price: mode === 'bad-price' ? '8' : o.executed_avg_price,
        qty: '4', create_time: o.update_time });
    };
    f.flags.onIoc = o => {
      f.fill(o, o.qty);
      setImmediate(() => { f.flags.shortBid = '10.01'; f.publish('BINANCE'); });
    };
    f.flags.onCancel = o => {
      f.cancel(o);
      f.hooks.beforeAccount = async () => {
        f.hooks.beforeAccount = async () => {};
        f.push('asset', usdcCash);
      };
    };
    await f.service.tick();
    const job = f.ledger().job!;
    const safe = mode === 'good';
    assert.equal(job.status, safe ? 'running' : 'review', job.message);
    assert.equal(job.done, safe ? '4' : '0', job.message);
    assert.deepEqual(f.orders.map(o => o.qty), safe ? ['10', '4'] : ['10'], job.message);
  });
}

test('KORU 分批足量撤销的市价单也核对逐笔金额', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const f = await exchange(t);
  await f.start({ qty: '300', slice: '200', intervalSec: 5 });
  f.flags.skipPush = 'IOC';
  f.flags.onIoc = o => {
    f.fill(o, o.qty, Date.now(), '8');
    o.state = 'CANCELLED';
    o.executed_avg_price = '10.01';
  };
  await f.service.tick();
  const j = f.ledger().job!;
  assert.equal(j.status, 'review', j.message);
  assert.match(j.message, /逐笔|均价/);
  f.flags.skipPush = '';
  t.mock.timers.tick(5000);
  f.publish('GATE'); f.publish('BINANCE');
  await f.service.tick();
  assert.equal(f.orders.length, 2);
});

for (const mode of ['cancel-full', 'cancel-missing', 'cancel-partial', 'bad-gate', 'bad-short', 'copy-gate', 'copy-short']) {
  test('KORU 分批撤余和最后一批逐笔冲突 ' + mode, async t => {
    t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
    const f = await exchange(t, undefined, { autoResume: false });
    await f.start({ qty: '300', slice: '200', intervalSec: 5 });
    const cancel = mode.startsWith('cancel-');
    if (!cancel) {
      await f.service.tick();
      t.mock.timers.tick(5000);
      f.publish('GATE'); f.publish('BINANCE');
    }
    function badTrade(o: Row) {
      const row = { user_id: uid, order_id: o.order_id, text: o.text, symbol: o.symbol, side: o.side,
        transaction_id: '821', qty: o.executed_qty, price: o.executed_avg_price, create_time: o.update_time };
      if (mode.startsWith('copy-')) f.push('usertrades', row);
      f.push('usertrades', { ...row, transaction_id: mode.startsWith('bad-') ? '' : row.transaction_id,
        price: mode.startsWith('copy-') ? '' : '8' });
    }
    if (cancel) {
      f.flags.onMaker = o => {
        f.push('order', o);
        setImmediate(() => f.tickers.at(-1)!.push(bookTicker(o.price, '10.02')));
      };
      f.flags.onCancel = o => {
        f.fill(o, mode === 'cancel-partial' ? '199.5' : o.qty);
        badTrade(o);
        if (mode === 'cancel-partial') f.cancel(o);
      };
      if (mode === 'cancel-missing') f.hooks.cancelReply = () => ({
        result: { code: '100001', label: 'TRADE_ORDER_NOT_FOUND_ERROR' }, payload: '',
      });
    } else if (mode.endsWith('gate')) f.flags.onMaker = o => { f.fill(o, o.qty); badTrade(o); };
    else f.flags.onIoc = o => { f.fill(o, o.qty); badTrade(o); };
    await f.service.tick();
    const job = f.ledger().job!;
    assert.equal(job.status, 'review', job.message);
    const count = cancel ? 1 : mode.endsWith('gate') ? 3 : 4;
    assert.equal(f.orders.length, count, job.message);
    t.mock.timers.tick(5000);
    await f.service.tick();
    assert.equal(f.orders.length, count);
  });
}

for (const mode of ['same', 'late-position', 'late-strict', 'adl-position', 'late-conflict']) {
  test('KORU 分批单币核仓同时收到持仓回报 ' + mode, async t => {
    t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
    const f = await exchange(t);
    await f.start({ qty: '300', slice: '200', intervalSec: 5 });
    f.flags.skipPosition = true;
    let pushed = false, first = true;
    const lookups: string[] = [];
    f.flags.onIoc = o => {
      f.fill(o, o.qty);
      f.hooks.beforeAccount = async () => {
        if (pushed) return;
        if (first && mode === 'late-strict') {
          first = false;
          f.hooks.onLookup = row => { lookups.push(row.exchange_type); };
          f.push('asset', { ...f.asset(), available_balance: '90000' });
          return;
        }
        pushed = true;
        f.push('position', { ...f.position('BINANCE'), attribute: mode === 'adl-position' ? 'ADL' : 'COMMON',
          update_time: String(Date.now() - (mode.startsWith('late-') ? 500 : 0)) });
        f.push('asset', f.asset());
        f.hooks.onLookup = row => { lookups.push(row.exchange_type); };
        if (mode === 'late-conflict') f.hooks.lookupReply = row => ({ ...row, executed_avg_price: '7' });
      };
    };
    await f.service.tick();
    const j = f.ledger().job!;
    assert.ok(pushed, j.message);
    assert.equal(j.done, '200', j.message);
    if (mode === 'same' || mode === 'late-position' || mode === 'late-strict') {
      assert.equal(j.status, 'running', j.message);
      assert.deepEqual(lookups.sort(), ['BINANCE', 'GATE']);
      assert.equal(j.nextAt, Date.now() + 5000);
    } else {
      assert.match(j.status, /review|paused/, j.message);
      t.mock.timers.tick(5000);
      f.publish('GATE'); f.publish('BINANCE');
      await f.service.tick();
      assert.equal(f.orders.length, 2, j.message);
    }
  });
}

for (const event of ['ordinary', 'low', 'partial-low', 'low-risk', 'mm-full', 'mm-only', 'tier', 'old-time', 'old-next', 'future-time', 'future-next',
  'gate-price', 'short-price', 'gate-adl', 'short-adl']) {
  test('KORU 分批正常满成两腿推送与批末核仓 ' + event, async t => {
    t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
    const f = await exchange(t, undefined, { autoResume: false });
    await f.start({ qty: '300', slice: '200', intervalSec: 5 });
    if (event.endsWith('-time')) f.flags.skipPosition = true;
    function trade(o: Row) {
      f.push('usertrades', { user_id: uid, order_id: o.order_id, text: o.text, symbol: o.symbol, side: o.side,
        transaction_id: '902', qty: o.qty, price: event.endsWith('price') ? '8' : o.executed_avg_price,
        create_time: o.update_time, attribute: event.endsWith('adl') ? 'ADL' : 'COMMON' });
    }
    f.flags.onMaker = o => {
      f.fill(o, o.qty);
      if (event.startsWith('gate-')) trade(o);
    };
    f.flags.onIoc = o => {
      f.fill(o, o.qty);
      if (event.startsWith('short-')) trade(o);
      if (event === 'low-risk') f.push('asset', { ...f.asset(), futures_initial_margin: '99999' });
      if (event === 'mm-full') f.push('asset', { ...f.asset(), futures_maintenance_margin: '99999' });
      if (event === 'mm-only') f.push('asset', { user_id: uid, coin: 'USDT', futures_maintenance_margin: '99999' });
      if (event === 'future-time') f.hooks.restPosition = row => ({ ...row, update_time: String(Date.now() + 60000) });
      if (event === 'low' || event === 'ordinary' || event === 'partial-low') f.push('asset', {
        ...f.asset(), price: event === 'partial-low' ? undefined : '1', available_balance: event === 'ordinary' ? '90000' : '1',
      });
      if (event === 'tier') f.push('position', { ...f.position('BINANCE'), max_leverage: '3' });
      if (event === 'old-time') f.hooks.restPosition = row => ({ ...row, update_time: String(Date.now() - 2000) });
    };
    await f.service.tick();
    const first = f.ledger().job!;
    const gateOnly = event.startsWith('gate-');
    assert.equal(first.done, gateOnly ? '0' : '200', first.message);
    assert.equal(f.orders.length, gateOnly ? 1 : 2, first.message);
    if (event.endsWith('-next') || event === 'ordinary') assert.equal(first.status, 'running', first.message);
    else assert.match(first.status, /paused|review/, first.message);
    if (event === 'future-next') f.hooks.restPosition = row => ({ ...row, update_time: String(Date.now() + 60000) });
    if (event === 'old-next') f.hooks.restPosition = row => ({ ...row, update_time: String(Number(f.orders[0].update_time) - 2000) });
    t.mock.timers.tick(5000);
    f.publish('GATE'); f.publish('BINANCE');
    await f.service.tick();
    const last = f.ledger().job!;
    assert.equal(f.orders.length, event === 'ordinary' ? 4 : gateOnly ? 1 : 2, last.message);
    assert.match(last.status, event === 'ordinary' ? /completed/ : /paused|review/, last.message);
  });
}

for (const event of ['gate-price', 'short-price', 'adl', 'first-trade', 'same-trade', 'changed-trade', 'late-price',
  'short-echo', 'short-bad-echo', 'gate-time', 'short-time', 'lag-caught-up', 'next-time', 'cancel-time', 'cancel-next-time']) {
  test('KORU 分批复查满成后成交与持仓 ' + event, { timeout: 8000 }, async t => {
    t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
    const f = await exchange(t, undefined, { autoResume: false });
    await f.start({ qty: '300', slice: '200', intervalSec: 5 });
    f.flags.initial = '20';
    f.flags.skipPosition = true;
    f.hooks.restAssets = poolRows;
    const onCancel = event.startsWith('cancel-');
    const short = event.startsWith('short-');
    const trade = () => {
      const o = f.orders[short ? 1 : 0];
      return { user_id: uid, order_id: o.order_id, text: o.text, symbol: o.symbol, side: o.side,
        transaction_id: '831', qty: o.qty, price: o.executed_avg_price, create_time: o.update_time };
    };
    let reads = 0;
    f.flags.onMaker = o => {
      if (onCancel) {
        f.push('order', o);
        setImmediate(() => f.tickers.at(-1)!.push(bookTicker(o.price, '10.02')));
      } else f.fill(o, o.qty);
      f.hooks.beforeAccount = async () => {
        if (f.orders[1]?.state !== 'FILLED') return;
        reads++;
        if (reads <= 2) f.push('asset', { ...usdcCash, price: reads === 1 ? '1' : '1.01' });
        if (reads === 2) {
          if (['gate-price', 'short-price'].includes(event)) f.push('usertrades', { ...trade(), price: '8' });
          if (event === 'adl') f.push('usertrades', { ...trade(), attribute: 'ADL' });
          if (['same-trade', 'changed-trade', 'short-echo', 'short-bad-echo'].includes(event)) f.push('usertrades', trade());
        }
      };
    };
    if (onCancel) {
      f.flags.onCancel = o => f.fill(o, o.qty);
      f.hooks.cancelReply = () => ({ result: { code: '100001', label: 'TRADE_ORDER_NOT_FOUND_ERROR' }, payload: '' });
    }
    f.hooks.restPosition = row => {
      if (f.orders[1]?.state === 'FILLED' && row.symbol === symbol(short ? 'BINANCE' : 'GATE') &&
          (['gate-time', 'short-time', 'cancel-time'].includes(event) || (event === 'lag-caught-up' && reads <= 3))) {
        return { ...row, update_time: String(Number(trade().create_time) - 2000) };
      }
      return row;
    };
    await f.service.tick();
    const j = f.ledger().job!;
    const note = JSON.stringify([j.message, j.pushChecks, reads]);
    assert.deepEqual(f.orders.map(o => o.qty), ['200', '200'], note);
    assert.equal(j.done, '200', note);
    assert.ok(reads >= 2, note);
    const blocked = ['gate-price', 'short-price', 'adl', 'gate-time', 'short-time', 'cancel-time'].includes(event);
    if (blocked) assert.match(j.status, /review|paused/, note);
    else {
      assert.equal(j.status, 'running', note);
      assert.equal(j.nextAt, Date.now() + 5000, note);
      if (event === 'lag-caught-up') assert.ok(reads >= 4, note);
    }
    f.hooks.beforeAccount = async () => {};
    f.flags.onMaker = o => f.fill(o, o.qty);
    t.mock.timers.tick(4000);
    if (['same-trade', 'first-trade', 'short-echo'].includes(event)) f.push('usertrades', trade());
    if (['late-price', 'changed-trade', 'short-bad-echo'].includes(event)) f.push('usertrades', { ...trade(), price: '8' });
    if (event.endsWith('next-time')) f.hooks.restPosition = row => {
      if (row.symbol === symbol('BINANCE')) {
        if (onCancel) delete row.update_time;
        else row.update_time = String(Number(f.orders[1].update_time) - 2000);
      }
      return row;
    };
    t.mock.timers.tick(1000);
    f.publish('GATE'); f.publish('BINANCE');
    await f.service.tick();
    const last = f.ledger().job!;
    if (blocked || ['late-price', 'changed-trade', 'short-bad-echo'].includes(event) || event.endsWith('next-time')) {
      assert.equal(f.orders.length, 2, last.message);
      assert.match(last.status, /paused|review/, last.message);
    } else {
      assert.deepEqual(f.orders.map(o => o.qty), ['200', '200', '100', '100'], last.message);
      assert.equal(last.status, 'completed', last.message);
    }
  });
}

for (const event of ['echo-before', 'echo-after', 'echo-price', 'echo-new-fill', 'early-before', 'early-after']) {
  test('KORU 分批复查撤单副本 ' + event, async t => {
    t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
    const f = await exchange(t);
    await f.start({ qty: '300', slice: '200', intervalSec: 5 });
    f.flags.initial = '20';
    f.hooks.restAssets = poolRows;
    let reads = 0, sent = false;
    const drain = liveOverlap(f);
    f.flags.onMaker = o => {
      f.fill(o, '199.5');
      const fillTime = o.update_time;
      f.hooks.beforeAccount = async () => {
        t.mock.timers.tick(10);
        if (drain()) return;
        if (++reads === 1) f.push('asset', usdcCash);
        if (reads !== (event.endsWith('-after') ? 3 : 2)) return;
        sent = true;
        f.push('order', { ...o, update_time: String(Number(o.update_time) + (event.startsWith('early-') ? -2000 : 1)),
          executed_avg_price: event === 'echo-price' ? '8' : o.executed_avg_price,
          executed_qty: event === 'echo-new-fill' ? '199.6' : o.executed_qty });
        f.hooks.restPosition = row => row.symbol === symbol('GATE') ? { ...row, update_time: fillTime } : row;
      };
    };
    await f.service.tick();
    const j = f.ledger().job!;
    assert.ok(sent, j.message);
    const safe = event === 'echo-before' || event === 'echo-after';
    const paired = safe || event === 'early-after';
    assert.deepEqual(f.orders.map(o => o.qty), paired ? ['200', '199.5'] : ['200'], j.message);
    assert.equal(j.done, paired ? '199.5' : '0');
    assert.equal(j.status, safe ? 'running' : 'review', j.message);
    if (safe) assert.equal(j.nextAt, Date.now() + 5000);
  });
}

for (const event of ['good', 'before-hedge', 'after-hedge', 'cancelled-price']) {
  test('KORU 分批撤余后补读核实分段成交 ' + event, async t => {
    t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
    const f = await exchange(t, undefined, { autoResume: false });
    await f.start({ qty: '400', slice: '200', intervalSec: 5 });
    f.flags.initial = '20';
    f.hooks.restAssets = poolRows;
    let reads = 0, sent = false;
    const drain = liveOverlap(f);
    f.flags.onMaker = o => {
      f.fill(o, '199.5');
      f.hooks.beforeAccount = async () => {
        if (drain()) return;
        reads++;
        if (reads === 1 || reads === 3) f.push('asset', usdcCash);
        if (reads === (event === 'after-hedge' ? 3 : 2)) {
          sent = true;
          const trade = { user_id: uid, order_id: o.order_id, text: o.text, symbol: o.symbol, side: o.side,
            transaction_id: '831', price: o.executed_avg_price, qty: '200', create_time: o.update_time };
          if (event === 'good') {
            f.push('usertrades', { ...trade, qty: '199.5' });
            f.push('usertrades', { ...trade, transaction_id: '832', qty: '0.5' });
          } else if (event === 'cancelled-price') f.push('usertrades', { ...trade, qty: '199.5', price: '8' });
          else f.push('usertrades', trade);
        }
      };
    };
    if (event !== 'cancelled-price') f.flags.onCancel = o => f.fill(o, '200');
    await f.service.tick();
    const job = f.ledger().job!;
    assert.ok(sent, job.message);
    const paired = event === 'good' || event === 'after-hedge';
    assert.deepEqual(f.orders.map(o => o.qty), paired ? ['200', '200'] : ['200'], job.message);
    assert.equal(job.done, paired ? '200' : '0');
    assert.equal(job.status, event === 'good' ? 'running' : 'review', job.message);
    if (event !== 'good') {
      t.mock.timers.tick(5000);
      await f.service.tick();
      assert.equal(f.orders.length, paired ? 2 : 1);
    }
  });
}

test('KORU 分批配平后资产更新连续十二批，跨过最近二十张原单后仍按间隔只做余量', { timeout: 20000 }, async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const f = await exchange(t);
  await f.start({ qty: '2300', slice: '200', intervalSec: 5 });
  f.flags.initial = '20';
  f.hooks.restAssets = poolRows;
  let progress = new D(0);
  for (let n = 0; n < 12; n++) {
    const offset = f.orders.length;
    if (n) {
      t.mock.timers.tick(4999);
      await f.service.tick();
      assert.equal(f.orders.length, offset);
      t.mock.timers.tick(1);
      f.publish('GATE'); f.publish('BINANCE');
    }
    const qty = n === 11 ? '103' : n % 2 ? '200' : '199.5';
    let before = 0, after = 0;
    const drain = liveOverlap(f);
    f.flags.onMaker = o => {
      f.fill(o, qty);
      f.hooks.beforeAccount = async () => {
        if (f.orders[offset + 1]?.state === 'FILLED') {
          after++;
          if (after === 1 || after === 3) f.push('asset', usdcCash);
          f.push('position', f.position('GATE'));
          f.push('position', f.position('BINANCE'));
        } else if (!drain() && ++before === 1) f.push('asset', usdcCash);
      };
    };
    await f.service.tick();
    f.hooks.beforeAccount = async () => {};
    const s = f.ledger(), j = s.job!;
    progress = progress.plus(qty);
    assert.equal(j.done, progress.toFixed(), j.message);
    assert.equal(j.status, n === 11 ? 'completed' : 'running', j.message);
    assert.equal(j.nextAt, n === 11 ? null : Date.now() + 5000);
    assert.deepEqual(f.orders.slice(offset).map(o => [o.type, o.qty]), [['LIMIT', n === 11 ? '103' : '200'], ['MARKET', qty]]);
    assert.deepEqual(s.owned, { GATE: j.done, BINANCE: '-' + j.done, OKX: '0' });
    assert.deepEqual(s.owned, f.qty);
  }
  assert.equal(progress.toFixed(), '2300');
});

test('KORU 跨所保证金 32.26% 人工继续，USDC 分所负债和重连仅续一批并按实仓对冲', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const f = await exchange(t);
  await f.start({ qty: '1000', slice: '1000' });
  assert.equal((await f.tick()).job?.status, 'completed');
  const id = await f.start({ qty: '9000', slice: '200', slippageBps: '10', intervalSec: 5, spreadBps: '0' });
  await f.pause(id);
  f.qty.GATE = '3904.2';
  f.qty.BINANCE = '-3904.2';
  f.mutateLedger(s => { s.job!.done = '2904.2'; s.owned = { ...f.qty }; });
  f.restart();
  const count = f.orders.length;
  f.flags.initial = '20';
  f.hooks.restAssets = poolRows;
  f.hooks.onAssetsSubscribed = () => f.push('asset', usdcDebt);
  await f.service.tick();
  assert.equal(f.ledger().job?.status, 'paused');
  assert.equal(f.orders.length, count);
  await f.resume(id, '6095.8');
  const seen: string[][] = [];
  f.flags.onIoc = o => { seen.push([...f.reads.at(-1)!]); f.fill(o, o.qty); };
  await f.service.tick();
  const first = f.ledger().job!;
  assert.equal(first.status, 'running', first.message);
  assert.equal(first.done, '3104.2');
  assert.deepEqual(f.orders.slice(count).map(o => [o.type, o.qty]), [['LIMIT', '200'], ['MARKET', '200']]);
  f.push('asset', usdcCash);
  f.ws.close(1006);
  t.mock.timers.tick(5000);
  f.publish('GATE'); f.publish('BINANCE');
  await f.service.tick();
  const next = f.ledger().job!;
  assert.equal(next.done, '3304.2', next.message);
  assert.deepEqual(f.qty, { GATE: '4304.2', BINANCE: '-4304.2', OKX: '0' });
  assert.equal(seen.length, 2);
  for (const reads of seen) for (const path of ['accounts', 'open_orders', 'positions']) assert.ok(reads.includes(path), reads.join(','));
});

test('KORU 跨所保证金部分成交后只补对应数量，资产更新与主动撤单并发', async t => {
  const f = await exchange(t);
  f.flags.initial = '20';
  f.flags.gateAsk = '10.10';
  f.flags.shortBid = '10.05';
  f.hooks.restAssets = poolRows;
  f.flags.onMaker = o => {
    f.push('asset', usdcDebt);
    f.fill(o, f.orders.length === 1 ? '4' : o.qty);
  };
  f.flags.onIoc = o => {
    f.fill(o, o.qty);
    if (o.qty === '4') setImmediate(() => { f.flags.shortBid = '10.01'; f.publish('BINANCE'); });
  };
  await f.start({ qty: '20' });
  await f.service.tick();
  const job = f.ledger().job!;
  assert.equal(job.done, '10', job.message);
  assert.deepEqual(f.orders.map(o => [o.type, o.qty]), [['LIMIT', '10'], ['MARKET', '4'], ['LIMIT', '6'], ['MARKET', '6']]);
});

test('KORU 部成复查 199.5 股遇旧 OPEN 与核仓期间资产更新，核清后仅补一次，下一批仍按余量', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const f = await exchange(t);
  await f.start({ qty: '1000', slice: '1000' });
  await f.service.tick();
  const id = await f.start({ qty: '9000', slice: '200', slippageBps: '10', intervalSec: 5, spreadBps: '0' });
  await f.pause(id);
  f.qty.GATE = '3904.2';
  f.qty.BINANCE = '-3904.2';
  f.mutateLedger(s => { s.job!.done = '2904.2'; s.owned = { ...f.qty }; });
  f.restart();
  const count = f.orders.length;
  f.flags.initial = '20';
  f.hooks.restAssets = poolRows;
  f.hooks.onAssetsSubscribed = () => f.push('asset', usdcDebt);
  await f.resume(id, '6095.8');
  const trace: string[] = [];
  f.flags.onMaker = o => {
    if (f.orders.length > count + 1) { f.fill(o, o.qty); return; }
    const old = { ...o, update_time: String(Date.now() - 1) };
    f.fill(o, '199.5');
    f.push('order', old);
    f.hooks.beforeAccount = async () => {
      if (!trace.includes('update')) { trace.push('update'); f.push('asset', usdcCash); }
      else trace.push('account');
    };
    f.hooks.onLookup = row => { if (row === o && row.state === 'CANCELLED') trace.push('terminal'); };
  };
  f.flags.onIoc = o => {
    trace.push('market');
    const s = f.ledger();
    assert.equal(s.job!.pending, null);
    assert.equal(s.job!.ioc!.text, o.text);
    f.fill(o, o.qty);
  };
  await f.service.tick();
  const first = f.ledger().job!;
  assert.equal(first.status, 'running', first.message);
  assert.equal(first.done, '3103.7');
  assert.deepEqual(f.qty, { GATE: '4103.7', BINANCE: '-4103.7', OKX: '0' });
  assert.deepEqual(f.orders.slice(count).map(o => [o.type, o.qty, o.state]),
    [['LIMIT', '200', 'CANCELLED'], ['MARKET', '199.5', 'FILLED']]);
  assert.match(trace.join(','), /^update,terminal,terminal,account,market/);
  assert.match(JSON.stringify(first.pushChecks), /部分成交复查通过/);
  assert.match(JSON.stringify(first.pushChecks), /较早的同号委托推送/);
  t.mock.timers.tick(5000);
  f.publish('GATE'); f.publish('BINANCE');
  f.flags.onIoc = o => f.fill(o, o.qty);
  await f.service.tick();
  assert.equal(f.ledger().job!.done, '3303.7');
  assert.deepEqual(f.orders.slice(count + 2).map(o => [o.type, o.qty]), [['LIMIT', '200'], ['MARKET', '200']]);
});

for (const scenario of ['partial', 'tail', 'during-read', 'full', 'second', 'twice', 'old-partial', 'old-repeat', 'held', 'low', 'early-low', 'foreign',
  'filtered', 'id', 'expired', 'stop', 'miss', 'dispute', 'recheck-conflict', 'unknown', 'dirty', 'newer', 'old-conflict', 'no-ack', 'stream-lost']) {
  test('KORU 部成复查撤余、按原号核对净差和临发保护 ' + scenario, { timeout: 8000 }, async t => {
    t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
    const f = await exchange(t);
    const id = await f.start({ qty: '400', slice: '200' });
    f.flags.initial = '20';
    f.hooks.restAssets = poolRows;
    let reads = 0, control: Promise<unknown> | undefined;
    function race() {
      const drain = liveOverlap(f);
      f.hooks.beforeAccount = async () => {
        if (drain()) return;
        reads++;
        if (reads === 1) {
          f.push('asset', usdcCash);
          if (scenario === 'during-read') f.fill(f.orders[0], '199.9');
          if (scenario === 'early-low') f.flags.margin = '0';
        }
        if (reads === 2) {
          if (scenario === 'low') f.flags.margin = '0';
          if (scenario === 'early-low') f.flags.margin = '100000';
          if (scenario === 'expired') t.mock.timers.tick(10_000);
          if (scenario === 'stop') control = f.stop(id);
          if (scenario === 'stream-lost') f.ws.close(1006);
        }
      };
      f.hooks.restAssets = row => scenario === 'held' || (scenario === 'twice' && reads === 2) ? [] : poolRows(row);
    }
    f.flags.onMaker = o => {
      const old = { ...o, update_time: String(Date.now() + (scenario === 'newer' ? 1 : -1)) };
      f.fill(o, scenario === 'second' ? '70' : '199.5');
      if (scenario !== 'second') race();
      if (scenario === 'old-partial') f.push('order', { ...o, update_time: old.update_time });
      if (scenario === 'old-repeat' || scenario === 'old-conflict') {
        f.push('order', old);
        f.push('order', { ...o, executed_qty: '20', update_time: old.update_time });
        if (scenario === 'old-conflict') f.push('order', { ...old, update_time: String(Date.now() + 1) });
      }
      if (scenario === 'dirty' || scenario === 'newer') f.push('order', scenario === 'dirty' ? { ...old, error: 'bad' } : old);
    };
    f.flags.onCancel = o => {
      if (scenario === 'full') f.fill(o, '200');
      else {
        if (scenario === 'tail') f.fill(o, '199.9');
        f.cancel(o);
      }
      if (scenario === 'id') f.ids.GATE = '999';
      if (scenario === 'filtered') f.hooks.openHeaders = { 'x-pagination-total': '1' };
      if (scenario === 'foreign') f.hooks.openOrders = () => [{ ...o, order_id: '999', text: 'external', state: 'OPEN', executed_qty: '0', executed_avg_price: '0' }];
      if (scenario === 'miss') f.flags.missing = 'POC';
      if (scenario === 'no-ack') f.hooks.cancelReply = () => ({ result: { code: '100004' }, payload: '' });
      if (scenario === 'dispute' || scenario === 'recheck-conflict') {
        f.hooks.lookupReply = row => Boolean(f.ledger().job!.pending) === (scenario === 'dispute')
          ? { ...row, executed_qty: '199.6' } : row;
      }
      if (scenario === 'unknown') { f.flags.throwAfter = 'IOC'; f.flags.missing = 'IOC'; }
    };
    f.flags.onIoc = o => {
      f.fill(o, o.qty);
      if (scenario === 'second' && o.qty === '70') {
        race();
        f.fill(f.orders[0], '199.5');
        t.mock.timers.tick(1);
        f.publish('BINANCE');
      }
    };
    await f.service.tick();
    await control;
    const job = f.ledger().job!;
    const markets = f.dispatched.filter(o => o.type === 'MARKET').map(o => o.qty);
    const success = ['partial', 'tail', 'during-read', 'full', 'second', 'twice', 'old-partial', 'old-repeat'].includes(scenario);
    if (success) {
      const total = scenario === 'full' ? '200' : scenario === 'tail' || scenario === 'during-read' ? '199.9' : '199.5';
      assert.equal(job.done, total, job.message);
      assert.equal(job.status, 'running', job.message);
      assert.deepEqual(markets, scenario === 'second' ? ['70', '129.5'] : [total]);
      assert.equal(f.qty.BINANCE, '-' + total);
      assert.match(JSON.stringify(job.pushChecks), /部分成交复查通过/);
      if (scenario.startsWith('old-')) assert.match(JSON.stringify(job.pushChecks), /较早的同号委托推送/);
    } else {
      assert.equal(job.status, 'review', job.message);
      assert.equal(job.done, '0');
      assert.deepEqual(markets, scenario === 'unknown' ? ['199.5'] : []);
      if (['unknown', 'miss', 'dispute', 'newer', 'old-conflict'].includes(scenario)) {
        const original = job[scenario === 'unknown' ? 'ioc' : 'pending'];
        assert.equal(original?.text, f.orders.at(-1)!.text);
        if (scenario === 'dispute') assert.equal(f.ledger().pendingConflict, true);
        await f.service.tick();
        assert.equal(f.dispatched.length, scenario === 'unknown' ? 2 : 1);
      } else assert.equal(job.pendingHedge?.gateFilled, '199.5', job.message);
      if (scenario === 'held') assert.ok(reads > 3 && reads <= 10, String(reads));
      if (scenario === 'recheck-conflict') assert.match(job.message, /原单与已核实的成交不符/);
    }
  });
}

const priorFaults = ['next-live', 'reconnected', 'old-error', 'terminal-error', 'trade-error', 'trade-changed',
  'trade-reconnected', 'hedge-trade-changed'];
const priorRepeats = ['old-safe', 'trade-safe', 'hedge-trade-safe'];
for (const fault of ['list-back', 'list-average', 'push-average', 'trade-clock', 'repeated-fill', 'after-settle', 'after-hedge',
  'ioc-error', 'ioc-changed', 'ioc-bad-id', 'idle', 'next-bad-time', 'reconnected-bad-time',
  ...priorFaults, ...priorRepeats, 'clean']) {
  test('KORU 部成复查保留逐量反证并核实补单后才可续挂 ' + fault, async t => {
    t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
    const f = await exchange(t);
    await f.start({ qty: '400', slice: '200', intervalSec: 5 });
    f.flags.initial = '20';
    f.hooks.restAssets = poolRows;
    let checkedIoc = false;
    let priorOpen: Row;
    let priorTrade: Row;
    function recordTrade(o: Row) {
      priorTrade = { user_id: uid, order_id: o.order_id, text: o.text, symbol: o.symbol, side: o.side,
        transaction_id: '501', price: o.executed_avg_price, qty: '1', create_time: o.update_time };
      f.push('usertrades', priorTrade);
    }
    let liveAtSignal = false, cancelledAtSignal = false;
    f.flags.onMaker = o => {
      if (o !== f.orders[0]) {
        if (priorFaults.includes(fault) || priorRepeats.includes(fault)) {
          setTimeout(() => {
            liveAtSignal = o.state === 'OPEN';
            if (fault.includes('trade-')) {
              f.push('usertrades', fault.endsWith('-safe') ? priorTrade :
                fault === 'trade-error' ? { ...priorTrade, error: 'bad' } : { ...priorTrade, qty: '2' });
            } else if (fault.endsWith('-error')) {
              f.push('order', { ...(fault === 'terminal-error' ? f.orders[0] : priorOpen), error: 'bad' });
            } else {
              f.push('order', fault === 'old-safe' ? priorOpen :
                { ...priorOpen, update_time: String(Number(priorOpen.update_time) + 1) });
            }
            // The signal can precede the first verified live lookup. Give
            // the cancellation a turn before simulating another match.
            setTimeout(() => { if (o.state === 'OPEN') f.fill(o, o.qty); }, 200);
          }, 50);
        } else f.fill(o, o.qty);
        return;
      }
      const open = { ...o };
      priorOpen = open;
      f.fill(o, '194.5');
      if (fault.startsWith('trade-') && fault !== 'trade-clock') recordTrade(o);
      if (fault === 'push-average') f.push('order', { ...o, executed_avg_price: '7' });
      if (fault === 'trade-clock' || fault === 'repeated-fill') {
        t.mock.timers.tick(2);
        o.update_time = String(Date.now());
        if (fault === 'trade-clock') f.push('usertrades', { user_id: uid, order_id: o.order_id, text: o.text,
          symbol: o.symbol, side: o.side, transaction_id: '501', price: o.price, qty: '1', create_time: o.update_time });
        else f.push('order', o);
        f.push('order', { ...open, update_time: String(Date.now() - 1) });
      }
      t.mock.timers.tick(1);
      f.hooks.openOrders = active => !active.length ? active :
        fault === 'list-back' ? [{ ...open, update_time: String(Date.now()) }] :
        fault === 'list-average' ? [{ ...o, executed_avg_price: '7' }] : active;
      const drain = liveOverlap(f);
      f.hooks.beforeAccount = async () => {
        if (drain()) return;
        f.hooks.beforeAccount = async () => {
          if (fault === 'after-settle') {
            f.hooks.beforeAccount = async () => {};
            f.push('order', { ...open, update_time: String(Number(open.update_time) + 1) });
          }
        };
        f.push('asset', usdcCash);
      };
      f.hooks.lookupReply = row => {
        if (row !== f.orders[1]) return row;
        if (fault === 'after-hedge') f.push('order', { ...open, update_time: String(Number(open.update_time) + 1) });
        checkedIoc = true;
        return fault === 'ioc-changed' ? { ...row, state: 'CANCELLED', executed_qty: '194.4' } : row;
      };
    };
    f.flags.onCancel = o => {
      t.mock.timers.tick(2);
      f.cancel(o);
      if (liveAtSignal && o !== f.orders[0]) cancelledAtSignal = true;
    };
    f.flags.onIoc = o => {
      if (fault === 'ioc-error') o.error = 'bad';
      if (fault === 'ioc-bad-id') {
        f.flags.skipPosition = true;
        f.hooks.restPosition = row => row.symbol === symbol('BINANCE') ? { ...row, position_id: 'bogus', create_time: '0' } : row;
      }
      f.fill(o, o.qty);
      if (fault.startsWith('hedge-trade-') && o === f.orders[1]) recordTrade(o);
      t.mock.timers.tick(1);
      f.publish('BINANCE');
    };
    await f.service.tick();
    const job = f.ledger().job!;
    const sent = f.dispatched.map(o => o.qty);
    if (['clean', 'idle', ...priorFaults, ...priorRepeats].includes(fault) || fault.endsWith('-bad-time')) {
      assert.deepEqual(sent, ['200', '194.5'], job.message);
      assert.equal(job.done, '194.5');
      assert.equal(checkedIoc, true);
      assert.equal(job.status, 'running', job.message);
      assert.equal(job.nextAt, Date.now() + 5000);
      t.mock.timers.tick(4999);
      if (fault === 'idle') f.push('order', { ...priorOpen!, update_time: String(Number(priorOpen!.update_time) + 1) });
      if (fault.includes('reconnected')) f.ws.close(1006);
      if (fault.endsWith('-bad-time')) f.hooks.restPosition = row => ({ ...row, update_time: '' });
      await f.service.tick();
      assert.equal(f.dispatched.length, 2);
      t.mock.timers.tick(1);
      f.publish('GATE'); f.publish('BINANCE');
      await f.service.tick();
      const next = f.ledger().job!;
      if (fault === 'idle' || fault.endsWith('-bad-time')) {
        assert.equal(f.dispatched.length, 2);
        assert.notEqual(next.status, 'running');
        if (fault.endsWith('-bad-time')) assert.match(next.message, /交易所时间/);
      } else if (priorFaults.includes(fault)) {
        assert.equal(liveAtSignal, true);
        assert.equal(cancelledAtSignal, true, next.message);
        assert.equal(next.done, '194.5');
        assert.notEqual(next.status, 'running');
        assert.deepEqual(f.dispatched.map(o => o.qty), ['200', '194.5', '200']);
      } else {
        assert.equal(next.done, '394.5', next.message);
        if (priorRepeats.includes(fault)) assert.equal(liveAtSignal, true);
        if (fault === 'clean') {
          t.mock.timers.tick(5000);
          f.publish('GATE'); f.publish('BINANCE');
          await f.service.tick();
          assert.deepEqual(f.dispatched.map(o => o.qty), ['200', '194.5', '200', '200', '5.5', '5.5']);
          assert.equal(f.ledger().job!.status, 'completed');
        }
      }
    } else if (fault.startsWith('ioc-') || fault === 'after-hedge') {
      assert.deepEqual(sent, ['200', '194.5'], job.message);
      assert.notEqual(job.status, 'running');
      if (fault === 'ioc-changed') assert.equal(checkedIoc, true);
    } else {
      assert.deepEqual(sent, ['200'], job.message);
      assert.equal(job.status, 'review');
      if (fault === 'after-settle') assert.equal(job.pendingHedge?.gateFilled, '194.5');
      else {
        assert.equal(job.pending?.text, f.orders[0].text);
        assert.equal(f.ledger().pendingConflict, true);
      }
    }
  });
}

for (const fault of ['clock', 'position-churn', 'lagging-rest', 'position-churn-short', 'lagging-rest-short', 'bad-id', 'future-id', 'missing-id', 'natural', 'split-hedge']) {
  test('KORU 部成复查时钟、身份与独立预算 ' + fault, async t => {
    t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
    const f = await exchange(t);
    await f.start({ qty: '400', slice: '200' });
    f.flags.initial = '20';
    f.hooks.restAssets = poolRows;
    let reads = 0;
    f.flags.onMaker = o => {
      f.flags.skipPosition = fault.endsWith('-id') || fault.startsWith('lagging-rest');
      f.fill(o, '199.5');
      if (fault === 'clock') {
        t.mock.timers.tick(75);
        f.hooks.onLookup = () => {
          t.mock.timers.tick(1800);
          f.publish('GATE'); f.publish('BINANCE');
        };
      }
      if (fault === 'natural') f.cancel(o);
      f.hooks.restPosition = row => {
        if (reads >= 2 && (fault === 'lagging-rest' || (fault === 'lagging-rest-short' && reads <= 3))) return { ...row, position_qty: '100', position_value: '1000' };
        if (fault === 'bad-id') return { ...row, position_id: 'bogus', create_time: '0' };
        if (fault === 'future-id') return { ...row, create_time: String(Date.now() + 990000), update_time: String(Date.now() + 990000) };
        if (fault === 'missing-id' && !f.flags.cancels) return { ...row, position_id: '', create_time: '' };
        return row;
      };
      const drain = liveOverlap(f);
      f.hooks.beforeAccount = async () => {
        if (drain()) return;
        if (++reads === 1) {
          f.push('asset', usdcCash);
          if (fault === 'clock') t.mock.timers.tick(4550);
        } else if (fault === 'position-churn' || (fault === 'position-churn-short' && reads <= 3)) f.push('position', f.position('GATE'));
      };
    };
    f.flags.onCancel = o => {
      f.cancel(o);
      if (fault === 'missing-id') f.ids.GATE = '9099';
      if (fault === 'split-hedge') f.flags.maxMarket = '100';
    };
    f.flags.onIoc = o => { f.fill(o, o.qty); t.mock.timers.tick(1); f.publish('BINANCE'); };
    await f.service.tick();
    const job = f.ledger().job!;
    const markets = f.dispatched.filter(o => o.type === 'MARKET').map(o => o.qty);
    if (fault === 'natural' || fault === 'split-hedge' || fault.endsWith('-short')) {
      assert.deepEqual(markets, fault === 'split-hedge' ? ['100', '99.5'] : ['199.5'], job.message);
      assert.equal(job.done, '199.5');
      if (fault === 'natural') {
        assert.equal(f.flags.cancels, 0);
        assert.notEqual(job.status, 'running');
      }
    } else {
      assert.deepEqual(markets, [], job.message);
      assert.equal(job.status, 'review');
      if (fault === 'position-churn' || fault === 'lagging-rest') assert.ok(reads > 3 && reads <= 10, String(reads));
    }
  });
}

for (const fault of ['reduction', 'payload-error', 'result-error', 'outer-error', 'bad-fill', 'rest-bad-fill', 'rest-valid', 'id-only']) {
  test('KORU 部成复查拒绝撤单反证及被旧实仓掩盖的减仓 ' + fault, async t => {
    t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
    const f = await exchange(t);
    await f.start({ qty: '400', slice: '200' });
    f.flags.initial = '20';
    f.hooks.restAssets = poolRows;
    let reads = 0;
    f.flags.onMaker = o => {
      f.flags.skipPosition = fault === 'reduction';
      f.flags.restIoc = fault.startsWith('rest-');
      f.fill(o, '199.5');
      const at = Date.now(), stale = f.position('GATE');
      f.hooks.restPosition = row => fault === 'reduction' && row.symbol === symbol('GATE') && reads <= 3 ? stale : row;
      const drain = liveOverlap(f);
      f.hooks.beforeAccount = async () => {
        if (drain()) return;
        if (++reads === 1) f.push('asset', usdcCash);
        if (reads === 2 && fault === 'reduction') {
          f.qty.GATE = '0.1';
          f.push('position', { ...f.position('GATE'), update_time: String(at + 1) });
        }
      };
    };
    f.flags.onCancel = o => {
      t.mock.timers.tick(2);
      f.cancel(o);
      if (fault === 'rest-bad-fill') f.hooks.restCancelReply = Response.json({ ...o, executed_qty: '199.4' });
    };
    f.hooks.cancelReply = o => {
      if (fault === 'payload-error') return { payload: { ...o, error: 'rejected' } };
      if (fault === 'result-error') return { result: { code: '100000', error: 'rejected' } };
      if (fault === 'outer-error') return { error: 'rejected' };
      if (fault === 'bad-fill') return { payload: { ...o, executed_qty: '199.4' } };
      if (fault === 'id-only') return { payload: o.order_id };
    };
    await f.service.tick();
    const job = f.ledger().job!;
    const valid = fault === 'rest-valid' || fault === 'id-only';
    assert.deepEqual(f.orders.map(o => o.qty), valid ? ['200', '199.5'] : ['200'], job.message);
    assert.equal(job.status, valid ? 'running' : 'review', job.message);
    if (fault.startsWith('rest-')) assert.ok(f.rest.includes('DELETE orders/100'));
    if (fault === 'reduction') assert.equal(f.qty.GATE, '0.1');
  });
}

for (const conflict of [false, true]) {
  test('KORU 跨所保证金人工继续后首次核仓暂缺，按账本核清上批原单 ' + conflict, async t => {
    t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
    const f = await exchange(t);
    const id = await f.start({ qty: '20' });
    f.hooks.restAssets = poolRows;
    await f.service.tick();
    assert.equal(f.ledger().job?.done, '10');
    await f.pause(id);
    f.restart();
    await f.resume(id, '10');
    f.hooks.restAssets = () => { f.hooks.restAssets = poolRows; return []; };
    await f.service.tick();
    assert.match(f.ledger().job!.message, /自动复查/);
    const seen: string[] = [];
    f.hooks.lookupReply = o => {
      seen.push(o.exchange_type);
      return conflict && o === f.orders[1] ? { ...o, executed_qty: '1' } : o;
    };
    t.mock.timers.tick(1200);
    f.publish('GATE'); f.publish('BINANCE');
    await f.service.tick();
    const job = f.ledger().job!;
    assert.deepEqual(seen.slice(0, 2).sort(), ['BINANCE', 'GATE'], job.message);
    assert.equal(job.status, conflict ? 'paused' : 'completed', job.message);
    assert.equal(job.done, conflict ? '10' : '20');
    assert.equal(f.orders.length, conflict ? 2 : 4);
  });
}

for (const done of ['0', '10']) {
  test('KORU 继续后自动复查必须核对最近的零成交原号 ' + done, async t => {
    t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
    const f = await exchange(t);
    const id = await f.start({ qty: '30' });
    if (done === '10') {
      await f.service.tick();
      t.mock.timers.tick(1200);
      f.publish('GATE'); f.publish('BINANCE');
    }
    let pause: Promise<unknown> | undefined;
    f.flags.onMaker = o => { f.push('order', o); pause = f.pause(id); };
    await f.service.tick();
    await pause;
    const last = f.orders.at(-1)!;
    const count = f.orders.length;
    assert.equal(last.state, 'CANCELLED');
    assert.equal(f.ledger().job!.done, done);
    f.restart();
    await f.resume(id, done === '0' ? '30' : '20');
    f.flags.onMaker = o => f.fill(o, o.qty);
    f.hooks.restAssets = () => { f.hooks.restAssets = r => [r]; return []; };
    await f.service.tick();
    assert.match(f.ledger().job!.message, /自动复查/);
    let checked = false;
    f.hooks.lookupReply = o => {
      if (o !== last) return o;
      checked = true;
      return { ...o, state: 'OPEN' };
    };
    t.mock.timers.tick(1200);
    f.publish('GATE'); f.publish('BINANCE');
    await f.service.tick();
    assert.ok(checked, f.ledger().job!.message);
    assert.equal(f.ledger().job!.status, 'paused');
    assert.equal(f.orders.length, count);
  });
}

for (const change of ['cash', 'debt', 'upnl', 'available-upnl', 'before-hedge', 'negative']) {
  test('KORU 全户折算风险不能被同量旧价或后来的好价覆盖 ' + change, async t => {
    t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
    const f = await exchange(t);
    const hedge = change === 'before-hedge';
    f.flags.initial = '20';
    f.hooks.restAssets = poolRows;
    await f.start({ qty: '20' });
    const adverse = () => {
      if (change === 'negative') f.push('asset', { ...usdcCash, coin: 'BTC', balance: '-1', available_balance: '-1',
        equity: '0', upnl: '0', liability: undefined, price: '100000' });
      else if (change === 'upnl') f.push('asset', { ...poolRows(f.asset())[1], upnl: '-99979', equity: undefined });
      else if (change === 'available-upnl') f.push('asset', { ...poolRows(f.asset())[1], upnl: '-99979', balance: undefined, equity: undefined });
      else if (change === 'debt') f.push('asset', { ...usdcDebt, price: '5' });
      else f.push('asset', { ...usdcCash, price: '0.1' });
      f.push('asset', change === 'debt' ? usdcDebt : usdcCash);
    };
    if (hedge) {
      f.flags.onMaker = o => { f.fill(o, o.qty); f.flags.margin = '21'; adverse(); };
    } else {
      await f.service.tick();
      assert.equal(f.ledger().job?.done, '10');
      f.flags.margin = '45';
      adverse();
      t.mock.timers.tick(1200);
      f.publish('GATE'); f.publish('BINANCE');
    }
    await f.service.tick();
    const job = f.ledger().job!;
    assert.equal(f.orders.length, hedge ? 1 : 2, job.message);
    assert.match(job.status, /^(paused|review)$/);
    assert.match(job.message, change === 'negative' ? /BTC.*liability/ : /保证金|额度/);
  });
}

for (const matched of [true, false]) {
  test('KORU 跨所保证金无合约盈亏的资产漏报 upnl，负债一致 ' + matched, async t => {
    t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
    const f = await exchange(t);
    f.flags.initial = '20';
    f.hooks.restAssets = poolRows;
    await f.start({ qty: '20' });
    await f.service.tick();
    assert.equal(f.ledger().job!.done, '10');
    f.push('asset', { ...usdcDebt, equity: undefined, upnl: undefined, liability: matched ? '10' : '1' });
    f.push('asset', usdcDebt);
    t.mock.timers.tick(1500);
    f.publish('GATE'); f.publish('BINANCE');
    await f.service.tick();
    const job = f.ledger().job!;
    assert.equal(f.orders.length, matched ? 4 : 2, job.message);
    assert.equal(job.done, matched ? '20' : '10');
    assert.equal(job.status, matched ? 'completed' : 'paused');
    if (matched) assert.match(JSON.stringify(job.pushChecks), /upnl.*核实/);
    else assert.match(job.message, /USDC.*liability/);
  });
}

for (const when of ['early-zero', 'late-loss', 'late-zero', 'early-gap']) {
  test('KORU 跨所保证金首读与跨批推送 ' + when, async t => {
    t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
    const f = await exchange(t, undefined, { autoResume: false });
    f.flags.initial = '20';
    f.hooks.restAssets = poolRows;
    const zero = { ...zeroUsdc, exchange_type: 'GATE' };
    await f.start({ qty: '20' });
    if (when.startsWith('early')) f.hooks.onAssetsSubscribed = () =>
      f.push('asset', when === 'early-zero' ? zero : { ...usdcCash, equity: undefined });
    else f.flags.onIoc = o => {
      f.fill(o, o.qty);
      f.push('asset', when === 'late-zero' ? zero : { ...poolRows(f.asset())[1], upnl: '-99979', equity: '1' });
    };
    await f.service.tick();
    if (when === 'early-gap') {
      assert.equal(f.orders.length, 2);
      const record = f.ledger().job!.pushChecks?.find(c => c.reason.includes('equity 缺失'));
      assert.match(record?.result ?? '', /核实/);
      return;
    }
    t.mock.timers.tick(5000);
    f.publish('GATE'); f.publish('BINANCE');
    await f.service.tick();
    const job = f.ledger().job!;
    assert.equal(f.orders.length, when === 'early-zero' ? 0 : 2, job.message);
    assert.match(job.message, /保证金|资产推送/);
  });
}

for (const event of ['first', 'second', 'split', 'paired', 'duplicate', 'changed', 'excess', 'wrong-id', 'missing',
  'future', 'future-delay', 'missing-id', 'only-no-id', 'damaged-copy', 'price', 'error', 'low', 'identity', 'stop', 'disconnect',
  'conflict', 'timeout', 'unknown', 'paired-over', 'paired-before', 'late-cost', 'late-clean',
  'early-order', 'sliced', 'sliced-cost', 'late-missing-cost', 'next-bad', 'next-good',
  'paired-split-conflict', 'paired-split-ok', 'paired-price', 'next-order-bad', 'next-order-good',
  'next-first-bad', 'next-first-good']) {
  test('KORU 满成逐笔与资金补读并发 ' + event, { timeout: 8000 }, async t => {
    t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
    const f = await exchange(t, undefined, event === 'timeout' ? {
      pause: async ms => { if (ms === 50) t.mock.timers.tick(10_000); },
    } : {});
    const id = await f.start({ qty: '9000', slice: '200', intervalSec: 5, spreadBps: '0', slippageBps: '10' });
    if (event === 'first') {
      await f.pause(id);
      f.qty.GATE = '4103.7';
      f.qty.BINANCE = '-4103.7';
      f.mutateLedger(s => { s.job!.startOwned = '1000'; s.job!.done = '3103.7'; s.owned = { ...f.qty }; });
      f.restart();
      await f.resume(id, '5896.3');
    }
    f.flags.initial = '20';
    f.hooks.restAssets = poolRows;
    if (event === 'early-order') f.hooks.beforeAccount = async () => { t.mock.timers.tick(100); };
    let reads = 0, stop: Promise<unknown> | undefined;
    function full(o: Row) {
      if (event.startsWith('sliced')) {
        f.flags.maxMarket = '100';
        f.flags.depth = '100';
        t.mock.timers.tick(2600);
        f.publish('BINANCE');
      }
      f.fill(o, o.qty, Date.now() - (event === 'early-order' ? 1050 : 0),
        event === 'paired-price' ? new D(o.price).minus('0.001').toFixed() : undefined);
      const trade = {
        user_id: uid, order_id: o.order_id, text: o.text, symbol: o.symbol, side: o.side, transaction_id: '900002',
        qty: event === 'paired' || event === 'paired-before' || event === 'paired-price' ? '130' :
          event === 'split' || event.startsWith('late-') || event.startsWith('next-') || event.startsWith('paired-split') ||
          event === 'sliced-cost' ? '80' : o.qty,
        price: o.executed_avg_price, create_time: String(Date.now()),
      };
      f.hooks.beforeAccount = async () => {
        reads++;
        if (reads === 1) f.push('asset', usdcCash);
        if (reads === (event === 'second' ? 2 : 1)) {
          if (event === 'wrong-id') trade.order_id = '88888';
          if (event === 'missing') trade.price = '';
          if (event === 'only-no-id') trade.transaction_id = '';
          if (event === 'paired-before') trade.create_time = String(Date.now() - 2);
          if (event.startsWith('paired-split')) {
            if (event === 'paired-split-ok') trade.qty = '70';
            trade.create_time = String(Date.now() - 1);
          }
          if (event === 'price') trade.price = new D(trade.price).minus('0.001').toFixed();
          if (event.startsWith('future')) trade.create_time = String(Date.now() + 1001);
          if (!event.startsWith('next-first')) f.push('usertrades', event === 'error' ? { ...trade, error: 'bad' } : trade);
          if (event.startsWith('paired-split')) f.push('usertrades', { ...trade, transaction_id: '900003',
            create_time: o.update_time, qty: event === 'paired-split-ok' ? '130' : '120' });
          if (event === 'future-delay') t.mock.timers.tick(10);
          if (event === 'missing-id') f.push('usertrades', { ...trade, transaction_id: '', qty: '0.1' });
          if (event === 'damaged-copy') f.push('usertrades', { ...trade, price: '' });
          if (event === 'duplicate') f.push('usertrades', trade);
          if (event === 'split' || event.startsWith('next-order')) f.push('usertrades', { ...trade, transaction_id: '900003', qty: '120' });
          if (event === 'excess') f.push('usertrades', { ...trade, transaction_id: '900003', qty: '0.1' });
        }
        if (reads === 2) {
          if (event === 'changed') f.push('usertrades', { ...trade, qty: '199' });
          if (event === 'conflict') f.push('order', { ...o, state: 'CANCELLED' });
          if (event === 'low') f.flags.margin = '0';
          if (event === 'stop') stop = f.stop(id);
          if (event === 'disconnect') f.ws.close(1006);
          if (event === 'unknown') { f.flags.throwAfter = 'IOC'; f.flags.missing = 'IOC'; }
        }
      };
      f.hooks.restPosition = row => event === 'identity' && row.symbol === o.symbol
        ? { ...row, position_id: '999' } : row;
    }
    f.flags.onMaker = o => event.startsWith('paired') ? f.fill(o, '70') : full(o);
    f.flags.onIoc = o => {
      if (event.startsWith('late-') || event === 'sliced-cost') {
        const g = f.orders[0];
        f.push('usertrades', { user_id: uid, order_id: g.order_id, text: g.text, symbol: g.symbol, side: g.side,
          transaction_id: event === 'late-missing-cost' ? '' : '900003', qty: '120', create_time: g.update_time,
          price: event === 'late-cost' || event === 'sliced-cost' ? new D(g.executed_avg_price).minus('0.001').toFixed() : g.executed_avg_price });
      }
      f.fill(o, o.qty);
      if (event.startsWith('sliced')) {
        t.mock.timers.tick(1);
        f.publish('BINANCE');
      }
      if (event.startsWith('paired') && o.qty === '70') {
        t.mock.timers.tick(1);
        full(f.orders[0]);
        f.publish('BINANCE');
      }
    };
    await f.service.tick();
    await stop;
    const s = f.ledger(), j = s.job!;
    const markets = f.dispatched.filter(o => o.type === 'MARKET').map(o => o.qty);
    assert.equal(f.dispatched.filter(o => o.type === 'LIMIT').length, 1);
    if (event.startsWith('next-')) {
      assert.equal(j.status, 'running', j.message);
      assert.deepEqual(markets, ['200']);
      const g = f.orders[0];
      f.flags.onMaker = next => {
        if (event.startsWith('next-order')) {
          f.push('order', { ...g, state: 'PARTIALLY_FILLED', executed_qty: event === 'next-order-good' ? '80' : '70' });
        } else f.push('usertrades', { user_id: uid, order_id: g.order_id, text: g.text, symbol: g.symbol, side: g.side,
          transaction_id: '900003', qty: event.startsWith('next-first') ? '200' : '120', create_time: g.update_time,
          price: event.endsWith('-bad') ? new D(g.executed_avg_price).minus('0.001').toFixed() : g.executed_avg_price });
        if (event.endsWith('-good')) f.fill(next, next.qty);
        else setTimeout(() => { if (next.state === 'OPEN') f.fill(next, next.qty); }, 200);
      };
      t.mock.timers.tick(5000);
      f.publish('GATE'); f.publish('BINANCE');
      await f.service.tick();
      const after = f.ledger().job!;
      assert.equal(after.done, event.endsWith('-good') ? '400' : '200', after.message);
      if (event.endsWith('-bad')) {
        assert.notEqual(after.status, 'running');
        assert.equal(f.orders[2].state, 'CANCELLED');
        assert.equal(f.dispatched.length, 3);
      }
    } else if (['first', 'second', 'split', 'paired', 'paired-split-ok', 'duplicate', 'late-clean', 'sliced'].includes(event)) {
      assert.equal(j.status, 'running', j.message);
      assert.equal(j.done, event === 'first' ? '3303.7' : '200');
      assert.equal(j.batches, 1);
      assert.deepEqual(markets, event.startsWith('paired') ? ['70', '130'] : event === 'sliced' ? ['100', '100'] : ['200']);
      const target = event === 'first' ? '4303.7' : '200';
      assert.deepEqual(s.owned, { GATE: target, BINANCE: '-' + target, OKX: '0' });
      assert.ok(!j.pending && !j.ioc && !j.pendingHedge && !s.pendingConflict);
      assert.match(JSON.stringify(j.pushChecks), /满成逐笔/);
      assert.equal(j.nextAt, Date.now() + 5000);
      t.mock.timers.tick(4999);
      await f.service.tick();
      assert.equal(f.dispatched.length, markets.length + 1);
      if (event === 'first') {
        t.mock.timers.tick(1);
        f.publish('GATE'); f.publish('BINANCE');
        f.flags.onMaker = o => f.fill(o, o.qty);
        await f.service.tick();
        assert.equal(f.ledger().job!.done, '3503.7');
        assert.deepEqual(f.dispatched.slice(2).map(o => [o.type, o.qty]), [['LIMIT', '200'], ['MARKET', '200']]);
      }
    } else if (event.endsWith('-cost')) {
      assert.equal(j.status, 'review', j.message);
      const sent = event === 'sliced-cost' ? '100' : '200';
      assert.deepEqual(markets, [sent]);
      assert.equal(j.done, sent);
      assert.ok(j.pending && s.pendingConflict);
    } else if (event.startsWith('paired-')) {
      assert.equal(j.status, 'review', j.message);
      assert.deepEqual(markets, ['70']);
      assert.equal(j.done, '70');
    } else {
      assert.equal(j.status, 'review', j.message);
      assert.equal(j.done, '0');
      assert.deepEqual(markets, event === 'unknown' ? ['200'] : [], j.message);
      if (event === 'timeout') assert.match(j.message, /十秒即时对冲窗口/);
      if (event === 'unknown') {
        assert.ok(j.ioc);
        await f.service.tick();
        assert.equal(f.dispatched.length, 2);
      }
    }
  });
}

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
      if (kind === 'stop') {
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

function repeated(f: Sim, step: number) {
  let gate: Row;
  const advance = () => {
    f.publish('BINANCE');
    f.publish('GATE');
    f.fill(gate, String(Number(gate.executed_qty) + step));
  };
  f.flags.onMaker = o => { gate = o; advance(); };
  f.flags.onIoc = o => {
    f.fill(o, o.qty);
    if (gate.executed_qty !== gate.qty) setImmediate(advance);
  };
}

test('CrossEx WS same batch drains sequential increments and retains the original intent through every send', async t => {
  const f = await exchange(t);
  repeated(f, 1);
  const send = f.flags.onIoc;
  const durable: Ledger[] = [];
  f.flags.onIoc = o => { durable.push(f.ledger()); send(o); };
  await f.start();
  const s = await f.tick();
  assert.equal(s.job?.status, 'completed', s.job?.message);
  assert.equal(durable.length, 10);
  for (const [i, l] of durable.entries()) {
    assert.equal(l.job?.pending?.text, f.orders[0].text);
    assert.equal(l.job?.makerFilled, String(i + 1));
    assert.equal(l.job?.done, String(i));
    assert.equal(l.job?.ioc?.text, f.orders[i + 1].text);
    assert.equal(l.job?.ioc?.qty, '1');
  }
  assert.deepEqual(f.reads.flat(), []);
});

// 同一份替身也可在旧版运行。虚拟时钟只代表给定盘口和对手单的到达时间，成交后发送计时用 performance.now。
if (process.env.CROSSEX_WS_BENCH === '1') for (const action of ['open', 'close'] as const) {
  for (const flow of ['wide', 'limit', 'jump']) test(`CrossEx WS KORU paired waves ${action} ${flow}`, { timeout: 8000 }, async t => {
    t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
    const f = await exchange(t), closing = action === 'close';
    const params = { qty: '200', slice: '200', spreadBps: '0', intervalSec: 10 };
    if (closing) {
      await f.start(params);
      assert.equal((await f.tick()).job?.status, 'completed');
      t.mock.timers.tick(1000);
    }
    const offset = f.orders.length, start = Date.now();
    Object.assign(f.flags, { gateBid: '6.942', gateAsk: '6.949', shortBid: '6.945', shortAsk: '6.946' });
    let resting: Row | undefined, filledAt: number | undefined;
    f.flags.onMaker = order => { resting = order; f.push('order', order); };
    f.flags.onCancel = order => { resting = undefined; f.cancel(order); };
    await f.start({ action, ...params });
    const running = f.tick();
    const advance = async (at: number, publish = true) => {
      await new Promise<void>(resolve => setImmediate(resolve));
      t.mock.timers.tick(start + at - Date.now());
      if (publish) { f.publish('GATE'); f.publish('BINANCE'); }
      await new Promise<void>(resolve => setImmediate(resolve));
    };
    function wave(limit: string) {
      if (!resting || filledAt !== undefined) return;
      if (closing ? new D(resting.price).gt(limit) : new D(resting.price).lt(limit)) return;
      assert.ok(closing ? new D(resting.price).lt(f.flags.gateAsk) : new D(resting.price).gt(f.flags.gateBid),
        '200 股对手流只能打到排在外部深度之前的挂单');
      assert.equal(resting.qty, '200');
      filledAt = Date.now() - start;
      f.fill(resting, resting.qty);
    }
    await advance(100);
    assert.ok(resting);
    if (flow === 'jump') {
      await advance(300, false);
      f.flags.shortBid = closing ? '6.950' : '6.940';
      f.flags.shortAsk = closing ? '6.951' : '6.941';
      f.tickers.at(-1)?.push(bookTicker(f.flags.shortBid, f.flags.shortAsk));
      await advance(350, false);
      wave(closing ? '6.948' : '6.943');
      if (filledAt === undefined) {
        f.flags.gateBid = closing ? '6.948' : '6.939';
        f.flags.gateAsk = closing ? '6.952' : '6.943';
        await advance(400);
      }
    }
    const limit = flow === 'limit' ? (closing ? '6.946' : '6.945') : (closing ? '6.951' : '6.940');
    for (const at of [650, 850, 1000, 1250, 1450, 1650]) {
      if (filledAt !== undefined) break;
      await advance(at);
      if (at === 1000 || at === 1650) wave(limit);
    }
    assert.ok(filledAt !== undefined, '给定时限内未成交');
    const state = await running;
    assert.equal(state.job?.status, 'completed', state.job?.message);
    assert.equal(state.job.done, params.qty);
    const trades = f.orders.slice(offset).filter(o => o.state === 'FILLED');
    assert.equal(trades.length, 2);
    assert.equal(trades[1].type, 'MARKET');
    const [gate, bn] = trades.map(o => new D(o.executed_avg_price).times(o.executed_qty));
    const loss = closing ? bn.minus(gate) : gate.minus(bn);
    const cost = loss.plus(gate.times('0.00014')).plus(bn.times('0.000175'));
    t.diagnostic(JSON.stringify({ action, flow, paired: state.job.done, simulatedFillMs: filledAt, cancels: f.flags.cancels,
      spreadLoss: loss.toFixed(), feeInclusiveUSDT: cost.toFixed(5), bps: cost.div(closing ? bn : gate).times(10000).toFixed(2) }));
  });
}

if (process.env.CROSSEX_WS_BENCH === '1') test('CrossEx WS 700k paired opening replay', async t => {
  // 同一条可成交卖流，不推断更高限价的卖单也能在低价成交。批间隔用虚拟时钟，发单延迟用真实时钟。
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const f = await exchange(t);
  f.flags.gateBid = '9.997';
  f.flags.gateAsk = '10.001';
  f.flags.shortBid = '10';
  f.flags.asset = f.flags.margin = f.flags.equity = '300000';
  const start = Date.now();
  f.flags.onMaker = o => {
    assert.ok(new D(o.price).gte('9.998') && new D(o.price).lte('10'));
    assert.equal(o.qty, '500');
    f.fill(o, o.qty);
  };
  await f.start({ qty: '70000', slice: '500', intervalSec: 60, spreadBps: '0', capital: '300000' });
  for (let i = 0; i < 140; i++) {
    if (i) {
      t.mock.timers.tick(60_000);
      f.publish('BINANCE');
      f.publish('GATE');
    }
    await f.service.tick();
    const s = f.ledger();
    assert.equal(s.job?.done, String(500 * (i + 1)), s.job?.message);
    assert.equal(s.owned.BINANCE, String(-500 * (i + 1)));
    assert.equal(s.job?.status, i === 139 ? 'completed' : 'running', s.job?.message);
  }
  assert.equal(f.elapsed.length, 140);
  assert.equal(f.flags.cancels, 0);
  const cost = f.orders.reduce((sum, o) => sum.plus(new D(o.executed_avg_price).times(o.executed_qty).times(o.side === 'BUY' ? 1 : -1)), new D(0));
  const sorted = f.elapsed.toSorted((a, b) => a - b);
  t.diagnostic(JSON.stringify({ batches: sorted.length, simulatedIntervalSeconds: (Date.now() - start) / 1000, spreadCost: cost.toFixed(),
    hedgeP95: sorted[Math.ceil(sorted.length * .95) - 1].toFixed(2) }));
});

if (process.env.CROSSEX_WS_BENCH === '1') test('CrossEx WS receive to Binance send latency', async t => {
  const commits: number[] | undefined = process.env.CROSSEX_WS_PROFILE === '1' ? [] : undefined;
  if (commits) {
    // Test-local observation only. Execute every real FULL commit and record
    // its wall time without changing the synchronization or transaction mode.
    const exec = DatabaseSync.prototype.exec;
    t.mock.method(DatabaseSync.prototype, 'exec', function (this: DatabaseSync, sql: string) {
      if (sql !== 'COMMIT') return exec.call(this, sql);
      const from = performance.now();
      try { return exec.call(this, sql); }
      finally { commits.push(performance.now() - from); }
    });
  }
  for (const lag of [0, 20, 40, -1, -2]) {
    const samples: number[] = [], writes: number[] = [], counts: number[] = [];
    for (const mode of ['maker', 'rpi'] as const) {
      const f = await exchange(t, commits);
      f.flags.lag = Math.max(0, lag);
      if (lag === -1) {
        f.flags.slow = true;
        f.flags.skipPush = mode === 'maker' ? 'POC' : 'RPI';
        f.flags.skipPosition = true;
      }
      const count = lag < 0 ? 1 : lag ? 10 : 20;
      for (let i = 0; i < (lag ? 2 : 3) * (commits ? 3 : 1); i++) {
        for (const action of ['open', 'close'] as const) {
          repeated(f, 1);
          if (lag === -1) f.flags.onMaker = o => { f.prices.close(); f.fill(o, o.qty); };
          if (lag === -2) {
            f.flags.slow = true;
            f.flags.onMaker = o => {
              f.push('order', o);
              f.hooks.beforeAccount = async () => {
                f.hooks.beforeAccount = async () => {};
                // All sibling requests from the same periodic poll are in
                // flight before measuring work caused by the new fill.
                await Promise.resolve();
                f.publish('GATE'); f.publish('BINANCE');
                f.fill(o, o.qty);
              };
            };
          }
          await f.start({ mode, action, qty: String(count), slice: String(count) });
          const before = f.elapsed.length;
          const s = await f.tick();
          assert.equal(s.job?.status, 'completed', s.job?.message);
          assert.equal(f.elapsed.length - before, count);
          assert.deepEqual(s.owned, f.qty);
        }
      }
      if (lag !== -1) assert.deepEqual(f.reads.flat(), []);
      else for (const paths of f.reads) {
        assert.ok(paths.some(p => p.startsWith('orders/')));
        assert.ok(paths.includes('accounts') && paths.some(p => p.endsWith('/depth')));
      }
      assert.equal(new Set(f.orders.map(o => o.text)).size, f.orders.length);
      assert.equal(f.orders.filter(o => o.time_in_force === 'IOC' && o.qty === '1').length, f.elapsed.length);
      samples.push(...f.elapsed);
      writes.push(...f.writeTimes);
      counts.push(...f.writeCounts);
    }
    if (commits) {
      assert.equal(writes.length, samples.length);
      const tail = samples.indexOf(Math.max(...samples));
      const other = samples.map((v, i) => v - writes[i]);
      const stats = (values: number[]) => {
        const sorted = [...values].sort((a, b) => a - b);
        return [.5, .95].map(p => sorted[Math.ceil(p * sorted.length) - 1].toFixed(2));
      };
      t.diagnostic(JSON.stringify({ lag, commits: stats(counts), commitMs: stats(writes),
        otherMs: stats(other), slowestCommitMs: writes[tail].toFixed(2) }));
    }
    samples.sort((a, b) => a - b);
    const percentile = (p: number) => samples[Math.ceil(p * samples.length) - 1].toFixed(2);
    t.diagnostic(JSON.stringify({ lag, samples: samples.length, p50: percentile(.5), p95: percentile(.95), max: percentile(1) }));
  }
});

test('WS reuses login across time slices and replaces a lost connection with a new baseline', async t => {
  const f = await exchange(t);
  const texts: string[] = [];
  f.flags.onMaker = o => { texts.push(o.text); f.fill(o, o.qty); };
  await f.start({ qty: '15', slice: '5' });
  assert.equal((await f.tick()).job?.done, '5');
  await delay(1010);
  f.publish('GATE'); f.publish('BINANCE');
  assert.equal((await f.tick()).job?.done, '10');
  assert.equal(f.flags.login, 1);
  const old = f.ws;
  old.close(1006);
  await delay(1010);
  assert.equal((await f.tick()).job?.status, 'completed');
  assert.equal(f.flags.login, 2);
  assert.ok(f.rest.includes('GET orders/102') && f.rest.includes('GET orders/103'));
  assert.equal(new Set(texts).size, 3);
  assert.deepEqual(f.reads, [[], [], []]);
  assert.equal(f.ws.readyState, 3);
});

test('普通 Maker 网络中断后核实撤单末笔、原号对冲及新仓位，按批内余量重挂', async t => {
  const f = await exchange(t);
  const checks: string[] = [];
  f.flags.onMaker = o => {
    if (f.flags.login === 1) f.ws.close(1006);
    else {
      checks.push('send');
      f.fill(o, o.qty);
    }
  };
  f.flags.onCancel = o => { f.fill(o, '2'); f.cancel(o); };
  f.hooks.onLookup = o => { if (f.flags.login === 2) checks.push(o.order_id); };
  f.hooks.beforeAccount = async () => { if (f.flags.login === 2) checks.push('account'); };
  await f.start({ qty: '15', slice: '10' });
  const s = await f.tick();
  assert.equal(s.job?.status, 'running', s.job?.message);
  assert.equal(s.job?.done, '10');
  assert.equal(f.flags.login, 2);
  assert.deepEqual(checks.slice(0, 3), ['100', '101', 'account']);
  assert.ok(checks.indexOf('send') > checks.indexOf('account'));
  assert.deepEqual(f.orders.map(o => [o.time_in_force, o.qty]), [['POC', '10'], ['IOC', '2'], ['POC', '8'], ['IOC', '8']]);
  assert.equal(new Set(f.orders.map(o => o.text)).size, 4);
  assert.deepEqual(s.owned, { GATE: '10', BINANCE: '-10', OKX: '0' });
});

test('普通 Maker 心跳超时仅在核清余单后重连，第二次断线不再续挂', async t => {
  const f = await exchange(t);
  f.flags.dropPong = true;
  f.flags.onMaker = o => {
    if (f.flags.login === 1) f.push('order', o);
    else f.ws.close(1006);
  };
  await f.start();
  const s = await f.tick();
  assert.equal(s.job?.status, 'paused', s.job?.message);
  assert.match(s.job.message, /重连上限/);
  assert.equal(f.flags.login, 2);
  assert.deepEqual(f.orders.map(o => o.state), ['CANCELLED', 'CANCELLED']);
});

test('普通 Maker 重连期间原单、账户或任务异常绝不放行下一张', async t => {
  for (const what of ['missing', 'mismatch', 'position', 'open', 'margin', 'manual', 'kill', 'stop', 'conflict', 'risk', 'writer']) {
    const f = await exchange(t);
    f.flags.onMaker = o => {
      if (f.flags.login > 1) { f.fill(o, o.qty); return; }
      if (what === 'risk') f.push('asset', { ...f.asset(), available_balance: '0' });
      f.ws.close(1006);
    };
    let acted = false;
    const id = await f.start();
    let pause: Promise<unknown> | undefined;
    f.hooks.onLookup = o => {
      if (f.flags.login !== 2 || acted) return;
      acted = true;
      if (what === 'missing') throw new Error('offline');
      if (what === 'mismatch') Object.assign(o, { executed_qty: '1', executed_avg_price: o.price });
      if (what === 'position') f.qty.GATE = '1';
      if (what === 'open') f.hooks.openOrders = () => [{ ...o, order_id: '901', text: 'external', state: 'OPEN' }];
      if (what === 'margin') f.flags.margin = '0';
      if (what === 'manual') pause = f.pause(id);
      if (what === 'kill') f.service.preemptInFlight();
      if (what === 'stop') f.service.beginStop();
      if (what === 'conflict') f.push('order', { ...o, state: 'FILLED', executed_qty: o.qty, executed_avg_price: o.price });
      if (what === 'writer') f.flags.writer = false;
    };
    await f.service.tick();
    await pause;
    assert.ok(acted, what);
    assert.equal(f.dispatched.length, 1, what);
    const job = f.ledger().job!;
    assert.equal(job.done, '0', what);
    if (what !== 'writer') {
      assert.equal(job.status, ['missing', 'mismatch', 'position', 'open', 'conflict'].includes(what) ? 'review' : 'paused',
        what + ' ' + job.message);
    }
    if (what === 'kill') assert.match(job.message, /急停/);
    if (what === 'stop') assert.match(job.message, /停止/);
  }
});

test('普通 Maker 两批之间也保留断线分类，同一任务至多自动重连两次', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  for (const cause of ['network', 'protocol']) {
    const f = await exchange(t);
    await f.start({ qty: '50', slice: '10' });
    let s = await f.tick();
    for (let i = 0; i < (cause === 'network' ? 3 : 1); i++) {
      if (cause === 'network') f.ws.close(1006);
      else f.ws.push({ channel: 'invalid', event: 'subscribe', payload: {} });
      t.mock.timers.tick(1200);
      s = await f.tick();
    }
    assert.equal(s.job?.status, 'paused', s.job?.message);
    assert.match(s.job.message, cause === 'network' ? /重连上限/ : /协议/);
    assert.equal(f.flags.login, cause === 'network' ? 3 : 1);
    assert.equal(f.dispatched.length, cause === 'network' ? 6 : 2);
  }
});

test('普通 Maker 批间断线不得丢弃迟到反证或接管同量换仓', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  for (const cause of ['id', 'created', 'missing', 'late', 'external']) {
    const f = await exchange(t);
    await f.start({ qty: '20', slice: '10' });
    assert.equal((await f.tick()).job!.done, '10');
    if (cause === 'late') f.push('order', { ...f.orders[1], state: 'CANCELLED', executed_qty: '0', executed_avg_price: '0' });
    if (cause === 'external') f.push('position', { ...f.position('GATE'), position_qty: '12' });
    f.ws.close(1006);
    if (cause === 'id') f.ids.BINANCE = '901';
    if (cause === 'created') f.hooks.restPosition = row => ({ ...row, create_time: String(Number(row.create_time) + 1) });
    if (cause === 'missing') f.hooks.omitId = true;
    t.mock.timers.tick(1200);
    const s = await f.tick();
    assert.equal(s.job?.status, 'paused', cause + ' ' + s.job?.message);
    assert.equal(s.job.done, '10');
    assert.equal(f.dispatched.length, 2);
    assert.equal(f.flags.login, cause === 'late' || cause === 'external' ? 1 : 2);
  }
});

for (const stage of ['断线撤核缺号', '重连后缺号', '重连后换号']) test('普通 Maker 批内重连不能以缺失或变化的持仓编号验证原有非零持仓 ' + stage, async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const f = await exchange(t);
  await f.start({ qty: '20', slice: '10' });
  assert.equal((await f.tick()).job!.done, '10');
  f.hooks.onLookup = () => {
    if (f.flags.login !== 2) return;
    if (stage === '重连后缺号') f.hooks.omitId = true;
    if (stage === '重连后换号') f.ids.BINANCE = '901';
  };
  f.flags.onMaker = o => {
    if (f.flags.login === 1) {
      if (stage === '断线撤核缺号') f.hooks.omitId = true;
      f.ws.close(1006);
    } else f.fill(o, o.qty);
  };
  t.mock.timers.tick(1200);
  const s = await f.tick();
  assert.ok(['review', 'paused'].includes(s.job!.status), s.job!.message);
  assert.equal(f.flags.login, stage === '断线撤核缺号' ? 1 : 2, s.job!.message);
  assert.match(s.job!.message, /持仓编号/);
  assert.equal(s.job!.done, '10');
  assert.equal(f.orders.length, 3);
});

test('普通 Maker 断线撤单中断连续触价计数，不额外授权新一轮', async t => {
  const f = await exchange(t);
  f.flags.onMaker = o => {
    if (f.orders.length === 4) f.ws.close(1006);
    else if (f.orders.length > 5) f.fill(o, o.qty);
    else { o.state = 'REJECT'; o.reason = 'ORDER_POC_IMMEDIATE'; f.push('order', o); }
  };
  await f.start();
  const s = await f.tick();
  assert.equal(s.job?.status, 'paused', s.job?.message);
  assert.equal(f.flags.login, 2);
  assert.deepEqual(f.orders.map(o => o.state), ['REJECT', 'REJECT', 'REJECT', 'CANCELLED', 'REJECT']);
});

test('普通 Maker 未知关闭、协议失败、未收写回执、查单异常、非适用模式都不能重连发单', async t => {
  for (const [what, message] of [
    ['closed', /原因未确认/], ['protocol', /协议/], ['writing', /写入期间中断/], ['timeout', /回执超时/],
    ['lookup', /原单查询/], ['lost-read', /原单查询/], ['rpi', /网络中断/], ['okx', /网络中断/],
  ] as const) {
    const f = await exchange(t);
    if (what === 'writing' || what === 'timeout') f.flags.noAck = 'POC';
    f.flags.onMaker = o => {
      if (what === 'closed') f.ws.close();
      else if (what === 'protocol') f.ws.push({ channel: 'unknown', event: 'subscribe', payload: o });
      else if (what === 'lookup' || what === 'lost-read') {
        f.hooks.onLookup = () => { f.hooks.onLookup = () => {}; throw new Error('offline'); };
        if (what === 'lost-read') f.ws.close(1006);
      } else if (what !== 'timeout') f.ws.close(1006);
    };
    await f.start({ mode: what === 'rpi' ? 'rpi' : 'maker', short: what === 'okx' ? 'OKX' : 'BINANCE' });
    const s = await f.tick();
    assert.equal(s.job?.status, 'paused', what + ' ' + s.job?.message);
    assert.match(s.job.message, message, what);
    assert.equal(f.flags.login, 1);
    assert.equal(f.orders.length, 1);
  }
});

test('WS duplicate trades and same-ms final fill while the previous IOC is in flight cannot double credit', async t => {
  const f = await exchange(t);
  let maker!: Row, first!: Row;
  f.flags.onMaker = o => {
    maker = o;
    f.fill(o, '6');
    first = { ...o };
    f.push('order', o);
  };
  f.flags.onIoc = o => {
    if (o.qty === '6') {
      const trade = { user_id: uid, text: maker.text, symbol: maker.symbol, side: maker.side, order_id: maker.order_id,
        transaction_id: '777', qty: '4', price: maker.price, create_time: first.update_time };
      f.push('usertrades', trade);
      f.push('usertrades', trade);
      f.fill(maker, '10', Number(first.update_time));
      f.push('order', maker);
    }
    f.fill(o, o.qty);
  };
  await f.start({ mode: 'rpi' });
  const s = await f.tick();
  assert.equal(s.job?.status, 'completed', s.job?.message);
  assert.deepEqual(f.orders.map(o => o.qty), ['10', '6', '4']);
  assert.deepEqual(s.owned, f.qty);
  assert.deepEqual(f.reads, [[], []]);
});

for (const kind of ['stale', 'trade-only', 'unbound', 'no-position', 'no-asset', 'late-ack', 'disconnect'] as const) {
  test(`CrossEx WS ${kind} uses only a verified original and never duplicates a hedge`, async t => {
    const f = await exchange(t);
    if (kind === 'trade-only') f.flags.skipPush = 'POC';
    if (kind === 'no-position') f.flags.skipPosition = true;
    if (kind === 'no-asset') f.flags.skipAsset = true;
    if (kind === 'late-ack') f.flags.delayedAck = 30;
    const accountReads: number[] = [];
    f.flags.onMaker = o => {
      f.hooks.beforeAccount = async () => { accountReads.push(f.dispatched.length); };
      f.fill(o, o.qty);
      if (kind === 'disconnect') f.ws.close();
      if (kind === 'stale') f.push('order', { ...o, state: 'OPEN', executed_qty: '0', executed_avg_price: '0', update_time: String(Number(o.update_time) - 100) });
      if (kind === 'unbound') f.push('order', { ...o, text: undefined, time_in_force: undefined });
    };
    await f.start();
    await f.service.tick();
    if (kind === 'no-position' || kind === 'no-asset') {
      assert.deepEqual(f.reads[0], []);
      assert.deepEqual(accountReads, [2], 'reconcile by REST after sending and before completing the batch');
    }
    const s = await f.state();
    assert.equal(s.job?.done, '10', s.job?.message);
    assert.deepEqual(f.orders.map(o => o.time_in_force), ['POC', 'IOC']);
    if (kind === 'disconnect') assert.equal(f.rest.filter(x => x === 'POST orders').length, 1);
    else if (!['late-ack', 'no-position', 'no-asset'].includes(kind)) assert.ok(f.reads[0].includes('orders/100'));
    assert.deepEqual(s.owned, f.qty);
  });
}

test('WS cancel uses the exact ID, verifies REST after acknowledgement and hedges a fill racing cancellation', async t => {
  const f = await exchange(t);
  let opened!: () => void;
  const ready = new Promise<void>(r => { opened = r; });
  f.flags.onMaker = o => { f.push('order', o); opened(); };
  f.flags.onCancel = o => { f.fill(o, '4'); f.cancel(o); };
  const id = await f.start();
  const tick = f.tick();
  await ready;
  await delay(10);
  await f.pause(id);
  const s = await tick;
  assert.equal(s.job?.done, '4', s.job?.message);
  assert.equal(f.flags.cancels, 1);
  assert.deepEqual(f.orders.map(o => o.qty), ['10', '4']);
  assert.equal(f.rest.filter(v => v.startsWith('DELETE')).length, 0);
  assert.ok(f.rest.includes('GET orders/100'));
});

test('WS can fall back to REST if the writer has not entered send', async t => {
  const f = await exchange(t);
  f.flags.restIoc = true;
  await f.start();
  assert.equal((await f.tick()).job?.status, 'completed');
  assert.equal(f.dispatched.length, 1);
  assert.equal(f.rest.filter(v => v === 'POST orders').length, 1);
  assert.equal(f.orders[1].time_in_force, 'IOC');
});

for (const kind of ['throw', 'timeout', 'bad-ack', 'wrong-side', 'bad-tif', 'bad-uid', 'other-order', 'short-depth',
  'margin', 'partial', 'reject', 'low-max', 'external-position', 'trade-conflict'] as const) {
  test(`CrossEx WS ${kind} preserves exposure, holds disputed evidence and never resends`, async t => {
    const f = await exchange(t);
    if (kind === 'throw') { f.flags.throwAfter = 'IOC'; f.flags.missing = 'IOC'; }
    if (kind === 'timeout') { f.flags.noAck = 'IOC'; f.flags.missing = 'IOC'; }
    if (kind === 'bad-ack') f.flags.badAck = 'IOC';
    if (kind === 'margin') f.flags.asset = '0';
    if (kind === 'reject') f.flags.denied = 'IOC';
    if (kind === 'partial') f.flags.onIoc = o => { f.fill(o, '3'); f.cancel(o); };
    f.flags.onMaker = o => {
      if (kind === 'short-depth') { f.flags.depth = '0.1'; f.publish('BINANCE'); }
      if (kind === 'bad-uid') { f.flags.missing = 'POC'; f.push('order', { ...o, user_id: '100' }); return; }
      f.fill(o, '10');
      if (kind === 'wrong-side') f.push('order', { ...o, side: 'SELL' });
      if (kind === 'bad-tif') f.push('order', { ...o, time_in_force: 'RPI' });
      if (kind === 'other-order') f.push('order', { ...o, order_id: '999', text: 'other', state: 'OPEN' });
      if (kind === 'external-position') {
        f.qty.OKX = '-5';
        f.push('position', { user_id: uid, symbol: symbol('OKX'), position_qty: '-5' });
      }
      if (kind === 'low-max') {
        f.push('position', { user_id: uid, symbol: symbol('BINANCE'), position_id: '11', create_time: String(Date.now()),
          position_side: 'NONE', margin_mode: 'CROSS', isolated_margin: '0', position_qty: '0', position_value: '0',
          max_leverage: '1', leverage: '10', update_time: String(Date.now()) });
      }
      if (kind === 'trade-conflict') for (const amount of ['4', '6']) f.push('usertrades', {
        user_id: uid, text: o.text, symbol: o.symbol, order_id: o.order_id, transaction_id: '19', side: o.side, qty: amount,
        price: o.price, create_time: o.update_time,
      });
    };
    await f.start();
    const state = await f.tick();
    assert.equal(state.job?.status, 'review', state.job?.message);
    assert.ok(state.job?.pending || state.job?.ioc || state.job?.pendingHedge || state.owned.GATE !== '0');
    const ioc = ['throw', 'timeout', 'bad-ack', 'partial', 'reject'].includes(kind);
    assert.equal(f.dispatched.length, ioc ? 2 : 1);
    assert.equal(f.rest.filter(v => v === 'POST orders').length, 0);
    if (kind === 'partial') {
      assert.equal(state.job?.done, '3');
      assert.equal(state.job?.pendingHedge?.gateFilled, '7');
    }
    if (kind === 'trade-conflict') assert.match(state.job?.pushChecks?.[0].reason ?? '', /逐笔成交证据冲突/);
    if (kind === 'bad-ack' || kind === 'timeout' || kind === 'throw') {
      const original = f.orders[1].text;
      assert.equal(f.ledger().job?.ioc?.text, original);
      f.restart();
      await f.tick();
      assert.equal(f.ledger().job?.ioc?.text, original);
      assert.equal(f.dispatched.length, 2);
      assert.equal(f.rest.filter(v => v === 'POST orders').length, 0);
    }
  });
}

test('a new margin restriction while REST depth is in flight vetoes the IOC', async t => {
  const f = await exchange(t);
  f.flags.slow = true;
  f.flags.onMaker = o => {
    f.prices.close();
    f.fill(o, o.qty);
    setTimeout(() => f.push('asset', { user_id: uid, exchange_type: 'CROSSEX', coin: 'USDT', price: '1', equity: '100',
      futures_initial_margin: '0', futures_maintenance_margin: '0', borrowing_initial_margin: '0', borrowing_maintenance_margin: '0',
      liability: '0', available_balance: '0' }), 10);
  };
  await f.start();
  const s = await f.tick();
  assert.equal(s.job?.status, 'review');
  assert.ok(f.reads[0].some(p => p.endsWith('/depth')));
  assert.equal(f.dispatched.length, 1);
  assert.equal(s.job?.pendingHedge?.gateFilled, '10');
});

test('WS lost Gate acknowledgement is reconciled by exact lookup before REST hedging without reposting the maker', async t => {
  const f = await exchange(t);
  f.flags.noAck = 'POC';
  await f.start();
  const s = await f.tick();
  assert.equal(s.job?.done, '10', s.job?.message);
  assert.equal(f.dispatched.length, 1);
  assert.deepEqual(f.orders.map(o => o.time_in_force), ['POC', 'IOC']);
  assert.ok(f.reads[0].includes('orders/100'));
  assert.deepEqual(s.owned, f.qty);
});

test('WS fill followed by loss of the writer lease survives restart with no automatic IOC', async t => {
  const f = await exchange(t);
  f.flags.onMaker = o => { f.fill(o, o.qty); f.flags.writer = false; };
  await f.start();
  await f.service.tick();
  assert.equal(f.dispatched.length, 1);
  assert.equal(f.ledger().pendingFill, '10');
  f.restart();
  const s = await f.tick();
  assert.equal(s.job?.status, 'review');
  assert.equal(f.dispatched.length, 1);
  assert.deepEqual(s.owned, { GATE: '10', BINANCE: '0', OKX: '0' });
});

test('WS irrevocable Gate dust under IOC minimum remains available for manual handoff', async t => {
  const f = await exchange(t);
  f.flags.onMaker = o => { f.fill(o, '0.1'); f.cancel(o); };
  await f.start();
  const s = await f.tick();
  assert.equal(s.job?.status, 'review');
  assert.equal(s.owned.GATE, '0.1');
  assert.equal(s.job?.pendingHedge?.gateFilled, '0.1');
  assert.equal(f.dispatched.length, 1);
});

for (const risk of ['slow-asset', 'slow-position', 'same-ms-asset', 'same-position-size', 'rest-position-id', 'thin-before-maker'] as const) {
  test(`CrossEx WS risk fence ${risk}`, async t => {
    const f = await exchange(t);
    const closing = risk === 'same-position-size' || risk === 'rest-position-id';
    if (closing) {
      await f.start();
      assert.equal((await f.tick()).job?.status, 'completed');
    }
    await f.start({ action: closing ? 'close' : 'open' });
    if (risk === 'thin-before-maker') f.hooks.beforeAccount = async () => {
      f.hooks.beforeAccount = async () => {};
      await delay(5);
      f.flags.depth = '0.1';
      f.publish('BINANCE');
    };
    f.flags.onMaker = o => {
      const at = Date.now();
      if (risk === 'same-ms-asset') {
        f.ws.push({ channel: 'asset', event: 'subscribe', payload: f.asset(), time_ms: at });
        f.flags.skipAsset = f.flags.blocked = true;
      }
      if (risk === 'slow-asset') {
        f.prices.close();
        f.flags.skipAsset = true;
        let done!: () => void;
        const afterRest = new Promise<void>(r => { done = r; });
        f.hooks.afterAccount = done;
        f.hooks.beforeDepth = async () => {
          await afterRest;
          await delay(5);
          f.push('asset', { ...f.asset(), available_balance: '0' });
        };
      }
      if (risk === 'slow-position') {
        f.prices.close(); // Exercise the original pre-send REST fallback.
        f.flags.skipPosition = true;
        f.hooks.beforeAccount = async () => {
          f.hooks.beforeAccount = async () => {};
          await delay(5);
          f.qty.OKX = '-5';
          f.push('position', f.position('OKX'));
        };
      }
      if (closing) {
        f.ids.BINANCE = '111';
        if (risk === 'same-position-size') f.push('position', f.position('BINANCE'));
        else { f.prices.close(); f.flags.skipPosition = true; }
      }
      f.fill(o, o.qty, at);
    };
    const s = await f.tick();
    assert.equal(f.dispatched.length, closing ? 3 : risk === 'thin-before-maker' ? 0 : 1, s.job?.message);
    assert.equal(s.job?.status, risk === 'thin-before-maker' ? 'paused' : 'review');
    if (risk !== 'thin-before-maker') assert.equal(f.ledger().owned.GATE, closing ? '0' : '10');
  });
}

for (const kind of ['no-code', 'network-error', 'mixed-error', 'RPI-denied'] as const) {
  test(`CrossEx WS acknowledgement ${kind} cannot discard an unknown intent`, async t => {
    const f = await exchange(t);
    const label = 'TRADE_RPI_USER_NOT_SUPPORT';
    f.hooks.reply = { result: kind === 'RPI-denied' ? { code: '100005', label } : {
      label: 'TRADE_ORDER_TICK_SIZE_ERROR',
      ...(kind === 'network-error' ? { code: '100007' } : {}),
      ...(kind === 'mixed-error' ? { code: '100005', order_id: '100', executed_qty: '2' } : {}),
    } };
    await f.start({ mode: 'rpi' });
    const s = await f.tick();
    assert.equal(f.dispatched.length, 1);
    assert.equal(f.rest.filter(v => v.startsWith('POST')).length, 0);
    if (kind === 'RPI-denied') {
      assert.equal(s.job?.status, 'paused');
      assert.match(s.job!.message, /RPI 做市权限/);
      assert.equal(f.ledger().job?.pending, null);
    } else {
      assert.equal(s.job?.status, 'review');
      assert.equal(f.ledger().job?.pending?.text, f.dispatched[0].text);
      if (kind === 'mixed-error') assert.equal(f.ledger().pendingConflict, true);
    }
  });
}

test('same-ms stale cancellation cannot consume the last four shares behind an in-flight IOC', async t => {
  const f = await exchange(t);
  f.flags.onMaker = o => f.fill(o, '6', Date.now() - 2);
  f.flags.onIoc = ioc => {
    if (ioc.qty === '6') {
      const gate = f.orders[0];
      const at = String(Number(gate.update_time) + 1);
      f.qty.GATE = '10';
      f.push('usertrades', { user_id: uid, order_id: gate.order_id, text: gate.text, symbol: gate.symbol, side: gate.side,
        transaction_id: '777', qty: '4', price: gate.price, create_time: at });
      f.push('order', { ...gate, state: 'CANCELLED', update_time: at });
      Object.assign(gate, { state: 'FILLED', executed_qty: '10', update_time: at });
    }
    f.fill(ioc, ioc.qty);
  };
  await f.start();
  const s = await f.tick();
  assert.equal(s.job?.status, 'completed', s.job?.message);
  assert.deepEqual(f.orders.map(o => o.qty), ['10', '6', '4']);
  assert.ok(f.rest.includes('GET orders/100'));
  assert.deepEqual(s.owned, f.qty);
});

for (const kind of ['spent-depth', 'wrong-tif', 'zero-cancel', 'large-trade', 'late-duplicate'] as const) {
  test(`CrossEx WS checks next IOC after ${kind}`, async t => {
    const f = await exchange(t);
    f.flags.onMaker = o => {
      if (kind === 'spent-depth') { f.flags.depth = '6'; f.publish('BINANCE'); }
      f.fill(o, '6');
    };
    f.flags.onIoc = ioc => {
      f.fill(ioc, ioc.qty);
      if (ioc.qty !== '6') return;
      setImmediate(() => {
        if (kind === 'wrong-tif') f.push('order', { ...ioc, time_in_force: 'FOK', reduce_only: 'true' });
        if (kind === 'zero-cancel') f.push('order', { ...ioc, state: 'CANCELLED', executed_qty: '0', executed_avg_price: '0' });
        if (kind === 'large-trade') f.push('usertrades', { ...ioc, price: ioc.price ?? ioc.executed_avg_price, qty: '60', transaction_id: '123', create_time: ioc.update_time });
        if (kind === 'late-duplicate') f.push('order', ioc);
        f.fill(f.orders[0], '10');
      });
    };
    await f.start();
    const s = await f.tick();
    if (kind === 'late-duplicate') {
      assert.equal(s.job?.status, 'completed', s.job?.message);
      assert.deepEqual(f.orders.map(o => o.qty), ['10', '6', '4']);
    } else {
      assert.equal(s.job?.status, 'review', s.job?.message);
      assert.deepEqual(f.orders.map(o => o.qty), ['10', '6']);
      assert.equal(s.job?.done, '6');
      if (kind === 'spent-depth') {
        assert.equal(f.ledger().owned.GATE, '10');
        assert.equal(s.job?.pendingHedge?.gateFilled, '4');
      } else {
        const held = f.ledger();
        assert.equal(held.pendingConflict, true);
        assert.equal(held.pendingFill, '10');
        assert.equal(held.owned.GATE, '6');
        assert.equal(held.job?.pending?.text, f.orders[0].text);
        f.restart();
        assert.equal(f.ledger().pendingConflict, true);
        assert.equal(f.ledger().pendingFill, '10');
      }
    }
  });
}

test('CrossEx WS buffers a trade identified by order ID before the ACK binds it', async t => {
  const f = await exchange(t);
  f.flags.delayedAck = 10;
  f.flags.onMaker = o => {
    f.push('usertrades', { user_id: uid, symbol: o.symbol, order_id: o.order_id, side: o.side, qty: o.qty, price: o.price,
      create_time: String(Date.now()), transaction_id: '828' });
    f.fill(o, o.qty);
  };
  await f.start();
  const s = await f.tick();
  assert.equal(s.job?.status, 'completed', s.job?.message);
  assert.deepEqual(f.orders.map(o => o.qty), ['10', '10']);
});

test('synchronous WS cancel send failure cannot re-enter withdrawal and immediately resend via REST', async t => {
  const f = await exchange(t);
  f.flags.throwAfter = 'cancel';
  let opened!: () => void;
  const ready = new Promise<void>(resolve => { opened = resolve; });
  f.flags.onMaker = o => { f.push('order', o); opened(); };
  const id = await f.start();
  const running = f.tick();
  await ready;
  await delay(10);
  await f.pause(id);
  const s = await running;
  assert.equal(s.job?.status, 'paused');
  assert.equal(f.flags.cancels, 1);
  assert.ok(f.rest.includes('GET orders/100'));
  assert.equal(f.rest.filter(v => v.startsWith('DELETE')).length, 0);
});

test('unbound WS trade before explicit rejection keeps the original intent for reconciliation', async t => {
  const f = await exchange(t);
  f.hooks.reply = { result: { code: '100005', label: 'TRADE_RPI_USER_NOT_SUPPORT' } };
  f.hooks.beforeReject = p => f.push('usertrades', { user_id: uid, symbol: p.symbol, order_id: '888', side: p.side, qty: '3',
    price: p.price, create_time: String(Date.now()), transaction_id: '959' });
  await f.start({ mode: 'rpi' });
  const s = await f.tick();
  assert.equal(s.job?.status, 'review');
  const l = f.ledger();
  assert.equal(l.job?.pending?.text, f.dispatched[0].text);
  assert.ok(l.pendingAliases?.some(a => a.tradeId === '959' && a.filled === '3'));
  assert.equal(f.dispatched.length, 1);
});

for (const changed of [true, false]) test(`settled IOC remembers trades that arrived before text binding, changed=${changed}`, async t => {
  const f = await exchange(t);
  f.flags.onMaker = o => f.fill(o, '6');
  f.flags.onIoc = o => {
    if (o.qty !== '6') { f.fill(o, o.qty); return; }
    const at = Date.now();
    const trade = { user_id: uid, symbol: o.symbol, order_id: o.order_id, side: o.side, qty: '6', price: o.price ?? '10.01',
      transaction_id: '990', create_time: String(at) };
    f.push('usertrades', trade);
    f.fill(o, o.qty, at);
    setImmediate(() => {
      f.push('usertrades', { ...trade, text: o.text, qty: changed ? '5' : '6' });
      f.fill(f.orders[0], '10');
    });
  };
  await f.start();
  const s = await f.tick();
  if (changed) {
    assert.equal(s.job?.status, 'review');
    assert.equal(f.ledger().pendingConflict, true);
    assert.deepEqual(f.orders.map(o => o.qty), ['10', '6']);
  } else {
    assert.equal(s.job?.status, 'completed', s.job?.message);
    assert.deepEqual(f.orders.map(o => o.qty), ['10', '6', '4']);
  }
});

for (const scenario of ['third-leg', 'unowned-short', 'trade-only-old-asset', 'tracking-asset', 'maintenance', 'changed-leverage', 'limit-without-asset'] as const) {
  test(`WS private evidence overrides stale REST in ${scenario}`, async t => {
    const f = await exchange(t);
    f.flags.onMaker = o => {
      if (scenario === 'tracking-asset') {
        f.push('order', o);
        f.hooks.beforeAccount = async () => {
          f.hooks.beforeAccount = async () => {};
          await delay(5);
          f.push('asset', { ...f.asset(), available_balance: '0' });
        };
        return;
      }
      if (scenario === 'trade-only-old-asset') {
        const time_ms = Date.now();
        f.ws.push({ channel: 'asset', event: 'subscribe', payload: f.asset(), time_ms });
        f.flags.skipAsset = f.flags.blocked = true;
        f.flags.skipPush = 'POC';
        f.fill(o, o.qty, time_ms);
        return;
      }
      if (scenario === 'maintenance') {
        f.fill(o, o.qty);
        f.push('asset', { ...f.asset(), futures_maintenance_margin: '100000' });
        return;
      }
      if (scenario === 'limit-without-asset' || scenario === 'changed-leverage') {
        f.flags.skipAsset = true;
        f.fill(o, o.qty);
        f.push('position', { ...f.position('BINANCE'), ...(scenario === 'changed-leverage' ? { leverage: '5' } : { max_leverage: '1' }) });
        return;
      }
      f.prices.close(); // When the book is missing the pre-send REST guard remains mandatory.
      f.flags.skipPosition = true;
      f.hooks.beforeAccount = async () => {
        f.hooks.beforeAccount = async () => {};
        await delay(5);
        f.push('position', { ...f.position(scenario === 'third-leg' ? 'OKX' : 'BINANCE'), position_qty: '-5', position_value: '50' });
      };
      f.fill(o, o.qty);
    };
    await f.start();
    const s = await f.tick();
    assert.equal(f.dispatched.length, 1);
    if (scenario === 'tracking-asset') {
      assert.equal(f.flags.cancels, 1);
      assert.ok(f.rest.filter(v => v === 'GET accounts').length < 10);
    } else {
      assert.equal(s.job?.status, 'review', s.job?.message);
      assert.equal(f.ledger().owned.GATE, '10');
    }
  });
}

test('CrossEx WS fills missing identity fields once and blocks a subsequent same-size replacement', async t => {
  const f = await exchange(t);
  await f.start();
  assert.equal((await f.tick()).job?.status, 'completed');
  f.hooks.omitId = true;
  await f.start({ action: 'close' });
  f.flags.onMaker = o => {
    f.push('position', f.position('BINANCE'));
    f.push('position', { ...f.position('BINANCE'), position_id: '111' });
    f.fill(o, o.qty);
  };
  const s = await f.tick();
  assert.equal(s.job?.status, 'review');
  assert.equal(f.dispatched.length, 3);
  assert.equal(s.owned.BINANCE, '-10');
});

for (const source of ['asset', 'leverage', 'invalid-position'] as const) {
  test(`CrossEx WS ${source} veto predating tracking survives a stale REST refresh and a fill during withdrawal`, async t => {
    const f = await exchange(t);
    let tracks = 0;
    f.flags.onMaker = o => {
      f.push('order', o);
      const at = Date.now() - 300;
      if (source === 'asset') f.ws.push({ channel: 'asset', event: 'subscribe', time_ms: at, payload: { ...f.asset(), available_balance: '0' } });
      else f.push('position', { ...f.position('BINANCE'), update_time: String(at), max_leverage: '1' });
      if (source === 'invalid-position') {
        f.push('position', { ...f.position('BINANCE'), update_time: String(at + 10), position_value: '10' });
        f.push('position', { ...f.position('BINANCE'), update_time: String(at + 20) });
      }
      f.flags.skipAsset = true;
      f.hooks.beforeAccount = async () => {
        // A second tracking pass without withdrawal would be quoting on the
        // stale REST budget. Make this failure bounded, even on a slow machine.
        if (++tracks === 2 && o.state === 'OPEN') f.fill(o, o.qty);
      };
    };
    f.flags.onCancel = o => { f.fill(o, '4'); f.cancel(o); };
    await f.start();
    const s = await f.tick();
    assert.equal(f.flags.cancels, 1);
    assert.equal(s.job?.status, 'review');
    assert.deepEqual(f.orders.map(o => o.time_in_force), ['POC']);
    assert.equal(s.owned.GATE, '4');
    assert.equal(s.job?.pendingHedge?.gateFilled, '4');
  });
}

for (const age of [5999, 6000]) test(`CrossEx risk source clock at ${age} ms is independent of REST and later duplicates`, async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const f = await exchange(t);
  f.flags.onMaker = o => {
    const old = Date.now();
    f.push('asset', { ...f.asset(), available_balance: '0' });
    t.mock.timers.tick(age);
    f.ws.push({ channel: 'asset', event: 'subscribe', time_ms: old, payload: f.asset() });
    f.flags.skipAsset = true;
    f.publish('BINANCE');
    f.fill(o, o.qty);
  };
  await f.start();
  const s = await f.tick();
  assert.equal(s.owned.GATE, '10');
  assert.equal(f.dispatched.length, age === 5999 ? 1 : 2, s.job?.message);
  assert.equal(s.owned.BINANCE, age === 5999 ? '0' : '-10');
});

test('later arrival of an older asset update cannot restore a blocked budget', async t => {
  const f = await exchange(t);
  f.flags.onMaker = o => {
    const at = Date.now();
    f.ws.push({ channel: 'asset', event: 'subscribe', time_ms: at, payload: { ...f.asset(), available_balance: '0' } });
    f.ws.push({ channel: 'asset', event: 'subscribe', time_ms: at - 1, payload: f.asset() });
    f.flags.skipAsset = true;
    f.fill(o, o.qty);
  };
  await f.start();
  const s = await f.tick();
  assert.equal(s.job?.status, 'review');
  assert.equal(s.job?.pendingHedge?.gateFilled, '10');
  assert.equal(f.dispatched.length, 1);
});

for (const frame of ['contradictory', 'stale-position', 'stale-asset', 'zero-limit', 'valid-position', 'valid-asset'] as const) {
  test(`CrossEx WS newer ${frame} frame must qualify before relaxing the risk limit`, async t => {
    t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
    const f = await exchange(t);
    f.flags.onMaker = o => {
      f.flags.skipAsset = true;
      f.fill(o, o.qty);
      const at = Date.now() - (frame.startsWith('stale') ? 2000 : 20);
      if (frame.endsWith('asset')) {
        f.ws.push({ channel: 'asset', event: 'subscribe', time_ms: at, payload: { ...f.asset(), available_balance: '0' } });
        f.ws.push({ channel: 'asset', event: 'subscribe', time_ms: at + 10, payload: f.asset() });
      } else if (frame === 'zero-limit') {
        f.push('position', { ...f.position('BINANCE'), max_leverage: '0' });
      } else {
        f.push('position', { ...f.position('BINANCE'), update_time: String(at), max_leverage: '1' });
        f.push('position', { ...f.position('BINANCE'), update_time: String(at + 10),
          position_value: frame === 'contradictory' ? '10' : '0' });
      }
    };
    await f.start();
    const s = await f.tick();
    assert.equal(s.owned.GATE, '10');
    if (frame.startsWith('valid')) {
      assert.equal(s.job?.status, 'completed', s.job?.message);
      assert.equal(f.dispatched.length, 2);
      assert.equal(s.owned.BINANCE, '-10');
    } else {
      assert.equal(f.dispatched.length, 1);
      assert.equal(s.owned.BINANCE, '0');
      assert.equal(s.job?.status, 'review');
      assert.equal(f.ledger().job?.pendingHedge?.gateFilled, '10');
    }
  });
}

test('CrossEx WS Binance MARKET hedge completes through adverse slippage while OKX LIMIT/IOC still blocks', async t => {
  for (const short of ['BINANCE', 'OKX'] as const) {
    const f = await exchange(t);
    f.flags.onMaker = o => {
      const at = Date.now();
      f.prices.push({
        event: 'update', channel: short === 'OKX' ? 'order_book_5' : 'order_book_20',
        result: { s: symbol(short), ts: at, b: [['9.90', '100']], a: [['9.91', '100']] },
      });
      f.fill(o, o.qty, at);
    };
    await f.start({ mode: 'rpi', short, slippageBps: '5', spreadBps: '1' });
    const s = await f.tick();
    if (short === 'BINANCE') {
      assert.equal(s.job?.status, 'completed', s.job?.message);
      assert.equal(f.dispatched.length, 2);
      assert.equal(f.dispatched[1].type, 'MARKET');
      assert.equal('price' in f.dispatched[1], false);
      assert.equal(f.dispatched[1].time_in_force, 'IOC');
      assert.deepEqual(f.reads, [[]]);
      assert.deepEqual(s.owned, { GATE: '10', BINANCE: '-10', OKX: '0' });
    } else {
      assert.equal(s.job?.status, 'review', s.job?.message);
      assert.equal(f.dispatched.length, 1);
      assert.equal(s.job?.pendingHedge?.gateFilled, '10');
    }
  }
});

for (const echo of ['zero', 'avg', 'ref', 'negative'] as const) {
  test(`CrossEx WS Binance MARKET order push price echo=${echo}`, async t => {
    const f = await exchange(t);
    f.flags.onIoc = o => {
      const at = Date.now();
      f.qty.BINANCE = new D(f.qty.BINANCE).minus(o.qty).toFixed();
      Object.assign(o, {
        state: 'FILLED', executed_qty: o.qty, executed_avg_price: '9.90', update_time: String(at),
        price: echo === 'zero' ? '0' : echo === 'avg' ? '9.90' : echo === 'ref' ? '9.50' : '-9.50',
      });
      f.push('order', o);
      f.push('position', f.position('BINANCE'));
      f.push('asset', f.asset());
    };
    await f.start({ mode: 'maker', short: 'BINANCE' });
    const s = await f.tick();
    if (echo === 'negative') {
      assert.equal(s.job?.status, 'review', s.job?.message);
      assert.equal(f.ledger().iocEvidence?.pendingConflict, true);
    } else {
      assert.equal(s.job?.status, 'completed', s.job?.message);
      assert.deepEqual(f.reads, [[]]);
      assert.deepEqual(s.owned, { GATE: '10', BINANCE: '-10', OKX: '0' });
      const bn = s.job?.lastOrders.find(o => o.venue === 'BINANCE');
      assert.equal(bn?.orderType, 'MARKET');
      assert.equal(bn?.price, '');
      assert.equal(bn?.average, '9.9');
    }
  });
}

test('CrossEx WS Binance MARKET hedge enforces cumulative batch open capacity across increments', async t => {
  const f = await exchange(t);
  f.flags.capacity = '105';
  f.flags.onMaker = o => f.fill(o, '6');
  f.flags.onIoc = ioc => {
    const at = Date.now();
    f.qty.BINANCE = new D(f.qty.BINANCE).minus(ioc.qty).toFixed();
    Object.assign(ioc, { state: 'FILLED', executed_qty: ioc.qty, executed_avg_price: '11', update_time: String(at) });
    f.push('order', ioc);
    f.push('position', f.position('BINANCE'));
    f.push('asset', f.asset());
    if (ioc.qty === '6') setImmediate(() => f.fill(f.orders[0], '10'));
  };
  await f.start({ mode: 'maker', short: 'BINANCE', qty: '10', slice: '10' });
  const s = await f.tick();
  assert.equal(s.job?.status, 'review', s.job?.message);
  assert.match(s.job!.message, /开仓容量不足/);
  assert.deepEqual(f.orders.map(o => [o.type, o.qty]), [['LIMIT', '10'], ['MARKET', '6']]);
  assert.equal(s.job?.done, '6');
  assert.equal(s.job?.pendingHedge?.gateFilled, '4');
});

for (const depth of ['10', '8'] as const) {
  test(`CrossEx WS dynamic maxMarket shrink splits Binance MARKET hedge on same frame depth=${depth}`, async t => {
    t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
    const f = await exchange(t);
    f.flags.onMaker = o => {
      f.push('order', o);
      setTimeout(() => {
        f.flags.maxMarket = '6';
        f.flags.depth = depth;
        t.mock.timers.tick(2600);
        f.publish('GATE');
        f.publish('BINANCE');
      }, 20);
    };
    f.flags.onCancel = o => f.fill(o, '10');
    await f.start({ mode: 'maker', short: 'BINANCE', qty: '10', slice: '10' });
    const s = await f.tick();
    if (depth === '10') {
      assert.equal(s.job?.status, 'completed', s.job?.message);
      assert.deepEqual(f.orders.map(o => [o.type, o.qty]), [['LIMIT', '10'], ['MARKET', '6'], ['MARKET', '4']]);
      assert.equal(f.dispatched.length, 3);
      assert.equal(f.rest.filter(v => v.startsWith('POST')).length, 0);
      assert.deepEqual(s.owned, { GATE: '10', BINANCE: '-10', OKX: '0' });
    } else {
      assert.equal(s.job?.status, 'review', s.job?.message);
      assert.deepEqual(f.orders.map(o => [o.type, o.qty]), [['LIMIT', '10'], ['MARKET', '6']]);
      assert.equal(f.dispatched.length, 2);
      assert.equal(s.job?.done, '6');
      assert.equal(s.job?.pendingHedge?.gateFilled, '4');
    }
  });
}

for (const mode of ['maker', 'rpi'] as const) {
  test(`CrossEx ${mode} sends Binance before releasing Gate position and asset on open, add and reduce`, async t => {
    const f = await exchange(t);
    f.flags.skipPosition = f.flags.skipAsset = true;
    const intents: string[] = [];
    f.flags.onMaker = o => {
      f.fill(o, o.qty);
      f.push('order', o);
    };
    f.flags.onIoc = o => {
      intents.push(f.ledger().job!.ioc!.text);
      f.fill(o, o.qty);
      // No account push exists until the real WS write has entered send().
      setImmediate(() => {
        f.push('position', f.position('GATE'));
        f.push('position', f.position('BINANCE'));
        f.push('asset', f.asset());
      });
    };
    for (const action of ['open', 'open', 'close', 'close'] as const) {
      await f.start({ mode, action });
      const s = await f.tick();
      assert.equal(s.job?.status, 'completed', s.job?.message);
      assert.deepEqual(s.owned, f.qty);
    }
    assert.deepEqual(f.reads, [[], [], [], []]);
    assert.equal(new Set(intents).size, 4);
    assert.deepEqual(f.orders.filter(o => o.type === 'MARKET').map(o => [o.text, o.side, o.reduce_only]),
      intents.map((text, i) => [text, i < 2 ? 'SELL' : 'BUY', i < 2 ? 'false' : 'true']));
    assert.equal(f.rest.filter(r => r.startsWith('POST')).length, 0);
  });
}

test('two authenticated increments drain once without any position or asset, even when the tail precedes the first hedge fill', async t => {
  const f = await exchange(t);
  f.flags.skipPosition = f.flags.skipAsset = true;
  f.flags.onMaker = o => f.fill(o, '6');
  const progress: string[][] = [];
  f.flags.onIoc = o => {
    const job = f.ledger().job!;
    progress.push([job.makerFilled!, job.done, job.ioc!.qty]);
    if (o.qty === '6') {
      const gate = f.orders[0];
      f.fill(gate, '10', Number(gate.update_time));
      f.push('order', gate);
      const fact = { ...gate, qty: '4', transaction_id: '4001', create_time: gate.update_time };
      f.push('usertrades', fact); f.push('usertrades', fact);
    }
    f.fill(o, o.qty);
  };
  await f.start();
  const s = await f.tick();
  assert.equal(s.job?.status, 'completed', s.job?.message);
  assert.deepEqual(progress, [['6', '0', '6'], ['10', '6', '4']]);
  assert.deepEqual(f.orders.map(o => o.qty), ['10', '6', '4']);
  assert.deepEqual(f.reads.flat(), []);
  assert.deepEqual(s.owned, f.qty);
});

for (const scenario of ['two-fills', 'late-error', 'trade-first'] as const) {
  test(`CrossEx Binance pre-empts a blocked account poll and drains it before settlement: ${scenario}`, async t => {
    const f = await exchange(t);
    let release!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    let timedOut = false, checkedPending = false;
    let timer: ReturnType<typeof setTimeout>;
    t.after(() => clearTimeout(timer));
    f.flags.skipAsset = f.flags.skipPosition = true;
    f.flags.onMaker = o => {
      f.push('order', o);
      f.hooks.beforeAccount = async () => {
        f.hooks.beforeAccount = async () => {};
        await Promise.resolve();
        f.publish('GATE'); f.publish('BINANCE');
        if (scenario === 'trade-first') {
          f.push('usertrades', { ...o, transaction_id: '321', qty: '10', create_time: String(Date.now()) });
          setTimeout(() => f.fill(o, '10'), 5);
        } else f.fill(o, scenario === 'two-fills' ? '6' : '10');
        timer = setTimeout(() => { timedOut = true; release(); }, 1800);
        await held;
        clearTimeout(timer);
        checkedPending = f.ledger().job?.pending?.text === o.text;
        if (scenario === 'late-error') throw new Error('interrupted account failed');
      };
    };
    f.flags.onIoc = o => {
      f.fill(o, o.qty);
      if (o.qty === '6') setImmediate(() => f.fill(f.orders[0], '10'));
      else setImmediate(release);
    };
    await f.start();
    const s = await f.tick();
    assert.equal(timedOut, false, 'the sends must not wait on the periodic account poll');
    assert.equal(checkedPending, true, 'retain the original identity through the poll');
    assert.equal(s.job?.status, scenario === 'late-error' ? 'review' : 'completed', s.job?.message);
    assert.deepEqual(f.orders.map(o => o.qty), scenario === 'two-fills' ? ['10', '6', '4'] : ['10', '10']);
    assert.deepEqual(f.reads.flat(), []);
    assert.deepEqual(s.owned, f.qty);
  });
}

for (const signal of ['third-leg', 'reduced-short', 'same-size-replacement', 'stale-rest', 'lagged-rest'] as const) {
  test(`asynchronous position verification after Binance send: ${signal}`, async t => {
    const f = await exchange(t);
    const closing = signal === 'same-size-replacement';
    if (closing) {
      await f.start();
      assert.equal((await f.tick()).job?.status, 'completed');
    }
    f.flags.skipAsset = f.flags.skipPosition = true;
    const reads: number[] = [];
    f.flags.onIoc = o => {
      f.fill(o, o.qty);
      if (closing) f.ids.BINANCE = '1001';
      f.hooks.beforeAccount = async () => {
        reads.push(f.dispatched.length);
        if (signal === 'stale-rest' || signal === 'lagged-rest') {
          f.qty.GATE = signal === 'lagged-rest' && reads.length >= 3 ? '10' : reads.length === 1 ? '0' : '6';
          return;
        }
        f.hooks.beforeAccount = async () => {};
        if (closing) return;
        await delay(2);
        f.push('position', { ...f.position(signal === 'third-leg' ? 'OKX' : 'BINANCE'), position_qty: '-5', position_value: '50' });
      };
    };
    await f.start(closing ? { action: 'close', qty: '5', slice: '5' } : {});
    await f.service.tick();
    const s = f.ledger();
    assert.equal(reads[0], closing ? 4 : 2);
    assert.equal(s.job?.status, signal === 'lagged-rest' ? 'completed' : 'review', s.job?.message);
    assert.equal(f.dispatched.length, closing ? 4 : 2);
    assert.equal(s.owned.GATE, closing ? '5' : '10');
    assert.equal(s.owned.BINANCE, closing ? '-5' : '-10');
    if (signal.endsWith('rest')) assert.equal(reads.length, 3);
    assert.deepEqual(f.reads.flat(), []);
  });
}

for (const outcome of ['rest-confirms', 'rest-denies', 'budget-spent', 'asset-veto'] as const) {
  test(`CrossEx asynchronous hedge budget: ${outcome}`, async t => {
    const f = await exchange(t);
    f.flags.skipAsset = f.flags.skipPosition = true;
    f.flags.margin = '22'; // covers the two initial legs, not an adverse first execution
    const split = outcome === 'budget-spent' || outcome === 'asset-veto';
    f.flags.onMaker = o => {
      f.fill(o, split ? '6' : '10');
      if (!split) {
        // The cap can already include frozen Gate IM. Only an exact post-fill
        // account may resolve whether the conservative reserve counted it twice.
        f.flags.margin = outcome === 'rest-confirms' ? '11' : '9';
        f.push('asset', { ...f.asset(), available_balance: '11' });
      }
    };
    f.flags.onIoc = o => {
      if (!split || o.qty !== '6') { f.fill(o, o.qty); return; }
      f.qty.BINANCE = '-6';
      Object.assign(o, { state: 'FILLED', executed_qty: '6', executed_avg_price: outcome === 'budget-spent' ? '9.5' : '10', update_time: String(Date.now()) });
      f.push('order', o);
      if (outcome === 'asset-veto') f.push('asset', { ...f.asset(), available_balance: '0' });
      else f.flags.margin = '2';
      setImmediate(() => f.fill(f.orders[0], '10'));
    };
    await f.start();
    await f.service.tick();
    const s = f.ledger();
    if (outcome === 'rest-confirms') {
      assert.equal(s.job?.status, 'completed', s.job?.message);
      assert.deepEqual(f.orders.map(o => o.qty), ['10', '10']);
    } else {
      assert.equal(s.job?.status, 'review');
      assert.equal(s.job?.pendingHedge?.gateFilled, split ? '4' : '10');
      assert.deepEqual(f.orders.map(o => o.qty), split ? ['10', '6'] : ['10']);
    }
    if (outcome !== 'asset-veto') assert.ok(f.reads.at(-1)!.includes('accounts'), 'insufficient reservation requires an exact account');
    if (split) assert.deepEqual(f.reads[0], []);
  });
}

test('OKX retains its pre-send position check when a complete Gate push has no matching account pushes', async t => {
  const f = await exchange(t);
  f.flags.skipAsset = f.flags.skipPosition = true;
  await f.start({ mode: 'rpi', short: 'OKX' });
  const s = await f.tick();
  assert.equal(s.job?.status, 'completed', s.job?.message);
  assert.ok(f.reads[0].includes('accounts'));
  assert.deepEqual(f.orders.map(o => o.type), ['LIMIT', 'LIMIT']);
});

for (const risk of ['empty-margin', 'blocked', 'leverage', 'tier'] as const) {
  test(`CrossEx tracking ${risk} survives withdrawal and a late fill with no account pushes`, async t => {
    const f = await exchange(t);
    f.flags.skipPosition = f.flags.skipAsset = true;
    if (risk === 'tier') {
      await f.start();
      assert.equal((await f.tick()).job?.status, 'completed');
    }
    f.flags.onMaker = o => {
      f.push('order', o);
      f.hooks.beforeAccount = async () => {
        f.hooks.beforeAccount = async () => {};
        f.flags.trackRisk = risk;
        f.publish('GATE'); f.publish('BINANCE');
      };
    };
    f.flags.onCancel = o => {
      // A subsequent REST read that has not caught up cannot erase the veto.
      f.flags.trackRisk = '';
      f.fill(o, o.qty);
    };
    await f.start({ mode: 'rpi' });
    const s = await f.tick();
    assert.equal(f.flags.cancels, 1);
    assert.equal(s.job?.status, 'review', s.job?.message);
    assert.equal(s.job?.pendingHedge?.gateFilled, '10', s.job?.message);
    assert.deepEqual(f.orders.map(o => o.time_in_force), risk === 'tier' ? ['POC', 'IOC', 'RPI'] : ['RPI']);
  });
}

for (const scenario of ['in-flight', 'too-far', 'new-tier', 'late-budget'] as const) {
  test(`CrossEx interrupted positions distinguish the in-flight Binance order: ${scenario}`, async t => {
    const f = await exchange(t);
    f.flags.skipPosition = f.flags.skipAsset = true;
    let resume!: () => void;
    const hold = new Promise<void>(r => { resume = r; });
    let expired = false, timeout: ReturnType<typeof setTimeout>;
    t.after(() => clearTimeout(timeout));
    f.flags.onMaker = gate => {
      f.push('order', gate);
      if (scenario === 'late-budget') f.flags.margin = '6.2';
      f.hooks.beforePositions = async () => {
        f.hooks.beforePositions = async () => {};
        await Promise.resolve();
        f.publish('GATE'); f.publish('BINANCE');
        f.fill(gate, '6');
        timeout = setTimeout(() => { expired = true; resume(); }, 1800);
        await hold;
        clearTimeout(timeout);
      };
    };
    f.flags.onIoc = o => {
      if (o.qty !== '6') { f.fill(o, o.qty); return; }
      if (scenario === 'new-tier' || scenario === 'late-budget') {
        f.fill(o, '6');
        if (scenario === 'new-tier') f.flags.trackRisk = 'tier';
        else f.flags.margin = '100000';
        setImmediate(resume);
        setTimeout(() => { if (f.orders[0].executed_qty !== '10') f.fill(f.orders[0], '10'); }, 40);
        return;
      }
      f.qty.BINANCE = scenario === 'too-far' ? '-7' : '-6';
      f.fill(f.orders[0], '10');
      resume();
      setTimeout(() => {
        f.qty.BINANCE = '-6';
        Object.assign(o, { state: 'FILLED', executed_qty: '6', executed_avg_price: '10', update_time: String(Date.now()) });
        f.push('order', o);
      }, 40);
    };
    f.flags.onCancel = o => { if (o.executed_qty !== '10') f.fill(o, '10'); };
    await f.start();
    const s = await f.tick();
    assert.equal(expired, false);
    assert.equal(s.job?.status, scenario === 'in-flight' ? 'completed' : 'review', s.job?.message);
    assert.deepEqual(f.orders.map(o => o.qty), scenario === 'in-flight' ? ['10', '6', '4'] : ['10', '6']);
    if (scenario !== 'in-flight') assert.equal(s.job?.pendingHedge?.gateFilled, '4');
  });
}

for (const source of ['rest-zero', 'rest-rebound', 'ws', 'late-ws'] as const) {
  test(`CrossEx a ${source} budget used by one fill cannot be spent again on the tail`, async t => {
    const f = await exchange(t);
    f.flags.skipPosition = f.flags.skipAsset = true;
    f.flags.onMaker = gate => {
      const time_ms = Date.now();
      f.ws.push({ channel: 'asset', event: 'subscribe', time_ms,
        payload: { ...f.asset(), available_balance: source === 'ws' ? '6.2' : '100000' } });
      if (source.startsWith('rest')) f.flags.margin = '6.2';
      f.fill(gate, '6', time_ms);
    };
    f.flags.onIoc = o => {
      f.fill(o, o.qty);
      f.flags.margin = source === 'rest-zero' ? '0' : '100000';
      if (o.qty === '6') setImmediate(() => {
        if (source === 'late-ws') f.ws.push({ channel: 'asset', event: 'subscribe', time_ms: Number(o.update_time),
          payload: { ...f.asset(), available_balance: '6.2' } });
        f.fill(f.orders[0], '10');
      });
    };
    await f.start();
    const s = await f.tick();
    assert.ok(f.reads[0].includes('accounts'));
    assert.deepEqual(f.orders.map(o => o.qty), ['10', '6']);
    assert.equal(s.job?.pendingHedge?.gateFilled, '4');
  });
}

for (const risk of ['gate-mark', 'held-short', 'gate-tier'] as const) {
  test(`CrossEx reprices the reservation at the latest mark before dispatch: ${risk}`, async t => {
    const f = await exchange(t);
    if (risk === 'held-short') {
      await f.start();
      assert.equal((await f.tick()).job?.status, 'completed');
    }
    f.flags.gateTier = risk === 'gate-tier';
    f.flags.margin = f.flags.gateTier ? '100000' : '22';
    f.flags.skipPosition = f.flags.skipAsset = true;
    f.flags.onMaker = o => {
      const venue = risk === 'held-short' ? 'BINANCE' : 'GATE';
      const mp = risk === 'gate-tier' ? '13' : risk === 'gate-mark' ? '9.75' : '10.1';
      f.prices.push({ event: 'update', channel: 'mark_price', result: { s: symbol(venue), mp } });
      f.flags.margin = '8';
      f.fill(o, o.qty);
    };
    await f.start();
    await f.service.tick();
    const s = f.ledger();
    assert.deepEqual(f.orders.map(o => o.type), risk === 'held-short' ? ['LIMIT', 'MARKET', 'LIMIT'] : ['LIMIT']);
    assert.ok(f.reads.at(-1)!.includes('accounts'));
    assert.equal(s.job?.pendingHedge?.gateFilled, '10');
  });
}

for (const mode of ['maker', 'rpi'] as const) {
  test(`CrossEx WS ${mode} adverse book move cancels immediately and reposts in-batch with zero extra REST account reads`, async t => {
    const f = await exchange(t);
    f.flags.gateAsk = '10.08';
    f.flags.shortBid = '10.05';
    f.flags.shortAsk = '10.06';
    let restAccountsAtOrder1 = 0, order2Price = '', order1Text = '';
    let gateCount = 0;
    f.flags.onMaker = o => {
      gateCount++;
      if (gateCount === 1) {
        order1Text = o.text;
        f.push('order', o);
        restAccountsAtOrder1 = f.rest.filter(r => r === 'GET accounts').length;
        setTimeout(() => {
          f.flags.shortBid = '10.01';
          f.flags.shortAsk = '10.02';
          f.publish('BINANCE');
        }, 20);
      } else {
        order2Price = o.price;
        assert.equal(f.orders[0].state, 'CANCELLED');
        assert.notEqual(o.text, order1Text);
        assert.ok(Number(o.price) < Number(f.orders[0].price));
        assert.equal(f.rest.filter(r => r === 'GET accounts').length, restAccountsAtOrder1, '0 成交追价重挂不得触发额外 REST account 读取');
        f.fill(o, o.qty);
      }
    };
    const started = performance.now();
    await f.start({ mode, qty: '10', slice: '10', intervalSec: 60 });
    const s = await f.tick();
    assert.equal(s.job?.status, 'completed', s.job?.message);
    assert.equal(gateCount, 2);
    assert.ok(order2Price);
    assert.equal(f.flags.cancels, 1);
    assert.ok(performance.now() - started < 3000, '批内追价不应等待 60s intervalSec');
    assert.deepEqual(s.owned, { GATE: '10', BINANCE: '-10', OKX: '0' });
  });
}

test('CrossEx WS 普通 Maker 并列买一保排位，外部买价超过后只多报一档', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const f = await exchange(t);
  f.flags.gateBid = '9.99';
  f.flags.gateAsk = '10';
  f.flags.onMaker = o => {
    if (f.orders.length === 1) {
      f.push('order', o);
      f.flags.gateBid = o.price;
      f.publish('GATE');
      f.flags.shortBid = '10.05';
      f.publish('BINANCE');
      setTimeout(() => {
        t.mock.timers.tick(320);
        f.publish('BINANCE');
        f.flags.gateBid = '9.994';
        f.publish('GATE');
        t.mock.timers.tick(160);
        f.publish('GATE');
      }, 30);
    } else f.fill(o, o.qty);
  };
  await f.start();
  const state = await f.tick();
  assert.equal(state.job?.status, 'completed', state.job?.message);
  assert.deepEqual(f.orders.map(o => [o.exchange_type, o.price, o.qty]), [
    ['GATE', '9.991', '10'], ['GATE', '9.995', '10'], ['BINANCE', undefined, '10'],
  ]);
  assert.equal(f.flags.cancels, 1);
});

test('CrossEx WS 低挂错过首波限价卖单，静盘追价后才在下一波配对', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const f = await exchange(t);
  f.flags.gateBid = '9.99';
  f.flags.gateAsk = '10';
  const start = Date.now();
  const waves: [number, string, string][] = [];
  function offer(o: Row, at: number) {
    t.mock.timers.tick(start + at - Date.now());
    const taken = new D(o.price).gte('9.999') ? o.qty : '0';
    waves.push([Date.now() - start, o.price, taken]);
    if (taken !== '0') f.fill(o, taken);
  }
  f.flags.onMaker = o => {
    if (f.orders.length === 1) {
      f.push('order', o);
      offer(o, 100);
      setTimeout(() => {
        t.mock.timers.tick(1110);
        f.publish('GATE');
        f.publish('BINANCE');
      }, 30);
      setTimeout(() => t.mock.timers.tick(200), 230);
    } else offer(o, 1550);
  };
  await f.start();
  const state = await f.tick();
  assert.equal(state.job?.status, 'completed', state.job?.message);
  assert.deepEqual(waves, [[100, '9.991', '0'], [1550, '9.999', '10']]);
  assert.equal(f.flags.cancels, 1);
  assert.deepEqual([state.job?.done, Date.now() - start], ['10', 1550]);
});

test('CrossEx WS favorable chase ignores sub-150ms flicker and chases sustained move after dwell+debounce', async t => {
  // 1. 瞬时 1-tick 抖动在 150ms 内回落 -> 0 撤单 0 重挂
  {
    const f = await exchange(t);
    f.flags.gateAsk = '10.10';
    f.flags.shortBid = '10.02';
    f.flags.shortAsk = '10.03';
    f.flags.onMaker = o => {
      f.push('order', o);
      setTimeout(() => {
        f.flags.shortBid = '10.05';
        f.publish('BINANCE');
        setTimeout(() => {
          f.flags.shortBid = '10.02';
          f.publish('BINANCE');
          setTimeout(() => f.fill(o, o.qty), 200);
        }, 40);
      }, 320);
    };
    await f.start({ mode: 'maker', qty: '10', slice: '10', intervalSec: 60 });
    const s = await f.tick();
    assert.equal(s.job?.status, 'completed', s.job?.message);
    assert.equal(f.flags.cancels, 0);
    assert.equal(f.orders.length, 2);
  }
  // 2. 持续有利偏移满足最小驻留与防抖 -> 撤单核实并以更高挂单价重挂（零额外 REST account）
  {
    const f = await exchange(t);
    f.flags.gateAsk = '10.10';
    f.flags.shortBid = '10.02';
    f.flags.shortAsk = '10.03';
    let placedAt = 0, cancelElapsed = 0, restAccountsBefore = 0, gateCount = 0;
    f.flags.onCancel = o => {
      cancelElapsed = performance.now() - placedAt;
      f.cancel(o);
    };
    f.flags.onMaker = o => {
      gateCount++;
      if (gateCount === 1) {
        placedAt = performance.now();
        f.push('order', o);
        restAccountsBefore = f.rest.filter(r => r === 'GET accounts').length;
        setTimeout(() => {
          f.flags.shortBid = '10.06';
          f.publish('BINANCE');
        }, 50);
      } else {
        assert.ok(Number(o.price) > Number(f.orders[0].price), '有利追价应抬高开仓买单挂价');
        assert.equal(f.rest.filter(r => r === 'GET accounts').length, restAccountsBefore);
        f.fill(o, o.qty);
      }
    };
    await f.start({ mode: 'maker', qty: '10', slice: '10', intervalSec: 60 });
    const s = await f.tick();
    assert.equal(s.job?.status, 'completed', s.job?.message);
    assert.equal(gateCount, 2);
    assert.ok(cancelElapsed >= 250 && cancelElapsed < 2500, '追价须遵守最小驻留与防抖: ' + cancelElapsed + 'ms');
  }
});

test('CrossEx WS partial fill + adverse chase reposts remainder in-batch, enforces intervalSec between batches, and pairs 1:N', async t => {
  const f = await exchange(t);
  f.flags.gateAsk = '10.10';
  f.flags.shortBid = '10.05';
  f.flags.shortAsk = '10.06';
  let gateCount = 0, restAccountsAfterFill = 0;
  let parallelRefresh = false;
  f.flags.onCancel = o => {
    f.cancel(o);
    const start = f.rest.length;
    f.hooks.beforeAccount = async () => {
      f.hooks.beforeAccount = async () => {};
      await new Promise<void>(resolve => setImmediate(resolve));
      parallelRefresh = f.rest.slice(start).includes('GET rule/open_capacity');
    };
  };
  f.flags.onMaker = o => {
    gateCount++;
    if (gateCount === 1) {
      f.fill(o, '4');
    } else {
      assert.equal(o.qty, '6');
      assert.notEqual(o.text, f.orders[0].text);
      assert.ok(f.rest.filter(r => r === 'GET accounts').length > restAccountsAfterFill, '部分成交后重挂前必做 REST 核仓');
      f.fill(o, '6');
    }
  };
  f.flags.onIoc = ioc => {
    f.fill(ioc, ioc.qty);
    if (ioc.qty === '4') {
      restAccountsAfterFill = f.rest.filter(r => r === 'GET accounts').length;
      setTimeout(() => {
        f.flags.shortBid = '10.01';
        f.publish('BINANCE');
      }, 20);
    }
  };
  await f.start({ mode: 'maker', qty: '20', slice: '10', intervalSec: 60 });
  const beforeTick = Date.now();
  const s = await f.tick();
  assert.equal(s.job?.status, 'running', s.job?.message);
  assert.equal(s.job?.done, '10');
  assert.equal(gateCount, 2);
  assert.ok(parallelRefresh, '核仓还在等待时应已开始强刷余量');
  assert.ok(s.job!.nextAt! - beforeTick >= 55_000, '满批后仍应遵守批间 60s intervalSec');
  assert.deepEqual(s.owned, { GATE: '10', BINANCE: '-10', OKX: '0' });
  const analysis = analyzeCrossExHistory(s.job!.lastOrders, []);
  assert.equal(analysis.pairs.length, 2);
  assert.equal(analysis.unmatched.length, 0);
});

test('CrossEx WS 部成撤余核仓慢，补读新盘时推送可用额降为零，绝不按旧余额续挂', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const f = await exchange(t);
  f.flags.gateAsk = '10.10';
  f.flags.shortBid = '10.05';
  let tightened = false;
  f.flags.onMaker = o => f.fill(o, f.orders.length === 1 ? '4' : o.qty);
  f.flags.onIoc = o => {
    f.fill(o, o.qty);
    if (o.qty === '4') setTimeout(() => {
      f.flags.shortBid = '10.01';
      f.publish('BINANCE');
    }, 20);
  };
  f.flags.onCancel = o => {
    f.cancel(o);
    f.hooks.beforeAccount = async () => {
      f.hooks.beforeAccount = async () => {};
      await new Promise<void>(resolve => setImmediate(resolve));
      t.mock.timers.tick(1100);
      f.hooks.onDepthRead = () => {
        f.hooks.onDepthRead = () => {};
        tightened = true;
        f.push('asset', { ...f.asset(), available_balance: '0' });
      };
    };
  };
  await f.start();
  await f.service.tick();
  const s = f.ledger();
  assert.ok(tightened, '必须触发核仓后重新取盘');
  assert.deepEqual(f.orders.map(o => o.qty), ['10', '4']);
  assert.equal(s.job?.status, 'paused', s.job?.message);
  assert.match(s.job?.message ?? '', /保证金不足/);
  assert.deepEqual(s.owned, { GATE: '4', BINANCE: '-4', OKX: '0' });
});

test('CrossEx WS 并行预取的 REST 盘在滞留重试期间过期，核仓后补读再挂', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const f = await exchange(t);
  f.flags.gateAsk = '10.10';
  f.flags.shortBid = '10.05';
  let books = 0;
  f.flags.onMaker = o => f.fill(o, f.orders.length === 1 ? '4' : o.qty);
  f.flags.onIoc = o => {
    f.fill(o, o.qty);
    if (o.qty === '4') setTimeout(() => {
      f.flags.shortBid = '10.01';
      f.publish('BINANCE');
    }, 20);
  };
  f.flags.onCancel = o => {
    f.cancel(o);
    t.mock.timers.tick(1100);
    f.hooks.onDepthRead = () => { books++; };
    f.hooks.openOrders = () => {
      f.hooks.openOrders = active => active;
      return [{ ...o, state: 'OPEN', executed_qty: '0', executed_avg_price: '0' }];
    };
    f.hooks.beforeAccount = async () => {
      f.hooks.beforeAccount = async () => {};
      await new Promise<void>(resolve => setImmediate(resolve));
      t.mock.timers.tick(6100);
      f.flags.shortBid = '9.99';
    };
  };
  await f.start();
  await f.service.tick();
  const s = f.ledger();
  assert.equal(s.job?.status, 'completed', s.job?.message);
  assert.equal(s.job?.done, '10');
  assert.ok(books >= 2);
  assert.deepEqual(f.orders.filter(o => o.exchange_type === 'GATE').map(o => o.price), ['10.048', '9.989']);
});

test('CrossEx WS hedge takes strict priority over voluntary chase when fill and favorable tick arrive together', async t => {
  const f = await exchange(t);
  f.flags.gateAsk = '10.10';
  f.flags.shortBid = '10.02';
  f.flags.shortAsk = '10.03';
  const events: string[] = [];
  let gateCount = 0;
  f.hooks.onCancelSend = () => events.push('cancel');
  f.hooks.onPlaceSend = p => { if (p.time_in_force === 'IOC') events.push('hedge-' + p.qty); };
  f.flags.onMaker = o => {
    gateCount++;
    if (gateCount === 1) {
      f.push('order', o);
      setTimeout(() => {
        f.flags.shortBid = '10.06';
        f.publish('BINANCE');
        f.fill(o, '4');
      }, 320);
    } else {
      assert.equal(o.qty, '6');
      f.fill(o, '6');
    }
  };
  await f.start({ mode: 'maker', qty: '10', slice: '10', intervalSec: 60 });
  const s = await f.tick();
  assert.equal(s.job?.status, 'completed', s.job?.message);
  assert.equal(events[0], 'hedge-4', '对冲必须严格早于主动追价撤单: ' + JSON.stringify(events));
});

for (const risk of ['available', 'leverage'] as const) {
  test(`CrossEx WS cross-sub-order ${risk} limit blocks repost even on 0-fill base reuse`, async t => {
    const f = await exchange(t);
    f.flags.gateAsk = '10.10';
    f.flags.shortBid = '10.05';
    f.flags.onMaker = o => {
      f.push('order', o);
      setTimeout(() => {
        if (risk === 'available') {
          f.flags.asset = '0';
          f.flags.margin = '0';
          f.push('asset', { ...f.asset(), available_balance: '0' });
        } else {
          f.push('position', { ...f.position('GATE'), max_leverage: '1' });
        }
      }, 20);
    };
    await f.start({ mode: 'maker', qty: '10', slice: '10', intervalSec: 60 });
    const s = await f.tick();
    assert.equal(s.job?.status, 'paused', s.job?.message);
    assert.equal(f.flags.cancels, 1);
    assert.equal(f.orders.length, 1, '风控触发撤单后不得续挂第 2 单');
    assert.deepEqual(s.owned, { GATE: '0', BINANCE: '0', OKX: '0' });
  });
}

test('CrossEx WS cross-sub-order cancel-fill race hedges before repost, tolerates late duplicate, and rejects contradiction', async t => {
  // 1. 撤单竞态成交 4 股 + 对冲结清后重挂 6 股，期间收到第 1 单迟到合法 CANCELLED 副本不误报
  {
    const f = await exchange(t);
    f.flags.gateAsk = '10.10';
    f.flags.shortBid = '10.05';
    let gateCount = 0;
    let firstFinal: Row | undefined;
    f.flags.onCancel = o => {
      f.fill(o, '4');
      o.state = 'CANCELLED';
      o.update_time = String(Date.now());
      firstFinal = { ...o };
      f.push('order', o);
    };
    f.flags.onMaker = o => {
      gateCount++;
      if (gateCount === 1) {
        f.push('order', o);
        setTimeout(() => {
          f.flags.shortBid = '10.01';
          f.publish('BINANCE');
        }, 20);
      } else {
        assert.equal(o.qty, '6');
        assert.equal(f.orders.filter(x => x.time_in_force === 'IOC' && x.state === 'FILLED').length, 1, '第 1 单对冲必须先结清再重挂第 2 单');
        f.push('order', firstFinal!);
        f.fill(o, '6');
      }
    };
    await f.start({ mode: 'maker', qty: '10', slice: '10', intervalSec: 60 });
    const s = await f.tick();
    assert.equal(s.job?.status, 'completed', s.job?.message);
    assert.equal(gateCount, 2);
    assert.deepEqual(s.owned, { GATE: '10', BINANCE: '-10', OKX: '0' });
  }
  // 2. 第 1 单 0 成交撤单后，第 2 单挂单期间收到第 1 单矛盾成交帧 -> review
  {
    const f = await exchange(t);
    f.flags.gateAsk = '10.10';
    f.flags.shortBid = '10.05';
    let gateCount = 0;
    f.flags.onMaker = o => {
      gateCount++;
      if (gateCount === 1) {
        f.push('order', o);
        setTimeout(() => {
          f.flags.shortBid = '10.01';
          f.publish('BINANCE');
        }, 20);
      } else {
        f.push('order', o);
        setTimeout(() => {
          f.push('order', { ...f.orders[0], state: 'FILLED', executed_qty: '10', executed_avg_price: f.orders[0].price, update_time: String(Date.now()) });
        }, 20);
      }
    };
    await f.start({ mode: 'maker', qty: '10', slice: '10', intervalSec: 60 });
    const s = await f.tick();
    assert.equal(s.job?.status, 'review', s.job?.message);
    assert.equal(gateCount, 2);
  }
});

test('CrossEx WS waitForRequote recovers when depth returns and vetoes immediately on external position', async t => {
  // 1. 深度暂薄进入 waitForRequote，WS 恢复深度后自动重挂并成交
  {
    const f = await exchange(t);
    f.flags.gateAsk = '10.10';
    f.flags.shortBid = '10.05';
    let gateCount = 0;
    f.flags.onMaker = o => {
      gateCount++;
      if (gateCount === 1) {
        f.push('order', o);
        setTimeout(() => {
          f.flags.depth = '2';
          f.publish('BINANCE');
          setTimeout(() => {
            f.flags.depth = '1000';
            f.publish('BINANCE');
          }, 120);
        }, 20);
      } else {
        f.fill(o, o.qty);
      }
    };
    await f.start({ mode: 'maker', qty: '10', slice: '10', intervalSec: 60 });
    const s = await f.tick();
    assert.equal(s.job?.status, 'completed', s.job?.message);
    assert.equal(gateCount, 2);
  }
  // 2. waitForRequote 期间出现第三腿外部仓位 -> 立即阻断重挂并转 review
  {
    const f = await exchange(t);
    f.flags.gateAsk = '10.10';
    f.flags.shortBid = '10.05';
    let gateCount = 0;
    f.flags.onMaker = o => {
      gateCount++;
      f.push('order', o);
      setTimeout(() => {
        f.flags.depth = '2';
        f.publish('BINANCE');
        setTimeout(() => {
          f.qty.OKX = '-3';
          f.push('position', { ...f.position('OKX'), position_qty: '-3', position_value: '30' });
        }, 80);
      }, 20);
    };
    await f.start({ mode: 'maker', qty: '10', slice: '10', intervalSec: 60 });
    const s = await f.tick();
    assert.equal(s.job?.status, 'review', s.job?.message);
    assert.equal(gateCount, 1);
  }
});

test('CrossEx WS Gate POC 明确触价后等待满 5 秒，原号复核、查仓和新报价后只对冲一次', async t => {
  const f = await exchange(t);
  let fourthAt = 0, fifthAt = 0, restStart = 0;
  f.flags.onMaker = o => {
    if (f.orders.length <= 4) {
      Object.assign(o, { state: 'REJECT', reason: 'label: ORDER_POC_IMMEDIATE, message: order price 9.999 while counter price 9.999' });
      f.push('order', o);
      if (f.orders.length === 4) {
        fourthAt = performance.now();
        restStart = f.rest.length;
        f.flags.shortBid = '9.97';
      }
    } else {
      fifthAt = performance.now();
      f.fill(o, o.qty);
    }
  };
  await f.start();
  const s = await f.tick();
  assert.equal(s.job?.status, 'completed', s.job?.message);
  assert.ok(fourthAt > 0 && fifthAt - fourthAt >= 4990);
  assert.equal(s.job?.done, '10');
  assert.deepEqual(f.orders.map(o => o.time_in_force), ['POC', 'POC', 'POC', 'POC', 'POC', 'IOC']);
  assert.ok(Number(f.orders[4].price) < Number(f.orders[3].price));
  const reads = f.rest.slice(restStart);
  const detail = 'GET orders/' + f.orders[3].order_id;
  assert.equal(reads.filter(r => r === detail).length, 2);
  const after = reads.slice(reads.lastIndexOf(detail) + 1);
  assert.ok(after.includes('GET positions') && after.includes('GET open_orders') && after.includes('GET rule/open_capacity'));
});

for (const leg of ['POC', 'IOC']) test('CrossEx WS 断线前 ' + leg + ' 已报 FAIL，REST 不得用相反终态放行续单', async t => {
  const f = await exchange(t);
  const failed = (o: Row) => {
    f.push('order', { ...o, state: 'FAIL', reason: 'TRADE_INSUFFICIENT_AVAILABLE_MARGIN_ERROR' });
    f.ws.close(1006);
    if (leg === 'POC') o.state = 'CANCELLED';
    else f.fill(o, o.qty);
  };
  if (leg === 'POC') f.flags.onMaker = o => { if (f.flags.login === 1) failed(o); else f.fill(o, o.qty); };
  else f.flags.onIoc = failed;
  await f.start({ qty: '20', slice: '10' });
  const s = await f.tick();
  assert.equal(s.job?.status, 'review', s.job?.message);
  assert.equal(leg === 'POC' ? s.pendingConflict : s.iocConflict, true);
  assert.equal((leg === 'POC' ? s.job.pending : s.job.ioc)?.text, f.orders.at(-1)!.text);
  assert.equal(f.flags.login, 1);
  assert.equal(f.orders.length, leg === 'POC' ? 1 : 2);
});

test('CrossEx WS 触价和风控拒单证据相互矛盾时保留原号，不重挂', async t => {
  for (const wsFirst of [true, false]) {
    const f = await exchange(t);
    f.flags.onMaker = o => {
      const post = 'label: ORDER_POC_IMMEDIATE, message: order price 9.999 while counter price 9.999';
      const risk = 'TRADE_INSUFFICIENT_AVAILABLE_MARGIN_ERROR';
      o.state = 'REJECT';
      o.reason = wsFirst ? risk : post;
      f.push('order', { ...o, reason: wsFirst ? post : risk });
    };
    await f.start();
    const s = await f.tick();
    assert.equal(s.job?.status, 'review', s.job?.message);
    assert.equal(s.job.pending?.text, f.orders[0].text);
    assert.equal(s.pendingConflict, true);
    assert.equal(f.dispatched.length, 1);
  }
});

test('CrossEx WS entry Post-Only bounce retries up to 3 times, pauses on 4th, and pauses immediately after 2s', async t => {
  // 1. 连续 3 次入场触价撤单后第 4 次成功成交
  {
    const f = await exchange(t);
    let gateCount = 0;
    f.flags.onMaker = o => {
      gateCount++;
      if (gateCount <= 3) setTimeout(() => f.cancel(o), 5);
      else f.fill(o, o.qty);
    };
    await f.start({ mode: 'maker', qty: '10', slice: '10', intervalSec: 60 });
    const s = await f.tick();
    assert.equal(s.job?.status, 'completed', s.job?.message);
    assert.equal(gateCount, 4);
  }
  // 2. 连续 4 次入场触价撤单 -> paused（不进入 review）
  {
    const f = await exchange(t);
    let gateCount = 0;
    f.flags.onMaker = o => {
      gateCount++;
      setTimeout(() => f.cancel(o), 5);
    };
    await f.start({ mode: 'maker', qty: '10', slice: '10', intervalSec: 60 });
    const s = await f.tick();
    assert.equal(s.job?.status, 'paused', s.job?.message);
    assert.match(s.job!.message, /连续触价撤单/);
    assert.equal(gateCount, 4);
  }
  // 3. 挂单驻留超过 2s 后被外部撤销 -> 首撤立即 paused，不视作入场反弹重试
  {
    t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
    const f = await exchange(t);
    let gateCount = 0;
    f.flags.onMaker = o => {
      gateCount++;
      f.push('order', o);
      setTimeout(() => {
        t.mock.timers.tick(2500);
        f.cancel(o);
      }, 20);
    };
    await f.start({ mode: 'maker', qty: '10', slice: '10', intervalSec: 60 });
    const s = await f.tick();
    assert.equal(s.job?.status, 'paused', s.job?.message);
    assert.match(s.job!.message, /提前结束/);
    assert.equal(gateCount, 1);
  }
});

test('CrossEx WS concurrent pause interrupts waitForRequote immediately without waiting 15s', async t => {
  const f = await exchange(t);
  f.flags.gateAsk = '10.10';
  f.flags.shortBid = '10.05';
  const jobId = await f.start({ mode: 'maker', qty: '10', slice: '10', intervalSec: 60 });
  f.flags.onMaker = o => {
    f.push('order', o);
    setTimeout(() => {
      f.flags.depth = '2';
      f.publish('BINANCE');
      setTimeout(() => { void f.pause(jobId); }, 80);
    }, 20);
  };
  const started = performance.now();
  const s = await f.tick();
  assert.equal(s.job?.status, 'paused', s.job?.message);
  assert.equal(f.orders.length, 1);
  assert.ok(performance.now() - started < 2000, 'pause 必须立即打断 15s waitForRequote');
});

test('CrossEx WS per-sub-order L205 quota reserves, releases on cancel/fill, and pauses cleanly on refusal', async t => {
  // 1. 两次子单各自独立预留与释放
  {
    let reserves = 0, releases = 0, gateCount = 0;
    const f = await exchange(t, undefined, {
      checkL205: input => {
        if (!input.reserve) return;
        reserves++;
        return () => { releases++; };
      },
    });
    f.flags.gateAsk = '10.10';
    f.flags.shortBid = '10.05';
    f.flags.onMaker = o => {
      gateCount++;
      if (gateCount === 1) {
        f.push('order', o);
        setTimeout(() => {
          f.flags.shortBid = '10.01';
          f.publish('BINANCE');
        }, 20);
      } else {
        f.fill(o, o.qty);
      }
    };
    await f.start({ mode: 'maker', qty: '10', slice: '10', intervalSec: 60 });
    const s = await f.tick();
    assert.equal(s.job?.status, 'completed', s.job?.message);
    assert.equal(reserves, 2);
    assert.equal(releases, 2);
  }
  // 2. 第 2 子单被 L205 拒放 -> 平滑暂停（不转 review）
  {
    let reserves = 0, releases = 0;
    const f = await exchange(t, undefined, {
      checkL205: input => {
        if (!input.reserve) return;
        reserves++;
        if (reserves === 2) throw conflict('同账户开仓配额已占满');
        return () => { releases++; };
      },
    });
    f.flags.gateAsk = '10.10';
    f.flags.shortBid = '10.05';
    f.flags.onMaker = o => {
      f.push('order', o);
      setTimeout(() => {
        f.flags.shortBid = '10.01';
        f.publish('BINANCE');
      }, 20);
    };
    await f.start({ mode: 'maker', qty: '10', slice: '10', intervalSec: 60 });
    const s = await f.tick();
    assert.equal(s.job?.status, 'paused', s.job?.message);
    assert.match(s.job!.message, /配额已占满/);
    assert.equal(reserves, 2);
    assert.equal(releases, 1);
    assert.equal(f.orders.length, 1);
  }
});

test('CrossEx WS sub-order gap crash recovery (inBatch=true, pending=null) reconciles to paused without auto-placing', async t => {
  const f = await exchange(t);
  await f.start({ mode: 'maker', qty: '10', slice: '10', intervalSec: 60 });
  f.mutateLedger(l => {
    l.inBatch = true;
    l.job!.pending = null;
    l.job!.ioc = null;
  });
  f.restart();
  const s = await f.tick();
  assert.equal(s.job?.status, 'paused', s.job?.message);
  assert.equal(f.ledger().inBatch, false);
  assert.equal(f.orders.length, 0);
});

test('KORU 分批开仓部分成交后临发换盘超过三次仍在原批内恢复，不重复对冲', async t => {
  let holds = 0, checks = 0;
  const f = await exchange(t, undefined, { checkL205(input) {
    if (!input.reserve) return;
    holds++;
    checks++;
    if (checks >= 2 && checks <= 5) f.publish('BINANCE');
    return () => { holds--; };
  } });
  f.flags.gateAsk = '10.10';
  f.flags.shortBid = '10.05';
  let first = true;
  f.flags.onMaker = o => {
    if (!first) return f.fill(o, o.qty);
    first = false;
    f.fill(o, '4');
    setTimeout(() => { f.flags.shortBid = '10.01'; f.publish('BINANCE'); }, 40);
  };
  await f.start({ qty: '20' });
  await f.service.tick();
  const state = f.ledger();
  assert.equal(state.job!.status, 'running', state.job!.message);
  assert.equal(state.job!.done, '10');
  assert.equal(holds, 0);
  assert.equal(checks, 6);
  assert.deepEqual(f.orders.map(o => o.qty), ['10', '4', '6', '6']);
});

test('CrossEx WS sub-order pre-send book tick seamlessly reprices in-batch and genuine WS rejection pauses cleanly', async t => {
  // 1. 续单临发前公网盘口更新（prices.guard 触发）：自动按最新盘口重算并继续批内重挂，不暂停不进 review
  {
    let l205Calls = 0;
    let fRef: Awaited<ReturnType<typeof exchange>> | undefined;
    const f = await exchange(t, undefined, {
      checkL205: input => {
        if (!input.reserve) return;
        l205Calls++;
        // 子单 #2 刚算完价准备发单时插入一帧公网盘口更新，触发 nextGuard 临发盘口变化
        if (l205Calls === 2 && fRef) {
          fRef.flags.shortBid = '10.04';
          fRef.publish('BINANCE');
        }
        return () => {};
      },
    });
    fRef = f;
    f.flags.gateAsk = '10.10';
    f.flags.shortBid = '10.05';
    let gateCount = 0;
    f.flags.onMaker = o => {
      gateCount++;
      if (gateCount === 1) {
        f.push('order', o);
        setTimeout(() => {
          f.flags.shortBid = '10.01';
          f.publish('BINANCE');
        }, 30);
      } else {
        f.fill(o, o.qty);
      }
    };
    await f.start({ mode: 'maker', qty: '10', slice: '10', intervalSec: 60 });
    const s = await f.tick();
    assert.equal(s.job?.status, 'completed', s.job?.message);
    assert.equal(gateCount, 2);
    assert.equal(l205Calls, 3);
    const gateOrders = f.orders.filter(o => o.exchange_type === 'GATE');
    assert.equal(gateOrders.length, 2);
    assert.ok(Number(gateOrders[1].price) > 10.01, 'sub-order #2 should reprice to 10.04-based target');
  }
  // 2. 子单 #1 部分成交并对冲完成后，子单 #2 收到交易所明确 WS 拒单（100002）：双腿齐平且未发单，应干净进入 paused 而非 review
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
          f.flags.shortBid = '10.01';
          f.publish('BINANCE');
          // 下一次 Gate POC place_order 返回明确拒单（不影响对冲 IOC）
          f.flags.denied = 'POC';
        }, 40);
      }
    };
    await f.start({ mode: 'maker', qty: '10', slice: '10', intervalSec: 60 });
    const s = await f.tick();
    assert.equal(s.job?.status, 'paused', s.job?.message);
    assert.equal(f.ledger().inBatch, false);
    assert.equal(s.job?.done, '4');
    assert.equal(f.qty.GATE, '4');
    assert.equal(f.qty.BINANCE, '-4');
  }
});

test('CrossEx WS tight margin 0-2s deducts unfrozen Gate orderIM: 0ms risk cancel on mark jump & chase downgrade to hold', async t => {
  // 1. 路径 A：挂单前 available=21.5（扣掉 Gate orderIM≈10.15 后真实剩余≈11.35）；0-2s 内空腿 mark 跳至 10.8 需≈18.9，
  //    处于 (11.35, 21.5) 区间：若不扣冻结 IM 会误判 hold；修正后必须 0ms 立即撤单并暂停
  {
    const f = await exchange(t);
    f.flags.margin = '21.5';
    f.flags.asset = '21.5';
    f.flags.gateAsk = '10.10';
    f.flags.shortBid = '10.01';
    let jumpAt = 0, cancelAt = 0;
    f.hooks.onCancelSend = at => { if (jumpAt && !cancelAt) cancelAt = at; };
    f.flags.onMaker = o => {
      f.push('order', o);
      setTimeout(() => {
        jumpAt = performance.now();
        f.prices.push({ event: 'update', channel: 'mark_price', time_ms: Date.now(), result: { s: symbol('BINANCE'), mp: '10.8' } });
      }, 20);
    };
    await f.start({ mode: 'maker', qty: '10', slice: '10', spreadBps: '10', slippageBps: '5', intervalSec: 60 });
    const s = await f.tick();
    assert.equal(s.job?.status, 'paused', s.job?.message);
    assert.ok(cancelAt > 0 && cancelAt - jumpAt < 150, `expected 0ms risk cancel, got ${cancelAt - jumpAt}ms`);
    assert.equal(f.flags.cancels, 1);
  }
  // 2. 路径 B：available=21.0（扣掉 orderIM≈10.15 后≈10.85），t=320ms 空腿买一抬至 10.20 使追价增量需求≈12.43 ∈ (10.85, 21.0)；
  //    必须安全降级为 hold 不撤安全挂单，并在随后成交完成
  {
    const f = await exchange(t);
    f.flags.margin = '21.0';
    f.flags.asset = '21.0';
    f.flags.gateAsk = '10.30';
    f.flags.shortBid = '10.01';
    f.flags.onMaker = o => {
      f.push('order', o);
      setTimeout(() => {
        f.flags.shortBid = '10.20';
        f.publish('BINANCE');
      }, 320);
      setTimeout(() => {
        assert.equal(f.flags.cancels, 0, 'tight-margin chase should downgrade to hold instead of cancelling');
        f.fill(o, o.qty);
      }, 600);
    };
    await f.start({ mode: 'maker', qty: '10', slice: '10', spreadBps: '10', slippageBps: '5', intervalSec: 60 });
    const s = await f.tick();
    assert.equal(s.job?.status, 'completed', s.job?.message);
    assert.equal(f.flags.cancels, 0);
    assert.equal(f.orders.filter(o => o.exchange_type === 'GATE').length, 1);
  }
});

test('CrossEx WS high-frequency public WS pushes do not short-circuit sleepBatch 250ms repost throttle', async t => {
  const f = await exchange(t);
  f.flags.gateAsk = '10.10';
  f.flags.shortBid = '10.05';
  const gateSendTimes: number[] = [];
  f.hooks.onPlaceSend = (payload, at) => {
    if (payload.symbol.startsWith('GATE_')) gateSendTimes.push(at);
  };
  let flood: ReturnType<typeof setInterval> | undefined;
  t.after(() => { if (flood) clearInterval(flood); });
  let gateCount = 0;
  f.flags.onMaker = o => {
    gateCount++;
    if (gateCount === 1) {
      f.push('order', o);
      setTimeout(() => {
        f.flags.shortBid = '10.01';
        f.publish('BINANCE');
        // 撤单后持续每 15ms 推送公网盘口，验证 sleepBatch 不会被行情帧提前唤醒
        flood = setInterval(() => { f.publish('BINANCE'); f.publish('GATE'); }, 15);
      }, 20);
    } else {
      if (flood) { clearInterval(flood); flood = undefined; }
      f.fill(o, o.qty);
    }
  };
  await f.start({ mode: 'maker', qty: '10', slice: '10', intervalSec: 60 });
  const s = await f.tick();
  assert.equal(s.job?.status, 'completed', s.job?.message);
  assert.equal(gateSendTimes.length, 2);
  assert.ok(gateSendTimes[1] - gateSendTimes[0] >= 220, `repost gap was ${gateSendTimes[1] - gateSendTimes[0]}ms (<250ms throttle)`);
});

test('CrossEx WS spread-or-depth withdraws in 0ms even when needsProtection is true', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const f = await exchange(t);
  f.flags.gateAsk = '10.10';
  f.flags.shortBid = '10.05';
  let dropAt = 0, cancelAt = 0;
  f.hooks.onCancelSend = at => { if (dropAt && !cancelAt) cancelAt = at; };
  f.flags.onMaker = o => {
    f.push('order', o);
    setTimeout(() => {
      // 推进时间超过 2500ms 使 needsProtection(plan) 为 true，并拉长后续 REST 账户读取确保撤单未等 REST
      t.mock.timers.tick(2600);
      f.hooks.beforeAccount = () => delay(250);
      f.flags.depth = '0.1';
      dropAt = performance.now();
      f.publish('GATE');
      f.publish('BINANCE');
      setTimeout(() => {
        f.flags.depth = '10000';
        f.publish('BINANCE');
      }, 120);
    }, 20);
  };
  let filled = false;
  const origOnMaker = f.flags.onMaker;
  f.flags.onMaker = o => {
    if (!filled && f.orders.filter(x => x.exchange_type === 'GATE').length === 1) origOnMaker(o);
    else { filled = true; f.fill(o, o.qty); }
  };
  await f.start({ mode: 'maker', qty: '10', slice: '10', intervalSec: 60 });
  const s = await f.tick();
  assert.equal(s.job?.status, 'completed', s.job?.message);
  assert.ok(cancelAt > 0 && cancelAt - dropAt < 80, `expected 0ms depth withdraw, got ${cancelAt - dropAt}ms`);
});

test('CrossEx WS waitForRequote throttles REST fallback on single-leg WS flood and exits fast on streamDisabled', async t => {
  // 1. 单腿高频推送 + 另一腿超过 750ms 未推：waitForRequote 不得产生 REST 风暴，盘口恢复后正常完成
  {
    t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
    const f = await exchange(t);
    f.flags.gateAsk = '10.10';
    f.flags.shortBid = '10.05';
    let restDuringWait = 0;
    let counting = false;
    let gateCount = 0;
    let flood: ReturnType<typeof setInterval> | undefined;
    t.after(() => { if (flood) clearInterval(flood); });
    f.flags.onMaker = o => {
      gateCount++;
      if (gateCount === 1) {
        f.push('order', o);
        setTimeout(() => {
          f.flags.depth = '0.1';
          f.publish('BINANCE');
          // 推进 850ms 让 GATE snapshot 超过 750ms 阈值，同时高频推送 BINANCE（每 20ms 一帧，共 ~12 帧）
          setTimeout(() => {
            t.mock.timers.tick(850);
            const startRest = f.rest.length;
            counting = true;
            let ticks = 0;
            flood = setInterval(() => {
              ticks++;
              f.publish('BINANCE');
              if (ticks >= 10) {
                clearInterval(flood!);
                flood = undefined;
                if (counting) { restDuringWait = f.rest.length - startRest; counting = false; }
                f.flags.depth = '10000';
                f.publish('GATE');
                f.publish('BINANCE');
              }
            }, 20);
          }, 300);
        }, 20);
      } else {
        f.fill(o, o.qty);
      }
    };
    await f.start({ mode: 'maker', qty: '10', slice: '10', intervalSec: 60 });
    const s = await f.tick();
    assert.equal(s.job?.status, 'completed', s.job?.message);
    assert.ok(restDuringWait <= 6, `expected bounded REST calls during single-leg flood, got ${restDuringWait}`);
  }
  // 2. waitForRequote 期间私有流遇到非冲突解析失败（streamDisabled=true，socket 未断）：应立即退出暂停，不等 15s
  {
    const f = await exchange(t);
    f.flags.gateAsk = '10.10';
    f.flags.shortBid = '10.05';
    let disabledAt = 0;
    f.flags.onMaker = o => {
      f.push('order', o);
      setTimeout(() => {
        f.flags.depth = '0.1';
        f.publish('BINANCE');
        setTimeout(() => {
          disabledAt = performance.now();
          // 非冲突私有仓位畸形帧触发 position() 结构校验失败 -> invalidate(true) 置 streamDisabled=true 但不触发 lost()
          f.ws.push({ channel: 'position', event: 'subscribe', time_ms: Date.now(), payload: { ...f.position('BINANCE'), position_id: 'bad' } });
        }, 320);
      }, 20);
    };
    await f.start({ mode: 'maker', qty: '10', slice: '10', intervalSec: 60 });
    const s = await f.tick();
    const exitMs = performance.now() - disabledAt;
    assert.equal(s.job?.status, 'paused', s.job?.message);
    assert.ok(disabledAt > 0 && exitMs < 1000, `expected fast exit on streamDisabled, took ${exitMs}ms`);
  }
});

test('CrossEx WS nextGuard account snapshot expiry reprices cleanly instead of review', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  let l205Calls = 0;
  let fRef: Awaited<ReturnType<typeof exchange>> | undefined;
  const f = await exchange(t, undefined, {
    checkL205: input => {
      if (!input.reserve) return;
      l205Calls++;
      // 子单 #2 临发前推进时钟 6500ms 使 readyAccount.at 过期（无持仓冲突）
      if (l205Calls === 2 && fRef) {
        t.mock.timers.tick(6500);
        fRef.publish('GATE');
        fRef.publish('BINANCE');
      }
      return () => {};
    },
  });
  fRef = f;
  f.flags.gateAsk = '10.10';
  f.flags.shortBid = '10.05';
  let gateCount = 0;
  f.flags.onMaker = o => {
    gateCount++;
    if (gateCount === 1) {
      f.push('order', o);
      setTimeout(() => {
        f.flags.shortBid = '10.01';
        f.publish('BINANCE');
      }, 20);
    } else {
      f.fill(o, o.qty);
    }
  };
  await f.start({ mode: 'maker', qty: '10', slice: '10', intervalSec: 60 });
  const s = await f.tick();
  assert.notEqual(s.job?.status, 'review', s.job?.message);
  assert.equal(s.job?.status, 'completed', s.job?.message);
  assert.equal(gateCount, 2);
});

test('CrossEx WS in-batch auto-chasing covers OKX IOC short leg and close-direction chasing', async t => {
  // 1. OKX 限价 IOC 空腿：部分成交对冲后有利追价并完成剩余量
  {
    const f = await exchange(t);
    f.flags.gateAsk = '10.10';
    f.flags.shortBid = '10.01';
    let gateCount = 0;
    f.flags.onMaker = o => {
      gateCount++;
      if (gateCount === 1) {
        f.fill(o, '4');
        setTimeout(() => {
          f.flags.shortBid = '10.06';
          f.publish('OKX');
        }, 340);
      } else {
        f.fill(o, o.qty);
      }
    };
    await f.start({ mode: 'maker', short: 'OKX', qty: '10', slice: '10', intervalSec: 60 });
    const s = await f.tick();
    assert.equal(s.job?.status, 'completed', s.job?.message);
    assert.equal(gateCount, 2);
    const gateOrders = f.orders.filter(o => o.exchange_type === 'GATE');
    assert.equal(gateOrders[1].qty, '6');
    assert.ok(Number(gateOrders[1].price) > Number(gateOrders[0].price));
    assert.deepEqual(s.owned, { GATE: '10', BINANCE: '0', OKX: '-10' });
  }
  // 2. 平仓方向（action: close）：先建 10 股对冲仓，再平仓批内不利 0ms 撤单 + 有利追价 + 部分成交续追平齐
  {
    const f = await exchange(t);
    await f.start({ mode: 'maker', action: 'open', qty: '10', slice: '10', intervalSec: 60 });
    const opened = await f.tick();
    assert.equal(opened.job?.status, 'completed', opened.job?.message);
    assert.deepEqual(opened.owned, { GATE: '10', BINANCE: '-10', OKX: '0' });

    f.flags.gateBid = '9.90';
    f.flags.gateAsk = '9.91';
    f.flags.shortBid = '9.98';
    f.flags.shortAsk = '10.00';
    let closeGateCount = 0;
    f.flags.onMaker = o => {
      closeGateCount++;
      if (closeGateCount === 1) {
        f.push('order', o);
        // 平仓不利方向：空腿卖一上涨 -> 0ms 立即撤单
        setTimeout(() => {
          f.flags.shortBid = '10.03';
          f.flags.shortAsk = '10.05';
          f.publish('BINANCE');
        }, 20);
      } else if (closeGateCount === 2) {
        f.fill(o, '4');
        // 平仓有利方向：空腿卖一下跌 -> 过 300ms 驻留后追价下移卖单
        setTimeout(() => {
          f.flags.shortBid = '9.94';
          f.flags.shortAsk = '9.96';
          f.publish('BINANCE');
        }, 340);
      } else {
        f.fill(o, o.qty);
      }
    };
    await f.start({ mode: 'maker', action: 'close', qty: '10', slice: '10', intervalSec: 60 });
    const closed = await f.tick();
    assert.equal(closed.job?.status, 'completed', closed.job?.message);
    assert.equal(closeGateCount, 3);
    const closeGates = f.orders.filter(o => o.exchange_type === 'GATE' && o.side === 'SELL');
    assert.equal(closeGates.length, 3);
    assert.ok(Number(closeGates[1].price) > Number(closeGates[0].price), 'adverse repost should move sell price higher');
    assert.ok(Number(closeGates[2].price) < Number(closeGates[1].price), 'favorable close chase should move sell price lower');
    assert.equal(closeGates[2].qty, '6');
    assert.deepEqual(closed.owned, { GATE: '0', BINANCE: '0', OKX: '0' });
  }
});

if (process.env.CROSSEX_WS_BENCH === '1') test('CrossEx WS auto-chasing adverse cancel & repost latency benchmark', async t => {
  const cancelLatencies: number[] = [], repostLatencies: number[] = [];
  const f = await exchange(t);
  f.flags.gateAsk = '10.10';
  f.flags.shortBid = '10.05';
  let adverseAt = 0, cancelDoneAt = 0;
  f.hooks.onCancelSend = at => {
    if (adverseAt) { cancelLatencies.push(at - adverseAt); adverseAt = 0; }
  };
  f.hooks.onPlaceSend = (payload, at) => {
    if (payload.symbol.startsWith('GATE_') && cancelDoneAt) {
      repostLatencies.push(at - cancelDoneAt);
      cancelDoneAt = 0;
    }
  };
  for (let i = 0; i < 8; i++) {
    f.flags.shortBid = '10.05';
    let gateCount = 0;
    f.flags.onCancel = o => {
      f.cancel(o);
      cancelDoneAt = performance.now();
    };
    f.flags.onMaker = o => {
      gateCount++;
      if (gateCount === 1) {
        f.push('order', o);
        // 驻留 260ms 绕过 250ms 重挂最小间隔，测量纯撤单确认到新单发出的延迟。
        setTimeout(() => {
          f.flags.shortBid = '10.01';
          adverseAt = performance.now();
          f.publish('BINANCE');
        }, 260);
      } else {
        f.fill(o, o.qty);
      }
    };
    await f.start({ mode: i % 2 === 0 ? 'maker' : 'rpi', qty: '10', slice: '10', intervalSec: 60 });
    const s = await f.tick();
    assert.equal(s.job?.status, 'completed', s.job?.message);
  }
  const pct = (arr: number[], p: number) => {
    const s = [...arr].sort((a, b) => a - b);
    return s[Math.ceil(p * s.length) - 1];
  };
  assert.equal(cancelLatencies.length, 8);
  assert.equal(repostLatencies.length, 8);
  t.diagnostic('auto-chase benchmark ms: ' + JSON.stringify({
    cancelP50: pct(cancelLatencies, 0.5).toFixed(2),
    cancelP95: pct(cancelLatencies, 0.95).toFixed(2),
    repostP50: pct(repostLatencies, 0.5).toFixed(2),
    repostP95: pct(repostLatencies, 0.95).toFixed(2),
  }));
  assert.ok(pct(cancelLatencies, 0.95) < 50, 'adverse cancel P95 exceeded 50ms');
  assert.ok(pct(repostLatencies, 0.95) < 100, 'repost P95 exceeded 100ms');
});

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

test('CrossEx 跨批迟到帧缺乏来源时间、身份、成交区间证明或收紧档位时不能放行对冲', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  for (const kind of ['missing-time', 'equal-time', 'newer', 'id', 'outside', 'invalid', 'limit'] as const) {
    const f = await exchange(t);
    await f.start({ mode: 'rpi', qty: '40', slice: '10' });
    for (let i = 1; i <= 2; i++) {
      assert.equal((await f.tick()).job?.done, String(i * 10));
      t.mock.timers.tick(1100);
      f.publish('GATE');
      f.publish('BINANCE');
    }
    const at = Date.now() - 1100;
    if (kind === 'missing-time' || kind === 'equal-time') {
      f.hooks.restPosition = p => ({ ...p, update_time: kind === 'missing-time' ? '' : String(at) });
    }
    f.flags.skipPosition = true;
    f.flags.onMaker = o => {
      f.fill(o, o.qty);
      const p = f.position('BINANCE');
      f.push('position', { ...p, position_qty: kind === 'outside' ? '-10' : '-15', position_value: kind === 'outside' ? '100' : '150',
        position_id: kind === 'id' ? '987' : p.position_id, update_time: String(at + (kind === 'newer' ? 1 : 0)),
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

for (const leg of ['GATE', 'BINANCE'] as const) {
  for (const kind of ['network', 'auth', 'kill', 'interrupted', 'persistent', 'fallback-risk'] as const) {
    if (kind === 'fallback-risk' && leg !== 'GATE') continue;
    test('KORU 原号读取复查 ' + leg + ' ' + kind, { timeout: 8000 }, async t => {
      t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
      const f = await exchange(t, undefined, { pause: async () => { await new Promise<void>(r => setImmediate(r)); } });
      const gate = leg === 'GATE', targetIndex = gate ? 0 : 1;
      await f.start({ qty: '20' });
      const events: string[] = [];
      let bound: string | null | undefined;
      let attempts = 0;
      // Gate accepts the first maker without sending an OPEN. For the other
      // leg only a trade arrives, never an IOC terminal acknowledgement.
      if (gate) f.flags.onMaker = row => {
        if (row !== f.orders[0]) { events.push('repost'); f.fill(row, row.qty); }
      };
      else f.flags.skipPush = 'IOC';
      f.flags.onCancel = row => { events.push('cancel'); f.cancel(row); };
      f.hooks.onLookup = row => {
        const state = f.ledger();
        if (!state.job?.pending && !state.job?.ioc) {
          events.push('check-' + row.exchange_type);
          if (row !== f.orders[targetIndex]) return;
          if (kind === 'kill') f.service.preemptInFlight();
          if (kind === 'interrupted') throw new Error('private-test-data');
          return;
        }
        if (row !== f.orders[targetIndex]) return;
        attempts++;
        events.push(row.state);
        if (attempts === 1) bound = gate ? state.pendingId : state.iocEvidence?.pendingId;
        if (kind === 'fallback-risk' && attempts === 2) {
          f.hooks.restAssets = row => {
            events.push('debt');
            f.hooks.restAssets = r => [r];
            return [{ ...row, liability: '0.123456789' }];
          };
        } else if (attempts > 1 && kind !== 'persistent') return;
        if (kind === 'auth') {
          f.hooks.detailResponse = () => {
            f.hooks.detailResponse = undefined;
            return Response.json({ message: 'private-test-data' }, { status: gate ? 401 : 403 });
          };
          return;
        }
        throw new Error('private-test-data');
      };
      f.hooks.beforeAccount = async () => { if (attempts) events.push('account'); };
      f.hooks.beforePositions = async () => { if (attempts) events.push('positions'); };
      f.hooks.openOrders = active => { if (attempts) events.push('orders'); return active; };
      await f.service.tick();
      const { job, owned } = f.ledger();
      assert.ok(job);
      const note = job.message + ' ' + events.join(' ');
      const target = f.orders[targetIndex];
      assert.equal(bound, target.order_id, note);
      assert.equal(events[0], gate ? 'OPEN' : 'FILLED', note);
      assert.ok(attempts > 0 && attempts <= (gate ? 6 : 3), note);
      assert.ok(job.pushChecks?.length, note);
      const { reason, result } = job.pushChecks[0];
      assert.match(reason, gate ? /Gate 挂单跟踪/ : /对冲单核对/);
      assert.match(reason, kind === 'auth' ? /鉴权/ : /超时|连接/);
      assert.doesNotMatch(JSON.stringify([job.message, job.pushChecks]), /private-test-data|isolated-key|fictional-secret|0\.123456789/);
      if (kind === 'network') {
        assert.equal(job.status, 'running', note);
        assert.equal(job.done, '10', note);
        assert.equal(job.pending, null);
        assert.equal(job.ioc, null);
        assert.match(result, /复查通过/);
        assert.ok(attempts >= 2, note);
        assert.equal(f.flags.cancels, gate ? 1 : 0);
        assert.deepEqual(owned, f.qty);
        assert.deepEqual(f.orders.map(o => [o.type, o.qty, o.state]), [
          ...(gate ? [['LIMIT', '10', 'CANCELLED']] : []), ['LIMIT', '10', 'FILLED'], ['MARKET', '10', 'FILLED'],
        ]);
        const checked = events.indexOf('check-' + leg), terminal = events.indexOf(gate ? 'CANCELLED' : 'FILLED', 1);
        assert.ok(terminal > 0 && checked > terminal, note);
        if (gate) assert.ok(events.indexOf('CANCELLED') > events.indexOf('cancel'), note);
        else assert.ok(events.includes('check-GATE'), note);
        const end = gate ? events.indexOf('repost') : events.length;
        for (const key of ['account', 'positions', 'orders']) {
          const read = events.indexOf(key, checked);
          assert.ok(read > checked && read < end, note);
        }
      } else {
        assert.match(job.status, /^(review|paused)$/, note);
        assert.doesNotMatch(result, /复查通过/);
        if (kind === 'persistent') {
          assert.equal(attempts, gate ? 6 : 3, note);
          assert.equal(job.status, 'review', note);
          assert.equal((gate ? job.pending : job.ioc)?.text, target.text);
        }
        if (kind === 'fallback-risk') {
          assert.ok(events.includes('debt'), note);
          assert.equal(f.flags.cancels, 1, note);
          assert.match(result, /liability/);
        }
        if (kind === 'kill' || kind === 'interrupted') assert.ok(events.includes('check-' + leg), note);
        t.mock.timers.tick(2000);
        await f.service.tick();
        assert.equal(f.orders.length, gate ? 1 : 2, note);
      }
    });
  }
}

for (const kind of ['network', 'not-found', '503', 'filled', 'auth', 'wrong-id', 'persistent', 'post-check-error', 'kill',
  'earlier-open', 'same-open', 'newer-open', 'during-read', 'log-failed'] as const) {
  test('KORU 撤单原号自动复查 ' + kind, { timeout: 8000 }, async t => {
    t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
    const f = await exchange(t, undefined, { pause: async () => { await new Promise<void>(r => setImmediate(r)); } });
    await f.start({ qty: '1000', slice: '1000' });
    await f.service.tick();
    await f.start({ qty: '9000', slice: '200', slippageBps: '10', spreadBps: '0', intervalSec: 5 });
    if (kind === 'network') {
      for (let i = 0; i < 10; i++) {
        await f.service.tick();
        t.mock.timers.tick(5000);
        f.publish('GATE'); f.publish('BINANCE');
      }
      assert.equal(f.ledger().job?.done, '2000');
      assert.equal(f.qty.GATE, '3000');
    }
    const before = f.orders.length;
    let reads = 0, rechecked = false;
    if (kind === 'log-failed') f.rejectCheckLog();
    f.flags.onMaker = o => {
      if (f.orders.length > before + 1) { f.fill(o, o.qty); return; }
      if (kind === 'log-failed') {
        f.hooks.detailResponse = () => {
          if (++reads === 1) throw new Error('offline');
          return undefined;
        };
        f.tickers.at(-1)!.push(bookTicker('9.97', '10.02'));
        return;
      }
      f.push('order', o);
      setImmediate(() => {
        t.mock.timers.tick(15);
        f.tickers.at(-1)!.push(bookTicker('9.97', '10.02'));
      });
    };
    f.flags.onCancel = row => {
      if (kind === 'log-failed' || f.flags.cancels > 1) { f.cancel(row); return; }
      if (kind === 'filled') f.fill(row, row.qty);
      else f.cancel(row);
      t.mock.timers.tick(1); f.publish('BINANCE');
      f.hooks.detailResponse = () => {
        reads++;
        if (reads === 2 && kind.endsWith('-open')) {
          const shift = kind === 'same-open' ? 0 : kind === 'earlier-open' ? -1 : 1;
          return Response.json({ ...row, state: 'OPEN', update_time: String(Number(row.update_time) + shift) });
        }
        if (reads === 2 && kind === 'during-read') f.push('position', { ...f.position('GATE'), position_id: 'private-test-data' });
        if (reads > 1 && kind !== 'persistent') return;
        if (kind === 'auth') return Response.json({ message: 'private-test-data' }, { status: 403 });
        if (kind === '503') return Response.json({}, { status: 503 });
        if (kind === 'not-found') return Response.json({ label: 'TRADE_ORDER_NOT_FOUND_ERROR' }, { status: 404 });
        if (kind === 'wrong-id') return Response.json({ ...row, order_id: '123456' });
        throw new Error('private-test-data');
      };
      f.hooks.onLookup = o => {
        if (o !== row || f.ledger().job?.pending) return;
        rechecked = true;
        if (kind === 'post-check-error') f.hooks.lookupReply = r => ({ ...r, error: 'private-test-data' });
        if (kind === 'kill') f.service.preemptInFlight();
      };
    };
    await f.service.tick();
    const s = f.ledger(), job = s.job!;
    assert.ok(reads > 0 && reads <= 12, String(reads));
    assert.doesNotMatch(JSON.stringify(job), /private-test-data/);
    if (kind === 'log-failed') {
      assert.equal(f.flags.cancels, 1);
      assert.equal(f.orders.length - before, 1);
      assert.equal(f.orders.at(-1)?.state, 'CANCELLED');
      assert.match(job.status, /^(review|paused)$/);
      assert.ok(reads >= 2);
      return;
    }
    assert.ok(job.pushChecks?.length, job.message);
    if (['network', 'not-found', '503', 'filled', 'earlier-open', 'same-open'].includes(kind)) {
      assert.equal(job.status, 'running', job.message);
      assert.ok(rechecked);
      assert.match(job.pushChecks[0].reason, kind === 'not-found' ? /原号暂未查到/ : /原单查询超时或连接异常/);
      assert.match(job.pushChecks[0].result, /复查通过/);
      assert.equal(job.done, kind === 'network' ? '2200' : '200');
      assert.deepEqual(s.owned, f.qty);
      assert.deepEqual(f.orders.slice(before).map(o => o.state), kind === 'filled'
        ? ['FILLED', 'FILLED'] : ['CANCELLED', 'FILLED', 'FILLED']);
      assert.equal(f.flags.cancels, 1);
    } else {
      assert.match(job.status, /^(review|paused)$/);
      assert.equal(f.orders.length - before, 1);
      assert.doesNotMatch(job.pushChecks[0].result, /复查通过/);
      if (kind === 'persistent') assert.ok(job.pending);
      if (kind === 'auth') assert.match(job.pushChecks[0].reason, /鉴权失败/);
      if (kind === 'during-read') {
        assert.match(job.pushChecks[0].reason, /持仓编号格式无效/);
        assert.match(job.pushChecks[1].reason, /原单查询超时/);
      }
      if (kind === 'kill' || kind === 'post-check-error') assert.ok(rechecked);
    }
  });
}

for (const kind of ['cancel', 'position', 'open', 'older-position', 'invalid-id', 'old-id', 'old-limit',
  'no-time', 'risk', 'budget', 'foreign', 'changed', 'missing', 'contrary', 'timeout', 'pause',
  'again', 'repeated', 'single', 'ahead', 'expired', 'partial', 'early-terminal', 'early-push',
  'lag-clean', 'lag-identity', 'lag-terminal', 'lag-qty', 'lag-risk', 'lag-budget', 'lag-limit',
  'mixed-read', 'partial-ahead', 'dual', 'label', 'error', 'future', 'ws-error', 'pagination',
  'early-ws', 'early-get', 'late-error', 'lag-mode', 'lag-error', 'lag-label',
  'partial-list', 'partial-risk', 'partial-page', 'missing-asset'] as const) {
  test('KORU 私有推送复查 ' + kind, { timeout: 8000 }, async t => {
    t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
    const f = await exchange(t, undefined, { pause: async () => { await new Promise<void>(r => setImmediate(r)); } });
    const full = kind === 'cancel';
    await f.start({ qty: '1000', slice: '1000' });
    assert.equal((await f.tick()).job?.status, 'completed');
    const jobId = await f.start({ qty: kind === 'single' ? '200' : '9000', slice: '200', slippageBps: '10' });
    if (full) for (let i = 0; i < 9; i++) {
      await f.service.tick();
      t.mock.timers.tick(1000);
      f.publish('GATE'); f.publish('BINANCE');
    }
    const before = f.orders.length, events: string[] = [];
    const oldDone = full ? '1800' : '0';
    assert.equal(f.ledger().job?.done, oldDone);
    let pause: Promise<unknown> | undefined;
    let duringCheck: Ledger | undefined;
    let seq = 0;
    f.flags.onMaker = o => {
      if (f.orders.length > before + 1 && kind !== 'repeated') {
        events.push('repost'); f.fill(o, o.qty); return;
      }
      f.push('order', o);
      const open = { ...o };
      setImmediate(() => {
        t.mock.timers.tick(20);
        const pos = f.position('GATE');
        if (kind === 'early-terminal' || kind === 'early-ws' || kind === 'early-get') {
          o.state = 'CANCELLED';
          o.update_time = String(Date.now());
          t.mock.timers.tick(1800);
          f.publish('GATE'); f.publish('BINANCE');
          f.push('position', { ...pos, update_time: String(Date.now() - 3100) });
        } else if (kind === 'early-push') {
          f.cancel(o);
          f.push('order', open);
        } else if (kind === 'invalid-id') f.push('position', { ...pos, position_id: 'private-test-data' });
        else if (kind === 'open') f.push('order', { ...open, update_time: String(Number(open.update_time) - 1) });
        else if (kind === 'older-position') {
          f.push('position', pos);
          f.push('position', { ...pos, update_time: String(Date.now() - 1) });
        } else if (['position', 'no-time', 'old-id', 'old-limit', 'partial'].includes(kind) || kind.startsWith('partial-')) {
          f.push('position', { ...pos, update_time: String(Date.now() - 1200),
            position_id: kind === 'old-id' ? '987' : pos.position_id,
            max_leverage: kind === 'old-limit' ? '5' : '25' });
        } else f.tickers.at(-1)!.push(bookTicker(o.price, '10.02', ++seq));
      });
      f.flags.onCancel = row => {
        if (kind === 'early-terminal' || kind === 'early-push') return;
        if (kind === 'early-ws' || kind === 'early-get') {
          const early = { ...row };
          if (kind === 'early-ws') f.push('order', early);
          else f.hooks.lookupReply = () => { f.hooks.lookupReply = r => r; return early; };
          row.update_time = String(Date.now());
          return;
        }
        if (kind.startsWith('partial-')) {
          let reads = 0;
          f.hooks.lookupReply = current => {
            if (current === row && ++reads === 2) {
              f.fill(row, '40'); f.cancel(row);
              t.mock.timers.tick(1); f.publish('BINANCE');
              if (kind === 'partial-list' || kind === 'partial-risk') {
                f.hooks.openOrders = () => {
                  f.hooks.openOrders = rows => rows;
                  return kind === 'partial-list' ? [{ ...open, symbol: 'GATE_FUTURE_BTC_USDT' }] : [open];
                };
                if (kind === 'partial-risk') f.hooks.restPosition = p => {
                  if (p.symbol !== symbol('GATE')) return p;
                  f.hooks.restPosition = r => r;
                  return { ...p, position_id: '777' };
                };
              }
              if (kind === 'partial-page') f.hooks.openHeaders = { 'x-pagination-total': '1' };
            }
            return current;
          };
          f.flags.onIoc = hedge => {
            if (kind === 'partial-ahead' && !f.ledger().job?.pending) {
              events.push('post-settlement');
              f.push('position', { ...f.position('GATE'), position_qty: '1111', position_value: '11110' });
            }
            f.hooks.openHeaders = undefined;
            f.fill(hedge, hedge.qty);
          };
          return;
        }
        if (kind === 'partial') f.fill(row, '40');
        f.cancel(row);
        if (!['open', 'position', 'older-position', 'invalid-id', 'old-id', 'old-limit', 'no-time', 'partial'].includes(kind)) {
          const offset = kind === 'ahead' ? 1 : kind === 'expired' ? -1200 : -1;
          f.push('order', { ...open, update_time: String(Date.now() + offset),
            ...(kind === 'ws-error' ? { error: 'private-test-data' } : {}) });
        }
        if (kind === 'budget') f.push('asset', { ...f.asset(), available_balance: '0' });
        t.mock.timers.tick(1);
        f.publish('BINANCE');
        f.hooks.onLookup = current => {
          if (current !== row || f.ledger().job?.pending) return;
          duringCheck = f.ledger();
          events.push('recheck');
          let accounts = 0, snapshots = 0;
          f.hooks.beforePositions = async () => { snapshots++; events.push('positions'); };
          let lag = kind.startsWith('lag-');
          f.hooks.beforeAccount = async () => {
            if (++accounts === 1 && kind === 'mixed-read') throw new Error('offline');
            if (kind === 'missing-asset') f.flags.trackRisk = accounts === 1 ? 'missing-asset' : '';
            if (kind === 'lag-risk') f.flags.trackRisk = accounts === 1 ? 'blocked' : '';
            if (kind === 'lag-budget') f.flags.margin = accounts === 1 ? '2' : '100000';
          };
          f.hooks.restPosition = p => {
            if (snapshots !== 1 || p.symbol !== symbol('GATE')) return p;
            if (kind === 'lag-identity' || kind === 'lag-terminal' || kind === 'mixed-read') return { ...p, position_id: '777' };
            if (kind === 'lag-qty') return { ...p, position_qty: '2345' };
            if (kind === 'lag-limit') return { ...p, max_leverage: '1' };
            return p;
          };
          f.hooks.openOrders = active => {
            events.push('orders');
            if (lag) {
              lag = false;
              if (kind === 'lag-mode') return [{ ...open, position_mode: 'DUAL' }];
              if (kind === 'lag-error') return [{ ...open, error: 'private-test-data' }];
              if (kind === 'lag-label') return [{ ...row, label: 'TRADE_ORDER_NOT_FOUND_ERROR' }];
              return [kind === 'lag-terminal' ? row : open];
            }
            return kind === 'foreign' ? [{ ...open, symbol: 'GATE_FUTURE_BTC_USDT' }] : active;
          };
          if (kind === 'changed') f.ids.GATE = '987';
          if (kind === 'no-time') f.hooks.restPosition = p => ({ ...p, update_time: '' });
          if (kind === 'risk') f.flags.trackRisk = 'blocked';
          if (kind === 'pause') pause = f.pause(jobId);
          if (kind === 'again') f.push('position', { ...f.position('GATE'), position_id: 'private-test-data' });
          if (kind === 'contrary') f.hooks.lookupReply = r => ({ ...r, state: 'FILLED', executed_qty: r.qty, executed_avg_price: r.price });
          if (kind === 'dual') f.hooks.lookupReply = r => ({ ...r, position_mode: 'DUAL' });
          if (kind === 'label') f.hooks.lookupReply = r => ({ ...r, label: 'TRADE_ORDER_NOT_FOUND_ERROR' });
          if (kind === 'error') f.hooks.lookupReply = r => ({ ...r, error: 'private-test-data' });
          if (kind === 'future') f.hooks.lookupReply = r => ({ ...r, update_time: String(Date.now() + 60000) });
          if (kind === 'pagination') f.hooks.openHeaders = { 'x-pagination-total': '1', 'x-pagination-offset': '1' };
          if (kind === 'late-error') f.push('order', { ...row, error: 'private-test-data' });
          if (kind === 'missing') f.hooks.lookupReply = () => { throw new Error('private-test-data'); };
        };
      };
    };
    if (kind === 'timeout') f.hooks.cancelReply = () => ({ result: { code: '100004' }, payload: '' });
    await f.service.tick();
    await pause;
    const { job, owned } = f.ledger();
    assert.ok(job);
    const checks = job.pushChecks;
    assert.ok(checks?.length, job.message);
    assert.doesNotMatch(JSON.stringify([checks, job.message]), /private-test-data|fictional-secret|isolated-key/);
    assert.deepEqual(owned, f.qty);
    if (['cancel', 'position', 'older-position', 'open', 'partial', 'lag-clean'].includes(kind)) {
      assert.equal(job.status, 'running', job.message);
      assert.equal(job.done, full ? '2000' : '200');
      assert.equal(f.flags.cancels, 1);
      assert.equal(job.pending, null);
      assert.equal(job.ioc, null);
      assert.equal(checks.length, 1);
      assert.match(checks[0].reason, full || kind === 'lag-clean' ? /比撤单回报早 1 毫秒/ : kind === 'open' ? /比挂单回报早 1 毫秒/ : /同量持仓推送晚到/);
      assert.match(checks[0].result, /复查通过/);
      assert.equal(events[0], 'recheck');
      for (const key of ['positions', 'orders']) assert.ok(events.indexOf(key) > 0 && events.indexOf(key) < events.indexOf('repost'));
      assert.deepEqual(f.orders.slice(before).map(o => [o.type, o.qty]), kind === 'partial'
        ? [['LIMIT', '200'], ['MARKET', '40'], ['LIMIT', '160'], ['MARKET', '160']]
        : [['LIMIT', '200'], ['LIMIT', '200'], ['MARKET', '200']]);
      if (full) {
        t.mock.timers.tick(1000);
        f.publish('GATE'); f.publish('BINANCE');
        await f.service.tick();
        assert.equal(f.ledger().job?.done, '2200');
        f.restart();
        assert.deepEqual(f.ledger().job?.pushChecks, checks);
      }
    } else {
      assert.match(job.status, /^(paused|review)$/, kind + ' ' + job.message);
      if (kind.startsWith('partial-')) {
        assert.equal(f.orders.slice(before).filter(o => o.type === 'LIMIT').length, 1);
        assert.ok(job.done === '40' || (job.done === '0' && job.pendingHedge));
      } else {
        assert.equal(job.done, oldDone);
        assert.equal(f.orders.length - before, kind === 'repeated' ? 3 : 1);
      }
      if (kind === 'partial-ahead') assert.ok(events.includes('post-settlement'));
      assert.doesNotMatch(checks[0].result, /复查通过/);
      if (kind === 'repeated') {
        assert.deepEqual(checks.map(c => c.count), [3]);
        assert.match(checks[0].result, /上限/);
      }
      if (kind === 'invalid-id' || kind === 'again') assert.match(checks[0].reason, /持仓编号格式无效/);
      if (kind === 'again') {
        assert.match(checks[1]?.reason ?? '', /比撤单回报早 1 毫秒/);
        assert.match(checks[1].result, /中止/);
        assert.ok(duringCheck);
        f.mutateLedger(s => Object.assign(s, duringCheck));
        f.restart();
        const restarted = f.ledger().job!;
        assert.equal(restarted.status, 'review');
        assert.match(restarted.pushChecks?.[0]?.reason ?? '', /比撤单回报早 1 毫秒/);
        assert.match(restarted.pushChecks![0].result, /未完成/);
      }
      if (kind === 'early-push') assert.equal(f.flags.cancels, 0);
      if (kind === 'early-terminal') assert.match(checks[0].result, /早于/);
      if (kind === 'no-time') assert.match(checks[0].result, /交易所时间/);
      if (kind === 'missing-asset') {
        assert.ok(events.includes('recheck'));
        assert.match(checks[0].reason, /比撤单回报早 1 毫秒/);
        assert.match(checks[0].result, /accounts\.assets/);
      }
      if (kind === 'pause') assert.ok(pause);
      if (kind === 'timeout') assert.match(job.message, /超时/);
      if (['no-time', 'risk', 'foreign', 'changed', 'missing', 'contrary', 'pause', 'again'].includes(kind)) {
        assert.ok(events.includes('recheck'), kind + ' ' + job.message);
      }
    }
  });
}

test('KORU 分批撤单查无与第九批满成并发，原号核实后按间隔继续', { timeout: 8000 }, async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const f = await exchange(t);
  await f.start({ qty: '1000', slice: '1000' });
  assert.equal((await f.tick()).job?.status, 'completed');
  await f.start({ qty: '9000', slice: '200', slippageBps: '10' });
  for (let i = 0; i < 8; i++) {
    await f.service.tick();
    t.mock.timers.tick(1000);
    f.publish('GATE'); f.publish('BINANCE');
  }
  assert.equal(f.ledger().job?.done, '1600');
  const offset = f.orders.length, events: string[] = [];
  f.flags.onMaker = o => {
    f.push('order', o);
    setImmediate(() => f.tickers.at(-1)!.push(bookTicker(o.price, '10.02')));
  };
  f.flags.onCancel = o => f.fill(o, o.qty);
  f.hooks.cancelReply = () => {
    events.push('reply');
    return { result: { code: '100001', label: 'TRADE_ORDER_NOT_FOUND_ERROR' }, payload: '' };
  };
  f.hooks.onLookup = o => { if (o === f.orders[offset]) events.push('detail'); };
  f.hooks.openOrders = active => { if (events.length) events.push('orders'); return active; };
  f.hooks.beforePositions = async () => { if (events.length) events.push('positions'); };
  await f.service.tick();
  const s = f.ledger();
  assert.equal(s.job?.done, '1800');
  assert.equal(s.job.startOwned, '1000');
  assert.deepEqual(s.owned, { GATE: '2800', BINANCE: '-2800', OKX: '0' });
  assert.deepEqual(s.owned, f.qty);
  assert.equal(s.job.pending, null);
  assert.equal(s.job.ioc, null);
  assert.equal(f.flags.cancels, 1);
  assert.deepEqual(events.slice(0, 2), ['reply', 'detail']);
  assert.ok(events.includes('orders') && events.includes('positions'));
  assert.equal(s.job.status, 'running', s.job.message);
  assert.match(s.job.message, /撤单.*全部成交/);
  f.flags.onMaker = o => f.fill(o, o.qty);
  t.mock.timers.tick(999);
  await f.service.tick();
  assert.deepEqual(f.orders.slice(offset).map(o => [o.type, o.qty]), [['LIMIT', '200'], ['MARKET', '200']]);
  t.mock.timers.tick(1);
  f.publish('GATE'); f.publish('BINANCE');
  await f.service.tick();
  assert.equal(f.ledger().job?.done, '2000');
  assert.deepEqual(f.orders.slice(offset + 2).map(o => [o.type, o.qty]), [['LIMIT', '200'], ['MARKET', '200']]);
});

for (const first of ['FILLED', 'CANCELLED'] as const) {
  test('KORU 分批撤单查无须复核本批上一张挂单的对冲 ' + first, { timeout: 8000 }, async t => {
    const f = await exchange(t);
    Object.assign(f.flags, { gateAsk: '10.10', shortBid: '10.05', shortAsk: '10.06' });
    f.flags.onMaker = o => {
      if (o.qty === '10') { f.fill(o, '4'); return; }
      f.push('order', o);
      setImmediate(() => f.tickers.at(-1)!.push(bookTicker(o.price, '10.06')));
    };
    f.flags.onIoc = o => {
      if (o.qty === '4' && first === 'CANCELLED') {
        f.flags.skipPush = 'IOC';
        f.fill(o, o.qty);
        f.cancel(o);
        f.flags.skipPush = '';
      } else f.fill(o, o.qty);
      if (o.qty === '4') setImmediate(() => { f.flags.shortBid = '10.01'; f.publish('BINANCE'); });
    };
    f.flags.onCancel = o => {
      if (o.qty === '10') { f.cancel(o); return; }
      f.fill(o, o.qty);
      f.hooks.cancelReply = () => ({ result: { code: '100005', label: 'TRADE_ORDER_NOT_FOUND_ERROR' } });
    };
    await f.start({ qty: '20', slice: '10' });
    await f.service.tick();
    const s = f.ledger();
    assert.deepEqual(f.orders.map(o => [o.type, o.qty, o.state]), [
      ['LIMIT', '10', 'CANCELLED'], ['MARKET', '4', first], ['LIMIT', '6', 'FILLED'], ['MARKET', '6', 'FILLED'],
    ]);
    assert.equal(s.job?.done, '10');
    assert.deepEqual(s.owned, f.qty);
    assert.equal(s.job.status, first === 'FILLED' ? 'running' : 'paused', s.job.message);
    if (first === 'CANCELLED') assert.match(s.job.message, /对冲明细/);
  });
}

for (const first of ['cancelled', 'average', 'consistent'] as const) {
  test('KORU 分批撤单查无回执晚于首次 REST 终态 ' + first, { timeout: 8000 }, async t => {
    const f = await exchange(t);
    let deliver: (() => void) | undefined;
    const events: string[] = [];
    f.flags.onMaker = o => {
      f.push('order', o);
      setImmediate(() => f.tickers.at(-1)!.push(bookTicker(o.price, '10.02')));
    };
    f.flags.onCancel = () => {};
    f.hooks.cancelReply = () => ({ result: { code: '100005', label: 'TRADE_ORDER_NOT_FOUND_ERROR' } });
    f.hooks.deliverCancelReply = send => { deliver = send; };
    f.hooks.lookupReply = o => {
      if (o.type !== 'LIMIT' || !deliver) return o;
      events.push('detail');
      if (events.length === 1) {
        const before = { ...o, state: 'CANCELLED' };
        f.qty.GATE = o.qty;
        Object.assign(o, { state: 'FILLED', executed_qty: o.qty, executed_avg_price: o.price });
        setImmediate(() => { events.push('reply'); deliver!(); });
        if (first === 'cancelled') return before;
        if (first === 'average') return { ...o, executed_avg_price: '9.99' };
      }
      return o;
    };
    await f.start({ qty: '20', slice: '10' });
    await f.service.tick();
    const s = f.ledger();
    assert.deepEqual(events, ['detail', 'reply', 'detail']);
    assert.deepEqual(f.orders.map(o => [o.type, o.qty]), [['LIMIT', '10'], ['MARKET', '10']]);
    assert.deepEqual(s.owned, f.qty);
    assert.equal(s.job?.done, '10');
    assert.equal(s.job.status, first === 'consistent' ? 'running' : 'paused', s.job.message);
    if (first !== 'consistent') assert.match(s.job.message, /原单终态.*不符/);
  });
}

for (const kind of [
  'rest', 'split', 'zero', 'partial', 'contrary', 'timeout', 'network', 'auth', 'unknown', 'missing', 'lookup-error',
  'wrong-id', 'position', 'open-order', 'disconnect', 'pause', 'kill', 'short-fill', 'risk', 'hedge-cancel',
  'hedge-contrary', 'early-hedge-contrary', 'reuse-id', 'zero-budget', 'low-budget', 'thin-low-budget', 'foreign-symbol', 'mixed-list',
] as const) {
  test('KORU 分批撤单查无的续批边界 ' + kind, { timeout: 8000 }, async t => {
    const f = await exchange(t, undefined, { pause: async () => { await new Promise<void>(r => setImmediate(r)); } });
    const jobId = await f.start({ qty: '20', slice: '10' });
    let pause: Promise<unknown> | undefined;
    const label = 'TRADE_ORDER_NOT_FOUND_ERROR', message = 'private-test-data';
    const code = kind === 'timeout' ? '100004' : kind === 'network' ? '100007' : kind === 'auth' ? '100002'
      : kind === 'unknown' ? '999999' : '100005';
    f.hooks.cancelReply = () => ({ result: { code, label, message }, payload: '' });
    const limited = kind === 'zero-budget' || kind === 'low-budget' || kind === 'thin-low-budget';
    if (limited) f.flags.onIoc = o => {
      f.fill(o, o.qty);
      if (kind === 'thin-low-budget') { f.flags.depth = '0.1'; f.publish('BINANCE'); }
      f.push('asset', { ...f.asset(), available_balance: kind === 'zero-budget' ? '0' : '15' });
    };
    const sentHedges: string[] = [];
    if (kind === 'reuse-id') f.flags.onIoc = o => {
      sentHedges.push(o.qty);
      f.fill(o, o.qty);
      // The fixture allocates IDs by array length. Force both IOC orders to share one ID.
      if (sentHedges.length === 1) f.orders.pop();
    };
    const hedgeConflict = kind === 'hedge-contrary' || kind === 'early-hedge-contrary';
    if (hedgeConflict) f.flags.onIoc = o => {
      f.cancel(o);
      f.flags.skipPush = 'IOC';
      f.fill(o, o.qty);
      f.flags.skipPush = '';
      f.flags.onIoc = next => f.fill(next, next.qty);
    };
    f.flags.onMaker = o => {
      if (f.orders.length > 1) { f.fill(o, o.qty); return; }
      f.push('order', o);
      if (kind === 'split' || kind === 'early-hedge-contrary' || kind === 'reuse-id') f.fill(o, '4');
      setImmediate(() => {
        if (kind === 'rest') {
          f.ws.bufferedAmount = 1;
          f.hooks.restCancelReply = Response.json({ label, message }, { status: 404 });
        }
        f.tickers.at(-1)!.push(bookTicker(o.price, '10.02'));
      });
    };
    f.flags.onCancel = row => {
      f.ws.bufferedAmount = 0;
      if (kind === 'zero') { f.cancel(row); return; }
      if (kind === 'partial') { f.fill(row, '4'); f.cancel(row); return; }
      if (kind === 'contrary') { f.cancel(row); f.flags.skipPush = 'POC'; }
      if (kind === 'short-fill') f.flags.onIoc = o => { f.fill(o, '4'); f.cancel(o); };
      if (kind === 'hedge-cancel') f.flags.onIoc = o => {
        f.flags.skipPush = 'IOC';
        f.fill(o, o.qty);
        f.cancel(o);
      };
      if (kind === 'risk') f.flags.onIoc = o => { f.fill(o, o.qty); f.flags.trackRisk = 'blocked'; };
      f.fill(row, row.qty);
      if (kind === 'missing') f.flags.missing = 'POC';
      if (kind === 'open-order') f.hooks.openOrders = () => [{ ...row, order_id: '8888', text: 'foreign', state: 'OPEN', executed_qty: '0', executed_avg_price: '0' }];
      if (kind === 'foreign-symbol' || kind === 'mixed-list') f.hooks.openOrders = () => {
        f.hooks.openOrders = active => active;
        const other = { ...row, symbol: 'GATE_FUTURE_BTC_USDT', order_id: '8888', text: 'foreign',
          state: 'OPEN', executed_qty: '0', executed_avg_price: '0' };
        return kind === 'mixed-list' ? [row, other] : [other];
      };
      let first = true;
      f.hooks.onLookup = o => {
        if (o !== row || !first) return;
        first = false;
        if (kind === 'lookup-error') throw new Error(message);
        if (kind === 'position') f.qty.GATE = '11';
        if (kind === 'pause') pause = f.pause(jobId);
        if (kind === 'kill') f.service.preemptInFlight();
        if (kind === 'disconnect') f.ws.close(1006);
      };
      if (kind === 'wrong-id') f.hooks.lookupReply = o => ({ ...o, order_id: '9999' });
    };
    await f.service.tick();
    await pause;
    const s = f.ledger(), job = s.job!;
    assert.doesNotMatch(job.message, /private-test-data/);
    assert.equal(f.orders.filter(o => o.type === 'LIMIT').length, 1);
    assert.equal(f.flags.login, 1);
    assert.equal(f.flags.cancels, kind === 'rest' ? 0 : 1);
    assert.equal(f.rest.filter(p => p.startsWith('DELETE ')).length, kind === 'rest' ? 1 : 0);
    const hedges = f.orders.filter(o => o.type === 'MARKET');
    if (kind === 'rest' || kind === 'split') {
      assert.equal(job.status, 'running', job.message);
      assert.equal(job.done, '10');
      assert.deepEqual(hedges.map(o => o.qty), kind === 'rest' ? ['10'] : ['4', '6']);
      assert.deepEqual(s.owned, f.qty);
      return;
    }
    if (hedgeConflict) {
      assert.deepEqual(hedges.map(o => o.qty), kind === 'hedge-contrary' ? ['10'] : ['4', '6']);
      assert.equal(job.done, '10');
      assert.deepEqual(s.owned, f.qty);
      assert.equal(job.status, 'paused', job.message);
      assert.match(job.message, /对冲.*终态回报不符/);
      return;
    }
    assert.ok(hedges.length <= 1);
    if (['missing', 'wrong-id', 'position', 'open-order', 'foreign-symbol', 'mixed-list', 'short-fill'].includes(kind)) {
      assert.equal(job.status, 'review', job.message);
      if (kind === 'foreign-symbol' || kind === 'mixed-list') assert.match(job.message, /挂单列表含其他合约/);
      if (kind === 'missing' || kind === 'wrong-id') assert.equal(job.pending?.text, f.orders[0].text);
      if (kind === 'short-fill') assert.equal(job.done, '4');
      return;
    }
    assert.equal(job.status, 'paused', job.message);
    if (kind === 'partial' || kind === 'zero') {
      assert.match(job.message, /未找到原单/);
      assert.deepEqual(hedges.map(o => o.qty), kind === 'zero' ? [] : ['4']);
    }
    if (kind === 'contrary') assert.match(job.message, /原单终态回报不符/);
    if (kind === 'lookup-error') assert.match(job.message, /撤单复查/);
    if (kind === 'timeout') assert.match(job.message, /交易所超时/);
    if (kind === 'network') assert.match(job.message, /网络错误/);
    if (kind === 'auth') assert.match(job.message, /鉴权失败/);
    if (kind === 'unknown') assert.match(job.message, /未确认撤单/);
    if (kind === 'risk') assert.match(job.message, /保证金|风险/);
    if (kind === 'hedge-cancel') assert.match(job.message, /本批不再自动继续/);
    if (limited) assert.match(job.message, kind === 'zero-budget' ? /asset\.available_balance 可用余额不足/ : /可用保证金不足/);
    if (kind === 'reuse-id') {
      assert.deepEqual(sentHedges, ['4', '6']);
      assert.match(job.message, /对冲明细/);
    }
  });
}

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
    assert.equal(job.status, trigger === 'stop' ? 'stopped' : 'paused', job.message);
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

test('ADL 独立流 WS COMMON 满成零 REST 秒结、非满成回退 REST 复核与 250ms 毫秒重连', async t => {
  // 1) WS COMMON 精确满成推送直接秒结 ADL 保护单（0 次 REST GET orders/<id> 查单）
  {
    const f = await exchange(t, undefined, { pause: async ms => { if (ms > 0 && ms <= 300) await delay(ms); } });
    await f.start({ qty: '10' });
    await f.tick();
    await f.service.pollAdl();
    const st0 = await f.state();
    await f.service.command('rebalance-config', { requestId: randomUUID(), confirm: true,
      bindingVersion: st0.bindingVersion, revision: st0.revision,
      config: { adl: true, pair: pairKey(st0.ownedPair!), positionVersion: st0.account!.positionVersion } }, 'session');
    await delay(15);
    assert.equal((await f.state()).adl?.stream, 'live');
    assert.equal(f.adlSockets.length, 1);

    const at = String(Date.now());
    const adl = { ...f.orders[0]!, attribute: 'ADL', order_id: '8801', text: '', side: 'SELL', qty: '4',
      executed_qty: '4', executed_avg_price: '9.99', state: 'FILLED', update_time: at, create_time: at };
    f.orders.push(adl);
    f.qty.GATE = '6';
    let adlBatchId = '';
    f.flags.onIoc = o => {
      f.fill(o, o.qty);
      adlBatchId = o.order_id;
      // 模拟交易所私有独立流秒推 COMMON 满成终态
      f.adlSockets[0]!.push({ channel: 'order', event: 'subscribe', payload: { ...o } });
    };
    f.push('order', adl);
    await f.service.pollAdl();
    const res = await f.tick();
    assert.equal(res.adl?.incident?.status, 'done', JSON.stringify(res.adl));
    assert.equal(res.adl?.incident?.reduced, '4');
    assert.ok(adlBatchId.length > 0);
    // 关键断言：WS 满成秒结后，对本批保护单未发起任何 REST lookup
    assert.equal(f.rest.includes('GET orders/' + adlBatchId), false, f.rest.join(','));
    assert.equal(f.rest.some(r => r.startsWith('GET orders/cx-reb-adl-')), false, f.rest.join(','));
    assert.ok(f.rest.includes('GET orders/8801'));
  }

  // 2) WS COMMON 非满成终态（部分成交 CANCELLED）严禁仅凭 WS 结清，必须立即唤醒 REST lookup 核实后继续减仓（L212）
  {
    const f = await exchange(t, undefined, { pause: async ms => { if (ms > 0 && ms <= 300) await delay(ms); } });
    await f.start({ qty: '10' });
    await f.tick();
    await f.service.pollAdl();
    const st0 = await f.state();
    await f.service.command('rebalance-config', { requestId: randomUUID(), confirm: true,
      bindingVersion: st0.bindingVersion, revision: st0.revision,
      config: { adl: true, pair: pairKey(st0.ownedPair!), positionVersion: st0.account!.positionVersion } }, 'session');
    await delay(15);

    const at = String(Date.now());
    const adl = { ...f.orders[0]!, attribute: 'ADL', order_id: '8802', text: '', side: 'SELL', qty: '4',
      executed_qty: '4', executed_avg_price: '9.99', state: 'FILLED', update_time: at, create_time: at };
    f.orders.push(adl);
    f.qty.GATE = '6';
    let firstPartialId = '';
    let batchNum = 0;
    f.flags.onIoc = o => {
      batchNum++;
      if (batchNum === 1) {
        firstPartialId = o.order_id;
        f.fill(o, '2');
        f.cancel(o);
        f.adlSockets[0]!.push({ channel: 'order', event: 'subscribe', payload: { ...o } });
      } else {
        f.fill(o, o.qty);
        f.adlSockets[0]!.push({ channel: 'order', event: 'subscribe', payload: { ...o } });
      }
    };
    f.push('order', adl);
    await f.service.pollAdl();
    await f.tick();
    for (let i = 0; i < 6 && (await f.state()).adl?.incident?.status !== 'done'; i++) {
      await delay(60);
      await f.tick();
    }
    const res = await f.state();
    assert.equal(res.adl?.incident?.status, 'done', JSON.stringify(res.adl));
    assert.equal(res.adl?.incident?.reduced, '4');
    assert.ok(firstPartialId.length > 0);
    // 第 1 批非满成终态必须回退 REST lookup 核实
    assert.equal(f.rest.includes('GET orders/' + firstPartialId), true, f.rest.join(','));
  }

  // 3) WS COMMON 对抗帧全部禁止直结，必须回退 REST lookup 核实（P0-2 / L212）：
  //    a) 含 error/label 或 position_mode 污点帧；b) 未来时间戳帧；c) 先 FILLED 后 PARTIALLY_FILLED 倒退帧；
  //    d) 双 FILLED 均价矛盾帧；e) 缓冲溢出 (>8 帧)；f) text='' 回落 client_order_id 正常满成秒结（P2-3）
  for (const kind of ['dirty-label', 'future-time', 'regress-after-fill', 'avg-conflict', 'overflow', 'empty-text-ok'] as const) {
    const f = await exchange(t, undefined, { pause: async ms => { if (ms > 0 && ms <= 300) await delay(ms); } });
    await f.start({ qty: '10' });
    await f.tick();
    await f.service.pollAdl();
    const st0 = await f.state();
    await f.service.command('rebalance-config', { requestId: randomUUID(), confirm: true,
      bindingVersion: st0.bindingVersion, revision: st0.revision,
      config: { adl: true, pair: pairKey(st0.ownedPair!), positionVersion: st0.account!.positionVersion } }, 'session');
    await delay(15);

    const at = String(Date.now());
    const adl = { ...f.orders[0]!, attribute: 'ADL', order_id: '8810', text: '', side: 'SELL', qty: '4',
      executed_qty: '4', executed_avg_price: '9.99', state: 'FILLED', update_time: at, create_time: at };
    f.orders.push(adl);
    f.qty.GATE = '6';
    let adlBatchId = '';
    f.flags.onIoc = o => {
      f.fill(o, o.qty);
      adlBatchId = o.order_id;
      const sock = f.adlSockets[0]!;
      const pushRow = (payload: Record<string, unknown>) =>
        sock.push({ channel: 'order', event: 'subscribe', payload });
      if (kind === 'dirty-label') {
        pushRow({ ...o, label: 'WS_WARN' });
      } else if (kind === 'future-time') {
        pushRow({ ...o, update_time: String(Date.now() + 5000) });
      } else if (kind === 'regress-after-fill') {
        const t0 = Number(o.update_time);
        pushRow({ ...o, update_time: String(t0) });
        pushRow({ ...o, state: 'PARTIALLY_FILLED', executed_qty: '2', update_time: String(t0 + 50) });
      } else if (kind === 'avg-conflict') {
        pushRow({ ...o, executed_avg_price: '10.00' });
        pushRow({ ...o, executed_avg_price: '10.02' });
      } else if (kind === 'overflow') {
        for (let i = 0; i < 9; i++) {
          pushRow({ ...o, state: 'OPEN', executed_qty: '0', executed_avg_price: '0', update_time: String(Number(o.update_time) - 10 + i) });
        }
        pushRow({ ...o });
      } else {
        // text='' 时通过 client_order_id 匹配并正常 WS 秒结
        pushRow({ ...o, text: '', client_order_id: o.text });
      }
    };
    f.push('order', adl);
    await f.service.pollAdl();
    const res = await f.tick();
    assert.equal(res.adl?.incident?.status, 'done', kind + ': ' + JSON.stringify(res.adl));
    assert.equal(res.adl?.incident?.reduced, '4', kind);
    assert.ok(adlBatchId.length > 0, kind);
    const usedRestLookup = f.rest.includes('GET orders/' + adlBatchId);
    if (kind === 'empty-text-ok') {
      assert.equal(usedRestLookup, false, 'text="" 回落 client_order_id 应支持 WS 满成秒结: ' + f.rest.join(','));
    } else {
      assert.equal(usedRestLookup, true, kind + ' 必须拒绝 WS 直结并回退 REST lookup: ' + f.rest.join(','));
    }
  }

  // 3b) 跨查单轮次与跨 tick 粘性禁用 WS 直结（R2 P1-1）：首轮遇到污点/溢出/非满成 CANCELLED 帧，
  //     即使首查（或首 tick 全部 4 次）REST 返回 OPEN 且随后到达干净 WS FILLED 帧，也绝不得绕过 REST 直结
  for (const kind of ['dirty-label', 'overflow', 'cancelled', 'cross-tick-dirty'] as const) {
    const f = await exchange(t, undefined, { pause: async ms => { if (ms > 0 && ms <= 300) await delay(ms); } });
    await f.start({ qty: '10' });
    await f.tick();
    await f.service.pollAdl();
    const st0 = await f.state();
    await f.service.command('rebalance-config', { requestId: randomUUID(), confirm: true,
      bindingVersion: st0.bindingVersion, revision: st0.revision,
      config: { adl: true, pair: pairKey(st0.ownedPair!), positionVersion: st0.account!.positionVersion } }, 'session');
    await delay(15);

    const at = String(Date.now());
    const adl = { ...f.orders[0]!, attribute: 'ADL', order_id: '8820', text: '', side: 'SELL', qty: '4',
      executed_qty: '4', executed_avg_price: '9.99', state: 'FILLED', update_time: at, create_time: at };
    f.orders.push(adl);
    f.qty.GATE = '6';
    const lagCount = kind === 'cross-tick-dirty' ? 4 : 1;
    let adlBatchId = '';
    let lookups = 0;
    let cleanPushed = false;
    f.flags.onIoc = o => {
      f.fill(o, o.qty);
      adlBatchId = o.order_id;
      const sock = f.adlSockets[0]!;
      const pushRow = (payload: Record<string, unknown>) =>
        sock.push({ channel: 'order', event: 'subscribe', payload });
      if (kind === 'dirty-label' || kind === 'cross-tick-dirty') {
        pushRow({ ...o, state: 'OPEN', executed_qty: '0', executed_avg_price: '0', label: 'WS_WARN' });
      } else if (kind === 'overflow') {
        for (let i = 0; i < 9; i++) {
          pushRow({ ...o, state: 'OPEN', executed_qty: '0', executed_avg_price: '0', update_time: String(Number(o.update_time) - 10 + i) });
        }
      } else {
        pushRow({ ...o, state: 'CANCELLED', executed_qty: '0', executed_avg_price: '0' });
      }
      f.hooks.lookupReply = current => {
        if (current.order_id !== adlBatchId) return current;
        lookups++;
        if (lookups <= lagCount) {
          if (lookups === lagCount && !cleanPushed) {
            cleanPushed = true;
            // 首查（或首 tick 末查）返回 OPEN 后再推一条干净 WS FILLED 帧，验证不会绕过下次 REST 核清
            const cleanFilled = { ...current, update_time: String(Number(current.update_time) + 5) };
            setImmediate(() => pushRow(cleanFilled));
          }
          return { ...current, state: 'OPEN', executed_qty: '0', executed_avg_price: '0' };
        }
        return current;
      };
    };
    f.push('order', adl);
    await f.service.pollAdl();
    let res = await f.tick();
    if (kind === 'cross-tick-dirty') {
      assert.equal(f.ledger().rebalance?.pending?.wsUnsafe, true, '首 tick 未结清时 wsUnsafe 必须持久化落盘');
      assert.equal(lookups, 4);
      res = await f.tick();
    }
    assert.equal(res.adl?.incident?.status, 'done', kind + ': ' + JSON.stringify(res.adl));
    assert.equal(res.adl?.incident?.reduced, '4', kind);
    assert.equal(lookups, lagCount + 1, kind + ' 必须经由第 ' + (lagCount + 1) + ' 次 REST lookup 核清，禁止被后续干净 WS 帧直结');
  }

  // 3c) 跨断线重连不安全记忆、发单后断线与建连时间 connectedAt 门禁（延迟 ACK 真实覆盖首 tick 首次 inspectWsPush）：
  //     a) disconnect-after-dirty：未消费污点帧后立即断线，ACK 返回前完成重连并推干净 FILLED，首 tick 必走 REST；
  //     b) disconnect-no-frame：发单后无帧静默断线，ACK 返回前重连并推干净 FILLED，首 tick 必走 REST；
  //     c) backoff-send-then-reconnect：断线退避期内发单（lastLostAt < sentAt 且 unsafeTexts 为空），ACK 前完成重连并推干净 FILLED，
  //        仅凭 connectedAt >= sentAt 门禁在首 tick 拒绝 WS 秒结并走 REST；
  //     d) disconnect-before-send-ok：发单前完成断线重连后新发单正常满成仍可零 REST 秒结（无误伤）
  for (const mode of ['disconnect-after-dirty', 'disconnect-no-frame', 'backoff-send-then-reconnect', 'disconnect-before-send-ok'] as const) {
    const f = await exchange(t, undefined, { pause: async ms => { if (ms > 0 && ms <= 300) await delay(ms); } });
    await f.start({ qty: '10' });
    await f.tick();
    await f.service.pollAdl();
    const st0 = await f.state();
    await f.service.command('rebalance-config', { requestId: randomUUID(), confirm: true,
      bindingVersion: st0.bindingVersion, revision: st0.revision,
      config: { adl: true, pair: pairKey(st0.ownedPair!), positionVersion: st0.account!.positionVersion } }, 'session');
    await delay(15);

    if (mode === 'disconnect-before-send-ok') {
      f.adlSockets[0]!.close(1006);
      await delay(400);
      assert.equal(f.adlSockets.length >= 2, true);
    }

    const at = String(Date.now());
    const adl = { ...f.orders[0]!, attribute: 'ADL', order_id: '8830', text: '', side: 'SELL', qty: '4',
      executed_qty: '4', executed_avg_price: '9.99', state: 'FILLED', update_time: at, create_time: at };
    f.orders.push(adl);
    f.qty.GATE = '6';
    let adlBatchId = '';
    f.flags.onIoc = async o => {
      f.fill(o, o.qty);
      adlBatchId = o.order_id;
      const sock = f.adlSockets.at(-1)!;
      if (mode === 'disconnect-before-send-ok') {
        sock.push({ channel: 'order', event: 'subscribe', payload: { ...o } });
        return;
      }
      if (mode === 'backoff-send-then-reconnect') {
        // 确认发单落盘 sentAt 时 WS 仍在断线退避期内（尚未建连），等待 250ms 重连完成后推干净 FILLED 帧再返回 ACK
        assert.equal(f.adlSockets.length, 1, '发单时尚应在断线退避期内');
        await delay(250);
        assert.equal(f.adlSockets.length >= 2, true, 'ACK 返回前应已完成重连');
        f.adlSockets.at(-1)!.push({ channel: 'order', event: 'subscribe', payload: { ...o, update_time: String(Number(o.update_time) + 5) } });
        return;
      }
      if (mode === 'disconnect-after-dirty') {
        sock.push({ channel: 'order', event: 'subscribe', payload: { ...o, state: 'OPEN', executed_qty: '0', executed_avg_price: '0', label: 'WS_WARN' } });
      }
      // 在 POST orders 返回 ACK（首次进入 resolvePendingRebalance）前完成断线与 250ms 重连并推干净 FILLED 帧，
      // 此时 initial.wsUnsafe === undefined 且 live() === true，直接命中 adl-stream 的 unsafeTexts/lastLostAt/connectedAt 门禁
      sock.close(1006);
      await delay(380);
      assert.equal(f.adlSockets.length >= 2, true, mode + ' 在 ACK 返回前应完成 250ms 自动重连');
      f.adlSockets.at(-1)!.push({ channel: 'order', event: 'subscribe', payload: { ...o, update_time: String(Number(o.update_time) + 5) } });
    };
    f.push('order', adl);
    await f.service.pollAdl();
    if (mode === 'backoff-send-then-reconnect') {
      // 在首 tick 双读（约 160ms）前断线，确保 lastLostAt < sentAt < connectedAt
      f.adlSockets[0]!.close(1006);
    }
    const res = await f.tick();
    assert.equal(res.adl?.incident?.status, 'done', mode + ': ' + JSON.stringify(res.adl));
    assert.equal(res.adl?.incident?.reduced, '4', mode);
    assert.ok(adlBatchId.length > 0, mode);
    const usedRestLookup = f.rest.includes('GET orders/' + adlBatchId);
    if (mode === 'disconnect-before-send-ok') {
      assert.equal(usedRestLookup, false, '发单前断线重连后新单应支持 WS 零 REST 秒结: ' + f.rest.join(','));
    } else {
      assert.equal(usedRestLookup, true, mode + ' 首 tick 必须拒绝重连后的干净 WS FILLED 帧并走 REST lookup: ' + f.rest.join(','));
    }
  }

  // 4) 独立 WS 断线后 250ms 毫秒级自动重连（无需等待旧版 3000ms），并保持 read-only 订阅
  {
    const f = await exchange(t);
    await f.start({ qty: '10' });
    await f.tick();
    await f.service.pollAdl();
    const st0 = await f.state();
    await f.service.command('rebalance-config', { requestId: randomUUID(), confirm: true,
      bindingVersion: st0.bindingVersion, revision: st0.revision,
      config: { adl: true, pair: pairKey(st0.ownedPair!), positionVersion: st0.account!.positionVersion } }, 'session');
    await delay(15);
    assert.equal(f.adlSockets.length, 1);
    assert.equal((await f.state()).adl?.stream, 'live');
    f.adlSockets[0]!.close(1006);
    assert.equal((await f.state()).adl?.stream, 'fallback');
    // 250ms 阶梯首跳 + 余量（远快于旧版 3000ms）
    await delay(400);
    assert.equal(f.adlSockets.length, 2);
    assert.equal((await f.state()).adl?.stream, 'live');
  }
});
