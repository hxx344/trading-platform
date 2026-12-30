import assert from 'node:assert/strict';
import { createHmac, randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { createClient } from '../src/crossex/client.ts';
import { D } from '../src/crossex/guards.ts';
import { flat, venues, type Ledger } from '../src/crossex/ledger.ts';
import { createMarket } from '../src/crossex/market.ts';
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
  const opened: Partial<Record<LegacyVenue, string>> = {};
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
    gateBid: '', gateAsk: '', shortBid: '', shortAsk: '', depthOffline: false, gateMinNotional: '5',
  };
  const ids = { GATE: '10', BINANCE: '11', OKX: '12' };
  const hooks = {
    reply: undefined as undefined | Record<string, unknown>, beforeReject: (_payload: Row) => {},
    beforePositions: async () => {}, positionsFailure: undefined as Response | undefined,
    createOnFill: false,
    beforePlace: undefined as ((intent: import('../src/crossex/types.ts').Intent) => Promise<void>) | undefined,
    onDepthRead: () => {}, onCapacity: () => {}, beforeCapacity: async () => {},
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
    restPlace: (_payload: Row): Response | undefined => undefined,
    openOrders: (active: Row[]) => active,
    openHeaders: undefined as Record<string, string> | undefined,
  };
  const position = (v: LegacyVenue) => ({
    user_id: uid, symbol: symbol(v), position_id: ids[v], position_side: 'NONE', position_qty: qty[v],
    position_value: new D(qty[v]).times(10).abs().toFixed(), margin_mode: 'CROSS', isolated_margin: '0',
    leverage: '10', max_leverage: '25', create_time: opened[v] ?? created, update_time: String(Date.now()),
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
    if (hooks.createOnFill && qty[v] === '0' && !change.isZero()) opened[v] = String(at);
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
      delist_time: '0', lot_size: '0.1', tick_size: '0.001', min_size: '0.1', min_notional: v === 'GATE' ? flags.gateMinNotional : '5',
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
    if (method === 'GET' && url.href === 'https://fapi.binance.com/fapi/v1/fundingInfo') {
      return json([{ symbol: 'KORUUSDT', fundingIntervalHours: 4 }]);
    }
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
      if (hooks.positionsFailure) return hooks.positionsFailure.clone();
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
      const payload = JSON.parse(String(init!.body));
      const rejected = hooks.restPlace(payload);
      if (rejected) return rejected;
      const o = place(payload, false, performance.now());
      if (o.time_in_force === 'IOC') await flags.onIoc(o);
      else flags.onMaker(o);
      return json({ text: o.text, order_id: o.order_id });
    }
    errors.push(path);
    throw new Error('unmocked exchange request');
  };
  const options: ServiceOptions = {
    dir, market: createMarket(fetchImpl), clientFactory: (keys, _, guard, owner) => {
      const api = createClient(keys, fetchImpl, guard, owner, socket);
      const place = api.place.bind(api);
      api.place = async (...args) => {
        if (hooks.beforePlace) await hooks.beforePlace(args[0]);
        return place(...args);
      };
      return api;
    },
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
    async start(patch: Partial<Plan> = {}, restoreClose = false) {
      flags.closing = patch.action === 'close';
      const preview = await service.preview({ ...plan, ...patch }, 'session');
      return (await command('start', { previewId: preview.previewId, mode: preview.plan.mode,
        ...(restoreClose && { restoreClose }), ...(patch.makerLeg ? { makerLeg: patch.makerLeg } : {}) })).jobId!;
    },
    async tick() { await service.tick(); return state(); },
    resume: async (jobId: string, remaining: string) => command('control', { jobId, action: 'resume',
      uid, remaining, revision: (await state()).revision, mode: 'maker' }),
    pause: (jobId: string) => command('control', { jobId, action: 'pause' }),
    stop: (jobId: string) => command('control', { jobId, action: 'stop' }),
  };
}

type Sim = Awaited<ReturnType<typeof exchange>>;
function bookTicker(b: string, a: string, u = 1) {
  return { e: 'bookTicker', s: 'KORUUSDT', b, a, B: '100', A: '100', u, T: Date.now(), E: Date.now() };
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

export { type Row, type Sim, uid, plan, symbol, result, Socket, exchange, bookTicker, zeroUsdc, usdcCash, usdcDebt, poolRows, liveOverlap };
