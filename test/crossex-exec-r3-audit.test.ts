import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { filterCatalogRows } from '../src/crossex/catalog.ts';
import { adlPositions, createClient, OrderRejected, POST_ONLY_REJECTION } from '../src/crossex/client.ts';
import { createMarket, loadBookMultiplier, type Quote, type Rule, type Tier } from '../src/crossex/market.ts';
import { PAIR_PRESETS, pairKey, parseLegSpec, parsePairConfig, parseSymbolInfo, supportsQuote } from '../src/crossex/pair.ts';
import { openCrossEx } from '../src/crossex/service.ts';
import type { Account, Intent, Order, PairConfig, Plan, State, Venue } from '../src/crossex/types.ts';
import { koruPositionHistory, mockCrossExClock } from './crossex-positions-fixture.ts';

const defaultTiers: Tier[] = [
  { min: '0', max: '100000', maintenance: '0.01', deduction: '0', leverage: '25' },
  { min: '100000', max: '500000', maintenance: '0.02', deduction: '1000', leverage: '20' },
];

function ruleOf(overrides: Partial<Rule> = {}): Rule {
  return {
    supportRpi: true,
    supportCross: true,
    step: '1',
    tick: '0.01',
    min: '1',
    minNotional: '5',
    maxLimit: '10000',
    maxMarket: '5000',
    defaultLeverage: '20',
    tiers: defaultTiers,
    ...overrides,
  };
}

function quoteOf(venue: Venue, symbol: string, mid: string, at: number, rule = ruleOf(), overrides: Partial<Quote> = {}): Quote {
  const p = Number(mid);
  const bid = (p - 0.05).toFixed(2);
  const ask = (p + 0.05).toFixed(2);
  return {
    venue,
    symbol,
    quoteCoin: symbol.endsWith('_USDC') ? 'USDC' : symbol.endsWith('_USD') ? 'USD' : 'USDT',
    at,
    bids: [[bid, '5000'], [(p - 0.1).toFixed(2), '10000']],
    asks: [[ask, '5000'], [(p + 0.1).toFixed(2), '10000']],
    bid,
    ask,
    mark: mid,
    markAt: at,
    funding: '0.0001',
    nextFunding: at + 3_600_000,
    rule,
    ruleAt: at,
    capacity: '1000000',
    capacityAt: at,
    capacityError: null,
    error: null,
    ...overrides,
  };
}

function accountOf(at: number, overrides: Partial<Account> = {}): Account {
  return {
    uid: '42',
    at,
    equity: '100000',
    initialMargin: '0',
    maintenanceMargin: '0',
    initialMarginRate: '0',
    maintenanceMarginRate: '0',
    available: '100000',
    leverage: { GATE: '20', BINANCE: '20', OKX: '20' },
    leverageBySymbol: {
      GATE_FUTURE_KORU_USDT: '20',
      BINANCE_FUTURE_KORU_USDT: '20',
      OKX_FUTURE_KORU_USDT: '20',
      BYBIT_FUTURE_BTC_USDT: '20',
      BINANCE_FUTURE_BTC_USDT: '20',
    },
    positions: { GATE: '0', BINANCE: '0', OKX: '0' },
    positionsBySymbol: {
      GATE_FUTURE_KORU_USDT: '0',
      BINANCE_FUTURE_KORU_USDT: '0',
      OKX_FUTURE_KORU_USDT: '0',
      BYBIT_FUTURE_BTC_USDT: '0',
      BINANCE_FUTURE_BTC_USDT: '0',
    },
    assetPrices: { USDT: '1', USDC: '1' },
    assetCoins: ['USDT', 'USDC'],
    openOrders: [],
    risks: { GATE: defaultTiers, BINANCE: defaultTiers, OKX: defaultTiers },
    risksBySymbol: {
      GATE_FUTURE_KORU_USDT: defaultTiers,
      BINANCE_FUTURE_KORU_USDT: defaultTiers,
      OKX_FUTURE_KORU_USDT: defaultTiers,
      BYBIT_FUTURE_BTC_USDT: defaultTiers,
      BINANCE_FUTURE_BTC_USDT: defaultTiers,
    },
    openBlocked: null,
    positionVersion: 'pos-v1',
    ...overrides,
  };
}

function signal() {
  let release!: () => void;
  const ready = new Promise<void>(resolve => { release = resolve; });
  return { ready, release };
}

const GENERIC_BTC_PAIR: PairConfig = {
  id: 'bybit-bn-btc-1x',
  label: 'Bybit BTC 多 + BN BTC 空 (1:1)',
  legA: { venue: 'BYBIT', symbol: 'BYBIT_FUTURE_BTC_USDT', side: 'LONG' },
  legB: { venue: 'BINANCE', symbol: 'BINANCE_FUTURE_BTC_USDT', side: 'SHORT' },
  ratioMode: 'qty',
  ratio: '1',
};

const LEGACY_KORU_PAIR: PairConfig = PAIR_PRESETS.find(p => p.id === 'gate-bn-koru-1x')!;
const LEGACY_OKX_PAIR: PairConfig = PAIR_PRESETS.find(p => p.id === 'gate-okx-koru-1x')!;

function makePlan(pair: PairConfig, overrides: Partial<Plan> = {}): Plan {
  return {
    mode: 'maker',
    action: 'open',
    short: 'BINANCE',
    pair,
    qty: '2',
    slice: '1',
    intervalSec: 5,
    spreadBps: '-100',
    slippageBps: '30',
    capital: '100000',
    gateLeverage: '20',
    shortLeverage: '20',
    legALeverage: '20',
    legBLeverage: '20',
    feeBps: '5',
    dividend: '0',
    ...overrides,
  };
}

test('CX-PENDING-OVERLAP P0-8: 通用双腿与旧 KORU 分批 Maker/RPI 第 1 批成交后第 2 批 place 在途重叠 state() 再遇 ORDER_POC_IMMEDIATE 清空 pending 零死锁', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-12-26T14:00:00Z') });
  // 只有第一批成交会建仓。第二批读仓和拒单时沿用该合约的原仓号、建仓时间与最后成交时间。
  function firstBatchPositions(nextId: number) {
    const rows = new Map<string, { position_id: string; position_qty: string; create_time: string; update_time: string }>();
    return {
      fill(order: { symbol: string; side: string; executed_qty: string; update_time: string }) {
        const prior = rows.get(order.symbol);
        const delta = (order.side === 'BUY' ? 1 : -1) * Number(order.executed_qty);
        const qty = Number(prior?.position_qty ?? '0') + delta;
        if (qty === 0) rows.delete(order.symbol);
        else rows.set(order.symbol, {
          position_id: prior?.position_id ?? String(nextId++), position_qty: String(qty),
          create_time: prior?.create_time ?? order.update_time, update_time: order.update_time,
        });
      },
      read() {
        return Array.from(rows, ([symbol, row]) => ({
          ...row, user_id: '42', symbol, position_side: 'NONE', margin_mode: 'CROSS',
          leverage: '20', max_leverage: '25', avg_price: '100', mark_price: '100',
          notional_value: String(Math.abs(Number(row.position_qty)) * 100),
          initial_margin: '5', maintenance_margin: '1', unrealized_pnl: '0',
        }));
      },
    };
  }

  // 只有真实进入第 2 批 POST 才能继续。若提前停发，立即报出阻断原因，避免空等回调。
  async function expectSecondPost(
    path: string, svc: ReturnType<typeof openCrossEx>, tick: Promise<unknown>, entered: Promise<void>,
  ) {
    let timer: NodeJS.Timeout | undefined;
    try {
      const result = await Promise.race([
        entered.then(() => '在途'),
        tick.then(() => 'tick 已提前结束'),
        new Promise<string>(resolve => { timer = setTimeout(() => resolve('等待超时'), 10_000); }),
      ]);
      if (result !== '在途') {
        const { job } = svc.readonlyState();
        assert.fail(`${path} 第 2 批首腿未进入 POST，${result}，状态 ${job?.status}，${job?.message}`);
      }
    } finally {
      clearTimeout(timer);
    }
  }

  function trackOverlap(orders: Record<string, unknown>[], trades: Record<string, unknown>[]) {
    const posts: Record<string, string>[] = [];
    const replies = { orders: 0, trades: 0 };
    return {
      posts,
      history(kind: 'orders' | 'trades') {
        const response = Response.json(kind === 'orders' ? orders : trades);
        replies[kind]++;
        return response;
      },
      async verify(mode: 'maker' | 'rpi', read: () => Promise<State>) {
        const tif = mode === 'maker' ? 'POC' : 'RPI';
        assert.deepEqual(posts.map(p => [p.type, p.time_in_force]), [['LIMIT', tif], ['LIMIT', 'IOC'], ['LIMIT', tif]]);
        // 只计第三笔 POST 悬停期间的完整历史列表。首次读数使账本版本变化，state 会再读一次。
        const before = { ...replies };
        const state = await read();
        assert.equal(replies.orders - before.orders, 2, '在途期间须返回两次 history_orders');
        assert.equal(replies.trades - before.trades, 2, '在途期间须返回两次 history_trades');
        assert.equal(state.job?.plan.mode, mode);
        assert.equal(state.job.pending?.text, posts[2].text);
        assert.equal(state.job.pending.tif, tif);
        assert.equal(state.historyError, null);
        assert.equal(state.historyLoaded, true);
        assert.deepEqual(state.orders.map(o => [o.id, o.text, o.tif]), orders.map(o => [o.order_id, o.text, o.time_in_force]));
        assert.deepEqual(state.trades.map(t => [t.orderId, t.id]), trades.map(t => [t.order_id, t.transaction_id]));
        assert.ok(state.orders.every(o => o.text !== posts[2].text), '历史不得包含在途原号');
        assert.ok(state.trades.some(t => !t.text && t.at < state.now - 120_000), '须实际读到窗口外无原号的成交');
      },
    };
  }

  // 1. 通用双腿分批 Maker：第 1 批成交落入近 100 条历史，第 2 批 place() 在途重叠 state() 后抛 ORDER_POC_IMMEDIATE
  {
    const mode = 'generic';
    const dir = mkdtempSync(join(tmpdir(), `cx-p08-clean-${mode}-`));
    const pair = GENERIC_BTC_PAIR;
    const shortVenue = 'BINANCE' as const;
    const positions = firstBatchPositions(500);
    const historyOrders: Record<string, unknown>[] = [];
    const historyTrades: Record<string, unknown>[] = [
      // 严格早于 sentAt - 120s 的旧无 text 历史成交也不得误阻断拒单清理
      {
        user_id: '42',
        symbol: pair.legA.symbol,
        exchange_type: pair.legA.venue,
        side: 'BUY',
        order_id: '70001',
        transaction_id: '80001',
        qty: '1',
        price: '100',
        create_time: String(Date.now() - 180_000),
        text: '',
      },
    ];
    const overlap = trackOverlap(historyOrders, historyTrades);
    const detailMap = new Map<string, Record<string, unknown>>();
    let postCount = 0;
    const secondPostEntered = signal();
    const releaseSecondPost = signal();

    const fetchMock: typeof fetch = async (input, init) => {
      const u = new URL(String(input));
      const method = (init?.method ?? 'GET').toUpperCase();
      if (method === 'GET' && u.pathname.endsWith('/crossex/accounts')) {
        return Response.json({
          user_id: '42',
          account_mode: 'CROSS_EXCHANGE',
          position_mode: 'SINGLE',
          exchange_type: 'CROSSEX',
          available_margin: '100000',
          margin_balance: '100000',
          initial_margin: '0',
          maintenance_margin: '0',
          initial_margin_rate: '0',
          maintenance_margin_rate: '0',
        });
      }
      if (method === 'GET' && u.pathname.endsWith('/crossex/positions/leverage')) {
        return Response.json({
          GATE_FUTURE_KORU_USDT: '20',
          BINANCE_FUTURE_KORU_USDT: '20',
          OKX_FUTURE_KORU_USDT: '20',
          BYBIT_FUTURE_BTC_USDT: '20',
          BINANCE_FUTURE_BTC_USDT: '20',
        });
      }
      if (method === 'GET' && u.pathname.endsWith('/crossex/positions')) {
        return Response.json(positions.read());
      }
      if (method === 'GET' && u.pathname.endsWith('/crossex/open_orders')) {
        return Response.json([]);
      }
      if (method === 'GET' && u.pathname.endsWith('/crossex/history_orders')) {
        const textFilter = u.searchParams.get('text');
        if (textFilter) {
          const found = detailMap.get(textFilter);
          return Response.json(found ? [found] : []);
        }
        return overlap.history('orders');
      }
      if (method === 'GET' && u.pathname.endsWith('/crossex/history_trades')) {
        return overlap.history('trades');
      }
      if (method === 'GET' && u.pathname.includes('/crossex/orders/')) {
        const key = decodeURIComponent(u.pathname.split('/').pop()!);
        const found = detailMap.get(key);
        if (!found) return Response.json({ label: 'TRADE_ORDER_NOT_FOUND_ERROR', message: 'not found' }, { status: 404 });
        return Response.json(found);
      }
      if (method === 'POST' && u.pathname.endsWith('/crossex/orders')) {
        postCount++;
        const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, string>;
        overlap.posts.push(body);
        // 第 1 批（首腿 + 对冲腿）正常成交并写入历史，第 2 批首腿在途重叠 state() 后抛 ORDER_POC_IMMEDIATE
        if (postCount <= 2) {
          const id = String(9000 + postCount);
          const sym = body.symbol;
          const venue = sym.split('_FUTURE_')[0]!;
          const isMarket = body.type === 'MARKET';
          const nowMs = Date.now();
          const fillPrice = isMarket ? '100' : body.price;
          const row = {
            user_id: '42',
            order_id: id,
            text: body.text,
            symbol: sym,
            exchange_type: venue,
            business_type: 'FUTURE',
            attribute: 'COMMON',
            position_mode: 'SINGLE',
            type: isMarket ? 'MARKET' : 'LIMIT',
            time_in_force: body.time_in_force,
            reduce_only: String(body.reduce_only ?? 'false'),
            position_side: 'NONE',
            side: body.side,
            qty: body.qty,
            price: isMarket ? '0' : body.price,
            executed_qty: body.qty,
            executed_avg_price: fillPrice,
            fee: '0.02',
            fee_coin: 'USDT',
            state: 'FILLED',
            create_time: String(nowMs),
            update_time: String(nowMs),
          };
          const trade = {
            user_id: '42',
            order_id: id,
            text: body.text,
            symbol: sym,
            exchange_type: venue,
            side: body.side,
            transaction_id: String(9500 + postCount),
            qty: body.qty,
            price: fillPrice,
            fee: '0.02',
            fee_coin: 'USDT',
            role: postCount === 1 ? 'MAKER' : 'TAKER',
            create_time: String(nowMs),
          };
          detailMap.set(id, row);
          detailMap.set(body.text, row);
          historyOrders.unshift(row);
          historyTrades.unshift(trade);
          positions.fill(row);
          return Response.json({ order_id: id, text: body.text });
        }
        secondPostEntered.release();
        await releaseSecondPost.ready;
        return Response.json({ label: 'ORDER_POC_IMMEDIATE', message: 'Post-Only order would cross' }, { status: 400 });
      }
      throw new Error(`unexpected request: ${method} ${u.toString()}`);
    };

    const svc = openCrossEx({
      dir,
      assertWriter() {},
      now: () => Date.now(),
      pause: async ms => { t.mock.timers.tick(ms); },
      holdLocks: async () => ({ release() {} }),
      autoResume: false,
      market: {
        async read(short) {
          const nowMs = Date.now();
          const sSym = short === 'OKX' ? 'OKX_FUTURE_KORU_USDT' : 'BINANCE_FUTURE_KORU_USDT';
          return {
            gate: quoteOf('GATE', 'GATE_FUTURE_KORU_USDT', '100', nowMs),
            short: quoteOf(short, sSym, '101', nowMs),
          };
        },
        async readPair(p) {
          const nowMs = Date.now();
          return {
            gate: quoteOf(p.legA.venue, p.legA.symbol, '100', nowMs),
            short: quoteOf(p.legB.venue, p.legB.symbol, '101', nowMs),
          };
        },
      },
      clientFactory: (creds, _f, beforeSubmit, expectedUid, _socket, tracked) => {
        const { openMaker: _ws, openAdl: _adl, ...rest } = createClient(
          creds,
          fetchMock,
          beforeSubmit,
          expectedUid,
          () => { throw new Error('offline-ws-disabled'); },
          tracked,
        );
        return rest;
      },
    });
    t.after(() => { svc.close(); rmSync(dir, { recursive: true, force: true }); });

    const initState = await svc.state(shortVenue, 'tester', { pair });
    await svc.command('setup', {
      confirm: true,
      requestId: `p08-setup-${mode}`,
      bindingVersion: initState.bindingVersion,
      credentials: { key: 'k-0123456789', secret: 's-0123456789' },
    }, 'tester');

    const planMode = 'maker';
    const prev = await svc.preview(makePlan(pair, { mode: planMode, short: shortVenue }), 'tester');
    const started = await svc.command('start', {
      confirm: true,
      requestId: `p08-start-${mode}`,
      previewId: prev.previewId,
      mode: planMode,
    }, 'tester');

    // 第 1 批双腿成交并落入近 100 条历史
    await svc.tick();
    const afterBatch1 = await svc.state(shortVenue, 'tester', { pair });
    assert.equal(afterBatch1.job?.done, '1', `${mode}: ${afterBatch1.job?.message}`);
    assert.equal(historyOrders.length, 2, mode);

    // 推进到第 2 批：place() 在途重叠 state()（拉取 history_orders + history_trades）再抛 ORDER_POC_IMMEDIATE
    t.mock.timers.tick(6000);
    const tick2 = svc.tick();
    try {
      await expectSecondPost('通用双腿', svc, tick2, secondPostEntered.ready);
      assert.equal(postCount, 3, '第 2 批首腿必须已进入 POST');
      await overlap.verify(planMode, () => svc.state(shortVenue, 'tester', { pair }));
    } finally {
      releaseSecondPost.release();
    }
    await tick2;

    const afterBatch2 = await svc.state(shortVenue, 'tester', { pair });
    assert.equal(afterBatch2.job?.pending, null, `${mode}: 异号历史不得遗留 job.pending`);
    assert.equal(afterBatch2.pendingConflict, false, `${mode}: 不得误锁 pendingConflict`);
    assert.equal(svc.readonlyState().inBatch, false, `${mode}: inBatch 必须结清`);
    assert.notEqual(afterBatch2.job?.status, 'review', `${mode}: 不得误入 review 死锁`);

    // 验证控制出口无死锁：可直接 stop
    if (afterBatch2.job?.status === 'running' || afterBatch2.job?.status === 'paused') {
      await svc.command('control', {
        confirm: true,
        requestId: `p08-stop-${mode}`,
        jobId: started.jobId!,
        action: 'stop',
      }, 'tester');
    }
    assert.equal((await svc.state(shortVenue, 'tester', { pair })).job?.status, 'stopped', mode);
  }

  // 2. 旧 KORU 分别以普通 Maker 和 RPI 发单，在途读到首批历史后拒单，均不得误锁 pendingConflict。
  for (const mode of ['maker', 'rpi'] as const) {
    const dir = mkdtempSync(join(tmpdir(), `cx-p08-legacy-${mode}-`));
    const pair = LEGACY_OKX_PAIR;
    const positions = firstBatchPositions(300);
    const historyOrders: Record<string, unknown>[] = [];
    const historyTrades: Record<string, unknown>[] = [
      {
        user_id: '42',
        symbol: 'GATE_FUTURE_KORU_USDT',
        exchange_type: 'GATE',
        side: 'BUY',
        order_id: '66601',
        transaction_id: '66602',
        qty: '1',
        price: '99.95',
        create_time: String(Date.now() - 180_000),
        text: '',
      },
    ];
    const overlap = trackOverlap(historyOrders, historyTrades);
    const detailMap = new Map<string, Record<string, unknown>>();
    let postCount = 0;
    const secondPlaceInFlight = signal();
    const releaseSecondPlace = signal();

    const fetchMock: typeof fetch = async (input, init) => {
      const u = new URL(String(input));
      const method = (init?.method ?? 'GET').toUpperCase();
      if (method === 'GET' && u.pathname.endsWith('/crossex/accounts')) {
        return Response.json({
          user_id: '42',
          account_mode: 'CROSS_EXCHANGE',
          position_mode: 'SINGLE',
          exchange_type: 'CROSSEX',
          available_margin: '100000',
          margin_balance: '100000',
          initial_margin: '0',
          maintenance_margin: '0',
          initial_margin_rate: '0',
          maintenance_margin_rate: '0',
        });
      }
      if (method === 'GET' && u.pathname.endsWith('/crossex/positions/leverage')) {
        return Response.json({ GATE_FUTURE_KORU_USDT: '20', BINANCE_FUTURE_KORU_USDT: '20', OKX_FUTURE_KORU_USDT: '20' });
      }
      if (method === 'GET' && u.pathname.endsWith('/crossex/positions')) {
        return Response.json(positions.read());
      }
      if (method === 'GET' && u.pathname.endsWith('/crossex/open_orders')) return Response.json([]);
      if (method === 'GET' && u.pathname.endsWith('/crossex/history_orders')) {
        const tf = u.searchParams.get('text');
        return tf ? Response.json(detailMap.has(tf) ? [detailMap.get(tf)!] : []) : overlap.history('orders');
      }
      if (method === 'GET' && u.pathname.endsWith('/crossex/history_trades')) return overlap.history('trades');
      if (method === 'GET' && u.pathname.includes('/crossex/orders/')) {
        const key = decodeURIComponent(u.pathname.split('/').pop()!);
        return detailMap.has(key)
          ? Response.json(detailMap.get(key)!)
          : Response.json({ label: 'TRADE_ORDER_NOT_FOUND_ERROR', message: 'not found' }, { status: 404 });
      }
      if (method === 'POST' && u.pathname.endsWith('/crossex/orders')) {
        postCount++;
        const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, string>;
        overlap.posts.push(body);
        if (postCount <= 2) {
          const id = String(8100 + postCount);
          const sym = body.symbol;
          const venue = sym.split('_FUTURE_')[0]!;
          const nowMs = Date.now();
          const row = {
            user_id: '42',
            order_id: id,
            text: body.text,
            symbol: sym,
            exchange_type: venue,
            business_type: 'FUTURE',
            attribute: 'COMMON',
            position_mode: 'SINGLE',
            type: 'LIMIT',
            time_in_force: body.time_in_force,
            reduce_only: String(body.reduce_only ?? 'false'),
            position_side: 'NONE',
            side: body.side,
            qty: body.qty,
            price: body.price,
            executed_qty: body.qty,
            executed_avg_price: body.price,
            fee: '0.01',
            fee_coin: 'USDT',
            state: 'FILLED',
            create_time: String(nowMs),
            update_time: String(nowMs),
          };
          const trade = {
            user_id: '42',
            order_id: id,
            text: body.text,
            symbol: sym,
            exchange_type: venue,
            side: body.side,
            transaction_id: String(8500 + postCount),
            qty: body.qty,
            price: body.price,
            fee: '0.01',
            fee_coin: 'USDT',
            role: postCount === 1 ? 'MAKER' : 'TAKER',
            create_time: String(nowMs),
          };
          detailMap.set(id, row);
          detailMap.set(row.text, row);
          historyOrders.unshift(row);
          historyTrades.unshift(trade);
          positions.fill(row);
          return Response.json({ order_id: id, text: row.text });
        }
        secondPlaceInFlight.release();
        await releaseSecondPlace.ready;
        return Response.json({ label: 'ORDER_POC_IMMEDIATE', message: 'Post-Only order would cross' }, { status: 400 });
      }
      throw new Error(`unexpected request: ${method} ${u.toString()}`);
    };

    const svc = openCrossEx({
      dir,
      assertWriter() {},
      now: () => Date.now(),
      pause: async ms => { t.mock.timers.tick(ms); },
      holdLocks: async () => ({ release() {} }),
      autoResume: false,
      market: {
        async read() {
          const nowMs = Date.now();
          return {
            gate: quoteOf('GATE', 'GATE_FUTURE_KORU_USDT', '100', nowMs),
            short: quoteOf('OKX', 'OKX_FUTURE_KORU_USDT', '101', nowMs),
          };
        },
        async readQuote(venue) {
          const nowMs = Date.now();
          return venue === 'GATE'
            ? quoteOf('GATE', 'GATE_FUTURE_KORU_USDT', '100', nowMs)
            : quoteOf('OKX', 'OKX_FUTURE_KORU_USDT', '101', nowMs);
        },
      },
      clientFactory: (creds, _f, beforeSubmit, expectedUid, _socket, tracked) => {
        const { openMaker: _ws, openAdl: _adl, ...rest } = createClient(
          creds,
          fetchMock,
          beforeSubmit,
          expectedUid,
          () => { throw new Error('offline-ws-disabled'); },
          tracked,
        );
        return { ...rest, subscribe: async () => () => {} };
      },
    });
    t.after(() => { svc.close(); rmSync(dir, { recursive: true, force: true }); });

    const init = await svc.state('OKX', 'tester', { pair });
    await svc.command('setup', {
      confirm: true, requestId: 'p08-leg-setup', bindingVersion: init.bindingVersion,
      credentials: { key: 'k-0123456789', secret: 's-0123456789' },
    }, 'tester');
    const prev = await svc.preview(makePlan(pair, { mode, short: 'OKX', qty: '2', slice: '1', intervalSec: 5 }), 'tester');
    const started = await svc.command('start', {
      confirm: true, requestId: 'p08-leg-start', previewId: prev.previewId, mode,
    }, 'tester');

    await svc.tick();
    const st1 = await svc.state('OKX', 'tester', { pair });
    assert.equal(st1.job?.done, '1', st1.job?.message);
    assert.equal(historyOrders.length, 2);

    t.mock.timers.tick(6000);
    const tick2 = svc.tick();
    try {
      await expectSecondPost(`旧 KORU ${mode}`, svc, tick2, secondPlaceInFlight.ready);
      assert.equal(postCount, 3, '旧 KORU 第 2 批首腿必须已进入 POST');
      await overlap.verify(mode, () => svc.state('OKX', 'tester', { pair }));
    } finally {
      releaseSecondPlace.release();
    }
    await tick2;

    const after2 = await svc.state('OKX', 'tester', { pair });
    assert.equal(after2.job?.pending, null, `旧 KORU ${mode} 异号/超窗历史不得遗留 pending`);
    assert.equal(after2.pendingConflict, false, `旧 KORU ${mode} 不得误锁 pendingConflict=true`);
    assert.equal(svc.readonlyState().inBatch, false);
    assert.deepEqual(after2.owned, { GATE: '1', BINANCE: '0', OKX: '-1' });
    await svc.command('control', { confirm: true, requestId: 'p08-leg-stop', jobId: started.jobId!, action: 'stop' }, 'tester');
    assert.equal((await svc.state('OKX', 'tester', { pair })).job?.status, 'stopped');
  }
});

test('P0-8: 通用双腿 place 在途真命中窗口内无号未决候选后抛 OrderRejected 时置 pendingConflict=true 并开放 handoff-conflict 恢复口', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-12-26T15:00:00Z') });
  const dir = mkdtempSync(join(tmpdir(), 'cx-p08-conflict-'));
  const pair = GENERIC_BTC_PAIR;
  const postEntered = signal();
  const releasePost = signal();
  let historyTrades: Record<string, unknown>[] = [];

  const fetchMock: typeof fetch = async (input, init) => {
    const u = new URL(String(input));
    const method = (init?.method ?? 'GET').toUpperCase();
    if (method === 'GET' && u.pathname.endsWith('/crossex/accounts')) {
      return Response.json({
        user_id: '42',
        account_mode: 'CROSS_EXCHANGE',
        position_mode: 'SINGLE',
        exchange_type: 'CROSSEX',
        available_margin: '100000',
        margin_balance: '100000',
        initial_margin: '0',
        maintenance_margin: '0',
        initial_margin_rate: '0',
        maintenance_margin_rate: '0',
      });
    }
    if (method === 'GET' && u.pathname.endsWith('/crossex/positions/leverage')) {
      return Response.json({
        GATE_FUTURE_KORU_USDT: '20',
        BINANCE_FUTURE_KORU_USDT: '20',
        OKX_FUTURE_KORU_USDT: '20',
        BYBIT_FUTURE_BTC_USDT: '20',
        BINANCE_FUTURE_BTC_USDT: '20',
      });
    }
    if (method === 'GET' && (u.pathname.endsWith('/crossex/positions') || u.pathname.endsWith('/crossex/open_orders') || u.pathname.endsWith('/crossex/history_orders'))) {
      return Response.json([]);
    }
    if (method === 'GET' && u.pathname.endsWith('/crossex/history_trades')) {
      return Response.json(historyTrades);
    }
    if (method === 'GET' && u.pathname.includes('/crossex/orders/')) {
      return Response.json({ label: 'TRADE_ORDER_NOT_FOUND_ERROR', message: 'not found' }, { status: 404 });
    }
    if (method === 'POST' && u.pathname.endsWith('/crossex/orders')) {
      postEntered.release();
      await releasePost.ready;
      return Response.json({ label: 'ORDER_POC_IMMEDIATE', message: 'Post-Only order would cross' }, { status: 400 });
    }
    throw new Error(`unexpected request: ${method} ${u.toString()}`);
  };

  const svc = openCrossEx({
    dir,
    assertWriter() {},
    now: () => Date.now(),
    pause: async ms => { t.mock.timers.tick(ms); },
    holdLocks: async () => ({ release() {} }),
    autoResume: false,
    market: {
      async read() {
        const nowMs = Date.now();
        return {
          gate: quoteOf('GATE', 'GATE_FUTURE_KORU_USDT', '100', nowMs),
          short: quoteOf('BINANCE', 'BINANCE_FUTURE_KORU_USDT', '100', nowMs),
        };
      },
      async readPair(p) {
        const nowMs = Date.now();
        return {
          gate: quoteOf(p.legA.venue, p.legA.symbol, '100', nowMs),
          short: quoteOf(p.legB.venue, p.legB.symbol, '100', nowMs),
        };
      },
    },
    clientFactory: (creds, _f, beforeSubmit, expectedUid, _socket, tracked) => {
      const { openMaker: _ws, openAdl: _adl, ...rest } = createClient(
        creds,
        fetchMock,
        beforeSubmit,
        expectedUid,
        () => { throw new Error('offline-ws-disabled'); },
        tracked,
      );
      return rest;
    },
  });
  t.after(() => { svc.close(); rmSync(dir, { recursive: true, force: true }); });

  const initState = await svc.state('BINANCE', 'tester', { pair });
  await svc.command('setup', {
    confirm: true,
    requestId: 'p08-true-setup',
    bindingVersion: initState.bindingVersion,
    credentials: { key: 'k-0123456789', secret: 's-0123456789' },
  }, 'tester');

  const prev = await svc.preview(makePlan(pair, { mode: 'maker' }), 'tester');
  const started = await svc.command('start', {
    confirm: true,
    requestId: 'p08-true-start',
    previewId: prev.previewId,
    mode: 'maker',
  }, 'tester');

  const ticking = svc.tick();
  await postEntered.ready;
  // 注入窗口内无 text、同 UID/同合约/同方向的真实未决候选成交（成交价不劣于挂单买价 99.95）
  historyTrades = [{
    user_id: '42',
    symbol: pair.legA.symbol,
    exchange_type: pair.legA.venue,
    side: 'BUY',
    order_id: '99101',
    transaction_id: '99201',
    qty: '1',
    price: '99.95',
    create_time: String(Date.now()),
    text: '',
  }];
  await svc.state('BINANCE', 'tester', { pair });
  historyTrades = [];
  releasePost.release();
  await ticking;

  const conflicted = await svc.state('BINANCE', 'tester', { pair });
  assert.equal(conflicted.job?.status, 'review');
  assert.ok(conflicted.job?.pending?.text);
  assert.equal(conflicted.pendingConflict, true, '真命中无号候选拒单必须置 pendingConflict=true');
  assert.ok(conflicted.conflictHandoffAfter !== null, '必须开放 conflictHandoffAfter 恢复口');

  // 满 120s 冷却后执行 handoff-conflict 外部全平交接，彻底解除未决状态
  t.mock.timers.tick(125_000);
  const refreshed = await svc.state('BINANCE', 'tester', { pair });
  await svc.command('control', {
    confirm: true,
    requestId: 'p08-true-handoff',
    jobId: started.jobId!,
    action: 'handoff-conflict',
    uid: '42',
    revision: refreshed.revision,
    pendingText: refreshed.job!.pending!.text,
    version: refreshed.portfolio?.handoffVersion,
  }, 'tester');

  const settled = await svc.state('BINANCE', 'tester', { pair });
  assert.equal(settled.job?.status, 'stopped');
  assert.equal(settled.job?.pending, null);
  assert.equal(settled.pendingConflict, false);
  assert.equal(svc.readonlyState().inBatch, false);
});

test('CX-KILL-FENCE P1-3: 慢 adlAccount() 占用 commanding 时急停 preemptInFlight() 立即同步停止计划，单批/平仓 FOK 与 executeHedgeTick 严守 killFence 零发单', async t => {
  function fokAccount(st: TestContext, now: () => number) {
    mockCrossExClock(st, now);
    const positions = koruPositionHistory();
    const pos = { GATE: '0', BINANCE: '0', OKX: '0' };
    const readAccount = () => positions.read(accountOf(now(), {
      positions: { ...pos },
      positionsBySymbol: {
        GATE_FUTURE_KORU_USDT: pos.GATE,
        BINANCE_FUTURE_KORU_USDT: pos.BINANCE,
        OKX_FUTURE_KORU_USDT: pos.OKX,
      },
    }));
    function fill(intent: Intent) {
      const v = intent.venue as keyof typeof pos;
      const before = pos[v];
      pos[v] = String(Number(before) + (intent.side === 'BUY' ? 1 : -1) * Number(intent.qty));
      positions.fill(v, before, pos[v], now());
    }
    return { pos, readAccount, fill, rows: positions.rows };
  }

  await t.test('慢 adlAccount 占用 commanding 时同步停止计划', async sub => {
    const dir = mkdtempSync(join(tmpdir(), 'cx-p13-cmd-'));
    let clock = Date.now();
    const adlEntered = signal();
    const releaseAdl = signal();
    const { pos, readAccount, fill } = fokAccount(sub, () => clock);
    let placeCalls = 0;

    const svc = openCrossEx({
      dir,
      assertWriter() {},
      now: () => clock,
      pause: async ms => { clock += ms; },
      holdLocks: async () => ({ release() {} }),
      market: {
        async read() {
          return {
            gate: quoteOf('GATE', 'GATE_FUTURE_KORU_USDT', '100', clock),
            short: quoteOf('BINANCE', 'BINANCE_FUTURE_KORU_USDT', '100', clock),
          };
        },
        async readPair(p) {
          return {
            gate: quoteOf(p.legA.venue, p.legA.symbol, '100', clock),
            short: quoteOf(p.legB.venue, p.legB.symbol, '100', clock),
          };
        },
      },
      clientFactory: (_creds, _fetch, guard) => ({
        account: readAccount,
        async history() { return { orders: [], trades: [] }; },
        async place(intent) {
          guard?.();
          placeCalls++;
          fill(intent);
          return `ord-${placeCalls}`;
        },
        async lookup(intent) {
          return { ...intent, id: `ord-${placeCalls}`, status: 'FILLED', terminal: true, filled: intent.qty, average: '100', at: clock };
        },
        async proveMissing() {},
        async setLeverage() {},
        async adlOrders() { return []; },
        async adlAccount() {
          adlEntered.release();
          await releaseAdl.ready;
          const account = await readAccount();
          const tracked = [LEGACY_KORU_PAIR.legA.symbol, LEGACY_KORU_PAIR.legB.symbol];
          return { account, positions: adlPositions(account, account.uid, tracked) };
        },
      }),
    });
    sub.after(() => { svc.close(); rmSync(dir, { recursive: true, force: true }); });

    await svc.command('setup', {
      confirm: true,
      requestId: 'p13-setup',
      bindingVersion: (await svc.state('BINANCE')).bindingVersion,
      credentials: { key: 'k-0123456789', secret: 's-0123456789' },
    }, 'tester');

    const prev = await svc.preview(makePlan(LEGACY_KORU_PAIR, { mode: 'fok', qty: '2', slice: '1', intervalSec: 5 }), 'tester');
    await svc.command('start', { confirm: true, requestId: 'p13-start', previewId: prev.previewId, mode: 'fok' }, 'tester');
    await svc.tick();
    assert.equal(placeCalls, 2, svc.readonlyState().job?.message);
    await svc.pollAdl();

    const st = await svc.state('BINANCE', 'tester');
    assert.equal(st.job?.status, 'running');
    assert.deepEqual(pos, { GATE: '1', BINANCE: '-1', OKX: '0' });
    assert.match(st.account?.positionVersion ?? '', /^[a-f0-9]{64}$/);

    // 发起开启 ADL 的 rebalance-config 命令并卡在慢 adlAccount()，占住单通道 commanding
    const armPromise = svc.command('rebalance-config', {
      confirm: true,
      requestId: 'p13-arm-adl',
      bindingVersion: st.bindingVersion,
      revision: st.revision,
      authorizationEpoch: st.portfolio?.authorizationEpoch,
      config: { adl: true, pair: pairKey(LEGACY_KORU_PAIR), positionVersion: st.account?.positionVersion },
    }, 'tester');
    await adlEntered.ready;
    assert.equal(svc.readonlyState().commanding, true);

    // 慢 adlAccount() 在途期间触发急停 preemptInFlight()
    const preempt = svc.preemptInFlight();
    assert.equal(preempt.commanding, true);
    assert.equal(preempt.preempted, true);
    const immediateSnap = svc.readonlyState();
    assert.equal(immediateSnap.job?.status, 'stopped', 'commanding 被占用时急停也必须同步将 running 任务迁至 stopped');
    assert.equal(immediateSnap.job?.stopRequested, true);
    assert.equal(immediateSnap.job?.nextAt, null);

    releaseAdl.release();
    await assert.rejects(armPromise, /正在停止|状态已变化/);
    assert.equal((await svc.state('BINANCE', 'tester')).adl?.enabled, false);

    // 推进时钟并连续 tick()：不得再发出第 2 批委托
    clock += 10_000;
    await svc.tick();
    assert.equal(placeCalls, 2, '急停后后续 tick() 必须零发单');
    assert.equal(svc.readonlyState().job?.status, 'stopped');
  });

  const scenarios = ['single-open-fok', 'close-fok', 'hedge-tick', 'missing-identity'] as const;
  for (const scenario of scenarios) await t.test(scenario, async st => {
    const dir = mkdtempSync(join(tmpdir(), `cx-p13-${scenario}-`));
    let clock = Date.parse('2026-12-26T17:00:00Z');
    const { readAccount, fill, rows } = fokAccount(st, () => clock);
    let shortBid = '101.00';
    const placed: Intent[] = [];
    let preemptOnAccount = false;
    let preemption: ReturnType<typeof svc.preemptInFlight> | undefined;

    const svc = openCrossEx({
      dir,
      assertWriter() {},
      now: () => clock,
      pause: async ms => { clock += ms; },
      holdLocks: async () => ({ release() {} }),
      autoResume: false,
      market: {
        async read() {
          const shortQ = quoteOf('BINANCE', 'BINANCE_FUTURE_KORU_USDT', shortBid, clock);
          return {
            gate: quoteOf('GATE', 'GATE_FUTURE_KORU_USDT', '100', clock),
            short: shortQ,
          };
        },
        async readQuote(venue) {
          return venue === 'GATE'
            ? quoteOf('GATE', 'GATE_FUTURE_KORU_USDT', '100', clock)
            : quoteOf('BINANCE', 'BINANCE_FUTURE_KORU_USDT', shortBid, clock);
        },
      },
      clientFactory: (_creds, _fetch, guard) => ({
        async account() {
          if (preemptOnAccount) {
            preemptOnAccount = false;
            preemption = svc.preemptInFlight();
          }
          return readAccount();
        },
        async history() { return { orders: [], trades: [] }; },
        async place(intent) {
          guard?.();
          placed.push(intent);
          fill(intent);
          if (scenario === 'missing-identity') delete rows.GATE;
          if (scenario === 'hedge-tick' && placed.length === 1) shortBid = '90.00';
          return `ord-${placed.length}`;
        },
        async lookup(intent): Promise<Order> {
          return { ...intent, id: `ord-${placed.length}`, status: 'FILLED', terminal: true, filled: intent.qty, average: intent.price || '100', at: clock };
        },
        async proveMissing() {},
        async setLeverage() {},
      }),
    });
    st.after(() => { svc.close(); rmSync(dir, { recursive: true, force: true }); });

    await svc.command('setup', {
      confirm: true,
      requestId: `p13-setup-${scenario}`,
      bindingVersion: (await svc.state('BINANCE')).bindingVersion,
      credentials: { key: 'k-0123456789', secret: 's-0123456789' },
    }, 'tester');

    if (scenario === 'close-fok' || scenario === 'missing-identity') {
      // 同一开仓计划只在持仓证据完整时配平，缺证时无须急停也必须拦住第二腿。
      const openPrev = await svc.preview(makePlan(LEGACY_KORU_PAIR, { mode: 'fok', qty: '1', slice: '1' }), 'tester');
      await svc.command('start', { confirm: true, requestId: 'p13-preopen', previewId: openPrev.previewId, mode: 'fok' }, 'tester');
      await svc.tick();
      if (scenario === 'missing-identity') {
        assert.equal(preemption, undefined);
        assert.deepEqual(placed.map(intent => intent.venue), ['GATE']);
        assert.equal(svc.readonlyState().job?.status, 'review');
        assert.match(svc.readonlyState().job?.message ?? '', /GATE 持仓编号或创建时间缺失或变化，请人工核对/);
        return;
      }
      assert.equal(placed.length, 2, svc.readonlyState().job?.message);
      assert.equal(svc.readonlyState().job?.status, 'completed', svc.readonlyState().job?.message);
      const closePrev = await svc.preview(makePlan(LEGACY_KORU_PAIR, { mode: 'fok', action: 'close', qty: '1', slice: '1' }), 'tester');
      await svc.command('start', { confirm: true, requestId: 'p13-close-start', previewId: closePrev.previewId, mode: 'fok' }, 'tester');
      preemptOnAccount = true;
      await svc.tick();
      assert.equal(placed.length, 2, '平仓 FOK 批内急停不得发出任何委托');
      assert.equal(svc.readonlyState().job?.status, 'stopped');
    } else if (scenario === 'single-open-fok') {
      const openPrev = await svc.preview(makePlan(LEGACY_KORU_PAIR, { mode: 'fok', qty: '1', slice: '1' }), 'tester');
      await svc.command('start', { confirm: true, requestId: 'p13-single-start', previewId: openPrev.previewId, mode: 'fok' }, 'tester');
      preemptOnAccount = true;
      await svc.tick();
      assert.equal(placed.length, 0, '单批开仓 FOK 批内急停不得发出任何委托');
      assert.equal(svc.readonlyState().job?.status, 'stopped');
    } else {
      // 首腿成交后因价差不足进入 pendingHedge，下一轮 executeHedgeTick 读 account() 期间触发急停
      shortBid = '101.00';
      const openPrev = await svc.preview(makePlan(LEGACY_KORU_PAIR, { mode: 'fok', qty: '1', slice: '1', spreadBps: '0' }), 'tester');
      await svc.command('start', { confirm: true, requestId: 'p13-hedge-start', previewId: openPrev.previewId, mode: 'fok' }, 'tester');
      await svc.tick();
      assert.equal(placed.length, 1);
      assert.ok(svc.readonlyState().job?.pendingHedge);

      clock += 2500;
      shortBid = '101.00';
      preemptOnAccount = true;
      await svc.tick();
      assert.equal(placed.length, 1, 'executeHedgeTick 读仓期间急停必须按 killFence 阻断补对冲发单');
      assert.equal(svc.readonlyState().job?.status, 'review');
      assert.equal(svc.readonlyState().job?.stopRequested, true);

      clock += 5000;
      await svc.tick();
      assert.equal(placed.length, 1);
    }
    assert.equal(preemption?.working, true, '触发急停时批内读仓必须仍在进行');
    assert.equal(preemption?.preempted, true, '必须实际触发急停');
  });
});

test('P2-6: market.ts 在 GATE/BINANCE/OKX/BYBIT REST 盘口返回空侧时抛错前写入 q.withdrawnAt = at，超窗或畸形不误写', async t => {
  const baseNow = Date.parse('2026-12-26T18:00:00Z');
  t.mock.timers.enable({ apis: ['Date'], now: baseNow });

  const symbols = [
    { venue: 'GATE' as const, symbol: 'GATE_FUTURE_KORU_USDT' },
    { venue: 'BINANCE' as const, symbol: 'BINANCE_FUTURE_KORU_USDT' },
    { venue: 'OKX' as const, symbol: 'OKX_FUTURE_KORU_USDT' },
    { venue: 'BYBIT' as const, symbol: 'BYBIT_FUTURE_BTC_USDT' },
  ];

  for (const { venue, symbol } of symbols) {
    for (const mode of ['empty-bids', 'empty-asks', 'stale-empty', 'malformed'] as const) {
      const sourceAt = mode === 'stale-empty' ? baseNow - 7000 : baseNow - 400;
      const expectedGateAt = Math.floor(sourceAt / 1000) * 1000;
      const expectedAt = venue === 'GATE' ? expectedGateAt : sourceAt;
      const bids = mode === 'empty-bids' || mode === 'stale-empty' ? [] : mode === 'malformed' ? null : [['99.9', '10']];
      const asks = mode === 'empty-asks' ? [] : [['100.1', '10']];

      const feed = createMarket(async input => {
        const u = new URL(String(input));
        if (u.pathname.endsWith('/crossex/rule/symbols')) {
          return Response.json([{
            symbol,
            exchange_type: venue,
            business_type: 'FUTURE',
            state: 'live',
            delist_time: '0',
            support_cross: 'true',
            support_rpi: 'true',
            lot_size: '1',
            tick_size: '0.01',
            min_size: '1',
            min_notional: '5',
            max_limit_size: '10000',
            max_market_size: '5000',
            default_leverage: '20',
          }]);
        }
        if (u.pathname.endsWith('/crossex/rule/risk_limits')) {
          return Response.json([{
            symbol,
            tiers: [{ tier: '1', min_risk_limit_value: '0', max_risk_limit_value: '100000', maintenance_rate: '0.01', quick_cal_amount: '0', leverage_max: '25' }],
          }]);
        }
        if (venue === 'GATE' && u.pathname.includes('/futures/usdt/contracts/')) {
          return Response.json({
            name: 'KORU_USDT',
            type: 'direct',
            status: 'trading',
            in_delisting: false,
            enable_decimal: true,
            quanto_multiplier: '1',
            mark_price: '100',
            funding_rate: '0.0001',
            funding_next_apply: Math.floor((baseNow + 3_600_000) / 1000),
          });
        }
        if (venue === 'GATE' && u.pathname.includes('/futures/usdt/order_book')) {
          return Response.json({
            update: String(Math.floor(sourceAt / 1000)),
            bids: Array.isArray(bids) ? bids.map(([p, s]) => ({ p, s })) : bids,
            asks: asks.map(([p, s]) => ({ p, s })),
          });
        }
        if (venue === 'BINANCE' && u.pathname.endsWith('/premiumIndex')) {
          return Response.json({ symbol: 'KORUUSDT', markPrice: '100', lastFundingRate: '0.0001', nextFundingTime: baseNow + 3_600_000, time: baseNow });
        }
        if (venue === 'BINANCE' && u.pathname.endsWith('/depth')) {
          return Response.json({ T: sourceAt, bids, asks });
        }
        if (venue === 'OKX' && u.pathname.endsWith('/public/instruments')) {
          return Response.json({ code: '0', data: [{ instId: 'KORU-USDT-SWAP', instType: 'SWAP', ctType: 'linear', ctValCcy: 'KORU', settleCcy: 'USDT', ctVal: '1', state: 'live' }] });
        }
        if (venue === 'OKX' && u.pathname.endsWith('/public/mark-price')) {
          return Response.json({ code: '0', data: [{ instId: 'KORU-USDT-SWAP', markPx: '100', ts: String(baseNow) }] });
        }
        if (venue === 'OKX' && u.pathname.endsWith('/public/funding-rate')) {
          return Response.json({ code: '0', data: [{ instId: 'KORU-USDT-SWAP', fundingRate: '0.0001', nextFundingTime: String(baseNow + 3_600_000), fundingTime: String(baseNow) }] });
        }
        if (venue === 'OKX' && u.pathname.endsWith('/market/books')) {
          return Response.json({ code: '0', data: [{ instId: 'KORU-USDT-SWAP', ts: String(sourceAt), bids, asks }] });
        }
        if (venue === 'BYBIT' && u.pathname.endsWith('/tickers')) {
          return Response.json({ retCode: 0, time: baseNow, result: { category: 'linear', list: [{ symbol: 'BTCUSDT', markPrice: '100', fundingRate: '0.0001', nextFundingTime: String(baseNow + 3_600_000) }] } });
        }
        if (venue === 'BYBIT' && u.pathname.endsWith('/orderbook')) {
          return Response.json({ retCode: 0, result: { s: 'BTCUSDT', ts: sourceAt, b: bids, a: asks } });
        }
        throw new Error(`unexpected url: ${u.toString()}`);
      });

      const q = await feed.readQuoteBySymbol!(symbol, 'LONG', { fresh: true, capacity: false });
      assert.equal(q.bid, null, `${venue}/${mode}`);
      assert.equal(q.ask, null, `${venue}/${mode}`);
      if (mode === 'empty-bids' || mode === 'empty-asks') {
        assert.equal(q.withdrawnAt, expectedAt, `${venue}/${mode} 应写入源时刻 withdrawnAt`);
      } else {
        assert.equal(q.withdrawnAt, undefined, `${venue}/${mode} 不得误写 withdrawnAt`);
      }
    }
  }
});

test('P2-7: supportsQuote 9 所显式稳定币白名单拦截反向与异计价币合约，且放行全部合法线性计价币', async () => {
  const allowed = [
    'GATE_FUTURE_BTC_USDT',
    'GATE_FUTURE_EWY_USDC',
    'BINANCE_FUTURE_BTC_USDT',
    'BINANCE_FUTURE_BTC_USDC',
    'OKX_FUTURE_BTC_USDT',
    'OKX_FUTURE_BTC_USDC',
    'BYBIT_FUTURE_BTC_USDT',
    'BYBIT_FUTURE_BTC_USDC',
    'HYPERLIQUID_FUTURE_BTC_USDC',
    'DERIBIT_FUTURE_BTC_USDC',
    'LIGHTER_FUTURE_BTC_USDC',
    'ASTER_FUTURE_BTC_USDT',
    'ASTER_FUTURE_牛来_USDT',
    'KRAKEN_FUTURE_BTC_USD',
  ];
  for (const sym of allowed) {
    const parsed = parseSymbolInfo(sym);
    assert.ok(parsed, sym);
    assert.equal(supportsQuote(parsed), true, `${sym} 必须放行`);
    assert.equal(parseLegSpec({ venue: parsed.venue, symbol: sym, side: 'LONG' }, '测试腿').symbol, sym);
  }

  const rejected = [
    'GATE_FUTURE_BTC_USD',
    'GATE_FUTURE_ETH_BTC',
    'BINANCE_FUTURE_BTC_USD',
    'BINANCE_FUTURE_ETH_BTC',
    'OKX_FUTURE_BTC_USD',
    'OKX_FUTURE_ETH_BTC',
    'BYBIT_FUTURE_BTC_USD',
    'BYBIT_FUTURE_ETH_BTC',
    'HYPERLIQUID_FUTURE_BTC_USDT',
    'HYPERLIQUID_FUTURE_BTC_USD',
    'DERIBIT_FUTURE_BTC_USD',
    'DERIBIT_FUTURE_BTC_USDT',
    'LIGHTER_FUTURE_BTC_USDT',
    'LIGHTER_FUTURE_BTC_USD',
    'ASTER_FUTURE_BTC_USDC',
    'ASTER_FUTURE_BTC_USD',
    'KRAKEN_FUTURE_BTC_USDT',
    'KRAKEN_FUTURE_BTC_USDC',
  ];
  for (const sym of rejected) {
    const parsed = parseSymbolInfo(sym);
    assert.ok(parsed, sym);
    assert.equal(supportsQuote(parsed), false, `${sym} 必须被白名单拦截`);
    assert.throws(
      () => parseLegSpec({ venue: parsed.venue, symbol: sym, side: 'LONG' }, '主腿'),
      /暂不支持该行情计价币/,
      sym,
    );
    assert.throws(
      () => parsePairConfig({
        legA: { venue: parsed.venue, symbol: sym, side: 'LONG' },
        legB: { venue: 'BINANCE', symbol: 'BINANCE_FUTURE_BTC_USDT', side: 'SHORT' },
        ratioMode: 'qty',
        ratio: '1',
      }),
      /暂不支持该行情计价币/,
      sym,
    );
    await assert.rejects(
      loadBookMultiplier(parsed.venue, async () => Response.json([]), sym),
      /公开数据不完整/,
      sym,
    );
  }

  const catalogRows = [...allowed, ...rejected].map(sym => {
    const p = parseSymbolInfo(sym)!;
    return {
      symbol: sym,
      exchange_type: p.venue,
      business_type: 'FUTURE',
      ...(p.venue === 'HYPERLIQUID' ? { tag: '' } : {}),
      state: 'live',
      delist_time: '0',
      support_cross: 'true',
      support_rpi: 'false',
      lot_size: '0.1',
      tick_size: '0.01',
      min_size: '0.1',
      min_notional: '5',
      max_limit_size: '1000',
      max_market_size: '500',
      default_leverage: '20',
    };
  });
  const kept = filterCatalogRows(catalogRows).map(item => item.symbol).sort();
  assert.deepEqual(kept, [...allowed].sort());
});

test('#106 P1: 旧版 KORU FOK submit 与 executeRebalance 在已见证据下遇 OrderRejected 均落盘 conflict=true 开放 120s handoff-conflict 恢复口', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1_760_100_000_000 });
  const koruPair = LEGACY_OKX_PAIR;

  // 1) 旧版 KORU FOK submit (execution.ts)：place 在途期间 state() 观测到窗口内无号未决候选，随后 place 返回 400 OrderRejected -> pendingConflict=true & conflictHandoffAfter !== null
  {
    const dir = mkdtempSync(join(tmpdir(), 'tp-cx-106-p1-fok-'));
    const placeInFlight = signal();
    const releasePlace = signal();
    let candidateTrades: Array<Record<string, unknown>> = [];
    const fetchMock: typeof fetch = async (input, init) => {
      const u = new URL(String(input));
      const method = (init?.method ?? 'GET').toUpperCase();
      if (method === 'GET' && u.pathname.endsWith('/crossex/accounts')) {
        return Response.json({
          user_id: '42',
          account_mode: 'CROSS_EXCHANGE',
          position_mode: 'SINGLE',
          exchange_type: 'CROSSEX',
          available_margin: '100000',
          margin_balance: '100000',
          initial_margin: '0',
          maintenance_margin: '0',
          initial_margin_rate: '0',
          maintenance_margin_rate: '0',
        });
      }
      if (method === 'GET' && u.pathname.endsWith('/crossex/positions/leverage')) {
        return Response.json({ GATE_FUTURE_KORU_USDT: '20', BINANCE_FUTURE_KORU_USDT: '20', OKX_FUTURE_KORU_USDT: '20' });
      }
      if (method === 'GET' && (u.pathname.endsWith('/crossex/positions') || u.pathname.endsWith('/crossex/open_orders') || u.pathname.endsWith('/crossex/history_orders'))) {
        return Response.json([]);
      }
      if (method === 'GET' && u.pathname.includes('/crossex/orders/')) {
        return Response.json({ label: 'TRADE_ORDER_NOT_FOUND_ERROR', message: 'not found' }, { status: 404 });
      }
      if (method === 'GET' && u.pathname.endsWith('/crossex/history_trades')) {
        return Response.json(candidateTrades);
      }
      if (method === 'POST' && u.pathname.endsWith('/crossex/orders')) {
        const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, string>;
        const nowMs = Date.now();
        candidateTrades = [{
          user_id: '42',
          order_id: '99101',
          transaction_id: '99201',
          text: '',
          symbol: body.symbol,
          exchange_type: body.symbol.split('_FUTURE_')[0],
          side: body.side,
          qty: body.qty,
          price: body.price,
          create_time: String(nowMs),
        }];
        placeInFlight.release();
        await releasePlace.ready;
        return Response.json({ label: 'TRADE_INSUFFICIENT_AVAILABLE_MARGIN_ERROR', message: 'FOK rejected' }, { status: 400 });
      }
      throw new Error(`unexpected request: ${method} ${u.toString()}`);
    };

    const svc = openCrossEx({
      dir,
      assertWriter() {},
      now: () => Date.now(),
      pause: async ms => { t.mock.timers.tick(ms); },
      holdLocks: async () => ({ release() {} }),
      autoResume: false,
      market: {
        async read() {
          const nowMs = Date.now();
          return {
            gate: quoteOf('GATE', 'GATE_FUTURE_KORU_USDT', '100', nowMs),
            short: quoteOf('OKX', 'OKX_FUTURE_KORU_USDT', '101', nowMs),
          };
        },
        async readQuote(venue) {
          const nowMs = Date.now();
          return venue === 'GATE'
            ? quoteOf('GATE', 'GATE_FUTURE_KORU_USDT', '100', nowMs)
            : quoteOf('OKX', 'OKX_FUTURE_KORU_USDT', '101', nowMs);
        },
      },
      clientFactory: (creds, _f, beforeSubmit, expectedUid, _socket, tracked) => {
        const { openMaker: _ws, openAdl: _adl, ...rest } = createClient(
          creds, fetchMock, beforeSubmit, expectedUid, () => { throw new Error('no-ws'); }, tracked,
        );
        return { ...rest, subscribe: async () => () => {} };
      },
    });
    t.after(() => { svc.close(); rmSync(dir, { recursive: true, force: true }); });

    const init = await svc.state('OKX', 'tester', { pair: koruPair });
    await svc.command('setup', {
      confirm: true, requestId: 'p1-fok-setup', bindingVersion: init.bindingVersion,
      credentials: { key: 'k-0123456789', secret: 's-0123456789' },
    }, 'tester');
    const prev = await svc.preview(makePlan(koruPair, { mode: 'fok', short: 'OKX', qty: '2', slice: '1', intervalSec: 5 }), 'tester');
    await svc.command('start', {
      confirm: true, requestId: 'p1-fok-start', previewId: prev.previewId, mode: 'fok',
    }, 'tester');

    const tickRun = svc.tick();
    await placeInFlight.ready;
    await svc.state('OKX', 'tester', { pair: koruPair });
    candidateTrades = [];
    releasePlace.release();
    await tickRun;

    const stAfter = await svc.state('OKX', 'tester', { pair: koruPair });
    assert.ok(stAfter.job?.pending, '冲突拒单必须保留原 pending 严禁清空');
    assert.equal(stAfter.pendingConflict, true, 'execution.ts FOK 拒单与候选证据冲突时必须置 pendingConflict=true');
    assert.ok(typeof stAfter.conflictHandoffAfter === 'number' && stAfter.conflictHandoffAfter > Date.now(), '必须开放 120s handoff-conflict 恢复口');
  }

  // 2) executeRebalance (rebalance.ts)：place 在途已见证据（evidenceSeen=true 且无 unbound candidate）后遇 OrderRejected -> rebalance.pending.conflict=true & rebalanceConflictHandoffAfter !== null
  {
    const dir = mkdtempSync(join(tmpdir(), 'tp-cx-106-p1-reb-'));
    const { openLedger } = await import('../src/crossex/ledger.ts');
    const { setOwnedSymbol } = await import('../src/crossex/pair.ts');
    const { privateReads } = await import('../src/crossex/evidence.ts');
    const {
      DEFAULT_REBALANCE_CONFIG,
      emptyRebalanceState,
      executeRebalance,
      rebalanceAbsentAfter,
      rebalanceConflictHandoffAfter,
    } = await import('../src/crossex/rebalance.ts');
    const genPair = parsePairConfig({
      id: 'btc-eth-reb-p1',
      legA: { venue: 'GATE', symbol: 'GATE_FUTURE_BTC_USDT', side: 'LONG' },
      legB: { venue: 'BINANCE', symbol: 'BINANCE_FUTURE_BTC_USDT', side: 'SHORT' },
      ratioMode: 'qty',
      ratio: '1',
    });
    let rebClock = 1_760_200_000_000;
    const book = openLedger(dir, () => {}, undefined, () => rebClock);
    t.after(() => { book.close(); rmSync(dir, { recursive: true, force: true }); });
    const livePos = { GATE_FUTURE_BTC_USDT: '10', BINANCE_FUTURE_BTC_USDT: '-6' };
    const mkt = () => ({
      gate: quoteOf('GATE', 'GATE_FUTURE_BTC_USDT', '100', rebClock),
      short: quoteOf('BINANCE', 'BINANCE_FUTURE_BTC_USDT', '100', rebClock),
    });
    book.update(s => {
      s.binding = { uid: '42', fingerprint: 'fp' };
      s.activePair = genPair;
      setOwnedSymbol(s, 'GATE_FUTURE_BTC_USDT', '10');
      setOwnedSymbol(s, 'BINANCE_FUTURE_BTC_USDT', '-6');
      s.rebalance = {
        ...emptyRebalanceState(),
        config: { ...DEFAULT_REBALANCE_CONFIG, enabled: true, mode: 'interval', intervalMin: 5, minDeltaUsd: 100, minDriftPct: 1 },
      };
    });

    const rt = {
      book,
      market: { async read() { return mkt(); }, async readPair() { return mkt(); } },
      client: () => ({
        async account() { return accountOf(rebClock, { positionsBySymbol: { ...livePos } }); },
        async history() { return { orders: [], trades: [] }; },
        async place(_intent: Intent, watch?: { record(rows: Array<Record<string, unknown>>): void }) {
          // 模拟发单在途已观测到证据（置 evidenceSeen=true，conflict 仍为 false），随后回包抛 OrderRejected
          watch?.record([{}]);
          rebClock += 500;
          throw new OrderRejected('gateway late reject', false);
        },
        async lookup() { return null; },
        async proveMissing() {},
        async setLeverage() {},
      }),
      now: () => rebClock,
      pause: async () => {},
      stopping: () => false,
      reads: privateReads(book),
      prepareMaker: async () => undefined,
      cancelMaker: async () => {},
    };

    await assert.rejects(executeRebalance(rt, genPair, { auto: true }), /委托拒绝与已见证据不符/);
    const rebPending = book.state.rebalance?.pending;
    assert.ok(rebPending, '调仓冲突拒单必须保留 pending');
    assert.equal(rebPending.evidenceSeen, true);
    assert.equal(rebPending.conflict, true, 'executeRebalance 拒单与已见证据冲突时必须落盘 conflict=true');
    assert.equal(rebalanceAbsentAfter(book.state), null, '有证据时 absentAfter 保持 null');
    assert.equal(rebalanceConflictHandoffAfter(book.state), rebClock + 120_000, '必须开放调仓 120s handoff-conflict 恢复口，消除永久死锁');
  }

  // 3) #124 P2-1: resolvePendingRebalance 在 >120s 查回合法非终态 OPEN 活单时绝不误标 conflict=true（终态成交后正常入账），而 >120s 查无且有证据时兜底升级 conflict=true
  {
    const dir = mkdtempSync(join(tmpdir(), 'tp-cx-124-p2-reb-'));
    const { openLedger } = await import('../src/crossex/ledger.ts');
    const { setOwnedSymbol } = await import('../src/crossex/pair.ts');
    const { privateReads } = await import('../src/crossex/evidence.ts');
    const {
      DEFAULT_REBALANCE_CONFIG,
      emptyRebalanceState,
      rebalanceConflictHandoffAfter,
      resolvePendingRebalance,
    } = await import('../src/crossex/rebalance.ts');
    const genPair = parsePairConfig({
      id: 'btc-eth-reb-p2-124',
      legA: { venue: 'GATE', symbol: 'GATE_FUTURE_BTC_USDT', side: 'LONG' },
      legB: { venue: 'BINANCE', symbol: 'BINANCE_FUTURE_BTC_USDT', side: 'SHORT' },
      ratioMode: 'qty',
      ratio: '1',
    });
    const sentAt = 1_760_300_000_000;
    let rebClock = sentAt + 130_000; // 已超过 REBALANCE_SETTLEMENT_DELAY_MS (120s)
    const book = openLedger(dir, () => {}, undefined, () => rebClock);
    t.after(() => { book.close(); rmSync(dir, { recursive: true, force: true }); });
    const intentText = 't-tp-reb-open120';
    let lookupMode: 'open' | 'filled' | 'null' = 'open';
    const livePos = { GATE_FUTURE_BTC_USDT: '10', BINANCE_FUTURE_BTC_USDT: '-6' };
    const mkt = () => ({
      gate: quoteOf('GATE', 'GATE_FUTURE_BTC_USDT', '100', rebClock),
      short: quoteOf('BINANCE', 'BINANCE_FUTURE_BTC_USDT', '100', rebClock),
    });
    book.update(s => {
      s.binding = { uid: '42', fingerprint: 'fp' };
      s.activePair = genPair;
      setOwnedSymbol(s, 'GATE_FUTURE_BTC_USDT', '10');
      setOwnedSymbol(s, 'BINANCE_FUTURE_BTC_USDT', '-6');
      s.rebalance = {
        ...emptyRebalanceState(),
        config: { ...DEFAULT_REBALANCE_CONFIG, enabled: true, mode: 'interval', intervalMin: 5, minDeltaUsd: 100, minDriftPct: 1 },
        pending: {
          pair: genPair,
          action: 'add',
          targetLeg: 'legB',
          reason: 'rebalance',
          nyDate: '2025-10-12',
          intent: {
            text: intentText,
            venue: 'BINANCE',
            symbol: 'BINANCE_FUTURE_BTC_USDT',
            side: 'SELL',
            qty: '4',
            price: '100',
            orderType: 'LIMIT',
            tif: 'IOC',
            reduceOnly: false,
          },
          orderId: 'ord-open-120',
          reads: 0,
          baseOwned: '-6',
          filled: '0',
          positive: false,
          evidenceSeen: true,
          conflict: false,
          sentAt,
          updatedAt: sentAt,
        },
      };
    });

    const rt = {
      book,
      market: { async read() { return mkt(); }, async readPair() { return mkt(); } },
      client: () => ({
        async account() { return accountOf(rebClock, { positionsBySymbol: { ...livePos } }); },
        async history() { return { orders: [], trades: [] }; },
        async place() { return 'ord-open-120'; },
        async lookup() {
          if (lookupMode === 'null') return null;
          const filled = lookupMode === 'filled';
          return {
            id: 'ord-open-120',
            text: intentText,
            venue: 'BINANCE' as const,
            symbol: 'BINANCE_FUTURE_BTC_USDT',
            orderType: 'LIMIT' as const,
            tif: 'IOC' as const,
            side: 'SELL' as const,
            reduceOnly: false,
            qty: '4',
            price: '100',
            filled: filled ? '4' : '1',
            average: '100',
            fee: '0',
            feeCoin: 'USDT',
            status: filled ? 'FILLED' : 'OPEN',
            terminal: filled,
            at: rebClock,
          };
        },
        async proveMissing() {},
        async setLeverage() {},
      }),
      now: () => rebClock,
      pause: async () => {},
      stopping: () => false,
      reads: privateReads(book),
      prepareMaker: async () => undefined,
      cancelMaker: async () => {},
    };

    // >120s 查到合法非终态 OPEN 活单：保留部分成交进度但绝不误标 conflict=true
    await assert.rejects(resolvePendingRebalance(rt), /调仓委托结果未确认，请按原编号核对，未重发/);
    assert.equal(book.state.rebalance?.pending?.conflict, false, '>120s 合法非终态 OPEN 活单严禁被误标 conflict=true');
    assert.equal(book.state.rebalance?.pending?.filled, '1');
    assert.equal(rebalanceConflictHandoffAfter(book.state), null);

    // 随后订单终态成交 -> 顺利自动结清入账
    lookupMode = 'filled';
    livePos.BINANCE_FUTURE_BTC_USDT = '-10';
    rebClock += 1_000;
    await resolvePendingRebalance(rt);
    assert.equal(book.state.rebalance?.pending, null, '非终态活单终态成交后必须正常自动结清');
    assert.equal(book.state.ownedBySymbol?.BINANCE_FUTURE_BTC_USDT, '-10');

    // 对照：>120s lookup 返回 null 且已有 evidenceSeen -> 兜底升级 conflict=true 开放 120s handoff-conflict 恢复口
    lookupMode = 'null';
    book.update(s => {
      s.rebalance!.pending = {
        pair: genPair,
        action: 'add',
        targetLeg: 'legB',
        reason: 'rebalance',
        nyDate: '2025-10-12',
        intent: {
          text: 't-tp-reb-miss120',
          venue: 'BINANCE',
          symbol: 'BINANCE_FUTURE_BTC_USDT',
          side: 'SELL',
          qty: '2',
          price: '100',
          orderType: 'LIMIT',
          tif: 'IOC',
          reduceOnly: false,
        },
        orderId: null,
        reads: 0,
        baseOwned: '-10',
        filled: '0',
        positive: false,
        evidenceSeen: true,
        conflict: false,
        sentAt,
        updatedAt: sentAt,
      };
    });
    await assert.rejects(resolvePendingRebalance(rt), /调仓委托存在冲突证据/);
    const afterMiss = () => book.state.rebalance?.pending;
    assert.equal(afterMiss()?.conflict, true);
    assert.ok(rebalanceConflictHandoffAfter(book.state) !== null);
  }
});
