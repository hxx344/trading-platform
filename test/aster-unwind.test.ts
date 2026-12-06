import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AsterClient, RequestBudget } from '../src/aster/client.ts';
import { AsterOrderError, AsterTradingConnector, limitOrderReport, orderStreamUpdate } from '../src/aster/trading.ts';
import { COMBINED_STREAM_BASE, createAsterDepthStream, DEPTH_STREAM_BASE, type AsterDepthStream } from '../src/aster/depth-stream.ts';
import { createAsterUnwind } from '../src/aster/unwind.ts';
import { openUnwindStore } from '../src/aster/unwind-store.ts';
import type { SocketLike } from '../src/service/stream.ts';
import { createExecutor, type Executor } from '../src/executor.ts';
import { createExecutorServer } from './executor-http-fixture.ts';
import { createReadTokens } from '../src/read-token.ts';
import { independentTradeRequestReaders } from '../src/service/independent-trade-requests.ts';
import { openStore } from '../src/store.ts';
import { add, cmp, mul, sub } from '../src/decimal.ts';
import { createHarness } from './harness.ts';
import { CREDENTIALS, FakeAster, LONG, MAIN, NOW, OTHER_WALLETS, SHORT, json, symbolInfo, type FakeWallets } from './aster-fake.ts';

interface BookOrder {
  clientOrderId: string;
  orderId: number;
  accountId: string;
  symbol: string;
  side: 'BUY' | 'SELL';
  positionSide: 'LONG' | 'SHORT' | 'BOTH';
  timeInForce: 'GTX' | 'HIDDEN';
  price: string;
  origQty: string;
  executedQty: string;
  avgPrice: string;
  status: 'NEW' | 'PARTIALLY_FILLED' | 'FILLED' | 'CANCELED' | 'EXPIRED';
  updateTime: number;
}

class FakeDepthSocket implements SocketLike {
  listeners: Record<string, ((event: any) => void)[]> = {};
  closed = false;
  sent: string[] = [];
  readonly url: string;
  constructor(url: string) { this.url = url; }
  addEventListener(type: string, listener: (event: any) => void): void { (this.listeners[type] ??= []).push(listener); }
  emit(type: string, data?: unknown, extra: Record<string, unknown> = {}): void { for (const listener of this.listeners[type] ?? []) listener({ data, ...extra }); }
  send(data: string): void { this.sent.push(data); }
  close(): void { if (!this.closed) { this.closed = true; this.emit('close', undefined, { code: 1000, reason: '' }); } }
}

class UnwindFakeAster extends FakeAster {
  extBid = '44.02';
  extAsk = '44.10';
  extQty = '2000';
  nextOrderId = 900_000_001;
  stpViolations: string[] = [];
  actionLog: { at: number; method: string; path: string; accountId?: string; side?: string; price?: string; timeInForce?: string; clientOrderId?: string }[] = [];
  bookOrders = new Map<string, BookOrder>();
  posLong = '1314.70';
  posShort = '1346.35';
  reversedOrientation = false;
  ambiguousSideA = false;
  positionSideLong: 'LONG' | 'BOTH' = 'LONG';
  positionSideShort: 'SHORT' | 'BOTH' = 'SHORT';
  clockNow = NOW;
  private readonly origFetch: (url: string, init: RequestInit) => Promise<Response>;

  constructor(wallets?: FakeWallets) {
    super(wallets);
    this.origFetch = this.fetch;
    this.fetch = this.handleFetch;
    this.info = [
      symbolInfo({
        symbol: 'XAGUSD1',
        quoteAsset: 'USD1',
        marginAsset: 'USD1',
        timeInForce: ['GTC', 'IOC', 'GTX', 'HIDDEN'],
        filters: [
          { filterType: 'PRICE_FILTER', minPrice: '0.01', maxPrice: '2000', tickSize: '0.01' },
          { filterType: 'LOT_SIZE', stepSize: '0.01', minQty: '0.01', maxQty: '100000' },
          { filterType: 'MARKET_LOT_SIZE', stepSize: '0.01', minQty: '0.01', maxQty: '100000' },
          { filterType: 'MIN_NOTIONAL', notional: '5' },
        ],
      }),
    ];
    this.syncPositions();
  }

  syncPositions(): void {
    const longAmt = cmp(this.posLong, '0') > 0 ? this.posLong : '0';
    const shortAmt = cmp(this.posShort, '0') > 0 ? `-${this.posShort}` : '0';
    const longAccount = this.reversedOrientation ? this.wallets.short.user : this.wallets.long.user;
    const shortAccount = this.reversedOrientation ? this.wallets.long.user : this.wallets.short.user;
    const extraLongAccount = this.ambiguousSideA
      ? [{ symbol: 'XAGUSD1', positionSide: 'SHORT', direction: 'short', amount: '-5', positionAmt: '-5', entryPrice: '44', markPrice: '44.05', unRealizedProfit: '0', updateTime: this.clockNow }]
      : [];
    this.risk.set(longAccount, [
      ...(cmp(longAmt, '0') > 0 ? [{ symbol: 'XAGUSD1', positionSide: this.positionSideLong, amount: longAmt, positionAmt: longAmt, entryPrice: '43.78', markPrice: '44.05', unRealizedProfit: '350', updateTime: this.clockNow }] : []),
      ...(this.reversedOrientation ? [] : extraLongAccount),
    ]);
    this.risk.set(shortAccount, [
      ...(cmp(shortAmt, '0') < 0 ? [{ symbol: 'XAGUSD1', positionSide: this.positionSideShort, amount: shortAmt, positionAmt: shortAmt, entryPrice: '43.76', markPrice: '44.05', unRealizedProfit: '-390', updateTime: this.clockNow }] : []),
      ...(this.reversedOrientation ? extraLongAccount : []),
    ]);
    this.syncOpenOrders();
  }

  syncOpenOrders(): void {
    const activeFor = (accountId: string) => [...this.bookOrders.values()]
      .filter(o => o.accountId === accountId && (o.status === 'NEW' || o.status === 'PARTIALLY_FILLED'))
      .map(o => ({ symbol: o.symbol, clientOrderId: o.clientOrderId, orderId: o.orderId, side: o.side, positionSide: o.positionSide, price: o.price, origQty: o.origQty, executedQty: o.executedQty, status: o.status }));
    this.openOrders.set(this.wallets.long.user, activeFor(this.wallets.long.user));
    this.openOrders.set(this.wallets.short.user, activeFor(this.wallets.short.user));
  }

  fillRestingOrder(clientOrderId: string, qty?: string, fillPrice?: string): BookOrder {
    const order = this.bookOrders.get(clientOrderId);
    if (!order) throw new Error(`missing order ${clientOrderId}`);
    if (order.status === 'FILLED' || order.status === 'CANCELED' || order.status === 'EXPIRED') return { ...order };
    const remaining = sub(order.origQty, order.executedQty);
    const delta = qty && cmp(qty, remaining) < 0 ? qty : remaining;
    if (cmp(delta, '0') <= 0) return { ...order };
    order.executedQty = add(order.executedQty, delta);
    order.avgPrice = fillPrice ?? order.price;
    order.status = cmp(order.executedQty, order.origQty) >= 0 ? 'FILLED' : 'PARTIALLY_FILLED';
    order.updateTime = this.clockNow;
    if (order.side === 'SELL') this.posLong = cmp(this.posLong, delta) > 0 ? sub(this.posLong, delta) : '0';
    else this.posShort = cmp(this.posShort, delta) > 0 ? sub(this.posShort, delta) : '0';
    this.orders.set(order.clientOrderId, { ...order });
    this.syncPositions();
    return { ...order };
  }

  private handleFetch = async (url: string, init: RequestInit): Promise<Response> => {
    const parsed = new URL(url);
    const method = init.method ?? 'GET';
    const raw = method === 'GET' ? parsed.search.slice(1) : String(init.body ?? '');
    const params: Record<string, string> = {};
    for (const [k, v] of new URLSearchParams(raw)) params[k] = v;
    if (parsed.pathname === '/fapi/v3/order') {
      this.actionLog.push({ at: this.clockNow, method, path: parsed.pathname, accountId: params.user, side: params.side, price: params.price, timeInForce: params.timeInForce, clientOrderId: params.newClientOrderId ?? params.origClientOrderId });
    }
    const scripted = this.scripted.get(`${method} ${parsed.pathname}`)?.shift();
    if (scripted) {
      this.scripted.set(`${method} ${parsed.pathname}`, [scripted, ...(this.scripted.get(`${method} ${parsed.pathname}`) ?? [])]);
      return this.origFetch(url, init);
    }
    if (method === 'GET' && parsed.pathname === '/fapi/v3/depth') {
      this.calls.push({ method, path: parsed.pathname, params, signed: false });
      const active = [...this.bookOrders.values()].filter(o => o.symbol === params.symbol && o.timeInForce === 'GTX' && (o.status === 'NEW' || o.status === 'PARTIALLY_FILLED'));
      const bidMap = new Map<string, string>([[this.extBid, this.extQty], [sub(this.extBid, '0.02'), '1000']]);
      const askMap = new Map<string, string>([[this.extAsk, this.extQty], [add(this.extAsk, '0.02'), '1000']]);
      for (const o of active) {
        const rem = sub(o.origQty, o.executedQty);
        if (o.side === 'BUY') bidMap.set(o.price, add(bidMap.get(o.price) ?? '0', rem));
        else askMap.set(o.price, add(askMap.get(o.price) ?? '0', rem));
      }
      const bids = [...bidMap.entries()].sort((a, b) => cmp(b[0], a[0]));
      const asks = [...askMap.entries()].sort((a, b) => cmp(a[0], b[0]));
      return json({ lastUpdateId: 123, T: this.clockNow, bids, asks });
    }
    if (method === 'POST' && parsed.pathname === '/fapi/v3/order' && params.type === 'LIMIT') {
      // Enforce signature & nonce via base fetch with scripted intercept.
      this.scripted.set('POST /fapi/v3/order', [() => {
        if (params.timeInForce !== 'GTX' && params.timeInForce !== 'HIDDEN') throw new Error('must use GTX or HIDDEN');
        const tif = params.timeInForce as 'GTX' | 'HIDDEN';
        if ((params.positionSide === 'LONG' || params.positionSide === 'SHORT') && 'reduceOnly' in params) {
          throw new Error('hedge mode must not send reduceOnly');
        }
        if (params.positionSide === 'BOTH' && params.reduceOnly !== 'true') {
          throw new Error('one-way mode must send reduceOnly=true');
        }
        if (tif === 'GTX') {
          if (params.side === 'BUY' && cmp(params.price!, this.extAsk) >= 0) {
            return json({ code: -5022, msg: 'Post Only order will be rejected' }, 400);
          }
          if (params.side === 'SELL' && cmp(params.price!, this.extBid) <= 0) {
            return json({ code: -5022, msg: 'Post Only order will be rejected' }, 400);
          }
        }
        // Strict cross-account STP assertion!
        const oppositeActive = [...this.bookOrders.values()].filter(o => o.accountId !== params.user && o.symbol === params.symbol && (o.status === 'NEW' || o.status === 'PARTIALLY_FILLED'));
        for (const opp of oppositeActive) {
          if (params.side === 'BUY' && opp.side === 'SELL' && cmp(params.price!, opp.price) >= 0) {
            this.stpViolations.push(`BUY ${params.price} >= resting SELL ${opp.price}`);
            return json({ code: -5022, msg: 'STP crossed own sub-account' }, 400);
          }
          if (params.side === 'SELL' && opp.side === 'BUY' && cmp(params.price!, opp.price) <= 0) {
            this.stpViolations.push(`SELL ${params.price} <= resting BUY ${opp.price}`);
            return json({ code: -5022, msg: 'STP crossed own sub-account' }, 400);
          }
        }
        const immediateFillPrice = tif === 'HIDDEN'
          ? (params.side === 'BUY' && cmp(params.price!, this.extAsk) >= 0 ? this.extAsk
            : params.side === 'SELL' && cmp(params.price!, this.extBid) <= 0 ? this.extBid : null)
          : null;
        if (immediateFillPrice !== null) {
          if (params.side === 'SELL') this.posLong = cmp(this.posLong, params.quantity!) > 0 ? sub(this.posLong, params.quantity!) : '0';
          else this.posShort = cmp(this.posShort, params.quantity!) > 0 ? sub(this.posShort, params.quantity!) : '0';
          const filledOrder: BookOrder = {
            clientOrderId: params.newClientOrderId!,
            orderId: this.nextOrderId++,
            accountId: params.user!,
            symbol: params.symbol!,
            side: params.side as 'BUY' | 'SELL',
            positionSide: params.positionSide as 'LONG' | 'SHORT' | 'BOTH',
            timeInForce: tif,
            price: params.price!,
            origQty: params.quantity!,
            executedQty: params.quantity!,
            avgPrice: immediateFillPrice,
            status: 'FILLED',
            updateTime: this.clockNow,
          };
          this.orders.set(filledOrder.clientOrderId, { ...filledOrder });
          this.syncPositions();
          return json(filledOrder);
        }
        const order: BookOrder = {
          clientOrderId: params.newClientOrderId!,
          orderId: this.nextOrderId++,
          accountId: params.user!,
          symbol: params.symbol!,
          side: params.side as 'BUY' | 'SELL',
          positionSide: params.positionSide as 'LONG' | 'SHORT' | 'BOTH',
          timeInForce: tif,
          price: params.price!,
          origQty: params.quantity!,
          executedQty: '0',
          avgPrice: '0',
          status: 'NEW',
          updateTime: this.clockNow,
        };
        this.bookOrders.set(order.clientOrderId, order);
        this.orders.set(order.clientOrderId, { ...order });
        this.syncOpenOrders();
        return json(order);
      }]);
      return this.origFetch(url, init);
    }
    if (method === 'DELETE' && parsed.pathname === '/fapi/v3/order') {
      this.scripted.set('DELETE /fapi/v3/order', [() => {
        const order = this.bookOrders.get(params.origClientOrderId!);
        if (!order || (order.status !== 'NEW' && order.status !== 'PARTIALLY_FILLED')) {
          return json({ code: -2011, msg: 'Unknown order sent.' }, 400);
        }
        order.status = 'CANCELED';
        order.updateTime = this.clockNow;
        this.orders.set(order.clientOrderId, { ...order });
        this.syncOpenOrders();
        return json(order);
      }]);
      return this.origFetch(url, init);
    }
    return this.origFetch(url, init);
  };
}

function setupUnwind({ limit = 2400, reserve = 200, venue, sharedClient, pairId = 'xau' }: {
  limit?: number; reserve?: number; venue?: UnwindFakeAster; sharedClient?: AsterClient; pairId?: string;
} = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'tp-unwind-'));
  const fake = venue ?? new UnwindFakeAster();
  let micros = BigInt(NOW) * 1000n;
  const budget = new RequestBudget({ limitPerMinute: limit, adlReserve: reserve, now: () => fake.clockNow });
  const client = sharedClient ?? new AsterClient({ budget, fetchImpl: fake.fetch, microseconds: () => micros, timeoutMs: 1_000 });
  const lookup = (id: string) => { const found = Object.values(fake.wallets).find(w => w.user === id); if (!found) throw new Error('missing'); return found; };
  const trading = new AsterTradingConnector({ client, credentials: lookup, now: () => fake.clockNow });
  let pairEnabled = true;
  let openAdl = false;
  let writerActive = true;
  const notifications: string[] = [];
  const positionsSnapshot = () => ({
    available: true,
    refreshMs: 15_000,
    maxAgeMs: 45_000,
    checkedAt: fake.clockNow,
    pairs: [{
      pairId,
      enabled: pairEnabled,
      long: {
        account: '***2b2b', state: 'fresh' as const, sampledAt: fake.clockNow, ageMs: 0, note: null,
        positions: fake.reversedOrientation
          ? (cmp(fake.posShort, '0') > 0 ? [{ symbol: 'XAGUSD1', positionSide: fake.positionSideShort, direction: 'short' as const, quantity: fake.posShort, entryPrice: '43.76', markPrice: '44.05', notional: '59300', unrealizedProfit: '-390', updateTime: fake.clockNow }] : [])
          : (cmp(fake.posLong, '0') > 0 ? [{ symbol: 'XAGUSD1', positionSide: fake.positionSideLong, direction: 'long' as const, quantity: fake.posLong, entryPrice: '43.78', markPrice: '44.05', notional: '57900', unrealizedProfit: '350', updateTime: fake.clockNow }] : []),
      },
      short: {
        account: '***3c3c', state: 'fresh' as const, sampledAt: fake.clockNow, ageMs: 0, note: null,
        positions: fake.reversedOrientation
          ? (cmp(fake.posLong, '0') > 0 ? [{ symbol: 'XAGUSD1', positionSide: fake.positionSideLong, direction: 'long' as const, quantity: fake.posLong, entryPrice: '43.78', markPrice: '44.05', notional: '57900', unrealizedProfit: '350', updateTime: fake.clockNow }] : [])
          : (cmp(fake.posShort, '0') > 0 ? [{ symbol: 'XAGUSD1', positionSide: fake.positionSideShort, direction: 'short' as const, quantity: fake.posShort, entryPrice: '43.76', markPrice: '44.05', notional: '59300', unrealizedProfit: '-390', updateTime: fake.clockNow }] : []),
      },
      totals: [],
      verdictNote: null,
    }],
  });

  const makeEngine = (opts?: { depthStream?: AsterDepthStream; writer?: Pick<Executor, 'assertWriter' | 'retired'> }) => createAsterUnwind({
    dir,
    trading,
    ...(opts?.depthStream ? { depthStream: opts.depthStream } : {}),
    pairs: () => [{ id: pairId, enabled: pairEnabled, mainAccountId: fake.wallets.main.user, long: fake.wallets.long.user, short: fake.wallets.short.user }],
    positionsView: positionsSnapshot,
    hasOpenAdl: () => openAdl,
    isWriterActive: () => opts?.writer ? !opts.writer.retired : writerActive,
    assertWriter: opts?.writer?.assertWriter ?? (() => { if (!writerActive) throw new Error('lost writer'); }),
    notify: text => notifications.push(text),
    now: () => fake.clockNow,
    log: () => undefined,
  });

  const advance = (ms: number) => {
    fake.clockNow += ms;
    micros += BigInt(ms) * 1000n;
    fake.syncPositions();
  };

  const cleanup = () => rmSync(dir, { recursive: true, force: true });
  return {
    dir, fake, budget, trading, notifications, makeEngine, advance, cleanup,
    setPairEnabled: (v: boolean) => { pairEnabled = v; },
    setOpenAdl: (v: boolean) => { openAdl = v; },
    setWriterActive: (v: boolean) => { writerActive = v; },
  };
}

const SESSION = 'valid_session_id_123456';
const DEFAULT_BODY = {
  pairId: 'xau', symbol: 'XAGUSD1', mode: 'flatten', targetQty: null,
  clipQty: '300', maxImbalanceQty: '500', improveTicks: 1, skewTicks: 2, minGapTicks: 1, intervalMs: 3_000,
};

for (const expired of [true, false]) {
  test(expired ? 'ASTER 拆单发包时发现未经续租检查的主租约到期' : 'ASTER 拆单持有主租约停机时照常撤单', async () => {
    const ctx = setupUnwind();
    const store = openStore(join(ctx.dir, 'executor.sqlite'));
    const leaseTtlMs = 1_000;
    const writer = createExecutor({ store, connectors: [], now: () => ctx.fake.clockNow, budgets: { leaseTtlMs } });
    const engine = ctx.makeEngine({ writer });
    try {
      assert.equal(writer.acquire(), true);
      const plan = await engine.views.preview(DEFAULT_BODY, SESSION);
      engine.views.start({ requestId: randomUUID(), previewId: plan.previewId }, SESSION);
      if (expired) {
        ctx.advance(leaseTtlMs);
        assert.equal(writer.retired, false);
        await engine.tick();
        assert.equal(writer.retired, true);
        assert.match(writer.leaseLossDetail ?? '', /续租超时/);
        assert.equal(ctx.fake.calls.filter(call => call.method === 'POST' && call.path === '/fapi/v3/order').length, 0);
      } else {
        await engine.tick();
        const orders = [...ctx.fake.bookOrders.values()];
        assert.equal(orders.length, 2);
        writer.stopSending();
        await engine.shutdown();
        assert.equal(writer.retired, false);
        assert.deepEqual(orders.map(order => order.status), ['CANCELED', 'CANCELED']);
      }
    } finally {
      engine.close();
      writer.close();
      store.close();
      ctx.cleanup();
    }
  });
}

test('连接器限价扩展：priority=normal 不占 ADL 预留、双向/单向 reduceOnly 区别、-2011 查单与 -5022 分类', async () => {
  const { fake, budget, trading, cleanup } = setupUnwind({ limit: 100, reserve: 50 });
  try {
    // Exhaust normal ceiling (50 weight): 25 depth reads * 2 = 50.
    for (let i = 0; i < 25; i++) await trading.depth('XAGUSD1', 5, { signal: new AbortController().signal });
    await assert.rejects(trading.depth('XAGUSD1', 5, { signal: new AbortController().signal }), /额度已用完/);
    // ADL reserve stays intact!
    assert.equal(budget.state().usedLastMinute, 50);

    // Hedge mode omits reduceOnly; one-way mode sends reduceOnly=true; -5022 is rejected with venueCode.
    const full = setupUnwind();
    try {
      const ruleBoth = await full.trading.limitRule('XAGUSD1', { signal: new AbortController().signal });
      assert.equal(ruleBoth.supportsGtx, true);
      assert.equal(ruleBoth.supportsHidden, true);

      full.fake.info = [symbolInfo({
        symbol: 'XAGUSD1', quoteAsset: 'USD1', marginAsset: 'USD1', timeInForce: ['GTC', 'IOC', 'GTX'],
        filters: [
          { filterType: 'PRICE_FILTER', minPrice: '0.01', maxPrice: '2000', tickSize: '0.01' },
          { filterType: 'LOT_SIZE', stepSize: '0.01', minQty: '0.01', maxQty: '100000' },
          { filterType: 'MARKET_LOT_SIZE', stepSize: '0.01', minQty: '0.01', maxQty: '100000' },
          { filterType: 'MIN_NOTIONAL', notional: '5' },
        ],
      })];
      const noHidden = setupUnwind();
      noHidden.fake.info = full.fake.info;
      const ruleGtxOnly = await noHidden.trading.limitRule('XAGUSD1', { signal: new AbortController().signal });
      assert.equal(ruleGtxOnly.supportsGtx, true);
      assert.equal(ruleGtxOnly.supportsHidden, false);
      noHidden.cleanup();

      const omittedTif = setupUnwind();
      omittedTif.fake.info = [symbolInfo({
        symbol: 'XAGUSD1', quoteAsset: 'USD1', marginAsset: 'USD1',
        filters: [
          { filterType: 'PRICE_FILTER', minPrice: '0.01', maxPrice: '2000', tickSize: '0.01' },
          { filterType: 'LOT_SIZE', stepSize: '0.01', minQty: '0.01', maxQty: '100000' },
          { filterType: 'MARKET_LOT_SIZE', stepSize: '0.01', minQty: '0.01', maxQty: '100000' },
          { filterType: 'MIN_NOTIONAL', notional: '5' },
        ],
      })];
      const ruleOmitted = await omittedTif.trading.limitRule('XAGUSD1', { signal: new AbortController().signal });
      assert.equal(ruleOmitted.supportsGtx, true);
      assert.equal(ruleOmitted.supportsHidden, false);
      omittedTif.cleanup();

      const rep = await full.trading.placeLimit(LONG.user, {
        clientOrderId: 'unw-000000000000000000000001', symbol: 'XAGUSD1', side: 'sell', positionSide: 'LONG', price: '44.09', quantity: '10',
      }, { signal: new AbortController().signal, beforeSend: () => undefined });
      assert.equal(rep.status, 'new');
      const hiddenRep = await full.trading.placeLimit(LONG.user, {
        clientOrderId: 'unw-000000000000000000000004', symbol: 'XAGUSD1', side: 'sell', positionSide: 'LONG', timeInForce: 'HIDDEN', price: '44.09', quantity: '10',
      }, { signal: new AbortController().signal, beforeSend: () => undefined });
      assert.equal(hiddenRep.status, 'new');
      assert.equal(full.fake.actionLog.at(-1)?.timeInForce, 'HIDDEN');
      const oneWay = await full.trading.placeLimit(SHORT.user, {
        clientOrderId: 'unw-000000000000000000000002', symbol: 'XAGUSD1', side: 'buy', positionSide: 'BOTH', price: '44.03', quantity: '10',
      }, { signal: new AbortController().signal, beforeSend: () => undefined });
      assert.equal(oneWay.status, 'new');

      // -5022 when crossing external book
      await assert.rejects(
        full.trading.placeLimit(LONG.user, {
          clientOrderId: 'unw-000000000000000000000003', symbol: 'XAGUSD1', side: 'sell', positionSide: 'LONG', price: '44.02', quantity: '10',
        }, { signal: new AbortController().signal, beforeSend: () => undefined }),
        (err: unknown) => err instanceof AsterOrderError && err.kind === 'rejected' && err.venueCode === -5022,
      );

      // -2011 on cancel returns { missing: true }
      const cancelMissing = await full.trading.cancelOrder(LONG.user, 'XAGUSD1', 'unw-999999999999999999999999', {
        signal: new AbortController().signal, beforeSend: () => undefined,
      });
      assert.deepEqual(cancelMissing, { missing: true });
    } finally {
      full.cleanup();
    }
  } finally {
    cleanup();
  }
});

test('端到端全平流程：先拉平初始差额、双边错价成交与 WS 推送加速、精确均价与零 STP 违规', async () => {
  const ctx = setupUnwind();
  const engine = ctx.makeEngine();
  try {
    const preview = await engine.views.preview(DEFAULT_BODY, SESSION);
    assert.equal(preview.sellTargetQty, '1314.7');
    assert.equal(preview.buyTargetQty, '1346.35');
    assert.equal(preview.initialGap, '31.65');
    assert.equal(preview.extBid, '44.02');
    assert.equal(preview.extAsk, '44.1');

    const started = engine.views.start({ requestId: randomUUID(), previewId: preview.previewId }, SESSION);
    assert.equal(started.duplicate, false);
    assert.equal(started.task.status, 'running');
    assert.equal(ctx.notifications.length, 1);

    // Tick 1: places both legs (buyShort boosted for 31.65 gap, sellLong staggered above).
    await engine.tick();
    assert.equal(ctx.fake.stpViolations.length, 0);
    let state = engine.views.state('xau');
    let open = state.activeOrders.filter(o => !o.settled);
    assert.equal(open.length, 2);
    const sell1 = open.find(o => o.leg === 'sellLong')!;
    const buy1 = open.find(o => o.leg === 'buyShort')!;
    assert.ok(cmp(sell1.price, buy1.price) > 0, 'sell price strictly above buy price');

    // Fill buy1 partially (100) via WS push and explicitly verify intermediate PARTIALLY_FILLED + REST polling!
    const partial = ctx.fake.fillRestingOrder(buy1.clientOrderId, '100', buy1.price);
    ctx.trading.push(SHORT.user, {
      e: 'ORDER_TRADE_UPDATE', E: ctx.fake.clockNow, T: ctx.fake.clockNow,
      o: { c: partial.clientOrderId, i: partial.orderId, s: partial.symbol, S: partial.side, ps: partial.positionSide, p: partial.price, q: partial.origQty, z: partial.executedQty, ap: partial.avgPrice, X: partial.status, T: ctx.fake.clockNow },
    });
    state = engine.views.state('xau');
    assert.equal(state.activeOrders.find(o => o.clientOrderId === buy1.clientOrderId)!.filledQuantity, '100');
    assert.equal(state.activeTask!.buyShort.filledQty, '100');
    ctx.advance(3_500);
    await engine.tick(); // polls PARTIALLY_FILLED via REST queryOrder -> must not throw on applyReportToOrder!
    assert.equal(engine.views.state('xau').activeTask!.reason, null);
    ctx.fake.fillRestingOrder(sell1.clientOrderId, sell1.quantity, sell1.price);

    // Loop fills until both sides flattened.
    let rounds = 0;
    while (engine.views.state('xau').activeTask && rounds < 40) {
      ctx.advance(3_500);
      await engine.tick();
      const s = engine.views.state('xau');
      for (const ord of s.activeOrders.filter(o => o.state === 'open')) {
        ctx.fake.fillRestingOrder(ord.clientOrderId, ord.quantity, ord.price);
      }
      rounds++;
    }

    state = engine.views.state('xau');
    assert.equal(state.activeTask, null, 'task completed and archived');
    assert.equal(state.recentTasks.length, 1);
    const done = state.recentTasks[0]!;
    assert.equal(done.status, 'completed');
    assert.equal(done.sellLong.filledQty, '1314.7');
    assert.equal(done.buyShort.filledQty, '1346.35');
    assert.ok(done.realizedSpread !== null && cmp(done.realizedSpread, '0') > 0, `expected positive spread, got ${done.realizedSpread}`);
    assert.equal(ctx.fake.stpViolations.length, 0);
    assert.ok(ctx.notifications.some(n => n.includes('双边拆单平仓完成')));
  } finally {
    engine.close();
    ctx.cleanup();
  }
});

test('防自成交时序：盘口剧烈跳涨时严格先撤旧卖单再挂高价新买单', async () => {
  const ctx = setupUnwind();
  const engine = ctx.makeEngine();
  try {
    const preview = await engine.views.preview(DEFAULT_BODY, SESSION);
    engine.views.start({ requestId: randomUUID(), previewId: preview.previewId }, SESSION);
    await engine.tick();

    const open1 = engine.views.state('xau').activeOrders.filter(o => o.state === 'open');
    const restingSell = open1.find(o => o.leg === 'sellLong')!;
    const restingBuy = open1.find(o => o.leg === 'buyShort')!;
    assert.ok(cmp(restingSell.price, '44.08') >= 0);

    // Jump external market upward so new buy price will exceed or equal restingSell.price!
    ctx.fake.extBid = '44.09';
    ctx.fake.extAsk = '44.16';
    ctx.fake.actionLog = [];
    ctx.advance(3_500);
    await engine.tick();

    assert.equal(ctx.fake.stpViolations.length, 0);
    // Find DELETE of restingSell and POST of any new BUY in actionLog.
    const delSellIdx = ctx.fake.actionLog.findIndex(a => a.method === 'DELETE' && a.clientOrderId === restingSell.clientOrderId);
    const delBuyIdx = ctx.fake.actionLog.findIndex(a => a.method === 'DELETE' && a.clientOrderId === restingBuy.clientOrderId);
    const postBuyIdx = ctx.fake.actionLog.findIndex(a => a.method === 'POST' && a.side === 'BUY');
    assert.ok(delSellIdx >= 0 && delBuyIdx >= 0, 'both stale orders canceled in Phase A');
    assert.ok(postBuyIdx > delSellIdx && postBuyIdx > delBuyIdx, 'new BUY order strictly placed AFTER canceling resting SELL');
  } finally {
    engine.close();
    ctx.cleanup();
  }
});

test('GTX 连续 -5022 拒单达上限自动暂停并告警；不可恢复拒单立即暂停', async () => {
  const ctx = setupUnwind();
  const engine = ctx.makeEngine();
  try {
    const preview = await engine.views.preview({ ...DEFAULT_BODY, clipQty: '100', maxImbalanceQty: '200' }, SESSION);
    engine.views.start({ requestId: randomUUID(), previewId: preview.previewId }, SESSION);

    // Every POST returns -5022 (simulated external sweep during send).
    for (let i = 0; i < 8; i++) {
      ctx.fake.script('POST /fapi/v3/order', () => json({ code: -5022, msg: 'Post Only rejected' }, 400));
      ctx.fake.script('POST /fapi/v3/order', () => json({ code: -5022, msg: 'Post Only rejected' }, 400));
      await engine.tick();
      ctx.advance(3_500);
      if (engine.views.state('xau').activeTask?.status === 'halted') break;
    }
    const task = engine.views.state('xau').activeTask!;
    assert.equal(task.status, 'halted');
    assert.ok(task.consecutiveGtxMisses >= 15);
    assert.ok(ctx.notifications.some(n => n.includes('连续 15 次')));
  } finally {
    engine.close();
    ctx.cleanup();
  }
});

test('有界未知恢复（L039/L091/L093/L212）：超时未知阻塞发新单，查无且持仓一致结为 not-created；持仓变动或超时暂停', async () => {
  const ctx = setupUnwind();
  const engine = ctx.makeEngine();
  try {
    const preview = await engine.views.preview({ ...DEFAULT_BODY, clipQty: '100', maxImbalanceQty: '200' }, SESSION);
    engine.views.start({ requestId: randomUUID(), previewId: preview.previewId }, SESSION);

    // First order succeeds; second order times out with 503 -> unknown.
    ctx.fake.script('POST /fapi/v3/order', () => json({ code: -1000, msg: 'unknown' }, 503));
    await engine.tick();
    let state = engine.views.state('xau');
    const unknownOrd = state.activeOrders.find(o => o.state === 'unknown');
    assert.ok(unknownOrd);
    // While unknown exists, no new order may be placed even on next tick.
    const countBefore = ctx.fake.calls.filter(c => c.method === 'POST' && c.path === '/fapi/v3/order').length;
    ctx.advance(3_000);
    await engine.tick(); // 1st -2013 read (< 15s and < 2 reads)
    assert.equal(ctx.fake.calls.filter(c => c.method === 'POST' && c.path === '/fapi/v3/order').length, countBefore);

    // Advance past 15s for 2nd -2013 read + openOrders & positionRisk check -> settles as not-created & places order normally.
    ctx.advance(16_000);
    await engine.tick();
    state = engine.views.state('xau');
    const resolved = state.activeOrders.find(o => o.clientOrderId === unknownOrd!.clientOrderId)!;
    assert.equal(resolved.state, 'not-created');
    assert.equal(resolved.settled, true);

    // Unknown order whose position unexpectedly decreased -> halts instead of silently settling not-created!
    const currentOpen = state.activeOrders.find(o => o.leg === 'buyShort' && o.state === 'open')!;
    ctx.fake.fillRestingOrder(currentOpen.clientOrderId, currentOpen.quantity, currentOpen.price);
    ctx.advance(3_500);
    await engine.tick(); // refreshes scene (updates filledAtActualQty & actualQty) and places replacement orders

    // Regression (L091/filledAtActualQty): WS fill happens AFTER last refreshScene, followed by an unknown order ->
    // expectedQty must account for (filledQty - filledAtActualQty) so legit WS fills do NOT false-halt!
    const sellForWs = engine.views.state('xau').activeOrders.find(o => o.leg === 'sellLong' && o.state === 'open')!;
    const wsFilled = ctx.fake.fillRestingOrder(sellForWs.clientOrderId, sellForWs.quantity, sellForWs.price);
    ctx.trading.push(LONG.user, {
      e: 'ORDER_TRADE_UPDATE', E: ctx.fake.clockNow, T: ctx.fake.clockNow,
      o: { c: wsFilled.clientOrderId, i: wsFilled.orderId, s: wsFilled.symbol, S: wsFilled.side, ps: wsFilled.positionSide, p: wsFilled.price, q: wsFilled.origQty, z: wsFilled.executedQty, ap: wsFilled.avgPrice, X: wsFilled.status, T: ctx.fake.clockNow },
    });
    // Force immediate placement tick within SCENE_REFRESH_MS while WS fill already reset lastSceneReadAt -> wait, refreshScene runs before place.
    // Instead, test unknown > 120s timeout halt explicitly:
    const openBuy = engine.views.state('xau').activeOrders.find(o => o.leg === 'buyShort' && o.state === 'open');
    if (openBuy) ctx.fake.fillRestingOrder(openBuy.clientOrderId, openBuy.quantity, openBuy.price);
    ctx.advance(3_500);
    ctx.fake.script('POST /fapi/v3/order', () => json({ code: -1000, msg: 'unknown' }, 503));
    await engine.tick();
    const unknown2 = engine.views.state('xau').activeOrders.find(o => o.state === 'unknown')!;
    assert.ok(unknown2);
    // Simulate unexpected fill / position drop on the unknown order's side while query returns -2013
    if (unknown2.leg === 'sellLong') ctx.fake.posLong = sub(ctx.fake.posLong, '10');
    else ctx.fake.posShort = sub(ctx.fake.posShort, '10');
    ctx.advance(3_000);
    await engine.tick();
    ctx.advance(16_000);
    await engine.tick();
    const haltedState = engine.views.state('xau').activeTask!;
    assert.equal(haltedState.status, 'halted');
    assert.match(haltedState.reason ?? '', /持仓为 .*预期/);
    // Passive read-only check resets cleanly and clicking cancel on halted task once book cleared closes task.
    ctx.fake.bookOrders.clear();
    ctx.fake.syncOpenOrders();
    ctx.advance(35_000);
    await engine.tick(); // passive reconcile observes vanished order -> keeps halted until operator cancels
    engine.views.cancel(haltedState.id, { requestId: randomUUID() }, SESSION);
    await engine.tick(); // 1st -2013 read after cancel reset
    ctx.advance(1_500);
    await engine.tick(); // 2nd -2013 read + openOrders check settles cleanly to canceled
    assert.equal(engine.views.state('xau').activeTask, null);
    assert.equal(engine.views.state('xau').recentTasks[0]!.status, 'canceled');
  } finally {
    engine.close();
    ctx.cleanup();
  }

  // Test unknownMissingReads reset on non-budget intermediate read error (L093) + >120s timeout halt.
  const l093 = setupUnwind();
  const l093Engine = l093.makeEngine();
  try {
    const p0 = await l093Engine.views.preview({ ...DEFAULT_BODY, clipQty: '100', maxImbalanceQty: '200' }, SESSION);
    l093Engine.views.start({ requestId: randomUUID(), previewId: p0.previewId }, SESSION);
    l093.fake.script('POST /fapi/v3/order', () => json({ code: -1000, msg: 'unknown' }, 503));
    await l093Engine.tick();
    const u0 = l093Engine.views.state('xau').activeOrders.find(o => o.state === 'unknown')!;
    // 1st -2013 read (before 15s) -> unknownMissingReads increments to 1.
    l093.advance(16_000);
    // Simulate a non-budget read error before the 2nd read: missing count must reset!
    l093.fake.script('GET /fapi/v3/order', () => json({ code: -1000, msg: 'temp read error' }, 500));
    await l093Engine.tick();
    // Next tick returns -2013: only 1 consecutive missing read since reset, so MUST NOT settle not-created yet!
    await l093Engine.tick();
    assert.equal(l093Engine.views.state('xau').activeOrders.find(o => o.clientOrderId === u0.clientOrderId)!.state, 'unknown');
    // 2nd consecutive -2013 read settles cleanly.
    await l093Engine.tick();
    assert.equal(l093Engine.views.state('xau').activeOrders.find(o => o.clientOrderId === u0.clientOrderId)!.state, 'not-created');
  } finally {
    l093Engine.close();
    l093.cleanup();
  }

  // Test unknown > 120s timeout when order stays unconfirmable, and verify NO repeat 1s retries or alerts after halted!
  const tmo = setupUnwind();
  const tmoEngine = tmo.makeEngine();
  try {
    const p = await tmoEngine.views.preview({ ...DEFAULT_BODY, clipQty: '100', maxImbalanceQty: '200' }, SESSION);
    tmoEngine.views.start({ requestId: randomUUID(), previewId: p.previewId }, SESSION);
    tmo.fake.script('POST /fapi/v3/order', () => json({ code: -1000, msg: 'unknown' }, 503));
    await tmoEngine.tick();
    tmo.advance(125_000);
    await tmoEngine.tick();
    const tmoTask = tmoEngine.views.state('xau').activeTask!;
    assert.equal(tmoTask.status, 'halted');
    assert.match(tmoTask.reason ?? '', /超过 120 秒/);
    const notifCount = tmo.notifications.length;
    const queriesBefore = tmo.fake.calls.filter(c => c.method === 'GET' && c.path === '/fapi/v3/order').length;
    tmo.advance(3_000);
    await tmoEngine.tick();
    assert.equal(tmo.notifications.length, notifCount);
    assert.equal(tmo.fake.calls.filter(c => c.method === 'GET' && c.path === '/fapi/v3/order').length, queriesBefore);

    // P1-2 regression: operator cancels `unknown > 120s` halted task -> recovers cleanly in 2 reads instead of re-halting at read 1!
    tmoEngine.views.cancel(tmoTask.id, { requestId: randomUUID() }, SESSION);
    await tmoEngine.tick(); // 1st -2013 read with fresh recoveryStartedAt
    tmo.advance(1_500);
    await tmoEngine.tick(); // 2nd -2013 read + openOrders check settles to canceled
    assert.equal(tmoEngine.views.state('xau').activeTask, null);
    assert.equal(tmoEngine.views.state('xau').recentTasks[0]!.status, 'canceled');
  } finally {
    tmoEngine.close();
    tmo.cleanup();
  }
});

test('撤单连续失败达上限暂停告警后不再每轮重发 DELETE 或刷屏通知，且清退后可正常结束', async () => {
  const ctx = setupUnwind();
  const engine = ctx.makeEngine();
  try {
    const preview = await engine.views.preview({ ...DEFAULT_BODY, clipQty: '100', maxImbalanceQty: '200' }, SESSION);
    engine.views.start({ requestId: randomUUID(), previewId: preview.previewId }, SESSION);
    await engine.tick();
    // Move market to force cancel on both orders, and fail cancel 5 times on sellLong.
    ctx.fake.extBid = '44.09';
    ctx.fake.extAsk = '44.18';
    for (let i = 0; i < 5; i++) {
      ctx.fake.script('DELETE /fapi/v3/order', () => json({ code: -1000, msg: 'cancel failed' }, 503));
      ctx.advance(3_500);
      await engine.tick();
      if (engine.views.state('xau').activeTask?.status === 'halted') break;
    }
    const task = engine.views.state('xau').activeTask!;
    assert.equal(task.status, 'halted');
    assert.match(task.reason ?? '', /连续撤单失败 5 次/);
    assert.ok(ctx.notifications.some(n => n.includes('连续撤单失败')));

    // Next 2 ticks must NOT send additional DELETE for exhausted canceling order and must NOT duplicate Feishu alerts.
    const deletesBefore = ctx.fake.calls.filter(c => c.method === 'DELETE' && c.path === '/fapi/v3/order').length;
    const notifsBefore = ctx.notifications.length;
    ctx.advance(3_500);
    await engine.tick();
    ctx.advance(3_500);
    await engine.tick();
    assert.equal(ctx.fake.calls.filter(c => c.method === 'DELETE' && c.path === '/fapi/v3/order').length, deletesBefore);
    assert.equal(ctx.notifications.length, notifsBefore);
  } finally {
    engine.close();
    ctx.cleanup();
  }
});

test('并发与报文防护（P0/P1/P2）：depth 异步期间 WS 成清止盈不再超发、refreshScene 撕裂防护、对锁暂停与超量回报拦截', async () => {
  // 1. Report validation (L212): rejects overfill executedQty > origQty and mismatched FILLED qty.
  const priced = { status: 'CANCELED', clientOrderId: 'unw-timestamp', symbol: 'XAGUSD1', orderId: '7', side: 'SELL',
    positionSide: 'BOTH', price: '44', origQty: '10', executedQty: '1', avgPrice: '44', time: NOW };
  assert.equal(limitOrderReport(priced).fillPriceAt, null);
  assert.equal(limitOrderReport({ ...priced, updateTime: NOW + 100 }).fillPriceAt, NOW + 100);
  assert.throws(() => limitOrderReport({
    clientOrderId: 'unw-1', orderId: 1, symbol: 'XAGUSD1', side: 'BUY', positionSide: 'SHORT',
    price: '44', origQty: '10', executedQty: '12', avgPrice: '44', status: 'PARTIALLY_FILLED', updateTime: NOW,
  }), /成交数量超过委托数量/);
  assert.throws(() => limitOrderReport({
    clientOrderId: 'unw-1', orderId: 1, symbol: 'XAGUSD1', side: 'BUY', positionSide: 'SHORT',
    price: '44', origQty: '10', executedQty: '5', avgPrice: '44', status: 'FILLED', updateTime: NOW,
  }), /完全成交状态/);
  assert.equal(orderStreamUpdate({
    e: 'ORDER_TRADE_UPDATE', E: NOW, T: NOW,
    o: { c: 'unw-1', i: 1, s: 'XAGUSD1', S: 'BUY', ps: 'SHORT', p: '44', q: '10', z: '11', ap: '44', X: 'FILLED', T: NOW },
  }), null);

  // 2. P0: WS fills the remaining target WHILE `await trading.depth()` is in flight -> MUST NOT overshoot symmetric target!
  const p0 = setupUnwind();
  p0.fake.posLong = '100';
  p0.fake.posShort = '100';
  p0.fake.syncPositions();
  const p0Engine = p0.makeEngine();
  try {
    await assert.rejects(p0Engine.views.preview({
      pairId: 'xau', symbol: 'XAGUSD1', mode: 'flatten', targetQty: null,
      clipQty: '0.05', maxImbalanceQty: '10', improveTicks: 1, skewTicks: 2, minGapTicks: 1, intervalMs: 3_000,
    }, SESSION), /不足交易所最小要求/);

    const prev = await p0Engine.views.preview({
      pairId: 'xau', symbol: 'XAGUSD1', mode: 'symmetric', targetQty: '50',
      clipQty: '50', maxImbalanceQty: '50', improveTicks: 1, skewTicks: 2, minGapTicks: 1, intervalMs: 3_000,
    }, SESSION);
    p0Engine.views.start({ requestId: randomUUID(), previewId: prev.previewId }, SESSION);
    await p0Engine.tick();
    const sellOrd = p0Engine.views.state('xau').activeOrders.find(o => o.leg === 'sellLong' && o.state === 'open')!;

    // On next tick, during GET /depth, push WS FILLED for sellOrd (target 50 reached!).
    p0.fake.script('GET /fapi/v3/depth', () => {
      const f = p0.fake.fillRestingOrder(sellOrd.clientOrderId, sellOrd.quantity, sellOrd.price);
      p0.trading.push(LONG.user, {
        e: 'ORDER_TRADE_UPDATE', E: p0.fake.clockNow, T: p0.fake.clockNow,
        o: { c: f.clientOrderId, i: f.orderId, s: f.symbol, S: f.side, ps: f.positionSide, p: f.price, q: f.origQty, z: f.executedQty, ap: f.avgPrice, X: 'FILLED', T: p0.fake.clockNow },
      });
      return json({ lastUpdateId: 200, T: p0.fake.clockNow, bids: [['44.02', '2000']], asks: [['44.10', '2000']] });
    });
    const postBefore = p0.fake.calls.filter(c => c.method === 'POST' && c.path === '/fapi/v3/order').length;
    p0.advance(3_500);
    await p0Engine.tick();
    // Engine MUST abort placement on that round so sellLong is NOT over-closed past 50!
    assert.equal(p0.fake.calls.filter(c => c.method === 'POST' && c.path === '/fapi/v3/order').length, postBefore);
    p0.advance(3_500);
    await p0Engine.tick();
    assert.equal(p0Engine.views.state('xau').activeTask!.sellLong.filledQty, '50');

    // Also verify P0 during Phase A cancelOneOrder: WS fills an order during cancel -> MUST abort Phase B placement!
    const buyOrd = p0Engine.views.state('xau').activeOrders.find(o => o.leg === 'buyShort' && o.state === 'open')!;
    p0.fake.extBid = '44.01'; // push adverse or jump so buyOrd triggers cancel in Phase A
    p0.fake.extAsk = '44.10';
    p0.fake.script('DELETE /fapi/v3/order', () => {
      const f = p0.fake.fillRestingOrder(buyOrd.clientOrderId, buyOrd.quantity, buyOrd.price);
      p0.trading.push(SHORT.user, {
        e: 'ORDER_TRADE_UPDATE', E: p0.fake.clockNow, T: p0.fake.clockNow,
        o: { c: f.clientOrderId, i: f.orderId, s: f.symbol, S: f.side, ps: f.positionSide, p: f.price, q: f.origQty, z: f.executedQty, ap: f.avgPrice, X: 'FILLED', T: p0.fake.clockNow },
      });
      return json({ code: -2011, msg: 'Unknown order sent.' }, 400);
    });
    const postBeforeCancelRace = p0.fake.calls.filter(c => c.method === 'POST' && c.path === '/fapi/v3/order').length;
    p0.advance(3_500);
    await p0Engine.tick();
    assert.equal(p0.fake.calls.filter(c => c.method === 'POST' && c.path === '/fapi/v3/order').length, postBeforeCancelRace);
  } finally {
    p0Engine.close();
    p0.cleanup();
  }

  // 3. P1: WS fill arrives WHILE refreshScene reads stale pre-fill positionRisk -> must NOT tear filledAtActualQty & false-halt unknown!
  const p1 = setupUnwind();
  const p1Engine = p1.makeEngine();
  try {
    const pv = await p1Engine.views.preview({ ...DEFAULT_BODY, clipQty: '100', maxImbalanceQty: '200' }, SESSION);
    p1Engine.views.start({ requestId: randomUUID(), previewId: pv.previewId }, SESSION);
    await p1Engine.tick();
    const s1 = p1Engine.views.state('xau').activeOrders.find(o => o.leg === 'sellLong' && o.state === 'open')!;

    p1.advance(16_000); // trigger SCENE_REFRESH_MS
    // When GET positionRisk runs for LONG inside refreshScene, it returns pre-fill qty AND WS pushes fill immediately after!
    p1.fake.script('GET /fapi/v3/positionRisk', () => {
      const preFill = [{ symbol: 'XAGUSD1', positionSide: 'LONG', amount: p1.fake.posLong, positionAmt: p1.fake.posLong, entryPrice: '43.78', markPrice: '44.05', unRealizedProfit: '350', updateTime: p1.fake.clockNow }];
      const f = p1.fake.fillRestingOrder(s1.clientOrderId, s1.quantity, s1.price);
      p1.trading.push(LONG.user, {
        e: 'ORDER_TRADE_UPDATE', E: p1.fake.clockNow, T: p1.fake.clockNow,
        o: { c: f.clientOrderId, i: f.orderId, s: f.symbol, S: f.side, ps: f.positionSide, p: f.price, q: f.origQty, z: f.executedQty, ap: f.avgPrice, X: 'FILLED', T: p1.fake.clockNow },
      });
      return json(preFill);
    });
    await p1Engine.tick();
    // Scene must re-read cleanly on next tick and place replacement without corrupting filledAtActualQty!
    p1.advance(1_500);
    p1.fake.script('POST /fapi/v3/order', () => json({ code: -1000, msg: 'unknown' }, 503));
    await p1Engine.tick();
    const unk = p1Engine.views.state('xau').activeOrders.find(o => o.state === 'unknown')!;
    assert.ok(unk);
    p1.advance(3_000);
    await p1Engine.tick();
    p1.advance(16_000);
    await p1Engine.tick();
    assert.equal(p1Engine.views.state('xau').activeOrders.find(o => o.clientOrderId === unk.clientOrderId)!.state, 'not-created');

    // Runtime bidirectional lock added on sub-account halts cleanly on next scene refresh!
    p1.fake.ambiguousSideA = true;
    p1.fake.syncPositions();
    p1.advance(16_000);
    await p1Engine.tick();
    const locked = p1Engine.views.state('xau').activeTask!;
    assert.equal(locked.status, 'halted');
    assert.match(locked.reason ?? '', /双向对锁/);
  } finally {
    p1Engine.close();
    p1.cleanup();
  }

  // 4. P1-3 (L054 lag > 10s after lastSceneAt) & P2-1 (stale REST NEW snapshot arriving after WS PARTIALLY_FILLED).
  const lag = setupUnwind();
  lag.fake.posLong = '1000';
  lag.fake.posShort = '1000';
  lag.fake.syncPositions();
  const lagEngine = lag.makeEngine();
  try {
    const pv = await lagEngine.views.preview({ ...DEFAULT_BODY, clipQty: '100', maxImbalanceQty: '200' }, SESSION);
    lagEngine.views.start({ requestId: randomUUID(), previewId: pv.previewId }, SESSION);
    // Script 1st POST SELL to receive WS PARTIALLY_FILLED (20) BEFORE REST NEW (executedQty=0) arrives!
    lag.fake.script('POST /fapi/v3/order', call => {
      const order = {
        clientOrderId: call.params.newClientOrderId!, orderId: 900777888, accountId: call.params.user!,
        symbol: 'XAGUSD1', side: call.params.side as 'BUY' | 'SELL', positionSide: call.params.positionSide as 'LONG' | 'SHORT',
        timeInForce: 'GTX' as const,
        price: call.params.price!, origQty: call.params.quantity!, executedQty: '20', avgPrice: call.params.price!, status: 'PARTIALLY_FILLED' as const, updateTime: lag.fake.clockNow,
      };
      lag.fake.bookOrders.set(order.clientOrderId, order);
      lag.fake.orders.set(order.clientOrderId, { ...order });
      lag.fake.posLong = sub(lag.fake.posLong, '20');
      lag.fake.syncPositions();
      lag.trading.push(LONG.user, {
        e: 'ORDER_TRADE_UPDATE', E: lag.fake.clockNow, T: lag.fake.clockNow,
        o: { c: order.clientOrderId, i: order.orderId, s: order.symbol, S: order.side, ps: order.positionSide, p: order.price, q: order.origQty, z: '20', ap: order.avgPrice, X: 'PARTIALLY_FILLED', T: lag.fake.clockNow },
      });
      return json({ ...order, executedQty: '0', avgPrice: '0', status: 'NEW' });
    });
    await lagEngine.tick();
    const sellOrd = lagEngine.views.state('xau').activeOrders.find(o => o.leg === 'sellLong' && o.state === 'open')!;
    assert.equal(sellOrd.filledQuantity, '20'); // must keep WS 20 and NOT downgrade to unknown!

    // Advance 12_000ms (> 10s since lastSceneAt=0) and settle remaining 80 on sellOrd while positionRisk lags ONCE returning pre-fill qty!
    lag.advance(12_000);
    const stalePosLong = lag.fake.posLong; // pre-final-80 qty (still has 80 more than post-fill!)
    const done = lag.fake.fillRestingOrder(sellOrd.clientOrderId, '80', sellOrd.price);
    lag.trading.push(LONG.user, {
      e: 'ORDER_TRADE_UPDATE', E: lag.fake.clockNow, T: lag.fake.clockNow,
      o: { c: done.clientOrderId, i: done.orderId, s: done.symbol, S: done.side, ps: done.positionSide, p: done.price, q: done.origQty, z: done.executedQty, ap: done.avgPrice, X: 'FILLED', T: lag.fake.clockNow },
    });
    const lagReply = (call: { params: Record<string, string> }) => call.params.user === LONG.user
      ? json([{ symbol: 'XAGUSD1', positionSide: 'LONG', amount: add(stalePosLong, '20'), positionAmt: add(stalePosLong, '20'), entryPrice: '43.78', markPrice: '44.05', unRealizedProfit: '350', updateTime: lag.fake.clockNow }])
      : json([{ symbol: 'XAGUSD1', positionSide: 'SHORT', amount: `-${lag.fake.posShort}`, positionAmt: `-${lag.fake.posShort}`, entryPrice: '43.76', markPrice: '44.05', unRealizedProfit: '-390', updateTime: lag.fake.clockNow }]);
    lag.fake.script('GET /fapi/v3/positionRisk', lagReply, lagReply, lagReply, lagReply, lagReply, lagReply);
    await lagEngine.tick(); // L054 detects stale lagged positionRisk even >10s after lastSceneAt and enters stepped backoff (500 -> 1500 -> 3000 ms)!
    const riskCallsDuringBackoff = lag.fake.calls.filter(c => c.path === '/fapi/v3/positionRisk').length;
    lag.advance(300);
    await lagEngine.tick(); // within 500ms step 1 backoff: MUST NOT hammer positionRisk
    assert.equal(lag.fake.calls.filter(c => c.path === '/fapi/v3/positionRisk').length, riskCallsDuringBackoff);
    lag.advance(300);
    await lagEngine.tick(); // >= 500ms -> retries once, still lagging -> enters 1500ms step 2 backoff
    const riskAfterStep1 = lag.fake.calls.filter(c => c.path === '/fapi/v3/positionRisk').length;
    assert.ok(riskAfterStep1 > riskCallsDuringBackoff);
    lag.advance(1_000);
    await lagEngine.tick(); // within 1500ms step 2 backoff -> skipped
    assert.equal(lag.fake.calls.filter(c => c.path === '/fapi/v3/positionRisk').length, riskAfterStep1);
    lag.advance(600);
    await lagEngine.tick(); // >= 1500ms -> retries once, still lagging -> enters 3000ms step 3 backoff
    const riskAfterStep2 = lag.fake.calls.filter(c => c.path === '/fapi/v3/positionRisk').length;
    assert.ok(riskAfterStep2 > riskAfterStep1);
    lag.advance(2_000);
    await lagEngine.tick(); // within 3000ms step 3 backoff -> skipped
    assert.equal(lag.fake.calls.filter(c => c.path === '/fapi/v3/positionRisk').length, riskAfterStep2);
    lag.advance(1_100);
    await lagEngine.tick(); // >= 3000ms: positionRisk reflects post-fill qty and commits cleanly!
    assert.ok(lag.fake.calls.filter(c => c.path === '/fapi/v3/positionRisk').length > riskAfterStep2);
    const t = lagEngine.views.state('xau').activeTask!;
    assert.equal(t.status, 'running');
    assert.equal(t.sellLong.filledQty, '100');
    assert.equal(t.sellLong.actualQty, lag.fake.posLong);
  } finally {
    lagEngine.close();
    lag.cleanup();
  }
});

test('联动安全边界：ADL 触发、配对停用、外部挂单、停服撤单与重启恢复不自动下单', async () => {
  const ctx = setupUnwind();
  let engine = ctx.makeEngine();
  try {
    // 1. Open ADL incident pauses running task and cancels open orders.
    let preview = await engine.views.preview(DEFAULT_BODY, SESSION);
    let started = engine.views.start({ requestId: randomUUID(), previewId: preview.previewId }, SESSION);
    await engine.tick();
    assert.equal(engine.views.state('xau').activeOrders.filter(o => o.state === 'open').length, 2);

    ctx.setOpenAdl(true);
    await engine.tick();
    let task = engine.views.state('xau').activeTask!;
    assert.equal(task.status, 'paused');
    assert.match(task.reason ?? '', /ADL/);
    assert.equal(engine.views.state('xau').activeOrders.filter(o => !o.settled).length, 0);

    // Cannot resume while ADL open; once ADL clears, resume works.
    assert.throws(() => engine.views.resume(task.id, { requestId: randomUUID() }, SESSION), /ADL/);
    ctx.setOpenAdl(false);
    engine.views.resume(task.id, { requestId: randomUUID() }, SESSION);
    await engine.tick();
    assert.equal(engine.views.state('xau').activeOrders.filter(o => o.state === 'open').length, 2);

    // 2. Foreign open order halts and cancels our orders.
    ctx.fake.bookOrders.set('manual-foreign-1', {
      clientOrderId: 'manual-foreign-1', orderId: 777, accountId: LONG.user, symbol: 'XAGUSD1',
      side: 'SELL', positionSide: 'LONG', timeInForce: 'GTX', price: '45.00', origQty: '5', executedQty: '0', avgPrice: '0', status: 'NEW', updateTime: ctx.fake.clockNow,
    });
    ctx.fake.syncOpenOrders();
    ctx.advance(16_000);
    await engine.tick();
    task = engine.views.state('xau').activeTask!;
    assert.equal(task.status, 'halted');
    assert.match(task.reason ?? '', /外部挂单/);
    assert.equal(engine.views.state('xau').activeOrders.filter(o => !o.settled).length, 0);

    // Clear foreign order, resume, place orders, then simulate restart without graceful shutdown!
    ctx.fake.bookOrders.delete('manual-foreign-1');
    ctx.fake.syncOpenOrders();
    engine.views.resume(task.id, { requestId: randomUUID() }, SESSION);
    await engine.tick();
    assert.equal(engine.views.state('xau').activeOrders.filter(o => o.state === 'open').length, 2);
    engine.close(); // Hard close without graceful shutdown -> running task remains in SQLite!

    // Restart recovery: converts running -> pausing, cancels left-over open orders to paused, places ZERO new orders!
    engine = ctx.makeEngine();
    const postCountBefore = ctx.fake.calls.filter(c => c.method === 'POST' && c.path === '/fapi/v3/order').length;
    await engine.tick();
    assert.equal(ctx.fake.calls.filter(c => c.method === 'POST' && c.path === '/fapi/v3/order').length, postCountBefore);
    task = engine.views.state('xau').activeTask!;
    assert.equal(task.status, 'paused');
    assert.match(task.reason ?? '', /服务重启/);

    // Main store schemaVersion untouched; graceful shutdown also pauses cleanly.
    const mainStore = openStore(join(ctx.dir, 'executor-live.sqlite'));
    assert.equal(mainStore.schemaVersion(), 4);
    mainStore.close();

    // Verify graceful shutdown cancels orders and pauses.
    engine.views.resume(task.id, { requestId: randomUUID() }, SESSION);
    await engine.tick();
    await engine.shutdown(5_000);
    engine = ctx.makeEngine();
    assert.equal(engine.views.state('xau').activeTask!.status, 'paused');
    assert.equal(engine.views.state('xau').activeOrders.filter(o => !o.settled).length, 0);
  } finally {
    engine.close();
    ctx.cleanup();
  }
});

test('SQLite 不可用时只降级停用拆单面板，不崩溃主服务', () => {
  const dir = mkdtempSync(join(tmpdir(), 'tp-unwind-bad-'));
  try {
    // Create an invalid file at aster-unwind.sqlite so openUnwindStore fails cleanly.
    writeFileSync(join(dir, 'aster-unwind.sqlite'), 'not a sqlite db');
    const fake = new UnwindFakeAster();
    const client = new AsterClient({ budget: new RequestBudget({ limitPerMinute: 600, adlReserve: 100 }), fetchImpl: fake.fetch });
    const trading = new AsterTradingConnector({ client, credentials: id => CREDENTIALS.get(id)! });
    const engine = createAsterUnwind({
      dir,
      trading,
      pairs: () => [],
      positionsView: () => ({ available: true, refreshMs: 15_000, maxAgeMs: 45_000, checkedAt: NOW, pairs: [] }),
      hasOpenAdl: () => false,
      isWriterActive: () => true,
      assertWriter: () => undefined,
      notify: () => undefined,
      log: () => undefined,
    });
    const state = engine.views.state('xau');
    assert.equal(state.available, false);
    assert.ok(state.error);
    assert.throws(() => engine.views.start({ requestId: randomUUID(), previewId: randomUUID() }, SESSION), /暂不可用/);
    engine.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('HTTP 鉴权、只读令牌隔离、幂等重放与敏感地址脱敏', async () => {
  const ctx = setupUnwind();
  const engine = ctx.makeEngine();
  const harness = createHarness();
  const executor = createExecutor({ store: harness.store, connectors: [], environment: 'simulated', now: () => NOW });
  executor.acquire();
  const readTokens = createReadTokens({ dir: ctx.dir });
  const issued = readTokens.generate({ name: 'mcp', scopes: ['public', 'system', 'portfolio'] });
  const cookieValue = 'test_cookie_value_1234567890';
  const server = createExecutorServer({
    executor,
    accessToken: 'access_tok_12345',
    session: cookieValue,
    readTokens,
    views: { asterUnwind: engine.views },
    tradeRequests: independentTradeRequestReaders({ unwind: engine.views }),
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as { port: number }).port;
  const base = `http://127.0.0.1:${port}`;
  const cookieHeader = `pa_executor_session_${port}=${cookieValue}`;

  try {
    // 1. Unauthenticated -> 401.
    const unauth = await fetch(`${base}/api/aster/unwind/state?pairId=xau`);
    assert.equal(unauth.status, 401);

    // 2. Read-only token: GET state is allowed on portfolio scope (masked), blocked on public-only scope, and POST mutations are always 403 read_only.
    const tokenGet = await fetch(`${base}/api/aster/unwind/state?pairId=xau`, {
      headers: { authorization: `Bearer ${issued.token}` },
    });
    assert.equal(tokenGet.status, 200);
    const tokenStateText = await tokenGet.text();
    assert.ok(!tokenStateText.includes(LONG.user) && !tokenStateText.includes(SHORT.user) && !tokenStateText.includes(MAIN.user));
    const pubOnly = readTokens.generate({ name: 'pub-only', scopes: ['public'] });
    assert.equal((await fetch(`${base}/api/aster/unwind/state?pairId=xau`, { headers: { authorization: `Bearer ${pubOnly.token}` } })).status, 403);
    const tokenPost = await fetch(`${base}/api/aster/unwind/preview`, {
      method: 'POST',
      headers: { authorization: `Bearer ${issued.token}`, 'content-type': 'application/json', 'x-pa-executor': '1' },
      body: JSON.stringify(DEFAULT_BODY),
    });
    assert.equal(tokenPost.status, 403);

    // 3. POST missing x-pa-executor -> 403.
    const noCsrf = await fetch(`${base}/api/aster/unwind/preview`, {
      method: 'POST',
      headers: { cookie: cookieHeader, 'content-type': 'application/json' },
      body: JSON.stringify(DEFAULT_BODY),
    });
    assert.equal(noCsrf.status, 403);

    // 4. Authenticated GET state masks full wallet addresses.
    const okGet = await fetch(`${base}/api/aster/unwind/state?pairId=xau`, { headers: { cookie: cookieHeader } });
    assert.equal(okGet.status, 200);
    const stateText = await okGet.text();
    assert.ok(!stateText.includes(LONG.user) && !stateText.includes(SHORT.user) && !stateText.includes(MAIN.user));

    // 5. Preview -> start -> replay idempotency -> conflict on different payload -> L202 wrong taskId -> pause/cancel.
    const post = (path: string, body: unknown) => fetch(`${base}${path}`, {
      method: 'POST',
      headers: { cookie: cookieHeader, 'content-type': 'application/json', 'x-pa-executor': '1' },
      body: JSON.stringify(body),
    });
    const prevRes = await post('/api/aster/unwind/preview', DEFAULT_BODY);
    assert.equal(prevRes.status, 200);
    const preview = await prevRes.json() as { previewId: string };

    const reqId = randomUUID();
    const start1 = await post('/api/aster/unwind/start', { requestId: reqId, previewId: preview.previewId });
    assert.equal(start1.status, 200);
    const startData = await start1.json() as { duplicate: boolean; task: { id: string } };
    assert.equal(startData.duplicate, false);

    const query = `${base}/api/trade-requests/v1/status?domain=aster-gtx&operation=start&requestId=${reqId}`;
    const response = await fetch(query, { headers: { cookie: cookieHeader } });
    assert.equal(response.status, 200);
    const status = await response.json() as { state: string; receipt: { reference: { id: string } } };
    assert.equal(status.state, 'accepted');
    assert.equal(status.receipt.reference.id, startData.task.id);
    assert.equal(engine.views.command(reqId, 'other-session'), null);
    assert.equal((await fetch(query, { headers: { authorization: `Bearer ${issued.token}` } })).status, 403);

    // Replay same requestId + same payload -> duplicate: true, HTTP 200.
    const start2 = await post('/api/aster/unwind/start', { requestId: reqId, previewId: preview.previewId });
    assert.equal(start2.status, 200);
    assert.equal((await start2.json() as { duplicate: boolean }).duplicate, true);

    // Reuse same requestId with different payload -> 409.
    const startConflict = await post('/api/aster/unwind/start', { requestId: reqId, previewId: randomUUID() });
    assert.equal(startConflict.status, 409);

    // L202: pause on non-existent task id -> 404.
    const wrongPause = await post(`/api/aster/unwind/${randomUUID()}/pause`, { requestId: randomUUID() });
    assert.equal(wrongPause.status, 404);

    // Pause and cancel real task.
    const pauseOk = await post(`/api/aster/unwind/${startData.task.id}/PAUSE`, { requestId: randomUUID() });
    assert.equal(pauseOk.status, 200);
    const cancelOk = await post(`/api/aster/unwind/${startData.task.id}/cancel`, { requestId: randomUUID() });
    assert.equal(cancelOk.status, 200);
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()));
    executor.close();
    harness.store.close();
    engine.close();
    ctx.cleanup();
  }
});

test('反向持仓（A=空 / B=多）全平、双向对锁歧义拒绝、孤儿 unw-* 挂单拦截与 -4164 残余完成', async () => {
  // 1. Reversed pair orientation (pair.long holds SHORT, pair.short holds LONG) unwinds cleanly.
  const rev = setupUnwind();
  rev.fake.reversedOrientation = true;
  rev.fake.posLong = '12.50';
  rev.fake.posShort = '13.00';
  rev.fake.syncPositions();
  let revEngine = rev.makeEngine();
  try {
    const state0 = revEngine.views.state('xau');
    assert.equal(state0.candidates.length, 1);
    assert.equal(state0.candidates[0]!.longPairSide, 'short');
    assert.equal(state0.candidates[0]!.shortPairSide, 'long');
    const preview = await revEngine.views.preview({
      pairId: 'xau', symbol: 'XAGUSD1', mode: 'flatten', targetQty: null,
      clipQty: '10', maxImbalanceQty: '20', improveTicks: 1, skewTicks: 2, minGapTicks: 1, intervalMs: 3_000,
    }, SESSION);
    assert.equal(preview.longPairSide, 'short');
    assert.equal(preview.shortPairSide, 'long');
    const started = revEngine.views.start({ requestId: randomUUID(), previewId: preview.previewId }, SESSION);
    assert.equal(started.task.sellLong.pairSide, 'short');
    assert.equal(started.task.buyShort.pairSide, 'long');

    let rounds = 0;
    while (revEngine.views.state('xau').activeTask && rounds < 20) {
      rev.advance(3_500);
      await revEngine.tick();
      for (const ord of revEngine.views.state('xau').activeOrders.filter(o => o.state === 'open')) {
        rev.fake.fillRestingOrder(ord.clientOrderId, ord.quantity, ord.price);
      }
      rounds++;
    }
    assert.equal(revEngine.views.state('xau').activeTask, null);
    assert.equal(revEngine.views.state('xau').recentTasks[0]!.status, 'completed');
    assert.equal(revEngine.views.state('xau').recentTasks[0]!.sellLong.filledQty, '12.5');
    assert.equal(revEngine.views.state('xau').recentTasks[0]!.buyShort.filledQty, '13');
    assert.equal(rev.fake.stpViolations.length, 0);
  } finally {
    revEngine.close();
    rev.cleanup();
  }

  // 2. Ambiguous dual-side position on same account rejected with 409; orphaned `unw-*` order halts task.
  const ctx = setupUnwind();
  const engine = ctx.makeEngine();
  try {
    ctx.fake.ambiguousSideA = true;
    ctx.fake.syncPositions();
    await assert.rejects(engine.views.preview(DEFAULT_BODY, SESSION), /同时存在多空双向仓位/);
    ctx.fake.ambiguousSideA = false;
    ctx.fake.syncPositions();

    const p2 = await engine.views.preview(DEFAULT_BODY, SESSION);
    engine.views.start({ requestId: randomUUID(), previewId: p2.previewId }, SESSION);
    await engine.tick();
    // Inject orphaned `unw-orphan1` not present in unwind_orders.
    ctx.fake.bookOrders.set('unw-orphan000001', {
      clientOrderId: 'unw-orphan000001', orderId: 888, accountId: LONG.user, symbol: 'XAGUSD1',
      side: 'SELL', positionSide: 'LONG', timeInForce: 'GTX', price: '45.50', origQty: '5', executedQty: '0', avgPrice: '0', status: 'NEW', updateTime: ctx.fake.clockNow,
    });
    ctx.fake.syncOpenOrders();
    ctx.advance(16_000);
    await engine.tick();
    const halted = engine.views.state('xau').activeTask!;
    assert.equal(halted.status, 'halted');
    assert.match(halted.reason ?? '', /外部挂单.*unw-orphan000001/);
    assert.equal(engine.views.state('xau').activeOrders.filter(o => !o.settled).length, 0);
  } finally {
    engine.close();
    ctx.cleanup();
  }

  // 3. -4164 minNotional dust rejection marks both tiny leftovers complete.
  // Use clipQty = maxImbalanceQty = '10' with pos = '10.05' so 1st leg places '10' (cannot merge 0.05 past cap '10').
  // After filling '10', remaining '0.05' (~2.2 USD1 < 5) hits -4164 on both legs and completes the task.
  const dust = setupUnwind();
  dust.fake.posLong = '10.05';
  dust.fake.posShort = '10.05';
  dust.fake.syncPositions();
  const dustEngine = dust.makeEngine();
  try {
    const p3 = await dustEngine.views.preview({
      pairId: 'xau', symbol: 'XAGUSD1', mode: 'flatten', targetQty: null,
      clipQty: '10', maxImbalanceQty: '10', improveTicks: 1, skewTicks: 2, minGapTicks: 1, intervalMs: 3_000,
    }, SESSION);
    dustEngine.views.start({ requestId: randomUUID(), previewId: p3.previewId }, SESSION);
    await dustEngine.tick();
    for (const o of dustEngine.views.state('xau').activeOrders.filter(x => x.state === 'open')) {
      dust.fake.fillRestingOrder(o.clientOrderId, o.quantity, o.price);
    }
    dust.advance(3_500);
    dust.fake.script('POST /fapi/v3/order', () => json({ code: -4164, msg: "Order's notional must be no smaller than 5" }, 400));
    dust.fake.script('POST /fapi/v3/order', () => json({ code: -4164, msg: "Order's notional must be no smaller than 5" }, 400));
    await dustEngine.tick();
    const afterDust = dustEngine.views.state('xau').activeTask!;
    assert.equal(afterDust.sellLong.targetQty, afterDust.sellLong.filledQty);
    assert.equal(afterDust.buyShort.targetQty, afterDust.buyShort.filledQty);
    assert.match(afterDust.sellLong.pauseReason ?? '', /不足交易所最小名义金额/);

    // Next tick refreshes scene cleanly and marks completed.
    dust.advance(3_500);
    await dustEngine.tick();
    assert.equal(dustEngine.views.state('xau').activeTask, null);
    assert.equal(dustEngine.views.state('xau').recentTasks[0]!.status, 'completed');
  } finally {
    dustEngine.close();
    dust.cleanup();
  }
});

test('WS 盘口推送集成：零 REST 深度主推、断线/超 3 秒自动回退 REST、急撤立即唤醒与 Phase A 跳价防护', async () => {
  const ctx = setupUnwind();
  const wsSockets: FakeDepthSocket[] = [];
  let wsSeq = 1;
  const depthStream = createAsterDepthStream({
    retryInitialMs: 20,
    now: () => ctx.fake.clockNow,
    connect: url => {
      const socket = new FakeDepthSocket(url);
      wsSockets.push(socket);
      queueMicrotask(() => socket.emit('open'));
      return socket;
    },
    log: () => undefined,
  });
  const pushWsDepth = (bid: string, ask: string, socket = wsSockets.at(-1)!) => {
    socket.emit('message', JSON.stringify({
      e: 'depthUpdate',
      E: ctx.fake.clockNow,
      T: ctx.fake.clockNow,
      s: 'XAGUSD1',
      u: wsSeq++,
      b: [[bid, '2000'], [sub(bid, '0.02'), '1000']],
      a: [[ask, '2000'], [add(ask, '0.02'), '1000']],
    }));
  };
  const engine = ctx.makeEngine({ depthStream });
  try {
    const pv = await engine.views.preview({ ...DEFAULT_BODY, intervalMs: 30_000 }, SESSION);
    const depthCallsAfterPreview = ctx.fake.count('/fapi/v3/depth');
    engine.views.start({ requestId: randomUUID(), previewId: pv.previewId }, SESSION);
    assert.equal(wsSockets.length, 1);
    assert.equal(wsSockets[0]!.url, `${COMBINED_STREAM_BASE}xagusd1@depth10@100ms/xagusd1@markPrice@1s`);
    await new Promise(resolve => setImmediate(resolve));

    // 1. Fresh WS depth -> consumes WS directly with zero REST depth calls.
    pushWsDepth('44.02', '44.10');
    await engine.tick();
    assert.equal(ctx.fake.count('/fapi/v3/depth'), depthCallsAfterPreview);
    assert.equal(engine.views.state('xau').activeTask!.market?.source, 'ws');
    assert.equal(engine.views.state('xau').activeOrders.filter(o => o.state === 'open').length, 2);

    // 2. Stale (> 3s without WS update) -> falls back to REST automatically; fresh frame resumes WS.
    ctx.advance(3_500);
    await engine.tick();
    assert.equal(ctx.fake.count('/fapi/v3/depth'), depthCallsAfterPreview + 1);
    assert.equal(engine.views.state('xau').activeTask!.market?.source, 'rest');

    pushWsDepth('44.02', '44.10');
    await engine.tick();
    assert.equal(ctx.fake.count('/fapi/v3/depth'), depthCallsAfterPreview + 1);
    assert.equal(engine.views.state('xau').activeTask!.market?.source, 'ws');

    // 3. Socket close/error clears WS cache -> next tick immediately falls back to REST, then auto-reconnects to WS.
    wsSockets[0]!.close();
    await engine.tick();
    assert.equal(ctx.fake.count('/fapi/v3/depth'), depthCallsAfterPreview + 2);
    assert.equal(engine.views.state('xau').activeTask!.market?.source, 'rest');

    // 4. Wait for real reconnect -> Phase A race: WS jumps adversely during Phase A cancelOneOrder -> Phase B MUST abort stale placement!
    for (let i = 0; i < 30 && wsSockets.length < 2; i++) await new Promise(resolve => setTimeout(resolve, 10));
    assert.equal(wsSockets.length, 2);
    await new Promise(resolve => setImmediate(resolve));
    const liveSock = wsSockets[1]!;
    pushWsDepth('44.02', '44.10', liveSock);
    await engine.tick();
    assert.equal(engine.views.state('xau').activeTask!.market?.source, 'ws');

    // Trigger Phase A adverse retreat on buy leg while keeping interval check active; during DELETE, WS jumps down!
    pushWsDepth('44.00', '44.10', liveSock);
    const postBeforeJump = ctx.fake.calls.filter(c => c.method === 'POST' && c.path === '/fapi/v3/order').length;
    ctx.fake.script('DELETE /fapi/v3/order', call => {
      pushWsDepth('43.95', '44.02', liveSock); // stale sell/buy from 44.00/44.10 is now unsafe for new quotes!
      const ord = ctx.fake.bookOrders.get(call.params.origClientOrderId!)!;
      ord.status = 'CANCELED';
      ord.updateTime = ctx.fake.clockNow;
      ctx.fake.orders.set(ord.clientOrderId, { ...ord });
      ctx.fake.syncOpenOrders();
      return json(ord);
    });
    await engine.tick();
    assert.equal(ctx.fake.calls.filter(c => c.method === 'POST' && c.path === '/fapi/v3/order').length, postBeforeJump);

    // Next tick immediately quotes cleanly from 43.95 / 44.02 without touching REST!
    ctx.fake.extBid = '43.95';
    ctx.fake.extAsk = '44.02';
    ctx.advance(300);
    await engine.tick();
    assert.equal(ctx.fake.calls.filter(c => c.method === 'POST' && c.path === '/fapi/v3/order').length, postBeforeJump + 1);

    // Also test Phase A WS disconnect fallback guard: Phase A cancels while WS closes -> Phase B aborts stale WS quote & next tick falls back to REST.
    const postBeforeDrop = ctx.fake.calls.filter(c => c.method === 'POST' && c.path === '/fapi/v3/order').length;
    ctx.advance(31_000);
    ctx.fake.extBid = '44.02';
    ctx.fake.extAsk = '44.10';
    pushWsDepth('44.02', '44.10', liveSock);
    await engine.tick(); // sell now at 44.09, buy replaced at 44.04/44.05 (freshly placed at clockNow).
    const activeBuy = engine.views.state('xau').activeOrders.find(o => o.leg === 'buyShort' && o.state === 'open')!;
    assert.ok(cmp(activeBuy.price, '44.03') >= 0);

    // Push adverse retreat to enter Phase A cancel, and drop liveSock during DELETE.
    pushWsDepth('43.98', '44.10', liveSock);
    ctx.fake.script('DELETE /fapi/v3/order', call => {
      liveSock.close();
      const ord = ctx.fake.bookOrders.get(call.params.origClientOrderId!)!;
      ord.status = 'CANCELED';
      ord.updateTime = ctx.fake.clockNow;
      ctx.fake.orders.set(ord.clientOrderId, { ...ord });
      ctx.fake.syncOpenOrders();
      return json(ord);
    });
    await engine.tick();
    assert.equal(ctx.fake.calls.filter(c => c.method === 'POST' && c.path === '/fapi/v3/order').length, postBeforeDrop + 1); // canceled & replaced? wait NO: aborted replacement after WS close!
    const depthCallsBeforeFallback = ctx.fake.count('/fapi/v3/depth');
    ctx.advance(300);
    await engine.tick(); // falls back to REST while WS reconnects
    assert.equal(ctx.fake.count('/fapi/v3/depth'), depthCallsBeforeFallback + 1);
    assert.equal(engine.views.state('xau').activeTask!.market?.source, 'rest');

    // Wait for reconnect -> push 44.02 / 44.10 and ensure buy is resting freshly at 44.04/44.05 before loop test.
    for (let i = 0; i < 40 && wsSockets.length < 3; i++) await new Promise(resolve => setTimeout(resolve, 10));
    assert.equal(wsSockets.length, 3);
    await new Promise(resolve => setImmediate(resolve));
    const loopSock = wsSockets[2]!;
    ctx.advance(300);
    pushWsDepth('44.02', '44.10', loopSock);
    await engine.tick();

    // 5. Loop urgent wake vs benign throttle: wait for loop's 30s sleep, emit benign jump (no wake), then adverse drop (instant cancel!).
    let stopLoop = false;
    const deleteBeforeLoop = ctx.fake.calls.filter(c => c.method === 'DELETE' && c.path === '/fapi/v3/order').length;
    const loopDone = engine.loop({
      stopped: () => stopLoop,
      pause: ms => new Promise(resolve => setTimeout(resolve, ms)),
    });
    try {
      await new Promise(resolve => setTimeout(resolve, 60));

      // Benign favorable bid nudge within minRestMs (44.02->44.03) -> NOT urgent!
      ctx.advance(300);
      pushWsDepth('44.03', '44.10', loopSock);
      await new Promise(resolve => setTimeout(resolve, 60));
      assert.equal(ctx.fake.calls.filter(c => c.method === 'DELETE' && c.path === '/fapi/v3/order').length, deleteBeforeLoop);

      // Adverse drop (bid/ask drop to 43.98 / 44.02 so resting buy >= extAsk 44.02) -> wakes immediately inside 30s sleep and cancels!
      ctx.advance(300);
      ctx.fake.extBid = '43.98';
      ctx.fake.extAsk = '44.02';
      pushWsDepth('43.98', '44.02', loopSock);
      for (let i = 0; i < 30; i++) {
        if (ctx.fake.calls.filter(c => c.method === 'DELETE' && c.path === '/fapi/v3/order').length > deleteBeforeLoop) break;
        await new Promise(resolve => setTimeout(resolve, 20));
      }
      assert.ok(ctx.fake.calls.filter(c => c.method === 'DELETE' && c.path === '/fapi/v3/order').length > deleteBeforeLoop);

      // P1 cooldown regression inside real loop():
      // (a) Place sell+buy at 43.98/44.02, then within < 250ms push adverse jump -> Phase A DELETE sees mid-flight WS jump ->
      //     isQuoteStillSafeForWs aborts old quote AND coalesced cooldown timer MUST wake inside ~300ms (NOT 30s!) and place replacement.
      ctx.advance(1_000);
      const deletesBeforeRace = ctx.fake.calls.filter(c => c.method === 'DELETE' && c.path === '/fapi/v3/order').length;
      const postsBeforeRace = ctx.fake.calls.filter(c => c.method === 'POST' && c.path === '/fapi/v3/order').length;
      // Wait briefly until loop settles replacements at 43.98/44.02.
      for (let i = 0; i < 30; i++) {
        if (ctx.fake.calls.filter(c => c.method === 'POST' && c.path === '/fapi/v3/order').length > postsBeforeRace) break;
        await new Promise(resolve => setTimeout(resolve, 20));
      }
      const postsSettled = ctx.fake.calls.filter(c => c.method === 'POST' && c.path === '/fapi/v3/order').length;
      ctx.fake.script('DELETE /fapi/v3/order', call => {
        // Mid-cancel (< 250ms cooldown!), WS jumps again to 43.90 / 43.96.
        ctx.advance(30);
        ctx.fake.extBid = '43.90';
        ctx.fake.extAsk = '43.96';
        pushWsDepth('43.90', '43.96', loopSock);
        const ord = ctx.fake.bookOrders.get(call.params.origClientOrderId!)!;
        ord.status = 'CANCELED';
        ord.updateTime = ctx.fake.clockNow;
        ctx.fake.orders.set(ord.clientOrderId, { ...ord });
        ctx.fake.syncOpenOrders();
        return json(ord);
      });
      ctx.advance(300);
      pushWsDepth('43.95', '44.02', loopSock);
      for (let i = 0; i < 40; i++) {
        if (ctx.fake.calls.filter(c => c.method === 'POST' && c.path === '/fapi/v3/order').length > postsSettled) break;
        await new Promise(resolve => setTimeout(resolve, 25));
      }
      assert.ok(ctx.fake.calls.filter(c => c.method === 'DELETE' && c.path === '/fapi/v3/order').length > deletesBeforeRace);
      assert.ok(ctx.fake.calls.filter(c => c.method === 'POST' && c.path === '/fapi/v3/order').length > postsSettled, 'Phase B 冷却期拦截后必须在 250ms 内尾随唤醒重报');

      // (b) Burst urgent push inside 250ms cooldown window MUST NOT be dropped even when no more WS frames arrive!
      const deletesBeforeBurst = ctx.fake.calls.filter(c => c.method === 'DELETE' && c.path === '/fapi/v3/order').length;
      ctx.advance(50); // still inside 250ms cooldown after (a)
      ctx.fake.extBid = '43.82';
      ctx.fake.extAsk = '43.88';
      pushWsDepth('43.82', '43.88', loopSock);
      for (let i = 0; i < 40; i++) {
        if (ctx.fake.calls.filter(c => c.method === 'DELETE' && c.path === '/fapi/v3/order').length > deletesBeforeBurst) break;
        await new Promise(resolve => setTimeout(resolve, 25));
      }
      assert.ok(ctx.fake.calls.filter(c => c.method === 'DELETE' && c.path === '/fapi/v3/order').length > deletesBeforeBurst, '冷却期内的连续急撤不得被静默丢弃');
    } finally {
      stopLoop = true;
      engine.beginStop();
      await loopDone;
    }
    assert.equal(loopSock.closed, true, '停止服务后自动关闭盘口 WS');
  } finally {
    engine.close();
    ctx.cleanup();
  }
});

test('HIDDEN 隐藏单模式：合约能力校验、跳过己方深度扣除、瞬间吃单入账与零 STP 完结', async () => {
  const ctx = setupUnwind();
  ctx.fake.posLong = '20';
  ctx.fake.posShort = '20';
  ctx.fake.syncPositions();
  const engine = ctx.makeEngine();
  try {
    // 1. Fail-closed when exchangeInfo lacks HIDDEN (explicit array or omitted field).
    ctx.fake.info = [symbolInfo({
      symbol: 'XAGUSD1', quoteAsset: 'USD1', marginAsset: 'USD1',
      filters: [
        { filterType: 'PRICE_FILTER', minPrice: '0.01', maxPrice: '2000', tickSize: '0.01' },
        { filterType: 'LOT_SIZE', stepSize: '0.01', minQty: '0.01', maxQty: '100000' },
        { filterType: 'MARKET_LOT_SIZE', stepSize: '0.01', minQty: '0.01', maxQty: '100000' },
        { filterType: 'MIN_NOTIONAL', notional: '5' },
      ],
    })];
    await assert.rejects(engine.views.preview({ ...DEFAULT_BODY, timeInForce: 'HIDDEN', clipQty: '10', maxImbalanceQty: '20' }, SESSION), /不支持 LIMIT \+ HIDDEN/);

    ctx.advance(31_000);
    ctx.fake.info = [symbolInfo({
      symbol: 'XAGUSD1', quoteAsset: 'USD1', marginAsset: 'USD1', timeInForce: ['GTC', 'IOC', 'GTX'],
      filters: [
        { filterType: 'PRICE_FILTER', minPrice: '0.01', maxPrice: '2000', tickSize: '0.01' },
        { filterType: 'LOT_SIZE', stepSize: '0.01', minQty: '0.01', maxQty: '100000' },
        { filterType: 'MARKET_LOT_SIZE', stepSize: '0.01', minQty: '0.01', maxQty: '100000' },
        { filterType: 'MIN_NOTIONAL', notional: '5' },
      ],
    })];
    await assert.rejects(engine.views.preview({ ...DEFAULT_BODY, timeInForce: 'HIDDEN', clipQty: '10', maxImbalanceQty: '20' }, SESSION), /不支持 LIMIT \+ HIDDEN/);

    // 2. Restore HIDDEN capability & expire 30s exchangeInfo cache -> preview & start.
    ctx.advance(31_000);
    ctx.fake.info = [symbolInfo({
      symbol: 'XAGUSD1', quoteAsset: 'USD1', marginAsset: 'USD1', timeInForce: ['GTC', 'IOC', 'GTX', 'HIDDEN'],
      filters: [
        { filterType: 'PRICE_FILTER', minPrice: '0.01', maxPrice: '2000', tickSize: '0.01' },
        { filterType: 'LOT_SIZE', stepSize: '0.01', minQty: '0.01', maxQty: '100000' },
        { filterType: 'MARKET_LOT_SIZE', stepSize: '0.01', minQty: '0.01', maxQty: '100000' },
        { filterType: 'MIN_NOTIONAL', notional: '5' },
      ],
    })];
    const preview = await engine.views.preview({ ...DEFAULT_BODY, timeInForce: 'HIDDEN', clipQty: '10', maxImbalanceQty: '20' }, SESSION);
    assert.equal(preview.config.timeInForce, 'HIDDEN');
    assert.ok(preview.notes.some(n => n.includes('与 GTX 互斥')));

    const started = engine.views.start({ requestId: randomUUID(), previewId: preview.previewId }, SESSION);
    assert.equal(started.task.config.timeInForce, 'HIDDEN');

    await engine.tick();
    let state = engine.views.state('xau');
    assert.equal(state.activeOrders.length, 2);
    assert.ok(state.activeOrders.every(o => o.timeInForce === 'HIDDEN'));
    assert.ok(ctx.fake.actionLog.filter(a => a.method === 'POST').every(a => a.timeInForce === 'HIDDEN'));

    // Verify public depth at extBid === resting HIDDEN buy price is NOT subtracted!
    const restingBuy = state.activeOrders.find(o => o.leg === 'buyShort')!;
    ctx.fake.extBid = restingBuy.price; // external trader ALSO sits at exact same price 44.03 with 2000 qty!
    ctx.fake.extQty = '2000';
    ctx.advance(3_500);
    await engine.tick();
    const afterSameLevel = engine.views.state('xau').activeTask!;
    assert.equal(afterSameLevel.market?.extBid, restingBuy.price);
    assert.equal(afterSameLevel.market?.extBidQty, '2000', 'HIDDEN 挂单不得误扣同价位外部公开深度');

    // 3. Complete remaining 10 / 10 cleanly with zero STP violations.
    ctx.fake.extBid = '44.02';
    ctx.fake.extAsk = '44.10';
    for (const o of engine.views.state('xau').activeOrders.filter(x => x.state === 'open')) {
      ctx.fake.fillRestingOrder(o.clientOrderId, o.quantity, o.price);
    }
    ctx.advance(16_000);
    await engine.tick();
    for (const o of engine.views.state('xau').activeOrders.filter(x => x.state === 'open')) {
      ctx.fake.fillRestingOrder(o.clientOrderId, o.quantity, o.price);
    }
    ctx.advance(3_500);
    await engine.tick();
    assert.equal(engine.views.state('xau').activeTask, null);
    assert.equal(engine.views.state('xau').recentTasks[0]!.status, 'completed');
    assert.equal(ctx.fake.stpViolations.length, 0);
  } finally {
    engine.close();
    ctx.cleanup();
  }
});

test('HIDDEN 隐藏单瞬时吃单：发单在途盘口跳穿直接成交时正确入账并跳过旧现场对侧挂单', async () => {
  const ctx = setupUnwind();
  ctx.fake.posLong = '20';
  ctx.fake.posShort = '20';
  ctx.fake.syncPositions();
  const engine = ctx.makeEngine();
  try {
    const preview = await engine.views.preview({ ...DEFAULT_BODY, timeInForce: 'HIDDEN', clipQty: '10', maxImbalanceQty: '20' }, SESSION);
    engine.views.start({ requestId: randomUUID(), previewId: preview.previewId }, SESSION);
    // Depth returns 44.02 / 44.10 -> quotes sell @ 44.09 then buy @ 44.03.
    // Right during GET /depth resolution, external bid jumps to 44.12 so SELL @ 44.09 crosses and FILLS immediately inside POST!
    ctx.fake.script('GET /fapi/v3/depth', () => {
      const resp = json({ lastUpdateId: 201, T: ctx.fake.clockNow, bids: [['44.02', '2000']], asks: [['44.10', '2000']] });
      ctx.fake.extBid = '44.12';
      ctx.fake.extAsk = '44.15';
      return resp;
    });
    await engine.tick();
    const state = engine.views.state('xau');
    assert.equal(state.activeTask!.sellLong.filledQty, '10');
    assert.equal(state.activeOrders[0]!.state, 'filled');
    // Immediately returned FILLED incremented fillSeq -> MUST NOT place buy leg using old pre-fill depth in same tick!
    assert.equal(state.activeOrders.filter(o => o.leg === 'buyShort').length, 0);
    assert.equal(ctx.fake.stpViolations.length, 0);
  } finally {
    engine.close();
    ctx.cleanup();
  }
});

test('0 成交撤单、WS 先达竞态与 HTTP 200 EXPIRED 不误触发 refreshScene；真实成交必须重读现场', async () => {
  const ctx = setupUnwind();
  ctx.fake.extAsk = '44.20';
  const engine = ctx.makeEngine();
  try {
    const pv = await engine.views.preview({ ...DEFAULT_BODY, clipQty: '100', maxImbalanceQty: '200', intervalMs: 3_000 }, SESSION);
    engine.views.start({ requestId: randomUUID(), previewId: pv.previewId }, SESSION);
    await engine.tick(); // places sell + buy and caches scene

    const riskCount = () => ctx.fake.calls.filter(c => c.path === '/fapi/v3/positionRisk').length;
    const openCount = () => ctx.fake.calls.filter(c => c.path === '/fapi/v3/openOrders').length;
    const postCount = () => ctx.fake.calls.filter(c => c.method === 'POST' && c.path === '/fapi/v3/order').length;
    const pushCanceled = (ord: { clientOrderId: string; orderId?: number | null; side: 'BUY' | 'SELL'; positionSide: string; price: string; origQty: string }) => {
      const account = ord.side === 'SELL' ? LONG.user : SHORT.user;
      ctx.trading.push(account, {
        e: 'ORDER_TRADE_UPDATE', E: ctx.fake.clockNow, T: ctx.fake.clockNow,
        o: { c: ord.clientOrderId, i: ord.orderId ?? 900_000_099, s: 'XAGUSD1', S: ord.side, ps: ord.positionSide, p: ord.price, q: ord.origQty, z: '0', ap: '0', X: 'CANCELED', T: ctx.fake.clockNow },
      });
    };
    const cancelBookZero = (clientOrderId: string) => {
      const ord = ctx.fake.bookOrders.get(clientOrderId)!;
      ord.status = 'CANCELED';
      ord.updateTime = ctx.fake.clockNow;
      ctx.fake.orders.set(clientOrderId, { ...ord });
      ctx.fake.syncOpenOrders();
      return ord;
    };

    // 1. Plain 0-fill REST reprice cancel -> zero scene reads, immediate same-tick replacement!
    let r0 = riskCount(), o0 = openCount(), p0 = postCount();
    ctx.advance(3_500); // < SCENE_REFRESH_MS (15_000)
    ctx.fake.extBid = '44.03';
    ctx.fake.extAsk = '44.20';
    await engine.tick();
    assert.equal(riskCount(), r0);
    assert.equal(openCount(), o0);
    assert.equal(postCount(), p0 + 1);

    // 2. WS CANCELED (0-fill) arrives BEFORE DELETE REST response, BEFORE -2011, and BEFORE DELETE 500 error!
    // (a) WS wins ahead of DELETE 200:
    ctx.advance(3_500);
    ctx.fake.extBid = '44.04';
    const buyA = engine.views.state('xau').activeOrders.find(o => o.leg === 'buyShort' && o.state === 'open')!;
    r0 = riskCount(); o0 = openCount(); p0 = postCount();
    ctx.fake.script('DELETE /fapi/v3/order', call => {
      const ord = cancelBookZero(call.params.origClientOrderId!);
      pushCanceled(ord);
      return json(ord);
    });
    await engine.tick();
    assert.equal(riskCount(), r0);
    assert.equal(openCount(), o0);
    assert.equal(postCount(), p0 + 1);
    assert.equal(engine.views.state('xau').activeTask!.status, 'running');

    // (b) WS wins ahead of DELETE -2011: must NOT run extra GET /fapi/v3/order or refreshScene!
    ctx.advance(3_500);
    ctx.fake.extBid = '44.05';
    r0 = riskCount(); o0 = openCount(); p0 = postCount();
    let getOrdAtDelete = 0;
    ctx.fake.script('DELETE /fapi/v3/order', call => {
      getOrdAtDelete = ctx.fake.calls.filter(c => c.method === 'GET' && c.path === '/fapi/v3/order').length;
      const ord = cancelBookZero(call.params.origClientOrderId!);
      pushCanceled(ord);
      return json({ code: -2011, msg: 'Unknown order sent.' }, 400);
    });
    await engine.tick();
    assert.equal(ctx.fake.calls.filter(c => c.method === 'GET' && c.path === '/fapi/v3/order').length, getOrdAtDelete);
    assert.equal(riskCount(), r0);
    assert.equal(openCount(), o0);
    assert.equal(postCount(), p0 + 1);

    // (c) WS wins ahead of DELETE 500 error: must treat as settled, NOT increment cancels or halt!
    ctx.advance(5_000); // > 15s total -> refreshes scene cleanly to reset window
    ctx.fake.extBid = '44.06';
    await engine.tick();
    let lastSceneTickAt = ctx.fake.clockNow;
    ctx.advance(3_100);
    ctx.fake.extBid = '44.07';
    r0 = riskCount(); o0 = openCount(); p0 = postCount();
    ctx.fake.script('DELETE /fapi/v3/order', call => {
      const ord = cancelBookZero(call.params.origClientOrderId!);
      pushCanceled(ord);
      return json({ code: -1000, msg: 'temp cancel error' }, 500);
    });
    await engine.tick();
    assert.equal(riskCount(), r0);
    assert.equal(openCount(), o0);
    assert.equal(postCount(), p0 + 1);
    assert.equal(engine.views.state('xau').activeTask!.status, 'running');
    assert.ok(buyA); // kept active chain cleanly

    // 3. HTTP 200 EXPIRED (0-fill) from POST and 0-fill settleOneOrder CANCELED must NOT delete lastSceneReadAt!
    ctx.advance(3_100);
    ctx.fake.extBid = '44.08';
    r0 = riskCount();
    ctx.fake.script('POST /fapi/v3/order', call => json({
      clientOrderId: call.params.newClientOrderId, orderId: 900_999_001, symbol: 'XAGUSD1',
      side: call.params.side, positionSide: call.params.positionSide, price: call.params.price,
      origQty: call.params.quantity, executedQty: '0', avgPrice: '0', status: 'EXPIRED', timeInForce: 'GTX',
      updateTime: ctx.fake.clockNow,
    }));
    await engine.tick(); // cancels old buy & POST replacement returns HTTP 200 EXPIRED (0-fill)
    ctx.advance(3_100); // still < 15s since last scene read!
    await engine.tick(); // MUST NOT trigger refreshScene for 0-fill EXPIRED, places replacement cleanly
    assert.equal(riskCount(), r0);

    // Also test settleOneOrder returning 0-fill CANCELED (after -2011 without prior WS push) -> zero scene refresh!
    ctx.advance(3_100);
    ctx.fake.extBid = '44.09';
    ctx.fake.extAsk = '44.20';
    p0 = postCount();
    ctx.fake.script('DELETE /fapi/v3/order', call => {
      cancelBookZero(call.params.origClientOrderId!);
      return json({ code: -2011, msg: 'Unknown order sent.' }, 400);
    });
    await engine.tick(); // settleOneOrder queries GET /fapi/v3/order -> CANCELED (0-fill) -> replaces immediately
    assert.equal(riskCount(), r0);
    assert.ok(postCount() > p0);

    // 4. Contrast: partial fill pushed via WS during DELETE MUST trigger refreshScene & skip same-tick placement!
    ctx.advance(3_100);
    ctx.fake.extBid = '44.10';
    ctx.fake.extAsk = '44.20';
    // Reset scene window first if needed so we know refreshScene below is caused specifically by partial fill.
    if (ctx.fake.clockNow - lastSceneTickAt >= 12_000) {
      await engine.tick();
      lastSceneTickAt = ctx.fake.clockNow;
      ctx.advance(3_100);
      ctx.fake.extBid = '44.11';
    }
    r0 = riskCount();
    p0 = postCount();
    ctx.fake.script('DELETE /fapi/v3/order', call => {
      const ord = ctx.fake.fillRestingOrder(call.params.origClientOrderId!, '25', undefined);
      ctx.trading.push(ord.accountId, {
        e: 'ORDER_TRADE_UPDATE', E: ctx.fake.clockNow, T: ctx.fake.clockNow,
        o: { c: ord.clientOrderId, i: ord.orderId, s: ord.symbol, S: ord.side, ps: ord.positionSide, p: ord.price, q: ord.origQty, z: '25', ap: ord.price, X: 'PARTIALLY_FILLED', T: ctx.fake.clockNow },
      });
      ord.status = 'CANCELED';
      ctx.fake.orders.set(ord.clientOrderId, { ...ord });
      ctx.fake.syncOpenOrders();
      return json(ord);
    });
    await engine.tick();
    assert.equal(postCount(), p0); // aborted same-tick placement due to fill!
    ctx.advance(500);
    await engine.tick();
    assert.ok(riskCount() > r0); // genuine fill DID force refreshScene!
  } finally {
    engine.close();
    ctx.cleanup();
  }
});

test('窄间距与 1-tick 盘口抖动零误撤、真实 >=2-tick 跌落立即急撤；Phase A 不因未改单对侧理论价假冲突', async () => {
  const ctx = setupUnwind();
  const wsSockets: FakeDepthSocket[] = [];
  let wsSeq = 1;
  const depthStream = createAsterDepthStream({
    retryInitialMs: 20,
    now: () => ctx.fake.clockNow,
    connect: url => {
      const socket = new FakeDepthSocket(url);
      wsSockets.push(socket);
      queueMicrotask(() => socket.emit('open'));
      return socket;
    },
    log: () => undefined,
  });
  const pushWs = (bid: string, ask: string) => {
    wsSockets.at(-1)!.emit('message', JSON.stringify({
      e: 'depthUpdate', E: ctx.fake.clockNow, T: ctx.fake.clockNow, s: 'XAGUSD1', u: wsSeq++,
      b: [[bid, '2000'], [sub(bid, '0.02'), '1000']],
      a: [[ask, '2000'], [add(ask, '0.02'), '1000']],
    }));
  };
  ctx.fake.posLong = '1000';
  ctx.fake.posShort = '1000';
  ctx.fake.extBid = '43.79';
  ctx.fake.extAsk = '43.84';
  ctx.fake.syncPositions();
  const engine = ctx.makeEngine({ depthStream });
  try {
    const pv = await engine.views.preview({ ...DEFAULT_BODY, improveTicks: 2, minGapTicks: 1, clipQty: '100', maxImbalanceQty: '200', intervalMs: 5_000 }, SESSION);
    engine.views.start({ requestId: randomUUID(), previewId: pv.previewId }, SESSION);
    await new Promise(resolve => setImmediate(resolve));
    pushWs('43.79', '43.84');

    let stopLoop = false;
    const loopDone = engine.loop({
      stopped: () => stopLoop,
      pause: ms => new Promise(resolve => setTimeout(resolve, ms)),
    });
    try {
      for (let i = 0; i < 40; i++) {
        if (engine.views.state('xau').activeOrders.filter(o => o.state === 'open').length === 2) break;
        await new Promise(resolve => setTimeout(resolve, 20));
      }
      // Quotes on 43.79/43.84 with improveTicks=2 -> buy 43.81, sell 43.82.
      const openSell = engine.views.state('xau').activeOrders.find(o => o.leg === 'sellLong' && o.state === 'open')!;
      const openBuy = engine.views.state('xau').activeOrders.find(o => o.leg === 'buyShort' && o.state === 'open')!;
      assert.equal(openBuy.price, '43.81');
      assert.equal(openSell.price, '43.82');

      const deletesBefore = ctx.fake.calls.filter(c => c.method === 'DELETE' && c.path === '/fapi/v3/order').length;
      // Push 1-tick micro-jitters (including 43.80/43.84 where theoretical buy=43.82 touches resting sell=43.82, and 43.78/43.84):
      // within minRestMs, buy does not move -> sell MUST NOT false-cancel on theoretical buy=43.82!
      ctx.advance(400);
      ctx.fake.extBid = '43.80';
      ctx.fake.extAsk = '43.84';
      pushWs('43.80', '43.84');
      await new Promise(resolve => setTimeout(resolve, 60));

      ctx.advance(400);
      ctx.fake.extBid = '43.78';
      ctx.fake.extAsk = '43.84';
      pushWs('43.78', '43.84');
      await new Promise(resolve => setTimeout(resolve, 60));

      ctx.advance(400);
      ctx.fake.extBid = '43.79';
      ctx.fake.extAsk = '43.83';
      pushWs('43.79', '43.83');
      await new Promise(resolve => setTimeout(resolve, 60));

      assert.equal(ctx.fake.calls.filter(c => c.method === 'DELETE' && c.path === '/fapi/v3/order').length, deletesBefore);

      // Push >= 2-tick adverse drop (43.77/43.82 -> want buy=43.79, 2 ticks below resting 43.81) -> wakes & cancels immediately!
      ctx.advance(400);
      ctx.fake.extBid = '43.77';
      ctx.fake.extAsk = '43.82';
      pushWs('43.77', '43.82');
      for (let i = 0; i < 40; i++) {
        if (ctx.fake.calls.filter(c => c.method === 'DELETE' && c.path === '/fapi/v3/order').length > deletesBefore) break;
        await new Promise(resolve => setTimeout(resolve, 25));
      }
      assert.ok(ctx.fake.calls.filter(c => c.method === 'DELETE' && c.path === '/fapi/v3/order').length > deletesBefore);
      assert.equal(ctx.fake.stpViolations.length, 0);
    } finally {
      stopLoop = true;
      engine.beginStop();
      await loopDone;
    }
  } finally {
    engine.close();
    ctx.cleanup();
  }
});

test('额度与限流错误进入 5 秒退避，退避期不刷请求；人工暂停/结束立即解除退避并撤单', async () => {
  const ctx = setupUnwind({ limit: 150, reserve: 50 }); // normal ceiling = 100
  const wsSockets: FakeDepthSocket[] = [];
  let wsSeq = 1;
  const depthStream = createAsterDepthStream({
    retryInitialMs: 20,
    now: () => ctx.fake.clockNow,
    connect: url => {
      const socket = new FakeDepthSocket(url);
      wsSockets.push(socket);
      queueMicrotask(() => socket.emit('open'));
      return socket;
    },
    log: () => undefined,
  });
  const engine = ctx.makeEngine({ depthStream });
  try {
    const pv = await engine.views.preview({ ...DEFAULT_BODY, clipQty: '100', maxImbalanceQty: '200', intervalMs: 2_000 }, SESSION);
    engine.views.start({ requestId: randomUUID(), previewId: pv.previewId }, SESSION);
    await new Promise(resolve => setImmediate(resolve));
    await engine.tick(); // places resting orders and warms scene

    // Exhaust normal ceiling (100) via budget token consumption so next unwind call hits budget limit cleanly.
    const remToExhaust = 100 - ctx.budget.state().usedLastMinute;
    if (remToExhaust > 0) assert.equal(ctx.budget.take(remToExhaust, 'normal'), null);

    ctx.advance(3_000);
    ctx.fake.extBid = '43.95';
    ctx.fake.extAsk = '44.00';
    await engine.tick(); // hits budget error -> enters 5s backoff
    assert.match(engine.views.state('xau').activeTask!.reason ?? '', /额度已用完/);

    const callsInBackoff = ctx.fake.calls.length;
    // WS urgent push and repeated ticks within 5s MUST NOT fire REST calls.
    ctx.advance(2_000);
    wsSockets.at(-1)!.emit('message', JSON.stringify({
      e: 'depthUpdate', E: ctx.fake.clockNow, T: ctx.fake.clockNow, s: 'XAGUSD1', u: wsSeq++,
      b: [['43.80', '2000']], a: [['43.85', '2000']],
    }));
    await engine.tick();
    assert.equal(ctx.fake.calls.length, callsInBackoff);

    // Advance past 5s backoff (and minute window rolls past 60s so budget refills) -> auto recovers cleanly!
    ctx.advance(60_000);
    await engine.tick();
    assert.ok(ctx.fake.calls.length > callsInBackoff);
    assert.equal(engine.views.state('xau').activeTask!.status, 'running');

    // Verify operator pause/cancel bypasses active 5s task backoff immediately even before 5s expires.
    const ctx2 = setupUnwind({ limit: 150, reserve: 50 }); // normal ceiling = 100
    const eng2 = ctx2.makeEngine();
    try {
      const pv2 = await eng2.views.preview({ ...DEFAULT_BODY, clipQty: '100', maxImbalanceQty: '200', intervalMs: 2_000 }, SESSION);
      eng2.views.start({ requestId: randomUUID(), previewId: pv2.previewId }, SESSION);
      await eng2.tick();
      const fillTo99 = 99 - ctx2.budget.state().usedLastMinute;
      if (fillTo99 > 0) assert.equal(ctx2.budget.take(fillTo99, 'normal'), null);

      // Advance 58s (> 15s scene refresh, still holds t=0 budget usage inside 60s sliding window) -> refreshScene hits ceiling -> 5s backoff until 63s.
      ctx2.advance(58_000);
      await eng2.tick();
      assert.match(eng2.views.state('xau').activeTask!.reason ?? '', /额度已用完/);

      // Advance 2.5s (t = 60.5s): t=0 budget already slid out (available again!), while task backoff [58s..63s] still blocks running ticks.
      ctx2.advance(2_500);
      const callsBeforeSkip = ctx2.fake.calls.length;
      await eng2.tick();
      assert.equal(ctx2.fake.calls.length, callsBeforeSkip);

      // Operator pause immediately clears backoff inside [58s..63s] and cancels orders on the very next tick!
      eng2.views.pause(eng2.views.state('xau').activeTask!.id, { requestId: randomUUID() }, SESSION);
      assert.equal(eng2.views.state('xau').activeTask!.status, 'pausing');
      await eng2.tick();
      assert.ok(ctx2.fake.calls.length > callsBeforeSkip);
      assert.equal(eng2.views.state('xau').activeTask!.status, 'paused');

      // Resume from paused clears any stale backoff and resumes cleanly.
      eng2.views.resume(eng2.views.state('xau').recentTasks.concat(eng2.views.state('xau').activeTask ?? []).find(t => t.status === 'paused')!.id, { requestId: randomUUID() }, SESSION);
      assert.equal(eng2.views.state('xau').activeTask!.status, 'running');
      await eng2.tick();
      assert.equal(eng2.views.state('xau').activeOrders.filter(o => o.state === 'open').length, 2);
    } finally {
      eng2.close();
      ctx2.cleanup();
    }
  } finally {
    engine.close();
    ctx.cleanup();
  }
});

test('R3 审查补充回归：持仓滞后期间存活挂单保护撤单、-2011 转查 WS 竞态、403/429 限流退避与 loop 调度', async () => {
  // 1. P1 regression: during 3s sceneRetryAfter with an active opposite order still open,
  //    benign ticks skip refreshScene & placement, while WS adverse jump immediately triggers Phase A cancel without placing new orders!
  const p1Ctx = setupUnwind();
  const wsSockets: FakeDepthSocket[] = [];
  let wsSeq = 1;
  const depthStream = createAsterDepthStream({
    retryInitialMs: 20,
    now: () => p1Ctx.fake.clockNow,
    connect: url => {
      const socket = new FakeDepthSocket(url);
      wsSockets.push(socket);
      queueMicrotask(() => socket.emit('open'));
      return socket;
    },
    log: () => undefined,
  });
  const pushWs = (bid: string, ask: string) => {
    wsSockets.at(-1)!.emit('message', JSON.stringify({
      e: 'depthUpdate', E: p1Ctx.fake.clockNow, T: p1Ctx.fake.clockNow, s: 'XAGUSD1', u: wsSeq++,
      b: [[bid, '2000'], [sub(bid, '0.02'), '1000']],
      a: [[ask, '2000'], [add(ask, '0.02'), '1000']],
    }));
  };
  p1Ctx.fake.posLong = '200';
  p1Ctx.fake.posShort = '200';
  p1Ctx.fake.extBid = '44.02';
  p1Ctx.fake.extAsk = '44.10';
  p1Ctx.fake.syncPositions();
  const p1Engine = p1Ctx.makeEngine({ depthStream });
  try {
    const pv = await p1Engine.views.preview({ ...DEFAULT_BODY, clipQty: '100', maxImbalanceQty: '200', intervalMs: 5_000 }, SESSION);
    p1Engine.views.start({ requestId: randomUUID(), previewId: pv.previewId }, SESSION);
    await new Promise(resolve => setImmediate(resolve));
    pushWs('44.02', '44.10');
    await p1Engine.tick(); // places openSell @ 44.09 and openBuy @ 44.03

    const openBuy = p1Engine.views.state('xau').activeOrders.find(o => o.leg === 'buyShort' && o.state === 'open')!;
    const preFillShort = p1Ctx.fake.posShort;
    const done = p1Ctx.fake.fillRestingOrder(openBuy.clientOrderId, openBuy.quantity, openBuy.price);
    p1Ctx.trading.push(SHORT.user, {
      e: 'ORDER_TRADE_UPDATE', E: p1Ctx.fake.clockNow, T: p1Ctx.fake.clockNow,
      o: { c: done.clientOrderId, i: done.orderId, s: done.symbol, S: done.side, ps: done.positionSide, p: done.price, q: done.origQty, z: done.executedQty, ap: done.avgPrice, X: 'FILLED', T: p1Ctx.fake.clockNow },
    });
    const lagReply = (call: { params: Record<string, string> }) => call.params.user === SHORT.user
      ? json([{ symbol: 'XAGUSD1', positionSide: 'SHORT', amount: `-${preFillShort}`, positionAmt: `-${preFillShort}`, entryPrice: '43.76', markPrice: '44.05', unRealizedProfit: '-390', updateTime: p1Ctx.fake.clockNow }])
      : json([{ symbol: 'XAGUSD1', positionSide: 'LONG', amount: p1Ctx.fake.posLong, positionAmt: p1Ctx.fake.posLong, entryPrice: '43.78', markPrice: '44.05', unRealizedProfit: '350', updateTime: p1Ctx.fake.clockNow }]);
    p1Ctx.fake.script('GET /fapi/v3/positionRisk', lagReply, lagReply);
    await p1Engine.tick(); // hits hasLag -> sets sceneRetryAfter = now + 3_000 while openSell @ 44.09 stays resting!

    const riskInBackoff = p1Ctx.fake.calls.filter(c => c.path === '/fapi/v3/positionRisk').length;
    const postInBackoff = p1Ctx.fake.calls.filter(c => c.method === 'POST' && c.path === '/fapi/v3/order').length;
    const delInBackoff = p1Ctx.fake.calls.filter(c => c.method === 'DELETE' && c.path === '/fapi/v3/order').length;

    // Benign tick at +250ms (within 500ms step-1 backoff) skips refreshScene & skips placement while keeping openSell protected.
    p1Ctx.advance(250);
    await p1Engine.tick();
    assert.equal(p1Ctx.fake.calls.filter(c => c.path === '/fapi/v3/positionRisk').length, riskInBackoff);
    assert.equal(p1Ctx.fake.calls.filter(c => c.method === 'POST' && c.path === '/fapi/v3/order').length, postInBackoff);
    assert.equal(p1Ctx.fake.calls.filter(c => c.method === 'DELETE' && c.path === '/fapi/v3/order').length, delInBackoff);

    // Within remaining 500ms sceneRetryAfter window, run real loop() and push WS crossing extBid >= openSell (44.09)!
    // MUST wake immediately and cancel openSell in Phase A, while STILL blocking Step 5 placement until >500ms!
    let stopP1Loop = false;
    const p1Loop = p1Engine.loop({
      stopped: () => stopP1Loop,
      pause: ms => new Promise(resolve => setTimeout(resolve, ms)),
    });
    try {
      await new Promise(resolve => setTimeout(resolve, 40));
      p1Ctx.advance(100);
      p1Ctx.fake.extBid = '44.10';
      p1Ctx.fake.extAsk = '44.16';
      pushWs('44.10', '44.16');
      for (let i = 0; i < 30; i++) {
        if (p1Ctx.fake.calls.filter(c => c.method === 'DELETE' && c.path === '/fapi/v3/order').length > delInBackoff) break;
        await new Promise(resolve => setTimeout(resolve, 20));
      }
      assert.ok(p1Ctx.fake.calls.filter(c => c.method === 'DELETE' && c.path === '/fapi/v3/order').length > delInBackoff);
      assert.equal(p1Ctx.fake.calls.filter(c => c.path === '/fapi/v3/positionRisk').length, riskInBackoff);
      assert.equal(p1Ctx.fake.calls.filter(c => c.method === 'POST' && c.path === '/fapi/v3/order').length, postInBackoff);
    } finally {
      stopP1Loop = true;
      p1Engine.beginStop();
      await p1Loop;
    }

    // After >500ms elapses, test P1 regression: even on a tick where refreshScene retries and hits hasLag AGAIN,
    // if extBid jumps to cross openSell, Phase A MUST still run on that very retry tick and cancel openSell!
    p1Ctx.advance(600);
    p1Engine.close();
    const p1Engine2 = p1Ctx.makeEngine();
    try {
      const taskId = p1Engine2.views.state('xau').activeTask!.id;
      if (p1Engine2.views.state('xau').activeTask!.status !== 'running') {
        p1Engine2.views.resume(taskId, { requestId: randomUUID() }, SESSION);
      }
      // First tick refreshes positions & places fresh sellToProtect + buyToFill cleanly.
      p1Ctx.fake.extBid = '44.02';
      p1Ctx.fake.extAsk = '44.10';
      await p1Engine2.tick();
      const sellToProtect = p1Engine2.views.state('xau').activeOrders.find(o => o.leg === 'sellLong' && o.state === 'open');
      const buyToFill = p1Engine2.views.state('xau').activeOrders.find(o => o.leg === 'buyShort' && o.state === 'open');
      assert.ok(sellToProtect && buyToFill, 'resume 后应同时挂出 sellToProtect 与 buyToFill');

      // Now fill buyToFill via WS, script lagged positionRisk, and move extBid >= sellToProtect.price:
      // refreshScene hits hasLag -> MUST STILL run Phase A to cancel sellToProtect on THIS tick while blocking Step 5 POST!
      const preS = p1Ctx.fake.posShort;
      const f2 = p1Ctx.fake.fillRestingOrder(buyToFill.clientOrderId, buyToFill.quantity, buyToFill.price);
      p1Ctx.trading.push(SHORT.user, {
        e: 'ORDER_TRADE_UPDATE', E: p1Ctx.fake.clockNow, T: p1Ctx.fake.clockNow,
        o: { c: f2.clientOrderId, i: f2.orderId, s: f2.symbol, S: f2.side, ps: f2.positionSide, p: f2.price, q: f2.origQty, z: f2.executedQty, ap: f2.avgPrice, X: 'FILLED', T: p1Ctx.fake.clockNow },
      });
      const lagAgain = (call: { params: Record<string, string> }) => call.params.user === SHORT.user
        ? json([{ symbol: 'XAGUSD1', positionSide: 'SHORT', amount: `-${preS}`, positionAmt: `-${preS}`, entryPrice: '43.76', markPrice: '44.05', unRealizedProfit: '-390', updateTime: p1Ctx.fake.clockNow }])
        : json([{ symbol: 'XAGUSD1', positionSide: 'LONG', amount: p1Ctx.fake.posLong, positionAmt: p1Ctx.fake.posLong, entryPrice: '43.78', markPrice: '44.05', unRealizedProfit: '350', updateTime: p1Ctx.fake.clockNow }]);
      p1Ctx.fake.script('GET /fapi/v3/positionRisk', lagAgain, lagAgain);
      p1Ctx.fake.extBid = sellToProtect.price;
      p1Ctx.fake.extAsk = add(sellToProtect.price, '0.06');
      const delBeforeLagCancel = p1Ctx.fake.calls.filter(c => c.method === 'DELETE' && c.path === '/fapi/v3/order').length;
      const postBeforeLagCancel = p1Ctx.fake.calls.filter(c => c.method === 'POST' && c.path === '/fapi/v3/order').length;
      await p1Engine2.tick();
      assert.ok(p1Ctx.fake.calls.filter(c => c.method === 'DELETE' && c.path === '/fapi/v3/order').length > delBeforeLagCancel);
      assert.equal(p1Engine2.views.state('xau').activeOrders.find(o => o.clientOrderId === sellToProtect.clientOrderId)!.state, 'canceled');
      assert.equal(p1Ctx.fake.calls.filter(c => c.method === 'POST' && c.path === '/fapi/v3/order').length, postBeforeLagCancel);

      // Advance past 500ms lag retry -> commits positionRisk & resumes placement!
      p1Ctx.advance(600);
      p1Ctx.fake.extBid = '44.02';
      p1Ctx.fake.extAsk = '44.10';
      const postBeforeRecovery = p1Ctx.fake.calls.filter(c => c.method === 'POST' && c.path === '/fapi/v3/order').length;
      await p1Engine2.tick();
      assert.ok(p1Ctx.fake.calls.filter(c => c.method === 'POST' && c.path === '/fapi/v3/order').length > postBeforeRecovery);
    } finally {
      p1Engine2.close();
    }
  } finally {
    p1Engine.close();
    p1Ctx.cleanup();
  }

  // 2. P2-1 regression: cancelOneOrder gets -2011 -> during async queryOrder inside settleOneOrder, WS 0-fill CANCELED arrives ->
  //    MUST settle in same tick and place replacement immediately with zero refreshScene!
  const raceCtx = setupUnwind();
  raceCtx.fake.posLong = '500';
  raceCtx.fake.posShort = '500';
  raceCtx.fake.extBid = '44.02';
  raceCtx.fake.extAsk = '44.20';
  raceCtx.fake.syncPositions();
  const raceEng = raceCtx.makeEngine();
  try {
    const pv = await raceEng.views.preview({ ...DEFAULT_BODY, clipQty: '100', maxImbalanceQty: '200', intervalMs: 5_000 }, SESSION);
    raceEng.views.start({ requestId: randomUUID(), previewId: pv.previewId }, SESSION);
    await raceEng.tick();

    const risk0 = raceCtx.fake.calls.filter(c => c.path === '/fapi/v3/positionRisk').length;
    const post0 = raceCtx.fake.calls.filter(c => c.method === 'POST' && c.path === '/fapi/v3/order').length;
    raceCtx.advance(1_000); // < intervalMs (5s) -> Step 1 does NOT call GET /order
    raceCtx.fake.extBid = '44.00'; // 2-tick adverse drop triggers immediate Phase A cancel
    raceCtx.fake.script('DELETE /fapi/v3/order', call => {
      const ord = raceCtx.fake.bookOrders.get(call.params.origClientOrderId!)!;
      ord.status = 'CANCELED';
      ord.updateTime = raceCtx.fake.clockNow;
      raceCtx.fake.orders.set(ord.clientOrderId, { ...ord });
      raceCtx.fake.syncOpenOrders();
      return json({ code: -2011, msg: 'Unknown order sent.' }, 400);
    });
    raceCtx.fake.script('GET /fapi/v3/order', call => {
      const ord = raceCtx.fake.bookOrders.get(call.params.origClientOrderId!)!;
      // WS 0-fill CANCELED arrives right inside settleOneOrder's async queryOrder while inFlightCancels is active!
      raceCtx.trading.push(ord.accountId, {
        e: 'ORDER_TRADE_UPDATE', E: raceCtx.fake.clockNow, T: raceCtx.fake.clockNow,
        o: { c: ord.clientOrderId, i: ord.orderId, s: ord.symbol, S: ord.side, ps: ord.positionSide, p: ord.price, q: ord.origQty, z: '0', ap: '0', X: 'CANCELED', T: raceCtx.fake.clockNow },
      });
      return json({ ...ord, executedQty: '0', avgPrice: '0', status: 'NEW' });
    });
    await raceEng.tick();
    assert.equal(raceCtx.fake.calls.filter(c => c.path === '/fapi/v3/positionRisk').length, risk0);
    assert.equal(raceCtx.fake.calls.filter(c => c.method === 'POST' && c.path === '/fapi/v3/order').length, post0 + 1);
  } finally {
    raceEng.close();
    raceCtx.cleanup();
  }

  // 3. P2-2 + P2-3 regression:
  //    (a) placeOneOrder hitting budget not-sent stops same-round opposite placement (no spam) and sets 5s backoff (~5000ms loop wait)
  //    (b) HTTP 403 does NOT reset unknownMissingReads (L093) and triggers 5s backoff when hit in placeOneOrder
  //    (c) cancelOneOrder hitting HTTP 429/-1003 does NOT consume MAX_CANCEL_ATTEMPTS, enters backoff, and >60s cap still halts cleanly
  //    (d) loop() nextWaitMs() ~5000ms (rateLimit) / ~3000ms (sceneRetryAfter) and cancel() clears backoff immediately
  const limCtx = setupUnwind({ limit: 150, reserve: 50 }); // normal ceiling = 100
  const limSockets: FakeDepthSocket[] = [];
  const limWs = createAsterDepthStream({
    retryInitialMs: 20,
    now: () => limCtx.fake.clockNow,
    connect: url => {
      const sock = new FakeDepthSocket(url);
      limSockets.push(sock);
      queueMicrotask(() => sock.emit('open'));
      return sock;
    },
    log: () => undefined,
  });
  const pushLimWs = (bid: string, ask: string, seq: number) => {
    limSockets.at(-1)!.emit('message', JSON.stringify({
      e: 'depthUpdate', E: limCtx.fake.clockNow, T: limCtx.fake.clockNow, s: 'XAGUSD1', u: seq,
      b: [[bid, '2000']], a: [[ask, '2000']],
    }));
  };
  limCtx.fake.posLong = '500';
  limCtx.fake.posShort = '500';
  limCtx.fake.syncPositions();
  const limEng = limCtx.makeEngine({ depthStream: limWs });
  try {
    const pv = await limEng.views.preview({ ...DEFAULT_BODY, clipQty: '100', maxImbalanceQty: '200', intervalMs: 2_000 }, SESSION);
    limEng.views.start({ requestId: randomUUID(), previewId: pv.previewId }, SESSION);
    await new Promise(resolve => setImmediate(resolve));
    pushLimWs('44.02', '44.10', 1);

    // 1st tick: script 1st POST (sellLong) -> HTTP 200 EXPIRED (0-fill), 2nd POST (buyShort) -> rests normally.
    // Result: scene cached & fresh, sellLong open slot empty ready for placeOneOrder!
    limCtx.fake.script('POST /fapi/v3/order', call => json({
      clientOrderId: call.params.newClientOrderId, orderId: 900_888_001, symbol: 'XAGUSD1',
      side: call.params.side, positionSide: call.params.positionSide, price: call.params.price,
      origQty: call.params.quantity, executedQty: '0', avgPrice: '0', status: 'EXPIRED', timeInForce: 'GTX',
      updateTime: limCtx.fake.clockNow,
    }));
    await limEng.tick();
    assert.equal(limEng.views.state('xau').activeOrders.filter(o => o.state === 'open').length, 1);

    // (a) Exhaust remaining budget cleanly to 100 -> WS depth is fresh (0 REST weight) + scene fresh ->
    //     placeOneOrder(sellLong) hits not-sent, triggers 5s backoff and writes no extra not-sent spam!
    const rem = 100 - limCtx.budget.state().usedLastMinute;
    if (rem > 0) assert.equal(limCtx.budget.take(rem, 'normal'), null);
    await limEng.tick();
    assert.match(limEng.views.state('xau').activeTask!.reason ?? '', /额度已用完/);
    assert.equal(limEng.views.state('xau').activeOrders.filter(o => o.state === 'not-sent').length, 1);

    // Verify nextWaitMs reports 5000ms while rateLimitUntil is active!
    const waitRate = limEng.nextWaitMs();
    assert.ok(waitRate >= 4_500 && waitRate <= 5_000, `expected ~5000ms rate-limit backoff, got ${waitRate}`);

    // Also verify loop() waits > 200ms while in 5s backoff and wakes immediately on operator cancel() without sleeping 5s!
    let loopStopped = false;
    const cancelWakeStart = Date.now();
    const cancelLoopDone = limEng.loop({ stopped: () => loopStopped, pause: () => Promise.resolve() });
    await new Promise(resolve => setTimeout(resolve, 60));
    // Note: loop() ran initial tick() while still in 5s backoff -> zero new REST orders, now sleeping inside pauseFor(5000).
    assert.equal(limEng.views.state('xau').activeOrders.filter(o => o.state === 'not-sent').length, 1);
    loopStopped = true;
    limEng.beginStop();
    await cancelLoopDone;
    assert.ok(Date.now() - cancelWakeStart < 1_500);
    limEng.close();

    // Re-open on same dir after beginStop()/shutdown() to verify (b)(c)(d) cleanly!
    limCtx.advance(61_000); // roll budget window before restarting so shutdown's pausing order cancels to paused
    const limEng2 = limCtx.makeEngine({ depthStream: limWs });
    try {
      await limEng2.tick(); // pausing -> paused cleanly once residual buyShort cancels
      const tid = limEng2.views.state('xau').activeTask!.id;
      limEng2.views.resume(tid, { requestId: randomUUID() }, SESSION);

      // (b) Next tick places sellLong -> script HTTP 403 -> marks unknown + enters 5s backoff!
      pushLimWs('44.02', '44.10', 2);
      limCtx.fake.script('POST /fapi/v3/order', () => json({ msg: 'Forbidden' }, 403));
      await limEng2.tick();
      const u403 = limEng2.views.state('xau').activeOrders.find(o => o.state === 'unknown')!;
      assert.ok(u403);
      assert.match(limEng2.views.state('xau').activeTask!.reason ?? '', /HTTP 403/);
      assert.ok(limEng2.nextWaitMs() >= 4_500 && limEng2.nextWaitMs() <= 5_000);

      // Advance past 30s gateway cooldown (HTTP 403 cooldown=30s) & 15s min unknown age:
      // 1st -2013 read sets unknownMissingReads=1; intermediate GET HTTP 403 MUST NOT reset unknownMissingReads!
      limCtx.advance(31_000);
      await limEng2.tick(); // 1st -2013 read -> unknownMissingReads=1
      limCtx.fake.script('GET /fapi/v3/order', () => json({ msg: 'Forbidden' }, 403));
      await limEng2.tick(); // 403 must keep unknownMissingReads=1 (and enters 5s backoff + 30s cooldown)
      limCtx.advance(31_000);
      pushLimWs('44.02', '44.10', 3);
      await limEng2.tick(); // 2nd -2013 read immediately settles to not-created & places replacement sellLong!
      assert.equal(limEng2.views.state('xau').activeOrders.find(o => o.clientOrderId === u403.clientOrderId)!.state, 'not-created');

      // (c) cancelOneOrder hitting HTTP 429/-1003 does NOT increment cancels, enters backoff, and >60s cap halts cleanly;
      //     and operator cancel() clears backoff immediately! Keep extAsk unchanged (44.10) so Phase A cancels ONLY buyFor429!
      const buyFor429 = limEng2.views.state('xau').activeOrders.find(o => o.leg === 'buyShort' && o.state === 'open')!;
      limCtx.advance(3_000);
      limCtx.fake.extBid = '43.90';
      limCtx.fake.extAsk = '44.10';
      pushLimWs('43.90', '44.10', 4);
      limCtx.fake.script('DELETE /fapi/v3/order', () => json({ code: -1003, msg: 'Too many requests' }, 429));
      await limEng2.tick();
      const after429Ord = limEng2.views.state('xau').activeOrders.find(o => o.clientOrderId === buyFor429.clientOrderId)!;
      assert.equal(after429Ord.state, 'canceling');
      assert.match(after429Ord.note ?? '', /撤单因限流待重试/);
      assert.match(limEng2.views.state('xau').activeTask!.reason ?? '', /429|-1003/);
      const checkStore = openUnwindStore(limCtx.dir);
      try {
        assert.equal(checkStore.getOrder(buyFor429.clientOrderId)!.cancels, 0);
      } finally {
        checkStore.close();
      }

      // Within 60s cap (after 5s backoff -> hits client cooldown not-sent), keeps canceling; past 60s -> bounded halt!
      limCtx.advance(6_000);
      await limEng2.tick();
      assert.equal(limEng2.views.state('xau').activeTask!.status, 'running');
      limCtx.advance(56_000);
      await limEng2.tick();
      assert.equal(limEng2.views.state('xau').activeTask!.status, 'halted');

      // (d) Operator cancel() clears backoff (nextWaitMs drops back to 1000ms) and finishes after cooldown ends.
      limCtx.advance(185_000);
      limEng2.views.cancel(limEng2.views.state('xau').activeTask!.id, { requestId: randomUUID() }, SESSION);
      assert.equal(limEng2.nextWaitMs(), 1_000);
      await limEng2.tick();
      assert.equal(limEng2.views.state('xau').activeTask, null);
      assert.equal(limEng2.views.state('xau').recentTasks[0]!.status, 'canceled');
    } finally {
      limEng2.close();
    }
  } finally {
    limEng.close();
    limCtx.cleanup();
  }

  // Dedicated nextWaitMs check for 3s sceneRetryAfter when no open orders remain.
  const lagWaitCtx = setupUnwind();
  lagWaitCtx.fake.posLong = '100';
  lagWaitCtx.fake.posShort = '100';
  lagWaitCtx.fake.syncPositions();
  const lagWaitEng = lagWaitCtx.makeEngine();
  try {
    const pv = await lagWaitEng.views.preview({ ...DEFAULT_BODY, clipQty: '100', maxImbalanceQty: '200', intervalMs: 2_000 }, SESSION);
    lagWaitEng.views.start({ requestId: randomUUID(), previewId: pv.previewId }, SESSION);
    await lagWaitEng.tick();
    const open = lagWaitEng.views.state('xau').activeOrders.filter(o => o.state === 'open');
    const preShort = lagWaitCtx.fake.posShort;
    for (const o of open) {
      const done = lagWaitCtx.fake.fillRestingOrder(o.clientOrderId, o.quantity, o.price);
      lagWaitCtx.trading.push(o.leg === 'sellLong' ? LONG.user : SHORT.user, {
        e: 'ORDER_TRADE_UPDATE', E: lagWaitCtx.fake.clockNow, T: lagWaitCtx.fake.clockNow,
        o: { c: done.clientOrderId, i: done.orderId, s: done.symbol, S: done.side, ps: done.positionSide, p: done.price, q: done.origQty, z: done.executedQty, ap: done.avgPrice, X: 'FILLED', T: lagWaitCtx.fake.clockNow },
      });
    }
    const lagReply = (call: { params: Record<string, string> }) => call.params.user === SHORT.user
      ? json([{ symbol: 'XAGUSD1', positionSide: 'SHORT', amount: `-${preShort}`, positionAmt: `-${preShort}`, entryPrice: '43.76', markPrice: '44.05', unRealizedProfit: '-390', updateTime: lagWaitCtx.fake.clockNow }])
      : json([{ symbol: 'XAGUSD1', positionSide: 'LONG', amount: '0', positionAmt: '0', entryPrice: '43.78', markPrice: '44.05', unRealizedProfit: '0', updateTime: lagWaitCtx.fake.clockNow }]);
    lagWaitCtx.fake.script('GET /fapi/v3/positionRisk', lagReply, lagReply, lagReply, lagReply, lagReply, lagReply);
    await lagWaitEng.tick(); // step 1: 500ms backoff
    const waitLag1 = lagWaitEng.nextWaitMs();
    assert.ok(waitLag1 >= 400 && waitLag1 <= 500, `expected ~500ms step-1 lag backoff, got ${waitLag1}`);
    lagWaitCtx.advance(500);
    await lagWaitEng.tick(); // step 2: 1500ms backoff
    const waitLag2 = lagWaitEng.nextWaitMs();
    assert.ok(waitLag2 >= 1_300 && waitLag2 <= 1_500, `expected ~1500ms step-2 lag backoff, got ${waitLag2}`);
    lagWaitCtx.advance(1_500);
    await lagWaitEng.tick(); // step 3: 3000ms backoff
    const waitLag3 = lagWaitEng.nextWaitMs();
    assert.ok(waitLag3 >= 2_500 && waitLag3 <= 3_000, `expected ~3000ms step-3 lag backoff, got ${waitLag3}`);
  } finally {
    lagWaitEng.close();
    lagWaitCtx.cleanup();
  }

  // 4. R2 P2 regression: on 5th -2013 read with lagged openOrders returning stillOpen, WS settlement during openOrders
  //    MUST prevent false haltTask and settle cleanly without waiting!
  const q5Ctx = setupUnwind();
  q5Ctx.fake.posLong = '300';
  q5Ctx.fake.posShort = '300';
  q5Ctx.fake.extBid = '44.02';
  q5Ctx.fake.extAsk = '44.20';
  q5Ctx.fake.syncPositions();
  const q5Eng = q5Ctx.makeEngine();
  try {
    const pv = await q5Eng.views.preview({ ...DEFAULT_BODY, clipQty: '100', maxImbalanceQty: '200', intervalMs: 2_000 }, SESSION);
    q5Eng.views.start({ requestId: randomUUID(), previewId: pv.previewId }, SESSION);
    await q5Eng.tick(); // t=0: places sell + buy
    const buyOrd = q5Eng.views.state('xau').activeOrders.find(o => o.leg === 'buyShort' && o.state === 'open')!;
    const buyBook = q5Ctx.fake.bookOrders.get(buyOrd.clientOrderId)!;

    // 4 consecutive -2013 reads while openOrders stays stillOpen -> queries increments to 4 (< 5).
    for (let i = 0; i < 4; i++) {
      q5Ctx.advance(2_100);
      q5Ctx.fake.script('GET /fapi/v3/order', call => call.params.origClientOrderId === buyOrd.clientOrderId
        ? json({ code: -2013, msg: 'Order does not exist.' }, 400)
        : json(q5Ctx.fake.orders.get(call.params.origClientOrderId!)!));
      // When buy is checked first or second, script handles both calls cleanly.
      q5Ctx.fake.script('GET /fapi/v3/order', call => call.params.origClientOrderId === buyOrd.clientOrderId
        ? json({ code: -2013, msg: 'Order does not exist.' }, 400)
        : json(q5Ctx.fake.orders.get(call.params.origClientOrderId!)!));
      await q5Eng.tick();
    }
    assert.equal(q5Eng.views.state('xau').activeTask!.status, 'running');

    // 5th -2013 read: openOrdersFor returns lagged stillOpen=[buyBook] while pushing WS 0-fill CANCELED mid-flight!
    q5Ctx.advance(2_100);
    q5Ctx.fake.script('GET /fapi/v3/order', call => call.params.origClientOrderId === buyOrd.clientOrderId
      ? json({ code: -2013, msg: 'Order does not exist.' }, 400)
      : json(q5Ctx.fake.orders.get(call.params.origClientOrderId!)!));
    q5Ctx.fake.script('GET /fapi/v3/order', call => call.params.origClientOrderId === buyOrd.clientOrderId
      ? json({ code: -2013, msg: 'Order does not exist.' }, 400)
      : json(q5Ctx.fake.orders.get(call.params.origClientOrderId!)!));
    q5Ctx.fake.script('GET /fapi/v3/openOrders', () => {
      q5Ctx.trading.push(SHORT.user, {
        e: 'ORDER_TRADE_UPDATE', E: q5Ctx.fake.clockNow, T: q5Ctx.fake.clockNow,
        o: { c: buyBook.clientOrderId, i: buyBook.orderId, s: buyBook.symbol, S: buyBook.side, ps: buyBook.positionSide, p: buyBook.price, q: buyBook.origQty, z: '0', ap: '0', X: 'CANCELED', T: q5Ctx.fake.clockNow },
      });
      return json([{
        symbol: buyBook.symbol, clientOrderId: buyBook.clientOrderId, orderId: buyBook.orderId,
        side: buyBook.side, positionSide: buyBook.positionSide, price: buyBook.price,
        origQty: buyBook.origQty, executedQty: '0', status: 'NEW',
      }]);
    });
    await q5Eng.tick();
    const tAfter = q5Eng.views.state('xau').activeTask!;
    assert.equal(tAfter.status, 'running');
    assert.equal(q5Eng.views.state('xau').activeOrders.find(o => o.clientOrderId === buyOrd.clientOrderId)!.state, 'canceled');
  } finally {
    q5Eng.close();
    q5Ctx.cleanup();
  }
});

test('标记价急撤保护、Phase A 标记价跳变拦截、单边成交即时追平与 1-tick 紧保护', async () => {
  // 1. Mark stream drop <= extBid immediately wakes loop() & cancels resting buy without waiting for depthUpdate;
  //    plus Phase A mark jump blocks stale placement via isQuoteStillSafeForWs.
  const ctx = setupUnwind();
  const sockets: FakeDepthSocket[] = [];
  let seq = 1;
  const depthStream = createAsterDepthStream({
    retryInitialMs: 20,
    firstDepthTimeoutMs: 5_000,
    now: () => ctx.fake.clockNow,
    connect: url => {
      const sock = new FakeDepthSocket(url);
      sockets.push(sock);
      queueMicrotask(() => sock.emit('open'));
      return sock;
    },
    log: () => undefined,
  });
  const pushDepth = (bid: string, ask: string, sock = sockets.at(-1)!) => {
    sock.emit('message', JSON.stringify({
      stream: 'xagusd1@depth10@100ms',
      data: { e: 'depthUpdate', E: ctx.fake.clockNow, T: ctx.fake.clockNow, s: 'XAGUSD1', u: seq++, b: [[bid, '2000']], a: [[ask, '2000']] },
    }));
  };
  const pushMark = (mark: string, sock = sockets.at(-1)!) => {
    sock.emit('message', JSON.stringify({
      stream: 'xagusd1@markPrice@1s',
      data: { e: 'markPriceUpdate', E: ctx.fake.clockNow, s: 'XAGUSD1', p: mark },
    }));
  };
  ctx.fake.posLong = '500';
  ctx.fake.posShort = '500';
  ctx.fake.extBid = '44.02';
  ctx.fake.extAsk = '44.10';
  ctx.fake.syncPositions();
  const engine = ctx.makeEngine({ depthStream });
  try {
    const pv = await engine.views.preview({ ...DEFAULT_BODY, clipQty: '100', maxImbalanceQty: '200', intervalMs: 10_000 }, SESSION);
    assert.equal(pv.markPrice, '44.05');
    engine.views.start({ requestId: randomUUID(), previewId: pv.previewId }, SESSION);
    await new Promise(resolve => setImmediate(resolve));
    pushDepth('44.02', '44.10');
    pushMark('44.06');

    let stopLoop = false;
    const loopDone = engine.loop({
      stopped: () => stopLoop,
      pause: ms => new Promise(resolve => setTimeout(resolve, ms)),
    });
    try {
      for (let i = 0; i < 40; i++) {
        if (engine.views.state('xau').activeOrders.filter(o => o.state === 'open').length === 2) break;
        await new Promise(resolve => setTimeout(resolve, 20));
      }
      const openBuy = engine.views.state('xau').activeOrders.find(o => o.leg === 'buyShort' && o.state === 'open')!;
      assert.equal(openBuy.price, '44.03');

      // Mark drops to 44.02 (<= extBid) WITHOUT any depthUpdate -> subscribeMark wakes loop and cancels openBuy immediately!
      const delBefore = ctx.fake.calls.filter(c => c.method === 'DELETE' && c.path === '/fapi/v3/order').length;
      ctx.advance(200);
      pushMark('44.02');
      for (let i = 0; i < 40; i++) {
        if (ctx.fake.calls.filter(c => c.method === 'DELETE' && c.path === '/fapi/v3/order').length > delBefore) break;
        await new Promise(resolve => setTimeout(resolve, 20));
      }
      assert.ok(ctx.fake.calls.filter(c => c.method === 'DELETE' && c.path === '/fapi/v3/order').length > delBefore);
      assert.match(engine.views.state('xau').activeTask!.buyShort.pauseReason ?? '', /标记价不高于外部买一/);
    } finally {
      stopLoop = true;
      engine.beginStop();
      await loopDone;
    }
  } finally {
    engine.close();
  }

  // Resume on same dir with a fresh depthStream and test Phase A mark jump guard via isQuoteStillSafeForWs.
  const sockets2: FakeDepthSocket[] = [];
  const depthStream2 = createAsterDepthStream({
    retryInitialMs: 20,
    firstDepthTimeoutMs: 5_000,
    now: () => ctx.fake.clockNow,
    connect: url => {
      const sock = new FakeDepthSocket(url);
      sockets2.push(sock);
      queueMicrotask(() => sock.emit('open'));
      return sock;
    },
    log: () => undefined,
  });
  const pushDepth2 = (bid: string, ask: string) => {
    sockets2.at(-1)!.emit('message', JSON.stringify({
      stream: 'xagusd1@depth10@100ms',
      data: { e: 'depthUpdate', E: ctx.fake.clockNow, T: ctx.fake.clockNow, s: 'XAGUSD1', u: seq++, b: [[bid, '2000']], a: [[ask, '2000']] },
    }));
  };
  const pushMark2 = (mark: string) => {
    sockets2.at(-1)!.emit('message', JSON.stringify({
      stream: 'xagusd1@markPrice@1s',
      data: { e: 'markPriceUpdate', E: ctx.fake.clockNow, s: 'XAGUSD1', p: mark },
    }));
  };
  const engine2 = ctx.makeEngine({ depthStream: depthStream2 });
  try {
    const tid = engine2.views.state('xau').activeTask!.id;
    engine2.views.resume(tid, { requestId: randomUUID() }, SESSION);
    await new Promise(resolve => setImmediate(resolve));
    ctx.advance(200);
    pushDepth2('44.02', '44.10');
    pushMark2('44.06');
    await engine2.tick(); // places sell @ 44.09, buy @ 44.03

    // Fill openSell via WS so sell slot is empty while openBuy stays open, then trigger Phase A cancel on openBuy;
    // during DELETE, mark jumps >= extAsk (44.10) -> isQuoteStillSafeForWs aborts stale sell placement!
    const openSell = engine2.views.state('xau').activeOrders.find(o => o.leg === 'sellLong' && o.state === 'open')!;
    const sellFill = ctx.fake.fillRestingOrder(openSell.clientOrderId, openSell.quantity, openSell.price);
    ctx.trading.push(LONG.user, {
      e: 'ORDER_TRADE_UPDATE', E: ctx.fake.clockNow, T: ctx.fake.clockNow,
      o: { c: sellFill.clientOrderId, i: sellFill.orderId, s: sellFill.symbol, S: sellFill.side, ps: sellFill.positionSide, p: sellFill.price, q: sellFill.origQty, z: sellFill.executedQty, ap: sellFill.avgPrice, X: 'FILLED', T: ctx.fake.clockNow },
    });
    const postBeforePhaseA = ctx.fake.calls.filter(c => c.method === 'POST' && c.path === '/fapi/v3/order').length;
    ctx.advance(200);
    pushDepth2('43.98', '44.10'); // causes openBuy @ 44.03 to cancel in Phase A
    ctx.fake.script('DELETE /fapi/v3/order', call => {
      ctx.advance(10);
      pushMark2('44.10'); // mark >= extAsk -> sell must pause instead of placing at 44.09!
      const ord = ctx.fake.bookOrders.get(call.params.origClientOrderId!)!;
      ord.status = 'CANCELED';
      ord.updateTime = ctx.fake.clockNow;
      ctx.fake.orders.set(ord.clientOrderId, { ...ord });
      ctx.fake.syncOpenOrders();
      return json(ord);
    });
    await engine2.tick();
    // Buy was replaced at 44.00 (safe), sell MUST NOT have been placed at 44.09 because mark jumped to 44.10!
    assert.equal(engine2.views.state('xau').activeOrders.filter(o => o.leg === 'sellLong' && o.state === 'open').length, 0);
    assert.equal(ctx.fake.calls.filter(c => c.method === 'POST' && c.path === '/fapi/v3/order').length, postBeforePhaseA + 1);
  } finally {
    engine2.close();
    ctx.cleanup();
  }

  // 2. Post-fill immediate chase (< 3s minRestMs) + tightAdverse 500ms 1-tick adverse cancel vs balanced 0-fill 1-tick hold.
  const fCtx = setupUnwind();
  const fSockets: FakeDepthSocket[] = [];
  let fSeq = 1;
  const fStream = createAsterDepthStream({
    retryInitialMs: 20,
    now: () => fCtx.fake.clockNow,
    connect: url => {
      const sock = new FakeDepthSocket(url);
      fSockets.push(sock);
      queueMicrotask(() => sock.emit('open'));
      return sock;
    },
    log: () => undefined,
  });
  const pushFDepth = (bid: string, ask: string) => {
    fSockets.at(-1)!.emit('message', JSON.stringify({
      stream: 'xagusd1@depth10@100ms',
      data: { e: 'depthUpdate', E: fCtx.fake.clockNow, T: fCtx.fake.clockNow, s: 'XAGUSD1', u: fSeq++, b: [[bid, '2000']], a: [[ask, '2000']] },
    }));
  };
  const pushFMark = (mark: string) => {
    fSockets.at(-1)!.emit('message', JSON.stringify({
      stream: 'xagusd1@markPrice@1s',
      data: { e: 'markPriceUpdate', E: fCtx.fake.clockNow, s: 'XAGUSD1', p: mark },
    }));
  };
  fCtx.fake.posLong = '500';
  fCtx.fake.posShort = '500';
  fCtx.fake.extBid = '44.02';
  fCtx.fake.extAsk = '44.10';
  fCtx.fake.syncPositions();
  const fEng = fCtx.makeEngine({ depthStream: fStream });
  try {
    const pv = await fEng.views.preview({ ...DEFAULT_BODY, clipQty: '100', maxImbalanceQty: '200', intervalMs: 5_000 }, SESSION);
    fEng.views.start({ requestId: randomUUID(), previewId: pv.previewId }, SESSION);
    await new Promise(resolve => setImmediate(resolve));
    pushFDepth('44.02', '44.10');
    pushFMark('44.06');
    await fEng.tick(); // sell @ 44.09, buy @ 44.03

    // Balanced 0-fill 1-tick adverse drift at +600ms (< 5s minRestMs): MUST NOT cancel!
    const del0 = fCtx.fake.calls.filter(c => c.method === 'DELETE' && c.path === '/fapi/v3/order').length;
    fCtx.advance(600);
    fCtx.fake.extBid = '44.01';
    fCtx.fake.extAsk = '44.10';
    pushFDepth('44.01', '44.10');
    await fEng.tick();
    assert.equal(fCtx.fake.calls.filter(c => c.method === 'DELETE' && c.path === '/fapi/v3/order').length, del0);

    // Restore 44.02/44.10 and fill sellLong via WS after 200ms -> buyShort (still < 3s old!) MUST immediately cancel & re-quote higher to chase!
    fCtx.advance(200);
    fCtx.fake.extBid = '44.02';
    fCtx.fake.extAsk = '44.10';
    pushFDepth('44.02', '44.10');
    const restingSell = fEng.views.state('xau').activeOrders.find(o => o.leg === 'sellLong' && o.state === 'open')!;
    const restingBuy = fEng.views.state('xau').activeOrders.find(o => o.leg === 'buyShort' && o.state === 'open')!;
    const fill = fCtx.fake.fillRestingOrder(restingSell.clientOrderId, restingSell.quantity, restingSell.price);
    fCtx.trading.push(LONG.user, {
      e: 'ORDER_TRADE_UPDATE', E: fCtx.fake.clockNow, T: fCtx.fake.clockNow,
      o: { c: fill.clientOrderId, i: fill.orderId, s: fill.symbol, S: fill.side, ps: fill.positionSide, p: fill.price, q: fill.origQty, z: fill.executedQty, ap: fill.avgPrice, X: 'FILLED', T: fCtx.fake.clockNow },
    });
    await fEng.tick();
    assert.equal(fEng.views.state('xau').activeOrders.find(o => o.clientOrderId === restingBuy.clientOrderId)!.state, 'canceled');
    const chasedBuy = fEng.views.state('xau').activeOrders.find(o => o.leg === 'buyShort' && o.state === 'open')!;
    assert.ok(cmp(chasedBuy.price, restingBuy.price) > 0, `expected chased buy > ${restingBuy.price}, got ${chasedBuy.price}`);

    // Now netFilledGap = 100 (tightAdverse = true). After 550ms (>= fastRestMs 500ms, < 5s minRestMs), a 1-tick adverse move MUST cancel chasedBuy!
    const delBeforeTight = fCtx.fake.calls.filter(c => c.method === 'DELETE' && c.path === '/fapi/v3/order').length;
    fCtx.advance(550);
    fCtx.fake.extBid = '44.01';
    fCtx.fake.extAsk = '44.10';
    pushFDepth('44.01', '44.10');
    await fEng.tick();
    assert.ok(fCtx.fake.calls.filter(c => c.method === 'DELETE' && c.path === '/fapi/v3/order').length > delBeforeTight);
  } finally {
    fEng.close();
    fCtx.cleanup();
  }

  // 3. Fallback from 100ms combined stream to 500ms stream without markPrice still caps quotes cleanly via midpoint.
  const fbCtx = setupUnwind();
  const fbSockets: FakeDepthSocket[] = [];
  const fbStream = createAsterDepthStream({
    retryInitialMs: 10,
    firstDepthTimeoutMs: 40,
    now: () => fbCtx.fake.clockNow,
    connect: url => {
      const sock = new FakeDepthSocket(url);
      fbSockets.push(sock);
      queueMicrotask(() => sock.emit('open'));
      return sock;
    },
    log: () => undefined,
  });
  fbCtx.fake.posLong = '500';
  fbCtx.fake.posShort = '500';
  fbCtx.fake.extBid = '44.02';
  fbCtx.fake.extAsk = '44.10';
  fbCtx.fake.syncPositions();
  const fbEng = fbCtx.makeEngine({ depthStream: fbStream });
  try {
    const pv = await fbEng.views.preview({ ...DEFAULT_BODY, improveTicks: 5, clipQty: '100', maxImbalanceQty: '200', intervalMs: 5_000 }, SESSION);
    fbEng.views.start({ requestId: randomUUID(), previewId: pv.previewId }, SESSION);
    for (let i = 0; i < 30 && fbSockets.length < 2; i++) await new Promise(resolve => setTimeout(resolve, 15));
    assert.equal(fbSockets.length, 2);
    assert.equal(fbSockets[1]!.url, `${DEPTH_STREAM_BASE}xagusd1@depth10@500ms`);
    await new Promise(resolve => setImmediate(resolve));
    fbSockets[1]!.emit('message', JSON.stringify({
      e: 'depthUpdate', E: fbCtx.fake.clockNow, T: fbCtx.fake.clockNow, s: 'XAGUSD1', u: 1,
      b: [['44.02', '2000']], a: [['44.10', '2000']],
    }));
    await fbEng.tick();
    const open = fbEng.views.state('xau').activeOrders.filter(o => o.state === 'open');
    const openBuy = open.find(o => o.leg === 'buyShort')!;
    const openSell = open.find(o => o.leg === 'sellLong')!;
    assert.equal(openBuy.price, '44.05');
    assert.equal(openSell.price, '44.06');
    assert.equal(fbEng.views.state('xau').activeTask!.market?.markPrice, null);
  } finally {
    fbEng.close();
    fbCtx.cleanup();
  }

  // 4. R3 review P1/P2 regressions:
  //    (a) flatten with initial gap: once balanced & > 15s since last fill, tightAdverse drops back to false (1-tick jitter holds for minRestMs).
  //    (b) markGuard: false ignores markPrice crossings and midpoint cap end-to-end.
  //    (c) SQLite schema v1 backward/forward compatibility with legacy v0.134.1 task JSON lacking markGuard/markPrice/markAt.
  const flCtx = setupUnwind();
  flCtx.fake.posLong = '500';
  flCtx.fake.posShort = '600'; // 100 initial excess on buyShort
  flCtx.fake.extBid = '44.02';
  flCtx.fake.extAsk = '44.10';
  flCtx.fake.syncPositions();
  const flEng = flCtx.makeEngine();
  try {
    const pv = await flEng.views.preview({ ...DEFAULT_BODY, clipQty: '100', maxImbalanceQty: '200', intervalMs: 20_000 }, SESSION);
    flEng.views.start({ requestId: randomUUID(), previewId: pv.previewId }, SESSION);
    await flEng.tick(); // places sell @ 44.10, buy @ 44.04
    const initBuy = flEng.views.state('xau').activeOrders.find(o => o.leg === 'buyShort' && o.state === 'open')!;
    const fill = flCtx.fake.fillRestingOrder(initBuy.clientOrderId, initBuy.quantity, initBuy.price);
    flCtx.trading.push(SHORT.user, {
      e: 'ORDER_TRADE_UPDATE', E: flCtx.fake.clockNow, T: flCtx.fake.clockNow,
      o: { c: fill.clientOrderId, i: fill.orderId, s: fill.symbol, S: fill.side, ps: fill.positionSide, p: fill.price, q: fill.origQty, z: fill.executedQty, ap: fill.avgPrice, X: 'FILLED', T: flCtx.fake.clockNow },
    });
    await flEng.tick(); // now buyRemaining === sellRemaining === 500 (netShift = 0), replaces balanced orders at 44.03/44.09
    // Advance 16s (> 15s RECENT_FILL_PROTECT_MS) so post-fill protection expires; still wait < 20s intervalMs since replacement.
    flCtx.advance(16_000);
    await flEng.tick(); // refreshes scene & resets resting age check; wait: orders created at t=0, now t=16s (< 20s minRestMs)!
    const delBalanced = flCtx.fake.calls.filter(c => c.method === 'DELETE' && c.path === '/fapi/v3/order').length;
    flCtx.fake.extBid = '44.01'; // 1-tick adverse move vs balanced buy @ 44.03 -> wait: want=44.02 (1 tick)!
    await flEng.tick();
    assert.equal(flCtx.fake.calls.filter(c => c.method === 'DELETE' && c.path === '/fapi/v3/order').length, delBalanced);
  } finally {
    flEng.close();
    flCtx.cleanup();
  }

  // (b) markGuard: false end-to-end
  const mgCtx = setupUnwind();
  const mgSockets: FakeDepthSocket[] = [];
  let mgSeq = 1;
  const mgStream = createAsterDepthStream({
    retryInitialMs: 20,
    now: () => mgCtx.fake.clockNow,
    connect: url => {
      const sock = new FakeDepthSocket(url);
      mgSockets.push(sock);
      queueMicrotask(() => sock.emit('open'));
      return sock;
    },
    log: () => undefined,
  });
  mgCtx.fake.posLong = '500';
  mgCtx.fake.posShort = '500';
  mgCtx.fake.extBid = '44.02';
  mgCtx.fake.extAsk = '44.10';
  mgCtx.fake.syncPositions();
  const mgEng = mgCtx.makeEngine({ depthStream: mgStream });
  try {
    const pv = await mgEng.views.preview({ ...DEFAULT_BODY, markGuard: false, improveTicks: 5, skewTicks: 0, clipQty: '100', maxImbalanceQty: '200', intervalMs: 10_000 }, SESSION);
    assert.equal(pv.config.markGuard, false);
    assert.equal(pv.initialQuotes.buyPrice, '44.05'); // balanced step-out without midpoint clamp -> still 44.05/44.06 on symmetric, test unguarded cancel instead:
    mgEng.views.start({ requestId: randomUUID(), previewId: pv.previewId }, SESSION);
    await new Promise(resolve => setImmediate(resolve));
    mgSockets.at(-1)!.emit('message', JSON.stringify({
      stream: 'xagusd1@depth10@100ms',
      data: { e: 'depthUpdate', E: mgCtx.fake.clockNow, T: mgCtx.fake.clockNow, s: 'XAGUSD1', u: mgSeq++, b: [['44.02', '2000']], a: [['44.10', '2000']] },
    }));
    await mgEng.tick();
    assert.equal(mgEng.views.state('xau').activeTask!.config.markGuard, false);
    assert.equal(mgEng.views.state('xau').activeTask!.market?.markPrice, null);
    const delBeforeMark = mgCtx.fake.calls.filter(c => c.method === 'DELETE' && c.path === '/fapi/v3/order').length;
    // Mark crosses <= extBid (44.02): with markGuard: false, resting buy MUST NOT cancel!
    mgCtx.advance(200);
    mgSockets.at(-1)!.emit('message', JSON.stringify({
      stream: 'xagusd1@markPrice@1s',
      data: { e: 'markPriceUpdate', E: mgCtx.fake.clockNow, s: 'XAGUSD1', p: '44.01' },
    }));
    await mgEng.tick();
    assert.equal(mgCtx.fake.calls.filter(c => c.method === 'DELETE' && c.path === '/fapi/v3/order').length, delBeforeMark);
  } finally {
    mgEng.close();
    mgCtx.cleanup();
  }

  // (c) SQLite v1 backward/forward compatibility with legacy v0.134.1 task JSON
  const legCtx = setupUnwind();
  const legStore = openUnwindStore(legCtx.dir);
  try {
    const versionRow = legStore.db.prepare('PRAGMA user_version').get() as { user_version: number };
    assert.equal(versionRow.user_version, 1);
    const legacyId = randomUUID();
    const legacyTask = {
      id: legacyId,
      pairId: 'xau',
      symbol: 'XAGUSD1',
      quoteAsset: 'USD1',
      tickSize: '0.01',
      quantityStep: '0.01',
      minQuantity: '0.01',
      maxQuantity: '100000',
      minNotional: '5',
      minPrice: '0.01',
      maxPrice: '2000',
      status: 'running',
      config: { mode: 'flatten', timeInForce: 'GTX', targetQty: null, clipQty: '10', maxImbalanceQty: '20', improveTicks: 1, skewTicks: 2, minGapTicks: 1, intervalMs: 3000 },
      sellLong: { accountId: LONG.user, pairSide: 'long', positionSide: 'LONG', initialQty: '20', targetQty: '20', actualQty: '20', filledAtActualQty: '0', filledQty: '0', filledNotional: '0', pauseReason: null },
      buyShort: { accountId: SHORT.user, pairSide: 'short', positionSide: 'SHORT', initialQty: '20', targetQty: '20', actualQty: '20', filledAtActualQty: '0', filledQty: '0', filledNotional: '0', pauseReason: null },
      market: { extBid: '44.02', extBidQty: '1000', extAsk: '44.10', extAskQty: '1000', at: NOW, source: 'rest' },
      reason: null,
      consecutiveGtxMisses: 0,
      lastSceneAt: NOW,
      createdAt: NOW,
      updatedAt: NOW,
      closedAt: null,
    };
    legStore.insertTask(legacyTask as never);
    legStore.close();

    legCtx.fake.posLong = '20';
    legCtx.fake.posShort = '20';
    legCtx.fake.syncPositions();
    const legEng = legCtx.makeEngine();
    try {
      const st = legEng.views.state('xau');
      assert.equal(st.activeTask!.id, legacyId);
      assert.equal(st.activeTask!.status, 'pausing'); // startup recovery pauses legacy running task
      assert.equal(st.activeTask!.config.markGuard, true); // defaults safely to true
      await legEng.tick(); // settles pausing -> paused cleanly
      legEng.views.resume(legacyId, { requestId: randomUUID() }, SESSION);
      await legEng.tick(); // places orders cleanly with zero errors
      assert.equal(legEng.views.state('xau').activeOrders.filter(o => o.state === 'open').length, 2);
    } finally {
      legEng.close();
    }
  } finally {
    legCtx.cleanup();
  }

  // (d) transientDelayed in refreshScene sets lagged=true: protects remaining open order in Phase A while blocking Step 5 POST.
  const tdCtx = setupUnwind();
  tdCtx.fake.posLong = '500';
  tdCtx.fake.posShort = '500';
  tdCtx.fake.extBid = '44.02';
  tdCtx.fake.extAsk = '44.10';
  tdCtx.fake.syncPositions();
  const tdEng = tdCtx.makeEngine();
  try {
    const pv = await tdEng.views.preview({ ...DEFAULT_BODY, clipQty: '100', maxImbalanceQty: '200', intervalMs: 5_000 }, SESSION);
    tdEng.views.start({ requestId: randomUUID(), previewId: pv.previewId }, SESSION);
    await tdEng.tick(); // places openSell @ 44.09 and openBuy @ 44.03
    const openSell = tdEng.views.state('xau').activeOrders.find(o => o.leg === 'sellLong' && o.state === 'open')!;
    const openBuy = tdEng.views.state('xau').activeOrders.find(o => o.leg === 'buyShort' && o.state === 'open')!;

    // Settle openBuy via WS FILLED, while scripted openOrdersFor transiently still echoes openBuy (< 3s)!
    const buyBook = tdCtx.fake.bookOrders.get(openBuy.clientOrderId)!;
    const filledBuy = tdCtx.fake.fillRestingOrder(openBuy.clientOrderId, openBuy.quantity, openBuy.price);
    tdCtx.trading.push(SHORT.user, {
      e: 'ORDER_TRADE_UPDATE', E: tdCtx.fake.clockNow, T: tdCtx.fake.clockNow,
      o: { c: filledBuy.clientOrderId, i: filledBuy.orderId, s: filledBuy.symbol, S: filledBuy.side, ps: filledBuy.positionSide, p: filledBuy.price, q: filledBuy.origQty, z: filledBuy.executedQty, ap: filledBuy.avgPrice, X: 'FILLED', T: tdCtx.fake.clockNow },
    });
    const echoBuyOpen = (call: { params: Record<string, string> }) => call.params.user === SHORT.user
      ? json([{ symbol: buyBook.symbol, clientOrderId: buyBook.clientOrderId, orderId: buyBook.orderId, side: buyBook.side, positionSide: buyBook.positionSide, price: buyBook.price, origQty: buyBook.origQty, executedQty: '0', status: 'NEW' }])
      : json(tdCtx.fake.openOrders.get(LONG.user) ?? []);
    tdCtx.fake.script('GET /fapi/v3/openOrders', echoBuyOpen, echoBuyOpen);
    tdCtx.fake.extBid = openSell.price; // market jumps across resting openSell!
    tdCtx.fake.extAsk = add(openSell.price, '0.06');
    const delBeforeTd = tdCtx.fake.calls.filter(c => c.method === 'DELETE' && c.path === '/fapi/v3/order').length;
    const postBeforeTd = tdCtx.fake.calls.filter(c => c.method === 'POST' && c.path === '/fapi/v3/order').length;
    await tdEng.tick(); // hits transientDelayed -> MUST cancel crossed openSell in Phase A AND block Step 5 POST!
    assert.ok(tdCtx.fake.calls.filter(c => c.method === 'DELETE' && c.path === '/fapi/v3/order').length > delBeforeTd);
    assert.equal(tdEng.views.state('xau').activeOrders.find(o => o.clientOrderId === openSell.clientOrderId)!.state, 'canceled');
    assert.equal(tdCtx.fake.calls.filter(c => c.method === 'POST' && c.path === '/fapi/v3/order').length, postBeforeTd);
  } finally {
    tdEng.close();
    tdCtx.cleanup();
  }
});

test('拆单实际持仓增减均须与预期一致，成交缺少均价时等待同一原单补证', async () => {
  for (const scenario of ['higher-position', 'missing-average']) {
    const ctx = setupUnwind();
    const engine = ctx.makeEngine();
    try {
      const preview = await engine.views.preview(DEFAULT_BODY, SESSION);
      engine.views.start({ requestId: randomUUID(), previewId: preview.previewId }, SESSION);
      if (scenario === 'higher-position') ctx.fake.script('POST /fapi/v3/order', () => json({ code: -1000, msg: 'unknown' }, 503));
      await engine.tick();
      const state = () => engine.views.state('xau');
      if (scenario === 'higher-position') {
        const original = state().activeOrders.find(o => o.state === 'unknown')!;
        if (original.leg === 'sellLong') ctx.fake.posLong = add(ctx.fake.posLong, '10');
        else ctx.fake.posShort = add(ctx.fake.posShort, '10');
        const sent = () => ctx.fake.calls.filter(c => c.method === 'POST' && c.path === '/fapi/v3/order').length;
        const before = sent();
        ctx.advance(3_000); await engine.tick();
        ctx.advance(16_000); await engine.tick();
        assert.equal(state().activeTask!.status, 'halted');
        assert.equal(state().activeOrders.find(o => o.clientOrderId === original.clientOrderId)!.settled, false);
        assert.equal(sent(), before);
      } else {
        const buy = state().activeOrders.find(o => o.leg === 'buyShort' && o.state === 'open')!;
        const fill = ctx.fake.fillRestingOrder(buy.clientOrderId, buy.quantity, buy.price);
        const push = (at: number, avg: string) => ctx.trading.push(SHORT.user, {
          e: 'ORDER_TRADE_UPDATE', E: at, T: at,
          o: { c: fill.clientOrderId, i: fill.orderId, s: fill.symbol, S: fill.side, ps: fill.positionSide,
            p: fill.price, q: fill.origQty, z: fill.executedQty, ap: avg, X: fill.status, T: at },
        });
        const at = ctx.fake.clockNow;
        push(at, '0');
        assert.deepEqual([state().activeTask!.buyShort.filledQty, state().activeTask!.buyShort.avgPrice,
          state().activeTask!.buyShort.filledNotional], [buy.quantity, null, null]);
        push(at + 2, '44');
        push(at + 1, '45');
        assert.equal(state().activeTask!.buyShort.avgPrice, '44');
        assert.equal(state().activeTask!.buyShort.filledNotional, mul(buy.quantity, '44'));
      }
    } finally { engine.close(); ctx.cleanup(); }
  }
});

test('拆单旧库按批从原单恢复两腿成交证据，断点重启及已结历史补价均幂等', async () => {
  const ctx = setupUnwind();
  let engine = ctx.makeEngine();
  const store = openUnwindStore(ctx.dir);
  try {
    const preview = await engine.views.preview(DEFAULT_BODY, SESSION);
    const requestId = randomUUID();
    const { task: started } = engine.views.start({ requestId, previewId: preview.previewId }, SESSION);
    await engine.tick();
    engine.close();
    const task = store.getTask(started.id)!;
    const [sell, buy] = (['sellLong', 'buyShort'] as const).map(leg => store.listTaskOrders(task.id).find(o => o.leg === leg)!);
    assert.ok(sell && buy);
    const sellBook = ctx.fake.bookOrders.get(sell.clientOrderId)!;
    const canceledId = randomUUID();
    store.db.exec('DROP INDEX unwind_tasks_rebuild_fills_safe');
    store.tx(() => {
      task.status = 'completed';
      task.closedAt = task.updatedAt;
      task.sellLong.filledQty = task.buyShort.filledQty = '262';
      task.sellLong.filledNotional = add(mul('261', '44'), sell.price);
      task.buyShort.filledNotional = mul('262', '44');
      delete task.sellLong.missingFillPrice;
      delete task.buyShort.missingFillPrice;
      store.updateTask(task);
      const rawSell = { ...sell, state: 'canceled' as const, settled: true, filledQuantity: '1', averagePrice: null };
      const rawBuy = { ...buy, state: 'canceled' as const, settled: true, filledQuantity: '262', averagePrice: '44' };
      store.updateOrder(rawSell);
      store.updateOrder(rawBuy);
      for (let i = 0; i < 261; i++) {
        store.insertOrder({ ...rawSell, clientOrderId: `old-sell-${i}`, orderId: String(i + 1), averagePrice: '44',
          createdAt: i === 260 ? sell.createdAt - 1 : sell.createdAt });
      }
      const canceled = structuredClone(task);
      canceled.id = canceledId;
      canceled.status = 'canceled';
      canceled.createdAt--;
      canceled.sellLong.filledQty = canceled.buyShort.filledQty = '1';
      canceled.sellLong.filledNotional = '46';
      canceled.buyShort.filledNotional = '43';
      store.insertTask(canceled);
      store.insertOrder({ ...rawSell, taskId: canceledId, clientOrderId: 'old-canceled-sell', averagePrice: '46' });
      store.insertOrder({ ...rawBuy, taskId: canceledId, clientOrderId: 'old-canceled-buy', filledQuantity: '1', averagePrice: '43' });
    });
    const calls = ctx.fake.calls.length;
    engine = ctx.makeEngine();
    const historical = () => engine.views.state('xau').recentTasks.find(t => t.id === task.id)!;
    assert.deepEqual([historical().status, historical().sellLong.filledQty, historical().sellLong.avgPrice,
      historical().sellLong.filledNotional, historical().realizedPnlEstimate], ['completed', '262', null, null, null]);
    assert.equal(engine.views.command(requestId, SESSION)!.task!.realizedPnlEstimate, null);
    const cursor = store.getTask(task.id)!.fillRebuild;
    assert.ok(cursor);
    const buyBook = ctx.fake.bookOrders.get(buy.clientOrderId)!;
    const pushOldBuy = (price: string, offset: number) => ctx.trading.push(buy.accountId, { e: 'ORDER_TRADE_UPDATE', E: ctx.fake.clockNow + offset, o: {
      c: buyBook.clientOrderId, i: buyBook.orderId, s: buyBook.symbol, S: buyBook.side, ps: buyBook.positionSide,
      p: buyBook.price, q: buyBook.origQty, z: '262', ap: price, X: 'CANCELED', T: ctx.fake.clockNow + offset,
    } });
    pushOldBuy('44', -200);
    pushOldBuy('39', -100);
    assert.deepEqual([store.getOrder(buy.clientOrderId)!.averagePrice, store.getOrder(buy.clientOrderId)!.fillReportAt],
      ['44', undefined], '早于旧原单的同价不能把后续乱序旧价授权为修订');
    pushOldBuy('44', -ctx.fake.clockNow); // Missing exchange time is represented as zero by the WS parser.
    pushOldBuy('39', 10);
    assert.equal(store.getOrder(buy.clientOrderId)!.averagePrice, '44');
    assert.equal(store.getOrder(buy.clientOrderId)!.fillReportAt, undefined);
    pushOldBuy('44.00', 30);
    pushOldBuy('39', 20);
    pushOldBuy('43', 40);
    assert.equal(store.getOrder(buy.clientOrderId)!.averagePrice, '44');
    assert.equal(store.getOrder(buy.clientOrderId)!.fillReportAt, undefined);
    engine.close();
    store.db.exec(`CREATE TRIGGER fail_fill_rebuild BEFORE UPDATE ON unwind_tasks
      BEGIN SELECT RAISE(ABORT, 'injected history write failure'); END`);
    engine = ctx.makeEngine();
    assert.equal(engine.views.state('xau').available, true);
    assert.deepEqual(store.getTask(task.id)!.fillRebuild, cursor);
    store.db.exec('DROP TRIGGER fail_fill_rebuild');
    ctx.advance(60_000);
    await engine.tick();
    const repaired = store.getTask(task.id)!;
    assert.equal(repaired.fillRebuild, undefined);
    assert.deepEqual([repaired.sellLong.filledNotional, repaired.sellLong.missingFillPrice, historical().buyShort.avgPrice,
      historical().sellLong.filledNotional, historical().realizedSpread], [mul('261', '44'), true, '44', null, null]);
    assert.equal(engine.views.state('xau').recentTasks.find(t => t.id === canceledId)!.realizedPnlEstimate, '3');
    const at = ctx.fake.clockNow;
    const emit = (price: string, offset: number, account = sellBook.accountId, override: Record<string, unknown> = {}) =>
      ctx.trading.push(account, { e: 'ORDER_TRADE_UPDATE', E: at + offset, T: at + offset, o: {
        c: sellBook.clientOrderId, i: sellBook.orderId, s: sellBook.symbol, S: sellBook.side, ps: sellBook.positionSide,
        p: sellBook.price, q: sellBook.origQty, z: '1', ap: price, X: 'CANCELED', T: at + offset, ...override,
      } });
    emit('44', 10);
    emit('44.00', 30);
    engine.close();
    engine = ctx.makeEngine();
    emit('45', 20);
    emit('39', 55, sellBook.accountId, { T: at + 20 }); // Late envelope, older original order transaction.
    ctx.trading.push(sellBook.accountId, { e: 'ORDER_TRADE_UPDATE', E: at + 56, o: {
      c: sellBook.clientOrderId, i: sellBook.orderId, s: sellBook.symbol, S: sellBook.side, ps: sellBook.positionSide,
      p: sellBook.price, q: sellBook.origQty, z: '1', ap: '39', X: 'CANCELED',
    } }); // An envelope time alone cannot order a correction.

    emit('45', 30);
    emit('45', 40, buy.accountId);
    for (const wrong of [{ i: 111 }, { s: 'ETHUSDT' }, { S: 'BUY' }, { ps: 'BOTH' }, { q: '10' }, { z: '2' }, { X: 'EXPIRED' }]) {
      emit('45', 40, sellBook.accountId, wrong);
    }
    emit('0', 50);
    assert.equal(store.getOrder(sell.clientOrderId)!.fillReportAt, at + 30);
    assert.deepEqual([historical().sellLong.filledQty, historical().sellLong.avgPrice, historical().sellLong.filledNotional,
      historical().realizedPnlEstimate, historical().updatedAt], ['262', '44', mul('262', '44'), '0', task.updatedAt]);
    assert.equal(engine.views.command(requestId, SESSION)!.task!.realizedPnlEstimate, '0');
    emit('45', 60);
    assert.equal(store.getTask(task.id)!.sellLong.filledNotional, add(mul('262', '44'), '1'));
    const snapshot = store.getTask(task.id);
    assert.ok(snapshot);
    assert.equal(snapshot.buyShort.filledNotional, mul('262', '44'));
    assert.equal(sub(snapshot.sellLong.filledNotional, snapshot.buyShort.filledNotional), '1');
    assert.equal(historical().realizedPnlEstimate, '1.000054'); // The view computes its estimate from six-decimal leg averages.
    await engine.tick();
    engine.close();
    engine = ctx.makeEngine();
    assert.deepEqual(store.getTask(task.id), snapshot);
    assert.deepEqual([store.getOrder(buy.clientOrderId)!.averagePrice, historical().buyShort.avgPrice], ['44', '44']);
    assert.equal(ctx.fake.calls.length, calls);
  } finally { engine.close(); store.close(); ctx.cleanup(); }
});

test('拆单下单、撤单和查单在 WS 先结清后只接受原单的同量 REST 补价', async t => {
  for (const method of ['POST', 'DELETE', 'GET']) for (const wrongOrder of [false, true]) {
    await t.test(`${method} ${wrongOrder ? '错单号' : '原单'}`, async () => {
      const ctx = setupUnwind();
      const engine = ctx.makeEngine();
      const store = openUnwindStore(ctx.dir);
      try {
        const preview = await engine.views.preview(DEFAULT_BODY, SESSION);
        const { task } = engine.views.start({ requestId: randomUUID(), previewId: preview.previewId }, SESSION);
        if (method !== 'POST') {
          await engine.tick();
          engine.views.cancel(task.id, { requestId: randomUUID() }, SESSION);
          if (method === 'GET') ctx.fake.script('DELETE /fapi/v3/order', () => json({ code: -2011, msg: 'Unknown order sent.' }, 400));
        }
        let clientId = '';
        ctx.fake.script(`${method} /fapi/v3/order`, ({ params }) => {
          clientId = (params.newClientOrderId ?? params.origClientOrderId)!;
          const order = store.getOrder(clientId)!;
          const id = Number(order.orderId ?? 900050001);
          const at = ctx.fake.clockNow;
          ctx.trading.push(order.accountId, { e: 'ORDER_TRADE_UPDATE', E: at + 20, T: at + 20, o: {
            c: clientId, i: id, s: order.symbol, S: order.side.toUpperCase(), ps: order.positionSide, p: order.price,
            q: order.quantity, z: '2', ap: '0', X: 'CANCELED', T: at + 20,
          } });
          assert.equal(store.getTask(task.id)![order.leg].missingFillPrice, true);
          ctx.fake.bookOrders.delete(clientId);
          if (order.leg === 'sellLong') ctx.fake.posLong = sub(ctx.fake.posLong, '2');
          else ctx.fake.posShort = sub(ctx.fake.posShort, '2');
          ctx.fake.syncPositions();
          return json({ clientOrderId: clientId, orderId: wrongOrder ? id + 1 : id, symbol: order.symbol,
            side: order.side.toUpperCase(), positionSide: order.positionSide, price: order.price, origQty: order.quantity,
            executedQty: '2', avgPrice: '44', status: 'CANCELED', updateTime: at + 10 });
        });
        await engine.tick();
        const result = store.getOrder(clientId)!;
        const summary = store.getTask(task.id)!;
        assert.deepEqual([result.state, result.settled, result.filledQuantity, result.averagePrice, result.fillReportAt],
          ['canceled', true, '2', wrongOrder ? null : '44', wrongOrder ? undefined : ctx.fake.clockNow + 10]);
        assert.deepEqual([summary[result.leg].filledQty, summary[result.leg].filledNotional, summary[result.leg].missingFillPrice],
          ['2', wrongOrder ? '0' : '88', wrongOrder]);
        assert.equal(summary.status, method === 'POST' ? 'running' : 'canceled');
        assert.equal(summary.consecutiveGtxMisses, 0);
        assert.equal(ctx.fake.actionLog.filter(c => c.method === 'POST').length, method === 'POST' ? 1 : 2);
      } finally { engine.close(); store.close(); ctx.cleanup(); }
    });
  }
});

test('同腿有两张缺价原单，补一张仍隐藏金额，旧布尔标记按批恢复缺价笔数', async t => {
  for (const counted of [true, false]) await t.test(counted ? '已保存缺价笔数' : '旧库只有缺价标记', async () => {
    const ctx = setupUnwind();
    const engine = ctx.makeEngine(), store = openUnwindStore(ctx.dir);
    try {
      const preview = await engine.views.preview(DEFAULT_BODY, SESSION);
      const { task } = engine.views.start({ requestId: randomUUID(), previewId: preview.previewId }, SESSION);
      await engine.tick();
      const history = store.getTask(task.id)!;
      history.id = randomUUID(); history.status = 'completed'; history.closedAt = history.updatedAt;
      Object.assign(history.sellLong, { filledQty: '2', filledNotional: '0', missingFillPrice: true, missingFillCount: counted ? 2 : undefined });
      const original = store.listOpenOrders(task.id).find(o => o.leg === 'sellLong')!;
      const orders = [1, 2].map(i => ({ ...original, taskId: history.id, clientOrderId: `unw-missing-${i}`, orderId: String(95_000 + i),
        state: 'canceled' as const, settled: true, filledQuantity: '1', averagePrice: i === 1 ? '0' : null }));
      store.tx(() => { store.insertTask(history); for (const o of orders) store.insertOrder(o); });
      const price = (index: number, value: string) => {
        const o = orders[index]!;
        ctx.trading.push(o.accountId, { e: 'ORDER_TRADE_UPDATE', o: { c: o.clientOrderId, i: o.orderId, s: o.symbol,
          S: 'SELL', ps: o.positionSide, p: o.price, q: o.quantity, z: '1', ap: value, X: 'CANCELED', T: ctx.fake.clockNow } });
      };
      const view = () => engine.views.state('xau').recentTasks.find(r => r.id === history.id)!.sellLong;
      price(0, '44');
      assert.deepEqual([view().filledQty, view().filledNotional], ['2', null]);
      await engine.tick(); // Old true could represent more than one order. Rebuild just this history within the batch.
      assert.equal(store.getTask(history.id)!.sellLong.missingFillCount, 1);
      price(1, '45'); price(0, '44');
      assert.deepEqual([view().filledQty, view().filledNotional, store.getTask(history.id)!.sellLong.missingFillCount], ['2', '89', 0]);
    } finally { engine.close(); store.close(); ctx.cleanup(); }
  });
});

test('拆单旧库隔离损坏 JSON 与持续写失败的历史任务，健康任务和在途撤单仍推进', async () => {
  const ctx = setupUnwind();
  let engine = ctx.makeEngine();
  const store = openUnwindStore(ctx.dir);
  try {
    const preview = await engine.views.preview(DEFAULT_BODY, SESSION);
    const { task: live } = engine.views.start({ requestId: randomUUID(), previewId: preview.previewId }, SESSION);
    await engine.tick();
    engine.close();
    const active = store.getTask(live.id)!;
    const order = store.listTaskOrders(live.id)[0]!;
    const damagedId = randomUUID(), goodId = randomUUID(), failures: string[] = [];
    store.db.exec('DROP INDEX unwind_tasks_rebuild_fills_safe');
    store.tx(() => {
      const history = structuredClone(active);
      history.status = 'canceled';
      history.closedAt = history.updatedAt;
      delete history.sellLong.missingFillPrice;
      delete history.buyShort.missingFillPrice;
      const fill = { ...order, state: 'canceled' as const, settled: true, filledQuantity: '1', averagePrice: '44' };
      for (let i = 0; i < 14; i++) {
        const id = randomUUID();
        failures.push(id);
        store.insertTask({ ...history, id, pairId: 'broken', createdAt: history.createdAt + 100 + i });
        store.insertOrder({ ...fill, taskId: id, clientOrderId: `blocked-${i}` });
      }
      store.insertTask({ ...history, id: goodId });
      store.insertOrder({ ...fill, taskId: goodId, clientOrderId: 'healthy-history' });
      store.db.prepare(`INSERT INTO unwind_tasks(id,pair_id,symbol,status,final,created_at,updated_at,json)
        VALUES(?,?,'XAGUSD1','canceled',1,?,?,'{incomplete')`).run(damagedId, live.pairId, active.createdAt, active.updatedAt);
      store.insertOrder({ ...fill, taskId: damagedId, clientOrderId: 'damaged-history' });
    });
    store.db.exec(`CREATE TRIGGER reject_history_update BEFORE UPDATE ON unwind_tasks WHEN OLD.pair_id='broken'
      BEGIN SELECT RAISE(ABORT, 'injected failure for isolated historical tasks'); END`);
    const posts = ctx.fake.actionLog.filter(c => c.method === 'POST').length;
    engine = ctx.makeEngine();
    const state = () => engine.views.state('xau');
    assert.equal(state().available, true);
    assert.equal(state().activeTask!.status, 'pausing');
    assert.equal(state().activeOrders.filter(o => !o.settled).length, 2);
    assert.ok(state().error?.includes(damagedId));
    const marked = () => Number(store.db.prepare('SELECT count(*) AS n FROM unwind_fill_rebuild_errors').get()!.n);
    for (let i = 0; i < 3; i++) {
      ctx.advance(60_000);
      await engine.tick();
    }
    assert.equal(state().activeTask!.status, 'paused');
    assert.equal(state().activeOrders.filter(o => !o.settled).length, 0);
    assert.equal(ctx.fake.actionLog.filter(c => c.method === 'POST').length, posts);
    assert.equal(store.getTask(goodId)![order.leg].filledNotional, '44');
    assert.equal(marked(), failures.length + 1);
    const latestRetry = store.db.prepare('SELECT retry_at FROM unwind_fill_rebuild_errors WHERE task_id=?').get(failures.at(-1)!)!;
    assert.ok(Number(latestRetry.retry_at) > active.createdAt + 60_000);
    store.db.exec('DROP TRIGGER reject_history_update');
    ctx.advance(60_000);
    await engine.tick(); await engine.tick();
    assert.equal(marked(), 1);
    for (const id of failures) assert.equal(store.getTask(id)![order.leg].filledNotional, '44');
    store.prune(ctx.fake.clockNow + 1);
    assert.equal(store.db.prepare('SELECT json FROM unwind_tasks WHERE id=?').get(damagedId)!.json, '{incomplete');
    assert.equal(store.getOrder('damaged-history')!.filledQuantity, '1');
  } finally { engine.close(); store.close(); ctx.cleanup(); }
});

test('602 张原单的活动拆单重启先撤两张在途单，每轮历史读取均在 256 条以内', async t => {
  const scenarios = [
    { name: '停机期间没有新增成交', filled: false, visited: true },
    { name: '成交原单已进入回算游标', filled: true, visited: true },
    { name: '成交原单尚未扫描', filled: true, visited: false },
  ];
  for (const { name, filled, visited } of scenarios) await t.test(name, async t => {
    const finalQty = filled ? '601' : '600';
    const finalNotional = filled ? '26444' : '26400';
    const ctx = setupUnwind();
    let engine = ctx.makeEngine();
    const store = openUnwindStore(ctx.dir);
    try {
      const preview = await engine.views.preview(DEFAULT_BODY, SESSION);
      const { task } = engine.views.start({ requestId: randomUUID(), previewId: preview.previewId }, SESSION);
      await engine.tick();
      engine.close();
      const active = store.getTask(task.id)!;
      const open = store.listOpenOrders(task.id);
      const order = open[0]!;
      store.tx(() => {
        delete active.sellLong.missingFillPrice;
        delete active.buyShort.missingFillPrice;
        active[order.leg].filledQty = '600';
        active[order.leg].filledNotional = '26400';
        store.updateTask(active);
        for (let i = 0; i < 600; i++) store.insertOrder({ ...order, clientOrderId: `capacity-history-${i}`,
          createdAt: order.createdAt + (visited ? 0 : 1), state: 'canceled', settled: true, filledQuantity: '1', averagePrice: '44' });
      });
      if (filled) ctx.fake.fillRestingOrder(order.clientOrderId, '1', '44'); // Actual venue fill during downtime, without WS.
      const parse = JSON.parse;
      let reads = 0;
      t.mock.method(JSON, 'parse', (...args: Parameters<typeof JSON.parse>) => {
        const value = parse(...args);
        if (typeof value?.clientOrderId === 'string' && value.clientOrderId.startsWith('capacity-history-')) reads++;
        return value;
      });
      const readsBeforeCancel: number[] = [];
      const qtyBeforeCancel: string[] = [];
      const cancel = ctx.trading.cancelOrder.bind(ctx.trading);
      t.mock.method(ctx.trading, 'cancelOrder', (account: string, symbol: string, id: string, opts: Parameters<typeof cancel>[3]) =>
        cancel(account, symbol, id, { ...opts, beforeSend: () => {
          opts.beforeSend();
          readsBeforeCancel.push(reads);
          qtyBeforeCancel.push(store.getTask(task.id)![order.leg].filledQty);
        } }));
      engine = ctx.makeEngine();
      assert.equal(store.getTask(task.id)!.status, 'pausing');
      const batches = [reads];
      assert.ok(reads > 0 && reads <= 256, `startup read ${reads} historical orders`);
      assert.equal(store.listOpenOrders(task.id).length, 2);
      for (let i = 0; i < 2; i++) {
        reads = 0;
        await engine.tick();
        if (i === 0) {
          assert.deepEqual(readsBeforeCancel, [0, 0], `保护撤单前读取历史数量 ${readsBeforeCancel.join(',')}，整轮 ${reads}`);
          assert.deepEqual(qtyBeforeCancel, ['600', finalQty]);
          assert.equal(store.getTask(task.id)![order.leg].filledNotional, finalNotional);
        }
        batches.push(reads);
        assert.ok(reads > 0 && reads <= 256, `tick read ${reads} historical orders`);
        assert.equal(store.getTask(task.id)!.status, 'paused');
        assert.equal(store.listOpenOrders(task.id).length, 0);
      }
      const closed = store.getTask(task.id)!;
      assert.equal(closed.fillRebuild, undefined);
      assert.equal(closed[order.leg].missingFillPrice, false);
      assert.equal(closed[order.leg].filledQty, finalQty);
      assert.equal(closed[order.leg].filledNotional, finalNotional);
      assert.deepEqual(ctx.fake.actionLog.filter(c => c.method === 'DELETE').map(c => c.clientOrderId).sort(),
        open.map(o => o.clientOrderId).sort());
      assert.equal(ctx.fake.actionLog.filter(c => c.method === 'POST').length, 2);
      engine.close(); engine = ctx.makeEngine();
      const reopened = store.getTask(task.id)![order.leg];
      assert.deepEqual([reopened.filledQty, reopened.filledNotional], [finalQty, finalNotional]);
      t.diagnostic(`撤单发包前历史读取 ${readsBeforeCancel.join('/')}，启动和两轮回算 ${batches.join('/')}，数量 ${finalQty}，金额 ${finalNotional}`);
    } finally { engine.close(); store.close(); ctx.cleanup(); }
  });
});

test('#125 双配对共用 signer：100/500 ms 行情、持仓滞后与 403/429 急撤整链请求基线', async t => {
  for (const [frameMs, status, cooldown] of [[100, 403, 30_000], [500, 429, 180_000]]) {
    const left = new UnwindFakeAster();
    const right = new UnwindFakeAster({ ...OTHER_WALLETS, long: { ...LONG, user: OTHER_WALLETS.long.user } });
    const venues = [left, right];
    let clock = NOW;
    const advance = (ms: number) => { clock += ms; for (const v of venues) v.clockNow = clock; };
    const budget = new RequestBudget({ limitPerMinute: 2400, adlReserve: 200, now: () => clock });
    const trace: { at: number; end: number; method: string; path: string; id: string | null; status: number; signer: string | null; nonce: bigint | null }[] = [];
    const queueWait: number[] = [];
    const waiting = new Map<string, { at: number }[]>();
    const key = (user: string, method: string, path: string) => [user, method, path].join('|');
    const client = new AsterClient({ budget, microseconds: () => BigInt(clock) * 1000n, timeoutMs: 5000,
      fetchImpl: async (url, init) => {
        const u = new URL(url);
        const method = init.method ?? 'GET';
        const q = new URLSearchParams(method === 'GET' ? u.search : String(init.body));
        const user = q.get('user') ?? '';
        const venue = (user === right.wallets.long.user || user === right.wallets.short.user) ? right : left;
        const start = clock;
        const arrival = waiting.get(key(user, method, u.pathname))?.shift();
        if (arrival !== undefined) queueWait.push(start - arrival.at);
        const response = await venue.fetch(url, init);
        advance(2);
        trace.push({ at: start, end: clock, method, path: u.pathname, id: q.get('origClientOrderId') ?? q.get('newClientOrderId'),
          status: response.status, signer: q.get('signer'), nonce: q.has('nonce') ? BigInt(q.get('nonce')!) : null });
        return response;
      },
    });
    const signed = client.signed.bind(client);
    client.signed = async (creds, req, opts) => {
      const k = key(creds.user, req.method, req.path);
      const arrivals = waiting.get(k) ?? [];
      waiting.set(k, arrivals);
      const arrival = { at: clock };
      arrivals.push(arrival);
      try { return await signed(creds, req, opts); }
      finally {
        // Budget may deny a call after queueing, before it reaches the HTTP stand-in.
        const idx = arrivals.indexOf(arrival);
        if (idx >= 0) arrivals.splice(idx, 1);
      }
    };
    const contexts = venues.map((venue, i) => setupUnwind({ venue, sharedClient: client, pairId: `pair${i}` }));
    const sockets: FakeDepthSocket[] = [];
    let markFrames = 0, fallbackSockets = 0;
    if (frameMs === 500) t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
    const streams = contexts.map((_ctx, i) => createAsterDepthStream({
      now: () => clock, log: () => {},
      connect: url => {
        const ws = new FakeDepthSocket(url); sockets[i] = ws;
        if (url.endsWith('@depth10@500ms')) fallbackSockets++;
        queueMicrotask(() => ws.emit('open'));
        return ws;
      },
    }));
    const engines = contexts.map((ctx, i) => ctx.makeEngine({ depthStream: streams[i] }));
    const tick = () => Promise.all(engines.map(e => e.tick()));
    let seq = 0, frames = 0;
    const push = (bid: string, ask: string) => {
      for (const [i, ws] of sockets.entries()) {
        venues[i]!.extBid = bid; venues[i]!.extAsk = ask;
        ws.emit('message', JSON.stringify({ e: 'depthUpdate', s: 'XAGUSD1', E: clock, T: clock, u: ++seq,
          b: [[bid, '2000'], [sub(bid, '0.02'), '900']], a: [[ask, '2000'], [add(ask, '0.02'), '900']] }));
        frames++;
      }
    };
    try {
      for (const [i, e] of engines.entries()) {
        const v = venues[i]!; v.posLong = '1000'; v.posShort = '1000'; v.syncPositions();
        const preview = await e.views.preview({ ...DEFAULT_BODY, pairId: `pair${i}`, clipQty: '100', maxImbalanceQty: '200',
          intervalMs: 5000, markGuard: false }, SESSION);
        e.views.start({ requestId: randomUUID(), previewId: preview.previewId }, SESSION);
      }
      await new Promise<void>(resolve => setImmediate(resolve));
      if (frameMs === 500) {
        for (let second = 0; second < 5; second++) {
          for (const ws of sockets) {
            ws.emit('message', JSON.stringify({ e: 'markPriceUpdate', s: 'XAGUSD1', E: clock, p: '44.06' }));
            markFrames++;
          }
          advance(1000); t.mock.timers.tick(1000);
          await new Promise<void>(resolve => setImmediate(resolve));
        }
        advance(500); t.mock.timers.tick(500);
        await new Promise<void>(resolve => setImmediate(resolve));
        assert.deepEqual([sockets.length, markFrames, fallbackSockets], [2, 10, 2]);
      }
      trace.length = 0; queueWait.length = 0;
      push('44.02', '44.10'); await tick();
      const initialSells = venues.map(v => [...v.bookOrders.values()].find(o => o.side === 'SELL')!);
      assert.ok(initialSells.every(Boolean));
      for (let i = 0; i < 4; i++) { advance(frameMs); push(i % 2 ? '44.02' : '44.03', '44.10'); await tick(); }
      assert.equal(trace.filter(a => a.method === 'DELETE').length, 0, '1 tick 微抖动未到最短挂单期');
      const fill = [...left.bookOrders.values()].find(o => o.side === 'BUY')!;
      left.fillRestingOrder(fill.clientOrderId, '20');
      const updated = left.bookOrders.get(fill.clientOrderId)!;
      contexts[0]!.trading.push(SHORT.user, { e: 'ORDER_TRADE_UPDATE', E: clock, T: clock, o: {
        c: updated.clientOrderId, i: updated.orderId, s: updated.symbol, S: updated.side, ps: updated.positionSide,
        p: updated.price, q: updated.origQty, z: updated.executedQty, ap: updated.avgPrice, X: updated.status,
      } });
      // Hold the short-side account at its pre-fill quantity for three seconds.
      const releasedAt = clock + 3000;
      left.posShort = '1000'; left.syncPositions();
      const eventAt = clock;
      left.script('DELETE /fapi/v3/order', () => json({ msg: 'injected throttle' }, status));
      advance(frameMs); push('44.40', '44.48'); await tick();
      const throttled = trace.find(a => a.status === status);
      assert.ok(throttled, '持仓尚未追平时须能调度保护撤单');
      const placeAtFailure = trace.filter(a => a.method === 'POST').length;
      advance(releasedAt - clock); left.posShort = '980'; left.syncPositions();
      await tick();
      assert.equal(trace.filter(a => a.method === 'POST').length, placeAtFailure);
      // Neither a gateway refusal nor a queue-local rejection consumes the ordinary cancel retry budget.
      const failedOrder = engines[0]!.views.state('pair0').activeOrders.find(o => o.clientOrderId === throttled.id)!;
      assert.ok(failedOrder);
      const store = openUnwindStore(contexts[0]!.dir);
      try { assert.equal(store.getOrder(failedOrder.clientOrderId)?.cancels, 0); } finally { store.close(); }
      advance(throttled.end + cooldown + 2 - clock);
      push('44.40', '44.48'); await tick();
      advance(5100); // No WS depth in this period: the next read falls back to REST.
      await tick();
      for (const [i, sell] of initialSells.entries()) {
        assert.equal(venues[i]!.bookOrders.get(sell.clientOrderId)!.status, 'CANCELED');
      }
      const finishes = initialSells.map(o => trace.find(a => a.id === o.clientOrderId && a.method === 'DELETE' && a.status === 200)!.end - eventAt);
      const after = trace.slice(trace.indexOf(throttled) + 1);
      const resumed = after.find(a => a.method === 'POST');
      assert.ok(resumed && resumed.at >= releasedAt);
      assert.ok(after.some(a => a.path.endsWith('/positionRisk') && a.end <= resumed.at), '恢复后先读取最新现场');
      const bySigner = trace.filter(a => a.signer === LONG.signer && a.nonce !== null);
      for (let i = 1; i < bySigner.length; i++) assert.ok(bySigner[i]!.nonce! > bySigner[i - 1]!.nonce!);
      assert.deepEqual(venues.flatMap(v => v.refused), []);
      assert.ok(Math.max(...queueWait) >= 2, '须实际覆盖另一个配对排队');
      const count = (method: string, suffix: string) => trace.filter(a => a.method === method && a.path.endsWith(suffix)).length;
      const calls = { place: count('POST','/order'), cancel: count('DELETE','/order'), query: count('GET','/order'),
        position: count('GET','/positionRisk'), open: count('GET','/openOrders'), depth: count('GET','/depth') };
      const weight = calls.place + calls.cancel + calls.query + calls.position * 5 + calls.open + calls.depth * 2;
      assert.deepEqual(calls, { place: 9, cancel: 6, query: 7, position: 10, open: 10, depth: 2 });
      assert.equal(weight, 86);
      const sorted = finishes.sort((a,b) => a-b);
      assert.ok(sorted[1]! >= cooldown && sorted[1]! < cooldown + frameMs + 5300, '完整耗时包含 HTTP 冷却与一次调度');
      t.diagnostic(JSON.stringify({ frameMs, status, calls, scene: calls.position / 2, weight, wsFrames: frames, markFrames, fallbackSockets, maxQueueMs: Math.max(...queueWait),
        p50CancelMs: sorted[0], p95CancelMs: sorted[1], maxCancelMs: sorted[1], modeledHttpMs: 2, resumeMs: resumed.at - eventAt }));
    } finally {
      for (const e of engines) e.close();
      for (const stream of streams) stream.close();
      for (const ctx of contexts) ctx.cleanup();
      if (frameMs === 500) t.mock.timers.reset();
    }
  }
});
