import { strict as assert } from 'node:assert';
import { withPositionEvidence } from './crossex-positions-fixture.ts';
import { test } from 'node:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { executeBatch, type Runtime } from '../src/crossex/execution.ts';
import { grantAutoResume } from '../src/crossex/auto-resume.ts';
import { repairGenericResidual } from '../src/crossex/generic-exec.ts';
import { privateReads } from '../src/crossex/evidence.ts';
import { openLedger } from '../src/crossex/ledger.ts';
import { setOwnedSymbol } from '../src/crossex/pair.ts';
import { parsePlan } from '../src/crossex/guards.ts';
import { createMarket, parseTiers, type Market } from '../src/crossex/market.ts';
import { computePairPricing } from '../src/crossex/pair-pricing.ts';
import {
  checkHedge, checkMarketHedge, computePricing, evaluateMaker, evaluatePricing, hedgeLimitForFill, hedgeSize, leverageCheck,
  marketHedgeSize, planHedgeSlice, priceBalance, priceMakerOrder, pricePlan, qtyForAmount, makerHedgeLimit, trackMaker,
} from '../src/crossex/pricing.ts';
import type { Account, Intent, PairConfig, Plan } from '../src/crossex/types.ts';

const gate = 'GATE_FUTURE_KORU_USDT', binance = 'BINANCE_FUTURE_KORU_USDT', okx = 'OKX_FUTURE_KORU_USDT';
const plan: Plan = {
  action: 'open', short: 'BINANCE', qty: '50000', slice: '1000', intervalSec: 60,
  slippageBps: '0', spreadBps: '0', feeBps: '5', capital: '100000', dividend: '0.04',
  gateLeverage: '25', shortLeverage: '20',
};
const tier = (tier: number, min: number, max: number, rate: string, deduction: number, leverage: number) => ({
  tier: String(tier), min_risk_limit_value: String(min), max_risk_limit_value: String(max),
  maintenance_rate: rate, quick_cal_amount: String(deduction), leverage_max: String(leverage),
});
const gateTiers = [tier(1, 0, 1000000, '0.01', 0, 25)];
const shortTiers = [tier(1, 0, 250000, '0.02', 0, 20), tier(2, 250000, 1000000, '0.025', 1250, 20)];

function source(extra?: { symbols?: string[]; headers?: (key: string) => Record<string, string> | undefined; onFetch?: (key: string) => void | Promise<void> }) {
  const now = Date.now(), next = (Math.floor(now / 1000) + 3600) * 1000;
  const ok = (data: unknown) => ({ code: '0', data: [data] });
  const payloads: Record<string, unknown> = {
    symbols: [gate, binance, okx].map(symbol => ({
      symbol, exchange_type: symbol.split('_')[0], support_cross: 'true', business_type: 'FUTURE', state: 'live', delist_time: '0',
      min_size: symbol === gate ? '0.1' : '0.01', min_notional: symbol === binance ? '5' : null,
      lot_size: symbol === gate ? '0.1' : '0.01', tick_size: '0.001', max_limit_size: '100000', max_market_size: '40000', default_leverage: '5',
    })),
    risk_limits: [gate, binance, okx].map(symbol => ({ symbol, tiers: symbol === gate ? gateTiers : shortTiers })),
    open_capacity: [{ symbol: gate, position_side: 'SHORT', available_to_open_notional: 0 }],
    KORU_USDT: {
      name: 'KORU_USDT', type: 'direct', status: 'trading', in_delisting: false, quanto_multiplier: '0.1', mark_price: '10',
      funding_rate: '0', funding_next_apply: next / 1000,
    },
    order_book: { current: now / 1000, update: now / 1000, bids: [{ p: '9.99', s: 10000 }], asks: [{ p: '10', s: 10000 }] },
    depth: { T: now, E: now, bids: [['10', '1000']], asks: [['10.01', '1000']] },
    premiumIndex: { symbol: 'KORUUSDT', time: now, markPrice: '10', lastFundingRate: '-0.0002', nextFundingTime: next },
    fundingInfo: [{ symbol: 'KORUUSDT', fundingIntervalHours: 4 }],
    instruments: ok({ instId: 'KORU-USDT-SWAP', ctType: 'linear', ctValCcy: 'KORU', ctVal: '0.01', state: 'live' }),
    books: ok({ ts: now, bids: [['10', '10', '0', '1']], asks: [['10.01', '50', '0', '1']] }),
    'mark-price': ok({ instId: 'KORU-USDT-SWAP', markPx: '10', ts: now }),
    'funding-rate': ok({ instId: 'KORU-USDT-SWAP', fundingRate: '0.0001', fundingTime: next, nextFundingTime: next + 3600000, ts: now }),
  };
  const calls: string[] = [];
  const feed = createMarket(async (input, init) => {
    const url = new URL(String(input));
    const key = url.pathname.split('/').at(-1)!;
    calls.push(key);
    assert.equal(init?.method ?? 'GET', 'GET');
    assert.ok(init?.signal);
    if (key === 'symbols' || key === 'risk_limits') assert.equal(url.searchParams.get('symbols'), (extra?.symbols ?? [gate, binance, okx]).join(','));
    await extra?.onFetch?.(key);
    const payload = payloads[key];
    const headers = extra?.headers?.(key);
    return typeof payload === 'string' ? new Response(payload, { headers }) : Response.json(payload, { headers });
  });
  const account: Account = {
    uid: '1', at: now, equity: '100000', initialMargin: '0', available: '100000', positions: { GATE: '0', BINANCE: '0', OKX: '0' },
    leverage: { GATE: '25', BINANCE: '20', OKX: '12' }, openBlocked: null, openOrders: [], risks: {},
  };
  return { now, next, feed, calls, payloads, account };
}

const executionPair: PairConfig = {
  id: 'okx-gate-koru', ratio: '1', ratioMode: 'qty',
  legA: { venue: 'OKX', symbol: okx, side: 'SHORT' },
  legB: { venue: 'GATE', symbol: gate, side: 'LONG' },
};

test('通用执行行情仅省无关的独立读取，展示、资金费条件和特殊组合仍取全量', async () => {
  const { feed, calls } = source({ symbols: [gate, okx] });
  for (const [fresh, intervals, execution, pair] of [
    [true, false, 'reduceOnly', executionPair],
    [true, false, 'withCapacity', executionPair],
    [true, false, undefined, executionPair],
    [true, true, 'reduceOnly', executionPair],
    [true, false, 'reduceOnly', { ...executionPair, id: 'exdiv' }],
    [true, false, 'reduceOnly', { ...executionPair, ratioMode: 'notional' }],
    [false, false, 'reduceOnly', executionPair],
  ] as const) {
    calls.length = 0;
    const market = await feed.readPair!(pair, fresh, intervals, execution);
    const direct = fresh && !intervals && !!execution && pair === executionPair;
    assert.equal(calls.includes('funding-rate'), !direct);
    assert.equal(calls.includes('open_capacity'), !direct || execution === 'withCapacity');
    assert.equal(market.gate.funding, direct ? null : '0.0001');
    assert.equal(market.gate.capacityAt > 0, !direct || execution === 'withCapacity');
    assert.equal(market.gate.mark, '10');
    assert.equal(market.gate.error, null);
    assert.equal(market.short.error, null);
  }
});

test('通用首单和对冲不等无关 OKX 资金费，任何一腿开仓容量失败仍拦截，纯只减不读容量', async t => {
  async function run(mode: Plan['mode'], action: Plan['action'], fault?: string, baseline = false,
    repair?: 'add' | 'rollback' | 'close') {
    const dir = mkdtempSync(join(tmpdir(), 'cx-execution-quote-'));
    const book = openLedger(dir, () => {});
    try {
      const writes: { time: number; reads: number; intent: Intent }[] = [];
      let repairing = false;
      const { feed, calls, account, payloads, now } = source({
        symbols: [gate, okx],
        async onFetch(key) {
          if (key === 'funding-rate' && (fault === 'expire-first' || (writes.length && fault === 'expire-hedge'))) {
            t.mock.timers.tick(1200);
            throw new Error('slow funding');
          }
          if (repair && !repairing && writes.length && key === 'mark-price') throw new Error('missing hedge mark');
          if (repairing && key === 'open_capacity' && fault === 'repair-capacity') throw new Error('missing repair capacity');
          if (key === 'funding-rate' && fault === key) {
            await new Promise(resolve => setTimeout(resolve, 120));
            throw new Error('slow funding');
          }
          if (fault === key || (fault === 'hedge-capacity' && writes.length && key === 'open_capacity')) throw new Error('offline');
        },
      });
      if (baseline) {
        // Before the execution hint, readPair always read all public inputs.
        const readPair = feed.readPair!;
        feed.readPair = (p, fresh, intervals) => readPair(p, fresh, intervals);
      }
      (payloads.symbols as Record<string, unknown>[])[0]!.support_rpi = true;
      if (fault?.startsWith('expire-') || fault === 'stale') {
        // The remaining 1s of the 6s book lifetime cannot be renewed by a delayed funding response.
        const at = now - (fault === 'stale' ? 6000 : 5000);
        (payloads.order_book as { update: number }).update = at / 1000;
        (payloads.books as { data: { ts: number }[] }).data[0].ts = at;
      }
      const closing = action === 'close';
      const qty = repair ? '0.2' : '0.1';
      const currentPlan: Plan = { ...plan, pair: executionPair, short: 'OKX', action, mode, qty, slice: '0.1',
        makerLeg: mode === 'fok' ? 'A' : 'B', legALeverage: '12', legBLeverage: '25', spreadBps: '-100', slippageBps: '20' };
      book.update(s => {
        s.binding = { uid: account.uid, fingerprint: 'test' };
        s.activePair = executionPair;
        if (closing) { setOwnedSymbol(s, gate, qty); setOwnedSymbol(s, okx, '-' + qty); }
        s.job = { id: 'quote', plan: currentPlan, status: 'running', message: '', done: '0', batches: 0,
          nextAt: now, createdAt: now, updatedAt: now, validUntil: now + 60000, pending: null, lastOrders: [] };
        if (repair) grantAutoResume(s.job);
      });
      const start = performance.now();
      const runtime: Runtime = {
        checkL205BeforeOpen() {},
        book, market: feed, now: Date.now, reads: privateReads(book), stopping: () => false,
        async pause() { throw new Error('unexpected pause'); }, async cancelMaker() { throw new Error('unexpected cancel'); },
        client: guard => ({
          async account() {
            const current = { ...account, positions: { ...book.state.owned } };
            return repair ? withPositionEvidence(current) : current;
          },
          async place(intent) {
            guard?.();
            writes.push({ time: performance.now() - start, reads: calls.length, intent });
            return String(writes.length);
          },
          async lookup(intent, orderId) {
            return { ...intent, id: orderId!, at: Date.now(), terminal: true, status: 'FILLED', filled: intent.qty, average: intent.price };
          },
          async history() { return { orders: [], trades: [] }; },
          async proveMissing() { throw new Error('unexpected missing'); }, async setLeverage() { throw new Error('unexpected leverage'); },
        }),
      };
      await executeBatch(runtime);
      if (repair) {
        assert.equal(writes.length, 1, book.state.job!.message);
        assert.equal(book.state.job!.status, 'review');
        repairing = true;
        const retry = repairGenericResidual(runtime, () => {}, repair === 'rollback', 3);
        if (fault === 'repair-capacity') await assert.rejects(retry, /规则不符/);
        else assert.equal(await retry, repair === 'rollback' ? 'reduced' : 'hedged');
      }
      return { calls, writes, status: book.state.job!.status, message: book.state.job!.message };
    } finally {
      book.close();
      rmSync(dir, { recursive: true, force: true });
    }
  }
  for (const mode of ['fok', 'maker', 'rpi'] as const) {
    for (const action of ['open', 'close'] as const) {
      const result = await run(mode, action);
      assert.equal(result.writes.length, 2, mode + ' ' + result.message);
      assert.equal(result.status, 'completed', result.message);
      assert.ok(result.writes.every(w => w.intent.reduceOnly === (action === 'close')));
      assert.equal(result.calls.includes('funding-rate'), false);
      assert.equal(result.calls.filter(k => k === 'open_capacity').length, action === 'open' ? 2 : 0);
    }
  }
  for (const fault of ['open_capacity', 'risk_limits', 'books', 'mark-price', 'instruments', 'hedge-capacity']) {
    const r = await run('fok', 'open', fault);
    assert.equal(r.writes.length, fault === 'hedge-capacity' ? 1 : 0, fault + ' ' + r.message);
    assert.notEqual(r.status, 'completed');
  }
  for (const repair of ['add', 'rollback', 'close'] as const) {
    const r = await run('fok', repair === 'close' ? 'close' : 'open', undefined, false, repair);
    assert.equal(r.writes.length, 2, r.message);
    assert.equal(r.writes[1].intent.reduceOnly, repair !== 'add');
    assert.equal(r.calls.filter(k => k === 'open_capacity').length, repair === 'close' ? 0 : repair === 'add' ? 3 : 2);
    assert.equal(r.calls.includes('funding-rate'), false);
  }
  const noCapacity = await run('fok', 'open', 'repair-capacity', false, 'add');
  assert.equal(noCapacity.writes.length, 1);
  for (const baseline of [true, false]) {
    const r = await run('fok', 'open', 'funding-rate', baseline);
    assert.equal(r.writes.length, 2, r.message);
    assert.equal(r.calls.filter(k => k === 'funding-rate').length, baseline ? 2 : 0);
    t.diagnostic(JSON.stringify({ baseline, slowFundingMs: 120, writes: r.writes.map(w => [w.time, w.reads]) }));
  }
  t.mock.timers.enable({ apis: ['Date'], now: 1797759445000 });
  for (const fault of ['expire-first', 'expire-hedge']) {
    const prior = await run('fok', 'open', fault, true);
    const current = await run('fok', 'open', fault);
    assert.equal(prior.writes.length, fault === 'expire-first' ? 0 : 1, prior.message);
    assert.equal(prior.status, fault === 'expire-first' ? 'paused' : 'review', prior.message);
    assert.equal(current.writes.length, 2, current.message);
    assert.equal(current.status, 'completed');
  }
  assert.equal((await run('fok', 'open', 'stale')).writes.length, 0);
});

const maker: Plan = { ...plan, mode: 'rpi', spreadBps: '10', slippageBps: '20' };

test('BTW 通用双腿状态与临发读取协商 Gate 小数张，Bybit 成功码、标记价和资金费独立校验', async t => {
  const now = 1797759445000;
  t.mock.timers.enable({ apis: ['Date'], now });
  const pair: PairConfig = {
    id: 'gate-bybit-btw',
    legA: { venue: 'GATE', symbol: 'GATE_FUTURE_BTW_USDT', side: 'LONG' },
    legB: { venue: 'BYBIT', symbol: 'BYBIT_FUTURE_BTW_USDT', side: 'SHORT' },
    ratioMode: 'qty', ratio: '1',
  };
  const order = { ...plan, pair, qty: '207230', slice: '2070', slippageBps: '10', capital: '500000', gateLeverage: '5', shortLeverage: '2' };
  const symbols = [pair.legA.symbol, pair.legB.symbol];
  const contract = { name: 'BTW_USDT', type: 'direct', status: 'trading', in_delisting: false, enable_decimal: true,
    quanto_multiplier: '100', mark_price: '2.412732', funding_rate: '-0.0115207', funding_next_apply: now / 1000 + 3600 };
  const book = { update: now / 1000, bids: [{ p: '2.41', s: '0.2' }], asks: [{ p: '2.413', s: '20.7' }] };
  const bybit = { s: 'BTWUSDT', ts: now, b: [['2.43', '2070']], a: [['2.44', '3000']] };
  const ticker = { symbol: 'BTWUSDT', markPrice: '2.4321', fundingRate: '-0.0012', nextFundingTime: String(now + 3600000) };
  let code: unknown = 0, category = 'linear';
  const headers = new Map<string, string | null>();
  const feed = createMarket(async (input, init) => {
    const key = new URL(String(input)).pathname.split('/').at(-1)!;
    const decimal = new Headers(init?.headers).get('X-Gate-Size-Decimal');
    headers.set(key, decimal);
    switch (key) {
      case 'symbols': return Response.json(symbols.map(symbol => ({
        symbol, exchange_type: symbol.split('_')[0], business_type: 'FUTURE', state: 'live', delist_time: '0',
        support_cross: true, min_size: '10', min_notional: '5', lot_size: '10', tick_size: '0.001',
        max_limit_size: '100000', max_market_size: '10000', default_leverage: '5',
      })));
      case 'risk_limits': return Response.json(symbols.map(symbol => ({ symbol, tiers: gateTiers })));
      case 'open_capacity': return Response.json([]);
      case 'BTW_USDT': return Response.json(contract);
      case 'order_book': return Response.json(decimal === '1' ? book : { ...book, bids: [{ p: '2.41', s: 0 }] });
      case 'orderbook': return Response.json({ retCode: code, time: now, result: bybit });
      case 'tickers': return Response.json({ retCode: code, time: now, result: { category, list: [ticker] } });
      default: return new Response(null, { status: 404 });
    }
  });
  const price = (m: Market, spreadBps = '0') => computePairPricing(m, { ...order, spreadBps }, null, {}, now);
  for (const fresh of [false, true]) {
    headers.clear();
    const market = await feed.readPair!(pair, fresh);
    assert.equal(headers.size, 7);
    for (const [key, header] of headers) assert.equal(header, ['BTW_USDT', 'order_book'].includes(key) ? '1' : null, key);
    assert.equal(market.gate.error, null);
    assert.deepEqual(market.gate.bids, [['2.41', '20']]);
    assert.deepEqual(market.gate.asks, [['2.413', '2070']]);
    assert.equal(market.short.error, null);
    assert.equal(market.short.mark, '2.4321');
    assert.equal(market.short.markAt, now);
    assert.equal(market.short.funding, '-0.0012');
    assert.equal(market.short.nextFunding, now + 3600000);
    assert.deepEqual(market.short.bids, [['2.43', '2070']]);
    assert.deepEqual(price(market).errors, []);
    assert.equal(price(market).nextB, '2070');
    assert.equal(price(market, '100').waitForSpread, true);
    code = '0';
  }
  bybit.ts = now - 2000;
  assert.deepEqual(price(await feed.readPair!(pair, true)).errors, []);
  bybit.ts--;
  const skew = price(await feed.readPair!(pair, true), '100');
  assert.deepEqual(skew.errors, ['两腿盘口时间差超过 2 秒']);
  assert.equal(skew.waitForSpread, false);
  assert.equal(skew.open, null);
  bybit.ts = now - 6000;
  const stale = price(await feed.readPair!(pair, true), '100');
  assert.match(stale.errors.join(), /BYBIT BTW 盘口缺失或过期/);
  assert.equal(stale.waitForSpread, false);
  bybit.ts = now;
  book.asks[0].s = '20.699999999999999999';
  assert.match(price(await feed.readPair!(pair, true)).errors.join(), /GATE BTW 盘口深度不足/);
  book.asks[0].s = '20.7';
  const lowBudget = computePairPricing(await feed.readPair!(pair, true), { ...order, capital: '1', spreadBps: '100' }, null, {}, now);
  assert.equal(lowBudget.waitForSpread, false);
  assert.match(lowBudget.errors[0], /可用保证金不足/);
  assert.match(lowBudget.errors.at(-1)!, /当前价差/);
  book.bids[0].s = '0';
  assert.equal((await feed.readPair!(pair, true)).gate.bid, null);
  book.bids[0].s = '0.2';
  contract.quanto_multiplier = '0';
  const badGate = (await feed.readPair!(pair, true)).gate;
  assert.equal(badGate.ask, null);
  assert.equal(badGate.mark, '2.412732');
  const read = () => feed.readQuoteBySymbol!(pair.legB.symbol, 'SHORT', { fresh: true });
  for (code of [10001, '00', null, false, '', undefined]) {
    const q = await read();
    assert.equal(q.bid, null);
    assert.equal(q.mark, null);
    assert.equal(q.markAt, 0);
  }
  code = 0;
  category = 'spot';
  assert.equal((await read()).mark, null);
  category = 'linear';
  ticker.symbol = 'BTCUSDT';
  assert.equal((await read()).mark, null);
  bybit.s = 'BTCUSDT';
  assert.equal((await read()).bid, null);
  bybit.s = 'BTWUSDT';
  bybit.ts = NaN; // JSON null，不能用包外 time 续期。
  assert.equal((await read()).bid, null);
});

test('RPI 挂单只抵扣已冻结的 IM，Gate 标记价偏离后的增量浮亏仍需预留', async () => {
  const { feed, account, now } = source();
  const market = await feed.read('BINANCE', true);
  market.gate.rule!.supportRpi = true;
  market.gate.bid = market.gate.bids[0][0] = '10';
  market.gate.ask = market.gate.asks[0][0] = '10.01';
  const request: Plan = { ...plan, mode: 'rpi', qty: '10', slice: '10', gateLeverage: '10', shortLeverage: '10' };
  account.leverage.GATE = account.leverage.BINANCE = '10';
  account.available = '20.4';
  const p = pricePlan(market, request, now, account);
  assert.deepEqual(p.errors, []);
  assert.equal(p.requiredMargin, '20.3');
  account.available = '10.25';
  const track = () => trackMaker(market, request, now, account, p.gateLimit!, p.shortLimit!, '10');
  assert.equal(track(), true);
  market.gate.mark = '9.98';
  assert.equal(track(), false);
  account.available = '10.35';
  assert.equal(track(), true);
});

test('仅 RPI 模式要求 Gate 合约支持 RPI，空腿能力不能替代，旧计划和显式双 FOK 一致', async () => {
  const { feed, payloads, now } = source();
  const contracts = payloads.symbols as Record<string, unknown>[];
  contracts[1].support_rpi = 'true';
  const old = await feed.read('BINANCE', true);
  assert.deepEqual(parsePlan(plan), plan);
  assert.deepEqual(pricePlan(old, parsePlan({ ...plan, mode: 'fok' }), now, null), pricePlan(old, plan, now, null));
  assert.deepEqual(parsePlan(maker), maker);
  for (const mode of [null, 'RPI', '', false, 'ioc', 'POC', ['maker']]) {
    assert.throws(() => parsePlan({ ...plan, mode }), /执行模式/);
  }
  assert.match(pricePlan(old, maker, now, null).errors.join(), /Gate KORU 支持 RPI/);
  for (const value of ['false', 1, 'TRUE', 'true', true]) {
    contracts[0].support_rpi = value;
    const market = await feed.read('BINANCE', true);
    const supported = value === 'true' || value === true;
    assert.equal(pricePlan(market, maker, now, null).errors.length === 0, supported);
    assert.deepEqual(pricePlan(market, parsePlan({ ...maker, mode: 'maker' }), now, null).errors, []);
    assert.deepEqual(pricePlan(market, plan, now, null).errors, []);
  }
});

test('普通 Maker 按整批末档与价差限价，买卖均不穿普通盘口，不追自己的同侧报价，支持无 RPI 规则跟踪', async () => {
  const { feed, now, account } = source();
  const market = await feed.read('BINANCE', true);
  delete market.gate.rule!.supportRpi;
  const request: Plan = { ...maker, mode: 'maker', spreadBps: '0', qty: '1000' };
  const p = pricePlan(market, request, now, account);
  assert.deepEqual([p.errors, p.gateLimit, p.shortLimit, p.shortEstimate], [[], '9.991', null, '10']);
  market.gate.bid = market.gate.bids[0][0] = p.gateLimit!;
  const track = () => trackMaker(market, request, now, account, p.gateLimit!, p.shortLimit, '1000');
  assert.ok(track());
  market.short.bids = [['10', '999.99'], ['9.99', '0.01']];
  assert.equal(track(), false);
  assert.equal(pricePlan(market, request, now, account).gateLimit, '9.99');
  assert.match(pricePlan(market, { ...request, slippageBps: '9' }, now, account).errors.join(), /滑点/);
  account.positions = { GATE: '1000', BINANCE: '-1000', OKX: '0' };
  market.gate.bid = market.gate.bids[0][0] = '9.999';
  const close: Plan = { ...request, action: 'close', spreadBps: '-100' };
  const end = pricePlan(market, close, now, account);
  assert.deepEqual([end.errors, end.gateLimit, end.shortLimit, end.shortEstimate], [[], '10', null, '10.01']);
  assert.ok(trackMaker(market, close, now, account, end.gateLimit!, end.shortLimit, '1000'));
  account.positions.BINANCE = '-999.99';
  assert.match(checkMarketHedge(market.short, close, now, '1000', account).join(), /超出实际可平/);
});

test('KORU 普通 Maker 报价保排位，续挂不追撤单残影，落后回归原上限且不放宽保护', async () => {
  const { feed, now, account } = source();
  const m = await feed.read('BINANCE', true);
  const p: Plan = { ...plan, mode: 'maker', qty: '770', slice: '770', slippageBps: '5' };
  const bid = (price: string) => { m.gate.bid = m.gate.bids[0][0] = price; };
  bid('6.490');
  m.gate.ask = m.gate.asks[0][0] = '6.493';
  m.short.bid = '6.493';
  m.short.bids = [['6.493', '200'], ['6.492', '570']];
  m.gate.mark = m.short.mark = '6.492';
  const initial = pricePlan(m, p, now, account);
  assert.deepEqual([initial.errors, initial.gateLimit, initial.shortEstimate], [[], '6.491', '6.492']);
  const decision = (catchUp = false) => evaluateMaker(m, p, now, account, '6.491', null, '770', '0', { catchUp });
  const repost = (catchUp: boolean) => {
    const r = priceMakerOrder(m, p, now, account, '0', '0', '770', { catchUp, previousPrice: '6.491' });
    assert.equal(r.kind, 'ready');
    return r.pricing.gateLimit;
  };
  assert.equal(repost(false), initial.gateLimit);
  bid('6.491');
  assert.equal(decision().action, 'hold');
  assert.equal(repost(false), '6.491');
  assert.equal(repost(true), '6.492');
  assert.equal(decision(true).action, 'chase');
  bid('6.489');
  assert.equal(decision().action, 'hold', '同侧回落不能撤掉仍安全的活单');
  bid('6.492');
  assert.deepEqual(decision(), { action: 'chase', targetPrice: '6.492', shortEstimate: '6.492' });
  assert.equal(repost(false), '6.492', '一档点差不能穿价');
  m.short.bids[1][0] = '6.490';
  for (const catchUp of [false, true]) {
    assert.deepEqual(decision(catchUp), { action: 'withdraw', reason: 'adverse-price', targetPrice: '6.49', shortEstimate: '6.49' });
    assert.equal(repost(catchUp), '6.49');
  }
  m.short.bids[1][1] = '569';
  assert.equal(decision(true).action, 'withdraw');
  assert.equal(priceMakerOrder(m, p, now, account, '0', '0', '770', { catchUp: true }).kind, 'wait-market');
});

test('普通 Maker 追价前按剩余计划复核容量，不能续挂时保留安全单', async () => {
  const { feed, now, account } = source();
  const m = await feed.read('BINANCE', true);
  const p: Plan = { ...plan, mode: 'maker', qty: '20', slice: '10' };
  m.gate.mark = '9.99';
  m.gate.capacity = '199.90';
  const initial = pricePlan(m, p, now, account);
  assert.deepEqual([initial.errors, initial.gateLimit], [[], '9.991']);
  const pace = { catchUp: true };
  const decision = () => evaluateMaker(m, p, now, account, '9.991', null, '10', '0', pace);
  const next = priceMakerOrder(m, p, now, account, '0', '0', '10', pace);
  assert.equal(next.kind, 'error');
  assert.match(next.error, /容量不足/);
  assert.equal(decision().action, 'hold');
  m.gate.capacity = '200';
  assert.equal(decision().action, 'chase');
  m.gate.capacity = '99';
  assert.equal(decision().action, 'withdraw');
});

test('普通 Maker 降价后按实际挂价校验最低名义，RPI 和 OKX 不采用买一加一档', async () => {
  const { feed, now, account } = source();
  const m = await feed.read('BINANCE', true);
  const p: Plan = { ...plan, mode: 'maker', qty: '1', slice: '1', slippageBps: '5' };
  m.gate.rule!.minNotional = '9.995';
  m.gate.rule!.supportRpi = true;
  assert.match(pricePlan(m, p, now, account).errors.join(), /每批至少/);
  assert.equal(priceMakerOrder(m, p, now, account, '0', '0', '1').kind, 'error');
  assert.equal(pricePlan(m, { ...p, mode: 'rpi' }, now, account).gateLimit, '9.999');
  const ok = await feed.read('OKX', true);
  ok.short.bids = [['10', '1']];
  assert.equal(pricePlan(ok, { ...p, short: 'OKX', shortLeverage: '12' }, now, account).gateLimit, '9.999');
});

test('RPI 建仓按空腿本批末档反推被动买价，Gate 仅防穿价，空腿不足、错腿、跨档或过期拒绝', async () => {
  const { feed, account, now } = source();
  const market = await feed.read('BINANCE', true);
  market.gate.rule!.supportRpi = true;
  market.gate.asks = [['10', '0.1']];
  market.short.bids = [['10', '500'], ['9.99', '500']];
  const quote = (p = maker) => pricePlan(market, p, now, account);
  const full = quote(), half = quote({ ...maker, slice: '500' });
  assert.deepEqual([full.errors, full.next, full.gateLimit, full.shortLimit, full.shortEstimate], [[], '1000', '9.98', null, '9.99']);
  assert.deepEqual([half.gateLimit, half.shortLimit, half.shortEstimate], ['9.99', null, '10']);
  assert.equal(full.open, null);
  assert.match(quote(plan).errors.join(), /深度/);
  assert.equal(quote({ ...maker, spreadBps: '-10000' }).gateLimit, '9.999');
  assert.match(quote({ ...maker, slippageBps: '9.999999999999999999' }).errors.join(), /滑点/);
  assert.match(quote({ ...maker, short: 'OKX' }).errors.join(), /组合不一致/);
  assert.match(pricePlan(market, maker, now + 6000, account).errors.join(), /过期/);
  account.risks.BINANCE = parseTiers([shortTiers[0], tier(2, 250000, 1000000, '0.025', 1250, 5)]);
  assert.match(quote().errors.join(), /风险档位/);
  market.short.bids[1][1] = '499.999999999999999999';
  assert.match(quote().errors.join(), /对冲盘口深度不足/);
});

test('RPI 平仓卖 Gate 买 OKX，按整批末档向上取价，只减不依赖开仓额度且不超空仓', async () => {
  const { feed, now, account } = source();
  const market = await feed.read('OKX', true);
  market.gate.rule!.supportRpi = true;
  market.short.asks = [['10.01', '0.49'], ['10.02', '0.01']];
  market.gate.capacityError = '断源';
  account.positions = { GATE: '0.5', BINANCE: '0', OKX: '-0.5' };
  account.openBlocked = '禁止开仓';
  account.available = '-1';
  const close: Plan = { ...maker, action: 'close', short: 'OKX', qty: '0.5', slice: '0.5' };
  const p = pricePlan(market, close, now, account);
  assert.deepEqual([p.errors, p.gateLimit, p.shortLimit, p.requiredMargin], [[], '10.031', '10.02', '0']);
  assert.equal(pricePlan(market, { ...close, spreadBps: '-10000' }, now, account).gateLimit, '9.991');
  assert.deepEqual(checkHedge(market.short, close, now, '0.5', p.shortLimit!, account), []);
  account.positions.OKX = '-0.49';
  assert.match(checkHedge(market.short, close, now, '0.5', p.shortLimit!, account).join(), /超出实际可平/);
  assert.equal(makerHedgeLimit(market.short, close, p.gateLimit!, '10.2'), '10.02');
  assert.equal(makerHedgeLimit(market.short, close, p.gateLimit!, '10.015'), '10.015');
  market.short.ask = '9.9';
  assert.equal(makerHedgeLimit(market.short, close, p.gateLimit!, p.shortLimit!), '9.919');
});

test('RPI 成交增量按当前空腿步长向下取整，低于起订累积；IOC 按价差、滑点和初始保护价最严者收紧', async () => {
  const { feed, now, account } = source();
  const { short } = await feed.read('BINANCE', true);
  assert.equal(hedgeSize(short, maker, '0.499999999999999999', '10'), '0');
  assert.equal(hedgeSize(short, maker, '0.5', '9.999'), '0');
  assert.equal(hedgeSize(short, maker, '0.509999999999999999', '10'), '0.5');
  assert.equal(hedgeSize(short, { ...maker, action: 'close' }, '0.01', '10'), '0.01');
  short.rule!.step = '0.03';
  assert.equal(hedgeSize(short, maker, '0.5', '10'), '0');
  assert.equal(hedgeSize(short, maker, '0.52', '10'), '0.51');
  assert.equal(makerHedgeLimit(short, maker, '9.98', '9.98'), '9.99');
  assert.equal(makerHedgeLimit(short, maker, '9.98', '9.995'), '9.995');
  short.bid = '10.02';
  assert.equal(makerHedgeLimit(short, maker, '9.98', '9.995'), '10');
  short.bids = [['10.02', '0.3'], ['9.999', '0.21']];
  assert.match(checkHedge(short, maker, now, '0.51', '10', account).join(), /对冲深度/);
  account.leverage.BINANCE = '5';
  assert.match(checkHedge(short, maker, now, '0.51', '9.999', account).join(), /杠杆已变化/);
  assert.throws(() => makerHedgeLimit({ ...short, rule: null }, maker, '9.98', '9.995'), /规则缺失/);
});

test('RPI 分批按实际可能挂价预留 Gate 最低名义额，不能按更高的普通卖一估计', async () => {
  const { feed, now } = source();
  const market = await feed.read('BINANCE', true);
  market.gate.rule!.supportRpi = true;
  market.gate.rule!.minNotional = '10';
  const bounded: Plan = { ...maker, qty: '2.2', slice: '1.2', spreadBps: '0', slippageBps: '0' };
  assert.equal(pricePlan(market, bounded, now, null).next, '1.1');
  assert.match(pricePlan(market, { ...bounded, qty: '2.1' }, now, null).errors.join(), /每批至少 1.1/);
});

test('RPI 跟踪只复查 Gate 剩单容量，不重复预留已冻结金额；未对冲股数也要有可吃深度', async () => {
  const { feed, now, account } = source();
  const market = await feed.read('BINANCE', true);
  market.gate.rule!.supportRpi = true;
  const p = pricePlan(market, maker, now, account);
  account.positions = { GATE: '600', BINANCE: '-500', OKX: '0' };
  market.gate.capacity = '4000';
  // Binance 市价开空双侧缓冲：空腿 IM 257.5 + 20bp 潜在浮亏 10 = 267.5，加 Gate 剩 400 股增量 0.163。
  account.available = '267.5';
  const track = () => trackMaker(market, maker, now, account, p.gateLimit!, p.shortLimit, '500');
  assert.equal(track(), false);
  account.available = '267.663';
  assert.equal(track(), true);
  account.available = '267.66299999';
  assert.equal(track(), false);
  account.available = '267.663';
  market.gate.capacity = '3999.99999999';
  assert.equal(track(), false);
  market.gate.capacity = '4000';
  market.short.bids[0][1] = '499.9';
  assert.equal(track(), false);
  market.short.bids[0][1] = '500';
  assert.equal(track(), true);
  market.short.bid = market.short.bids[0][0] = '10.001';
  assert.equal(track(), false); // 同一价差允许提高 maker 买价，先撤核
  market.short.bid = market.short.bids[0][0] = '10';
  market.gate.at -= 2001;
  assert.equal(track(), false);
  market.gate.at = now;
  market.gate.rule!.supportRpi = false;
  assert.equal(track(), false);
});

test('RPI 只减跟踪不因开仓条件变化撤单，Binance 滑点超限或持仓不足撤核、OKX 原 IOC 上限内失去深度撤核', async () => {
  const { feed, now, account } = source();
  const market = await feed.read('BINANCE', true);
  market.gate.rule!.supportRpi = true;
  const close: Plan = { ...maker, action: 'close', spreadBps: '-10000', qty: '1000', slippageBps: '0' };
  account.positions = { GATE: '500', BINANCE: '-600', OKX: '0' };
  account.available = '-1';
  account.openBlocked = '禁止开仓';
  market.gate.capacityError = '断源';
  const track = () => trackMaker(market, close, now, account, '9.991', null, '600');
  assert.equal(track(), true);
  market.short.asks = [['10.01', '500'], ['10.011', '100']];
  assert.equal(track(), false);
  market.short.asks = [['10.01', '1000']];
  account.positions.BINANCE = '-599';
  assert.equal(track(), false);

  const okxMarket = await feed.read('OKX', true);
  okxMarket.gate.rule!.supportRpi = true;
  okxMarket.short.asks = [['10.01', '1000']];
  const okxClose: Plan = { ...close, short: 'OKX' };
  account.positions = { GATE: '500', BINANCE: '0', OKX: '-600' };
  const trackOkx = () => trackMaker(okxMarket, okxClose, now, account, '9.991', '10.01', '600');
  assert.equal(trackOkx(), true);
  okxMarket.short.ask = okxMarket.short.asks[0][0] = '10.011';
  assert.equal(trackOkx(), false);
});

test('Gate/OKX 原生张数仅乘一次；CrossEx 规则、币安原生深度已为股；资金费按各腿下一期', async () => {
  const { feed, calls, next } = source();
  const [bn, other] = await Promise.all([feed.read('BINANCE', false), feed.read('OKX', false)]);
  assert.deepEqual(bn.gate.asks, [['10', '1000']]);
  assert.deepEqual(bn.short.bids, [['10', '1000']]);
  assert.equal(bn.gate.rule?.maxLimit, '100000');
  assert.equal(bn.gate.rule?.step, '0.1');
  assert.equal(bn.gate.capacity, null);
  assert.equal(bn.gate.capacityError, null);
  assert.deepEqual(other.short.bids, [['10', '0.1']]);
  assert.deepEqual(other.short.asks, [['10.01', '0.5']]);
  assert.deepEqual([bn.gate.funding, bn.short.funding, other.short.funding], ['0', '-0.0002', '0.0001']);
  assert.equal(other.short.nextFunding, next);
  await feed.read('BINANCE', true);
  for (const key of ['order_book', 'open_capacity', 'KORU_USDT', 'depth', 'premiumIndex', 'symbols', 'risk_limits']) {
    assert.equal(calls.filter(c => c === key).length, 2, key);
  }
});

test('等股 50 万 + 50 万，挂单预留两次、持仓一次、第二档扣速算额；手续费、股息、资金费分开', async () => {
  const { feed, now } = source();
  const market = await feed.read('BINANCE', true);
  assert.equal(qtyForAmount(market, '500000'), '50000');
  const p = pricePlan(market, plan, now, null);
  assert.deepEqual(p.errors, []);
  assert.equal(p.batches, 50);
  assert.equal(p.next, '1000');
  assert.equal(p.orderIM, '46500');
  assert.equal(p.positionIM, '45750');
  assert.equal(p.positionMM, '17000');
  assert.equal(p.requiredMargin, '46500');
  assert.equal(p.short?.tier, 2);
  assert.equal(market.short.rule?.defaultLeverage, '5');
  assert.equal(p.short?.maxLeverage, '20');
  assert.equal(p.open?.fee, '10');
  assert.equal(p.close?.gross, '-20');
  assert.equal(p.roundTripFee, '20');
  assert.equal(p.roundTripPnl, '-40');
  assert.equal(p.dividendPnl, '2000');
  assert.ok(pricePlan(market, { ...plan, capital: '46499.99999999999999999' }, now, null).errors.length);
});

test('共同步长取最小公倍数，金额和深度均不向上舍入；拆分须保留全部余单最低数量', async () => {
  const { feed, now } = source();
  const market = await feed.read('BINANCE', true);
  market.short.rule!.step = '0.03';
  assert.equal(qtyForAmount(market, '11.999999999999999999'), '0.9');
  market.gate.rule!.min = '3';
  const split = { ...plan, qty: '9', slice: '3.9' };
  for (const done of ['0', '3', '6']) {
    const p = pricePlan(market, split, now, null, done);
    assert.deepEqual([p.step, p.next, p.errors], ['0.3', '3', []]);
  }
  assert.ok(pricePlan(market, { ...split, slice: '4' }, now, null).errors.length);
  assert.ok(pricePlan(market, { ...split, qty: '8.7' }, now, null).errors.length);
  market.short.bids[0][1] = '2.999999999999999999';
  const p = pricePlan(market, split, now, null);
  assert.equal(p.open, null);
  assert.equal(p.roundTripPnl, null);
  assert.equal(p.requiredMargin, null);
  assert.ok(p.errors.length);
  market.short.rule!.maxLimit = '2.99';
  assert.match(pricePlan(market, split, now, null).errors.join(), /单笔/);
});

test('VWAP 按整批、两腿限价按最坏深度和 tick；单纯未达价差才可等待', async () => {
  const { feed, now } = source();
  const market = await feed.read('BINANCE', true);
  market.gate.asks = [['10', '900'], ['10.01', '100']];
  market.short.bids = [['10.01', '500'], ['10', '500']];
  market.short.bid = '10.01';
  market.short.asks = [['10.02', '1000']];
  market.short.ask = '10.02';
  const p = pricePlan(market, { ...plan, slippageBps: '20' }, now, null);
  assert.equal(p.waitForSpread, true);
  assert.equal(Number(p.open?.gateVwap), 10.001);
  assert.equal(Number(p.open?.shortVwap), 10.005);
  assert.ok(Number(p.open?.spreadBps) > 0 && Number(p.worstBps) < 0);
  const permitted = pricePlan(market, { ...plan, slippageBps: '20', spreadBps: '-15' }, now, null);
  assert.deepEqual(permitted.errors, []);
  assert.ok(Number(permitted.worstBps) >= -15);
  assert.ok(Number(permitted.gateLimit) >= 10.01 && Number(permitted.gateLimit) <= 10.02);
  assert.ok(Number(permitted.shortLimit) <= 10 && Number(permitted.shortLimit) >= 9.99);
  const tooFar = pricePlan(market, { ...plan, slippageBps: '9.999999999999999999' }, now, null);
  assert.match(tooFar.errors.join(), /滑点/);
  assert.equal(tooFar.waitForSpread, false);
  market.short.capacity = '0';
  assert.equal(pricePlan(market, { ...plan, slippageBps: '20' }, now, null).waitForSpread, false);
});

test('交易所源时间、两腿同步、标记与规则时效独立；盘口旧值不因响应刚到而恢复', async () => {
  const { now, payloads, feed } = source();
  (payloads.order_book as {update:number}).update = (now - 6100) / 1000;
  const market = await feed.read('BINANCE', true);
  const problems = () => pricePlan(market, plan, now, null).errors.join();
  assert.match(problems(), /盘口缺失或过期/);
  market.gate.at = now - 2001;
  assert.match(problems(), /两腿盘口/);
  market.gate.at = now;
  for (const patch of [{ at: now + 1001 }, { markAt: now - 12000 }, { ruleAt: now - 30000 }, { capacityAt: now - 6000 }]) {
    const copy: Market = { ...market, short: { ...market.short, ...patch } };
    assert.ok(pricePlan(copy, plan, now, null).errors.length);
  }
  assert.equal(problems(), '');
  payloads.depth = 'broken-json';
  payloads.premiumIndex = { symbol: 'BTCUSDT', time: now, markPrice: '10' };
  const broken = await feed.read('BINANCE', true);
  assert.equal(broken.gate.mark, '10');
  assert.equal(broken.short.mark, null);
  assert.equal(broken.short.bid, null);
  assert.equal(qtyForAmount(broken, '500000'), null);
  assert.ok(pricePlan(broken, plan, now, null).errors.length);
});

test('限额按方向与原始数值读取；开仓拒绝无效容量，减仓不依赖可用额、容量、杠杆限制', async () => {
  const { feed, now, payloads, account } = source();
  payloads.open_capacity = '[{"symbol":"BINANCE_FUTURE_KORU_USDT","position_side":"SHORT","available_to_open_notional":499999.99999999999999}]';
  const limited = await feed.read('BINANCE', true);
  assert.equal(limited.short.capacity, '499999.99999999999999');
  assert.match(pricePlan(limited, plan, now, null).errors.join(), /容量不足/);
  payloads.open_capacity = [{ symbol: gate, position_side: 'LONG' }];
  const market = await feed.read('BINANCE', true);
  assert.ok(market.gate.capacityError);
  assert.match(pricePlan(market, plan, now, null).errors.join(), /容量/);
  const close = { ...plan, action: 'close' as const, spreadBps: '-25' };
  account.positions = { GATE: '50000', BINANCE: '-50000', OKX: '0' };
  account.available = '-5000';
  account.openBlocked = '禁止开仓';
  account.leverage.GATE = '50';
  const p = pricePlan(market, close, now, account);
  assert.deepEqual(p.errors, []);
  assert.deepEqual([p.gateLimit, p.shortLimit, p.orderIM], ['9.99', '10.01', '0']);
  assert.deepEqual(checkHedge(market, close, now, p.next, p.shortLimit!), []);
});

test('实盘按累计仓位档位、私有杠杆、已成交后的剩余额度检查，风险档断档拒绝', async () => {
  const { account, now, feed } = source();
  const market = await feed.read('BINANCE', true);
  account.positions.GATE = '49000';
  account.positions.BINANCE = '-49000';
  market.gate.capacity = '10000';
  account.available = '930';
  const preview = () => pricePlan(market, plan, now, account, '49000');
  assert.deepEqual(preview().errors, []);
  account.available = '929.9999';
  assert.match(preview().errors.join(), /保证金不足/);
  account.available = '930';
  account.risks.BINANCE = parseTiers([shortTiers[0], tier(2, 250000, 1000000, '0.025', 1250, 10)]);
  assert.match(preview().errors.join(), /风险档位/);
  assert.throws(() => parseTiers([shortTiers[0], tier(2, 250001, 1000000, '0.025', 1250, 10)]));
  account.leverage.BINANCE = '10';
  assert.match(preview().errors.join(), /实际杠杆/);
  account.openBlocked = '已禁止';
  assert.match(preview().errors.join(), /已禁止/);
});

test('调杠杆按目标腿标记名义额取专属档，超过边界一个最小单位立即换档，超出末档不退回公开档', async () => {
  const { account, now, feed } = source();
  const market = await feed.read('BINANCE', true);
  account.positions = { GATE: '151.8', BINANCE: '-151.8', OKX: '0' };
  account.leverage.BINANCE = '5';
  account.available = '502.69';
  account.risks.BINANCE = parseTiers([tier(1, 0, 1518, '0.01', 0, 20), tier(2, 1518, 2000, '0.02', 0, 10)]);
  const check = (target = '20') => leverageCheck(market, account, 'BINANCE', target, now);
  assert.deepEqual(check(), { error: null, maxLeverage: '20', additionalIM: '0' });
  account.positionMaxLeverage = { BINANCE: '25' };
  assert.equal(check().maxLeverage, '20');
  account.positionMaxLeverage.BINANCE = '10';
  assert.equal(check().maxLeverage, '10');
  assert.match(check().error!, /上限/);
  account.positionMaxLeverage.BINANCE = null;
  assert.match(check('10').error!, /上限无效/);
  delete account.positionMaxLeverage;
  market.short.mark = '10.000000000000000000000001';
  assert.match(check().error!, /风险档位上限/);
  assert.deepEqual(check('10'), { error: null, maxLeverage: '10', additionalIM: '0' });
  market.short.mark = '14';
  assert.match(check('10').error!, /超出风险档位/);
  delete account.risks.BINANCE;
  assert.equal(check().error, null);
  account.openBlocked = '禁止开仓';
  assert.match(check().error!, /保证金率/);
});

test('降低杠杆只检查该腿新增持仓 IM，精确到可用保证金末位', async () => {
  const { account, now, feed } = source();
  const market = await feed.read('BINANCE', true);
  account.positions = { GATE: '151.8', BINANCE: '-151.8', OKX: '0' };
  account.available = '227.699999999999999999999999999999999999';
  const check = () => leverageCheck(market, account, 'BINANCE', '5', now);
  assert.match(check().error!, /可用保证金不足/);
  assert.equal(check().additionalIM, '227.7');
  account.available = '227.7';
  assert.equal(check().error, null);
  assert.match(leverageCheck(market, account, 'GATE', '5', now).error!, /可用保证金不足/);
});

test('调整杠杆只用所选合约新鲜规则和实仓标记价，空仓首档不依赖盘口与标记价', async () => {
  const { account, now, feed } = source();
  const market = await feed.read('OKX', true);
  const check = (target = '5') => leverageCheck(market, account, 'OKX', target, now);
  assert.match(leverageCheck(market, account, 'BINANCE', '5', now).error!, /切换/);
  for (const bad of ['0', '01', '2.5', '1e1', '1000']) assert.match(check(bad).error!, /整数/);
  market.short.mark = null;
  market.short.bid = null;
  account.available = '-1';
  assert.deepEqual(check(), { error: null, maxLeverage: '20', additionalIM: '0' });
  assert.match(check('21').error!, /风险档位上限/);
  account.positions = { GATE: '1', BINANCE: '0', OKX: '-1' };
  assert.match(check().error!, /标记价/);
  market.short.mark = '10';
  market.short.markAt = now - 12000;
  assert.match(check().error!, /标记价/);
  market.short.markAt = now;
  market.short.ruleAt = now - 30000;
  assert.match(check().error!, /规则/);
  market.short.ruleAt = now;
  account.at = now - 6000;
  assert.match(check().error!, /账户现场已过期/);
});

test('首腿成交后只校验对冲腿原保护价，不随新行情放宽；换场所或盘口回退均拒绝', async () => {
  const { feed, now } = source();
  const market = await feed.read('BINANCE', true);
  market.gate.error = '首腿断源';
  const check = () => checkHedge(market, plan, now, '1000', '10');
  assert.deepEqual(check(), []);
  market.short.bids = [['10', '999.99'], ['9.999', '0.01']];
  assert.match(check().join(), /原保护价/);
  market.short.venue = 'OKX';
  assert.match(check().join(), /场所/);
  market.short.at -= 6001;
  assert.match(check().join(), /过期/);
});

test('Gate 已成交，空腿 20× 变为 5× 须停；后续批次才会跨档时本批仍能对冲', async () => {
  const { account, feed, now, payloads } = source();
  let market = await feed.read('BINANCE', false);
  account.positions.GATE = '1000';
  const hedge = () => checkHedge(market, plan, now, '1000', '10', account);
  assert.deepEqual(hedge(), []);
  payloads.risk_limits = [{ symbol: gate, tiers: gateTiers }, { symbol: binance, tiers: [tier(1, 0, 250000, '0.02', 0, 5)] }];
  market = await feed.read('BINANCE', true);
  assert.match(hedge().join(), /风险档位/);
  account.risks.BINANCE = parseTiers([shortTiers[0], tier(2, 250000, 1000000, '0.025', 1250, 5)]);
  assert.deepEqual(hedge(), []);
  account.positions.BINANCE = '-24500';
  account.positions.GATE = '25500';
  assert.match(hedge().join(), /风险档位/);
  account.positions.BINANCE = '0';
  account.positions.GATE = '1000';
  account.available = '515';
  assert.deepEqual(hedge(), []);
  market.short.mark = '10.1';
  assert.match(hedge().join(), /保证金不足/);
});

test('保证金逐腿取峰值，Gate 成交后预留空腿建仓费和浮亏，预览与临发共用精确边界', async () => {
  const { account, feed, now } = source();
  const market = await feed.read('BINANCE', true);
  const input = { ...plan, qty: '1000', feeBps: '7.5', spreadBps: '-500' };
  market.short.bid = market.short.bids[0][0] = '9.8';
  account.available = '1120';
  const p = pricePlan(market, input, now, account);
  assert.equal(p.orderIM, '919.7');
  assert.equal(p.positionIM, '915');
  // Gate 415，空腿 max(504.7, 507.5 + 7.35) + 200。
  assert.equal(p.requiredMargin, '1129.85');
  assert.match(p.errors.join(), /保证金不足/);
  assert.equal(pricePlan(market, { ...input, feeBps: '0' }, now, account).requiredMargin, '1129.85');
  assert.equal(pricePlan(market, { ...input, feeBps: '10' }, now, account).requiredMargin, '1134.8');
  account.available = '1129.849999999999999999';
  assert.match(pricePlan(market, input, now, account).errors.join(), /保证金不足/);
  account.available = '1129.85';
  assert.deepEqual(pricePlan(market, input, now, account).errors, []);
  account.positions.GATE = '1000';
  account.available = '714.85';
  const hedge = () => checkHedge(market, input, now, p.next, p.shortLimit!, account);
  assert.deepEqual(hedge(), []);
  account.available = '714.849999999999999999';
  assert.match(hedge().join(), /保证金不足/);
});

test('已有空仓本批升档，按累计 MM 扣旧档实际占用计算剩余需求', async () => {
  const { account, feed, now } = source();
  const market = await feed.read('BINANCE', true);
  account.positions.GATE = '24500';
  account.positions.BINANCE = '-24500';
  account.risks.BINANCE = parseTiers([shortTiers[0], tier(2, 250000, 1000000, '0.10', 20000, 20)]);
  const input = { ...plan, qty: '25500' };
  const estimate = () => pricePlan(market, input, now, account, '24500');
  // 旧仓 MM 5083.75，升档后 MM 5691.25，另预留成交费 7.5，空腿共需 615。
  account.available = '1029.9999';
  assert.match(estimate().errors.join(), /保证金不足/);
  account.available = '1030';
  assert.equal(estimate().requiredMargin, '1030');
  assert.deepEqual(estimate().errors, []);
  account.positions.GATE = '25500';
  account.available = '614.9999';
  assert.match(checkHedge(market, input, now, '1000', '10', account).join(), /保证金不足/);
  account.available = '615';
  assert.deepEqual(checkHedge(market, input, now, '1000', '10', account), []);
});

test('部分平仓以实际剩余股数检查两腿最小量，分时进度只扣未完成部分，清仓可放行', async () => {
  const { account, feed, now } = source();
  const market = await feed.read('BINANCE', true);
  market.short.rule!.min = '3';
  account.positions.GATE = '9';
  account.positions.BINANCE = '-9';
  const close = { ...plan, action: 'close' as const, spreadBps: '-50', qty: '8', slice: '4' };
  assert.match(pricePlan(market, close, now, account).errors.join(), /部分平仓后余量/);
  const all = pricePlan(market, { ...close, qty: '9' }, now, account);
  assert.deepEqual(all.errors, []);
  assert.equal(all.requiredMargin, '0');
  assert.equal(all.next, '3');
  assert.deepEqual(pricePlan(market, { ...close, qty: '6' }, now, account).errors, []);
  account.positions.GATE = '6';
  account.positions.BINANCE = '-6';
  assert.deepEqual(pricePlan(market, { ...close, qty: '6' }, now, account, '3').errors, []);
  assert.match(pricePlan(market, close, now, account, '4').errors.join(), /部分平仓后余量/);
});

test('HTTP Date 整秒截断不误判过期且 1 秒去重缓存生效，Age 头真实反映过期且 fresh 绕过缓存', async () => {
  const realNow = Date.now;
  let clock = 1_700_000_000_950;
  Date.now = () => clock;
  try {
    let headerDate: string | null = new Date(1_700_000_000_000).toUTCString();
    let capacityAge: string | null = null;
    let responseClock = 1_700_000_001_050;
    const { feed, calls, payloads } = source({
      async onFetch() {
        await Promise.resolve();
        clock = responseClock;
      },
      headers(key) {
        const h: Record<string, string> = {};
        if (headerDate !== null) h.date = headerDate;
        if (key === 'open_capacity' && capacityAge !== null) h.age = capacityAge;
        return h;
      },
    });
    const first = await feed.read('BINANCE', false);
    assert.equal(first.gate.capacityAt, 1_700_000_000_950);
    assert.equal(first.short.capacityAt, 1_700_000_000_950);
    assert.deepEqual(pricePlan(first, plan, 1_700_000_006_949, null).errors, []);
    assert.match(pricePlan(first, plan, 1_700_000_006_950, null).errors.join(), /开仓容量过期/);

    clock = 1_700_000_001_500;
    const countAfterFirst = calls.length;
    const cached = await feed.read('BINANCE', false);
    assert.equal(calls.length, countAfterFirst);
    assert.equal(cached.short.intervalHours, 4);
    assert.equal(cached.gate.capacityAt, 1_700_000_000_950);

    capacityAge = '2';
    responseClock = 1_700_000_001_550;
    const freshSnap = await feed.read('BINANCE', true);
    assert.ok(calls.length > countAfterFirst);
    assert.equal(freshSnap.gate.capacityAt, 1_699_999_998_999);
    const countAfterFresh = calls.length;
    clock = 1_700_000_001_800;
    const stillCached = await feed.read('BINANCE', false);
    assert.equal(calls.length, countAfterFresh);
    assert.equal(stillCached.gate.capacityAt, 1_700_000_000_950);

    clock = 1_700_000_002_100;
    responseClock = 1_700_000_002_150;
    headerDate = new Date(1_700_000_002_000).toUTCString();
    capacityAge = '6';
    (payloads.order_book as { update: number }).update = clock / 1000;
    (payloads.depth as { T: number }).T = clock;
    (payloads.premiumIndex as { time: number }).time = clock;
    const aged = await feed.read('BINANCE', false);
    assert.equal(aged.gate.capacityAt, 1_699_999_996_100);
    assert.match(pricePlan(aged, plan, 1_700_000_003_000, null).errors.join(), /开仓容量过期/);

    clock = 1_700_000_004_000;
    responseClock = 1_700_000_004_050;
    capacityAge = 'invalid';
    headerDate = null;
    const noDate = await feed.read('BINANCE', true);
    assert.equal(noDate.gate.capacityAt, 1_700_000_004_000);
    assert.equal(calls.filter(key => key === 'fundingInfo').length, 1);
    assert.equal(noDate.short.intervalHours, undefined);
  } finally {
    Date.now = realNow;
  }
});

test('缺失 Date 或服务端时钟领先时，Age 仍受本机 start - ageMs 约束并触发容量过期', async () => {
  const realNow = Date.now;
  let clock = 1_700_000_010_000;
  Date.now = () => clock;
  try {
    let headerDate: string | null = null;
    let capacityAge: string | null = '8';
    let responseClock = clock + 50;
    const { feed, payloads } = source({
      async onFetch() {
        await Promise.resolve();
        clock = responseClock;
      },
      headers(key) {
        const h: Record<string, string> = {};
        if (headerDate !== null) h.date = headerDate;
        if (key === 'open_capacity' && capacityAge !== null) h.age = capacityAge;
        return h;
      },
    });

    const startNoDate = clock;
    const missingDate = await feed.read('BINANCE', true);
    assert.equal(missingDate.gate.capacityAt, startNoDate - 8000);
    assert.equal(missingDate.short.capacityAt, startNoDate - 8000);
    assert.deepEqual(
      pricePlan(missingDate, plan, startNoDate, null).errors,
      ['GATE 开仓容量过期', 'BINANCE 开仓容量过期'],
    );

    const startFast = 1_700_000_012_000;
    clock = startFast;
    responseClock = startFast + 50;
    (payloads.order_book as { update: number }).update = startFast / 1000;
    (payloads.depth as { T: number }).T = startFast;
    (payloads.premiumIndex as { time: number }).time = startFast;
    headerDate = new Date(startFast + 6000).toUTCString();
    capacityAge = '6';
    const fastServer = await feed.read('BINANCE', true);
    assert.equal(fastServer.gate.capacityAt, startFast - 6000);
    assert.equal(fastServer.short.capacityAt, startFast - 6000);
    assert.deepEqual(pricePlan(fastServer, plan, startFast - 1, null).errors, []);
    assert.deepEqual(
      pricePlan(fastServer, plan, startFast, null).errors,
      ['GATE 开仓容量过期', 'BINANCE 开仓容量过期'],
    );
  } finally {
    Date.now = realNow;
  }
});

test('readQuote 按需跳过容量与 OKX 资金费，readRule 仅请求合约规则与风险档位', async () => {
  const { feed, calls, payloads } = source();
  const okxQuote = await feed.readQuote!('OKX', { fresh: true, capacity: false, funding: false });
  assert.deepEqual([...calls].sort(), ['books', 'instruments', 'mark-price', 'risk_limits', 'symbols']);
  assert.equal(okxQuote.venue, 'OKX');
  assert.equal(okxQuote.error, null);
  assert.equal(okxQuote.capacity, null);
  assert.equal(okxQuote.capacityAt, 0);
  assert.equal(okxQuote.capacityError, null);
  assert.equal(okxQuote.funding, null);
  assert.equal(okxQuote.nextFunding, null);
  assert.equal(okxQuote.bid, '10');
  assert.equal(okxQuote.mark, '10');
  assert.equal(okxQuote.rule?.step, '0.01');

  calls.length = 0;
  const bnQuote = await feed.readQuote!('BINANCE', { fresh: true, capacity: false, funding: false });
  assert.deepEqual([...calls].sort(), ['depth', 'premiumIndex', 'risk_limits', 'symbols']);
  assert.equal(bnQuote.capacity, null);
  assert.equal(bnQuote.capacityAt, 0);
  assert.equal(bnQuote.capacityError, null);
  assert.equal(bnQuote.error, null);

  calls.length = 0;
  const gateQuote = await feed.readQuote!('GATE', { fresh: true, capacity: true, funding: false });
  assert.deepEqual([...calls].sort(), ['KORU_USDT', 'open_capacity', 'order_book', 'risk_limits', 'symbols']);
  assert.ok(gateQuote.capacityAt > 0);
  assert.equal(gateQuote.capacityError, null);
  assert.equal(gateQuote.error, null);

  calls.length = 0;
  const okxRule = await feed.readRule!('OKX', true);
  assert.deepEqual([...calls].sort(), ['risk_limits', 'symbols']);
  assert.equal(okxRule.rule?.step, '0.01');
  assert.equal(okxRule.rule?.tiers.length, 2);
  assert.ok(okxRule.ruleAt > 0);

  calls.length = 0;
  payloads.risk_limits = 'broken';
  const brokenRule = await feed.readRule!('BINANCE', true);
  assert.deepEqual([...calls].sort(), ['risk_limits', 'symbols']);
  assert.deepEqual(brokenRule, { rule: null, ruleAt: 0 });
});

test('evaluatePricing(computePricing(...)) 与 pricePlan 逐字段和错误顺序完全等价', async () => {
  const { feed, now, account } = source();
  const market = await feed.read('BINANCE', true);
  const base = computePricing(market, plan, account);
  assert.deepEqual(base.staticErrors, []);
  assert.equal(base.belowSpread, false);
  assert.equal(base.opening, true);
  for (const t of [now - 1001, now, now + 5999, now + 6000, now + 12000, now + 30000]) {
    assert.deepEqual(evaluatePricing(base, market, account, t), pricePlan(market, plan, t, account));
  }
  assert.deepEqual(base.staticErrors, []);

  // belowSpread：新鲜时 waitForSpread=true，过期后翻转 false，再回查新鲜仍为 true（无状态污染）
  const spreadMarket: Market = {
    gate: { ...market.gate, asks: [['10', '900'], ['10.01', '100']] },
    short: { ...market.short, bid: '10.01', bids: [['10.01', '500'], ['10', '500']], ask: '10.02', asks: [['10.02', '1000']] },
  };
  const spreadPlan: Plan = { ...plan, slippageBps: '20' };
  const spreadBase = computePricing(spreadMarket, spreadPlan, null);
  assert.equal(spreadBase.belowSpread, true);
  assert.deepEqual(spreadBase.staticErrors, []);
  assert.deepEqual(evaluatePricing(spreadBase, spreadMarket, null, now), pricePlan(spreadMarket, spreadPlan, now, null));
  assert.equal(evaluatePricing(spreadBase, spreadMarket, null, now).waitForSpread, true);
  assert.deepEqual(evaluatePricing(spreadBase, spreadMarket, null, now + 6000), pricePlan(spreadMarket, spreadPlan, now + 6000, null));
  assert.equal(evaluatePricing(spreadBase, spreadMarket, null, now + 6000).waitForSpread, false);
  assert.equal(evaluatePricing(spreadBase, spreadMarket, null, now).waitForSpread, true);

  // 混合静态、时间与尾部价差错误：核对错误精确顺序与克隆回退路径
  const mixedMarket: Market = {
    gate: { ...spreadMarket.gate, error: '门户降级', at: now - 2500 },
    short: { ...spreadMarket.short, venue: 'OKX', capacityError: '容量异常' },
  };
  const mixedAccount: Account = {
    ...account,
    available: '10',
    openBlocked: '已限制开仓',
    leverage: { ...account.leverage, BINANCE: '5' },
    openOrders: [{
      id: 'o1', venue: 'GATE', side: 'BUY', qty: '1', price: '10', reduceOnly: false, text: 't1',
      status: 'open', terminal: false, filled: '0', average: null, at: now,
    }],
  };
  const mixedBase = computePricing(mixedMarket, spreadPlan, mixedAccount);
  assert.ok(!mixedBase.staticErrors.includes('账户现场已过期'));
  assert.ok(!mixedBase.staticErrors.includes('最坏成交价差低于最低价差'));
  for (const t of [now, now + 6000, now + 30000]) {
    const expected = pricePlan(mixedMarket, spreadPlan, t, mixedAccount);
    assert.deepEqual(evaluatePricing(mixedBase, mixedMarket, mixedAccount, t), expected);
    assert.deepEqual(evaluatePricing({ ...mixedBase }, mixedMarket, mixedAccount, t), expected);
  }

  // 平仓早退与余量检查分支同样等价
  const closePlan: Plan = { ...plan, action: 'close', spreadBps: '-50', qty: '8', slice: '4' };
  const closeMarket: Market = { ...market, short: { ...market.short, rule: { ...market.short.rule!, min: '3' } } };
  const closeAccount: Account = { ...account, positions: { GATE: '9', BINANCE: '-9', OKX: '0' } };
  const closeBase = computePricing(closeMarket, closePlan, closeAccount);
  for (const t of [now, now + 6000]) {
    assert.deepEqual(evaluatePricing(closeBase, closeMarket, closeAccount, t), pricePlan(closeMarket, closePlan, t, closeAccount));
  }
  const missingRule: Market = { ...market, short: { ...market.short, rule: null } };
  const missingBase = computePricing(missingRule, plan, account);
  assert.deepEqual(evaluatePricing(missingBase, missingRule, account, now + 6000), pricePlan(missingRule, plan, now + 6000, account));
});

test('checkHedge 直接传入单个 Quote 与传入 Market 结果一致', async () => {
  const { feed, now, account } = source();
  const market = await feed.read('BINANCE', true);
  const shortOpen = await feed.readQuote!('BINANCE', { fresh: true, capacity: true, funding: false });
  assert.deepEqual(checkHedge(shortOpen, plan, now, '1000', '10', account), []);
  assert.deepEqual(checkHedge(shortOpen, plan, now, '1000', '10', account), checkHedge(market, plan, now, '1000', '10', account));

  shortOpen.bids = [['10', '999.99'], ['9.999', '0.01']];
  market.short.bids = [['10', '999.99'], ['9.999', '0.01']];
  assert.deepEqual(checkHedge(shortOpen, plan, now, '1000', '10', account), checkHedge(market, plan, now, '1000', '10', account));
  assert.match(checkHedge(shortOpen, plan, now, '1000', '10', account).join(), /原保护价/);

  shortOpen.at = now - 6000;
  market.short.at = now - 6000;
  assert.deepEqual(checkHedge(shortOpen, plan, now, '1000', '10', account), checkHedge(market, plan, now, '1000', '10', account));

  const shortClose = await feed.readQuote!('BINANCE', { fresh: true, capacity: false, funding: false });
  assert.equal(shortClose.capacityAt, 0);
  const closePlan: Plan = { ...plan, action: 'close', spreadBps: '-25' };
  assert.deepEqual(checkHedge(shortClose, closePlan, now, '1000', '10.01'), []);
});

test('leverageCheck 直接传入单个 Quote 与传入 Market 结果一致且不依赖容量和资金费', async () => {
  const { feed, calls, now, account } = source();
  const market = await feed.read('BINANCE', true);
  account.positions = { GATE: '151.8', BINANCE: '-151.8', OKX: '0' };
  account.available = '227.699999999999999999999999999999999999';

  calls.length = 0;
  const bnQuote = await feed.readQuote!('BINANCE', { fresh: true, capacity: false, funding: false });
  assert.equal(bnQuote.capacityAt, 0);
  assert.equal(calls.includes('open_capacity'), false);
  assert.deepEqual(
    leverageCheck(bnQuote, account, 'BINANCE', '5', now),
    leverageCheck(market, account, 'BINANCE', '5', now),
  );
  account.available = '227.7';
  assert.deepEqual(
    leverageCheck(bnQuote, account, 'BINANCE', '5', now),
    leverageCheck(market, account, 'BINANCE', '5', now),
  );
  assert.equal(leverageCheck(bnQuote, account, 'BINANCE', '5', now).error, null);

  calls.length = 0;
  const gateQuote = await feed.readQuote!('GATE', { fresh: true, capacity: false, funding: false });
  assert.equal(gateQuote.capacityAt, 0);
  assert.equal(calls.includes('open_capacity'), false);
  assert.deepEqual(
    leverageCheck(gateQuote, account, 'GATE', '5', now),
    leverageCheck(market, account, 'GATE', '5', now),
  );

  calls.length = 0;
  const okxQuote = await feed.readQuote!('OKX', { fresh: true, capacity: false, funding: false });
  assert.equal(okxQuote.capacityAt, 0);
  assert.equal(okxQuote.funding, null);
  assert.equal(calls.includes('open_capacity'), false);
  assert.equal(calls.includes('funding-rate'), false);
  assert.match(leverageCheck(okxQuote, account, 'BINANCE', '5', now).error!, /切换/);
  assert.deepEqual(leverageCheck(okxQuote, account, 'OKX', '20', now), { error: null, maxLeverage: '20', additionalIM: '0' });
});

test('已有归属配对持仓继续开仓：合并档位与持仓保证金、仅增量挂单与容量、跨档增量精确等价且保留 waitForSpread', async () => {
  const { feed, now, account } = source();
  const market = await feed.read('BINANCE', true);
  account.positions = { GATE: '24500', BINANCE: '-24500', OKX: '0' };
  const addPlan: Plan = { ...plan, qty: '1000', slice: '1000' };
  const contPlan: Plan = { ...plan, qty: '25500', slice: '1000' };
  const pAdd = pricePlan(market, addPlan, now, account, '0', '24500');
  const pCont = pricePlan(market, contPlan, now, account, '24500', '0');
  assert.deepEqual(pAdd.errors, []);
  assert.deepEqual(pCont.errors, []);
  assert.equal(pAdd.gate!.notional, '255000');
  assert.equal(pAdd.short!.notional, '255000');
  assert.equal(pAdd.short!.tier, 2);
  assert.equal(pAdd.positionIM, pCont.positionIM);
  assert.equal(pAdd.positionMM, pCont.positionMM);
  assert.equal(pAdd.requiredMargin, pCont.requiredMargin);
  assert.ok(Number(pAdd.orderIM) < Number(pCont.orderIM));

  // 开仓容量只核对本次新增剩余名义额，不重复扣已有持仓
  market.short.capacity = '10050';
  assert.deepEqual(pricePlan(market, addPlan, now, account, '0', '24500').errors, []);
  market.short.capacity = '9999';
  assert.match(pricePlan(market, addPlan, now, account, '0', '24500').errors.join(), /剩余开仓容量不足/);
  market.short.capacity = null;

  // 在已有持仓基础上执行中途（base + done）与 computePricing/evaluatePricing 完全等价
  const midPlan: Plan = { ...plan, qty: '5500', slice: '1000' };
  const midBase = computePricing(market, midPlan, account, '4500', '20000');
  const midEvaluated = evaluatePricing(midBase, market, account, now);
  const midDirect = pricePlan(market, midPlan, now, account, '4500', '20000');
  assert.deepEqual(midEvaluated, midDirect);
  assert.deepEqual(midDirect.errors, []);
  assert.equal(midDirect.requiredMargin, pAdd.requiredMargin);

  // 已有持仓且价差低于最低价差时 waitForSpread 保持 true
  const waitPlan: Plan = { ...addPlan, spreadBps: '50' };
  const waitBase = computePricing(market, waitPlan, account, '0', '24500');
  const waitEval = evaluatePricing(waitBase, market, account, now);
  assert.deepEqual(waitEval, pricePlan(market, waitPlan, now, account, '0', '24500'));
  assert.equal(waitEval.waitForSpread, true);
  assert.deepEqual(waitEval.errors, ['最坏成交价差低于最低价差']);

  // 合并后跨档且当前杠杆超过新档位上限时拒绝
  account.risks.BINANCE = parseTiers([shortTiers[0], tier(2, 250000, 1000000, '0.025', 1250, 10)]);
  assert.match(pricePlan(market, addPlan, now, account, '0', '24500').errors.join(), /风险档位/);
  delete account.risks.BINANCE;

  // 持仓专属上限 positionMaxLeverage 低于当前杠杆或无效时，pricePlan 与 checkHedge 均拦截
  account.positionMaxLeverage = { BINANCE: '10' };
  const capped = pricePlan(market, addPlan, now, account, '0', '24500');
  assert.equal(capped.short!.maxLeverage, '10');
  assert.match(capped.errors.join(), /风险档位/);
  assert.match(checkHedge(market.short, addPlan, now, '1000', '10', account).join(), /对冲腿风险档位或杠杆已变化/);
  account.positionMaxLeverage = { BINANCE: null };
  assert.match(pricePlan(market, addPlan, now, account, '0', '24500').errors.join(), /持仓杠杆上限无效/);
  assert.match(checkHedge(market.short, addPlan, now, '1000', '10', account).join(), /对冲腿风险档位或杠杆已变化/);
  delete account.positionMaxLeverage;

  // 第三场所非零、base 与持仓不符或负 base 均报错且关闭 waitForSpread
  for (const [pos, base] of [
    [{ GATE: '24500', BINANCE: '-24500', OKX: '-1' }, '24500'],
    [{ GATE: '24500', BINANCE: '-24500', OKX: '0' }, '24000'],
    [{ GATE: '24500', BINANCE: '-24500', OKX: '0' }, '-1'],
  ] as const) {
    const bad = pricePlan(market, waitPlan, now, { ...account, positions: { ...pos } }, '0', base);
    assert.match(bad.errors.join(), /实际持仓与本次开仓进度不一致/);
    assert.equal(bad.waitForSpread, false);
  }
});

test('trackMaker 在已有归属配对持仓上继续开仓校验起仓基准、总量上限、异腿与持仓杠杆上限', async () => {
  const { feed, now, account } = source();
  const market = await feed.read('BINANCE', true);
  market.gate.rule!.supportRpi = true;
  market.gate.bid = market.gate.bids[0][0] = '10';
  market.gate.ask = market.gate.asks[0][0] = '10.01';
  account.leverage = { GATE: '10', BINANCE: '10', OKX: '10' };
  account.positions = { GATE: '2000', BINANCE: '-2000', OKX: '0' };
  const req: Plan = { ...maker, qty: '100', slice: '50', spreadBps: '0', slippageBps: '20', gateLeverage: '10', shortLeverage: '10' };
  const p = pricePlan(market, req, now, account, '0', '2000');
  assert.deepEqual(p.errors, []);
  const track = (acct = account, remaining = '50', base = '2000') =>
    trackMaker(market, req, now, acct, p.gateLimit!, p.shortLimit!, remaining, base);
  assert.equal(track(), true);
  // 挂单部分成交 20 股尚未对冲：held=2020, covered=2000, unhedged=20, outstanding=30, held+outstanding=2050<=2100
  assert.equal(track({ ...account, positions: { GATE: '2020', BINANCE: '-2000', OKX: '0' } }), true);
  // 超出 base + plan.qty (2100) 拒绝
  assert.equal(track({ ...account, positions: { GATE: '2080', BINANCE: '-2080', OKX: '0' } }, '30'), false);
  // covered < base、第三腿非零、负 base 均拒绝
  assert.equal(track({ ...account, positions: { GATE: '2000', BINANCE: '-1999', OKX: '0' } }), false);
  assert.equal(track({ ...account, positions: { GATE: '2000', BINANCE: '-2000', OKX: '-1' } }), false);
  assert.equal(track(account, '50', '-1'), false);
  // 已有持仓专属杠杆上限收紧时，Gate 或 Binance 均拦截
  assert.equal(track({ ...account, positionMaxLeverage: { GATE: '5' } }), false);
  assert.equal(track({ ...account, positionMaxLeverage: { BINANCE: '5' } }), false);
});

test('双 FOK 25/75 滑点偏向对冲腿，按首腿成交均价重算对冲保护价并防零头分片', async () => {
  const { feed, now, account } = source();
  const market = await feed.read('BINANCE', true);
  // 25/75 slack allocation: open Gate ask=10, Binance bid=10.02, slippage=20bp, spread=0bp
  market.gate.ask = market.gate.asks[0][0] = '10';
  market.short.bid = market.short.bids[0][0] = '10.02';
  const slackPlan: Plan = { ...plan, qty: '10', slice: '10', slippageBps: '20', spreadBps: '0' };
  const priced = pricePlan(market, slackPlan, now, null);
  assert.deepEqual(priced.errors, []);
  // Gate slack <= Binance slack (75% given to second/hedge leg)
  const gateSlack = Number(priced.gateLimit!) - 10;
  const shortSlack = 10.02 - Number(priced.shortLimit!);
  assert.ok(shortSlack > gateSlack, `expected shortSlack (${shortSlack}) > gateSlack (${gateSlack})`);

  // hedgeLimitForFill & planHedgeSlice: open Gate filled at 6.237, spread=-10bp, slippage=10bp
  market.short.mark = '6.24';
  market.short.bid = '6.230';
  market.short.ask = '6.232';
  market.short.bids = [['6.230', '5'], ['6.225', '10']];
  market.short.asks = [['6.232', '10']];
  const koruPlan: Plan = { ...plan, qty: '10', slice: '1', spreadBps: '-10', slippageBps: '10', gateLeverage: '25', shortLeverage: '20' };
  const hlWait = hedgeLimitForFill(market.short, koruPlan, '6.237');
  assert.equal(hlWait.waitForSpread, true);
  assert.equal(hlWait.targetPrice, '6.231');

  // Spread recovers: bid=6.233 >= targetPrice 6.231 -> limit=6.231
  market.short.bid = '6.233';
  market.short.bids = [['6.233', '10']];
  const hlReady = hedgeLimitForFill(market.short, koruPlan, '6.237');
  assert.equal(hlReady.waitForSpread, false);
  assert.equal(hlReady.limit, '6.231');

  // Full slice when depth sufficient
  account.positions = { GATE: '1', BINANCE: '0', OKX: '0' };
  const full = planHedgeSlice(market, koruPlan, now, '1', '6.237', account);
  assert.equal(full.waitForSpread, false);
  assert.deepEqual(full.errors, []);
  assert.equal(full.qty, '1');
  assert.equal(full.limit, '6.231');

  // Anti-dust partial slicing: unhedged=2, minOrder=0.81 (5 USDT / 6.231), depth at >=6.231 is 1.5 -> rem 0.5 < 0.81 => shrink to 2 - 0.81 = 1.19
  account.positions = { GATE: '2', BINANCE: '0', OKX: '0' };
  market.short.bids = [['6.233', '1.5'], ['6.200', '10']];
  const antiDust = planHedgeSlice(market, koruPlan, now, '2', '6.237', account);
  assert.equal(antiDust.waitForSpread, false);
  assert.equal(antiDust.qty, '1.19');

  // Unhedged below minOrder => belowMinOrder error (no infinite wait)
  const dust = planHedgeSlice(market, koruPlan, now, '0.5', '6.237', account);
  assert.equal(dust.belowMinOrder, true);
  assert.match(dust.errors[0], /最小委托量/);

  // Account margin/leverage failure => immediate veto (not waitForSpread)
  account.openBlocked = '维持保证金率不高于 100%，禁止开仓';
  const blocked = planHedgeSlice(market, koruPlan, now, '1', '6.237', account);
  assert.equal(blocked.waitForSpread, false);
  assert.ok(blocked.errors.length > 0);
  account.openBlocked = null;

  // Stale quote => quoteTransient
  market.short.at = now - 9000;
  const transient = planHedgeSlice(market, koruPlan, now, '1', '6.237');
  assert.equal(transient.quoteTransient, true);
});

test('priceBalance 区分只减平仓（免开仓保证金与最小名义额）与补齐缺失腿（全量风控）', async () => {
  const { feed, now, account } = source();
  const market = await feed.read('BINANCE', true);
  market.gate.mark = '6.24';
  market.gate.bid = '6.236';
  market.gate.ask = '6.238';
  market.gate.bids = [['6.236', '100']];
  market.gate.asks = [['6.238', '100']];
  market.short.mark = '6.24';
  market.short.bid = '6.235';
  market.short.ask = '6.237';
  market.short.bids = [['6.235', '100']];
  market.short.asks = [['6.237', '100']];

  // Live stuck 175.8 / -174.8 scenario with low available & openBlocked: reduce succeeds on GATE SELL 1 (even 0.2 shares < 5 USDT minNotional!)
  account.positions = { GATE: '175.8', BINANCE: '-174.8', OKX: '0' };
  account.available = '-100';
  account.openBlocked = '禁止开仓';
  const reduceOk = priceBalance(market.gate, {
    strategy: 'reduce', side: 'SELL', reduceOnly: true, qty: '1', slippageBps: '10', feeBps: '5',
  }, now, account);
  assert.deepEqual(reduceOk.errors, []);
  assert.equal(reduceOk.qty, '1');
  assert.equal(reduceOk.requiredMargin, '0');
  assert.equal(reduceOk.limitPrice, '6.23');

  // Reduce ignores Binance minNotional (0.5 shares * 6.23 < 5 USDT)
  const reduceSmall = priceBalance(market.short, {
    strategy: 'reduce', side: 'BUY', reduceOnly: true, qty: '0.5', slippageBps: '10', feeBps: '5',
  }, now, account);
  assert.deepEqual(reduceSmall.errors, []);

  // Hedge enforces openBlocked, available margin, and minNotional
  const hedgeBlocked = priceBalance(market.short, {
    strategy: 'hedge', side: 'SELL', reduceOnly: false, qty: '1', slippageBps: '10', feeBps: '5',
  }, now, account);
  assert.match(hedgeBlocked.errors.join(), /禁止开仓/);
  assert.match(hedgeBlocked.errors.join(), /可用保证金不足/);

  account.openBlocked = null;
  account.available = '10000';
  const hedgeDust = priceBalance(market.short, {
    strategy: 'hedge', side: 'SELL', reduceOnly: false, qty: '0.5', slippageBps: '10', feeBps: '5',
  }, now, account);
  assert.match(hedgeDust.errors.join(), /最小委托量/);

  const hedgeOk = priceBalance(market.short, {
    strategy: 'hedge', side: 'SELL', reduceOnly: false, qty: '1', slippageBps: '10', feeBps: '5',
  }, now, account);
  assert.deepEqual(hedgeOk.errors, []);
  assert.equal(hedgeOk.qty, '1');
  assert.ok(Number(hedgeOk.requiredMargin) > 0);
});

test('Binance 市价对冲上限、双侧保证金缓冲、动态拆片与成交后市价复核', async () => {
  const { feed, now, account } = source();
  const bn = await feed.read('BINANCE', true);
  bn.gate.rule!.supportRpi = true;
  bn.gate.rule!.maxLimit = '100000';
  bn.short.rule!.maxLimit = '100000';
  bn.short.rule!.maxMarket = '40000';
  bn.short.bids = [['10', '100000']];
  bn.gate.asks = [['10', '100000']];

  // batchSize caps Binance maker/rpi by maxMarket (40000), while FOK and OKX maker keep maxLimit
  const bigBn = pricePlan(bn, { ...maker, mode: 'maker', qty: '50000', slice: '40001' }, now, null);
  assert.match(bigBn.errors.join(), /单笔超过市价单上限/);
  const okFok = pricePlan(bn, { ...plan, qty: '50000', slice: '50000' }, now, null);
  assert.doesNotMatch(okFok.errors.join(), /市价单上限|限价单上限/);

  // trackMaker cancels when maxMarket shrinks dynamically below remaining
  const smallPlan: Plan = { ...maker, mode: 'maker', qty: '100', slice: '100', spreadBps: '10', slippageBps: '20' };
  const p = pricePlan(bn, smallPlan, now, account);
  assert.deepEqual(p.errors, []);
  assert.equal(p.shortLimit, null);
  assert.equal(p.shortEstimate, '10');
  assert.ok(p.orderIM && p.requiredMargin);
  assert.equal(trackMaker(bn, smallPlan, now, account, p.gateLimit!, null, '100'), true);
  bn.short.rule!.maxMarket = '99';
  assert.equal(trackMaker(bn, smallPlan, now, account, p.gateLimit!, null, '100'), false);
  bn.short.rule!.maxMarket = '40000';

  // marketHedgeSize: open minNotional dust, close exempt, anti-dust on maxMarket shrink, and no false shrink on sub-step fraction
  bn.short.rule!.step = '1';
  bn.short.rule!.min = '1';
  bn.short.rule!.minNotional = '15';
  bn.short.mark = '10';
  bn.short.bid = '10';
  bn.short.bids = [['10', '500']];
  assert.equal(marketHedgeSize(bn.short, smallPlan, '1'), '0');
  assert.equal(marketHedgeSize(bn.short, { ...smallPlan, action: 'close' }, '1'), '1');
  assert.equal(marketHedgeSize(bn.short, smallPlan, '10.5'), '10');
  bn.short.rule!.maxMarket = '99';
  assert.equal(marketHedgeSize(bn.short, smallPlan, '100'), '98');
  bn.short.rule!.maxMarket = '5';
  assert.equal(marketHedgeSize(bn.short, smallPlan, '5.3'), '5');
  assert.equal(marketHedgeSize(bn.short, smallPlan, '6.3'), '4');
  bn.short.rule!.maxMarket = '2';
  assert.equal(marketHedgeSize(bn.short, smallPlan, '3'), '2');
  bn.short.rule!.maxMarket = '40000';

  // checkMarketHedge allows post-fill execution even when price crosses spreadBps & slippageBps
  bn.short.bid = '8.5';
  bn.short.bids = [['8.5', '100']];
  assert.deepEqual(checkMarketHedge(bn.short, smallPlan, now, '10', account), []);

  // checkMarketHedge still rejects mode/venue mismatch, stale quote, insufficient depth, >maxMarket, <minNotional, leverage/openBlocked/margin/close-position
  assert.match(checkMarketHedge(bn.short, { ...smallPlan, mode: 'fok' }, now, '10', account).join(), /场所或模式不匹配/);
  assert.match(checkMarketHedge(bn.short, smallPlan, now + 6000, '10', account).join(), /过期/);
  bn.short.bids = [['8.5', '9']];
  assert.match(checkMarketHedge(bn.short, smallPlan, now, '10', account).join(), /盘口深度不足以覆盖市价对冲/);
  bn.short.bids = [['8.5', '100']];
  bn.short.rule!.maxMarket = '9';
  assert.match(checkMarketHedge(bn.short, smallPlan, now, '10', account).join(), /市价单最新规则/);
  bn.short.rule!.maxMarket = '40000';
  assert.match(checkMarketHedge(bn.short, smallPlan, now, '1', account).join(), /最小名义额/);
  account.openBlocked = '禁止开仓';
  assert.match(checkMarketHedge(bn.short, smallPlan, now, '10', account).join(), /风险或杠杆已变化/);
  account.openBlocked = null;
  account.available = '1';
  assert.match(checkMarketHedge(bn.short, smallPlan, now, '10', account).join(), /可用保证金不足/);
  account.available = '100000';
  account.positions.BINANCE = '-5';
  assert.match(checkMarketHedge(bn.short, { ...smallPlan, action: 'close' }, now, '10', account).join(), /超出实际可平/);
});

test('evaluateMaker 区分 hold / chase / withdraw 并在保证金不足以追价时安全降级为 hold', async () => {
  const { feed, now, account } = source();
  const bn = await feed.read('BINANCE', true);
  bn.gate.rule!.supportRpi = true;
  bn.gate.bids = [['9.98', '1000']];
  bn.gate.asks = [['10.05', '1000']];
  bn.gate.bid = '9.98';
  bn.gate.ask = '10.05';
  bn.short.bids = [['10', '1000']];
  bn.short.asks = [['10.02', '1000']];
  bn.short.bid = '10';
  bn.short.ask = '10.02';

  const openPlan: Plan = { ...maker, mode: 'maker', action: 'open', qty: '10', slice: '10', spreadBps: '10', slippageBps: '20' };
  const p0 = pricePlan(bn, openPlan, now, account);
  assert.deepEqual(p0.errors, []);
  const resting = p0.gateLimit!;

  // 1. 盘口未变 -> hold，trackMaker 兼容返回 true
  const hold = evaluateMaker(bn, openPlan, now, account, resting, null, '10');
  assert.equal(hold.action, 'hold');
  assert.equal(trackMaker(bn, openPlan, now, account, resting, null, '10'), true);

  // 2. 空腿单独上涨保排位。Gate 出现更高买价，才追到新买一上方一档。
  bn.short.bids = [['10.03', '1000']];
  bn.short.bid = '10.03';
  assert.equal(evaluateMaker(bn, openPlan, now, account, resting, null, '10').action, 'hold');
  bn.gate.bid = bn.gate.bids[0][0] = '10.01';
  const chase = evaluateMaker(bn, openPlan, now, account, resting, null, '10');
  assert.equal(chase.action, 'chase');
  assert.equal(chase.targetPrice, '10.011');
  assert.equal(evaluateMaker(bn, openPlan, now, account, resting, null, '10', '0',
    { catchUp: false, previousPrice: '10.01' }).action, 'hold');
  assert.equal(trackMaker(bn, openPlan, now, account, resting, null, '10'), false);

  // 3. 追价所需保证金超出现有可用额时（但现价仍可承受），安全降级为 hold 不盲撤
  const tightAvail = (Number(p0.requiredMargin!) - Number(p0.gate!.orderIM!)).toFixed(6);
  const tightAccount: Account = { ...account, available: tightAvail };
  bn.short.bids = [['10.08', '1000']];
  bn.short.bid = '10.08';
  bn.gate.asks = [['10.20', '1000']];
  bn.gate.ask = '10.20';
  bn.gate.bid = bn.gate.bids[0][0] = '10.07';
  assert.equal(evaluateMaker(bn, openPlan, now, account, resting, null, '10').action, 'chase');
  const downgrade = evaluateMaker(bn, openPlan, now, tightAccount, resting, null, '10');
  assert.equal(downgrade.action, 'hold');

  // 4. 不利方向：空腿买价下跌 -> withdraw(adverse-price)
  bn.gate.bid = bn.gate.bids[0][0] = '9.98';
  bn.short.bids = [['9.95', '1000']];
  bn.short.bid = '9.95';
  const adverse = evaluateMaker(bn, openPlan, now, account, resting, null, '10');
  assert.equal(adverse.action, 'withdraw');
  assert.equal(adverse.reason, 'adverse-price');

  // 5. Gate 卖一压到挂单价及以下 -> withdraw(cross-book)
  bn.short.bids = [['10', '1000']];
  bn.short.bid = '10';
  bn.gate.asks = [[resting, '1000']];
  bn.gate.ask = resting;
  const crossed = evaluateMaker(bn, openPlan, now, account, resting, null, '10');
  assert.equal(crossed.action, 'withdraw');
  assert.equal(crossed.reason, 'cross-book');
  bn.gate.asks = [['10.05', '1000']];
  bn.gate.ask = '10.05';

  // 6. 深度不足或 maxMarket 收紧 -> withdraw(spread-or-depth)
  bn.short.bids = [['10', '5']];
  const thin = evaluateMaker(bn, openPlan, now, account, resting, null, '10');
  assert.equal(thin.action, 'withdraw');
  assert.equal(thin.reason, 'spread-or-depth');
  bn.short.bids = [['10', '1000']];

  // 7. 账户硬风控 -> withdraw(risk)
  const riskBlocked = evaluateMaker(bn, openPlan, now, { ...account, openBlocked: '禁止开仓' }, resting, null, '10');
  assert.equal(riskBlocked.action, 'withdraw');
  assert.equal(riskBlocked.reason, 'risk');

  // 8. 盘口过期 -> withdraw(stale)
  const stale = evaluateMaker(bn, openPlan, now + 6500, account, resting, null, '10');
  assert.equal(stale.action, 'withdraw');
  assert.equal(stale.reason, 'stale');

  // 9. 平仓排位期不跟随空腿单独下跌，追进度时允许降价。保护撤单始终优先。
  const closePlan: Plan = { ...openPlan, action: 'close', spreadBps: '-10' };
  const closeAccount: Account = { ...account, positions: { GATE: '10', BINANCE: '-10', OKX: '0' } };
  bn.gate.bids = [['9.90', '1000']];
  bn.gate.bid = '9.90';
  bn.gate.ask = bn.gate.asks[0][0] = '10.001';
  bn.short.asks = [['10.00', '1000']];
  bn.short.ask = '10.00';
  const cp0 = pricePlan(bn, closePlan, now, closeAccount);
  assert.deepEqual(cp0.errors, []);
  const closeRest = cp0.gateLimit!;
  bn.short.asks = [['9.96', '1000']];
  bn.short.ask = '9.96';
  assert.equal(closeRest, '10');
  assert.equal(evaluateMaker(bn, closePlan, now, closeAccount, closeRest, null, '10').action, 'hold');
  bn.gate.ask = bn.gate.asks[0][0] = closeRest;
  const repost = priceMakerOrder(bn, closePlan, now, closeAccount, '0', '0', '10', { catchUp: false, previousPrice: closeRest });
  assert.ok(repost.kind === 'ready' && repost.pricing.gateLimit === closeRest);
  bn.gate.ask = bn.gate.asks[0][0] = '9.999';
  const stolen = evaluateMaker(bn, closePlan, now, closeAccount, closeRest, null, '10');
  assert.deepEqual([stolen.action, stolen.targetPrice], ['chase', '9.998']);
  assert.equal(evaluateMaker(bn, closePlan, now, closeAccount, closeRest, null, '10', '0',
    { catchUp: false, previousPrice: '9.999' }).action, 'hold');
  bn.gate.ask = bn.gate.asks[0][0] = '10.001';
  const closeChase = evaluateMaker(bn, closePlan, now, closeAccount, closeRest, null, '10', '0', { catchUp: true });
  assert.equal(closeChase.action, 'chase');
  assert.ok(Number(closeChase.targetPrice) < Number(closeRest));
  bn.short.asks = [['10.05', '1000']];
  bn.short.ask = '10.05';
  const closeAdverse = evaluateMaker(bn, closePlan, now, closeAccount, closeRest, null, '10');
  assert.equal(closeAdverse.action, 'withdraw');
  assert.equal(closeAdverse.reason, 'adverse-price');
  bn.short.asks = [['10.00', '1000']];
  bn.short.ask = '10.00';
  bn.gate.bids = [[closeRest, '1000']];
  bn.gate.bid = closeRest;
  const closeCross = evaluateMaker(bn, closePlan, now, closeAccount, closeRest, null, '10');
  assert.equal(closeCross.action, 'withdraw');
  assert.equal(closeCross.reason, 'cross-book');
});

test('priceMakerOrder 批内剩余量、尾片防残、深度等待与硬风控区分', async () => {
  const { feed, now, account } = source();
  const bn = await feed.read('BINANCE', true);
  bn.gate.rule!.supportRpi = true;
  bn.gate.rule!.min = '0.5';
  bn.gate.rule!.step = '0.1';
  bn.short.rule!.min = '0.5';
  bn.short.rule!.step = '0.1';
  bn.short.rule!.minNotional = '5';
  bn.short.bids = [['10', '1000']];
  bn.gate.asks = [['10.05', '1000']];
  bn.gate.ask = '10.05';

  const p: Plan = { ...maker, mode: 'maker', action: 'open', qty: '10.2', slice: '10', spreadBps: '10', slippageBps: '20' };

  // 1. 本批余量低于最小单量但计划剩余足够 -> batch-done（并入下一批）
  const done5Account: Account = { ...account, positions: { GATE: '5', BINANCE: '-5', OKX: '0' } };
  const smallBatchLeft = priceMakerOrder(bn, p, now, done5Account, '5', '0', '0.4');
  assert.equal(smallBatchLeft.kind, 'batch-done');

  // 2. 计划总剩余不足最小单量 -> error
  const done99Account: Account = { ...account, positions: { GATE: '9.9', BINANCE: '-9.9', OKX: '0' } };
  const smallTotal = priceMakerOrder(bn, p, now, done99Account, '9.9', '0', '0.3');
  assert.equal(smallTotal.kind, 'error');

  // 3. 尾片防残：totalRemaining=10.2, batchLeft=10, minShort=9.98 -> minOrder=0.6 -> 收缩到 9.6 保留 0.6 尾片
  const tailSafe = priceMakerOrder(bn, p, now, account, '0', '0', '10');
  assert.equal(tailSafe.kind, 'ready');
  assert.equal(tailSafe.pricing.next, '9.6');

  // 4. 薄深度但账户无硬风控 -> wait-market
  bn.short.bids = [['10', '2']];
  const waitDepth = priceMakerOrder(bn, p, now, account, '0', '0', '5');
  assert.equal(waitDepth.kind, 'wait-market');

  // 5. 薄深度同时账户有硬风控（openBlocked）-> 不得吞成 wait-market，须返回 error 且非 marginOnly
  const hardRisk = priceMakerOrder(bn, p, now, { ...account, openBlocked: '禁止开仓' }, '0', '0', '5');
  assert.equal(hardRisk.kind, 'error');
  assert.equal(Boolean(hardRisk.marginOnly), false);

  // 6. 仅保证金不足 -> error 且 marginOnly=true（触发 1 次无挂单 REST 复核）
  bn.short.bids = [['10', '1000']];
  const marginOnly = priceMakerOrder(bn, p, now, { ...account, available: '1' }, '0', '0', '5');
  assert.equal(marginOnly.kind, 'error');
  assert.equal(marginOnly.marginOnly, true);

  // 7. 保证金不足且同时 openBlocked -> 非 marginOnly
  const marginAndBlocked = priceMakerOrder(bn, p, now, { ...account, available: '1', openBlocked: '禁止开仓' }, '0', '0', '5');
  assert.equal(marginAndBlocked.kind, 'error');
  assert.equal(Boolean(marginAndBlocked.marginOnly), false);
});

test('evaluateMaker 并发深度不足与硬风控时优先归类为 risk，不被 spread-or-depth 掩盖', async () => {
  const { feed, now, account } = source();
  const bn = await feed.read('BINANCE', true);
  bn.gate.bids = [['9.98', '1000']];
  bn.gate.asks = [['10.05', '1000']];
  bn.gate.bid = '9.98';
  bn.gate.ask = '10.05';
  bn.short.bids = [['10', '1000']];
  bn.short.asks = [['10.02', '1000']];
  bn.short.bid = '10';
  bn.short.ask = '10.02';

  const openPlan: Plan = { ...maker, mode: 'maker', action: 'open', qty: '10', slice: '10', spreadBps: '10', slippageBps: '20' };
  const p0 = pricePlan(bn, openPlan, now, account);
  assert.deepEqual(p0.errors, []);
  const resting = p0.gateLimit!;

  // 深度刚好覆盖挂单（10 股），但可用保证金不足 -> risk
  const lowMargin = evaluateMaker(bn, openPlan, now, { ...account, available: '1' }, resting, null, '10');
  assert.equal(lowMargin.action, 'withdraw');
  assert.equal(lowMargin.reason, 'risk');

  // 模拟空腿深度略薄同时触发硬风控（例如市价单 maxMarket 缩紧到 5 且保证金不足）-> 必须归类为 risk
  bn.short.rule!.maxMarket = '5';
  const bothRiskAndDepth = evaluateMaker(bn, openPlan, now, { ...account, available: '1' }, resting, null, '10');
  assert.equal(bothRiskAndDepth.action, 'withdraw');
  assert.equal(bothRiskAndDepth.reason, 'risk');

  // OKX 限价对冲同样验证：空腿保护价内深度不足与保证金不足并发 -> 必须归类为 risk
  const ok = await feed.read('OKX', true);
  ok.gate.bids = [['9.98', '1000']];
  ok.gate.asks = [['10.05', '1000']];
  ok.gate.bid = '9.98';
  ok.gate.ask = '10.05';
  ok.short.bids = [['10', '1000']];
  ok.short.asks = [['10.02', '1000']];
  ok.short.bid = '10';
  ok.short.ask = '10.02';
  const okPlan: Plan = { ...openPlan, short: 'OKX', shortLeverage: '12' };
  const ok0 = pricePlan(ok, okPlan, now, account);
  assert.deepEqual(ok0.errors, []);
  // originalLimit 设为 10.01 高于当前空腿买一 10.00，使 checkHedge 同时产生「原保护价内对冲深度不足」与「对冲腿可用保证金不足」
  const okDepthPlusRisk = evaluateMaker(ok, okPlan, now, { ...account, available: '1' }, ok0.gateLimit!, '10.01', '10');
  assert.equal(okDepthPlusRisk.action, 'withdraw');
  assert.equal(okDepthPlusRisk.reason, 'risk');
});
