import assert from 'node:assert/strict';
import test from 'node:test';
import { createVarLighterEngine, SETTINGS_KEY } from '../src/varlighter/engine.ts';
import { DEPTH_MAX_GAP_MS } from '../src/varlighter/feeds.ts';
import type { LivePosition } from '../src/varlighter/live.ts';
import { openVarLighterStore } from '../src/varlighter/store.ts';
import { DEFAULT_GLOBAL, DEFAULT_SYMBOL } from '../src/varlighter/strategy.ts';
import { TOKEN_QUOTE_MAX_AGE_MS, type VarQuoter } from '../src/varlighter/varquote.ts';

const T0 = Date.parse('2026-11-23T15:00:00Z');
const DAY = 86_400_000;
const LIVE = 'rh:BTC|lighter:BTC', VAR = 'var:BTC|rh:BTC';
const signal = new AbortController().signal;
const top = (at: number) => ({ at, bid: 99, ask: 101, mark: null, index: null, funding: null });

/** 通过引擎入口控制目录、报价和时钟。使用真实内存库，行情流没有外部连接。 */
async function marketEngine(t: test.TestContext, quote?: VarQuoter['quote']) {
  const clock = { now: T0, quoteAt: T0 - 500, symbol: 'BTC', catalogError: false, varError: false };
  const store = openVarLighterStore(':memory:');
  store.setState(SETTINGS_KEY, {
    revision: 3, global: DEFAULT_GLOBAL, confirmed: [], pairs: [],
    combos: [quote ? 'var|rh' : 'rh|lighter'],
    symbols: { [quote ? VAR : LIVE]: { ...DEFAULT_SYMBOL, enabled: true, notionalUsd: 500 } },
  }, T0);
  const engine = createVarLighterEngine({
    store, now: () => clock.now,
    connect: () => ({ readyState: 0, onopen: null, onmessage: null, onclose: null, onerror: null, send() {}, close() {} }),
    fetchImpl: async url => {
      if (url.includes('orderBookDetails')) {
        if (clock.catalogError) throw new Error('目录未就绪');
        return Response.json({ code: 200, order_book_details: [{
          symbol: clock.symbol, market_id: 1, market_type: 'perp', status: 'active', size_decimals: 4,
          price_decimals: 2, min_base_amount: '0.001', min_quote_amount: '10', taker_fee: '0', mark_price: '100',
        }] });
      }
      if (clock.varError) throw new Error('公开报价读取失败');
      return Response.json({ listings: [{
        ticker: 'BTC', name: 'Bitcoin', mark_price: '100', funding_rate: '0.1',
        quotes: { updated_at: new Date(clock.quoteAt).toISOString(), base: { bid: '99', ask: '101' }, size_1k: { bid: '98', ask: '102' } },
      }] });
    },
    quoter: quote && {
      usable: () => true, wants: () => true, quote,
      view: () => ({ status: 'ready', statusName: '正常', expiresAt: null, okAt: null, lagMs: null, error: null }),
    },
  });
  t.after(() => engine.close());
  engine.startStreams();
  await engine.refreshCatalog(signal);
  if (!quote) await engine.refreshCatalog(signal, 'lighter');
  return { clock, store, engine };
}

test('行情目录失败保留上次结果，缺一档和写入失败均允许在原时刻重采，失效深度不沿用旧价格', async t => {
  const { engine, clock, store } = await marketEngine(t);
  const rh = engine.stream('rh')!, lighter = engine.stream('lighter')!;
  const status = () => engine.views.state().sources.venues.find(row => row.venue === 'rh')!;
  clock.catalogError = true;
  clock.now += 1_000;
  await engine.refreshCatalog(signal);
  assert.deepEqual(status().catalog, { at: clock.now, ok: T0, count: 1, error: '目录未就绪' });
  t.mock.method(rh, 'topAt', () => top(clock.now));
  const depth = t.mock.method(rh, 'depth', () => ({ at: clock.now, bid: 99, ask: 101, bid1k: 98, ask1k: 102, bid100k: null, ask100k: null }));
  assert.deepEqual(engine.sampleLive(), { at: clock.now, due: 1, written: 0, noTop: 1, blocked: {} });
  t.mock.method(lighter, 'topAt', () => top(clock.now));
  const write = t.mock.method(store, 'addNewSamples', () => { throw new Error('拒绝写入'); });
  assert.throws(() => engine.sampleLive(), /拒绝写入/);
  assert.equal(store.latest(LIVE), null);
  assert.equal(engine.views.state().sources.live?.noTop, 1);
  write.mock.restore();
  const first = engine.sampleLive();
  assert.equal(first.written, 1);
  assert.equal(store.latest(LIVE)?.aBid1k, 98);
  assert.equal(store.latest(LIVE)?.aMark, 100);
  clock.now += 4_499;
  assert.equal(engine.sampleLive().due, 0);
  assert.equal(engine.views.state().sources.live, first);
  assert.equal(status().depth[0].at, clock.now, '状态页也会刷新深度，但不会改变最近一轮采样');
  depth.mock.mockImplementation(() => null);
  t.mock.method(rh, 'depthError', () => '盘口已失效');
  clock.now++;
  assert.equal(engine.sampleLive().written, 1);
  assert.equal(store.latest(LIVE)?.aBid1k, null);
  assert.deepEqual([status().depth[0].at, status().depth[0].error], [first.at + 4_499, '盘口已失效']);
});

test('Var 按源时间对齐，询价等待后按判断时刻过滤过期值，写入失败不跳过原报价', async t => {
  let age = TOKEN_QUOTE_MAX_AGE_MS;
  const requests: string[] = [];
  const { engine, clock, store } = await marketEngine(t, async (_kind, _symbol, qty) => {
    requests.push(qty);
    clock.now += 250;
    return { bid: 99.5, ask: 100.5, qty: Number(qty), mark: 100, at: clock.now - age, receivedAt: clock.now };
  });
  const rh = engine.stream()!;
  t.mock.method(rh, 'topAt', (_id: number, time: number) => time === clock.quoteAt ? top(time - 100) : null);
  t.mock.method(rh, 'depth', () => ({ at: clock.quoteAt - DEPTH_MAX_GAP_MS - 1, bid: 99, ask: 101, bid1k: 98, ask1k: 102, bid100k: null, ask100k: null }));
  const write = t.mock.method(store, 'addNewSamples', () => { throw new Error('写入未完成'); });
  await assert.rejects(engine.pollVar(signal), /写入未完成/);
  assert.equal(engine.views.state().sources.var.poll, null);
  write.mock.restore();
  const receivedAt = clock.now;
  await engine.pollVar(signal);
  const row = store.latest(VAR)!;
  assert.deepEqual(requests, ['5', '5']);
  assert.deepEqual([row.t, row.receivedAt, row.decisionAt, row.bAt, row.bRxAt], [clock.quoteAt, receivedAt, clock.now, clock.quoteAt - 100, null]);
  assert.deepEqual([row.aTkAt, row.aTkReceivedAt, row.aTkQty, row.aBidTk], [clock.now - age, clock.now, 5, 99.5]);
  assert.deepEqual([row.aFunding, row.bBid1k, row.bBidRx], [0.1 / (365 * 24), null, null]);
  assert.equal(engine.views.state().sources.var.poll?.noLive, 1);
  await engine.pollVar(signal);
  assert.equal(engine.views.state().sources.var.poll?.unchanged, 1);
  clock.now += 60_000;
  clock.quoteAt = clock.now;
  age++;
  await engine.pollVar(signal);
  const next = store.latest(VAR)!;
  assert.deepEqual([next.t, next.aBid0, next.aBidTk, next.aTkReceivedAt], [clock.quoteAt, 99, null, null]);
});

test('询价期间目录变化后使用当前配对，中止与公开报价失败不覆盖上次采样结果', async t => {
  const stop = new AbortController();
  let action: 'change' | 'abort' | 'fail' = 'change';
  const { engine, clock, store } = await marketEngine(t, async () => {
    if (action === 'change') {
      clock.symbol = 'ETH';
      await engine.refreshCatalog(signal);
    }
    if (action === 'abort') stop.abort();
    throw new Error('询价失败');
  });
  t.mock.method(engine.stream()!, 'topAt', () => top(clock.now));
  const source = () => engine.views.state().sources.var;
  await engine.pollVar(signal);
  assert.equal(source().poll?.tokenFailed, 1);
  assert.equal(source().poll?.fresh, 0);
  assert.equal(store.latest(VAR), null);
  clock.now += 60_000;
  clock.symbol = 'BTC';
  clock.quoteAt = clock.now;
  await engine.refreshCatalog(signal);
  action = 'abort';
  await engine.pollVar(stop.signal);
  assert.equal(source().poll?.at, T0);
  assert.equal(store.latest(VAR), null);
  action = 'fail';
  await engine.pollVar(signal);
  assert.equal(store.latest(VAR)?.t, clock.quoteAt);
  assert.equal(source().poll?.written, 1);
  assert.equal(source().poll?.tokenFailed, 1);
  clock.varError = true;
  clock.now += 60_000;
  await engine.pollVar(signal);
  assert.deepEqual([source().error, source().ok, source().poll?.at], ['公开报价读取失败', clock.quoteAt, clock.quoteAt]);
});

function closed(id: string, closedAt: number, netUsd: number): LivePosition {
  const leg = { symbol: 'BTC', qty: 1, exitQty: 1, entryQuote: 100, exitQuote: 100, feesUsd: 0, estimated: false };
  return {
    id, symbol: LIVE, closedAt, updatedAt: closedAt, openedAt: closedAt - 60_000, state: 'closed', step: 'settle',
    direction: 'a_rich', ratio: 1, a: { ...leg, venue: 'rh', side: 'sell' }, b: { ...leg, venue: 'lighter', side: 'buy' },
    plan: { qty: 1, limit: 100 }, pending: null, tries: 0, retryAt: 0, closeReason: 'revert', singleLeg: false, netUsd, note: '',
    strategy: { notionalUsd: 100, entrySpread: 10, entryBaseline: 0, entryRegime: 'all', aFeeBps: 0, bFeeBps: 0, estimated: false, arb: true },
  };
}

test('平仓统计按引擎隔离，24 小时末毫秒仍命中，越界、回拨、跨 UTC 日与版本变化重新读库', async t => {
  const { engine, store, clock } = await marketEngine(t);
  const other = await marketEngine(t);
  store.saveLive(closed('edge', T0 - DAY + 1, 5));
  other.store.saveLive(closed('edge', T0 - DAY + 1, -3));
  assert.equal(store.liveClosedVersion(), other.store.liveClosedVersion());
  const query = t.mock.method(store, 'liveArbClosedForSymbolSince');
  const telemetry = () => engine.views.arb().candidates[0].telemetry;
  const first = telemetry();
  assert.equal(first.totalNetUsd, 5);
  assert.equal(other.engine.views.arb().candidates[0].telemetry.totalNetUsd, -3);
  clock.now++;
  assert.equal(telemetry(), first);
  assert.equal(query.mock.callCount(), 1);
  clock.now++;
  assert.equal(telemetry().trades, 0);
  clock.now--;
  assert.equal(telemetry().trades, 1);
  assert.equal(query.mock.callCount(), 3);
  store.saveLive(closed('today', clock.now, 2));
  const sameDay = engine.views.arb();
  assert.deepEqual([sameDay.summary.todayNetUsd, sameDay.summary.totalNetUsd, sameDay.candidates[0].telemetry.trades], [2, 7, 2]);
  clock.now = Date.parse('2026-11-24T00:00:00Z');
  const tomorrow = engine.views.arb();
  assert.deepEqual([tomorrow.summary.todayNetUsd, tomorrow.summary.totalNetUsd, tomorrow.candidates[0].telemetry.todayNetUsd], [0, 7, 0]);
  store.deleteLive('today');
  const after = engine.views.arb();
  assert.deepEqual([after.summary.totalNetUsd, after.candidates[0].telemetry.trades], [5, 0]);
});
