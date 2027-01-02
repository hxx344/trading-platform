import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import { createRedactor } from '../src/read-redact.ts';
import { readTokenCrossExStateView } from '../src/read-projections.ts';
import { StopTrace } from '../src/crossex/stop-trace.ts';
import { autoResumeAt, grantAutoResume, runAutoResume } from '../src/crossex/auto-resume.ts';
import { createSpecHistory } from '../src/crossex/book-spec.ts';
import { classify, createClient, OrderEvidence, ReadFailure } from '../src/crossex/client.ts';
import { saveCredentials } from '../src/crossex/credentials.ts';
import { checkLateRouterEvidence, privateReads } from '../src/crossex/evidence.ts';
import { markRestart, unknownIocHandoffAfter, verifyHandoffConflict, type Runtime } from '../src/crossex/execution.ts';
import { executePairBatch, reconcileGenericAccount } from '../src/crossex/generic-exec.ts';
import { D } from '../src/crossex/guards.ts';
import { digest, flat, ledgerStore, markDisputedHedge, openLedger } from '../src/crossex/ledger.ts';
import { reviewBatch, stopReviewSnapshot, verifyPepeStop } from '../src/crossex/pepe-review.ts';
import { fingerprint } from '../src/crossex/service-access.ts';
import { executionPrices } from '../src/crossex/maker-market.ts';
import { connectMaker } from '../src/crossex/maker-state.ts';
import type { Quote } from '../src/crossex/market.ts';
import { pairKey, setOwnedSymbol } from '../src/crossex/pair.ts';
import { portfolioClient } from '../src/crossex/portfolio-account.ts';
import { emptyRebalanceState } from '../src/crossex/portfolio-ledger.ts';
import { openPrivate } from '../src/crossex/private-stream.ts';
import { openCrossEx } from '../src/crossex/service.ts';
import type { Account, CrossExClient, Job, LegSpec, Order, PairConfig } from '../src/crossex/types.ts';

type Row = Record<string, unknown>;

const UID = '456789';
const CREDS = { key: 'k-0123456789', secret: 's-0123456789' };
const PEPE_PAIR: PairConfig = {
  id: 'bn-1000pepe-okx-pepe',
  ratioMode: 'qty',
  ratio: '1000',
  legA: { venue: 'BINANCE', symbol: 'BINANCE_FUTURE_1000PEPE_USDT', side: 'LONG' },
  legB: { venue: 'OKX', symbol: 'OKX_FUTURE_PEPE_USDT', side: 'SHORT' },
};
const SYM_A = PEPE_PAIR.legA.symbol;
const SYM_B = PEPE_PAIR.legB.symbol;

class FakeSocket {
  readyState = 1;
  bufferedAmount = 0;
  onopen: (() => void) | null = null;
  onclose: ((event?: { code?: number }) => void) | null = null;
  onerror: ((event?: unknown) => void) | null = null;
  onmessage: ((event: { data: string }) => void) | null = null;
  sent: string[] = [];
  onSend?: (data: string) => void;
  send(data: string) {
    this.sent.push(data);
    this.onSend?.(data);
  }
  push(row: object | string) {
    this.onmessage?.({ data: typeof row === 'string' ? row : JSON.stringify(row) });
  }
  close(code = 1000) {
    if (this.readyState === 3) return;
    this.readyState = 3;
    this.onclose?.({ code });
  }
}

function pepeQuote(leg: LegSpec, at: number, opts?: {
  bid?: string;
  ask?: string;
  mark?: string;
  capacity?: string | null;
  capacityError?: string | null;
  capacityUnavailable?: boolean;
  error?: string | null;
  tick?: string;
  step?: string;
  bookSpec?: Quote['bookSpec'];
}): Quote {
  const isA = leg.symbol === SYM_A;
  const bid = opts?.bid ?? (isA ? '0.010000' : '0.000010010');
  const ask = opts?.ask ?? (isA ? '0.010001' : '0.000010011');
  const mark = opts?.mark ?? bid;
  const size = isA ? '500000' : '500000000';
  return {
    venue: leg.venue,
    symbol: leg.symbol,
    at,
    mark,
    markAt: at,
    bid,
    ask,
    bids: [[bid, size]],
    asks: [[ask, size]],
    funding: null,
    nextFunding: null,
    ruleAt: at,
    capacityAt: at,
    capacity: opts && 'capacity' in opts ? opts.capacity! : '500000',
    capacityError: opts?.capacityError ?? null,
    ...(opts?.capacityUnavailable ? { capacityUnavailable: true } : {}),
    ...(!isA ? { bookSpec: opts?.bookSpec ?? { at, value: '1', decimalSize: false } } : {}),
    error: opts?.error ?? null,
    rule: {
      tick: opts?.tick ?? (isA ? '0.000001' : '0.000000001'),
      min: isA ? '1' : '1000',
      step: opts?.step ?? (isA ? '1' : '1000'),
      minNotional: '5',
      maxLimit: isA ? '1000000' : '1000000000',
      maxMarket: isA ? '1000000' : '1000000000',
      defaultLeverage: '5',
      supportRpi: false,
      tiers: [{ min: '0', max: '10000000', leverage: '20', maintenance: '0.01', deduction: '0' }],
    },
  };
}

function makePepePlan(overrides: Partial<Job['plan']> = {}): Job['plan'] {
  return {
    pair: PEPE_PAIR,
    mode: 'maker',
    action: 'open',
    short: 'OKX',
    qty: '100000',
    slice: '10000',
    intervalSec: 1,
    spreadBps: '-20',
    slippageBps: '30',
    capital: '150000',
    gateLeverage: '5',
    shortLeverage: '5',
    legALeverage: '5',
    legBLeverage: '5',
    feeBps: '5',
    dividend: '0',
    ...overrides,
  };
}

function makeRealPepeHarness(t: TestContext, opts?: {
  besidePepe?: boolean;
  watchSettled?: boolean;
  ownedA?: string;
  ownedB?: string;
  done?: string;
  available?: string;
  portfolioDebit?: string;
  planOverrides?: Partial<Job['plan']>;
}) {
  const pair = opts?.planOverrides?.pair ?? PEPE_PAIR;
  const { symbol: SYM_A, venue: venueA } = pair.legA;
  const { symbol: SYM_B, venue: venueB } = pair.legB;
  const dir = mkdtempSync(join(tmpdir(), 'cx-pepe-speed-'));
  const now = () => Date.now();
  const created = String(now() - 30_000);
  const ownedA = opts?.ownedA ?? '40330';
  const ownedB = opts?.ownedB ?? '-40330000';
  const done = opts?.done ?? '40330';
  const qtyBySym: Record<string, string> = { [SYM_A]: ownedA, [SYM_B]: ownedB };
  const posIdBySym: Record<string, string> = { [SYM_A]: '7001', [SYM_B]: '7002' };
  const posCreatedBySym: Record<string, string> = { [SYM_A]: created, [SYM_B]: created };
  const orders: Array<Row & { order_id: string; text: string; symbol: string; side: string; qty: string; price: string; state: string; executed_qty: string; executed_avg_price: string; update_time: string }> = [];
  const state = {
    peerPositions: [] as Row[],
    available: opts?.available ?? '50000',
    portfolioDebit: opts?.portfolioDebit,
    equity: '60000',
    initialMargin: '1000',
    maintenanceMargin: '200',
    leverageA: '5',
    leverageB: '5',
    maxLevA: '20',
    maxLevB: '20',
    openBlocked: false,
    extraOpenOrders: [] as Row[],
    extraAssets: [] as Row[],
    usdtAssetOverrides: {} as Row,
    openOrdersHeaders: {} as Record<string, string>,
    historyTrades: [] as Row[],
    historyHeaders: {} as Record<string, string>,
    tradePage: undefined as ((url: URL, rows: Row[]) => Response) | undefined,
    protectionBookSpecB: undefined as Quote['bookSpec'] | undefined,
    checkL205Error: null as Error | null,
    cancelCalls: 0,
    placeCalls: 0,
    accountCalls: 0,
    httpCalls: 0,
    protectionCalls: 0,
    readBackoffMs: 0,
    hideOrders: false,
    accountError: null as Error | null,
    protectionError: null as Error | null,
    protectionCapacity: '500000' as string | null,
    protectionCapacityError: null as string | null,
    protectionCapacityUnavailable: false,
    quoteBidA: '0.010000',
    quoteAskA: '0.010001',
    quoteBidB: '0.000010010',
    quoteAskB: '0.000010011',
    onPlaceOrder: (_o: (typeof orders)[number]) => {},
    onAccountRead(): void | Promise<void> {},
    observedAccounts: [] as number[],
    onCancelOrder: (o: (typeof orders)[number]) => {
      o.state = 'CANCELLED';
      o.update_time = String(now());
    },
  };

  let privateWs!: FakeSocket;
  let publicWs!: FakeSocket;
  const pushPrivate = (channel: string, payload: object) => {
    privateWs.push({ channel, event: 'subscribe', time_ms: now(), result: { code: '100000' }, payload });
  };
  const publishPublic = (at = now()) => {
    publicWs.push({
      event: 'update', channel: 'order_book_20',
      result: { s: SYM_A, ts: at, b: [[state.quoteBidA, '500000']], a: [[state.quoteAskA, '500000']] },
    });
    publicWs.push({ event: 'update', channel: 'mark_price', time_ms: at, result: { s: SYM_A, mp: state.quoteBidA } });
    publicWs.push({
      event: 'update', channel: 'order_book_5',
      result: { s: SYM_B, ts: at, b: [[state.quoteBidB, '500000000']], a: [[state.quoteAskB, '500000000']] },
    });
    publicWs.push({ event: 'update', channel: 'mark_price', time_ms: at, result: { s: SYM_B, mp: state.quoteBidB } });
  };

  const positionFrame = (sym: string, overrides: Row = {}): Row => ({
    user_id: UID,
    symbol: sym,
    exchange_type: sym === SYM_A ? venueA : venueB,
    business_type: 'FUTURE',
    position_id: posIdBySym[sym],
    position_side: 'NONE',
    position_mode: 'SINGLE',
    position_qty: qtyBySym[sym],
    position_value: new D(qtyBySym[sym] ?? '0').abs().times(sym === SYM_A ? state.quoteBidA : state.quoteBidB).toFixed(),
    margin_mode: 'CROSS',
    isolated_margin: '0',
    leverage: sym === SYM_A ? state.leverageA : state.leverageB,
    max_leverage: sym === SYM_A ? state.maxLevA : state.maxLevB,
    create_time: posCreatedBySym[sym],
    update_time: String(now()),
    ...overrides,
  });

  const usdtAssetFrame = (overrides: Row = {}): Row => ({
    user_id: UID,
    coin: 'USDT',
    exchange_type: 'CROSSEX',
    price: '1',
    equity: state.equity,
    futures_initial_margin: state.initialMargin,
    futures_maintenance_margin: state.maintenanceMargin,
    borrowing_initial_margin: '0',
    borrowing_maintenance_margin: '0',
    available_balance: state.available,
    liability: '0',
    ...overrides,
  });

  const auxZeroAssetFrame = (coin: string, overrides: Row = {}): Row => ({
    user_id: UID,
    coin,
    exchange_type: 'CROSSEX',
    price: '10',
    balance: '0',
    upnl: '0',
    equity: '0',
    available_balance: '0',
    borrowing_initial_margin: '0',
    borrowing_maintenance_margin: '0',
    ...overrides,
  });

  const fillOrder = (o: (typeof orders)[number], filled: string) => {
    const prev = new D(o.executed_qty);
    const delta = new D(filled).minus(prev).times(o.side === 'BUY' ? 1 : -1);
    qtyBySym[o.symbol] = new D(qtyBySym[o.symbol] ?? '0').plus(delta).toFixed();
    o.executed_qty = filled;
    o.executed_avg_price = o.price;
    o.state = new D(filled).eq(o.qty) ? 'FILLED' : 'PARTIALLY_FILLED';
    o.update_time = String(now());
  };

  const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
    new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } });

  const fetchMock: typeof fetch = async (input, init) => {
    state.httpCalls++;
    const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
    const path = url.pathname.replace(/^.*\/crossex\//, '');
    const method = (init?.method ?? 'GET').toUpperCase();
    if (method === 'GET' && path === 'accounts') {
      state.accountCalls++;
      const waiting = state.onAccountRead();
      if (waiting) await waiting;
      if (state.accountError) throw state.accountError;
      return json({
        user_id: UID,
        position_mode: 'SINGLE',
        account_mode: 'CROSS_EXCHANGE',
        margin_balance: state.equity,
        initial_margin: state.initialMargin,
        maintenance_margin: state.maintenanceMargin,
        initial_margin_rate: state.openBlocked ? '0.9' : '20',
        maintenance_margin_rate: '50',
        available_margin: state.available,
        assets: [usdtAssetFrame(state.usdtAssetOverrides), ...state.extraAssets],
      });
    }
    if (method === 'GET' && path === 'positions') {
      return json([positionFrame(SYM_A), positionFrame(SYM_B), ...state.peerPositions]);
    }
    if (method === 'GET' && path === 'open_orders') {
      const live = orders.filter(o => !['FILLED', 'CANCELLED', 'REJECT'].includes(o.state));
      return json([...live, ...state.extraOpenOrders], 200, state.openOrdersHeaders);
    }
    if (method === 'GET' && path === 'positions/leverage') {
      return json({
        ...Object.fromEntries(state.peerPositions.map(p => [String(p.symbol), p.leverage])),
        [SYM_A]: state.leverageA,
        [SYM_B]: state.leverageB,
        GATE_FUTURE_KORU_USDT: '5',
        BINANCE_FUTURE_KORU_USDT: '5',
        OKX_FUTURE_KORU_USDT: '5',
      });
    }
    if (method === 'GET' && path.startsWith('orders/')) {
      const key = decodeURIComponent(path.slice('orders/'.length));
      if (state.hideOrders) return json({ label: 'ORDER_NOT_FOUND' }, 404);
      const found = orders.find(o => o.order_id === key || o.text === key);
      if (!found) return json({ label: 'ORDER_NOT_FOUND' }, 404);
      return json({ ...found });
    }
    if (method === 'GET' && path === 'history_trades') {
      const symbol = url.searchParams.get('symbol');
      const rows = state.historyTrades.filter(o => !symbol || o.symbol === symbol);
      return state.tradePage?.(url, rows) ?? json(rows, 200, state.historyHeaders);
    }
    if (method === 'GET' && path === 'history_orders') {
      if (state.hideOrders) return json([]);
      const text = url.searchParams.get('text');
      const orderId = url.searchParams.get('order_id');
      const found = orders.filter(o => (!text || o.text === text) && (!orderId || o.order_id === orderId));
      return json(found.map(o => ({ ...o })));
    }
    if (method === 'POST' && path === 'orders') {
      const body = JSON.parse(String(init?.body ?? '{}')) as Row;
      state.placeCalls++;
      const order = {
        ...body,
        user_id: UID,
        order_id: String(2249225362479870 + orders.length + 1),
        text: String(body.text),
        symbol: String(body.symbol),
        side: String(body.side),
        type: String(body.type ?? 'LIMIT'),
        time_in_force: String(body.time_in_force ?? 'POC'),
        exchange_type: String(body.symbol) === SYM_A ? venueA : venueB,
        business_type: 'FUTURE',
        attribute: 'COMMON',
        position_side: 'NONE',
        position_mode: 'SINGLE',
        reduce_only: String(body.reduce_only),
        price: String(body.price),
        qty: String(body.qty),
        state: 'OPEN',
        executed_qty: '0',
        executed_avg_price: '0',
        update_time: String(now()),
      };
      orders.push(order);
      state.onPlaceOrder(order);
      return json({ ...order });
    }
    if (method === 'DELETE' && path.startsWith('orders/')) {
      const orderId = decodeURIComponent(path.slice('orders/'.length));
      const found = orders.find(o => o.order_id === orderId);
      state.cancelCalls++;
      if (!found) return json({ label: 'TRADE_ORDER_NOT_FOUND_ERROR' }, 404);
      state.onCancelOrder(found);
      return json({ ...found });
    }
    return json({ label: 'UNEXPECTED_PATH', path }, 500);
  };

  const socketFactory = (url: string): WebSocket => {
    const ws = new FakeSocket();
    if (url.includes('/public')) {
      publicWs = ws;
      ws.onSend = raw => {
        if (raw === 'ping') { ws.push('pong'); return; }
        const msg = JSON.parse(raw) as Row;
        if (msg.channel === 'mark_price') publishPublic();
      };
    } else {
      privateWs = ws;
      ws.onSend = raw => {
        const msg = JSON.parse(raw) as Row;
        const { event, channel, payload, request_id } = msg;
        if (event === 'ping') { ws.push({ event, channel: 'crossex.pong' }); return; }
        if (event === 'login') {
          const sign = createHmac('sha512', CREDS.secret).update('channel=&event=login&time=' + String(msg.time)).digest('hex');
          const p = payload as Row;
          assert.equal(p.sign, sign);
          ws.push({ event: 'login', result: { code: '100000' }, payload: { conn_id: 'c1', user_id: UID } });
          return;
        }
        if (event === 'subscribe') {
          ws.push({ event: 'subscribe', channel, result: { code: '100000' }, payload });
          return;
        }
        if (event === 'api' && channel === 'place_order') {
          const p = payload as Row;
          state.placeCalls++;
          const order = {
            ...p,
            user_id: UID,
            order_id: String(2249225362479870 + orders.length + 1),
            text: String(p.text),
            symbol: String(p.symbol),
            side: String(p.side),
            type: String(p.type ?? 'LIMIT'),
            time_in_force: String(p.time_in_force ?? 'POC'),
            exchange_type: String(p.symbol) === SYM_A ? venueA : venueB,
            business_type: 'FUTURE',
            attribute: 'COMMON',
            position_side: 'NONE',
            position_mode: 'SINGLE',
            reduce_only: String(p.reduce_only),
            price: String(p.price),
            qty: String(p.qty),
            state: 'OPEN',
            executed_qty: '0',
            executed_avg_price: '0',
            update_time: String(now()),
          };
          orders.push(order);
          state.onPlaceOrder(order);
          ws.push({ time: msg.time, time_ms: now(), channel, event: 'api', request_id, result: { code: '100000' }, payload: { ...order } });
          return;
        }
        if (event === 'api' && channel === 'cancel_order') {
          const orderId = String(payload);
          const found = orders.find(o => o.order_id === orderId)!;
          state.cancelCalls++;
          state.onCancelOrder(found);
          ws.push({ time: msg.time, time_ms: now(), channel, event: 'api', request_id, result: { code: '100000' }, payload: { ...found } });
        }
      };
    }
    queueMicrotask(() => ws.onopen?.());
    return ws as unknown as WebSocket;
  };

  const store = ledgerStore();
  const primary = openLedger(dir, () => {}, undefined, now, undefined, store);
  if (opts?.besidePepe) primary.update(s => {
    s.binding = { uid: UID, fingerprint: fingerprint(CREDS) };
    s.activePair = PEPE_PAIR;
    setOwnedSymbol(s, PEPE_PAIR.legA.symbol, '90000');
    setOwnedSymbol(s, PEPE_PAIR.legB.symbol, '-90000000');
  });
  const book = opts?.besidePepe ? openLedger(dir, () => {}, undefined, now, undefined, store, digest(pairKey(pair)), pair) : primary;
  const plan = makePepePlan(opts?.planOverrides);
  const t0 = now();
  book.update(s => {
    s.binding = { uid: UID, fingerprint: fingerprint(CREDS) };
    s.activePair = pair;
    setOwnedSymbol(s, SYM_A, ownedA);
    setOwnedSymbol(s, SYM_B, ownedB);
    s.job = {
      id: 'job-pepe',
      status: 'running',
      message: '',
      done,
      startOwned: '0',
      batches: 4,
      nextAt: t0,
      createdAt: t0 - 60_000,
      updatedAt: t0,
      validUntil: t0 + 86_400_000,
      pending: null,
      lastOrders: [],
      plan,
    };
    grantAutoResume(s.job);
    s.job.autoResume!.continuousRepriceUntil = s.job.validUntil;
  });

  const makeApi = (guard?: () => void): CrossExClient => {
    const raw = createClient(CREDS, fetchMock, guard, UID, socketFactory,
      () => [SYM_A, SYM_B, ...state.peerPositions.map(p => String(p.symbol))]);
    const wrapped: CrossExClient = {
      ...raw,
      readBackoff: () => state.readBackoffMs,
      account: raw.account.bind(raw),
      history: raw.history.bind(raw),
      place: raw.place.bind(raw),
      cancel: raw.cancel?.bind(raw),
      lookup: raw.lookup.bind(raw),
      proveMissing: raw.proveMissing.bind(raw),
      setLeverage: raw.setLeverage.bind(raw),
      openMaker: raw.openMaker?.bind(raw),
    };
    if (!state.portfolioDebit) return wrapped;
    return portfolioClient(wrapped, {
      self: () => book.state,
      peers: () => [],
      availableDebit: () => state.portfolioDebit!,
      observe(a) { state.observedAccounts.push(a.at); },
    });
  };

  const specs = createSpecHistory();
  const makeSpecB = (at: number) => {
    const raw = state.protectionBookSpecB
      ? { ...state.protectionBookSpecB, at }
      : { at, value: '1', decimalSize: false };
    return specs.begin(SYM_B)(raw);
  };
  const revokeSpecB = () => { specs.begin(SYM_B)(undefined); };

  const readPair = async () => {
    const at = now();
    return {
      gate: pepeQuote(PEPE_PAIR.legA, at, { bid: state.quoteBidA, ask: state.quoteAskA }),
      short: pepeQuote(PEPE_PAIR.legB, at, { bid: state.quoteBidB, ask: state.quoteAskB, bookSpec: makeSpecB(at) }),
    };
  };

  // 对齐真实 createMarket().protectionPair() 契约：返回 at: 0, markAt: 0（不含盘口与标记价，须由 live WS 注入）
  const protectionPair = async () => {
    state.protectionCalls++;
    if (state.protectionError) throw state.protectionError;
    const at = now();
    const specB = makeSpecB(at);
    const gateBase = pepeQuote(PEPE_PAIR.legA, at, {
      bid: state.quoteBidA, ask: state.quoteAskA,
      capacity: state.protectionCapacity,
      capacityError: state.protectionCapacityError,
      capacityUnavailable: state.protectionCapacityUnavailable,
    });
    const shortBase = pepeQuote(PEPE_PAIR.legB, at, {
      bid: state.quoteBidB, ask: state.quoteAskB,
      capacity: state.protectionCapacity,
      capacityError: state.protectionCapacityError,
      capacityUnavailable: state.protectionCapacityUnavailable,
      bookSpec: specB,
    });
    return {
      gate: { ...gateBase, at: 0, bids: [], asks: [], bid: null, ask: null, mark: null, markAt: 0 },
      short: { ...shortBase, at: 0, bids: [], asks: [], bid: null, ask: null, mark: null, markAt: 0 },
    };
  };

  const runtime: Runtime = {
    book,
    reads: privateReads(book),
    now,
    pause: async ms => { t.mock.timers.tick(ms); },
    stopping: () => false,
    market: {
      read: readPair,
      readPair,
      protectionPair,
      isBookCurrent: q => specs.current(q),
    },
    client: makeApi,
    async prepareMaker() {
      const cur = runtime.link;
      if (cur?.ws.alive && cur.job === book.state.job!.id && cur.binding === book.state.bindingVersion) return;
      cur?.close();
      const api = makeApi();
      // Prime UID on raw client before openMaker
      await api.account();
      runtime.link = await connectMaker(
        (notify, lost) => api.openMaker!((channel, row, at) => {
          if (opts?.watchSettled && (channel === 'order' || channel === 'usertrades')) {
            checkLateRouterEvidence(book, row, channel === 'usertrades', now());
          }
          notify(channel, row, at);
        }, lost),
        book.state.job!.id,
        book.state.bindingVersion,
        undefined,
        undefined,
        now,
      );
    },
    async cancelMaker(intent, orderId) {
      const api = makeApi(() => {});
      const link = runtime.link;
      const ws = link?.ws.alive && link.job === book.state.job?.id && link.binding === book.state.bindingVersion ? link.ws : undefined;
      await api.cancel!(intent, orderId, { uid: UID, intent, orderId, record() {} }, ws);
    },
    checkL205BeforeOpen() {
      if (state.checkL205Error) throw state.checkL205Error;
    },
  };
  t.after(() => {
    runtime.link?.close();
    book.close();
    if (book !== primary) primary.close();
    rmSync(dir, { recursive: true, force: true });
  });

  return {
    dir,
    book,
    primary,
    runtime,
    state,
    orders,
    qtyBySym,
    posIdBySym,
    posCreatedBySym,
    pushPrivate,
    publishPublic,
    positionFrame,
    usdtAssetFrame,
    auxZeroAssetFrame,
    fillOrder,
    revokeSpecB,
    get privateWs() { return privateWs; },
    get publicWs() { return publicWs; },
  };
}

function queueHarness(t: TestContext, makerLeg: 'A' | 'B' = 'B', qty = '8000000', portfolioDebit?: string) {
  const h = makeRealPepeHarness(t, {
    portfolioDebit,
    planOverrides: {
      qty, slice: '50000', intervalSec: 2, spreadBps: '1', slippageBps: '10',
      makerLeg, hedgeOrderType: 'market',
    },
    watchSettled: true,
  });
  const hedge = (o: typeof h.orders[number]) => {
    if (o.type !== 'MARKET') return;
    o.price = '';
    h.fillOrder(o, o.qty);
    o.executed_avg_price = makerLeg === 'B' ? h.state.quoteAskA : h.state.quoteBidB;
  };
  h.state.onPlaceOrder = hedge;
  return Object.assign(h, { hedge });
}

test('CX-PEPE-LATE 对冲核仓期间仅完整同号逐笔可通过，争议、换仓、插入普通写和撤权均停止', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: 1_800_000_100_000 });
  for (const mode of ['late', 'early', 'price', 'qty', 'amount', 'other', 'partial', 'unverified', 'revoke', 'change', 'replace', 'old'] as const) {
    const h = queueHarness(t);
    let pushed = false;
    h.state.onPlaceOrder = o => {
      if (o.type !== 'MARKET') return h.fillOrder(o, o.qty);
      h.hedge(o);
      o.executed_avg_price = '0.0038296';
      o.executed_amount = mode === 'amount' ? '191.4843107' : '191.4843108';
      const push = () => {
        if (pushed) return;
        pushed = true;
        const a = { user_id: UID, order_id: o.order_id, symbol: o.symbol, side: o.side, text: o.text, transaction_id: '501',
          qty: '6892', price: '0.0038296', create_time: String(Date.now() - (mode === 'old' ? 31000 : 0)) };
        const b = { ...a, transaction_id: '502', qty: mode === 'qty' ? '43109' : '43108',
          price: mode === 'price' ? '0.0038298' : '0.0038297',
          order_id: mode === 'other' ? '999' : o.order_id, side: mode === 'unverified' ? undefined : o.side };
        h.pushPrivate('usertrades', a);
        h.pushPrivate('usertrades', a);
        if (mode === 'change') h.book.update(() => {});
        if (mode === 'revoke') h.book.update(s => { delete s.job!.autoResume; });
        if (mode === 'replace') h.posIdBySym[SYM_A] = '99999';
        if (mode !== 'partial') h.pushPrivate('usertrades', b);
      };
      if (mode === 'early') push();
      else h.state.onAccountRead = () => { if (!h.book.state.job?.pending) push(); };
    };
    await executePairBatch(h.runtime);
    const job = h.book.state.job!;
    const msg = mode + ' ' + job.message;
    assert.equal(pushed, true, msg);
    assert.deepEqual(h.orders.map(o => o.executed_qty), ['50000000', '50000'], msg);
    assert.equal(job.done, '90330', msg);
    assert.equal(job.batches, 5, msg);
    assert.equal(job.lastOrders.length, 2, msg);
    assert.equal(job.lastOrders[0]!.average, '0.0038296', msg);
    if (mode === 'early' || mode === 'late') {
      assert.equal(job.status, 'running', msg);
      assert.equal(job.genericRepair, undefined, msg);
      assert.ok(job.autoResume?.generic, msg);
      assert.equal(job.pushChecks?.length ?? 0, 0, msg);
    } else {
      assert.equal(job.status, 'review', msg);
      if (['price', 'qty', 'amount', 'other'].includes(mode)) {
        assert.match(job.message, /对冲原号迟到回报与结算记录冲突/, msg);
        assert.equal(job.autoResume, undefined, msg);
        assert.ok(h.book.hedgeDisputed(h.orders[1]!.text), msg);
        markRestart(h.book, Date.now());
        assert.equal(autoResumeAt(h.book.state), null, msg);
      }
    }
  }
});

test('CX-TRADE-SOURCE 早到缺身份、旧库无凭据和同户跨组反证均不能拼成可信逐笔', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: 1_800_000_100_000 });
  for (const mode of ['trusted', 'no-side', 'no-id', 'legacy', 'peer', 'peer-conflict'] as const) {
    const h = queueHarness(t);
    const source = queueHarness(t);
    source.book.update(s => { s.bindingVersion = h.book.state.bindingVersion; s.job!.id = 'job-pepe-peer'; });
    const peer = privateReads(source.book, Date.now, undefined, () => [h.book]);
    let pushed = false;
    h.state.onPlaceOrder = o => {
      if (o.type !== 'MARKET') return h.fillOrder(o, o.qty);
      h.hedge(o);
      o.executed_avg_price = '0.0038296';
      o.executed_amount = '191.4843108';
      const a = { user_id: UID, order_id: o.order_id, symbol: o.symbol, side: o.side, text: o.text, transaction_id: '501',
        qty: '6892', price: '0.0038296', create_time: String(Date.now()) };
      const b = { ...a, transaction_id: '502', qty: '43108', price: mode === 'peer-conflict' ? '0.0038298' : '0.0038297' };
      if (!mode.startsWith('peer')) h.pushPrivate('usertrades', { ...a,
        side: mode === 'no-side' ? undefined : a.side, order_id: mode === 'no-id' ? undefined : a.order_id });
      if (mode === 'legacy') h.book.update(s => { delete s.pendingTrades['trade-501']!.verifiedTrade; });
      h.state.onAccountRead = () => {
        if (pushed || h.book.state.job?.pending) return;
        pushed = true;
        if (mode.startsWith('peer')) peer.routerVeto([a, b], true);
        else h.pushPrivate('usertrades', b);
      };
    };
    await executePairBatch(h.runtime);
    const job = h.book.state.job!;
    const label = mode + ' ' + job.message;
    assert.ok(pushed, label);
    assert.equal(job.status, mode === 'trusted' ? 'running' : 'review', label);
    assert.equal(job.done, '90330', label);
    assert.equal(h.state.placeCalls, 2, label);
    if (mode === 'peer-conflict') assert.match(job.message, /对冲原号迟到回报与结算记录冲突/, label);
    else if (mode !== 'trusted') assert.match(job.message, /账本已变化/, label);
  }
});

// 同毫秒内的排列没有意义。第一组四笔共 39086，第二组两笔共 10914。
const sixFills = [
  ['31861', '0.0038959', -1], ['1577', '0.0038959', -1], ['4236', '0.0038959', -1],
  ['1412', '0.003896', -1], ['10176', '0.003896', 0], ['738', '0.003896', 0],
] as const;

async function sixthPlaceBatch(t: TestContext, legacy: boolean, early = false, shortEcho?: 'before' | 'during' | 'after',
  fills?: ReadonlyArray<readonly [string, string, number]>) {
  const h = makeRealPepeHarness(t, {
    ownedA: '8617000', ownedB: '-8617000000', done: '450000', watchSettled: true,
    planOverrides: { qty: '2000000', slice: '50000', makerLeg: 'B', hedgeOrderType: 'market', intervalSec: 2 },
  });
  h.book.update(s => { s.job!.startOwned = '8167000'; s.job!.batches = 9; });
  h.state.quoteBidA = '0.003895';
  h.state.quoteAskA = '0.003896';
  h.state.quoteBidB = '0.000003895';
  h.state.quoteAskB = '0.0000038951';
  h.state.onPlaceOrder = order => {
    const hedge = order.type === 'MARKET';
    if (hedge) order.price = '';
    h.fillOrder(order, order.qty);
    if (hedge) order.executed_avg_price = shortEcho ? '0.003895924652' : '0.003895';
    order.executed_amount = hedge ? '194.7962326' : new D(order.price).times(order.qty).toFixed();
    const trade = (transaction_id: string, qty: string, price: string) => ({
      user_id: UID, symbol: order.symbol, side: order.side, order_id: order.order_id,
      text: order.text, transaction_id, qty, price, create_time: String(Date.now()),
    });
    if (!hedge) {
      h.state.historyTrades.push(trade('500', order.qty, order.price));
      return;
    }
    const rows = fills ? fills.map(([qty, price, offset], i) => ({
      ...trade(String(501 + i), qty, price), create_time: String(Date.now() + offset),
    })) : [trade('501', '37674', '0.0038959'), trade('502', '12326', '0.003896')];
    const [a, b] = rows;
    h.state.historyTrades.push(...rows);
    if (early) {
      h.pushPrivate('usertrades', a);
      h.pushPrivate('usertrades', b);
      h.pushPrivate('order', { ...order, executed_avg_price: '0.003895924652' });
      return;
    }
    h.state.onAccountRead = () => {
      if (h.book.state.job!.pending) return;
      h.state.onAccountRead = () => {};
      if (shortEcho) {
        const echo = () => {
          const revision = h.book.revision;
          h.pushPrivate('order', { ...order, executed_avg_price: '0.003895' });
          assert.equal(h.book.revision, revision, shortEcho);
        };
        if (shortEcho === 'before') echo();
        h.pushPrivate('usertrades', a);
        if (shortEcho === 'during') echo();
        h.pushPrivate('usertrades', b);
        if (shortEcho === 'after') echo();
        return;
      }
      h.pushPrivate('usertrades', a);
      if (!legacy) {
        h.pushPrivate('usertrades', b);
        h.pushPrivate('order', { ...order, executed_avg_price: '0.003895924652' });
        return;
      }
      // 模拟旧版只留前缀和争议位，触发争议的最后一笔没有写入逐笔表。
      h.book.update(s => {
        markDisputedHedge(s, s.job!.lastOrders[0]);
        delete s.job!.autoResume;
        s.job!.status = 'review';
        s.job!.nextAt = null;
      });
    };
  };
  await executePairBatch(h.runtime);
  const j = h.book.state.job!;
  assert.equal(j.done, '500000', j.message);
  assert.equal(j.batches, 10);
  assert.equal(h.book.state.ownedBySymbol![SYM_A], '8667000');
  assert.equal(h.book.state.ownedBySymbol![SYM_B], '-8667000000');
  assert.equal(h.state.placeCalls, 2);
  return h;
}

test('CX-PEPE-TENTH 第十批六位均价与同额精确回声不误停，后续计划仍须重新核验', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: 1_800_000_100_000 });
  for (const early of [true, false]) {
    const h = await sixthPlaceBatch(t, false, early);
    const j = h.book.state.job!;
    assert.equal(j.status, 'running', j.message);
    assert.ok(j.autoResume?.generic);
    assert.equal(j.genericRepair, undefined);
    assert.equal(h.book.hedgeDisputed(h.orders[1].text), false);
  }
});

test('CX-PEPE-ECHO 精确均价先结清，核仓期间六位同额回声早于逐笔或穿插到达均不改版本', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: 1_800_000_100_000 });
  for (const timing of ['before', 'during', 'after'] as const) {
    const h = await sixthPlaceBatch(t, false, false, timing);
    assert.equal(h.book.state.job!.status, 'running', h.book.state.job!.message);
    assert.ok(h.book.state.job!.autoResume?.generic);
    assert.equal(h.book.state.job!.genericRepair, undefined);
    assert.equal(h.book.hedgeDisputed(h.orders[1].text), false);
  }
});

const MAGMA_PAIR: PairConfig = {
  id: 'spread', ratioMode: 'qty', ratio: '1',
  legA: { venue: 'BYBIT', symbol: 'BYBIT_FUTURE_MAGMA_USDT', side: 'LONG' },
  legB: { venue: 'BINANCE', symbol: 'BINANCE_FUTURE_MAGMA_USDT', side: 'SHORT' },
};

// 只减首腿已记，第二腿 3 笔共 5 枚。交易价格和时间均为替身数据。
async function pendingMagma(t: TestContext, old = true, late?: { sources: boolean[]; progressFirst: boolean }, short = false,
  besidePepe = false) {
  const pair = MAGMA_PAIR;
  const h = makeRealPepeHarness(t, {
    ownedA: '38', ownedB: '-38', done: '99', watchSettled: true, besidePepe,
    planOverrides: { pair, action: 'close', short: 'BINANCE', qty: '137', slice: '5',
      makerLeg: 'A', hedgeOrderType: 'market', spreadBps: '-30' },
  });
  h.book.update(s => { s.job!.startOwned = '137'; });
  const quote = (leg: LegSpec, bid: string, ask: string) => {
    const q = pepeQuote(leg, Date.now(), { bid, ask, step: '1', tick: '0.00001' });
    delete q.bookSpec;
    q.rule!.min = '1';
    return q;
  };
  const read = async () => ({ gate: quote(pair.legA, '3.32879', '3.3288'), short: quote(pair.legB, '3.32951', '3.32952') });
  h.runtime.market = { read, readPair: read };
  h.state.onPlaceOrder = order => {
    const hedge = order.type === 'MARKET';
    if (hedge) order.price = '';
    h.fillOrder(order, order.qty);
    order.executed_avg_price = hedge ? (short ? '3.32331' : '3.32951') : order.price;
    order.executed_amount = hedge ? (short ? '16.61657' : '16.64759') : new D(order.price).times(order.qty).toFixed();
    const trade = (transaction_id: string, qty: string, price: string) => ({
      user_id: UID, symbol: order.symbol, side: order.side, order_id: order.order_id,
      text: order.text, transaction_id, qty, price, create_time: String(Date.now()),
    });
    if (!hedge) { h.state.historyTrades.push(trade('500', '5', order.price)); return; }
    const fills = short
      ? [trade('501', '2', '3.32316'), trade('502', '2', '3.3234'), trade('503', '1', '3.32345')]
      : [trade('501', '2', '3.32952'), trade('502', '2', '3.32952'), trade('503', '1', '3.32951')];
    if (short) fills[0].create_time = fills[1].create_time = String(Date.now() - 1);
    h.state.historyTrades.push(...fills);
    const progress = short ? { ...order, state: 'PARTIALLY_FILLED', executed_qty: '4', update_time: fills[0].create_time,
      executed_avg_price: '3.3232', executed_amount: '13.29312' } : { ...order, state: 'PARTIALLY_FILLED', executed_qty: '2',
      executed_avg_price: '3.32952', executed_amount: '6.65904' };
    if (late) {
      h.state.onAccountRead = () => {
        if (h.book.state.job!.pending) return;
        h.state.onAccountRead = () => {};
        const segment = () => {
          for (const peer of late.sources) checkLateRouterEvidence(h.book, progress, false, Date.now(), peer);
        };
        if (late.progressFirst) segment();
        for (const row of fills) checkLateRouterEvidence(h.book, row, true, Date.now());
        if (!late.progressFirst) segment();
      };
      return;
    }
    h.pushPrivate('order', progress);
    for (const row of fills) h.pushPrivate('usertrades', row);
    // 旧版同毫秒两笔等价成交不能定位到单一成交号，终态核额留下冲突位。
    if (old && !short) h.book.update(s => { s.pendingConflict = true; });
  };
  await executePairBatch(h.runtime);
  if (besidePepe) {
    h.state.peerPositions = [PEPE_PAIR.legA, PEPE_PAIR.legB].map((leg, i) => h.positionFrame(pair.legA.symbol, {
      symbol: leg.symbol, exchange_type: leg.venue, position_id: String(8001 + i),
      position_qty: h.primary.state.ownedBySymbol![leg.symbol], position_value: '300',
    }));
  }
  const s = h.book.state;
  if (!old) return h;
  assert.equal(s.pendingConflict, true, s.job?.message);
  assert.equal(s.pendingFill, '5');
  assert.equal(s.ownedBySymbol![pair.legB.symbol], '-38');
  assert.equal(s.job!.done, '104');
  assert.equal(Object.keys(s.pendingTrades).length, 3);
  assert.equal(h.book.currentExecutions(5).length, 1);
  assert.equal(h.state.placeCalls, 2);
  return h;
}

test('CX-CLOSE-LATE 已记账后本组分段与逐笔先后次序不影响核额，别组只能否决', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: 1_800_000_100_000 });
  const results = [];
  const cases = [
    { sources: [false], progressFirst: true }, { sources: [false], progressFirst: false },
    { sources: [true], progressFirst: true }, { sources: [true], progressFirst: false },
    { sources: [true, false], progressFirst: true }, { sources: [false, true], progressFirst: true },
  ];
  for (const scenario of cases) {
    const { book, state, orders, runtime } = await pendingMagma(t, false, scenario);
    const veto = book.state.hedgeVeto, key = orders[1].text;
    assert.equal(veto?.progressAmounts?.[key]?.['2'], '6.65904');
    assert.equal(Object.keys(veto?.trades?.[key] ?? {}).length, 3);
    // 收尾核仓期间账本版本有变时，沿用原检查重新核仓。只用既有授权，不为测试重授。
    const due = autoResumeAt(book.state);
    if (due !== null) {
      t.mock.timers.tick(Math.max(0, due - Date.now()));
      await runAutoResume({ runtime, lock: async () => {}, checkLock() {}, guardL205() {} });
    }
    assert.equal(state.placeCalls, 2);
    results.push([book.state.job!.status, !!veto?.progressProofs?.[key]?.['2'], !!veto?.missingProgress, book.hedgeDisputed(key)]);
  }
  const own = ['running', true, false, false], peer = ['review', false, true, true];
  assert.deepEqual(results, [own, own, peer, peer, own, own]);
});

test('CX-MAGMA-PENDING 同毫秒同量同价分笔不因成交编号互换而误停', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: 1_800_000_100_000 });
  const h = await pendingMagma(t, false);
  assert.equal(h.book.state.job!.status, 'running', h.book.state.job!.message);
  assert.equal(h.book.currentExecutions(5).length, 2);
  assert.equal(h.book.state.ownedBySymbol![MAGMA_PAIR.legB.symbol], '-33');
  assert.equal(h.state.placeCalls, 2);
});

// 升级前原号已在首轮核对到全量逐笔，唯独分段均价按五位核对失败。
async function previousSegmentRefusal(t: TestContext, besidePepe = false) {
  const h = await pendingMagma(t, true, undefined, true, besidePepe);
  const { book } = h, trace = new StopTrace();
  if (besidePepe) {
    const other = h.state.historyTrades.at(-1)!;
    for (let i = 1; i <= 23; i++) h.state.historyTrades.push({ ...other, text: 'unrelated-' + i,
      order_id: String(6600 + i), transaction_id: String(8000 + i) });
  }
  assert.equal(book.state.pendingCloseVeto, undefined);
  assert.equal(book.state.pendingProgressProofs?.['4']?.id, book.state.pendingId);
  book.update(s => { s.hedgeVeto!.hardConflict = s.hedgeVeto!.confirmedConflict = true; });
  trace.scope = book.stopScope();
  trace.step('progress', 'hedge');
  trace.rows = 26;
  trace.matched = 3;
  trace.matchedQty = '5';
  trace.matchedAmount = '16.61657';
  book.refuse({ requestId: 'previous-rejection', operation: 'control', hash: 'old', subject: 'tester' },
    '中间成交进度未核清，请核对分段数量、均价和累计金额', Date.now(), trace);
  return h;
}

test('CX-MAGMA-SEGMENT 升级带入旧分段硬冲突，重启、回滚重试及请求重放仅补记一次', t => verifyPendingStop(t, true));
test('CX-MAGMA-PENDING 只减第二腿未记账，人工两轮复核后仅补记原对冲，保留仓位并停止', t => verifyPendingStop(t, false));

async function verifyPendingStop(t: TestContext, short: boolean) {
  t.mock.timers.enable({ apis: ['Date'], now: 1_800_000_100_000 });
  const h = short ? await previousSegmentRefusal(t, true) : await pendingMagma(t);
  if (!short) assert.equal(reviewBatch(h.book), 'pending-close', h.book.state.job!.message);
  const key = pairKey(MAGMA_PAIR);
  h.runtime.link?.close();
  h.book.close();
  if (short) h.primary.close();
  if (short) t.mock.timers.tick(14 * 3600_000);
  saveCredentials(h.dir, CREDS);
  const open = () => openCrossEx({ dir: h.dir, assertWriter() {}, now: Date.now, pause: h.runtime.pause,
    holdLocks: async () => ({ release() {} }), market: h.runtime.market,
    clientFactory: (_creds, _fetch, guard) => h.runtime.client(guard),
  });
  let service = open();
  try {
    await service.tick();
    const view = await service.state('BINANCE', 'tester', { pair: MAGMA_PAIR });
    assert.equal(view.reviewBatch, 'pending-close', view.job?.message);
    assert.doesNotMatch(view.job!.message, /正在自动核对/);
    assert.equal(view.autoRecovering, false);
    assert.equal(view.job!.autoResume, undefined);
    const snapshot = service.readonlyStateForPair(key)!;
    const diag = (readTokenCrossExStateView(snapshot) as { job: { genericRepair: { stopReview: {
      pendingClose?: boolean; hedge: { retained: { fullAmountMatches: boolean; count: number; knownAmount: string };
        progress: { filled: string }[] };
    } } } }).job.genericRepair.stopReview;
    assert.equal(diag?.pendingClose, true);
    assert.equal(diag?.hedge.retained.fullAmountMatches, true);
    assert.equal(diag?.hedge.retained.count, 3);
    assert.equal(diag?.hedge.retained.knownAmount, short ? '16.61657' : '16.64759');
    assert.equal(diag?.hedge.progress[0]?.filled, short ? '4' : '2');
    assert.doesNotMatch(JSON.stringify(diag), /cx-m-|cx-i-|trade-501|orderId|tradeId|user_id|bindingVersion/);
    const body = { action: 'stop', requestId: 'magma-pending-stop', confirm: true, revision: view.revision,
      bindingVersion: view.bindingVersion, jobId: view.job!.id, sessionScope: view.sessionScope, portfolioKey: key,
      pendingText: view.job!.pending!.text, pendingId: view.pendingId };
    const send = (extra = {}) => service.command('control', { ...body, ...extra }, 'tester');
    await assert.rejects(send({ requestId: 'magma-wrong-id', pendingId: '903' }), /已变化/);
    await assert.rejects(send({ requestId: 'magma-wrong-original', pendingText: 'stale' }), /已变化/);
    await assert.rejects(send({ requestId: 'magma-unacknowledged', pendingText: undefined, pendingId: undefined }), /已变化/);
    await assert.rejects(send({ requestId: 'magma-old-revision', revision: view.revision - 1 }), /已变化/);
    if (short) {
      h.state.historyHeaders = { 'x-pagination-total': '45' };
      await assert.rejects(send({ requestId: 'magma-short-page' }), /成交明细不完整/);
      h.state.historyHeaders = {};
      service.close();
      service = open();
      await service.tick();
      const retry = await service.state('BINANCE', 'tester', { pair: MAGMA_PAIR });
      assert.equal(retry.reviewBatch, 'pending-close', retry.job?.message);
      Object.assign(body, { revision: retry.revision, sessionScope: retry.sessionScope });
    }
    const blocker = new DatabaseSync(join(h.dir, 'crossex-koru.sqlite'));
    try {
      blocker.exec("CREATE TRIGGER fail_pending BEFORE UPDATE ON executions WHEN json_type(NEW.payload, '$._stopReview') IS NOT NULL BEGIN SELECT RAISE(ABORT, 'failed'); END");
      await assert.rejects(send({ requestId: 'magma-write-fail' }));
      assert.equal(blocker.prepare('SELECT COUNT(*) AS n FROM executions').get()?.n, 1);
      assert.equal(service.readonlyStateForPair(key)!.pendingConflict, true);
      assert.equal(service.readonlyStateForPair(key)!.ownedBySymbol![MAGMA_PAIR.legB.symbol], '-38');
      assert.equal(service.readonlyStateForPair(key)!.stopReview?.lastFailure?.check, 'commit');
      blocker.exec('DROP TRIGGER fail_pending');
    } finally { blocker.close(); }
    const reads = h.state.accountCalls;
    const receipt = await send();
    assert.match(receipt.message, /补记/);
    assert.deepEqual(await send(), receipt);
    assert.equal(h.state.accountCalls - reads, 2);
    service.close();
    service = open();
    assert.deepEqual(await send(), receipt);
    await service.tick();
    const s = service.readonlyStateForPair(key)!;
    assert.equal(s.job!.status, 'stopped');
    assert.equal(s.job!.autoResume, undefined);
    assert.equal(s.job!.pending, null);
    assert.equal(s.job!.done, '104');
    assert.equal(s.ownedBySymbol![MAGMA_PAIR.legA.symbol], '33');
    assert.equal(s.ownedBySymbol![MAGMA_PAIR.legB.symbol], '-33');
    if (short) {
      const peer = service.readonlyStateForPair(pairKey(PEPE_PAIR))!;
      assert.equal(peer.ownedBySymbol![PEPE_PAIR.legA.symbol], '90000');
      assert.equal(peer.ownedBySymbol![PEPE_PAIR.legB.symbol], '-90000000');
    }
    assert.equal(s.pendingConflict, false);
    assert.equal(s.inBatch, false);
    const db = new DatabaseSync(join(h.dir, 'crossex-koru.sqlite'), { readOnly: true });
    try {
      const rows = db.prepare("SELECT json_type(payload, '$._stopReview') AS audit, json_extract(payload, '$._hedgeConflict') AS disputed FROM executions ORDER BY rowid").all();
      assert.deepEqual(rows.map(r => [r.audit, r.disputed]), [['object', null], ['object', 1]]);
      if (short) {
        const original = db.prepare("SELECT json_extract(payload, '$._stopReview') AS review FROM executions ORDER BY rowid DESC LIMIT 1").get();
        const audit = JSON.parse(String(original!.review));
        assert.equal(audit.hardConflict, true);
        assert.equal(audit.confirmedConflict, true);
        assert.equal(audit.segment.average, '3.3232');
        assert.equal(audit.segment.exact, '3.32328');
        assert.equal(audit.segment.amount, '13.29312');
        assert.ok(audit.segment.rejectedAt);
      }
    } finally { db.close(); }
    assert.equal(h.state.placeCalls, 2);
    assert.equal(h.state.cancelCalls, 0);
  } finally { service.close(); }
}

function checkPendingMagma(runtime: Runtime, commit: (execution?: Order) => void) {
  const { book } = runtime, s = book.state;
  return verifyPepeStop(runtime, { revision: book.revision, bindingVersion: s.bindingVersion,
    jobId: s.job!.id, pendingText: s.job!.pending!.text, pendingId: s.pendingId }, () => {},
  (_orders, _trades, execution) => commit(execution));
}

test('CX-SEGMENT-RESTART 分段冲突落盘后仍为运行态即中断，重启不得重建自动授权或隐藏核验入口', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: 1_800_000_100_000 });
  for (const prior of [false, true]) {
    const { book, dir, runtime, state } = await pendingMagma(t, true, undefined, true);
    book.update(s => {
      s.job!.status = 'running';
      if (!prior) delete s.job!.autoResume;
    });
    assert.ok(Date.now() < book.state.job!.validUntil);
    runtime.link?.close();
    book.close();
    const next = openLedger(dir, () => {}, undefined, Date.now);
    try {
      markRestart(next, Date.now());
      assert.equal(next.state.job?.status, 'review');
      assert.equal(next.state.job?.autoResume, undefined);
      assert.match(next.state.job!.message, /已停止自动执行/);
      assert.equal(reviewBatch(next), 'pending-close');
      assert.equal(state.placeCalls, 2);
      assert.equal(state.cancelCalls, 0);
    } finally { next.close(); }
  }
});

test('CX-SEGMENT-SOURCE 四位分段按原号独立重算，不能用换号、拼接、错额或拆分毫秒组消除反证', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: 1_800_000_100_000 });
  for (const mode of ['首次', '旧单无来源字段', '无拒绝', '异批', '首腿拒绝', '错总额', '拒绝环节', '异号', '金额', '均价',
    '额外分段', '同毫秒', '记录改价', '首腿', '独立冲突', '部分终态', '错合约']) {
    const h = mode === '首次' ? await pendingMagma(t, true, undefined, true) : await previousSegmentRefusal(t);
    const { book, runtime, state } = h;
    book.update(s => {
      if (mode === '旧单无来源字段') delete s.pendingProgressProofs;
      if (mode === '异号') s.pendingProgressProofs!['4'].id = '9003';
      if (mode === '金额') s.pendingProgressProofs!['4'].amount = s.pendingPepeAmounts!['4'] = '13.2931';
      if (mode === '均价') s.pendingProgressProofs!['4'].average = s.pendingAverages!['4'] = '3.3231';
      if (mode === '额外分段') s.pendingPepeAmounts!['2'] = '6.64632';
      if (mode === '同毫秒') s.pendingTrades['trade-503'].at = s.pendingTrades['trade-501'].at;
      if (mode === '记录改价') {
        s.pendingTrades['trade-501'].tradePrice = '3.32315';
        s.pendingTrades['trade-503'].tradePrice = '3.32347';
      }
      if (mode === '首腿') markDisputedHedge(s, s.job!.genericRepair!.first!);
      if (mode === '独立冲突') s.pendingCloseVeto = true;
      if (mode === '部分终态') s.pendingHedgeTerminal!.status = 'CANCELLED';
      if (mode === '错合约') s.job!.pending!.symbol = 'BINANCE_FUTURE_1000PEPE_USDT';
    });
    if (['无拒绝', '异批', '首腿拒绝', '错总额', '拒绝环节'].includes(mode)) {
      const db = new DatabaseSync(join(h.dir, 'crossex-koru.sqlite'));
      try {
        if (mode === '无拒绝') db.exec('DELETE FROM stop_diagnostics');
        if (mode === '异批') db.exec("UPDATE stop_diagnostics SET scope='other'");
        if (mode === '首腿拒绝') db.exec("UPDATE stop_diagnostics SET payload=json_set(payload,'$.leg','maker')");
        if (mode === '错总额') db.exec("UPDATE stop_diagnostics SET payload=json_set(payload,'$.matchedAmount','16.61656')");
        if (mode === '拒绝环节') db.exec("UPDATE stop_diagnostics SET payload=json_set(payload,'$.check','trade-conflict')");
      } finally { db.close(); }
    }
    let committed = false;
    const eligible = ['首次', '旧单无来源字段'].includes(mode);
    assert.equal(reviewBatch(book) === 'pending-close', eligible, mode);
    state.historyTrades.reverse();
    const attempt = checkPendingMagma(runtime, () => { committed = true; });
    if (eligible) await attempt;
    else await assert.rejects(attempt, mode);
    assert.equal(committed, eligible, mode);
    assert.equal(book.currentExecutions(5).length, 1);
    assert.equal(state.placeCalls, 2);
    assert.equal(state.cancelCalls, 0);
  }
});

test('CX-SEGMENT-FENCE 二次核验遇新反证持久停发，重启后的干净回报不能覆盖，写失败仍有保护', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: 1_800_000_100_000 });
  for (const mode of ['改价', '原号错额', '新成交号', '写失败', '同量换仓', '实仓不符', '账户变化']) {
    const { book, runtime, state, dir, orders, qtyBySym, posIdBySym } = await previousSegmentRefusal(t);
    const pause = runtime.pause, symbol = MAGMA_PAIR.legB.symbol;
    let reads = 0, committed = false;
    runtime.pause = async ms => {
      reads++;
      await pause(ms);
      if (mode === '改价' || mode === '写失败') state.historyTrades[1].price = '3.32315';
      if (mode === '原号错额') orders[1].executed_amount = '16.61658';
      if (mode === '新成交号') state.historyTrades[1].transaction_id = '803';
      if (mode === '同量换仓') posIdBySym[symbol] = '9002';
      if (mode === '实仓不符') qtyBySym[symbol] = '-34';
      if (mode === '账户变化') book.update(s => { s.bindingVersion = 'different'; });
    };
    const db = new DatabaseSync(join(dir, 'crossex-koru.sqlite'));
    try {
      if (mode === '写失败') db.exec("CREATE TRIGGER deny_review BEFORE UPDATE ON ledger BEGIN SELECT RAISE(ABORT, 'failed'); END");
      await assert.rejects(checkPendingMagma(runtime, () => { committed = true; }), mode);
      if (mode === '写失败') {
        assert.equal(book.blocked, true);
        db.exec('DROP TRIGGER deny_review');
      }
    } finally { db.close(); }
    assert.equal(reads, 1, mode);
    assert.equal(committed, false, mode);
    assert.equal(book.state.pendingConflict, true);
    assert.equal(book.state.pendingAverages?.['4'], '3.3232');
    assert.equal(book.state.ownedBySymbol![symbol], '-38');
    assert.equal(book.currentExecutions(4).length, 1);
    if (['同量换仓', '实仓不符', '账户变化'].includes(mode)) continue;
    state.historyTrades[1].price = '3.32316';
    state.historyTrades[1].transaction_id = '501';
    orders[1].executed_amount = '16.61657';
    runtime.link?.close();
    book.close();
    const next = openLedger(dir, () => {}, undefined, Date.now);
    try {
      assert.ok(next.state.pendingCloseVeto || next.state.pendingIdentityConflict, mode);
      assert.notEqual(reviewBatch(next), 'pending-close');
      await assert.rejects(checkPendingMagma({ ...runtime, book: next, reads: privateReads(next) }, () => { committed = true; }));
      assert.equal(committed, false);
      assert.equal(state.placeCalls, 2);
      assert.equal(state.cancelCalls, 0);
    } finally { next.close(); }
  }
});

test('CX-SEGMENT-ECHO 旧分段在复核中原样重现仍可逐笔核实，回报变更则永久否决', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: 1_800_000_100_000 });
  for (const changed of [true, false]) {
    const { runtime, book, orders } = await previousSegmentRefusal(t);
    const client = runtime.client;
    runtime.client = guard => {
      const api = client(guard), lookup = api.lookup.bind(api);
      api.lookup = async (intent, id, watch) => {
        if (watch && intent.text === orders[1].text) {
          const row = { ...orders[1], state: 'PARTIALLY_FILLED', executed_qty: '4',
            executed_avg_price: '3.3232', executed_amount: changed ? '13.29308' : '13.29312' };
          watch.record(classify(watch, [{ row, trade: false }]).seen);
        }
        return lookup(intent, id, watch);
      };
      return api;
    };
    let accepted = false;
    const attempt = checkPendingMagma(runtime, () => { accepted = true; });
    if (changed) await assert.rejects(attempt);
    else await attempt;
    assert.equal(accepted, !changed);
    assert.equal(!!book.state.pendingCloseVeto, changed);
  }
});

test('CX-CLOSE-RETRY 原号复核断流后新分段与既有分段都保留，重启不可绕过错额', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: 1_800_000_100_000 });
  for (const wrong of [true, false]) {
    const h = await pendingMagma(t);
    const { runtime, orders, book } = h, client = runtime.client;
    const value = wrong ? '13.31804' : '13.31808';
    runtime.client = guard => {
      const api = client(guard), lookup = api.lookup.bind(api);
      api.lookup = async (intent, id, watch) => {
        if (watch && intent.text === orders[1].text) {
          const row = { ...orders[1], state: 'PARTIALLY_FILLED', executed_qty: '4',
            executed_avg_price: wrong ? '3.32951' : '3.32952', executed_amount: value };
          watch.record(classify(watch, [{ row, trade: false }]).seen);
          throw new Error('断流');
        }
        return lookup(intent, id, watch);
      };
      return api;
    };
    let committed = false;
    const commit = () => { committed = true; };
    await assert.rejects(checkPendingMagma(runtime, commit));
    assert.equal(committed, false);
    runtime.link?.close();
    book.close();
    const next = openLedger(h.dir, () => {}, undefined, Date.now);
    try {
      const retry = { ...runtime, client, book: next, reads: privateReads(next) };
      if (wrong) await assert.rejects(checkPendingMagma(retry, commit));
      else await checkPendingMagma(retry, commit);
      assert.equal(committed, !wrong);
      assert.equal(next.state.pendingPepeAmounts?.['2'], '6.65904');
      assert.equal(next.state.pendingPepeAmounts?.['4'], value);
      assert.equal(h.state.placeCalls, 2);
    } finally { next.close(); }
  }
});

test('CX-CLOSE-FENCE 复核见改价却无法落盘时拒绝重试，重启后仍保留原号与否决', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: 1_800_000_100_000 });
  const h = await pendingMagma(t);
  const { runtime, state, book } = h;
  let committed = false;
  const commit = () => { committed = true; };
  const db = new DatabaseSync(join(h.dir, 'crossex-koru.sqlite'));
  try {
    db.exec("CREATE TRIGGER deny_review BEFORE UPDATE ON ledger BEGIN SELECT RAISE(ABORT, 'cannot persist'); END");
    state.historyTrades[1].price = '3.32953';
    await assert.rejects(checkPendingMagma(runtime, commit));
    assert.equal(book.blocked, true);
    db.exec('DROP TRIGGER deny_review');
  } finally { db.close(); }
  state.historyTrades[1].price = '3.32952';
  await assert.rejects(checkPendingMagma(runtime, commit));
  runtime.link?.close();
  book.close();
  const next = openLedger(h.dir, () => {}, undefined, Date.now);
  try {
    await assert.rejects(checkPendingMagma({ ...runtime, book: next, reads: privateReads(next) }, commit));
    assert.equal(next.state.pendingIdentityConflict, true);
    assert.equal(next.state.job!.pending!.text, h.orders[1].text);
    assert.equal(next.currentExecutions(3).length, 1);
    assert.equal(committed, false);
  } finally { next.close(); }
});

test('CX-CLOSE-LEGACY 旧单须能重现缺步长的精度误差，单有争议位或缺本组分段来源均不授权补记', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: 1_800_000_100_000 });
  for (const mode of ['旧精度', '仅标记', '已有步长', '分段缺证', '分段异号']) {
    const { runtime, orders, book } = await pendingMagma(t);
    book.update(s => {
      if (mode === '分段缺证') { delete s.pendingProgressProofs; return; }
      if (mode === '分段异号') { s.pendingProgressProofs!['2'].id = '999'; return; }
      delete s.pendingAverages!['2'];
      delete s.pendingPepeAmounts;
      delete s.pendingPartialAmounts;
      delete s.pendingProgressProofs;
      if (mode !== '已有步长') {
        delete s.job!.pending!.fillTick;
        delete s.pendingHedgeTerminal!.pepeOrderId;
      }
      if (mode === '仅标记') {
        s.pendingOrderAvg = s.pendingHedgeTerminal!.average = s.pendingAverages!['5'] = orders[1].executed_avg_price = '3.329518';
      }
    });
    let committed = false;
    const attempt = checkPendingMagma(runtime, () => { committed = true; });
    if (mode === '旧精度') await attempt;
    else await assert.rejects(attempt, mode);
    assert.equal(committed, mode === '旧精度', mode);
    assert.equal(book.currentExecutions(5).length, 1);
  }
});

test('CX-CLOSE-ECHO 第二轮补全手续费或提供同额精确均价不构成改价反证', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: 1_800_000_100_000 });
  for (const mode of ['费用', '精度']) {
    const { runtime, orders, book } = await pendingMagma(t);
    const pause = runtime.pause;
    runtime.pause = async ms => {
      await pause(ms);
      if (mode === '费用') Object.assign(orders[1], { fee: '0.01', fee_coin: 'USDT' });
      else orders[1].executed_avg_price = '3.329518';
    };
    let saved: Order | undefined;
    await checkPendingMagma(runtime, order => { saved = order; });
    assert.equal(saved?.id, orders[1].order_id);
    if (mode === '费用') assert.equal(saved?.fee, '0.01');
    assert.equal(book.state.hedgeVeto?.hardConflict, undefined);
  }
});

test('CX-MAGMA-PENDING 未入账对冲的原号、分段、两轮实仓和迟到反证均可否决，失败保留原号', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: 1_800_000_100_000 });
  for (const mode of ['查无', '短页', '改价', '缺笔', '同量换仓', '实仓不符', '旧单异额', '新反证', '首腿冲突', '中间累计额', '新成交号'] as const) {
    const h = await pendingMagma(t);
    const { book, runtime, orders, state } = h;
    const symbol = MAGMA_PAIR.legB.symbol;
    const order = orders[1], first = state.historyTrades[1];
    if (mode === '查无') state.hideOrders = true;
    if (mode === '短页') state.historyHeaders = { 'x-pagination-total': '5' };
    if (mode === '改价') first.price = '3.32953';
    if (mode === '缺笔') state.historyTrades.pop();
    if (mode === '旧单异额') order.executed_amount = '16.6476';
    if (mode === '首腿冲突') orders[0].executed_qty = '4';
    if (mode === '新成交号') first.transaction_id = '803';
    if (mode === '中间累计额') book.update(s => { s.pendingPepeAmounts!['2'] = '6.65905'; });
    const pause = runtime.pause;
    runtime.pause = async ms => {
      await pause(ms);
      if (mode === '实仓不符') h.qtyBySym[symbol] = '-34';
      if (mode === '同量换仓') h.posIdBySym[symbol] = '9002';
      if (mode === '新反证') runtime.reads.routerVeto([{ ...first, price: '3.32954' }], true, true);
    };
    const s = book.state;
    const body = { revision: book.revision, jobId: s.job!.id, bindingVersion: s.bindingVersion, pendingText: order.text, pendingId: order.order_id };
    let committed = false;
    await assert.rejects(verifyPepeStop(runtime, body, () => {}, () => { committed = true; }), mode);
    assert.equal(committed, false, mode);
    assert.equal(book.state.pendingConflict, true, mode);
    assert.equal(book.state.job!.pending!.text, order.text, mode);
    assert.equal(book.state.ownedBySymbol![symbol], '-38', mode);
    assert.equal(book.currentExecutions(4).length, 1, mode);
    assert.equal(state.placeCalls, 2, mode);
    assert.equal(state.cancelCalls, 0, mode);
    if (mode === '新反证') {
      assert.equal(book.state.pendingCloseVeto, true);
      assert.equal(reviewBatch(book), 'unsettled');
      h.runtime.link?.close();
      book.close();
      const reopened = openLedger(h.dir, () => {}, undefined, Date.now);
      try { assert.equal(reviewBatch(reopened), 'unsettled'); } finally { reopened.close(); }
    }
  }
});

// 从第六批完成后的仓量开始。逐笔为匹配脱敏累计额的模拟数据，未读取实盘。
async function magmaBatch(t: TestContext, legacy = true, pair = MAGMA_PAIR, exact = false, markerOnly = false, ambiguous = false) {
  const h = makeRealPepeHarness(t, {
    ownedA: '142', ownedB: '-142', done: '30', watchSettled: true,
    planOverrides: { pair, action: 'close', short: 'BINANCE', qty: '172', slice: '5',
      makerLeg: 'A', hedgeOrderType: 'market', spreadBps: '-30' },
  });
  h.book.update(s => { s.job!.startOwned = '172'; s.job!.batches = 6; });
  const quote = (leg: LegSpec, bid: string, ask: string) => {
    const q = pepeQuote(leg, Date.now(), { bid, ask, step: '1', tick: '0.00001' });
    delete q.bookSpec;
    q.rule!.min = '1';
    return q;
  };
  const read = async () => ({
    gate: quote(pair.legA, '3.84839', '3.8484'),
    short: quote(pair.legB, '3.85494', '3.85495'),
  });
  h.runtime.market = { read, readPair: read };
  h.state.onPlaceOrder = order => {
    const hedge = order.type === 'MARKET';
    if (hedge) order.price = '';
    h.fillOrder(order, order.qty);
    if (hedge) order.executed_avg_price = exact ? '3.854948' : '3.85494';
    order.executed_amount = hedge ? '19.27474' : '19.242';
    const trade = (transaction_id: string, qty: string, price: string) => ({
      user_id: UID, symbol: order.symbol, side: order.side, order_id: order.order_id,
      text: order.text, transaction_id, qty, price, create_time: String(Date.now()),
    });
    if (!hedge) {
      h.state.historyTrades.push(trade('500', order.qty, order.price));
      return;
    }
    const a = trade('501', ambiguous ? '3' : '4', '3.85495'), b = trade('502', '1', '3.85494');
    const c = trade('503', '1', '3.85495');
    h.state.historyTrades.push(a, b, ...(ambiguous ? [c] : []));
    h.state.onAccountRead = () => {
      if (h.book.state.job!.pending) return;
      h.state.onAccountRead = () => {};
      if (ambiguous) {
        checkLateRouterEvidence(h.book, { ...order, state: 'PARTIALLY_FILLED', executed_qty: '1',
          executed_avg_price: '3.85495', executed_amount: '3.85495' }, false, Date.now());
        for (const row of [a, b, c]) checkLateRouterEvidence(h.book, row, true, Date.now());
        return;
      }
      h.pushPrivate('usertrades', a);
      if (!legacy) return h.pushPrivate('usertrades', b);
      // 旧版在最后一笔形成争议时未保留该笔，只留下前缀、执行表争议及无来源标记。
      h.book.update(s => {
        s.hedgeVeto!.confirmedConflict = true;
        if (!markerOnly) markDisputedHedge(s, s.job!.lastOrders[0]);
        delete s.job!.autoResume;
        s.job!.status = 'review';
        s.job!.nextAt = null;
      });
    };
  };
  await executePairBatch(h.runtime);
  if (legacy) {
    h.book.update(s => {
      s.notice = '实仓与账本一致（存在残腿）';
      s.rebalance = { ...emptyRebalanceState(), authorization: pairKey(MAGMA_PAIR) };
      s.rebalance.config.enabled = true;
      const orders = [s.job!.genericRepair!.first!, ...s.job!.lastOrders];
      for (const order of orders) delete order.fillTick;
    });
    const db = new DatabaseSync(join(h.dir, 'crossex-koru.sqlite'));
    try {
      // 仅在临时库模拟旧版执行表。实盘升级不能用现行规格补造下单时的记录。
      db.exec("UPDATE executions SET payload = json_remove(payload, '$.fillTick')");
    } finally { db.close(); }
  }
  const job = h.book.state.job!;
  assert.equal(job.done, '35', job.message);
  assert.equal(job.batches, 7);
  assert.deepEqual(job.lastOrders.map(o => [o.side, o.reduceOnly, o.filled, o.average, o.executedAmount]), [
    ['BUY', true, '5', exact ? '3.854948' : '3.85494', '19.27474'], ['SELL', true, '5', '3.8484', '19.242'],
  ]);
  if (pair === MAGMA_PAIR) {
    assert.equal(h.book.state.ownedBySymbol![pair.legA.symbol], '137');
    assert.equal(h.book.state.ownedBySymbol![pair.legB.symbol], '-137');
  }
  assert.equal(h.state.placeCalls, 2);
  return h;
}

test('CX-MAGMA-STOP 旧只减争议保留归属停止，重启后不再发单且双腿可追溯', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: 1_800_000_100_000 });
  const h = await magmaBatch(t);
  assert.ok(h.book.state.hedgeVeto?.confirmedConflict);
  const key = pairKey(MAGMA_PAIR);
  const batch = h.book.state.job!.genericRepair!.batch;
  const before = h.book.currentExecutions(10);
  assert.equal(before.length, 2);
  assert.ok(before.every(o => !o.fillTick));
  assert.ok(h.book.hedgeDisputed(h.orders[1].text));
  assert.equal(Object.keys(h.book.state.hedgeVeto!.trades![h.orders[1].text]).length, 1);
  h.runtime.link?.close();
  h.book.close();
  saveCredentials(h.dir, CREDS);
  t.mock.timers.tick(2 * 86_400_000);
  const rules: string[] = [];
  let changeSpec = false;
  h.runtime.market.readRuleBySymbol = async (symbol, fresh) => {
    assert.equal(fresh, true);
    rules.push(symbol);
    const quotes = await h.runtime.market.read('BINANCE', true);
    if (changeSpec && rules.length === 4) quotes.short.rule!.tick = '0.000001';
    return symbol === MAGMA_PAIR.legA.symbol ? quotes.gate : quotes.short;
  };
  const open = () => openCrossEx({ dir: h.dir, assertWriter() {}, now: Date.now, pause: h.runtime.pause,
    holdLocks: async () => ({ release() {} }), market: h.runtime.market,
    clientFactory: (_creds, _fetch, guard) => h.runtime.client(guard),
  });
  let service = open();
  try {
    await service.tick();
    const initial = await service.state('BINANCE', 'tester', { pair: MAGMA_PAIR });
    assert.equal(initial.reviewBatch, 'precision', initial.job!.message);
    assert.ok(initial.rebalance?.config.enabled);
    assert.doesNotMatch(initial.notice ?? '', /存在残腿/);
    assert.match(initial.notice ?? '', /配比一致.*原单.*争议/);
    // 旧精度与同号同额的精确回声都须核验，查单结果不能改写原始结算记录。
    h.orders[1].executed_avg_price = '3.854948';
    const view = await service.state('BINANCE', 'tester', { pair: MAGMA_PAIR });
    const disk = new DatabaseSync(join(h.dir, 'crossex-koru.sqlite'), { readOnly: true });
    try {
      const saved = disk.prepare("SELECT json_extract(payload, '$.hedgeVeto.hardConflict') AS hard FROM ledger").get();
      assert.equal(saved?.hard, null, '页面读取完整等额逐笔不能把旧精度争议升级为明确反证');
    } finally { disk.close(); }
    assert.equal(view.reviewBatch, 'precision', view.job!.message);
    const local = service.readonlyStateForPair(key)!;
    const diag = (readTokenCrossExStateView(local) as Record<string, any>).job.genericRepair.stopReview;
    assert.equal(diag?.maker.venue, 'BYBIT');
    assert.equal(diag?.hedge.venue, 'BINANCE');
    assert.equal(diag?.confirmedConflict, true);
    assert.equal(diag?.localCandidate, true);
    assert.doesNotMatch(JSON.stringify(diag), /cx-m-|cx-i-|trade-501|orderId|tradeId|user_id|bindingVersion/);
    const identity = { confirm: true, jobId: view.job!.id, portfolioKey: key, sessionScope: view.sessionScope };
    await assert.rejects(service.command('control', { ...identity, requestId: 'magma-check', action: 'reconcile' }, 'tester'),
      /原号|原单/);
    assert.equal(service.readonlyState().inBatch, true);
    const body = { ...identity, requestId: 'magma-review-stop', action: 'stop', revision: view.revision, bindingVersion: view.bindingVersion };
    const send = (extra = {}) => service.command('control', { ...body, ...extra }, 'tester');
    await assert.rejects(send({ requestId: 'magma-not-confirmed', confirm: false }), /明确确认/);
    await assert.rejects(send({ requestId: 'magma-old-stop', bindingVersion: undefined }), /在途批次|参数/);
    await assert.rejects(send({ requestId: 'magma-stale-stop', revision: view.revision - 1 }), /状态已变化/);
    await assert.rejects(send({ requestId: 'magma-rotated-stop', bindingVersion: 'other' }), /状态已变化/);
    h.state.historyHeaders = { 'x-pagination-total': '5' };
    await assert.rejects(send({ requestId: 'magma-short-page' }), /成交明细不完整/);
    h.state.historyHeaders = {};
    rules.length = 0;
    changeSpec = true;
    await assert.rejects(send({ requestId: 'magma-changed-tick' }), /价格步长/);
    changeSpec = false;
    assert.equal(rules.length, 4);
    assert.equal(service.readonlyState().inBatch, true);
    // 第二条审计写入失败时，第一条审计、成功回执和任务状态必须一起回滚。
    const blocker = new DatabaseSync(join(h.dir, 'crossex-koru.sqlite'));
    try {
      blocker.exec(`CREATE TRIGGER fail_review BEFORE UPDATE ON executions
        WHEN json_type(NEW.payload, '$._stopReview') IS NOT NULL
          AND EXISTS (SELECT 1 FROM executions WHERE json_type(payload, '$._stopReview') IS NOT NULL)
        BEGIN SELECT RAISE(ABORT, 'fail'); END`);
      await assert.rejects(send({ requestId: 'magma-audit-fail' }));
      assert.equal(service.readonlyStateForPair(key)!.stopReview?.lastFailure?.check, 'commit');
      assert.equal(blocker.prepare("SELECT 1 FROM executions WHERE json_type(payload, '$._stopReview') IS NOT NULL").get(), undefined);
      assert.equal(blocker.prepare("SELECT receipt FROM commands WHERE requestId='magma-audit-fail'").get()?.receipt, null);
      assert.equal(service.readonlyState().job!.status, 'review');
      assert.equal(service.readonlyState().inBatch, true);
      assert.ok(service.readonlyState().rebalance?.config.enabled);
      blocker.exec('DROP TRIGGER fail_review');
    } finally { blocker.close(); }
    const reads = h.state.accountCalls;
    const pages: string[] = [];
    rules.length = 0;
    h.state.tradePage = (url, rows) => {
      pages.push(url.searchParams.get('symbol')!);
      return new Response(JSON.stringify(rows.reverse()));
    };
    const receipt = await send();
    assert.match(receipt.message, /原单、逐笔成交与实仓已复核/);
    assert.deepEqual(await send(), receipt);
    assert.equal(h.state.accountCalls - reads, 2);
    assert.deepEqual(pages, [MAGMA_PAIR.legA.symbol, MAGMA_PAIR.legB.symbol, MAGMA_PAIR.legA.symbol, MAGMA_PAIR.legB.symbol]);
    assert.deepEqual(rules, pages);
    service.close();
    service = open();
    await service.tick();
    assert.deepEqual(await send(), receipt);
    const after = service.readonlyStateForPair(key)!;
    assert.equal(after.job!.status, 'stopped');
    assert.equal(after.job!.done, '35');
    assert.equal(after.job!.nextAt, null);
    assert.equal(after.job!.autoResume, undefined);
    assert.equal(after.job!.genericRepair, undefined);
    assert.equal(after.inBatch, false);
    assert.equal(after.rebalance?.config.enabled, false);
    assert.equal(after.rebalance?.authorizedPair, undefined);
    assert.equal(h.state.placeCalls, 2);
    assert.equal(h.state.cancelCalls, 0);
  } finally { service.close(); }
  const reopened = openLedger(h.dir, () => {});
  try {
    assert.deepEqual(reopened.currentExecutions(10), before);
    assert.ok(reopened.hedgeDisputed(h.orders[1].text));
    assert.equal(reopened.state.ownedBySymbol![MAGMA_PAIR.legA.symbol], '137');
    assert.equal(reopened.state.ownedBySymbol![MAGMA_PAIR.legB.symbol], '-137');
  } finally { reopened.close(); }
  const db = new DatabaseSync(join(h.dir, 'crossex-koru.sqlite'), { readOnly: true });
  try {
    const audits = db.prepare('SELECT payload FROM executions').all().map(row => JSON.parse(String(row.payload))._stopReview);
    assert.equal(audits.length, 2);
    for (const audit of audits) {
      assert.equal(audit?.batch, batch);
      assert.equal(audit.confirmedConflict, true);
      assert.equal(audit.fillTick, '0.00001');
      assert.equal(audit.rounds, 2);
      assert.equal(typeof audit.trades, 'string');
      assert.equal(typeof audit.prior, 'string');
      assert.ok(Number.isSafeInteger(audit.at));
    }
  } finally { db.close(); }
});

test('CX-FILL-RESTART 旧批次没有争议标记时仍按已存分段阻断金额倒挂，不等新回报', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: 1_800_000_100_000 });
  for (const leg of [0, 1]) {
    const h = await magmaBatch(t, true, MAGMA_PAIR, false, true);
    const text = h.orders[leg].text;
    h.book.update(s => {
      delete s.hedgeVeto!.confirmedConflict;
      s.hedgeVeto!.progressAmounts = { [text]: { '4': '12', '3': '15' } };
    });
    h.runtime.link?.close();
    h.book.close();
    const book = openLedger(h.dir, () => {});
    try {
      markRestart(book, Date.now());
      assert.equal(book.hedgeDisputed(text), false);
      await assert.rejects(reconcileGenericAccount({ ...h.runtime, book, reads: privateReads(book) }), /冲突/);
      assert.equal(book.state.inBatch, true);
      assert.equal(book.state.hedgeVeto!.progressAmounts![text]['3'], '15');
      assert.equal(h.state.placeCalls, 2);
    } finally { book.close(); }
  }
});

test('CX-MAGMA-FLAG 单独批次争议标记阻断重启后普通核对，独立重现误报后才能确认停止', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: 1_800_000_100_000 });
  const { book, runtime, orders } = await magmaBatch(t, true, MAGMA_PAIR, false, true);
  markRestart(book, Date.now());
  assert.equal(book.hedgeDisputed(orders[1].text), false);
  await assert.rejects(reconcileGenericAccount(runtime), /争议|冲突/);
  assert.equal(book.state.inBatch, true);
  assert.ok(book.state.hedgeVeto?.confirmedConflict);
  assert.equal(reviewBatch(book), 'precision');
  const body = { revision: book.revision, bindingVersion: book.state.bindingVersion, jobId: book.state.job!.id };
  assert.equal(await verifyPepeStop(runtime, body, () => {}, () => true), true);
});

test('CX-MAGMA-REVERSE 旧精确均价先到，双读核验历史同额截短回声，未重现时不能解除', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: 1_800_000_100_000 });
  for (const [echo, peer] of [['3.85494', false], ['3.85494', true], ['3.854947', false], ['3.854948', false]] as const) {
    const { book, runtime, orders } = await magmaBatch(t, true, MAGMA_PAIR, true);
    checkLateRouterEvidence(book, { ...orders[1], executed_avg_price: echo }, false, Date.now(), peer);
    assert.equal(book.state.hedgeVeto?.hardConflict, undefined);
    const body = { revision: book.revision, bindingVersion: book.state.bindingVersion, jobId: book.state.job!.id };
    const result = verifyPepeStop(runtime, body, () => {}, () => true);
    if (echo === '3.85494' && !peer) assert.equal(await result, true);
    else if (echo === '3.854947') await assert.rejects(result, /成交均价不符/);
    else await assert.rejects(result, /缺少本组原号的旧均价证据/);
    assert.equal(book.state.inBatch, true);
  }
});

test('CX-MAGMA-MISSING 已结后同毫秒分段缺证保留三笔，重启普通核对仍拒绝，人工复核指出进度缺项', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: 1_800_000_100_000 });
  const h = await magmaBatch(t, false, MAGMA_PAIR, true, false, true);
  h.runtime.link?.close();
  h.book.close();
  const book = openLedger(h.dir, () => {});
  try {
    markRestart(book, Date.now());
    const runtime = { ...h.runtime, book, reads: privateReads(book) };
    assert.equal(book.state.hedgeVeto?.missingProgress, true);
    assert.equal(book.state.hedgeVeto?.hardConflict, undefined);
    assert.equal(Object.keys(book.state.hedgeVeto!.trades![h.orders[1].text]).length, 3);
    await assert.rejects(reconcileGenericAccount(runtime), /争议|冲突/);
    assert.equal(reviewBatch(book), 'precision');
    const body = { revision: book.revision, bindingVersion: book.state.bindingVersion, jobId: book.state.job!.id };
    await assert.rejects(verifyPepeStop(runtime, body, () => {}, () => assert.fail()), /中间成交进度未核清/);
    assert.equal(book.state.hedgeVeto?.hardConflict, undefined);
    assert.equal(book.state.inBatch, true);
    assert.equal(h.state.placeCalls, 2);
  } finally { book.close(); }
});

test('CX-MAGMA-SOURCE 别组同价回声不能代替本组原号，后到的完整见证可独立补证且不重复写盘', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: 1_800_000_100_000 });
  for (const markerOnly of [false, true]) {
    const { book, runtime, orders } = await magmaBatch(t, true, MAGMA_PAIR, true, markerOnly);
    const row = { ...orders[1], executed_avg_price: '3.85494' };
    const verify = () => verifyPepeStop(runtime, {
      revision: book.revision, bindingVersion: book.state.bindingVersion, jobId: book.state.job!.id,
    }, () => {}, () => true);
    checkLateRouterEvidence(book, row, false, Date.now(), true);
    checkLateRouterEvidence(book, { ...row, attribute: undefined }, false, Date.now());
    assert.equal(book.state.hedgeVeto?.legacyWitness, undefined);
    await assert.rejects(verify(), markerOnly ? /原单或逐笔成交未核清/ : /缺少本组原号的旧均价证据/);
    const before = book.revision;
    checkLateRouterEvidence(book, row, false, Date.now());
    assert.equal(book.revision, before + 1);
    checkLateRouterEvidence(book, row, false, Date.now());
    assert.equal(book.revision, before + 1);
    assert.equal(reviewBatch(book), 'precision');
    assert.equal(await verify(), true);
    assert.equal(book.state.inBatch, true);
    assert.equal(book.hedgeDisputed(row.text), !markerOnly);
  }
});

test('CX-FILL-KORU 通用合约配对保仓停止按旧格式解析 KORU 合约身份', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: 1_800_000_100_000 });
  const pair = { ...MAGMA_PAIR, legA: { ...MAGMA_PAIR.legA, symbol: 'BYBIT_FUTURE_KORU_USDT' },
    legB: { ...MAGMA_PAIR.legB, symbol: 'BINANCE_FUTURE_KORU_USDT' } };
  const { book, runtime } = await magmaBatch(t, true, pair);
  assert.equal(book.state.job!.lastOrders[0].symbol, undefined);
  assert.equal(reviewBatch(book), 'precision');
  const body = { revision: book.revision, bindingVersion: book.state.bindingVersion, jobId: book.state.job!.id };
  assert.equal(await verifyPepeStop(runtime, body, () => {}, () => true), true);
});

test('CX-MAGMA-HARD 旧争议复核中再现原单反证，跨重启也不能重试放行', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: 1_800_000_100_000 });
  const { book, runtime, state, orders, dir } = await magmaBatch(t);
  const body = { revision: book.revision, bindingVersion: book.state.bindingVersion, jobId: book.state.job!.id };
  let committed = false, pushed = false;
  runtime.pause = async ms => {
    t.mock.timers.tick(ms);
    pushed = true;
    checkLateRouterEvidence(book, { ...orders[1], executed_amount: '19.27475' }, false, Date.now());
  };
  await assert.rejects(verifyPepeStop(runtime, body, () => {}, () => { committed = true; }));
  assert.ok(pushed);
  assert.equal(committed, false);
  assert.ok(book.revision > body.revision);
  assert.ok(book.state.hedgeVeto!.hardConflict);
  runtime.link?.close();
  book.close();
  const restored = openLedger(dir, () => {});
  try {
    markRestart(restored, Date.now());
    assert.equal(reviewBatch(restored), 'unsettled');
    assert.ok(restored.state.hedgeVeto?.hardConflict);
    assert.equal(restored.state.job!.status, 'review');
    assert.ok(restored.hedgeDisputed(orders[1].text));
    assert.equal(restored.state.inBatch, true);
    assert.equal(state.placeCalls, 2);
    assert.equal(state.cancelCalls, 0);
  } finally { restored.close(); }
});

test('CX-MAGMA-LATE 只减平仓精确等额的模拟逐笔迟到不误停', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: 1_800_000_100_000 });
  const h = await magmaBatch(t, false);
  assert.equal(h.book.state.job!.status, 'running', h.book.state.job!.message);
  assert.equal(h.book.state.job!.genericRepair, undefined);
  assert.equal(h.book.hedgeDisputed(h.orders[1].text), false);
});

test('CX-PEPE-STOP 旧争议重启后仅明确确认并双读原单逐笔和实仓才永久停止，不改仓不重发', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: 1_800_000_100_000 });
  const h = await sixthPlaceBatch(t, true, false, undefined, sixFills);
  checkLateRouterEvidence(h.book, { ...h.orders[1], state: 'PARTIALLY_FILLED', executed_qty: '37674',
    executed_avg_price: '0.0038959', executed_amount: '146.7741366' }, false, Date.now());
  assert.equal(h.book.state.hedgeVeto!.progressAverages?.[h.orders[1].text]?.['37674'], '0.0038959');
  assert.equal(reviewBatch(h.book), 'pepe');
  assert.ok(h.book.hedgeDisputed(h.orders[1].text));
  const before = h.book.currentExecutions(10);
  h.runtime.link?.close();
  h.book.close();
  saveCredentials(h.dir, CREDS);
  t.mock.timers.tick(2 * 86_400_000);
  const service = openCrossEx({ dir: h.dir, assertWriter() {}, now: Date.now, pause: h.runtime.pause,
    holdLocks: async () => ({ release() {} }), market: h.runtime.market,
    clientFactory: (_creds, _fetch, guard) => h.runtime.client(guard),
  });
  try {
    await service.tick();
    const view = await service.state('OKX', 'tester', { pair: PEPE_PAIR });
    assert.equal(view.reviewBatch, 'pepe', view.job!.message);
    const local = service.readonlyStateForPair(pairKey(PEPE_PAIR))!;
    const review = () => (readTokenCrossExStateView(local) as Record<string, any>).job.genericRepair.stopReview;
    assert.deepEqual(review().hedge.progress, [{ filled: '37674', average: '0.0038959', executedAmount: '146.7741366', amountConflict: false }]);
    local.stopReview!.hedge.progress.push({ filled: 'secret', average: 'not-a-number', executedAmount: 'secret', amountConflict: false });
    assert.deepEqual(review().hedge.progress[1], { filled: null, average: null, executedAmount: null, amountConflict: false });
    local.stopReview!.confirmedConflict = true;
    local.stopReview!.hedge.progress[1].amountConflict = true;
    assert.deepEqual(review().hedge.progress.map((p: { amountConflict: boolean | null }) => p.amountConflict), [null, true]);
    const body = { confirm: true, requestId: 'pepe-reviewed-stop', action: 'stop', jobId: view.job!.id,
      portfolioKey: pairKey(PEPE_PAIR), revision: view.revision, bindingVersion: view.bindingVersion };
    const send = (extra = {}) => service.command('control', { ...body, ...extra }, 'tester');
    await assert.rejects(send({ requestId: 'pepe-old-stop', bindingVersion: undefined }), /在途批次|参数/);
    await assert.rejects(send({ requestId: 'pepe-stale-stop', revision: view.revision - 1 }), /状态已变化/);
    await assert.rejects(send({ requestId: 'pepe-rotated-stop', bindingVersion: 'other' }), /状态已变化/);
    const count = h.state.accountCalls;
    h.state.historyTrades.reverse();
    const receipt = await send();
    assert.match(receipt.message, /原单、逐笔成交与实仓已复核/);
    assert.deepEqual(await send(), receipt);
    assert.equal(h.state.accountCalls - count, 2);
    await service.tick();
    const state = service.readonlyState();
    assert.equal(state.job!.status, 'stopped');
    assert.equal(state.job!.done, '500000');
    assert.equal(state.job!.nextAt, null);
    assert.equal(state.job!.autoResume, undefined);
    assert.equal(state.job!.genericRepair, undefined);
    assert.equal(service.readonlyStateForPair(pairKey(PEPE_PAIR))?.stopReview, undefined);
    assert.equal(state.inBatch, false);
    assert.equal(h.state.placeCalls, 2);
    assert.equal(h.state.cancelCalls, 0);
  } finally { service.close(); }
  const reopened = openLedger(h.dir, () => {});
  try {
    markRestart(reopened, Date.now());
    assert.equal(reopened.state.job!.status, 'stopped');
    assert.ok(reopened.hedgeDisputed(h.orders[1].text));
    assert.deepEqual(reopened.currentExecutions(10), before);
    assert.equal(reopened.state.ownedBySymbol![SYM_A], '8667000');
    assert.equal(reopened.state.ownedBySymbol![SYM_B], '-8667000000');
  } finally { reopened.close(); }
});

test('CX-PEPE-STOP-MCP 旧批只读诊断不触网，拒绝环节隔离留存且不改回执、版本或归属', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: 1_800_000_100_000 });
  const h = await sixthPlaceBatch(t, true);
  h.runtime.link?.close();
  h.book.close();
  saveCredentials(h.dir, CREDS);
  const open = () => openCrossEx({ dir: h.dir, assertWriter() {}, now: Date.now, pause: h.runtime.pause,
    holdLocks: async () => ({ release() {} }), market: h.runtime.market,
    clientFactory: (_creds, _fetch, guard) => h.runtime.client(guard),
  });
  let service = open();
  const db = new DatabaseSync(join(h.dir, 'crossex-koru.sqlite'));
  const key = pairKey(PEPE_PAIR);
  const redact = createRedactor(Buffer.alloc(32, 7));
  function review(snap = service.readonlyStateForPair(key)!) {
    const out = redact(readTokenCrossExStateView(snap), '/api/crossex/state') as Record<string, any>;
    return out.job.genericRepair?.stopReview;
  }
  try {
    const opened = h.state.httpCalls, revision = service.readonlyState().revision;
    const prefix = review();
    assert.equal(prefix.hedge.retained.knownQty, '37674');
    assert.equal(prefix.hedge.retained.fullAmountMatches, null);
    assert.equal(prefix.maker.retained.knownQty, null);
    assert.equal(prefix.lastFailure, null);
    assert.equal(h.state.httpCalls, opened);
    assert.equal(service.readonlyState().revision, revision);
    assert.equal(db.prepare("SELECT 1 FROM sqlite_master WHERE name='stop_diagnostics'").get(), undefined);
    await service.tick();
    const view = await service.state('OKX', 'tester', { pair: PEPE_PAIR });
    const before = h.state.httpCalls;
    assert.equal(review(service.readonlyState()), undefined);
    assert.equal(service.readonlyStateForPair(key + '0')?.stopReview, undefined);
    const first = review();
    assert.equal(first.localCandidate, true);
    assert.equal(first.confirmedConflict, false);
    assert.equal(first.lastFailure, null);
    assert.equal(first.hedge.disputed, true);
    assert.equal(first.hedge.truncatedPlaces, 6);
    assert.equal(first.hedge.retained.knownQty, '50000');
    assert.equal(first.hedge.retained.fullAmountMatches, true);
    assert.equal(first.maker.filled, '50000000');
    assert.equal(first.maker.retained.knownQty, '50000000');
    assert.equal(first.hedge.filled, '50000');
    assert.equal(first.hedge.executedAmount, '194.7962326');
    assert.equal(db.prepare("SELECT 1 FROM sqlite_master WHERE name='stop_diagnostics'").get(), undefined);
    assert.equal(h.state.httpCalls, before);
    assert.equal(service.readonlyStateForPair(key)!.revision, view.revision);
    const send = (requestId: string, revision = view.revision) => service.command('control', {
      confirm: true, requestId, action: 'stop', jobId: view.job!.id,
      portfolioKey: key, revision, bindingVersion: view.bindingVersion,
    }, 'tester');
    const at = h.orders[0].update_time;
    h.orders[0].update_time = String(Number(at) + 1);
    await assert.rejects(send('test-mcp-order-time'), /两腿原单或逐笔成交未核清/);
    const failed = review();
    assert.equal(failed.lastFailure.check, 'order-time');
    assert.equal(failed.lastFailure.timeDeltaMs, 1);
    assert.equal(failed.lastFailure.leg, 'maker');
    assert.equal(failed.lastFailure.round, 1);
    assert.equal(service.readonlyStateForPair(key)!.revision, view.revision);
    assert.doesNotMatch(JSON.stringify(failed), /cx-m-|cx-i-|trade-501|orderId|tradeId|user_id|test-mcp|scope|bindingVersion/);
    const readCount = h.state.httpCalls;
    h.orders[0].update_time = at;
    t.mock.timers.tick(1000);
    await assert.rejects(send('test-mcp-order-time'), /两腿原单或逐笔成交未核清/);
    await assert.rejects(send('test-mcp-stale', view.revision - 1), /状态已变化/);
    assert.deepEqual(review(), failed);
    assert.equal(h.state.httpCalls, readCount);
    service.close();
    service = open();
    await service.tick();
    assert.deepEqual(review(), failed);
    const { scope, payload } = db.prepare('SELECT scope,payload FROM stop_diagnostics').get()!;
    db.prepare('UPDATE stop_diagnostics SET scope=?').run('other-batch');
    assert.equal(review().lastFailure, null);
    db.prepare('UPDATE stop_diagnostics SET scope=?,payload=?').run(scope, '{"at":1,"check":"__proto__","leg":"both","round":1}');
    assert.equal(review().lastFailure, null);
    db.prepare('UPDATE stop_diagnostics SET payload=?').run(payload);
    const dirty = service.readonlyStateForPair(key)!;
    Object.assign(dirty.stopReview!.lastFailure!, { raw: 'secret', rows: 'secret', readFailure: 'secret' });
    const leg = dirty.stopReview!.hedge;
    Object.assign(leg, { average: 'secret', orderId: 'secret' });
    for (let i = 0; i < 10; i++) leg.fragments.push({ qty: 'secret', price: 'secret', at: 1, identityConflict: false });
    assert.doesNotMatch(JSON.stringify(review(dirty)), /secret/);
    assert.equal(review(dirty).hedge.retained.samples.length, 8);
    assert.equal(review(dirty).hedge.retained.truncated, true);
    assert.deepEqual(review(), failed);
    // 原拒绝先落盘。附表写入失败时不得把拒绝变成受理或重复发起复核。
    db.exec("CREATE TRIGGER fail_diag BEFORE INSERT ON stop_diagnostics BEGIN SELECT RAISE(ABORT, 'fail'); END");
    const retry = await service.state('OKX', 'tester', { pair: PEPE_PAIR });
    h.state.historyHeaders = { 'x-pagination-total': '5' };
    await assert.rejects(send('test-mcp-fail-diag', retry.revision), /两腿原单或逐笔成交未核清/);
    const calls = h.state.httpCalls;
    await assert.rejects(send('test-mcp-fail-diag', retry.revision), /两腿原单或逐笔成交未核清/);
    assert.equal(h.state.httpCalls, calls);
    assert.deepEqual(review().lastFailure, failed.lastFailure);
    db.exec('DROP TRIGGER fail_diag');
    await assert.rejects(send('test-mcp-next-diag', service.readonlyStateForPair(key)!.revision), /两腿原单或逐笔成交未核清/);
    const latest = review().lastFailure;
    assert.deepEqual([latest.check, latest.rows, latest.reportedTotal, latest.timeDeltaMs], ['trade-page', 1, 5, null]);
    assert.equal(db.prepare('SELECT count(*) AS n FROM stop_diagnostics').get()!.n, 1);
    assert.equal(service.readonlyStateForPair(key)!.job!.status, 'review');
    assert.equal(h.state.placeCalls, 2);
    assert.equal(h.state.cancelCalls, 0);
  } finally { db.close(); service.close(); }
});

test('CX-PEPE-STOP-MCP-LEGACY 旧原单缺独立累计额仍只读展示，归属不同或仅一端缺失时隐藏，不降低停止门槛', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: 1_800_000_100_000 });
  const h = await sixthPlaceBatch(t, true);
  h.runtime.link?.close();
  h.book.update(s => {
    const maker = s.job!.genericRepair!.first!;
    s.hedgeVeto!.amounts = { [maker.text]: maker.executedAmount! };
    delete maker.executedAmount;
    delete s.job!.lastOrders[1].executedAmount;
  });
  h.book.close();
  saveCredentials(h.dir, CREDS);
  const db = new DatabaseSync(join(h.dir, 'crossex-koru.sqlite'));
  const read = () => {
    const service = openCrossEx({ dir: h.dir, assertWriter() {}, now: Date.now, pause: h.runtime.pause,
      holdLocks: async () => ({ release() {} }), market: h.runtime.market,
      clientFactory: (_creds, _fetch, guard) => h.runtime.client(guard),
    });
    try {
      const snap = service.readonlyStateForPair(pairKey(PEPE_PAIR))!;
      return (readTokenCrossExStateView(snap) as Record<string, any>).job.genericRepair.stopReview;
    } finally { service.close(); }
  };
  try {
    const before = h.state.httpCalls;
    assert.equal(read(), undefined);
    db.prepare("UPDATE executions SET payload=json_remove(payload, '$.executedAmount') WHERE text=?").run(h.orders[0].text);
    const review = read();
    assert.equal(review.localCandidate, false);
    assert.equal(review.maker.executedAmount, null);
    assert.equal(review.maker.retained.fullAmountMatches, null);
    assert.equal(review.hedge.executedAmount, '194.7962326');
    assert.equal(review.lastFailure, null);
    db.prepare("UPDATE executions SET payload=json_set(payload, '$._scope','other') WHERE text=?").run(h.orders[0].text);
    assert.equal(read(), undefined);
    assert.equal(h.state.httpCalls, before);
  } finally { db.close(); }
});

test('CX-PEPE-STOP-RACE 并行全户读取看见同仓号减仓或外部挂单，旧快照不得停止', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: 1_800_000_100_000 });
  for (const mode of ['减仓', '挂单', '减仓且账户坏值', '挂单且账户坏值']) {
    const h = await sixthPlaceBatch(t, true);
    h.runtime.link?.close();
    h.book.close();
    saveCredentials(h.dir, CREDS);
    let afterAccount: (() => Promise<void>) | undefined;
    const service = openCrossEx({ dir: h.dir, assertWriter() {}, now: Date.now, pause: h.runtime.pause,
      holdLocks: async () => ({ release() {} }), market: h.runtime.market,
      clientFactory(_creds, _fetch, guard) {
        const api = h.runtime.client(guard);
        return { ...api, async account(...args) {
          const snapshot = await api.account(...args);
          await afterAccount?.();
          return snapshot;
        } };
      },
    });
    try {
      await service.tick();
      const view = await service.state('OKX', 'tester', { pair: PEPE_PAIR });
      let count = 0, observed = false;
      afterAccount = async () => {
        if (++count !== 2) return;
        t.mock.timers.tick(1);
        const calls = h.state.accountCalls;
        if (mode.startsWith('减仓')) h.qtyBySym[SYM_A] = '8666999';
        else h.state.extraOpenOrders.push({ ...h.orders[0], order_id: '777', text: 'external',
          state: 'OPEN', executed_qty: '0', executed_avg_price: '0', executed_amount: '0' });
        const equity = h.state.equity;
        if (mode.endsWith('坏值')) h.state.equity = '';
        await service.state('OKX', 'tester', { pair: PEPE_PAIR });
        observed = h.state.accountCalls > calls && (mode.endsWith('坏值') ? count === 2 : count >= 3);
        h.state.equity = equity;
        h.qtyBySym[SYM_A] = '8667000';
        h.state.extraOpenOrders.length = 0;
      };
      await assert.rejects(service.command('control', { confirm: true, requestId: 'pepe-review-race', action: 'stop',
        jobId: view.job!.id, portfolioKey: pairKey(PEPE_PAIR), revision: view.revision,
        bindingVersion: view.bindingVersion }, 'tester'), /组合、持仓或账户已变化/, mode);
      assert.ok(observed, mode);
      assert.equal(service.readonlyState().inBatch, true, mode);
      assert.equal(service.readonlyState().job!.status, 'review', mode);
      assert.equal(h.state.placeCalls, 2, mode);
      assert.equal(h.state.cancelCalls, 0, mode);
    } finally { service.close(); }
  }
});

test('CX-PEPE-PAGES 固定窗口读到短页，后页反证、重叠和分页矛盾均保留争议', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: 1_800_000_100_000 });
  let elapsed = 0;
  t.mock.method(performance, 'now', () => elapsed);
  for (const mode of ['完整', '跨页重号', '总数变化', '错位', '后页反证', '超时', '末行超时', '时钟回退', '超限']) {
    const { book, state, runtime } = await sixthPlaceBatch(t, true);
    const [maker] = state.historyTrades;
    const pages: number[] = [];
    let window = '', captured = 0;
    runtime.reads.routerVeto = (data, trade) => {
      if (trade && Array.isArray(data) && data.some(row => row.transaction_id === maker.transaction_id)) {
        captured++;
        if (mode === '末行超时') queueMicrotask(() => queueMicrotask(() => t.mock.timers.tick(8001)));
      }
    };
    state.tradePage = (url, trades) => {
      const page = Number(url.searchParams.get('page')), offset = (page - 1) * 100;
      pages.push(page);
      const filter = url.search.replace(/page=\d+/, '');
      if (page === 1) window = filter;
      else assert.equal(filter, window);
      const first = trades[0].symbol === maker.symbol;
      const others = Array.from({ length: first ? 100 : 98 }, (_, i) => ({
        ...trades[0], order_id: '88888', text: 'other', transaction_id: String(2000 + i),
      }));
      const rows = [...others, ...trades].slice(offset, offset + 100);
      if (!first) return Response.json(rows); // 无页头，100 条后必须再查空页。
      if (page === 2) {
        if (mode === '跨页重号') rows.push(others[0]);
        if (mode === '后页反证') rows[0] = { ...maker, price: '0.001' };
        if (mode === '超时') t.mock.timers.tick(8001);
        if (mode === '时钟回退') {
          t.mock.timers.setTime(Date.now() - 1000);
          elapsed += 8001;
        }
      }
      const total = mode === '超限' ? 1001 : mode === '跨页重号' || (mode === '总数变化' && page === 1) ? 102 : 101;
      return Response.json(rows, { headers: { 'x-pagination-total': String(total), 'x-pagination-limit': '100',
        'x-pagination-offset': String(mode === '错位' ? 0 : offset) } });
    };
    let committed = false;
    const trace = new StopTrace();
    const action = verifyPepeStop(runtime, { revision: book.revision, jobId: book.state.job!.id,
      bindingVersion: book.state.bindingVersion }, () => {}, () => { committed = true; }, trace);
    if (mode === '完整') {
      await action;
      assert.deepEqual(pages, [1, 2, 1, 2, 1, 2, 1, 2]);
    } else {
      await assert.rejects(action, mode);
      assert.deepEqual(pages, mode === '超限' ? [1] : [1, 2], mode);
      assert.equal(book.state.job!.status, 'review');
      if (mode === '后页反证') assert.equal(trace.check, 'trade-conflict');
      if (mode === '跨页重号') assert.equal(trace.check, 'trade-duplicate');
      if (mode === '末行超时') assert.equal(trace.matched, 1);
    }
    assert.equal(captured, mode === '超限' ? 0 : mode === '完整' ? 2 : 1, mode);
    assert.equal(committed, mode === '完整', mode);
    assert.equal(state.placeCalls, 2);
    assert.equal(state.cancelCalls, 0);
  }
});

test('CX-PEPE-STOP-PREFIX 逐笔需核到保存的每个累计量及各精度均价，不能拆开同毫秒成交', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: 1_800_000_100_000 });
  for (const mode of ['一致', '低价', '高价', '另一精度', '同毫秒']) {
    // 25348 后两笔等量异价，不能挑出均价有利的那笔拼成 37674。
    const { book, state, runtime, orders } = await sixthPlaceBatch(t, true, false, undefined, mode === '同毫秒' ? [
      ['25348', '0.0038959', 0], ['12326', '0.0038959', 0], ['12326', '0.003896', 0],
    ] : undefined);
    const [, a, b] = state.historyTrades;
    if (mode !== '同毫秒') b.create_time = String(Number(a.create_time) + 1);
    t.mock.timers.tick(2);
    const price = mode === '高价' ? '0.01' : mode === '低价' ? '0.003894' : '0.0038959';
    checkLateRouterEvidence(book, { ...orders[1], state: 'PARTIALLY_FILLED', executed_qty: '37674',
      executed_avg_price: price, executed_amount: new D(price).mul(37674).toFixed() }, false, Date.now());
    assert.equal(book.state.hedgeVeto!.progressAverages?.[orders[1].text]?.['37674'], price);
    if (mode === '另一精度') book.update(s => {
      s.hedgeVeto!.averageChecks = { [orders[1].text]: { '37674': ['0.0038959001'] } };
    });
    const body = { revision: book.revision, jobId: book.state.job!.id, bindingVersion: book.state.bindingVersion };
    let committed = false;
    const action = verifyPepeStop(runtime, body, () => {}, () => { committed = true; });
    if (mode === '一致') await action;
    else await assert.rejects(action, mode);
    assert.equal(committed, mode === '一致', mode);
    assert.equal(state.placeCalls, 2);
    assert.equal(state.cancelCalls, 0);
  }
});

test('CX-PEPE-STOP-TIED 同毫秒仅认可由整笔数量唯一确定且前后相容的进度，拒绝歧义与跨轮变化', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: 1_800_000_100_000 });
  for (const mode of ['重排', '六位', '七位', '两段', '后组', '拆笔', '跨毫秒凑量', '互斥进度',
    '低价', '高价', '附加均价', '缺主均价', '整组反证', '换号', '时间改变', '换仓', '第二轮缺页']) {
    const { book, state, runtime, orders, posIdBySym } = await sixthPlaceBatch(t, true, false, undefined, sixFills);
    const hedge = orders[1].text;
    const prices: Record<string, string> = { '37674': '0.0038959' };
    if (mode === '六位') prices['37674'] = '0.003895';
    if (mode === '七位' || mode === '后组') {
      delete prices['37674'];
      prices['49262'] = mode === '七位' ? '0.0038959' : '0.003895';
    }
    if (mode === '两段') prices['31861'] = '0.0038959';
    if (mode === '拆笔') prices['37673'] = '0.0038959';
    if (mode === '跨毫秒凑量') prices['738'] = '0.003896';
    if (mode === '互斥进度') prices['1412'] = '0.003896';
    if (mode === '低价') prices['37674'] = '0.003894';
    if (mode === '高价') prices['37674'] = '0.003896';
    if (mode === '整组反证') {
      prices['37673'] = '0.0038959';
      prices['39086'] = '0.00389';
    }
    book.update(s => {
      const veto = s.hedgeVeto!;
      veto.progressAverages = { [hedge]: prices };
      if (mode === '附加均价') veto.averageChecks = { [hedge]: { '37674': ['0.0038959001'] } };
      if (mode === '缺主均价') veto.averageChecks = { [hedge]: { '31861': ['0.0038959'] } };
    });
    const pause = runtime.pause;
    runtime.pause = async ms => {
      await pause(ms);
      if (mode === '换号') state.historyTrades[5].transaction_id = '900';
      if (mode === '时间改变') state.historyTrades[5].create_time = String(Number(state.historyTrades[5].create_time) - 1);
      if (mode === '换仓') posIdBySym[SYM_A] = '7777';
      if (mode === '第二轮缺页') state.historyHeaders = { 'x-pagination-total': '100' };
      state.historyTrades.reverse();
    };
    let committed = false;
    const trace = new StopTrace();
    const action = verifyPepeStop(runtime, { revision: book.revision, bindingVersion: book.state.bindingVersion,
      jobId: book.state.job!.id }, () => {}, () => { committed = true; }, trace);
    const pass = ['重排', '六位', '七位', '两段', '后组'].includes(mode);
    if (pass) await action;
    else {
      const second = ['换号', '时间改变', '换仓', '第二轮缺页'].includes(mode);
      if (second) await assert.rejects(action, mode);
      else await assert.rejects(action, /Binance 对冲腿总量与金额已核齐，中间成交进度未通过核验/, mode);
      assert.equal(trace.round, second ? 2 : 1, mode);
      if (!second) assert.equal(trace.check, 'progress', mode);
      if (['低价', '高价', '附加均价', '整组反证', '换号', '时间改变'].includes(mode)) {
        assert.equal(book.state.hedgeVeto?.confirmedConflict, true, mode);
      }
      if (['拆笔', '跨毫秒凑量', '互斥进度', '缺主均价', '第二轮缺页'].includes(mode)) {
        assert.equal(reviewBatch(book), 'pepe', mode);
      }
    }
    assert.equal(committed, pass, mode);
    assert.equal(state.placeCalls, 2, mode);
    assert.equal(state.cancelCalls, 0, mode);
  }
});

test('CX-PEPE-STOP-BOUNDARY 六笔两毫秒的全部 17 个中间累计量按相同精度核验，拒绝错价、错额及额外约束冲突', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: 1_800_000_100_000 });
  const seen = new Set<string>();
  // 第一毫秒任意非空子集，或第一毫秒全部加第二毫秒其中一笔。不以成交编号推断先后。
  const prefixes = [...Array.from({ length: 15 }, (_, i) => i + 1), 31, 47];
  for (const mask of prefixes) {
    const rows = sixFills.filter((_, i) => mask & (1 << i));
    const qty = rows.reduce((sum, [q]) => sum.plus(q), new D(0));
    const total = rows.reduce((sum, [q, p]) => sum.plus(new D(q).mul(p)), new D(0));
    const price = total.div(qty).toDecimalPlaces(6, D.ROUND_DOWN).toFixed();
    const { book, runtime, state, orders } = await sixthPlaceBatch(t, true, false, undefined, sixFills);
    const key = qty.toFixed();
    if (mask === 15) assert.deepEqual([key, price, total.toFixed()], ['39086', '0.003895', '152.2752886']);
    book.update(s => { s.hedgeVeto!.progressAverages = { [orders[1].text]: { [key]: price } }; });
    await verifyPepeStop(runtime, { revision: book.revision, bindingVersion: book.state.bindingVersion,
      jobId: book.state.job!.id }, () => {}, () => { seen.add(key); });
    assert.equal(state.placeCalls, 2, key);
    assert.equal(state.cancelCalls, 0, key);
  }
  assert.equal(seen.size, 17);

  for (const mode of ['七位', '六位', '错额', '向上取整', '额外均价冲突', '已锁定']) {
    const { book, runtime, state, orders } = await sixthPlaceBatch(t, true, false, undefined, sixFills);
    const hedge = orders[1].text;
    const price = mode === '七位' ? '0.0038959' : mode === '向上取整' ? '0.003896' : '0.003895';
    book.update(s => {
      const veto = s.hedgeVeto!;
      veto.progressAverages = { [hedge]: { '37674': '0.0038959', '39086': price, '49262': '0.0038959' } };
      veto.progressAmounts = { [hedge]: { '39086': mode === '错额' ? '152.2752885' : '152.2752886' } };
      if (mode === '额外均价冲突') veto.averageChecks = { [hedge]: { '39086': ['0.0038959037'] } };
      if (mode === '已锁定') veto.confirmedConflict = true;
    });
    const pause = runtime.pause;
    runtime.pause = async ms => { await pause(ms); state.historyTrades.reverse(); };
    let accepted = false;
    const pass = mode === '七位' || mode === '六位';
    const action = verifyPepeStop(runtime, { revision: book.revision, bindingVersion: book.state.bindingVersion,
      jobId: book.state.job!.id }, () => {}, () => { accepted = true; });
    if (pass) await action;
    else {
      await assert.rejects(action, mode);
      assert.equal(book.state.hedgeVeto?.confirmedConflict, true, mode);
    }
    assert.equal(accepted, pass, mode);
    assert.equal(state.placeCalls, 2, mode);
    assert.equal(state.cancelCalls, 0, mode);
  }
});

test('CX-PEPE-STOP-AMOUNT 独立分段金额只能否决，均价尾零按固定精度核验，缺证不能遮住反证', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: 1_800_000_100_000 });
  for (const mode of ['错额', '去尾零', '五位错价', '缺均价异额', '无均价同额', '同量改额', '两轮间改额',
    '无效额', '缺证及矛盾', '无金额旧批', '先缺后补', '整组错额']) {
    const tail = mode === '去尾零' || mode === '五位错价';
    const h = await sixthPlaceBatch(t, true, false, undefined, tail ? [
      ['1000', '0.0038901', 0], ['2000', '0.0038988', 0], ['34674', '0.0038959', 0], ['12326', '0.003896', 0],
    ] : sixFills);
    const { book, orders, runtime, state } = h;
    const qty = tail ? '1000' : mode === '整组错额' ? '39086' : '37674';
    const price = mode === '去尾零' ? '0.003890' : mode === '五位错价' ? '0.00388' :
      mode === '整组错额' ? '0.0038959036' : mode === '缺证及矛盾' ? '0.003894' : '0.0038959';
    const amount = tail ? '3.8901' : '146.7741366';
    const report = (value?: string, avg: string | null = price) => {
      const row: Row = { ...orders[1], state: 'PARTIALLY_FILLED', executed_qty: qty, executed_avg_price: avg, executed_amount: value };
      if (avg === null) delete row.executed_avg_price;
      if (value === undefined) delete row.executed_amount;
      checkLateRouterEvidence(book, row, false, Date.now());
    };
    if (mode === '缺证及矛盾') book.update(s => {
      s.hedgeVeto!.progressAverages = { [orders[1].text]: { '37673': '0.0038959' } };
    });
    if (mode === '无金额旧批' || mode === '先缺后补') report();
    else if (mode === '无均价同额') report(amount, null);
    else if (mode === '缺均价异额') report('147', null);
    else report(mode === '错额' || mode === '整组错额' ? '147' : mode === '无效额' ? 'bad' : amount);
    if (mode === '先缺后补') report(amount);
    if (mode === '同量改额') {
      report('147');
      const snapshot = stopReviewSnapshot(book, pairKey(PEPE_PAIR))!;
      assert.equal(snapshot.confirmedConflict, true);
      assert.equal(snapshot.hedge.progress[0].executedAmount, amount);
    }
    if (mode === '两轮间改额') {
      const pause = runtime.pause;
      runtime.pause = async ms => { await pause(ms); report('147'); };
    }
    const pass = ['去尾零', '无金额旧批', '先缺后补', '无均价同额'].includes(mode);
    let accepted = false;
    const action = verifyPepeStop(runtime, { revision: book.revision, bindingVersion: book.state.bindingVersion,
      jobId: book.state.job!.id }, () => {}, () => { accepted = true; });
    if (pass) await action;
    else {
      await assert.rejects(action, mode);
      assert.equal(book.state.hedgeVeto!.confirmedConflict, true, mode);
      markRestart(book, Date.now());
      assert.equal(reviewBatch(book), 'unsettled', mode);
    }
    assert.equal(accepted, pass, mode);
    assert.equal(state.placeCalls, 2);
    assert.equal(state.cancelCalls, 0);
  }
});

test('CX-PEPE-STOP-LOOKUP 核单遇到分段回报后断流，新进度留存，重试不能绕过错额', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: 1_800_000_100_000 });
  for (const mode of ['断流错额', '断流同额', '新进度']) {
    const { book, orders, runtime, state } = await sixthPlaceBatch(t, true, false, undefined, sixFills);
    const client = runtime.client, value = mode === '断流错额' ? '147' : '146.7741366';
    runtime.client = guard => {
      const api = client(guard), lookup = api.lookup.bind(api);
      api.lookup = async (intent, id, watch) => {
        if (watch && intent.text === orders[1].text) {
          const row = { ...orders[1], state: 'PARTIALLY_FILLED', executed_qty: '37674',
            executed_avg_price: '0.0038959', executed_amount: value };
          watch.record(classify(watch, [{ row, trade: false }]).seen);
          if (mode !== '新进度') throw new Error('断流');
        }
        return lookup(intent, id, watch);
      };
      return api;
    };
    let stopped = false;
    const action = () => verifyPepeStop(runtime, { revision: book.revision, bindingVersion: book.state.bindingVersion,
      jobId: book.state.job!.id }, () => {}, () => { stopped = true; });
    await assert.rejects(action());
    assert.equal(stopped, false);
    assert.equal(book.state.hedgeVeto!.progressAmounts?.[orders[1].text]?.['37674'], value);
    assert.equal(book.state.hedgeVeto!.progressAverages?.[orders[1].text]?.['37674'], '0.0038959');
    runtime.client = client;
    if (mode === '断流错额') {
      await assert.rejects(action());
      assert.equal(book.state.hedgeVeto!.confirmedConflict, true);
    } else await action();
    assert.equal(stopped, mode !== '断流错额');
    assert.equal(state.placeCalls, 2);
    assert.equal(state.cancelCalls, 0);
  }
});

test('CX-PEPE-STOP-RAW 同页改量、跨轮换号和过早成交先于其他错误留存，缺项补齐可重试', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: 1_800_000_100_000 });
  for (const mode of ['同页改量', '换号且减仓', '过早且坏行', '缺成交号', '缺数量', '分页后换号', '单笔超量',
    '超量缺价', '超量缺时', '改量缺价在前', '改量缺价在后', '重启后改量', '缺原单账户', '无账户且错号', '无账户且错方向']) {
    const h = await sixthPlaceBatch(t, true);
    const { runtime, state, book } = h;
    const b = state.historyTrades[2], original = { ...b };
    const pause = runtime.pause;
    const hedge = h.orders[1], originalOrder = { ...hedge };
    if (mode.includes('账户')) delete hedge.user_id;
    if (mode === '无账户且错号') hedge.text = 'wrong-text';
    if (mode === '无账户且错方向') hedge.side = 'SELL';
    if (mode.startsWith('超量缺')) {
      b.qty = '50001';
      if (mode === '超量缺价') delete b.price;
      else delete b.create_time;
    }
    if (mode.startsWith('改量缺价')) {
      const partial: Row = { ...b, qty: '12325' };
      delete partial.price;
      state.historyTrades.splice(mode.endsWith('在前') ? 2 : 3, 0, partial);
    }
    if (mode === '重启后改量') {
      b.qty = '12325';
      delete b.price;
    }
    if (mode === '同页改量') state.historyTrades.push({ ...b, qty: '12325', price: '0.0038961' });
    if (mode === '过早且坏行') {
      b.create_time = String(Date.now() - 90_000);
      state.historyTrades.unshift({ ...b, order_id: '999', text: 'other', price: 'broken' });
    }
    if (mode === '缺数量') delete b.qty;
    if (mode === '单笔超量') b.qty = '50001';
    if (mode === '缺成交号') delete b.transaction_id;
    if (mode === '分页后换号') runtime.pause = async ms => {
      await pause(ms);
      state.historyHeaders = { 'x-pagination-total': '5' };
    };
    if (mode === '换号且减仓') runtime.pause = async ms => {
      await pause(ms);
      b.transaction_id = '507';
      h.qtyBySym[SYM_A] = '8666999';
    };
    let committed = false;
    const send = () => verifyPepeStop(runtime, { revision: book.revision, bindingVersion: book.state.bindingVersion,
      jobId: book.state.job!.id }, () => {}, () => { committed = true; });
    await assert.rejects(send(), mode);
    if (mode.startsWith('改量缺价')) state.historyTrades.splice(mode.endsWith('在前') ? 2 : 3, 1);
    Object.assign(hedge, originalOrder);
    if (mode === '同页改量') state.historyTrades.pop();
    if (mode === '过早且坏行') state.historyTrades.shift();
    state.historyHeaders = {};
    h.qtyBySym[SYM_A] = '8667000';
    Object.assign(b, original);
    runtime.pause = pause;
    markRestart(book, Date.now());
    if (mode === '分页后换号') b.transaction_id = '507';
    if (mode.startsWith('缺')) await send();
    else {
      await assert.rejects(send(), mode);
      assert.equal(reviewBatch(book), 'unsettled', mode);
      assert.ok(book.state.hedgeVeto?.confirmedConflict, mode);
    }
    assert.equal(committed, mode.startsWith('缺'), mode);
    assert.equal(state.placeCalls, 2);
    assert.equal(state.cancelCalls, 0);
  }
});

test('CX-PEPE-STOP-GUARD 同量换仓、原号或逐笔反证、缺页与复核期间变化都不能交接', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: 1_800_000_100_000 });
  for (const mode of ['换号', '错仓时间', '新挂单', '原单消失', '换原号', '首腿改额', '首腿零额', '首腿坏额', '错成交号', '错方向', '换户',
    '逐笔缺失', '重复', '少报', '分页', '改价', '两读之间改号', '账本变化', '再次争议', '缺身份', '持仓归属', '未决',
    '早于原仓', '早于任务', '分页反证', '同户整页']) {
    const h = await sixthPlaceBatch(t, true);
    const { book, state, runtime, orders } = h;
    const batch = book.state.job!.genericRepair!.batch;
    const body = { revision: book.revision, jobId: book.state.job!.id, bindingVersion: book.state.bindingVersion };
    const [, a, b] = state.historyTrades;
    const pause = runtime.pause;
    let observed = false;
    let captured = false;
    if (mode === '同户整页') runtime.reads.routerVeto = (data, trade) => {
      if (trade && Array.isArray(data) && data.some(row => row.transaction_id === '509')) captured = true;
    };
    runtime.pause = async ms => {
      await pause(ms);
      observed = true;
      if (mode === '换号') h.posIdBySym[SYM_B] = '7777';
      if (mode === '错仓时间') h.posCreatedBySym[SYM_A] = String(Date.now());
      if (mode === '新挂单') state.extraOpenOrders.push({ ...orders[0], state: 'OPEN', executed_qty: '0', executed_avg_price: '0', executed_amount: '0' });
      if (mode === '原单消失') state.hideOrders = true;
      if (mode === '换原号') orders[1].text = 'other';
      if (mode === '首腿改额') orders[0].executed_amount = '1';
      if (mode === '首腿零额') orders[0].executed_amount = '0';
      if (mode === '首腿坏额') orders[0].executed_amount = 'bad';
      if (mode === '错成交号') a.transaction_id = '999';
      if (mode === '错方向') b.side = 'SELL';
      if (mode === '换户') b.user_id = '123';
      if (mode === '逐笔缺失') state.historyTrades.pop();
      if (mode === '重复') state.historyTrades.push(b);
      if (mode === '少报') b.qty = '12325';
      if (mode === '分页') state.historyHeaders = { 'x-pagination-total': '5' };
      if (mode === '分页反证') {
        state.historyHeaders = { 'x-pagination-total': '5' };
        state.historyTrades[0].price = '0.001';
      }
      if (mode === '同户整页') {
        state.historyHeaders = { 'x-pagination-total': '5' };
        state.historyTrades.unshift({ ...state.historyTrades[0], order_id: '777', transaction_id: '509', text: 'other' });
      }
      if (mode === '改价') b.price = '0.0038961';
      if (mode === '早于原仓') b.create_time = String(Date.now() - 45_000);
      if (mode === '早于任务') b.create_time = String(Date.now() - 90_000);
      if (mode === '两读之间改号') b.transaction_id = '507';
      if (mode === '账本变化') book.update(() => {});
      if (mode === '再次争议') checkLateRouterEvidence(book, { ...a, qty: '40000' }, true, Date.now());
      if (mode === '缺身份') delete h.posIdBySym[SYM_B];
      if (mode === '持仓归属') h.qtyBySym[SYM_A] = '8667001';
      if (mode === '未决') book.update(s => { s.job!.pending = s.job!.lastOrders[0]; });
    };
    let committed = false;
    const trace = new StopTrace();
    await assert.rejects(verifyPepeStop(runtime, body, () => {}, () => { committed = true; }, trace), mode);
    assert.equal(trace.round, 2, mode);
    if (mode === '分页') assert.deepEqual([trace.check, trace.leg, trace.rows, trace.reportedTotal], ['trade-page', 'maker', 1, 5]);
    if (mode === '分页反证') assert.deepEqual([trace.check, trace.leg, trace.rows, trace.reportedTotal], ['trade-conflict', 'maker', 1, 5]);
    if (mode.startsWith('首腿')) assert.deepEqual([trace.check, trace.leg], ['order-amount', 'maker'], mode);
    if (mode === '换户') assert.deepEqual([trace.check, trace.leg], ['trade-identity', 'hedge']);
    if (mode === '重复') assert.deepEqual([trace.check, trace.leg, trace.rows, trace.matched], ['trade-duplicate', 'hedge', 3, 2]);
    if (mode === '逐笔缺失') assert.deepEqual([trace.check, trace.leg, trace.matched, trace.matchedQty], ['trade-quantity', 'hedge', 1, '37674']);
    if (mode === '账本变化') assert.equal(trace.check, 'scope');
    assert.equal(observed, true, mode);
    assert.equal(committed, false, mode);
    assert.equal(book.state.job!.genericRepair!.batch, batch, mode);
    assert.equal(book.state.inBatch, true, mode);
    assert.equal(book.state.job!.status, 'review', mode);
    assert.equal(book.state.job!.autoResume, undefined, mode);
    assert.equal(state.placeCalls, 2, mode);
    assert.equal(state.cancelCalls, 0, mode);
    if (mode === '同户整页') assert.ok(captured);
    if (mode.startsWith('首腿') || ['改价', '两读之间改号', '再次争议', '早于原仓', '早于任务', '分页反证'].includes(mode)) {
      state.historyHeaders = {};
      state.historyTrades[0].price = orders[0].price;
      orders[0].executed_amount = '194.755';
      b.price = '0.003896';
      b.transaction_id = '502';
      b.create_time = a.create_time;
      markRestart(book, Date.now());
      assert.equal(reviewBatch(book), 'unsettled', mode);
      assert.ok(book.state.hedgeVeto?.confirmedConflict, mode);
      await assert.rejects(verifyPepeStop(runtime, { ...body, revision: book.revision }, () => {}, () => assert.fail()), mode);
    } else if (['逐笔缺失', '分页', '原单消失'].includes(mode)) {
      assert.equal(reviewBatch(book), 'pepe', mode);
    }
  }
});

test('CX-HEDGE-DISPUTE 重启后持仓同量不能清除已入账二腿的真实争议', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: 1_800_000_100_000 });
  const h = queueHarness(t);
  h.state.onPlaceOrder = o => {
    if (o.type !== 'MARKET') return h.fillOrder(o, o.qty);
    h.hedge(o);
    h.state.onAccountRead = () => {
      if (h.book.state.job?.pending) return;
      h.state.onAccountRead = () => {};
      h.pushPrivate('usertrades', { user_id: UID, order_id: o.order_id, symbol: o.symbol, side: o.side, text: o.text,
        transaction_id: '501', qty: o.qty, price: '0.0038298', create_time: String(Date.now()) });
    };
  };
  await executePairBatch(h.runtime);
  const batch = h.book.state.job!.genericRepair!.batch;
  const id = h.orders[1]!.text;
  markRestart(h.book, Date.now());
  assert.ok(h.book.hedgeDisputed(id));
  await assert.rejects(reconcileGenericAccount(h.runtime), /对冲原号迟到回报与结算记录冲突/);
  assert.equal(h.book.state.job?.status, 'review');
  assert.equal(h.book.state.job?.genericRepair?.batch, batch);
  assert.equal(h.book.state.job?.autoResume, undefined);
  assert.ok(h.book.hedgeDisputed(id));
  assert.equal(h.state.placeCalls, 2);
});

test('CX-ASSET-POOL 抵押币同值回声仍须扣除其他组合预留并核全户和逐币上限', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: 1_800_000_100_000 });
  for (const mode of ['account', 'asset', 'enough'] as const) {
    const h = queueHarness(t, 'B', '8000000', '10000');
    const aux = h.auxZeroAssetFrame('GT', { price: '10', balance: '10', equity: '10', available_balance: '10' });
    h.state.extraAssets.push(aux);
    if (mode === 'account') h.state.equity = '40000';
    const low = mode === 'asset';
    h.state.usdtAssetOverrides = { balance: '50000', equity: low ? '39900' : '59900', upnl: low ? '-10100' : '9900' };
    let sent = false;
    h.runtime.pause = async ms => {
      t.mock.timers.tick(Math.min(50, ms));
      const maker = h.orders[0]!;
      if (maker.state !== 'OPEN') return;
      if (sent) return h.fillOrder(maker, maker.qty);
      sent = true;
      h.pushPrivate('asset', aux);
    };
    await executePairBatch(h.runtime);
    const job = h.book.state.job!;
    assert.ok(sent, mode + ' ' + job.message);
    assert.equal(h.state.cancelCalls, mode === 'enough' ? 0 : 1, mode + ' ' + job.message);
    assert.equal(h.orders.length, mode === 'enough' ? 2 : 1);
    assert.equal(job.makerStats?.assetChecks?.echo ?? 0, mode === 'enough' ? 1 : 0);
  }
});

async function supplementRisk(t: TestContext, mode: 'reserve' | 'maintenance') {
  const h = queueHarness(t, 'B', '8000000', '0');
  h.state.usdtAssetOverrides = { balance: '50000', upnl: '10000' };
  let polls = 0;
  h.runtime.pause = async ms => {
    t.mock.timers.tick(Math.min(50, ms));
    const maker = h.orders[0]!;
    if (maker.state !== 'OPEN') return;
    if (++polls > 2) return h.fillOrder(maker, maker.qty);
    if (polls === 2) {
      h.pushPrivate('asset', h.usdtAssetFrame({ balance: '50000', equity: '40000', upnl: '-10000' }));
      return;
    }
    const data = h.usdtAssetFrame(h.state.usdtAssetOverrides);
    delete data.available_balance;
    if (mode === 'reserve') h.state.portfolioDebit = '10000';
    else h.state.maintenanceMargin = '59999';
    h.pushPrivate('asset', data);
  };
  await executePairBatch(h.runtime);
  const job = h.book.state.job!;
  assert.equal(h.state.cancelCalls, 1, mode + ' ' + job.message);
  assert.equal(h.orders.length, 1);
  assert.equal(h.orders[0]!.state, 'CANCELLED');
  return { polls, checks: job.makerStats?.assetChecks };
}

test('CX-ASSET-RESERVE 补读后按最新他组预留核对下一条 USDT 通知', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: 1_800_000_100_000 });
  const { polls, checks } = await supplementRisk(t, 'reserve');
  assert.equal(polls, 2);
  assert.equal(checks?.refreshed, 1);
  assert.equal(checks?.usdt, 1);
});

test('CX-ASSET-MAINT 补读发现维持保证金高于初始保证金须立即撤查', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: 1_800_000_100_000 });
  const { polls, checks } = await supplementRisk(t, 'maintenance');
  assert.equal(polls, 1);
  assert.equal(checks?.failed, 1);
  assert.equal(checks?.refreshed, undefined);
});

test('CX-ASSET-DEADLINE 缺余额打断保活先补读，原号慢查在途仍按通知后 350 毫秒保护首撤', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1_800_000_100_000 });
  for (const mode of ['refresh', 'lookup', 'terminal'] as const) {
    const h = queueHarness(t);
    h.state.usdtAssetOverrides = { balance: '50000', upnl: '10000' };
    const data = h.usdtAssetFrame(h.state.usdtAssetOverrides);
    delete data.available_balance;
    const pause = h.runtime.pause;
    h.runtime.pause = async ms => { await pause(ms); h.publishPublic(); };
    let release!: () => void;
    const stalled = new Promise<void>(resolve => { release = resolve; });
    let sent = 0, cancelled = 0, lookups = 0, checks = 0;
    const cancel = h.state.onCancelOrder;
    h.state.onCancelOrder = o => { cancelled = Date.now(); cancel(o); };
    h.state.onAccountRead = () => {
      if (mode !== 'refresh' || !h.state.protectionCalls) return;
      if (++checks === 1) {
        sent = Date.now();
        h.pushPrivate('asset', data);
        return stalled;
      }
      h.state.usdtAssetOverrides.available_balance = '1';
    };
    const client = h.runtime.client;
    h.runtime.client = guard => {
      const api = client(guard);
      const lookup = api.lookup.bind(api);
      api.lookup = async (...args) => {
        if (++lookups === 2 && mode !== 'refresh') {
          sent = Date.now();
          h.pushPrivate('asset', data);
          await stalled;
        } else if (mode === 'refresh' && sent && !cancelled) t.mock.timers.tick(900);
        return lookup(...args);
      };
      return api;
    };
    const batch = executePairBatch(h.runtime);
    await drainCallbacks();
    assert.ok(sent, mode);
    if (mode === 'refresh') {
      assert.ok(checks >= 2);
      assert.equal(cancelled, sent);
    } else {
      if (mode === 'terminal') {
        const maker = h.orders[0]!;
        h.fillOrder(maker, maker.qty);
        h.pushPrivate('order', { ...maker });
      }
      t.mock.timers.tick(349);
      assert.equal(h.state.cancelCalls, 0);
      t.mock.timers.tick(1);
      await drainCallbacks();
      assert.equal(cancelled, mode === 'terminal' ? 0 : sent + 350, mode);
      assert.equal(lookups, 2);
    }
    release();
    await batch;
    assert.equal(h.state.cancelCalls, mode === 'terminal' ? 0 : 1, mode);
    assert.equal(h.state.placeCalls, mode === 'terminal' ? 2 : 1, mode);
  }
});

test('CX-ASSET-ACK 下单回执前已见原号时保护首撤，丢回执仍同窗核单且不重发', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1_800_000_100_000 });
  for (const mode of ['slow', 'lost', 'conflict'] as const) {
    const h = queueHarness(t);
    h.state.usdtAssetOverrides = { balance: '50000', upnl: '10000' };
    const data = h.usdtAssetFrame(h.state.usdtAssetOverrides);
    delete data.available_balance;
    let release!: () => void;
    const stalled = new Promise<void>(resolve => { release = resolve; });
    let sent = 0, cancelled = 0;
    const cancel = h.state.onCancelOrder;
    h.state.onCancelOrder = o => { cancelled = Date.now(); cancel(o); };
    const client = h.runtime.client;
    h.runtime.client = guard => {
      const api = client(guard);
      const place = api.place.bind(api);
      api.place = async (...args) => {
        const id = await place(...args);
        const order = h.orders[0]!;
        h.pushPrivate('order', { ...order });
        sent = Date.now();
        h.pushPrivate('asset', data);
        if (mode === 'conflict') h.pushPrivate('order', { ...order, order_id: '999999' });
        await stalled;
        if (mode === 'lost') throw new Error('receipt lost');
        return id;
      };
      return api;
    };
    const batch = executePairBatch(h.runtime);
    await drainCallbacks();
    assert.ok(sent);
    assert.equal(h.book.evidence.pendingId, h.orders[0]!.order_id);
    t.mock.timers.tick(349);
    assert.equal(h.state.cancelCalls, 0);
    t.mock.timers.tick(1);
    await drainCallbacks();
    assert.equal(cancelled, mode === 'conflict' ? 0 : sent + 350, mode);
    t.mock.timers.tick(550);
    release();
    await batch;
    assert.equal(h.state.placeCalls, 1, mode);
    assert.equal(h.state.cancelCalls, mode === 'conflict' ? 0 : 1, mode);
    if (mode === 'conflict') assert.equal(h.book.state.job?.status, 'review');
    else assert.equal(h.orders[0]!.state, 'CANCELLED');
  }
});

test('CX-ASSET-UNRELATED 缺余额后查到无关行先撤原号并保留待核，身份冲突不得撤单', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1_800_000_100_000 });
  for (const conflict of [false, true]) {
    const h = queueHarness(t);
    h.state.usdtAssetOverrides = { balance: '50000', upnl: '10000' };
    const client = h.runtime.client;
    let reads = 0;
    h.runtime.client = guard => {
      const api = client(guard);
      const lookup = api.lookup.bind(api);
      api.lookup = async (...args) => {
        if (++reads !== 2) return lookup(...args);
        const data = h.usdtAssetFrame(h.state.usdtAssetOverrides);
        delete data.available_balance;
        h.pushPrivate('asset', data);
        if (conflict) h.pushPrivate('order', { ...h.orders[0]!, order_id: '999999' });
        t.mock.timers.tick(50);
        throw new OrderEvidence(true);
      };
      return api;
    };
    await executePairBatch(h.runtime);
    t.mock.timers.tick(1000);
    assert.equal(h.state.placeCalls, 1);
    assert.equal(h.state.cancelCalls, conflict ? 0 : 1);
    assert.equal(h.book.state.job?.pending?.text, h.orders[0]!.text);
    assert.equal(h.book.state.job?.status, 'review');
    assert.equal(h.book.state.job?.done, '40330');
  }
});

test('CX-ASSET-HANDOFF 回执与首查间连续缺项或断流须先保护原号，查错和撤单在途均不重发', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1_800_000_100_000 });
  for (const mode of ['repeated', 'disconnect', 'unrelated', 'lost', 'in-flight', 'identity'] as const) {
    const h = queueHarness(t);
    h.state.usdtAssetOverrides = { balance: '50000', upnl: '10000' };
    const data = h.usdtAssetFrame(h.state.usdtAssetOverrides);
    delete data.available_balance;
    let sent = 0, firstLookup = 0, firstCancel = 0, cancels = 0;
    let release!: () => void;
    const stalled = new Promise<void>(resolve => { release = resolve; });
    const cancel = h.runtime.cancelMaker;
    h.runtime.cancelMaker = async (...args) => {
      firstCancel ||= Date.now();
      cancels++;
      if (mode === 'in-flight') await stalled;
      await cancel(...args);
    };
    const client = h.runtime.client;
    h.runtime.client = guard => {
      const api = client(guard);
      const place = api.place.bind(api), lookup = api.lookup.bind(api);
      api.place = async (...args) => {
        const id = await place(...args);
        const order = h.orders[0]!;
        h.pushPrivate('order', { ...order });
        sent = Date.now();
        h.pushPrivate('asset', data);
        t.mock.timers.tick(50);
        if (mode === 'disconnect') h.runtime.link?.lost?.();
        else if (mode === 'identity') h.pushPrivate('order', { ...order, order_id: '999999' });
        else h.pushPrivate('asset', data);
        if (mode === 'lost') throw new Error('receipt lost');
        return id;
      };
      api.lookup = async (...args) => {
        firstLookup ||= Date.now();
        if (mode === 'unrelated' || mode === 'identity') throw new OrderEvidence(true);
        t.mock.timers.tick(900);
        return lookup(...args);
      };
      return api;
    };
    const batch = executePairBatch(h.runtime);
    if (mode === 'in-flight') {
      await drainCallbacks();
      t.mock.timers.tick(900);
      assert.equal(cancels, 1);
      assert.equal(firstLookup, 0);
      assert.equal(h.book.state.job?.pending?.text, h.orders[0]!.text);
      release();
    }
    await batch;
    t.mock.timers.tick(1000);
    assert.ok(sent && firstLookup, mode);
    assert.equal(firstCancel, mode === 'identity' ? 0 : sent + 50, mode);
    assert.equal(cancels, mode === 'identity' ? 0 : 1, mode);
    assert.equal(h.state.placeCalls, 1, mode);
    assert.equal(h.book.state.job?.done, '40330', mode);
    if (mode === 'unrelated' || mode === 'identity') {
      assert.equal(h.book.state.job?.status, 'review');
      assert.equal(h.book.state.job?.pending?.text, h.orders[0]!.text);
    } else assert.equal(h.orders[0]!.state, 'CANCELLED', mode);
  }
});

test('CX-ASSET-TIMER 补读与截止竞争只记一次，成功释放后可再次复核且旧时钟不撤单', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1_800_000_100_000 });
  for (const slow of [true, false]) {
    const h = queueHarness(t);
    h.state.usdtAssetOverrides = { balance: '50000', upnl: '10000' };
    const data = h.usdtAssetFrame(h.state.usdtAssetOverrides);
    delete data.available_balance;
    let release!: () => void;
    const stalled = new Promise<void>(resolve => { release = resolve; });
    let polls = 0;
    h.runtime.pause = async ms => {
      t.mock.timers.tick(ms);
      const maker = h.orders[0]!;
      if (maker.state !== 'OPEN') return;
      h.publishPublic();
      if (++polls === 1 || polls === 3) {
        if (slow) h.state.onAccountRead = () => { h.state.onAccountRead = () => {}; return stalled; };
        h.pushPrivate('asset', data);
      } else if (polls === 5) h.fillOrder(maker, maker.qty);
    };
    const batch = executePairBatch(h.runtime);
    if (slow) {
      await drainCallbacks();
      t.mock.timers.tick(349);
      assert.equal(h.state.cancelCalls, 0);
      t.mock.timers.tick(1);
      await drainCallbacks();
      assert.equal(h.state.cancelCalls, 1);
      release();
    }
    await batch;
    t.mock.timers.tick(1100);
    const checks = h.book.state.job?.makerStats?.assetChecks;
    assert.equal(checks?.failed ?? 0, slow ? 1 : 0);
    assert.equal(checks?.refreshed ?? 0, slow ? 0 : 2);
    assert.equal(h.state.cancelCalls, slow ? 1 : 0);
    assert.equal(h.state.placeCalls, slow ? 1 : 2);
  }
});

test('CX-ASSET-COOLDOWN 补读成功后一秒内再次缺项立即保护原号，在途慢查或无关行均不重撤', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1_800_000_100_000 });
  for (const mode of ['slow', 'unrelated', 'identity', 'terminal', 'writing'] as const) {
    const h = queueHarness(t);
    h.state.usdtAssetOverrides = { balance: '50000', upnl: '10000' };
    const data = h.usdtAssetFrame(h.state.usdtAssetOverrides);
    delete data.available_balance;
    let sent = 0, revoked = 0, cancelled = 0, lookups = 0;
    const cancel = h.state.onCancelOrder;
    h.state.onCancelOrder = o => { cancelled = Date.now(); cancel(o); };
    h.runtime.pause = async ms => {
      t.mock.timers.tick(ms);
      if (sent) return;
      sent = Date.now();
      h.pushPrivate('asset', data);
    };
    const second = () => {
      t.mock.timers.tick(50);
      revoked = Date.now();
      h.pushPrivate('asset', data);
      t.mock.timers.tick(900);
    };
    const client = h.runtime.client;
    h.runtime.client = guard => {
      const api = client(guard);
      const place = api.place.bind(api), lookup = api.lookup.bind(api);
      api.place = async (...args) => {
        const id = await place(...args);
        if (mode === 'writing') {
          h.pushPrivate('order', { ...h.orders[0]! });
          sent = Date.now();
          h.pushPrivate('asset', data);
          second();
        }
        return id;
      };
      api.lookup = async (...args) => {
        if (++lookups === 2 && mode !== 'writing') {
          const order = h.orders[0]!;
          if (mode === 'identity') h.pushPrivate('order', { ...order, order_id: '999999' });
          if (mode === 'terminal') {
            h.fillOrder(order, order.qty);
            h.pushPrivate('order', { ...order });
          }
          second();
          if (mode === 'unrelated' || mode === 'identity') throw new OrderEvidence(true);
        }
        return lookup(...args);
      };
      return api;
    };
    await executePairBatch(h.runtime);
    t.mock.timers.tick(1100);
    const job = h.book.state.job!;
    const skip = mode === 'identity' || mode === 'terminal';
    assert.equal(revoked - sent, 50, mode);
    assert.equal(cancelled, skip ? 0 : revoked, mode);
    assert.equal(h.state.cancelCalls, skip ? 0 : 1, mode);
    assert.equal(h.state.placeCalls, mode === 'terminal' ? 2 : 1, mode);
    if (mode === 'identity' || mode === 'unrelated') {
      assert.equal(job.status, 'review');
      assert.equal(job.pending?.text, h.orders[0]!.text);
    } else if (mode === 'slow') assert.equal(job.makerStats?.assetChecks?.refreshed, 1);
  }
});

test('CX-ASSET-QUEUE 已挂原号核对完整多币抵押回声与缺可用余额通知，显式风险和复核失败仍撤查', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: 1_800_000_100_000 });
  for (const mode of ['pool', 'aux', 'missing', 'debt', 'equity', 'balance', 'other-coin', 'new-coin', 'missing-low',
    'missing-id', 'missing-error', 'missing-l205', 'missing-late', 'missing-risk', 'missing-fill'] as const) {
    const h = queueHarness(t);
    const single = mode.startsWith('missing');
    const aux = h.auxZeroAssetFrame('GT', { price: '10', balance: '10', equity: '10', available_balance: '10' });
    if (!single) {
      h.state.extraAssets.push(aux);
      h.state.usdtAssetOverrides = { balance: '50000', equity: '59900', upnl: '9900' };
    } else h.state.usdtAssetOverrides = { balance: '50000', upnl: '10000' };
    let polls = 0;
    h.runtime.pause = async ms => {
      t.mock.timers.tick(Math.min(ms, 50));
      const maker = h.orders[0]!;
      if (maker.state !== 'OPEN') return;
      h.publishPublic();
      if (++polls >= 3) return h.fillOrder(maker, maker.qty);
      if (single && polls > 1) return;
      const data = h.usdtAssetFrame(h.state.usdtAssetOverrides);
      if (single) {
        delete data.available_balance;
        h.state.onAccountRead = () => {
          h.state.onAccountRead = () => {};
          if (mode === 'missing-low') h.state.usdtAssetOverrides.available_balance = '1';
          if (mode === 'missing-id') h.posIdBySym[SYM_A] = '999';
          if (mode === 'missing-error') throw new Error('read failed');
          if (mode === 'missing-l205') h.state.checkL205Error = new Error('lost');
          if (mode === 'missing-late') t.mock.timers.tick(351);
          if (mode === 'missing-risk') h.pushPrivate('asset', h.usdtAssetFrame({ liability: '1' }));
          if (mode === 'missing-fill') {
            h.fillOrder(maker, maker.qty);
            h.pushPrivate('order', { ...maker });
          }
        };
      }
      if (mode === 'debt') data.liability = '1';
      if (mode === 'equity') Object.assign(data, { equity: '10', upnl: '-49990' });
      if (mode === 'balance') Object.assign(data, { balance: '1', available_balance: '1', upnl: '59899' });
      h.pushPrivate('asset', mode === 'aux' ? aux : mode === 'other-coin' ? { ...aux, price: '9' } :
        mode === 'new-coin' ? { ...aux, coin: 'ETH' } : data);
    };
    await executePairBatch(h.runtime);
    const job = h.book.state.job!;
    const msg = mode + ' ' + job.message + ' ' + JSON.stringify(job.makerStats);
    const held = ['pool', 'aux', 'missing', 'missing-fill'].includes(mode);
    assert.equal(h.state.cancelCalls, held ? 0 : 1, msg);
    assert.equal(h.orders.length, held ? 2 : 1, msg);
    assert.equal(job.done, held ? '90330' : '40330', msg);
    if (mode === 'pool' || mode === 'aux') assert.equal(job.makerStats?.assetChecks?.echo, 2, msg);
    if (mode === 'missing') assert.equal(job.makerStats?.assetChecks?.refreshed, 1, msg);
    if (single && !held) assert.equal(job.makerStats?.assetChecks?.failed, 1, msg);
    if (!held) assert.equal(h.orders[0]!.state, 'CANCELLED', msg);
  }
});

for (const noise of ['本单客户号', '前单撤单回声', '卖一回摆', '买一回摆'] as const) {
  test('普通 Maker 同价排位保留 · ' + noise, async t => {
    t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1_800_000_100_000 });
    const h = queueHarness(t, noise === '买一回摆' ? 'A' : 'B');
    const prior = noise === '前单撤单回声';
    if (prior) {
      h.runtime.pause = async () => h.pushPrivate('asset', h.usdtAssetFrame({ available_balance: '0' }));
      await executePairBatch(h.runtime);
      assert.equal(h.orders[0]?.state, 'CANCELLED', h.book.state.job!.message);
      t.mock.timers.tick(600);
    }
    h.state.onPlaceOrder = o => {
      if (o.type === 'MARKET') return h.hedge(o);
      if (noise === '本单客户号') h.pushPrivate('order', { ...o, text: '', client_order_id: o.text });
    };
    let polls = 0;
    h.runtime.pause = async ms => {
      t.mock.timers.tick(Math.min(50, ms));
      const active = h.orders.at(-1)!;
      if (active.state !== 'OPEN' || ++polls > 3) return;
      if (polls === 3) return h.fillOrder(active, active.qty);
      if (prior) h.pushPrivate('order', h.orders[0]!);
      if (noise === '卖一回摆') {
        h.state.quoteBidB = polls === 1 ? '0.000010009' : '0.000010010';
        h.state.quoteAskB = polls === 1 ? '0.000010010' : '0.000010011';
      }
      if (noise === '买一回摆') {
        h.state.quoteAskA = polls === 1 ? '0.010002' : '0.010001';
        h.state.quoteBidA = polls === 1 ? '0.010001' : '0.010000';
        // 仅更新一档。标记价同时上涨导致原单保证金上升时，必须撤查。
        h.publicWs.push({ event: 'update', channel: 'order_book_20',
          result: { s: SYM_A, ts: Date.now(), b: [[h.state.quoteBidA, '500000']], a: [[h.state.quoteAskA, '500000']] } });
        return;
      }
      h.publishPublic();
    };
    await executePairBatch(h.runtime);
    assert.equal(h.state.cancelCalls, prior ? 1 : 0, h.book.state.job!.message);
    assert.equal(h.orders.length, prior ? 3 : 2, h.book.state.job!.message);
    assert.equal(h.book.state.job!.done, '90330', h.book.state.job!.message);
    assert.equal(h.qtyBySym[SYM_B], '-90330000');
    assert.equal(h.qtyBySym[SYM_A], '90330');
    assert.equal(h.book.state.job!.makerStats?.withFill, 1);
    assert.equal(h.book.state.job!.makerStats?.settled, prior ? 2 : 1);
    assert.equal(h.book.state.job!.makerStats?.zeroCancelled, prior ? 1 : 0);
  });
}

test('普通 Maker 保留排位对照回放 · 固定三十秒十个撮合时点，仅允许合规在挂单成交', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1_800_000_100_000 });
  const h = queueHarness(t);
  // 每三秒有一次主动买入，出现在本段 300ms。四段模拟短暂一跳，两段须保护撤单，其余平稳。
  // 撤单到重挂之间的撮合会自然错过。新旧版都从相同时间和仓量开始，不按版本或委托编号安排成交。
  const tape = ['tick', 'guard', 'flat', 'tick', 'flat', 'tick', 'guard', 'flat', 'tick', 'flat'];
  const start = Date.now();
  h.state.quoteBidB = '0.000010002';
  h.state.quoteAskB = '0.000010004';
  const open = h.state.quoteAskB;
  function updateMarket() {
    const elapsed = Date.now() - start;
    const mode = tape[Math.floor(elapsed / 3000)], offset = elapsed % 3000;
    h.state.quoteAskB = mode === 'tick' && offset === 100 ? '0.000010003' : open;
    h.state.quoteAskA = mode === 'guard' && offset === 100 ? '0.010004' : '0.010001';
    return !!mode && offset === 300;
  }
  h.runtime.pause = async ms => {
    t.mock.timers.tick(Math.min(100, ms));
    const o = h.orders.at(-1)!;
    const cross = updateMarket();
    if (o.state !== 'OPEN') return;
    h.publishPublic();
    if (cross && new D(o.price).lte(open)) h.fillOrder(o, o.qty);
  };
  while (Date.now() - start < 30_000) {
    const j = h.book.state.job!;
    assert.equal(j.status, 'running', j.message);
    if (j.nextAt! > Date.now()) t.mock.timers.tick(j.nextAt! - Date.now());
    if (Date.now() - start >= 27_300) { t.mock.timers.tick(30_000 - (Date.now() - start)); break; }
    updateMarket();
    await executePairBatch(h.runtime);
    assert.ok(h.orders.length <= 40);
  }
  const j = h.book.state.job!;
  const makers = h.orders.filter(o => o.time_in_force === 'POC');
  const paired = new D(j.done).minus('40330').toNumber();
  const cancelled = makers.filter(o => o.state === 'CANCELLED');
  const done = makers.filter(o => o.state === 'FILLED');
  const hedges = h.orders.filter(o => o.type === 'MARKET');
  const total = (rows: typeof done) => rows.reduce((sum, o) => sum.plus(new D(o.executed_avg_price).mul(o.executed_qty)), new D(0));
  const bps = total(done).div(total(hedges)).minus(1).mul(10000).toFixed(4);
  t.diagnostic(JSON.stringify({ paired, placed: makers.length, cancelled: cancelled.length, bps }));
  assert.equal(Date.now() - start, 30000);
  assert.equal(paired, 400000);
  assert.equal(makers.length, 12);
  assert.equal(cancelled.length, 4);
  assert.equal(bps, '2.9997');
  assert.equal(hedges.length, 8);
  assert.deepEqual(j.makerStats?.zeroReasons, { priceGuard: 2, chase: 2 });
  assert.equal(h.qtyBySym[SYM_B], '-440330000');
  assert.equal(h.qtyBySym[SYM_A], '440330');
  for (const maker of makers) assert.ok(new D(maker.price).gte(open));
});

test('普通 Maker 保留排位期间回到原价也须复核 L205、保证金及最初截止', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1_800_000_100_000 });
  for (const scenario of ['l205', 'margin', 'deadline'] as const) {
    const h = queueHarness(t);
    const start = Date.now();
    let fired = false;
    h.runtime.pause = async ms => {
      if (fired) { t.mock.timers.tick(ms); return; }
      fired = true;
      h.state.quoteBidB = '0.000010009';
      h.state.quoteAskB = '0.000010010';
      h.publishPublic();
      if (scenario === 'deadline') t.mock.timers.setTime(start + 151);
      else t.mock.timers.tick(100);
      if (scenario === 'l205') h.state.checkL205Error = new Error('L205 denied');
      if (scenario === 'margin') {
        const prices = h.runtime.link!.prices, snapshot = prices.snapshot.bind(prices);
        prices.snapshot = plan => {
          const value = snapshot(plan);
          return value && { ...value, gate: { ...value.gate, mark: '0.009980' } };
        };
      }
      // 只推一帧，避免其他盘口事件先触发校验。
      h.publicWs.push({ event: 'update', channel: 'order_book_5',
        result: { s: SYM_B, ts: Date.now(), b: [['0.000010010', '500000000']], a: [['0.000010011', '500000000']] } });
    };
    await executePairBatch(h.runtime);
    assert.equal(h.state.cancelCalls, 1, scenario);
    assert.equal(h.orders.length, 1, scenario);
    assert.equal(h.book.state.job!.lastOrders[0].makerCancel, scenario === 'deadline' ? 'chase' : 'risk', scenario);
    assert.equal(h.book.state.job!.done, '40330');
    assert.ok(Date.now() - start <= 151, scenario);
  }
});

test('普通 Maker 同价排位复核按原量保护，少一份深度或原量末档不满足价差立即撤查', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1_800_000_100_000 });
  for (const pulse of [true, false]) for (const short of [true, false]) {
    const h = queueHarness(t, 'B', '90830');
    h.state.quoteAskA = '0.010002';
    h.state.quoteBidB = '0.000010000';
    h.state.quoteAskB = '0.000010001';
    const start = Date.now();
    let fired = false;
    h.runtime.pause = async ms => {
      if (fired) { t.mock.timers.tick(ms); return; }
      fired = true;
      if (pulse) {
        h.publicWs.push({ event: 'update', channel: 'order_book_20',
          result: { s: SYM_A, ts: Date.now(), b: [['0.010000', '500000']], a: [['0.010001', '500000']] } });
      }
      t.mock.timers.tick(100);
      // 最低名义额使末批多留 1 份，新试算只需 49999 份，算出的最优挂价恰与 50000 份原单相同。
      const asks = [['0.009999', '1000'], ['0.010002', '48999']];
      if (!short) asks.push(['0.010007', '50000']);
      h.publicWs.push({ event: 'update', channel: 'order_book_20',
        result: { s: SYM_A, ts: Date.now(), b: [['0.009998', '500000']], a: asks } });
    };
    await executePairBatch(h.runtime);
    assert.equal(h.orders[0].qty, '50000000');
    assert.equal(h.orders[0].price, '0.000010004');
    assert.equal(h.state.cancelCalls, 1);
    assert.equal(Date.now() - start, 100);
    assert.equal(h.book.state.job!.lastOrders[0].makerCancel, 'size');
    assert.equal(h.book.state.job!.done, '40330');
  }
});

test('普通 Maker 保留排位不能把客户号回报中的空串当成零成交', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1_800_000_100_000 });
  const h = queueHarness(t);
  h.state.onPlaceOrder = o => h.pushPrivate('order', { ...o, text: '', client_order_id: o.text, executed_qty: '' });
  await executePairBatch(h.runtime);
  assert.equal(h.state.cancelCalls, 1);
  assert.equal(h.book.state.job!.lastOrders[0].makerCancel, 'order');
});

test('普通 Maker 排位防抖只限有授权的一跳追价，持续偏移、价差变差、深度不足、L205 或保证金变化均撤原号', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1_800_000_100_000 });
  for (const scenario of ['silent', 'repeat', 'adverse', 'depth', 'margin', 'asset', 'position', 'l205', 'old', 'two', 'partial'] as const) {
    const h = queueHarness(t, scenario === 'margin' ? 'A' : 'B');
    if (scenario === 'old') h.book.update(s => { delete s.job!.autoResume!.continuousRepriceUntil; });
    let attempt = 0;
    const start = Date.now();
    let cancelAt = 0;
    const cancel = h.state.onCancelOrder;
    h.state.onCancelOrder = o => {
      cancelAt = Date.now();
      // 首撤后才收到其他推送，不能覆盖原始归因。
      if (scenario === 'silent') h.pushPrivate('asset', h.usdtAssetFrame({ liability: '8' }));
      cancel(o);
    };
    h.runtime.pause = async ms => {
      if (attempt++ > 0) { t.mock.timers.tick(ms); return; }
      if (scenario === 'margin') {
        h.state.quoteBidA = '0.010001';
        h.state.quoteAskA = '0.010002';
        return h.publishPublic();
      }
      h.state.quoteBidB = '0.000010008';
      h.state.quoteAskB = scenario === 'two' ? '0.000010009' : '0.000010010';
      if (scenario === 'l205') h.state.checkL205Error = new Error('L205 denied');
      h.publishPublic();
      if (['old', 'two', 'l205'].includes(scenario)) return;
      t.mock.timers.tick(100);
      if (scenario === 'asset') return h.pushPrivate('asset', h.usdtAssetFrame({ liability: '10' }));
      if (scenario === 'position') return h.pushPrivate('position', h.positionFrame(SYM_B, { position_id: '9999' }));
      if (scenario === 'partial') {
        h.fillOrder(h.orders[0], '20000000');
        return h.pushPrivate('order', h.orders[0]);
      }
      if (scenario === 'adverse') {
        // OKX 卖一未动，Binance 对冲末档变贵，原单已不够 +1 bp。
        h.state.quoteAskA = '0.010011';
        return h.publishPublic();
      }
      if (scenario === 'depth') return h.publicWs.push({ event: 'update', channel: 'order_book_20',
        result: { s: SYM_A, ts: Date.now(), b: [['0.010000', '500000']], a: [['0.010001', '49999']] } });
      if (scenario === 'repeat') h.publishPublic();
      t.mock.timers.tick(50);
    };
    await executePairBatch(h.runtime);
    const j = h.book.state.job!;
    assert.equal(h.state.cancelCalls, 1, scenario);
    const delay = { silent: 150, repeat: 150, adverse: 100, depth: 100, margin: 0, asset: 100, position: 100,
      l205: 0, old: 0, two: 0, partial: 100 }[scenario];
    assert.equal(cancelAt - start, delay, scenario);
    assert.equal(j.pending, null, scenario);
    const expected = { silent: 'chase', repeat: 'chase', adverse: 'priceGuard', depth: 'market', margin: 'risk',
      asset: 'asset', position: 'position', l205: 'risk', old: 'chase', two: 'chase', partial: 'fill' }[scenario];
    assert.equal(j.lastOrders.at(-1)?.makerCancel, expected, scenario);
    assert.equal(j.done, scenario === 'partial' ? '60330' : '40330', scenario + ' ' + j.message);
    assert.equal(j.makerStats?.withFill, scenario === 'partial' ? 1 : 0);
    assert.deepEqual(j.makerStats?.zeroReasons, scenario === 'partial' ? {} : { [expected]: 1 });
    assert.equal(h.orders.length, scenario === 'partial' ? 2 : 1);
    t.mock.timers.tick(1000);
    assert.equal(h.state.cancelCalls, 1);
  }
});

test('普通 Maker 撤单归因只计已核零的相邻同价单，上一单的残缺、过时和异号回报不能保留排位', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1_800_000_100_000 });
  const h = queueHarness(t);
  const rows = [{}, { executed_qty: undefined }, { order_id: '1122' }, { attribute: 'ADL' },
    { price: '0.000010099' }, { executed_qty: '1000000' }, { state: 'OPEN' }, {}, { user_id: '999999' }];
  for (const [i, change] of rows.entries()) {
    if (i === 3) h.state.quoteAskB = '0.000010013';
    if (i === 7) t.mock.timers.tick(6000);
    let sent = false;
    h.runtime.pause = async ms => {
      if (sent || h.orders.at(-1)?.state !== 'OPEN') { t.mock.timers.tick(ms); return; }
      sent = true;
      if (i === 0) h.pushPrivate('asset', h.usdtAssetFrame({ available_balance: '0' }));
      else h.pushPrivate('order', { ...h.orders[i - 1], ...change });
    };
    await executePairBatch(h.runtime);
    const j = h.book.state.job!;
    assert.equal(h.state.cancelCalls, i + 1, String(i));
    assert.equal(j.pending, null, j.message);
    assert.equal(j.makerStats?.zeroCancelled, i + 1);
    assert.equal(j.makerStats?.samePrice, i < 3 ? i : i - 1);
    assert.equal(j.lastOrders[0].makerCancel, i === 0 ? 'asset' : i === 8 ? 'disconnect' : 'order', String(i));
    assert.equal(j.done, '40330');
    t.mock.timers.tick(600);
  }
});

test('1000PEPE/PEPE 40.33% 持仓：批前读账窗口与挂单等待期无害 position/asset 推送零误撤，异常帧全 fail-closed', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: 1_800_000_100_000 });
  t.after(() => t.mock.timers.reset());

  // 1. 正向：GET /accounts 返回多行 [USDT, GT(0)] 时，批前读账窗口 + 挂单等待期持续推送无变化双腿 position、零余额附属 GT 资产、充足 USDT 资产及已结清零成回声 -> 0 次撤单、直达成交对冲
  {
    const h = makeRealPepeHarness(t);
    h.state.extraAssets.push(h.auxZeroAssetFrame('GT'));
    await h.runtime.prepareMaker!();
    const priorClosed: Order = {
      venue: 'BINANCE', symbol: SYM_A, side: 'BUY', tif: 'POC', reduceOnly: false,
      text: 'cx-m-prior-zero', id: '2249225362479800', price: '0.010000', qty: '10000',
      filled: '0', average: null, status: 'CANCELLED', terminal: true, at: Date.now() - 500, makerZero: 'cancel',
    };
    h.book.update(s => { s.job!.lastOrders = [priorClosed]; });
    let pushedPre = false;
    h.state.onAccountRead = () => {
      if (pushedPre) return;
      pushedPre = true;
      h.pushPrivate('position', h.positionFrame(SYM_A));
      h.pushPrivate('position', h.positionFrame(SYM_B));
      h.pushPrivate('asset', h.auxZeroAssetFrame('GT'));
      h.pushPrivate('asset', h.usdtAssetFrame());
      h.pushPrivate('order', {
        user_id: UID, symbol: SYM_A, order_id: priorClosed.id, text: priorClosed.text, side: 'BUY',
        type: 'LIMIT', time_in_force: 'POC', business_type: 'FUTURE', exchange_type: 'BINANCE',
        attribute: 'COMMON', position_side: 'NONE', reduce_only: 'false', state: 'CANCELLED',
        price: priorClosed.price, qty: priorClosed.qty, executed_qty: '0', executed_avg_price: '0',
        update_time: String(priorClosed.at),
      });
    };
    let polls = 0;
    const origPause = h.runtime.pause;
    h.runtime.pause = async ms => {
      await origPause(ms);
      const maker = h.orders[0];
      if (!maker || maker.state !== 'OPEN') return;
      polls++;
      if (polls <= 3) {
        // 挂单期间高频推送无害双腿持仓、零余额附属币与充足 USDT
        h.pushPrivate('position', h.positionFrame(SYM_A));
        h.pushPrivate('position', h.positionFrame(SYM_B));
        h.pushPrivate('asset', h.auxZeroAssetFrame('GT'));
        h.pushPrivate('asset', h.usdtAssetFrame());
      } else {
        h.fillOrder(maker, maker.qty);
      }
    };
    h.state.onPlaceOrder = o => {
      if (o.time_in_force === 'IOC') h.fillOrder(o, o.qty);
    };

    await executePairBatch(h.runtime);
    assert.equal(h.state.cancelCalls, 0, '无害推送不应触发任何撤单');
    assert.equal(h.orders.length, 2, h.book.state.job?.message);
    assert.equal(h.book.state.job!.status, 'running');
    assert.equal(h.book.state.job!.done, '50330');
    assert.equal(h.qtyBySym[SYM_A], '50330');
    assert.equal(h.qtyBySym[SYM_B], '-50330000');
  }

  // 2. 负向 fail-closed 矩阵（挂单等待期任一异常推送必须立即触发撤单）
  const badPushes: Array<{
    name: string;
    channel: 'position' | 'asset';
    frame: (h: ReturnType<typeof makeRealPepeHarness>) => Row;
    debit?: string;
    setup?: (h: ReturnType<typeof makeRealPepeHarness>) => void;
  }> = [
    { name: 'qty-changed', channel: 'position', frame: h => h.positionFrame(SYM_A, { position_qty: '40331' }) },
    { name: 'position-id-changed', channel: 'position', frame: h => h.positionFrame(SYM_A, { position_id: '9999' }) },
    { name: 'create-time-changed', channel: 'position', frame: h => h.positionFrame(SYM_A, { create_time: String(Date.now() - 1000) }) },
    { name: 'leverage-changed', channel: 'position', frame: h => h.positionFrame(SYM_A, { leverage: '3' }) },
    { name: 'max-lev-dropped', channel: 'position', frame: h => h.positionFrame(SYM_A, { max_leverage: '10' }) },
    { name: 'isolated-mode', channel: 'position', frame: h => h.positionFrame(SYM_A, { margin_mode: 'ISOLATED' }) },
    { name: 'foreign-symbol', channel: 'position', frame: h => h.positionFrame(SYM_A, { symbol: 'BINANCE_FUTURE_BTC_USDT', position_qty: '1' }) },
    { name: 'adl-flag', channel: 'position', frame: h => h.positionFrame(SYM_A, { attribute: 'ADL' }) },
    { name: 'empty-position', channel: 'position', frame: () => ({}) },
    { name: 'usdt-low-available', channel: 'asset', frame: h => h.usdtAssetFrame({ available_balance: '1' }) },
    { name: 'usdt-liability', channel: 'asset', frame: h => h.usdtAssetFrame({ liability: '5', borrowing_initial_margin: '1', borrowing_maintenance_margin: '1' }) },
    { name: 'usdt-omit-equity-neg-upnl', channel: 'asset', frame: h => h.usdtAssetFrame({ equity: undefined, balance: '50000', upnl: '-60000', available_balance: '50000' }) },
    { name: 'usdt-omit-equity-upnl-only', channel: 'asset', frame: h => h.usdtAssetFrame({ equity: undefined, balance: undefined, upnl: '-60000', available_balance: '50000' }) },
    { name: 'usdt-omit-equity-bad-im', channel: 'asset', frame: h => h.usdtAssetFrame({ equity: undefined, futures_initial_margin: 'bad' }) },
    { name: 'usdt-omit-equity-excessive-im', channel: 'asset', frame: h => h.usdtAssetFrame({ equity: undefined, futures_initial_margin: '59950', futures_maintenance_margin: '200' }) },
    { name: 'usdt-omit-equity-mm-gt-im', channel: 'asset', frame: h => h.usdtAssetFrame({ equity: undefined, futures_initial_margin: '100', futures_maintenance_margin: '200' }) },
    { name: 'usdt-omit-equity-excessive-mm', channel: 'asset', frame: h => h.usdtAssetFrame({ equity: undefined, futures_maintenance_margin: '60000' }) },
    { name: 'usdt-avail-exceeds-balance', channel: 'asset', frame: h => h.usdtAssetFrame({ available_balance: '50000', balance: '100', upnl: '59900', equity: '60000' }) },
    { name: 'aux-nonzero-gt', channel: 'asset', frame: h => h.auxZeroAssetFrame('GT', { balance: '5', equity: '5', available_balance: '5' }) },
    { name: 'portfolio-debit-tightens-usdt', channel: 'asset', debit: '49000', frame: h => h.usdtAssetFrame({ available_balance: '49100' }) },
    {
      name: 'portfolio-debit-no-rest-usdt-avail',
      channel: 'asset',
      debit: '49000',
      setup: h => { h.state.usdtAssetOverrides = { available_balance: undefined }; },
      frame: h => h.usdtAssetFrame({ available_balance: '49100' }),
    },
    {
      name: 'pooled-multi-currency-account-rejects-usdt-push',
      channel: 'asset',
      setup: h => {
        h.state.extraAssets.push(h.auxZeroAssetFrame('USDC', {
          price: '1', balance: '50000', equity: '50000', available_balance: '50000',
        }));
      },
      frame: h => h.usdtAssetFrame(),
    },
  ];

  for (const tc of badPushes) {
    const h = makeRealPepeHarness(t, tc.debit ? { portfolioDebit: tc.debit } : undefined);
    tc.setup?.(h);
    await h.runtime.prepareMaker!();
    let pushed = false;
    const origPause = h.runtime.pause;
    h.runtime.pause = async ms => {
      if (!pushed && h.orders[0]?.state === 'OPEN') {
        pushed = true;
        h.pushPrivate(tc.channel, tc.frame(h));
        return;
      }
      await origPause(ms);
    };
    await executePairBatch(h.runtime);
    assert.equal(h.state.placeCalls, 1, `异常推送 ${tc.name} 前必须已成功发单`);
    assert.equal(h.state.cancelCalls, 1, `异常推送 ${tc.name} 必须立即触发撤单`);
    assert.equal(h.orders.length, 1, tc.name);
    assert.equal(h.book.state.job!.pending, null, tc.name);
  }

  // 3. 批前读账窗口收到真实异常推送（变仓）或 >64 条推送溢出，必须递增 link.version 并拦下发单（零委托）
  for (const preMode of ['changed-pos', 'overflow'] as const) {
    const h = makeRealPepeHarness(t);
    await h.runtime.prepareMaker!();
    let injected = false;
    h.state.onAccountRead = () => {
      if (injected) return;
      injected = true;
      if (preMode === 'changed-pos') {
        h.pushPrivate('position', h.positionFrame(SYM_A, { position_qty: '40331' }));
      } else {
        for (let i = 0; i < 65; i++) h.pushPrivate('position', h.positionFrame(SYM_A));
      }
    };
    await executePairBatch(h.runtime);
    assert.equal(h.state.placeCalls, 0, `批前 ${preMode} 不得继续发单`);
    assert.equal(h.book.state.job!.status, 'paused', preMode);
  }

  // 4. 批前读账窗口收到推送但批次在 pricing.errors 提前退出（未 flush），detach 必须递增 link.version 防止漏评
  {
    const h = makeRealPepeHarness(t, { available: '1' });
    await h.runtime.prepareMaker!();
    const beforeVer = h.runtime.link!.version;
    let injected = false;
    h.state.onAccountRead = () => {
      if (injected) return;
      injected = true;
      h.pushPrivate('position', h.positionFrame(SYM_A, { position_qty: '40331' }));
    };
    await executePairBatch(h.runtime);
    assert.equal(h.state.placeCalls, 0);
    assert.equal(h.book.state.job!.status, 'paused');
    assert.equal(h.runtime.link!.version, beforeVer + 1, '提前退出未 flush 缓冲推送时 detach 必须递增 link.version');
  }

  // 5. Hyperliquid 跨币种平仓：USDC 计价币资产推送影响 FX 折算，必须 fail-closed 立即撤单
  {
    const hlPair: PairConfig = {
      id: 'gate-pump-hl-pump',
      ratioMode: 'qty',
      ratio: '1',
      legA: { venue: 'GATE', symbol: 'GATE_FUTURE_PUMP_USDT', side: 'LONG' },
      legB: { venue: 'HYPERLIQUID', symbol: 'HYPERLIQUID_FUTURE_PUMP_USDC', side: 'SHORT' },
    };
    const dir = mkdtempSync(join(tmpdir(), 'cx-hl-close-fx-'));
    const hlNow = () => Date.now();
    const created = String(hlNow() - 30_000);
    const hlOrders: Array<Row & { order_id: string; text: string; state: string; update_time: string }> = [];
    let hlCancelCalls = 0;
    let hlPrivateWs!: FakeSocket;
    const hlJson = (body: unknown, status = 200) =>
      new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
    const hlFetch: typeof fetch = async (input, init) => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
      const path = url.pathname.replace(/^.*\/crossex\//, '');
      const method = (init?.method ?? 'GET').toUpperCase();
      if (method === 'GET' && path === 'accounts') {
        return hlJson({
          user_id: UID, position_mode: 'SINGLE', account_mode: 'CROSS_EXCHANGE',
          margin_balance: '60000', initial_margin: '1000', maintenance_margin: '200',
          initial_margin_rate: '20', maintenance_margin_rate: '50', available_margin: '50000',
          assets: [
            { user_id: UID, coin: 'USDT', exchange_type: 'CROSSEX', price: '1', equity: '60000',
              futures_initial_margin: '1000', futures_maintenance_margin: '200',
              borrowing_initial_margin: '0', borrowing_maintenance_margin: '0', available_balance: '50000', liability: '0' },
            { user_id: UID, coin: 'USDC', exchange_type: 'CROSSEX', price: '1', balance: '0', upnl: '0',
              equity: '0', available_balance: '0', borrowing_initial_margin: '0', borrowing_maintenance_margin: '0' },
          ],
        });
      }
      if (method === 'GET' && path === 'positions') {
        return hlJson([
          { user_id: UID, symbol: hlPair.legA.symbol, exchange_type: 'GATE', business_type: 'FUTURE',
            position_id: '8001', position_side: 'NONE', position_mode: 'SINGLE', position_qty: '1000',
            position_value: '1000', margin_mode: 'CROSS', isolated_margin: '0', leverage: '5', max_leverage: '20',
            create_time: created, update_time: String(hlNow()) },
          { user_id: UID, symbol: hlPair.legB.symbol, exchange_type: 'HYPERLIQUID', business_type: 'FUTURE',
            position_id: '8002', position_side: 'NONE', position_mode: 'SINGLE', position_qty: '-1000',
            position_value: '1000', margin_mode: 'CROSS', isolated_margin: '0', leverage: '5', max_leverage: '20',
            create_time: created, update_time: String(hlNow()) },
        ]);
      }
      if (method === 'GET' && path === 'open_orders') {
        return hlJson(hlOrders.filter(o => !['FILLED', 'CANCELLED', 'REJECT'].includes(o.state)));
      }
      if (method === 'GET' && path === 'positions/leverage') {
        return hlJson({ [hlPair.legA.symbol]: '5', [hlPair.legB.symbol]: '5' });
      }
      if (method === 'GET' && path.startsWith('orders/')) {
        const key = decodeURIComponent(path.slice('orders/'.length));
        const found = hlOrders.find(o => o.order_id === key || o.text === key);
        return found ? hlJson({ ...found }) : hlJson({ label: 'ORDER_NOT_FOUND' }, 404);
      }
      if (method === 'GET' && path === 'history_orders') return hlJson(hlOrders.map(o => ({ ...o })));
      return hlJson([], 200);
    };
    const hlSocket = (url: string): WebSocket => {
      const ws = new FakeSocket();
      if (!url.includes('/public')) {
        hlPrivateWs = ws;
        ws.onSend = raw => {
          const msg = JSON.parse(raw) as Row;
          if (msg.event === 'login') ws.push({ event: 'login', result: { code: '100000' }, payload: { conn_id: 'c', user_id: UID } });
          else if (msg.event === 'subscribe') ws.push({ event: 'subscribe', channel: msg.channel, result: { code: '100000' }, payload: msg.payload });
          else if (msg.event === 'api' && msg.channel === 'place_order') {
            const p = msg.payload as Row;
            const o = {
              ...p, user_id: UID, order_id: '888001', text: String(p.text), symbol: String(p.symbol), side: String(p.side),
              type: 'LIMIT', time_in_force: 'POC', exchange_type: 'GATE', business_type: 'FUTURE', attribute: 'COMMON',
              position_side: 'NONE', position_mode: 'SINGLE', reduce_only: 'true', price: String(p.price), qty: String(p.qty),
              state: 'OPEN', executed_qty: '0', executed_avg_price: '0', update_time: String(hlNow()),
            };
            hlOrders.push(o);
            ws.push({ time: msg.time, time_ms: hlNow(), channel: msg.channel, event: 'api', request_id: msg.request_id, result: { code: '100000' }, payload: { ...o } });
          } else if (msg.event === 'api' && msg.channel === 'cancel_order') {
            hlCancelCalls++;
            const o = hlOrders.find(x => x.order_id === String(msg.payload))!;
            o.state = 'CANCELLED';
            o.update_time = String(hlNow());
            ws.push({ time: msg.time, time_ms: hlNow(), channel: msg.channel, event: 'api', request_id: msg.request_id, result: { code: '100000' }, payload: { ...o } });
          }
        };
      }
      queueMicrotask(() => ws.onopen?.());
      return ws as unknown as WebSocket;
    };
    const hlBook = openLedger(dir, () => {}, undefined, hlNow);
    const hlPlan: Job['plan'] = {
      pair: hlPair, mode: 'maker', action: 'close', short: 'BINANCE', qty: '1000', slice: '500',
      intervalSec: 1, spreadBps: '-50', slippageBps: '30', capital: '150000',
      gateLeverage: '5', shortLeverage: '5', legALeverage: '5', legBLeverage: '5', feeBps: '5', dividend: '0',
    };
    const hlT0 = hlNow();
    hlBook.update(s => {
      s.binding = { uid: UID, fingerprint: 'fp-hl' };
      s.activePair = hlPair;
      setOwnedSymbol(s, hlPair.legA.symbol, '1000');
      setOwnedSymbol(s, hlPair.legB.symbol, '-1000');
      s.job = {
        id: 'job-hl-close', status: 'running', message: '', done: '0', startOwned: '1000', batches: 0,
        nextAt: hlT0, createdAt: hlT0 - 10_000, updatedAt: hlT0, validUntil: hlT0 + 86_400_000,
        pending: null, lastOrders: [], plan: hlPlan,
      };
      grantAutoResume(s.job);
    });
    const hlApi = (guard?: () => void) => createClient(CREDS, hlFetch, guard, UID, hlSocket, () => [hlPair.legA.symbol, hlPair.legB.symbol]);
    const hlQuote = (leg: LegSpec, at: number): Quote => ({
      venue: leg.venue, symbol: leg.symbol, at, mark: '1', markAt: at, bid: '1.000', ask: '1.001',
      bids: [['1.000', '50000']], asks: [['1.001', '50000']], funding: null, nextFunding: null,
      ruleAt: at, capacityAt: at, capacity: '50000', capacityError: null, error: null,
      quoteCoin: leg.venue === 'HYPERLIQUID' ? 'USDC' : 'USDT',
      bookSpec: leg.venue === 'HYPERLIQUID'
        ? { at, value: '1', decimalSize: false, native: 'PUMP', step: '1', tick: '0.001' }
        : { at, value: '1', decimalSize: false },
      rule: {
        tick: '0.001', min: '1', step: '1', minNotional: '10', maxLimit: '500000', maxMarket: '500000',
        defaultLeverage: '5', supportRpi: false,
        tiers: [{ min: '0', max: '1000000', leverage: '20', maintenance: '0.01', deduction: '0' }],
        ...(leg.venue === 'HYPERLIQUID' ? { hlMaxNotional: '5000000' } : {}),
      },
    });
    let hlPushed = false;
    const hlRuntime: Runtime = {
      book: hlBook,
      reads: privateReads(hlBook),
      now: hlNow,
      pause: async ms => {
        if (!hlPushed && hlOrders[0]?.state === 'OPEN') {
          hlPushed = true;
          hlPrivateWs.push({
            channel: 'asset', event: 'subscribe', time_ms: hlNow(), result: { code: '100000' },
            payload: { user_id: UID, coin: 'USDC', exchange_type: 'CROSSEX', price: '0.995', balance: '0', equity: '0', available_balance: '0' },
          });
          return;
        }
        t.mock.timers.tick(ms);
      },
      stopping: () => false,
      market: {
        read: async () => ({ gate: hlQuote(hlPair.legA, hlNow()), short: hlQuote(hlPair.legB, hlNow()) }),
        readPair: async () => ({ gate: hlQuote(hlPair.legA, hlNow()), short: hlQuote(hlPair.legB, hlNow()) }),
      },
      client: hlApi,
      async prepareMaker() {
        const api = hlApi();
        await api.account();
        hlRuntime.link = await connectMaker((n, l) => api.openMaker!(n, l), 'job-hl-close', hlBook.state.bindingVersion, undefined, undefined, hlNow);
      },
      async cancelMaker(intent, orderId) {
        const api = hlApi(() => {});
        await api.cancel!(intent, orderId, { uid: UID, intent, orderId, record() {} }, hlRuntime.link?.ws);
      },
    };
    t.after(() => { hlRuntime.link?.close(); hlBook.close(); rmSync(dir, { recursive: true, force: true }); });
    await hlRuntime.prepareMaker!();
    await executePairBatch(hlRuntime);
    assert.equal(hlCancelCalls, 1, 'Hyperliquid 跨币种平仓期间收到 USDC 资产推送必须 fail-closed 立即撤单');
    assert.equal(hlBook.state.job!.pending, null);
  }

  // 6. 非 Hyperliquid 跨币种 qty 平仓（GATE USDT + OKX USDC）：计价币 USDC 资产推送影响 FX 折算，同样必须 fail-closed 立即撤单
  {
    const crossPair: PairConfig = {
      id: 'gate-btc-okx-btc-usdc',
      ratioMode: 'qty',
      ratio: '1',
      legA: { venue: 'GATE', symbol: 'GATE_FUTURE_BTC_USDT', side: 'LONG' },
      legB: { venue: 'OKX', symbol: 'OKX_FUTURE_BTC_USDC', side: 'SHORT' },
    };
    const dir = mkdtempSync(join(tmpdir(), 'cx-cross-quote-close-'));
    const cNow = () => Date.now();
    const created = String(cNow() - 30_000);
    const cOrders: Array<Row & { order_id: string; text: string; state: string; update_time: string }> = [];
    let cCancelCalls = 0;
    let cPrivateWs!: FakeSocket;
    const cJson = (body: unknown, status = 200) =>
      new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
    const cFetch: typeof fetch = async (input, init) => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
      const path = url.pathname.replace(/^.*\/crossex\//, '');
      const method = (init?.method ?? 'GET').toUpperCase();
      if (method === 'GET' && path === 'accounts') {
        return cJson({
          user_id: UID, position_mode: 'SINGLE', account_mode: 'CROSS_EXCHANGE',
          margin_balance: '60000', initial_margin: '1000', maintenance_margin: '200',
          initial_margin_rate: '20', maintenance_margin_rate: '50', available_margin: '50000',
          assets: [
            { user_id: UID, coin: 'USDT', exchange_type: 'CROSSEX', price: '1', equity: '60000',
              futures_initial_margin: '1000', futures_maintenance_margin: '200',
              borrowing_initial_margin: '0', borrowing_maintenance_margin: '0', available_balance: '50000', liability: '0' },
            { user_id: UID, coin: 'USDC', exchange_type: 'CROSSEX', price: '1', balance: '0', upnl: '0',
              equity: '0', available_balance: '0', borrowing_initial_margin: '0', borrowing_maintenance_margin: '0' },
          ],
        });
      }
      if (method === 'GET' && path === 'positions') {
        return cJson([
          { user_id: UID, symbol: crossPair.legA.symbol, exchange_type: 'GATE', business_type: 'FUTURE',
            position_id: '9001', position_side: 'NONE', position_mode: 'SINGLE', position_qty: '1',
            position_value: '50000', margin_mode: 'CROSS', isolated_margin: '0', leverage: '5', max_leverage: '20',
            create_time: created, update_time: String(cNow()) },
          { user_id: UID, symbol: crossPair.legB.symbol, exchange_type: 'OKX', business_type: 'FUTURE',
            position_id: '9002', position_side: 'NONE', position_mode: 'SINGLE', position_qty: '-1',
            position_value: '50000', margin_mode: 'CROSS', isolated_margin: '0', leverage: '5', max_leverage: '20',
            create_time: created, update_time: String(cNow()) },
        ]);
      }
      if (method === 'GET' && path === 'open_orders') {
        return cJson(cOrders.filter(o => !['FILLED', 'CANCELLED', 'REJECT'].includes(o.state)));
      }
      if (method === 'GET' && path === 'positions/leverage') {
        return cJson({ [crossPair.legA.symbol]: '5', [crossPair.legB.symbol]: '5' });
      }
      if (method === 'GET' && path.startsWith('orders/')) {
        const key = decodeURIComponent(path.slice('orders/'.length));
        const found = cOrders.find(o => o.order_id === key || o.text === key);
        return found ? cJson({ ...found }) : cJson({ label: 'ORDER_NOT_FOUND' }, 404);
      }
      if (method === 'GET' && path === 'history_orders') return cJson(cOrders.map(o => ({ ...o })));
      return cJson([], 200);
    };
    const cSocket = (url: string): WebSocket => {
      const ws = new FakeSocket();
      if (!url.includes('/public')) {
        cPrivateWs = ws;
        ws.onSend = raw => {
          const msg = JSON.parse(raw) as Row;
          if (msg.event === 'login') ws.push({ event: 'login', result: { code: '100000' }, payload: { conn_id: 'c', user_id: UID } });
          else if (msg.event === 'subscribe') ws.push({ event: 'subscribe', channel: msg.channel, result: { code: '100000' }, payload: msg.payload });
          else if (msg.event === 'api' && msg.channel === 'place_order') {
            const p = msg.payload as Row;
            const o = {
              ...p, user_id: UID, order_id: '999001', text: String(p.text), symbol: String(p.symbol), side: String(p.side),
              type: 'LIMIT', time_in_force: 'POC', exchange_type: 'GATE', business_type: 'FUTURE', attribute: 'COMMON',
              position_side: 'NONE', position_mode: 'SINGLE', reduce_only: 'true', price: String(p.price), qty: String(p.qty),
              state: 'OPEN', executed_qty: '0', executed_avg_price: '0', update_time: String(cNow()),
            };
            cOrders.push(o);
            ws.push({ time: msg.time, time_ms: cNow(), channel: msg.channel, event: 'api', request_id: msg.request_id, result: { code: '100000' }, payload: { ...o } });
          } else if (msg.event === 'api' && msg.channel === 'cancel_order') {
            cCancelCalls++;
            const o = cOrders.find(x => x.order_id === String(msg.payload))!;
            o.state = 'CANCELLED';
            o.update_time = String(cNow());
            ws.push({ time: msg.time, time_ms: cNow(), channel: msg.channel, event: 'api', request_id: msg.request_id, result: { code: '100000' }, payload: { ...o } });
          }
        };
      }
      queueMicrotask(() => ws.onopen?.());
      return ws as unknown as WebSocket;
    };
    const cBook = openLedger(dir, () => {}, undefined, cNow);
    const cPlan: Job['plan'] = {
      pair: crossPair, mode: 'maker', action: 'close', short: 'OKX', qty: '1', slice: '0.5',
      intervalSec: 1, spreadBps: '-50', slippageBps: '30', capital: '150000',
      gateLeverage: '5', shortLeverage: '5', legALeverage: '5', legBLeverage: '5', feeBps: '5', dividend: '0',
    };
    const cT0 = cNow();
    cBook.update(s => {
      s.binding = { uid: UID, fingerprint: 'fp-cq' };
      s.activePair = crossPair;
      setOwnedSymbol(s, crossPair.legA.symbol, '1');
      setOwnedSymbol(s, crossPair.legB.symbol, '-1');
      s.job = {
        id: 'job-cq-close', status: 'running', message: '', done: '0', startOwned: '1', batches: 0,
        nextAt: cT0, createdAt: cT0 - 10_000, updatedAt: cT0, validUntil: cT0 + 86_400_000,
        pending: null, lastOrders: [], plan: cPlan,
      };
      grantAutoResume(s.job);
    });
    const cApi = (guard?: () => void) => createClient(CREDS, cFetch, guard, UID, cSocket, () => [crossPair.legA.symbol, crossPair.legB.symbol]);
    const cQuote = (leg: LegSpec, at: number): Quote => ({
      venue: leg.venue, symbol: leg.symbol, at, mark: '50000', markAt: at, bid: '50000', ask: '50001',
      bids: [['50000', '100']], asks: [['50001', '100']], funding: null, nextFunding: null,
      ruleAt: at, capacityAt: at, capacity: '100', capacityError: null, error: null,
      quoteCoin: leg.venue === 'OKX' ? 'USDC' : 'USDT',
      bookSpec: { at, value: '1', decimalSize: false },
      rule: {
        tick: '1', min: '0.1', step: '0.1', minNotional: '10', maxLimit: '1000', maxMarket: '1000',
        defaultLeverage: '5', supportRpi: false,
        tiers: [{ min: '0', max: '10000000', leverage: '20', maintenance: '0.01', deduction: '0' }],
      },
    });
    let cPushed = false;
    const cRuntime: Runtime = {
      book: cBook,
      reads: privateReads(cBook),
      now: cNow,
      pause: async ms => {
        if (!cPushed && cOrders[0]?.state === 'OPEN') {
          cPushed = true;
          cPrivateWs.push({
            channel: 'asset', event: 'subscribe', time_ms: cNow(), result: { code: '100000' },
            payload: { user_id: UID, coin: 'USDC', exchange_type: 'CROSSEX', price: '0.994', balance: '0', equity: '0', available_balance: '0' },
          });
          return;
        }
        t.mock.timers.tick(ms);
      },
      stopping: () => false,
      market: {
        read: async () => ({ gate: cQuote(crossPair.legA, cNow()), short: cQuote(crossPair.legB, cNow()) }),
        readPair: async () => ({ gate: cQuote(crossPair.legA, cNow()), short: cQuote(crossPair.legB, cNow()) }),
      },
      client: cApi,
      async prepareMaker() {
        const api = cApi();
        await api.account();
        cRuntime.link = await connectMaker((n, l) => api.openMaker!(n, l), 'job-cq-close', cBook.state.bindingVersion, undefined, undefined, cNow);
      },
      async cancelMaker(intent, orderId) {
        const api = cApi(() => {});
        await api.cancel!(intent, orderId, { uid: UID, intent, orderId, record() {} }, cRuntime.link?.ws);
      },
    };
    t.after(() => { cRuntime.link?.close(); cBook.close(); rmSync(dir, { recursive: true, force: true }); });
    await cRuntime.prepareMaker!();
    await executePairBatch(cRuntime);
    assert.equal(cCancelCalls, 1, '非 Hyperliquid 跨币种 qty 平仓收到 USDC 资产推送必须 fail-closed 立即撤单');
    assert.equal(cBook.state.job!.pending, null);
  }
});

const drainCallbacks = () => new Promise<void>(resolve => setImmediate(resolve));

// 使用真实账户解析、WS 挂撤和 SQLite，只有网络回包与时间可控。
async function replayRefresh(t: TestContext, event: 'fill' | 'partial' | 'stop' | 'move' | 'expired' | 'authorization' | 'missing' | 'depth' | 'zero',
  slowMs: number, limited = false) {
  const h = makeRealPepeHarness(t, { portfolioDebit: '1' });
  await h.runtime.prepareMaker!();
  const start = Date.now();
  if (event === 'authorization') h.book.update(s => { s.job!.validUntil = start + 4500; });
  let release!: () => void;
  const stalled = new Promise<void>(resolve => { release = resolve; });
  let refreshAt = 0, lookupAt = 0, hedgeAt = 0, cancelAt = 0, limitedUntil = 0;
  const pause = h.runtime.pause;
  h.runtime.pause = async ms => {
    await pause(ms);
    h.publishPublic();
  };
  const originalClient = h.runtime.client;
  h.runtime.client = guard => {
    const api = originalClient(guard);
    const lookup = api.lookup.bind(api);
    if (limited) api.readBackoff = () => Math.max(0, limitedUntil - Date.now());
    api.lookup = async (...args) => {
      if (refreshAt && !lookupAt) {
        t.mock.timers.tick(5);
        lookupAt = Date.now();
      }
      return lookup(...args);
    };
    return api;
  };
  const protection = h.runtime.market.protectionPair!;
  const readPair = h.runtime.market.readPair!;
  h.runtime.market.readPair = async (...args) => {
    const quotes = await readPair(...args);
    // 首腿成交 100ms 后，OKX 买盘已不足以对冲该笔 PEPE。
    if (event === 'depth' && refreshAt && Date.now() >= refreshAt + 110) {
      quotes.short.bids = [[quotes.short.bid!, '1000']];
    }
    return quotes;
  };
  h.runtime.market.protectionPair = async (...args) => {
    const result = await protection(...args);
    if (h.state.protectionCalls === 1) {
      await stalled;
      if (event === 'partial') throw new Error('late read failure');
    }
    return result;
  };
  h.state.onAccountRead = () => {
    if (h.state.protectionCalls === 1 && !refreshAt) {
      refreshAt = Date.now();
      return stalled;
    }
    if (h.book.state.job!.lastOrders[0]?.tif === 'POC') t.mock.timers.tick(5);
  };
  const cancel = h.state.onCancelOrder;
  h.state.onCancelOrder = o => {
    cancelAt = Date.now();
    cancel(o);
  };
  h.state.onPlaceOrder = o => {
    if (o.time_in_force !== 'IOC') return;
    hedgeAt = Date.now();
    h.fillOrder(o, o.qty);
  };
  const batch = executePairBatch(h.runtime);
  await drainCallbacks();
  assert.equal(refreshAt - start, 4000);
  t.mock.timers.tick(10);
  const published = Date.now();
  const maker = h.orders[0]!;
  if (limited) limitedUntil = published + 100;
  if (event === 'fill' || event === 'partial' || event === 'missing' || event === 'depth') {
    h.fillOrder(maker, event === 'partial' ? '4000' : maker.qty);
    if (event === 'missing') h.state.hideOrders = true;
    h.pushPrivate('order', maker);
  } else if (event === 'zero') {
    maker.state = 'CANCELLED';
    maker.update_time = String(Date.now());
    h.pushPrivate('order', maker);
  } else if (event === 'stop') {
    h.runtime.stopMaker!();
  } else if (event === 'move') {
    h.state.quoteBidA = '0.010005';
    h.state.quoteAskA = '0.010006';
    h.publishPublic();
  }
  await drainCallbacks();
  if (event === 'expired' || event === 'authorization') {
    t.mock.timers.tick((event === 'expired' ? 6000 : 4500) - (Date.now() - start));
    await drainCallbacks();
  }
  const beforeRelease = h.book.revision;
  t.mock.timers.tick(Math.max(0, refreshAt + slowMs - Date.now()));
  h.publishPublic();
  release();
  await batch;
  await drainCallbacks();
  const job = h.book.state.job!;
  const stats = {
    event, slowMs, lookupMs: lookupAt - published, hedgeMs: hedgeAt ? hedgeAt - published : null,
    cancelMs: cancelAt ? cancelAt - start : null, cancels: h.state.cancelCalls, places: h.state.placeCalls,
    hedged: h.orders[1]?.executed_qty ?? '0', status: job.status, pending: !!job.pending,
  };
  t.diagnostic(JSON.stringify(stats));
  const trackedAt = h.runtime.link!.prices.snapshot(job.plan)?.gate.capacityAt;
  return { h, stats, job, beforeRelease, refreshAt, trackedAt, start };
}

test('首腿成交后 cx-i 对冲超时，自动核对和重启均只查原号，200 秒后人工双读交接不重发', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: 1_800_000_100_000 });
  const h = makeRealPepeHarness(t);
  await h.runtime.prepareMaker!();
  const { runtime, book } = h, client = runtime.client;
  h.state.onPlaceOrder = o => h.fillOrder(o, o.qty);
  const requests: string[] = [], reads: string[] = [];
  runtime.client = guard => {
    const api = client(guard), place = api.place.bind(api), lookup = api.lookup.bind(api);
    api.place = async (...args) => {
      const intent = args[0];
      if (!intent.text.startsWith('cx-i-')) return place(...args);
      guard!();
      requests.push(intent.text);
      throw new Error('timeout');
    };
    api.lookup = async (...args) => {
      if (!args[0].text.startsWith('cx-i-')) return lookup(...args);
      reads.push(args[0].text);
      return null;
    };
    api.proveMissing = async (intent, sentAt, watch, purpose) => {
      assert.equal(intent.text, requests[0]);
      assert.equal(purpose, 'unknown-ioc-handoff');
      assert.equal(watch?.orderId, null);
      assert.equal(sentAt, book.state.pendingAt);
    };
    return api;
  };
  await executePairBatch(runtime);
  assert.equal(requests.length, 1);
  assert.equal(reads.length, 3);
  const sentAt = book.state.pendingAt!;
  t.mock.timers.tick(200_000);
  markRestart(book, Date.now());
  await runAutoResume({ runtime, lock: async () => {}, checkLock() {}, guardL205() {} });
  assert.equal(requests.length, 1);
  assert.equal(reads.length, 6);
  assert.equal(unknownIocHandoffAfter(book.state), sentAt + 120_000);
  h.qtyBySym[SYM_A] = h.qtyBySym[SYM_B] = '0';
  const { change } = await verifyHandoffConflict(runtime, { uid: UID, unknownIoc: true, pendingText: requests[0],
    revision: book.revision, bindingVersion: book.state.bindingVersion });
  await runtime.reads.settleJob(book.state.job!.id, () => book.update(change));
  assert.equal(reads.length, 9);
  assert.ok(reads.every(text => text === requests[0]));
  assert.equal(book.state.job!.status, 'stopped');
  assert.equal(book.state.job!.autoResume, undefined);
  assert.equal(book.state.job!.genericRepair, undefined);
  assert.equal(book.state.job!.lastOrders.length, 1);
  assert.equal(book.state.job!.unknownIocHandoff?.intent.text, requests[0]);
  markRestart(book, Date.now());
  assert.equal(autoResumeAt(book.state), null);
  assert.equal(requests.length, 1);
});

test('原号部分撤单早末笔 1 毫秒，去重逐笔齐全才按 3000 对冲一次', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: 1_800_000_100_000 });
  for (const mode of ['exact', 'reread', 'late', 'new', 'change', 'price', 'missing', 'quantity', 'average',
    'amount', 'other-id', 'other-owner', 'no-owner', 'wrong-side', 'later-open', 'missing-size', 'time'] as const) {
    const h = makeRealPepeHarness(t, { watchSettled: true });
    await h.runtime.prepareMaker!();
    let echoed = false;
    h.state.onPlaceOrder = o => h.fillOrder(o, o.time_in_force === 'POC' ? '3000' : o.qty);
    h.state.onCancelOrder = o => {
      o.state = 'CANCELLED';
      o.update_time = String(Date.now());
      if (mode === 'average') o.executed_avg_price = new D(o.price).minus('0.00000001').toFixed();
      if (mode === 'amount') o.executed_amount = '29.99';
      const trade = { text: o.text, user_id: UID, order_id: o.order_id, side: o.side,
        symbol: o.symbol, qty: '1000', price: o.price, transaction_id: '301', create_time: String(Date.now() + 1) };
      const last = { ...trade, transaction_id: '302', qty: mode === 'quantity' ? '1999' : '2000',
        order_id: mode === 'other-id' ? '999' : o.order_id,
        user_id: mode === 'other-owner' ? '998' : mode === 'no-owner' ? undefined : UID,
        side: mode === 'wrong-side' ? 'SELL' : o.side,
        create_time: String(Date.now() + (mode === 'time' ? 2 : 1)) };
      if (mode !== 'missing') h.pushPrivate('usertrades', trade);
      h.pushPrivate('usertrades', last);
      if (mode === 'reread') {
        const read = h.runtime.reads.begin()!;
        setImmediate(() => {
          read.watch.capture([last, trade, last], true);
          read.finish();
        });
      }
      if (mode === 'later-open' || mode === 'missing-size') h.pushPrivate('order', { ...o,
        state: 'OPEN', update_time: last.create_time, executed_qty: mode === 'missing-size' ? undefined : '3000' });
      h.state.onAccountRead = () => {
        if (echoed || h.book.state.job?.pending) return;
        echoed = true;
        h.pushPrivate('order', { ...o });
        h.pushPrivate('usertrades', { ...last,
          transaction_id: mode === 'new' ? '303' : last.transaction_id,
          qty: mode === 'change' ? '1999' : last.qty,
          price: mode === 'price' ? '0.00998' : last.price,
          create_time: mode === 'late' ? String(Date.now() + 2) : last.create_time });
      };
    };
    await executePairBatch(h.runtime);
    const job = h.book.state.job!;
    const msg = mode + ' ' + job.message;
    assert.equal(h.orders[0]!.qty, '10000', msg);
    if (mode === 'exact' || mode === 'reread') {
      assert.equal(echoed, true, msg);
      assert.equal(job.pending, null, msg);
      assert.equal(job.status, 'running', msg);
      assert.equal(job.done, '43330', msg);
      assert.deepEqual(h.orders.map(o => o.executed_qty), ['3000', '3000000'], msg);
      assert.equal(job.lastOrders.length, 2, msg);
    } else {
      assert.equal(h.state.placeCalls, 1, msg);
      assert.equal(job.status, 'review', msg);
      if (!echoed) {
        assert.equal(job.pending?.text, h.orders[0]!.text, msg);
        assert.equal(job.done, '40330', msg);
      }
    }
  }
});

test('保活在途遇满成或部分成交立即核对原号，只对冲实成量一次，迟到读数不能回写', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1_800_000_110_000 });
  const cases = [
    await replayRefresh(t, 'fill', 120),
    await replayRefresh(t, 'fill', 1500),
    await replayRefresh(t, 'partial', 1500),
    await replayRefresh(t, 'depth', 1500),
  ];
  for (const { h, stats, beforeRelease, refreshAt, trackedAt, start } of cases) {
    const partial = stats.event === 'partial';
    assert.equal(stats.lookupMs, 5);
    assert.equal(stats.hedgeMs, 10);
    assert.equal(stats.cancels, partial ? 1 : 0);
    assert.equal(stats.places, 2);
    assert.equal(stats.hedged, partial ? '4000000' : '10000000');
    assert.equal(stats.pending, false);
    assert.equal(stats.status, 'running');
    assert.equal(h.book.revision, beforeRelease);
    assert.equal(h.state.observedAccounts.includes(refreshAt), false);
    assert.equal(trackedAt, start, '迟到保护数据不能覆盖已终结批次的执行快照');
    assert.equal(h.state.protectionCalls, 1);
  }
});

test('保活异步读取不能越过原始截止、确认期限、停发或变价，晚到成功不能使已过期挂单续期', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1_800_000_140_000 });
  const cases = [];
  for (const event of ['stop', 'move', 'expired', 'authorization'] as const) {
    cases.push(await replayRefresh(t, event, 2500));
  }
  for (const { h, stats, beforeRelease, refreshAt } of cases) {
    assert.equal(stats.cancelMs, stats.event === 'expired' ? 6000 : stats.event === 'authorization' ? 4500 : 4010);
    assert.equal(stats.cancels, 1);
    assert.equal(stats.places, 1);
    assert.equal(stats.pending, false);
    assert.equal(h.book.revision, beforeRelease);
    assert.equal(h.state.observedAccounts.includes(refreshAt), false);
    assert.equal(h.state.protectionCalls, 1);
    if (stats.event === 'stop') assert.equal(stats.status, 'paused');
  }
});

test('保活中收到满成推送但原号查无，须保留待核且不得按推送先发 IOC', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1_800_000_170_000 });
  const { h, job, stats } = await replayRefresh(t, 'missing', 1500);
  assert.equal(stats.lookupMs, 5);
  assert.equal(stats.places, 1);
  assert.equal(stats.status, 'review');
  assert.equal(job.pending?.text, h.orders[0]!.text);
  assert.equal(h.book.state.pendingId, h.orders[0]!.order_id);
  assert.equal(h.book.state.pendingPositive, true);
  assert.equal(job.done, '40330');
});

test('保活期间新到限频禁止抢查，正成交保护撤单仍可中断，解限后按原号核实', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1_800_000_180_000 });
  const normal = await replayRefresh(t, 'zero', 120);
  const limited = await replayRefresh(t, 'zero', 120, true);
  assert.equal(normal.stats.lookupMs, 5);
  assert.equal(limited.stats.lookupMs, 115, '限频发生后须等待保活返回，不能因零成推送立即查原号');
  assert.equal(limited.stats.places, 1);
  assert.equal(limited.stats.pending, false);
  const partial = await replayRefresh(t, 'partial', 120, true);
  assert.equal(partial.stats.cancelMs, 4010);
  assert.equal(partial.stats.lookupMs, 105, '正成交先撤余，等 100ms 限频结束再查原号');
  assert.equal(partial.stats.hedged, '4000000');
  for (const event of ['stop', 'move', 'expired'] as const) {
    const { stats } = await replayRefresh(t, event, 2500, true);
    assert.equal(stats.cancelMs, event === 'expired' ? 6000 : 4010);
    assert.equal(stats.cancels, 1);
  }
});

test('持仓唤醒保留三秒预算内最后一次复查，慢读和限频不能缩短观察或越窗抢查', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: 1_800_000_185_000 });
  const cases = [
    { first: 2400, early: 0, sync: 2600, limit: 0, expected: [0, 2650, 2650] },
    { first: 2100, early: 300, sync: 2800, limit: 0, expected: [0, 2110, 2850, 2850] },
    { first: 2100, early: 300, sync: 2800, limit: 2950, expected: [0, 2110, 2950, 2950] },
    { first: 2100, early: 300, sync: 2800, limit: 3010, expected: [0, 2110] },
    { first: 2100, early: 900, sync: 2800, limit: 0, expected: [0, 2110] },
    // 抢读耗时只挤掉第三轮。第二轮能在三秒内发起，仍要保留原定 2900ms 的末轮。
    { first: 1400, early: 300, sync: 2800, limit: 0, expected: [0, 1410, 2450, 2900, 2900] },
    { first: 1400, early: 300, sync: 2800, limit: 2600, expected: [0, 1410, 2600, 2900, 2900] },
    { first: 1400, early: 300, sync: 3020, limit: 0, expected: [0, 1410, 2450, 2900] },
    // 一个实际查询已覆盖两个原定时点时，不再连续抢查同一仓位。
    { first: 1400, early: 1500, sync: 3020, limit: 0, expected: [0, 1410, 2910] },
    { first: 1400, early: 300, sync: 3020, limit: 2950, expected: [0, 1410, 2950] },
  ];
  const actual = [];
  for (const { first, early, sync, limit } of cases) {
    const h = makeRealPepeHarness(t);
    await h.runtime.prepareMaker!();
    const start = Date.now(), elapsed = () => Date.now() - start;
    const reads: number[] = [];
    let limitedUntil = 0;
    h.state.onPlaceOrder = o => {
      h.fillOrder(o, o.qty);
      if (o.time_in_force === 'POC') h.qtyBySym[SYM_A] = '40330';
    };
    const client = h.runtime.client;
    h.runtime.client = guard => {
      const api = client(guard), read = api.account.bind(api);
      api.readBackoff = () => Math.max(0, limitedUntil - elapsed());
      api.account = async (...args) => {
        if (h.orders.length !== 1) return read(...args);
        const at = elapsed();
        reads.push(at);
        if (at >= sync) h.qtyBySym[SYM_A] = '50330';
        const snapshot = await read(...args);
        if (reads.length === 1) t.mock.timers.tick(first);
        else if (reads.length === 2 && at < first + 250) {
          t.mock.timers.tick(early);
          limitedUntil = limit;
        }
        return snapshot;
      };
      return api;
    };
    let release: (() => void) | undefined;
    h.runtime.pause = async ms => {
      if (!release) return new Promise<void>(resolve => { release = resolve; });
      t.mock.timers.tick(ms);
    };
    const batch = executePairBatch(h.runtime);
    await drainCallbacks();
    assert.ok(release);
    t.mock.timers.tick(10);
    h.pushPrivate('position', h.positionFrame(SYM_A, { position_qty: '50330' }));
    await drainCallbacks();
    t.mock.timers.tick(Math.max(0, first + 250 - elapsed()));
    release();
    await batch;
    const result = { first, early, sync, limit, reads, status: h.book.state.job!.status, places: h.state.placeCalls };
    t.diagnostic(JSON.stringify(result));
    actual.push(result);
  }
  for (const [i, { sync, expected }] of cases.entries()) {
    const matched = expected.at(-1)! >= sync;
    assert.deepEqual(actual[i].reads, expected);
    assert.equal(actual[i].places, matched ? 2 : 1);
    assert.equal(actual[i].status, matched ? 'running' : 'review');
  }
});

test('首腿满成下单回执先查原号，查无仍撤余，矛盾终态待核，残缺或停发不延后撤单', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: 1_800_000_189_000 });
  for (const mode of ['full', 'missing', 'conflict', 'partial', 'incomplete', 'expired', 'limited', 'stop'] as const) {
    const h = makeRealPepeHarness(t);
    await h.runtime.prepareMaker!();
    const calls: string[] = [];
    h.state.onPlaceOrder = o => {
      h.fillOrder(o, o.time_in_force === 'POC' && mode === 'partial' ? '4000' : o.qty);
      if (o.time_in_force !== 'POC') return;
      if (mode === 'incomplete') delete o.attribute;
      if (mode === 'missing') h.state.hideOrders = true;
      if (mode === 'expired') t.mock.timers.tick(6000);
      if (mode === 'limited') h.state.readBackoffMs = 100;
      if (mode === 'stop') h.book.update(s => { s.job!.stopRequested = true; });
    };
    const client = h.runtime.client;
    h.runtime.client = guard => {
      const api = client(guard), lookup = api.lookup.bind(api);
      api.lookup = async (...args) => {
        if (args[0].tif === 'POC') {
          calls.push('lookup');
          if (mode === 'conflict') h.orders[0]!.state = 'CANCELLED';
        }
        return lookup(...args);
      };
      return api;
    };
    const cancel = h.runtime.cancelMaker!;
    h.runtime.cancelMaker = async (...args) => { calls.push('cancel'); return cancel(...args); };
    await executePairBatch(h.runtime);
    const job = h.book.state.job!;
    if (mode === 'full') {
      assert.deepEqual(calls, ['lookup']);
      assert.equal(h.state.placeCalls, 2);
      assert.equal(job.status, 'running');
    } else if (mode === 'missing' || mode === 'conflict') {
      assert.deepEqual(calls.slice(0, 2), ['lookup', 'cancel'], mode);
      assert.equal(job.status, 'review');
      assert.equal(job.pending?.text, h.orders[0]!.text);
      assert.equal(job.done, '40330');
      assert.equal(h.state.placeCalls, 1);
      if (mode === 'conflict') assert.equal(h.book.state.pendingConflict, true);
    } else assert.equal(calls[0], 'cancel', mode);
  }
});

test('持仓滞后等待只由有效本腿推送提前一次，仍按实际持仓核验并保留最后复查时点', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: 1_800_000_190_000 });
  const cases = [];
  for (const mode of ['match', 'lag-again', 'never', 'limited', 'wrong-position', 'old', 'other-leg', 'margin'] as const) {
    const h = makeRealPepeHarness(t);
    await h.runtime.prepareMaker!();
    const start = Date.now();
    const reads: number[] = [];
    let hedgeAt: number | null = null;
    let release: (() => void) | undefined;
    h.state.onPlaceOrder = o => {
      h.fillOrder(o, o.qty);
      if (o.time_in_force === 'IOC') hedgeAt = Date.now() - start;
      else h.qtyBySym[SYM_A] = '40330'; // 持仓接口先返回首腿成交前的仓位
    };
    h.state.onAccountRead = () => {
      if (h.orders.length === 1) reads.push(Date.now() - start);
    };
    h.runtime.pause = async ms => {
      if (!release) return new Promise<void>(resolve => { release = resolve; });
      t.mock.timers.tick(ms);
      if (mode === 'lag-again') {
        h.pushPrivate('position', h.positionFrame(SYM_A, { position_qty: '50330' }));
        if (Date.now() - start >= 1500) h.qtyBySym[SYM_A] = '50330';
      }
    };
    const batch = executePairBatch(h.runtime);
    await drainCallbacks();
    assert.ok(release);
    t.mock.timers.tick(10);
    if (mode !== 'lag-again' && mode !== 'never') h.qtyBySym[SYM_A] = '50330';
    if (mode === 'limited') h.state.readBackoffMs = 100;
    if (mode === 'margin') h.state.available = '0';
    const frame = mode === 'other-leg' ? h.positionFrame(SYM_B) : h.positionFrame(SYM_A, {
      position_qty: '50330',
      ...(mode === 'wrong-position' ? { position_id: '8001' } : {}),
      ...(mode === 'old' ? { update_time: String(start - 100) } : {}),
    });
    h.pushPrivate('position', frame);
    await drainCallbacks();
    if (Date.now() - start < 250) t.mock.timers.tick(250 - (Date.now() - start));
    h.state.readBackoffMs = 0;
    release();
    await batch;
    const stats = { mode, reads, hedgeAt, places: h.state.placeCalls, status: h.book.state.job!.status };
    assert.equal(h.state.cancelCalls, 0, mode);
    t.diagnostic(JSON.stringify(stats));
    cases.push(stats);
  }
  for (const { mode, reads, hedgeAt, places, status } of cases) {
    const canWake = ['match', 'lag-again', 'never', 'margin'].includes(mode);
    assert.equal(reads[1], canWake ? 10 : 250, mode);
    if (mode === 'never' || mode === 'lag-again') assert.deepEqual(reads.slice(0, 4), [0, 10, 750, 1500]);
    const blocked = mode === 'never' || mode === 'margin';
    assert.equal(places, blocked ? 1 : 2, mode);
    assert.equal(status, blocked ? 'review' : 'running', mode);
    assert.equal(hedgeAt, blocked ? null : mode === 'lag-again' ? 1500 : canWake ? 10 : 250);
  }
});

test('通用开仓 Maker 跨过 6 秒原地保活刷新（不撤单、不丢排队位），风控/外单/价格/限频失败全 fail-closed', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: 1_800_000_200_000 });
  t.after(() => t.mock.timers.reset());

  // 1. 正向：平静盘口跨过 16 秒（连续 3 次刷新保护数据 + 账户）不撤单，随后成交对冲
  {
    const h = makeRealPepeHarness(t);
    await h.runtime.prepareMaker!();
    const start = Date.now();
    const origPause = h.runtime.pause;
    h.runtime.pause = async ms => {
      await origPause(ms);
      h.publishPublic(Date.now());
      const maker = h.orders[0];
      if (maker && maker.state === 'OPEN' && Date.now() - start >= 16_000) {
        h.fillOrder(maker, maker.qty);
      }
    };
    h.state.onPlaceOrder = o => {
      if (o.time_in_force === 'IOC') h.fillOrder(o, o.qty);
    };

    await executePairBatch(h.runtime);
    assert.equal(h.state.cancelCalls, 0, '16 秒平静盘口内不应撤单');
    assert.ok(h.state.protectionCalls >= 3, `应原地刷新保护数据至少 3 次，实际 ${h.state.protectionCalls}`);
    assert.equal(h.orders.length, 2);
    assert.equal(h.book.state.job!.status, 'running');
    assert.equal(h.book.state.job!.done, '50330');
  }

  // 1b. 硬上限：平静盘口一直未成交，总保活受 MAKER_TTL_MS (45s) 硬封顶撤单
  {
    const h = makeRealPepeHarness(t);
    await h.runtime.prepareMaker!();
    const start = Date.now();
    const origPause = h.runtime.pause;
    h.runtime.pause = async ms => {
      await origPause(ms);
      h.publishPublic(Date.now());
    };
    await executePairBatch(h.runtime);
    const elapsed = Date.now() - start;
    assert.ok(elapsed >= 45_000 && elapsed < 47_500, `总保活必须受 45s MAKER_TTL_MS 封顶，实际 ${elapsed}ms`);
    assert.equal(h.state.cancelCalls, 1);
    assert.ok(h.state.protectionCalls >= 8);
    assert.equal(h.book.state.job!.pending, null);
  }

  // 1c. 24h 确认窗口边界：validUntil 仅剩 10s 时不得越窗续期，在 10s 边界撤单
  {
    const h = makeRealPepeHarness(t);
    const start = Date.now();
    h.book.update(s => { s.job!.validUntil = start + 10_000; });
    await h.runtime.prepareMaker!();
    const origPause = h.runtime.pause;
    h.runtime.pause = async ms => {
      await origPause(ms);
      h.publishPublic(Date.now());
    };
    await executePairBatch(h.runtime);
    const elapsed = Date.now() - start;
    assert.ok(elapsed >= 10_000 && elapsed < 12_000, `续期不得越过 validUntil(10s)，实际 ${elapsed}ms`);
    assert.equal(h.state.cancelCalls, 1);
    assert.equal(h.book.state.job!.pending, null);
  }

  // 2. 负向矩阵：立即撤单路径 (<5s) 与 6s 兜底路径 (6s~7.5s) 严格分离
  const failModes = [
    'external-order',
    'position-id',
    'low-available',
    'capacity-error',
    'price-moved',
    'book-revoked',
    'l205-breaker',
    'spec-changed',
    'open-orders-truncated',
    'margin-growth',
    'transient-read',
    'rate-limited',
    'protection-transient',
    'open-empty',
  ] as const;

  for (const mode of failModes) {
    const h = makeRealPepeHarness(t);
    await h.runtime.prepareMaker!();
    const start = Date.now();
    let triggered = false;
    const origPause = h.runtime.pause;
    h.runtime.pause = async ms => {
      await origPause(ms);
      const elapsed = Date.now() - start;
      if (!triggered && elapsed >= 3500) {
        triggered = true;
        if (mode === 'external-order') {
          h.state.extraOpenOrders.push({
            user_id: UID, order_id: '9999999', text: 'external-manual', symbol: SYM_A, side: 'BUY',
            type: 'LIMIT', time_in_force: 'POC', exchange_type: 'BINANCE', business_type: 'FUTURE',
            attribute: 'COMMON', position_side: 'NONE', reduce_only: 'false', price: '0.010000',
            qty: '100', state: 'OPEN', executed_qty: '0', executed_avg_price: '0', update_time: String(Date.now()),
          });
        } else if (mode === 'position-id') {
          h.posIdBySym[SYM_A] = '8888';
        } else if (mode === 'low-available') {
          h.state.available = '1';
        } else if (mode === 'capacity-error') {
          h.state.protectionCapacityError = '容量接口异常';
        } else if (mode === 'price-moved') {
          h.state.quoteBidA = '0.010005';
          h.state.quoteAskA = '0.010006';
        } else if (mode === 'book-revoked') {
          // 通过真实 createSpecHistory 撤销 OKX 规格，随后 protectionPair 刷新时 depth.at <= state.after 必须立即触发撤单
          h.revokeSpecB();
        } else if (mode === 'l205-breaker') {
          h.state.checkL205Error = new Error('L205 熔断已触发');
        } else if (mode === 'spec-changed') {
          h.state.protectionBookSpecB = {
            at: Date.now(), value: '1', decimalSize: false,
            lighter: { minQuote: '10', maxQuote: '5000000', maxBase: '5000000', maxPrice: '100', reduceOnly: true },
          };
        } else if (mode === 'open-orders-truncated') {
          h.state.openOrdersHeaders = { 'x-pagination-limit': '1' };
        } else if (mode === 'margin-growth') {
          // 对侧腿抬价使价差更有利（主腿限价不变），但对侧所需保证金上升 -> 禁止沿用原预留续期
          h.state.quoteBidB = '0.000010500';
          h.state.quoteAskB = '0.000010501';
        } else if (mode === 'rate-limited') {
          h.state.readBackoffMs = 5000;
        } else if (mode === 'transient-read') {
          h.state.accountError = new ReadFailure('temporary', true, false, 'accounts', 'network');
        } else if (mode === 'protection-transient') {
          h.state.protectionError = new Error('protection-network-timeout');
        } else if (mode === 'open-empty') {
          // 模拟刚被交易所撤单或成交但尚未被本次 refresh 延长，应不延长并在后续查单或到期兜底处理
          h.orders[0]!.state = 'CANCELLED';
          h.orders[0]!.update_time = String(Date.now());
        }
      }
      h.publishPublic(Date.now());
    };

    await executePairBatch(h.runtime);
    const elapsed = Date.now() - start;
    if (mode === 'rate-limited' || mode === 'protection-transient') {
      assert.ok(elapsed >= 6000 && elapsed < 7500, `${mode} 应不延长并在原 6s 兜底撤单（实际 ${elapsed}ms）`);
    } else if (mode === 'open-empty') {
      assert.ok(elapsed < 7500, `${mode} 不得无限延长（实际 ${elapsed}ms）`);
    } else {
      assert.ok(elapsed < 5000, `${mode} 必须立即撤单而非拖到 6s（实际 ${elapsed}ms）`);
    }
    if (mode !== 'open-empty') {
      assert.equal(h.state.cancelCalls, 1, `${mode} 必须撤单`);
    }
    if (mode === 'rate-limited') {
      assert.equal(h.book.state.job!.pending?.text, h.orders[0]!.text);
      assert.equal(h.book.evidence.pendingId, h.orders[0]!.order_id);
      t.mock.timers.tick(h.state.readBackoffMs);
      h.state.readBackoffMs = 0;
      await reconcileGenericAccount(h.runtime);
      assert.equal(h.state.cancelCalls, 1, '解限后先按原号查单，不重复撤单');
    }
    assert.equal(h.book.state.job!.pending, null, mode);
    assert.equal(h.orders.length, 1, mode);
  }
});

test('截图场景复现：needsGenericPendingRecovery 不抢占 autoResume，同轮单次核账直接续跑并保留健康 WS，非自动恢复与 drain 仍兜底', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'cx-pepe-svc-'));
  let clock = 1_800_000_300_000;
  let openMakerCalls = 0;
  let wsCloseCalls = 0;
  let accountReads = 0;
  let cancelCalls = 0;
  let failLookupOnce = true;
  let storedOrder: Order | null = null;
  let readBackoff = 0;

  const makeWs = () => {
    let alive = true;
    return {
      uid: UID,
      get alive() { return alive; },
      close() { if (alive) { alive = false; wsCloseCalls++; } },
      request: () => undefined,
    };
  };

  const svc = openCrossEx({
    dir,
    assertWriter() {},
    now: () => clock,
    pause: async ms => { clock += ms; },
    holdLocks: async () => ({ release() {} }),
    market: {
      async read() { return { gate: pepeQuote(PEPE_PAIR.legA, clock), short: pepeQuote(PEPE_PAIR.legB, clock) }; },
      async readPair() { return { gate: pepeQuote(PEPE_PAIR.legA, clock), short: pepeQuote(PEPE_PAIR.legB, clock) }; },
    },
    clientFactory: (_creds, _fetch, guard) => ({
      readBackoff: () => readBackoff,
      async account(): Promise<Account> {
        accountReads++;
        return {
          at: clock, uid: UID, equity: '60000', initialMargin: '1000', maintenanceMargin: '200',
          available: '50000', openBlocked: null, openOrders: [],
          leverage: { GATE: '5', BINANCE: '5', OKX: '5' },
          leverageBySymbol: { [SYM_A]: '5', [SYM_B]: '5' },
          positions: flat(),
          positionsBySymbol: { [SYM_A]: '0', [SYM_B]: '0' },
          risks: {},
        };
      },
      async history() { return { orders: [], trades: [] }; },
      async openMaker() {
        openMakerCalls++;
        return {
          ws: makeWs(),
          prices: executionPrices(() => new FakeSocket() as unknown as WebSocket, [SYM_A, SYM_B]),
        };
      },
      async place(intent) {
        guard?.();
        storedOrder = { ...intent, id: '2249225362479872', at: clock, terminal: false, filled: '0', average: null, status: 'OPEN' };
        if (failLookupOnce) {
          failLookupOnce = false;
          throw new Error('drop-reply');
        }
        return storedOrder.id;
      },
      async cancel(_intent, orderId) {
        cancelCalls++;
        if (storedOrder && storedOrder.id === orderId) {
          storedOrder = { ...storedOrder, status: 'CANCELLED', terminal: true, makerZero: 'cancel', at: clock };
        }
      },
      async lookup(intent) {
        // 首次批内查单故意全部查无导致留 pending 进 review，复现挂单遗留场景
        if (cancelCalls === 0 && storedOrder && storedOrder.text === intent.text) return null;
        return storedOrder && storedOrder.text === intent.text ? storedOrder : null;
      },
      async proveMissing() {},
      async setLeverage() {},
    }),
  });
  t.after(() => { svc.close(); rmSync(dir, { recursive: true, force: true }); });

  await svc.command('setup', {
    confirm: true, requestId: 'pepe-setup', bindingVersion: (await svc.state('OKX')).bindingVersion, credentials: CREDS,
  }, 'tester');
  const prev = await svc.preview(makePepePlan({ intervalSec: 2 }), 'tester');
  await svc.command('start', { confirm: true, requestId: 'pepe-start', previewId: prev.previewId, mode: 'maker' }, 'tester');

  // 第 1 轮 tick：挂单后查无超时 -> 留 pending 进 review（带有效 autoResume）
  await svc.tick();
  const afterFail = svc.readonlyState().job!;
  assert.equal(afterFail.status, 'review');
  assert.ok(afterFail.pending);
  assert.ok(afterFail.autoResume?.generic);
  assert.equal(openMakerCalls, 1);
  assert.equal(wsCloseCalls, 0, '通用任务进入自动恢复时不得销毁健康 WS');

  // 第 2 轮 tick：即使立即调用 tick()，也由 runAutoResume 在 0ms 同轮核清并直接切回 running，绝不落入截图 paused 文案
  const readsBeforeRecover = accountReads;
  // 让 lookup 能查到终态
  storedOrder = { ...storedOrder!, status: 'CANCELLED', terminal: true, makerZero: 'cancel', at: clock };
  cancelCalls = 1;
  await svc.tick();
  const afterRecover = svc.readonlyState().job!;
  assert.equal(afterRecover.status, 'running', afterRecover.message);
  assert.doesNotMatch(afterRecover.message, /请核对两腿持仓后决定继续或对齐/);
  assert.equal(afterRecover.pending, null);
  assert.equal(accountReads - readsBeforeRecover, 1, '同轮自动恢复只读一次账户');
  assert.equal(wsCloseCalls, 0, '恢复后继续复用同一条健康 WS');
  assert.equal(openMakerCalls, 1);

  // 人工暂停必须立即撤销 autoResume 并销毁 WS
  await svc.command('control', { confirm: true, requestId: 'pepe-pause', jobId: afterRecover.id, action: 'pause' }, 'tester');
  assert.equal(wsCloseCalls, 1, '人工暂停必须立即释放 WS');
  assert.equal(svc.readonlyState().job!.autoResume, undefined);

  // 对照 1：无 autoResume 的挂单遗留时，needsGenericPendingRecovery 仍自动撤查且首轮退避为 1s（不再被 30s 硬钳）并尊重 readBackoff
  await svc.command('control', { confirm: true, requestId: 'pepe-stop', jobId: afterRecover.id, action: 'stop' }, 'tester');
  failLookupOnce = true;
  cancelCalls = 0;
  storedOrder = null;
  const prevSingle = await svc.preview(makePepePlan({ qty: '10000', slice: '10000' }), 'tester');
  await svc.command('start', { confirm: true, requestId: 'pepe-single-start', previewId: prevSingle.previewId, mode: 'maker' }, 'tester');
  await svc.tick();
  const revJob = svc.readonlyState().job!;
  assert.equal(revJob.status, 'review');
  assert.ok(revJob.pending);
  if (revJob.autoResume) {
    // 人工点「暂停」退出自动恢复（截图按钮场景），验证立即释放 WS 且改由 needsGenericPendingRecovery 兜底
    await svc.command('control', { confirm: true, requestId: 'pepe-exit-auto', jobId: revJob.id, action: 'pause' }, 'tester');
    assert.equal(svc.readonlyState().job!.autoResume, undefined);
    assert.equal(wsCloseCalls, 2, '在 review 退出自动恢复也必须立即释放 WS');
  }
  // 首轮触发 needsGenericPendingRecovery 但查单仍返回 null（记录 attempt=1，退避 1000ms，而非旧版 30000ms）
  await svc.tick();
  assert.ok(svc.readonlyState().job!.pending);
  // 若按旧版 30s 硬钳，推进 1000ms 时不会触发恢复；新版 1000ms 后应立即触发核清
  clock += 1000;
  storedOrder = { ...storedOrder!, status: 'CANCELLED', terminal: true, makerZero: 'cancel', at: clock };
  cancelCalls = 1;
  await svc.tick();
  assert.equal(svc.readonlyState().job!.pending, null, '1000ms 后必须允许 needsGenericPendingRecovery 复核');
  assert.equal(svc.readonlyState().job!.status, 'paused');

  // 对照 2：SIGTERM drain 即使在通用任务持有 autoResume 时，也必须走 hasGenericPendingForDrain 撤查核清且不自动恢复到 running
  await svc.command('control', { confirm: true, requestId: 'pepe-stop-2', jobId: svc.readonlyState().job!.id, action: 'stop' }, 'tester');
  failLookupOnce = true;
  cancelCalls = 0;
  storedOrder = null;
  const prevDrain = await svc.preview(makePepePlan({ intervalSec: 2 }), 'tester');
  await svc.command('start', { confirm: true, requestId: 'pepe-drain-start', previewId: prevDrain.previewId, mode: 'maker' }, 'tester');
  await svc.tick();
  assert.equal(svc.readonlyState().job!.status, 'review');
  assert.ok(svc.readonlyState().job!.autoResume?.generic);
  assert.ok(svc.readonlyState().job!.pending);
  storedOrder = { ...storedOrder!, status: 'CANCELLED', terminal: true, makerZero: 'cancel', at: clock };
  cancelCalls = 1;
  await svc.run({ stopped: () => true, notReady: () => '', pause: async () => {} });
  assert.equal(svc.readonlyState().job!.pending, null, 'drain 必须在停机前核清待核挂单');
  assert.equal(svc.readonlyState().job!.status, 'paused', 'drain 只核清不自动续跑');

  // 对照 3 (P1-1)：通用 review+pending+autoResume 且有在途 HTTP command 时收到 SIGTERM，run() 必须等待 commandDone 并补完 drain 撤查
  {
    const dir2 = mkdtempSync(join(tmpdir(), 'cx-pepe-svc-drain-'));
    let clock2 = 1_800_000_350_000;
    let stored2: Order | null = null;
    let cancelCalls2 = 0;
    let failPlace2 = true;
    let gate2: (() => Promise<void>) | undefined;
    const svc2 = openCrossEx({
      dir: dir2,
      assertWriter() {},
      now: () => clock2,
      pause: async ms => { clock2 += ms; },
      holdLocks: async () => ({ release() {} }),
      market: {
        async read() { return { gate: pepeQuote(PEPE_PAIR.legA, clock2), short: pepeQuote(PEPE_PAIR.legB, clock2) }; },
        async readPair() { return { gate: pepeQuote(PEPE_PAIR.legA, clock2), short: pepeQuote(PEPE_PAIR.legB, clock2) }; },
      },
      clientFactory: (_creds, _fetch, guard) => ({
        async account(): Promise<Account> {
          return {
            at: clock2, uid: UID, equity: '60000', initialMargin: '1000', maintenanceMargin: '200',
            available: '50000', openBlocked: null, openOrders: [],
            leverage: { GATE: '5', BINANCE: '5', OKX: '5' },
            leverageBySymbol: { [SYM_A]: '5', [SYM_B]: '5' },
            positions: flat(),
            positionsBySymbol: { [SYM_A]: '0', [SYM_B]: '0' },
            risks: {},
          };
        },
        async history() { return { orders: [], trades: [] }; },
        async openMaker() {
          return {
            ws: makeWs(),
            prices: executionPrices(() => new FakeSocket() as unknown as WebSocket, [SYM_A, SYM_B]),
          };
        },
        async place(intent) {
          guard?.();
          stored2 = { ...intent, id: '2249225362479899', at: clock2, terminal: false, filled: '0', average: null, status: 'OPEN' };
          if (failPlace2) {
            failPlace2 = false;
            throw new Error('drop-reply');
          }
          return stored2.id;
        },
        async cancel(_intent, orderId) {
          cancelCalls2++;
          if (stored2 && stored2.id === orderId) {
            stored2 = { ...stored2, status: 'CANCELLED', terminal: true, makerZero: 'cancel', at: clock2 };
          }
        },
        async lookup(intent) {
          if (gate2) {
            const g = gate2;
            gate2 = undefined;
            await g();
          }
          if (cancelCalls2 === 0 && stored2 && stored2.text === intent.text) return null;
          return stored2 && stored2.text === intent.text ? stored2 : null;
        },
        async proveMissing() {},
        async setLeverage() {},
      }),
    });
    t.after(() => { svc2.close(); rmSync(dir2, { recursive: true, force: true }); });

    await svc2.command('setup', {
      confirm: true, requestId: 'pepe-setup-2', bindingVersion: (await svc2.state('OKX')).bindingVersion, credentials: CREDS,
    }, 'tester');
    const prev2 = await svc2.preview(makePepePlan({ intervalSec: 2 }), 'tester');
    await svc2.command('start', { confirm: true, requestId: 'pepe-start-2', previewId: prev2.previewId, mode: 'maker' }, 'tester');
    await svc2.tick();
    const rev2 = svc2.readonlyState().job!;
    assert.equal(rev2.status, 'review');
    assert.ok(rev2.autoResume?.generic);
    assert.ok(rev2.pending);

    let enteredLookup!: () => void;
    const lookupEntered = new Promise<void>(resolve => { enteredLookup = resolve; });
    let releaseLookup!: () => void;
    const lookupReleased = new Promise<void>(resolve => { releaseLookup = resolve; });
    gate2 = async () => {
      enteredLookup();
      await lookupReleased;
      throw new ReadFailure('cmd-interrupted', true, false, 'orders', 'network');
    };
    const inFlightCmd = svc2.command('control', {
      confirm: true, requestId: 'pepe-reconcile-inflight', jobId: rev2.id, action: 'reconcile',
    }, 'tester');
    await lookupEntered;

    let drainSettled = false;
    const drainPromise = svc2.run({ stopped: () => true, notReady: () => '', pause: async () => {} }).then(() => { drainSettled = true; });
    await new Promise(resolve => setTimeout(resolve, 25));
    assert.equal(drainSettled, false, '存在在途 HTTP 命令且通用待核挂单持有 autoResume 时，SIGTERM drain 必须等待 commandDone');

    // 释放原命令（本次查单失败，未核清 pending）-> drain 必须接管并最终核清 pending
    stored2 = { ...stored2!, status: 'CANCELLED', terminal: true, makerZero: 'cancel', at: clock2 };
    cancelCalls2 = 1;
    releaseLookup();
    await assert.rejects(inFlightCmd);
    await drainPromise;
    assert.equal(drainSettled, true);
    assert.equal(svc2.readonlyState().job!.pending, null, '等待在途命令结束后 drain 必须核清遗留挂单');
    assert.equal(svc2.readonlyState().job!.status, 'paused', 'drain 结束后保持 paused 不自动续跑');
  }
});

test('reconcileGenericAccount 复用存活 WS 单次提前唤醒，限频/断线/冲突回退 250ms 且 finally 必清理', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: 1_800_000_400_000 });
  t.after(() => t.mock.timers.reset());

  for (const mode of ['fast-wake', 'limited', 'disconnected', 'conflict', 'repeat-once'] as const) {
    const h = makeRealPepeHarness(t);
    await h.runtime.prepareMaker!();
    const textSuffix = mode === 'fast-wake' ? '1' : mode === 'limited' ? '2' : mode === 'disconnected' ? '3' : mode === 'conflict' ? '4' : '5';
    const intent = {
      venue: 'BINANCE' as const, symbol: SYM_A, side: 'BUY' as const, qty: '10000',
      price: '0.010000', reduceOnly: false, orderType: 'LIMIT' as const, tif: 'POC' as const,
      text: `cx-m-11111111-1111-4111-8111-11111111111${textSuffix}`,
    };
    const orderId = '2249225362479991';
    const orderRow = {
      user_id: UID, order_id: orderId, text: intent.text, symbol: SYM_A, side: 'BUY',
      type: 'LIMIT', time_in_force: 'POC', exchange_type: 'BINANCE', business_type: 'FUTURE',
      attribute: 'COMMON', position_side: 'NONE', position_mode: 'SINGLE', reduce_only: 'false',
      price: intent.price, qty: intent.qty, state: 'OPEN', executed_qty: '0',
      executed_avg_price: '0', update_time: String(Date.now()),
    };
    h.orders.push(orderRow);
    h.book.update(s => {
      s.inBatch = true;
      s.job!.status = 'review';
      s.job!.pending = intent;
      s.pendingAt = Date.now();
      s.pendingId = orderId;
    });

    if (mode === 'disconnected') h.privateWs.close(1006);
    // 模拟真实滞后撤单：cancel_order 回执尚未落终态，随后终态经 WS 或稍后 REST 到达
    h.state.onCancelOrder = () => {};

    const start = Date.now();
    const lookupTimes: number[] = [];
    const baseClient = h.runtime.client;
    let lookupCount = 0;
    h.runtime.client = guard => {
      const api = baseClient(guard);
      if (mode === 'limited') api.readBackoff = () => Math.max(0, start + 200 - Date.now());
      const origLookup = api.lookup.bind(api);
      api.lookup = async (...args) => {
        lookupTimes.push(Date.now() - start);
        lookupCount++;
        if (lookupCount === 1) {
          // 首次查单看到活单，撤单后立即进入第 2 次查单
          return origLookup(...args);
        }
        if (lookupCount === 2) {
          // 撤单后立即查单仍返回滞后 OPEN，随后在 pause 期间推送 WS 终态
          return origLookup(...args);
        }
        if (mode === 'repeat-once' && lookupCount === 3) {
          // 模拟唤醒后的复查仍滞后，再次推送重复终态不应二次零延迟唤醒
          return { ...intent, id: orderId, status: 'OPEN', terminal: false, filled: '0', average: null, at: Date.now() };
        }
        orderRow.state = 'CANCELLED';
        orderRow.update_time = String(Date.now());
        return origLookup(...args);
      };
      return api;
    };

    let pushed = 0;
    let doneReconcile = false;
    let activeTimer: ReturnType<typeof setTimeout> | undefined;
    t.after(() => { if (activeTimer) clearTimeout(activeTimer); });
    h.runtime.pause = async ms => {
      if (activeTimer) { clearTimeout(activeTimer); activeTimer = undefined; }
      let cancelled = false;
      const myLookup = lookupCount;
      if (ms === 250 && pushed === 0) {
        pushed++;
        if (mode === 'conflict') {
          h.book.update(s => { s.pendingConflict = true; });
        }
        if (mode !== 'disconnected') {
          orderRow.state = 'CANCELLED';
          orderRow.update_time = String(Date.now());
          const termFrame = { ...orderRow };
          queueMicrotask(() => {
            h.pushPrivate('order', termFrame);
            if (mode === 'repeat-once') h.pushPrivate('order', termFrame);
          });
        }
      }
      await new Promise<void>(resolve => {
        activeTimer = setTimeout(() => {
          activeTimer = undefined;
          if (!doneReconcile && !cancelled && lookupCount === myLookup) t.mock.timers.tick(ms);
          resolve();
        }, 5);
      });
      cancelled = true;
    };

    if (mode === 'conflict') {
      await assert.rejects(() => reconcileGenericAccount(h.runtime));
      doneReconcile = true;
      assert.equal(h.runtime.link!.notify, undefined, 'conflict 异常路径 finally 必须解绑 link.notify');
      assert.equal(h.runtime.link!.lost, undefined, 'conflict 异常路径 finally 必须解绑 link.lost');
      assert.ok(lookupTimes.at(-1)! >= 250, `conflict 必须压制 WS 提前唤醒并回退 250ms，实际 ${JSON.stringify(lookupTimes)}`);
      continue;
    }

    const res = await reconcileGenericAccount(h.runtime);
    doneReconcile = true;
    assert.equal(h.book.state.job!.pending, null, mode);
    assert.equal(h.runtime.link!.notify, undefined, `${mode} finally 必须解绑 link.notify`);
    assert.equal(h.runtime.link!.lost, undefined, `${mode} finally 必须解绑 link.lost`);
    assert.ok(res.account);

    if (mode === 'fast-wake') {
      assert.deepEqual(lookupTimes, [0, 0, 0], 'WS 终态应 0ms 唤醒复查');
    } else if (mode === 'repeat-once') {
      assert.deepEqual(lookupTimes, [0, 0, 0, 250], '重复推送只唤醒一次，后续仍走 250ms 退避');
    } else if (mode === 'limited') {
      assert.deepEqual(lookupTimes, [0, 250], '限频期间不能由撤单回执或推送抢查');
      assert.equal(h.state.cancelCalls, 1);
    } else {
      assert.ok(lookupTimes.at(-1)! >= 250, `${mode} 必须回退到 250ms 轮询，实际 ${JSON.stringify(lookupTimes)}`);
    }
  }

  // 异常抛错路径：resolvePendingOrder 抛出错误时 finally 必须解绑 link.notify / link.lost
  {
    const h = makeRealPepeHarness(t);
    await h.runtime.prepareMaker!();
    h.book.update(s => {
      s.inBatch = true;
      s.job!.status = 'review';
      s.job!.pending = {
        venue: 'BINANCE', symbol: SYM_A, side: 'BUY', qty: '10000',
        price: '0.010000', reduceOnly: false, orderType: 'LIMIT', tif: 'POC',
        text: 'cx-m-11111111-1111-4111-8111-111111111119',
      };
      s.pendingAt = Date.now();
      s.pendingId = '2249225362479999';
    });
    const baseClient = h.runtime.client;
    h.runtime.client = guard => {
      const api = baseClient(guard);
      api.lookup = async () => { throw new Error('lookup-boom'); };
      return api;
    };
    await assert.rejects(() => reconcileGenericAccount(h.runtime));
    assert.equal(h.runtime.link!.notify, undefined, '异常路径 finally 必须解绑 link.notify');
    assert.equal(h.runtime.link!.lost, undefined, '异常路径 finally 必须解绑 link.lost');
  }
});

test('通用无残腿 paused 首轮 0ms 触发、持久故障按 PENDING_DELAYS 退避并于 40 次停止', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'cx-generic-delay-'));
  let clock = 1_800_000_500_000;
  const book = openLedger(dir, () => {}, undefined, () => clock);
  t.after(() => { book.close(); rmSync(dir, { recursive: true, force: true }); });
  book.update(s => {
    s.binding = { uid: UID, fingerprint: 'fp' };
    s.activePair = PEPE_PAIR;
    s.job = {
      id: 'job-delay',
      status: 'paused',
      message: 'WS 中断，已核清撤单，请重新确认',
      done: '40330',
      startOwned: '0',
      batches: 4,
      nextAt: null,
      createdAt: clock - 10_000,
      updatedAt: clock,
      validUntil: clock + 86_400_000,
      pending: null,
      lastOrders: [],
      plan: makePepePlan(),
    };
    grantAutoResume(s.job);
  });

  // 第 0 次：通用任务无残腿 paused 立即（0ms）恢复，而非旧版 2000ms
  assert.equal(autoResumeAt(book.state), clock);

  // 模拟持久账户故障：验证退避阶梯与 40 次硬限
  const runtime: Runtime = {
    book,
    reads: privateReads(book),
    now: () => clock,
    pause: async ms => { clock += ms; },
    cancelMaker: async () => {},
    stopping: () => false,
    market: {
      async read() { return { gate: pepeQuote(PEPE_PAIR.legA, clock), short: pepeQuote(PEPE_PAIR.legB, clock) }; },
      async readPair() { return { gate: pepeQuote(PEPE_PAIR.legA, clock), short: pepeQuote(PEPE_PAIR.legB, clock) }; },
    },
    client: () => ({
      async account() { throw new ReadFailure('offline', true, false, 'accounts', 'network'); },
      async history() { return { orders: [], trades: [] }; },
      async place() { throw new Error('no'); },
      async lookup() { return null; },
      async proveMissing() {},
      async setLeverage() {},
    }),
  };

  const waits: number[] = [];
  for (let i = 0; i < 42; i++) {
    const due = autoResumeAt(book.state);
    if (due === null) break;
    waits.push(due - clock);
    clock = due;
    await runAutoResume({ runtime, lock: async () => {}, checkLock() {}, guardL205() {} });
  }
  assert.equal(waits[0], 0);
  assert.equal(waits[1], 100);
  assert.equal(waits[2], 250);
  assert.equal(waits[3], 500);
  assert.equal(waits[4], 1000);
  assert.equal(waits.at(-1), 300_000);
  assert.equal(book.state.job!.autoResume, undefined);
  assert.match(book.state.job!.message, /40 次仍未通过，已停止自动恢复/);
});

test('跨所路由 WS 写超时分档：Gate 维持 750ms，Binance/OKX 容忍 1000ms 回执并于 1500ms 超时断链', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_800_000_600_000 });
  t.after(() => t.mock.timers.reset());

  async function openTestPrivate(onApi: (ws: FakeSocket, msg: Row) => void) {
    let sock!: FakeSocket;
    let lostCount = 0;
    const p = openPrivate(CREDS, UID, [SYM_A, 'GATE_FUTURE_KORU_USDT'], () => {}, () => { lostCount++; }, () => {
      sock = new FakeSocket();
      sock.onSend = raw => {
        const msg = JSON.parse(raw) as Row;
        if (msg.event === 'login') sock.push({ event: 'login', result: { code: '100000' }, payload: { conn_id: 'c', user_id: UID } });
        else if (msg.event === 'subscribe') sock.push({ event: 'subscribe', channel: msg.channel, result: { code: '100000' }, payload: msg.payload });
        else if (msg.event === 'api') onApi(sock, msg);
      };
      queueMicrotask(() => sock.onopen?.());
      return sock as unknown as WebSocket;
    });
    const session = await p;
    t.after(() => session.close());
    return { session, get lostCount() { return lostCount; } };
  }

  // 1. Gate 默认 750ms 超时退役连接
  {
    const { session, lostCount: _ } = await openTestPrivate(() => {});
    const req = session.request('place_order', { symbol: 'GATE_FUTURE_KORU_USDT' }, () => {})!;
    let settled = false;
    const caught = req.then(() => { settled = true; }, () => { settled = true; });
    t.mock.timers.tick(749);
    await Promise.resolve();
    assert.equal(settled, false);
    assert.equal(session.alive, true);
    t.mock.timers.tick(1);
    await caught;
    assert.equal(settled, true);
    assert.equal(session.alive, false);
    assert.equal(session.failure, 'timeout');
    void _;
  }

  // 2. Binance 1000PEPE 通过 client.place 传 1500ms：1000ms 回执成功不误断链
  {
    let pendingReply: (() => void) | undefined;
    const { session } = await openTestPrivate((ws, msg) => {
      pendingReply = () => {
        const payload = msg.payload as Row;
        ws.push({
          time: msg.time, time_ms: Date.now(), channel: msg.channel, event: 'api', request_id: msg.request_id,
          result: { code: '100000' },
          payload: {
            ...payload, user_id: UID, order_id: '555001', exchange_type: 'BINANCE', business_type: 'FUTURE',
            attribute: 'COMMON', state: 'OPEN', executed_qty: '0', executed_avg_price: '0',
            update_time: String(Date.now()), reduce_only: 'false',
          },
        });
      };
    });
    const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
    const fetchMock: typeof fetch = async input => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
      if (url.pathname.endsWith('/accounts')) {
        return json({
          user_id: UID, position_mode: 'SINGLE', account_mode: 'CROSS_EXCHANGE',
          margin_balance: '10000', initial_margin: '0', maintenance_margin: '0',
          initial_margin_rate: '20', maintenance_margin_rate: '50', available_margin: '10000', assets: [],
        });
      }
      if (url.pathname.endsWith('/positions/leverage')) {
        return json({ [SYM_A]: '5', [SYM_B]: '5', GATE_FUTURE_KORU_USDT: '5', BINANCE_FUTURE_KORU_USDT: '5', OKX_FUTURE_KORU_USDT: '5' });
      }
      return json([]);
    };
    const api = createClient(CREDS, fetchMock, () => {}, UID, undefined, () => [SYM_A, SYM_B]);
    await api.account();
    const intent = {
      venue: 'BINANCE' as const, symbol: SYM_A, side: 'BUY' as const, qty: '10000', price: '0.010000',
      reduceOnly: false, orderType: 'LIMIT' as const, tif: 'POC' as const, text: 'cx-m-22222222-2222-4222-8222-222222222222',
    };
    const placePromise = api.place(intent, { uid: UID, intent, orderId: null, record() {} }, session);
    t.mock.timers.tick(1000);
    assert.equal(session.alive, true, '跨所请求在 1000ms 不应被 750ms 误杀');
    pendingReply!();
    const id = await placePromise;
    assert.equal(id, '555001');
    assert.equal(session.alive, true);
  }

  // 3. Binance 1000PEPE 满 1500ms 仍无回执则 timeout 退役连接
  {
    const { session } = await openTestPrivate(() => {});
    const req = session.request('cancel_order', '555001', () => {}, 1500)!;
    let failed = false;
    const done = req.catch(() => { failed = true; });
    t.mock.timers.tick(1499);
    await Promise.resolve();
    assert.equal(failed, false);
    assert.equal(session.alive, true);
    t.mock.timers.tick(1);
    await done;
    assert.equal(failed, true);
    assert.equal(session.alive, false);
    assert.equal(session.failure, 'timeout');
  }
});
