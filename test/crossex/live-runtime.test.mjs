// 复制自 project-aggregation 工作台 modules/crossex/tests/live-runtime.test.mjs（提交 7745181），改动：import 路径；账户写者（account-writer）用例跳过；文件末尾另加本仓库的排队上限、ownsLock 与成交索引用例。
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtempSync, rmSync, readFileSync } from 'node:fs';
import { request as httpRequest } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve, relative, isAbsolute } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createStore } from './workbench-store.mjs';
import { createLiveRuntime } from '../../src/vendor/crossex/live-runtime.mjs';
import { createCrossexSupervisor, createLockWatch, crossexViews } from '../../src/service/crossex.ts';
import { crossexHttp, crossexTradeRequests } from '../../src/crossex/module-http.ts';
import { openCrossexStore } from '../../src/crossex/store.ts';
import { createExecutorServer } from '../../src/http.ts';
import { CLIENT_ADDRESS_HEADER, EXECUTION_HEADER } from '../../src/http-public.ts';
import { registerModuleHttp } from '../../src/module-routes.ts';
import { openSessionStore } from '../../src/sessions.ts';
import { TRADE_REQUEST_STATUS_PATH, tradeRequestWritePath } from '../../src/trade-request.ts';
// The workbench account writer is not part of this repository (docs/crossex.md §2.3): tests that need it are skipped.
const createAccountWriter = () => { throw new Error('account-writer is not part of this repository'); };
const accountKey = () => '';
import { createGateClient } from '../../src/vendor/crossex/live-client.mjs';

const epoch = 1791430000000;
const symbols = ['BINANCE_FUTURE_BTC_USDT', 'BYBIT_FUTURE_BTC_USDT'];
const clone = value => JSON.parse(JSON.stringify(value));
if (process.env.CROSSEX_LOAD_BASELINE === '1') {
  const { runRetentionBaseline } = await import('./retention-load.mjs');
  test('CrossEx 历史负载基线', t => runRetentionBaseline(t, fixture));
}
function fixture(t, options = {}) {
  const directory = mkdtempSync(join(tmpdir(), 'crossex-live-'));
  const { managed = false, storeFactory = createStore, liveFactory = createLiveRuntime, ...runtimeOverrides } = options;
  let store = storeFactory(directory);
  const calls = { create: [], cancel: [], reads: 0, history: [] }, remote = new Map();
  let now = epoch, revision = 'original', rejectCredentials = false, responseMode = 'FILLED', mutate = null, readHook = null, accountHook = null, held = [], open = [];
  let account = { user_id: '123', position_mode: 'DUAL', account_mode: 'CROSS_EXCHANGE', exchange_type: 'CROSSEX', available_margin: '10000', assets: [{ coin: 'USDT', balance: '1000' }] };
  const client = {
    async getAccount() { calls.reads++; if (accountHook) await accountHook(); if (rejectCredentials) throw new Error('secret should never escape'); return clone(account); },
    async getPositions() { calls.reads++; return clone(held); },
    async getOpenOrders() { calls.reads++; return clone(open.length ? open : [...remote.values()].filter(o => ['NEW', 'OPEN', 'PARTIALLY_FILLED'].includes(o.state))); },
    async getOrder(key) { calls.reads++; if (readHook) readHook(); const result = [...remote.values()].find(o => o.order_id === key || o.text === key); if (!result) throw new Error('TRADE_ORDER_NOT_FOUND_ERROR'); return clone(result); },
    async getHistoryOrders(input) { calls.history.push(input); return clone([...remote.values()].filter(o => ['FILLED', 'CANCELLED', 'FAIL', 'REJECT'].includes(o.state))); },
    async getLeverages(selected) { return Object.fromEntries(selected.map(symbol => [symbol, '10'])); },
    async getRiskLimits(selected) { return selected.map(symbol => ({ symbol, tiers: [{ leverage_max: '100', max_risk_limit_value: '1000000' }] })); },
    async getFees() { return []; }, async getTrades() { return []; }, async getAccountBook() { return []; }, async getAdlRanks() { return []; },
    async createOrder(payload) {
      const intent = store.db.prepare('SELECT state FROM live_orders WHERE text=?').get(payload.text);
      assert.equal(intent?.state, 'SENDING', 'intent must be durable before network write'); calls.create.push(clone(payload));
      if (responseMode === 'TIMEOUT') return new Promise(() => {});
      const row = { ...payload, user_id: account.user_id, order_id: `order-${calls.create.length}`, state: responseMode,
        executed_qty: responseMode === 'FILLED' ? payload.qty : responseMode === 'PARTIALLY_FILLED' ? '0.5' : '0', executed_amount: '100', executed_avg_price: payload.price };
      if (mutate) mutate(row);
      remote.set(row.order_id, row); return { order_id: row.order_id, text: row.text };
    },
    async cancelOrder(key) { calls.cancel.push(key); const row = remote.get(key); return { order_id: row.order_id, text: row.text }; },
  };
  const market = {
    revision: () => revision,
    view: () => ({ now, config: {}, opportunities: [], fx: [] }),
    async previewOpen(signalId) { return { kind: 'open', signalId, base: 'BTC', expiresAt: now + 30000, warnings: [], limits: { maxOpen: 3, maxTotalNotional: '2000', cooldownSeconds: 0 },
      legs: symbols.map((symbol, i) => ({ symbol, exchange: i ? 'bybit' : 'binance', side: i ? 'SELL' : 'BUY', positionSide: i ? 'SHORT' : 'LONG', quantity: '1', price: i ? '101' : '100', quoteCurrency: 'USDT', notionalUSDT: '101' })) }; },
    async revalidateOpen() {},
    async previewClose(p, quantity) { return { kind: 'close', base: p.symbol.split('_')[2], expiresAt: now + 30000, warnings: [], legs: [{ symbol: p.symbol, exchange: 'binance', side: p.position_side === 'LONG' ? 'SELL' : 'BUY', positionSide: p.position_side, quantity: quantity ?? p.position_qty.replace(/^-/, ''), price: '100' }] }; },
    async revalidateClose() {},
  };
  const writers = [];
  const makeWriter = () => {
    const writer = createAccountWriter({ databasePath: join(directory, 'account-writer.sqlite'), moduleId: 'crossex', runtimeId: `fixture-${writers.length}`, now: () => now });
    writers.push(writer); return writer;
  };
  const runtimeOptions = { market, clientFactory: () => client, clock: () => now, requestTimeoutMs: 20, confirmationPollMs: 0,
    ...(managed ? { accountWriter: makeWriter() } : {}), ...runtimeOverrides };
  let runtime = liveFactory(store, runtimeOptions);
  t.after(async () => { await runtime.stop(); for (const writer of writers) writer.close(); store.close(); const target = resolve(directory), child = relative(resolve(tmpdir()), target); assert.ok(child && !child.startsWith('..') && !isAbsolute(child) && child.startsWith('crossex-live-')); rmSync(target, { recursive: true, force: true }); });
  return { calls, remote, directory, market, client, runtimeOptions,
    get store() { return store; },
    get writer() { return runtimeOptions.accountWriter; },
    get runtime() { return runtime; }, get now() { return now; },
    account(value) { account = { ...account, ...value }; }, positions(value) { held = value; }, orders(value) { open = value; },
    mode(value) { responseMode = value; }, mutate(fn) { mutate = fn; }, onOrderRead(fn) { readHook = fn; }, onAccountRead(fn) { accountHook = fn; }, credentialsFail(value) { rejectCredentials = value; },
    changeConfig() { revision += '-changed'; }, advance(ms) { now += ms; },
    async connect() { return runtime.connection({ apiKey: 'test-api-key-1234', apiSecret: 'test-secret-5678' }); },
    async preview() { return runtime.preview({ kind: 'open', signalId: 'signal-1' }); },
    async confirm(preview, requestId = 'request-test-001') { return runtime.confirm({ previewId: preview.id, requestId }); },
    async enableManagement() { await runtime.stop(); runtimeOptions.accountWriter = makeWriter(); runtime = createLiveRuntime(store, runtimeOptions); },
    async reopen({ openStore, createRuntime = createLiveRuntime } = {}) {
      await runtime.stop();
      if (openStore) { const previous = store; store = openStore(directory); previous.close(); }
      if (writers.includes(runtimeOptions.accountWriter)) { runtimeOptions.accountWriter.close(); runtimeOptions.accountWriter = makeWriter(); }
      runtime = createRuntime(store, runtimeOptions);
    },
  };
}

test('connection encrypts credentials and previews/background reads never write orders', async t => {
  const f = fixture(t); const connection = await f.connect();
  assert.equal(connection.keySuffix, '1234'); assert.equal(connection.permissions.trade, 'unknown');
  const preview = await f.preview(); await f.runtime.refresh();
  assert.equal(preview.expiresAt - preview.createdAt, 30000); assert.equal(preview.canConfirm, true);
  assert.deepEqual(f.calls.create, []); assert.deepEqual(f.calls.cancel, []);
  assert.equal(f.store.db.prepare('SELECT count(*) n FROM live_orders').get().n, 0);
  const stored = f.store.db.prepare('SELECT json FROM live_connection').get().json;
  assert.ok(!stored.includes('test-api-key-1234') && !stored.includes('test-secret-5678'));
  assert.ok(!JSON.stringify(f.runtime.view()).includes('test-secret'));
  assert.ok(!readFileSync(join(f.directory, 'crossex.sqlite')).includes(Buffer.from('test-secret-5678')));
});

function cooldownFixture(t, venue = 'gate', base = 'LUNA2') {
  const f = fixture(t, { ownerLeaseMs: 120000 });
  const nativeBase = base === 'LUNA2' ? 'LUNA' : base;
  const selected = [`${venue.toUpperCase()}_FUTURE_${nativeBase}_USDT`, `BINANCE_FUTURE_${base}_USDT`];
  const limits = { maxOpen: 3, notionalPerLeg: 100, maxTotalNotional: '2000', cooldownSeconds: 60 };
  let capacityReads = 0;
  f.market.config = () => limits;
  f.market.previewOpen = async signalId => ({ kind: 'open', signalId, base, expiresAt: f.now + 30000, warnings: [], limits,
    legs: selected.map((symbol, i) => ({ symbol, exchange: i ? 'binance' : venue, side: i ? 'SELL' : 'BUY',
      positionSide: i ? 'SHORT' : 'LONG', quantity: '200', price: '0.05', quoteCurrency: 'USDT', notionalUSDT: '10' })) });
  f.market.openCapacityContext = async request => {
    capacityReads++;
    return { base, config: limits, sourceAt: f.now, expiresAt: f.now + 10000, notes: [],
      legs: request.requests.map(leg => ({ ...leg, quoteCurrency: 'USDT', price: '0.05', budgetPrice: '0.05', fxRate: '1', depthQuantity: '10000',
        rule: { min_size: '1', lot_size: '1', min_notional: '5', max_market_size: '10000', max_limit_size: '10000' } })) };
  };
  f.client.getRiskLimits = async selected => selected.map(symbol => ({ symbol,
    tiers: [{ min_risk_limit_value: '0', max_risk_limit_value: '1000000', leverage_max: '100' }] }));
  return { ...f, selected, get capacityReads() { return capacityReads; },
    capacity: () => f.runtime.openCapacity({ pair: { longSymbol: selected[0], shortSymbol: selected[1], quantity: '200' } }),
    history(historyBase) {
      const id = `history-${historyBase}`;
      // Persist the legacy shape: there is no exchange field on an execution.
      f.store.prepare('INSERT INTO live_executions VALUES (?,?,?,?)').run(id, `preview-${id}`, f.now,
        JSON.stringify({ id, kind: 'open', base: historyBase, createdAt: f.now, updatedAt: f.now }));
    } };
}

test('alias cooldown blocks new LUNA2 previews from legacy LUNA history and expires without changing orders', async t => {
  for (const venue of ['gate', 'okx']) {
    const f = cooldownFixture(t, venue); await f.connect(); f.history('LUNA');
    await assert.rejects(f.preview(), /冷却期/);
    assert.deepEqual(f.calls.create, []);
    assert.equal(f.store.prepare('SELECT count(*) n FROM live_previews').get().n, 0);
    f.advance(60000);
    const preview = await f.preview();
    assert.equal(preview.base, 'LUNA2');
    assert.equal((await f.confirm(preview)).state, 'completed');
    assert.deepEqual(f.calls.create.map(({ symbol, qty, price, side }) => ({ symbol, qty, price, side })), [
      { symbol: f.selected[0], qty: '200', price: '0.05', side: 'BUY' },
      { symbol: f.selected[1], qty: '200', price: '0.05', side: 'SELL' },
    ]);
  }
});

test('alias cooldown rechecks legacy LUNA history added after a LUNA2 preview before confirming', async t => {
  for (const venue of ['gate', 'okx']) {
    const f = cooldownFixture(t, venue); await f.connect(); const preview = await f.preview();
    f.history('LUNA');
    await assert.rejects(f.confirm(preview), /冷却期/);
    assert.deepEqual(f.calls.create, []);
    assert.equal(f.store.prepare('SELECT count(*) n FROM live_orders').get().n, 0);
    assert.equal(f.store.prepare('SELECT count(*) n FROM live_requests').get().n, 0);
    assert.equal(f.store.prepare('SELECT consumed FROM live_previews WHERE id=?').get(preview.id).consumed, 0);
  }
});

test('alias cooldown blocks native LUNA capacity from canonical LUNA2 history and recovers at expiry', async t => {
  for (const venue of ['gate', 'okx']) {
    const f = cooldownFixture(t, venue); await f.connect(); f.history('LUNA2');
    const blocked = await f.capacity();
    assert.equal(blocked.status, 'blocked');
    assert.match(blocked.reason, /冷却期/);
    assert.equal(blocked.maxQuantity, '0');
    assert.equal(f.capacityReads, 0, 'cooldown must stop capacity before public market and risk reads');
    f.advance(60000); await f.runtime.refresh({ includeView: false });
    const ready = await f.capacity();
    assert.equal(ready.status, 'ready', ready.reason);
    assert.equal(ready.inputWithinCapacity, true);
    assert.deepEqual(ready.legs.map(leg => leg.symbol), f.selected);
    assert.deepEqual(f.calls.create, []);
    for (const table of ['live_previews', 'live_orders', 'live_requests']) assert.equal(f.store.prepare(`SELECT count(*) n FROM ${table}`).get().n, 0);
  }
});

test('alias cooldown keeps Terra Classic LUNC separate in both directions', async t => {
  for (const [base, history] of [['LUNA2', 'LUNC'], ['LUNC', 'LUNA2']]) {
    const f = cooldownFixture(t, 'gate', base); await f.connect(); f.history(history);
    const preview = await f.preview(), capacity = await f.capacity();
    assert.equal(preview.canConfirm, true);
    assert.equal(preview.base, base);
    assert.equal(capacity.status, 'ready', capacity.reason);
    assert.equal(capacity.inputWithinCapacity, true);
    assert.deepEqual(f.calls.create, []);
  }
});

test('confirmation applies refreshed valuations to total, margin and risk-tier checks before any write', async t => {
  for (const scenario of ['total', 'margin', 'tier']) {
    const f = fixture(t), previewOpen = f.market.previewOpen;
    if (scenario === 'total') f.market.previewOpen = async signal => { const plan = await previewOpen(signal); plan.limits.maxTotalNotional = '205'; return plan; };
    if (scenario === 'margin') f.account({ available_margin: '23' });
    if (scenario === 'tier') f.client.getRiskLimits = async selected => selected.map(symbol => ({ symbol, tiers: [{ leverage_max: '100', max_risk_limit_value: '105' }] }));
    await f.connect(); const preview = await f.preview();
    f.market.revalidateOpen = async plan => { for (const leg of plan.legs) { leg.referencePrice = '110'; leg.notionalUSDT = '110'; } };
    await assert.rejects(f.confirm(preview), { message: scenario === 'total' ? '订单超过账户总名义额上限' : scenario === 'margin' ? '账户可用保证金不足以覆盖订单及 10% 预留' : `${symbols[0]} 超过当前杠杆允许的风险档位名义额` });
    assert.deepEqual(f.calls.create, []); assert.deepEqual(f.calls.cancel, []);
    assert.equal(f.store.db.prepare('SELECT count(*) n FROM live_orders').get().n, 0);
    assert.equal(f.store.db.prepare('SELECT count(*) n FROM live_executions').get().n, 0);
  }
});

test('refreshed valuation below all limits preserves exact orders, saved preview and confirmation idempotency', async t => {
  const f = fixture(t); await f.connect(); const preview = await f.preview();
  const original = f.store.db.prepare('SELECT json FROM live_previews WHERE id=?').get(preview.id).json;
  f.market.revalidateOpen = async plan => { for (const leg of plan.legs) { leg.referencePrice = '110'; leg.notionalUSDT = '110'; } };
  const result = await f.confirm(preview);
  assert.equal(result.state, 'completed'); assert.equal(f.calls.create.length, 2);
  assert.deepEqual(f.calls.create.map(({ qty, price, side }) => ({ qty, price, side })), preview.legs.map(({ quantity, price, side }) => ({ qty: quantity, price, side })));
  assert.equal(f.store.db.prepare('SELECT json FROM live_previews WHERE id=?').get(preview.id).json, original);
  assert.equal((await f.confirm(preview)).id, result.id); assert.equal(f.calls.create.length, 2);
});

test('connection setup and background synchronization do not require the full display view', async t => {
  const f = fixture(t);
  f.market.view = () => { throw new Error('Large market display is unavailable'); };
  assert.equal(f.runtime.connectionView().configured, false);
  assert.equal(await f.runtime.refresh({ includeView: false }), undefined);
  assert.equal((await f.connect()).configured, true);
  assert.equal(await f.runtime.refresh({ includeView: false }), undefined);
  assert.equal(f.runtime.connectionView().accountId, '123');
  assert.equal((await f.runtime.disconnect()).configured, false);
  assert.deepEqual(f.calls.create, []); assert.deepEqual(f.calls.cancel, []);
});

test('one display snapshot reuses its order read across a large execution history', t => {
  const f = fixture(t), db = f.store.db;
  f.store.transaction(() => {
    for (let n = 0; n < 100; n++) {
      const executionId = `history-${n}`;
      db.prepare('INSERT INTO live_executions VALUES (?,?,?,?)').run(executionId, `preview-${n}`, epoch + n, JSON.stringify({ id: executionId, kind: 'open' }));
      for (let index = 0; index < 2; index++) {
        const id = `${executionId}-${index}`, order = { id, executionId, index, version: 1, status: 'FILLED', quantity: '1', executedQty: '1', symbol: symbols[index] };
        db.prepare('INSERT INTO live_orders VALUES (?,?,?,?,?,?,?)').run(id, executionId, id, 1, 'FILLED', epoch + n, JSON.stringify(order));
      }
    }
  });
  const prepare = f.store.prepare; let orderReads = 0;
  f.store.prepare = sql => { if (/FROM live_orders/.test(sql)) orderReads++; return prepare(sql); };
  try {
    const state = f.runtime.view();
    assert.equal(state.live.executions.length, 100);
    assert.ok(state.live.executions.every(e => e.state === 'completed' && e.legs.length === 2 && e.legs[0].index === 0));
    // Query count does not grow with executions; remote attribution queries grow with open orders.
    assert.ok(orderReads <= 4, `each HTTP snapshot must not reread orders for every execution (${orderReads} order queries)`);
  } finally { f.store.prepare = prepare; }
});

test('double confirmation is idempotent and each complete fill precedes the next leg', async t => {
  const f = fixture(t); await f.connect(); const preview = await f.preview();
  const [a, b] = await Promise.all([f.confirm(preview), f.confirm(preview)]);
  assert.equal(a.id, b.id); assert.equal(a.state, 'completed'); assert.equal(f.calls.create.length, 2);
  assert.equal(new Set(f.calls.create.map(o => o.text)).size, 2);
  assert.ok(f.calls.create.every(o => o.type === 'LIMIT' && o.time_in_force === 'IOC' && o.reduce_only === 'false'));
  await assert.rejects(f.confirm(preview, 'request-other-002'), /已确认/);
  await assert.rejects(f.runtime.confirm({ previewId: 'another-preview', requestId: 'request-test-001' }), /不同操作/);
});

test('partial first leg leaves real fill visible and never submits or resumes second leg', async t => {
  const f = fixture(t); f.mode('PARTIALLY_FILLED'); await f.connect(); const preview = await f.preview(), result = await f.confirm(preview);
  assert.equal(f.calls.create.length, 1); assert.equal(result.legs[0].executedQty, '0.5'); assert.equal(result.legs[1].status, 'UNSENT');
  await f.reopen(); await f.runtime.refresh();
  assert.equal(f.calls.create.length, 1); assert.equal(f.calls.cancel.length, 0);
  assert.equal(f.runtime.view().live.executions[0].legs[0].executedQty, '0.5');
});

test('a market disconnect after Gate accepts the first leg still reconciles its ID and prevents sending the second leg', async t => {
  const f = fixture(t); await f.connect();
  let generation = 'first';
  f.market.revalidateOpen = async plan => { const captured = generation; plan.quotesCurrent = () => generation === captured; };
  const preview = await f.preview();
  f.onOrderRead(() => { generation = null; });
  const execution = await f.confirm(preview);
  assert.deepEqual(execution.legs.map(order => order.status), ['FILLED', 'UNSENT']);
  assert.equal(execution.legs[0].orderId, 'order-1');
  generation = 'second'; f.onOrderRead(null);
  const { reads } = f.calls;
  await f.runtime.refresh({ includeView: false });
  assert.ok(f.calls.reads > reads);
  assert.equal((await f.confirm(preview)).id, execution.id);
  assert.equal(f.calls.create.length, 1);
});

test('ACK without fill does not send second leg', async t => {
  const f = fixture(t); f.mode('NEW'); await f.connect(); const result = await f.confirm(await f.preview());
  assert.equal(f.calls.create.length, 1); assert.equal(result.legs[0].status, 'NEW'); assert.equal(result.legs[0].executedQty, '0');
  assert.equal(result.legs[1].status, 'UNSENT');
});

test('timeout plus not-found/history absence remains unknown and cannot resend or rotate keys', async t => {
  const f = fixture(t); f.mode('TIMEOUT'); await f.connect(); const preview = await f.preview();
  const result = await f.confirm(preview); assert.equal(result.state, 'reconciling'); assert.equal(f.calls.create.length, 1);
  await f.runtime.refresh(); await f.reopen(); await f.runtime.refresh();
  assert.equal(f.calls.create.length, 1); assert.equal(f.calls.cancel.length, 0);
  assert.equal(f.runtime.view().live.executions[0].legs[0].status, 'UNKNOWN');
  assert.equal(f.runtime.view().live.tradingAllowed, false);
  assert.ok(f.calls.history.every(range => range.from === epoch - 60000 && range.to === epoch));
  await assert.rejects(f.connect(), /活动或未知订单/);
  assert.equal((await f.confirm(preview)).id, result.id);
});

test('manual cancellation stays pending after ACK and open read; background never cancels again', async t => {
  const f = fixture(t); f.mode('OPEN'); await f.connect(); const execution = await f.confirm(await f.preview()), order = execution.legs[0];
  const cancellation = await f.runtime.cancel({ orderId: order.id, requestId: 'cancel-request-01' });
  assert.equal(cancellation.order.status, 'CANCEL_PENDING');
  await f.runtime.refresh(); assert.equal(f.calls.cancel.length, 1);
  assert.equal(f.runtime.view().live.orders.find(o => o.id === order.id).status, 'CANCEL_PENDING');
  await assert.rejects(f.runtime.cancel({ orderId: order.id, requestId: 'cancel-request-02' }), /不能重复撤单/);
  await f.runtime.cancel({ orderId: order.id, requestId: 'cancel-request-01' }); assert.equal(f.calls.cancel.length, 1);
  f.remote.get(order.orderId).state = 'CANCELLED'; await f.runtime.refresh();
  assert.equal(f.runtime.view().live.orders.find(o => o.id === order.id).status, 'CANCELLED');
  assert.equal(f.calls.cancel.length, 1);
});

test('order identity mismatch and overfill freeze confirmation', async t => {
  for (const mutation of [row => { row.symbol = 'GATE_FUTURE_ETH_USDT'; }, row => { row.executed_qty = '2'; }, row => { row.user_id = '999'; }]) {
    const f = fixture(t); f.mutate(mutation); await f.connect(); const result = await f.confirm(await f.preview());
    assert.equal(result.legs[0].status, 'INVALID'); assert.equal(result.legs[0].executedQty, '0'); assert.equal(f.calls.create.length, 1);
    assert.equal(f.runtime.view().live.tradingAllowed, false);
  }
});

test('cumulative fills never regress', async t => {
  const f = fixture(t); f.mode('PARTIALLY_FILLED'); await f.connect(); const result = await f.confirm(await f.preview());
  f.remote.get(result.legs[0].orderId).executed_qty = '0.4'; await f.runtime.refresh();
  const order = f.runtime.view().live.orders.find(o => o.id === result.legs[0].id);
  assert.equal(order.status, 'INVALID'); assert.equal(order.filledQuantity, '0.5');
});

test('restart converts persisted unsent intent to UNSENT and in-flight intent to UNKNOWN', async t => {
  const f = fixture(t); f.mode('OPEN'); await f.connect(); const result = await f.confirm(await f.preview());
  for (const [i, order] of result.legs.entries()) {
    order.status = i ? 'PREPARED' : 'SENDING';
    f.store.db.prepare('UPDATE live_orders SET state=?,json=? WHERE id=?').run(order.status, JSON.stringify(order), order.id);
  }
  await f.reopen();
  const restored = f.runtime.view().live.executions[0];
  assert.deepEqual(restored.legs.map(o => o.status), ['UNKNOWN', 'UNSENT']);
  await f.runtime.refresh(); assert.equal(f.calls.create.length, 1); assert.equal(f.calls.cancel.length, 0);
});

test('failed candidate credentials do not replace working encrypted connection', async t => {
  const f = fixture(t); await f.connect(); const before = f.store.db.prepare('SELECT json FROM live_connection').get().json;
  f.credentialsFail(true); await assert.rejects(f.connect());
  assert.equal(f.store.db.prepare('SELECT json FROM live_connection').get().json, before);
  assert.ok(!JSON.stringify(f.runtime.view()).includes('secret should'));
});

test('preview expires and config or position snapshot changes require a new preview', async t => {
  const f = fixture(t); await f.connect(); const a = await f.preview(); f.advance(30000);
  await assert.rejects(f.confirm(a), /过期/);
  const b = await f.preview(); f.changeConfig(); await assert.rejects(f.confirm(b), /设置已变化/);
  const c = await f.preview(); f.positions([{ user_id: '123', symbol: 'GATE_FUTURE_ETH_USDT', position_side: 'LONG', position_qty: '1', mark_price: '100' }]);
  await assert.rejects(f.confirm(c), /持仓或设置已变化/); assert.equal(f.calls.create.length, 0);
});

test('external positions support partial reduce-only close without Monitor signal', async t => {
  const f = fixture(t); f.positions([{ user_id: '123', symbol: symbols[0], position_side: 'LONG', position_qty: '2', mark_price: '100' }]); await f.connect();
  const selected = f.runtime.view().live.positions[0]; assert.equal(selected.baseQuantity, '2');
  const preview = await f.runtime.preview({ kind: 'close', positionId: selected.id, quantity: '0.25' });
  const result = await f.confirm(preview);
  assert.equal(result.state, 'completed'); assert.equal(f.calls.create.length, 1);
  assert.equal(f.calls.create[0].qty, '0.25'); assert.equal(f.calls.create[0].side, 'SELL');
  assert.equal(f.calls.create[0].position_side, 'LONG'); assert.equal(f.calls.create[0].reduce_only, 'true');
});

test('unknown mode fails closed and SINGLE quantity-sign inference remains explicit', async t => {
  const f = fixture(t); f.account({ position_mode: 'UNRECOGNIZED' }); await f.connect();
  await assert.rejects(f.preview(), /持仓模式不明/);
  f.account({ position_mode: 'SINGLE' }); f.positions([{ user_id: '123', symbol: symbols[0], position_side: 'NONE', position_qty: '1', mark_price: '100' }]);
  await f.runtime.refresh();
  const preview = await f.runtime.preview({ kind: 'close', positionId: `${symbols[0]}:NONE` });
  assert.equal(preview.selectedPositionSide, 'LONG'); assert.equal(preview.positions[0].directionSource, 'quantity_sign');
  assert.equal(f.calls.create.length, 0);
});

test('SINGLE inferred direction rejects a conflicting override and keeps close reduce-only', async t => {
  const f = fixture(t); f.account({ position_mode: 'SINGLE' }); f.positions([{ user_id: '123', symbol: symbols[0], position_side: 'NONE', position_qty: '1', mark_price: '100' }]);
  await f.connect(); await assert.rejects(f.runtime.preview({ kind: 'close', positionId: `${symbols[0]}:NONE`, positionSide: 'SHORT' }), /不一致/);
  const preview = await f.runtime.preview({ kind: 'close', positionId: `${symbols[0]}:NONE`, positionSide: 'LONG' });
  assert.equal(preview.selectedPositionSide, 'LONG'); assert.ok(preview.warnings.some(w => w.includes('符号推导')));
  f.mode('REJECT'); await f.confirm(preview);
  assert.equal(f.calls.create[0].position_side, 'NONE'); assert.equal(f.calls.create[0].side, 'SELL'); assert.equal(f.calls.create[0].reduce_only, 'true');
  await f.runtime.refresh(); assert.equal(f.calls.create.length, 1);
});

test('asynchronous acceptance can settle within the same manual confirmation read budget', async t => {
  const f = fixture(t, { confirmationPollMs: 1000, pollIntervalMs: 5 }); f.mode('OPEN');
  f.mutate(row => { setTimeout(() => { row.state = 'FILLED'; row.executed_qty = row.qty; }, 10); });
  await f.connect(); const result = await f.confirm(await f.preview());
  assert.equal(result.state, 'completed'); assert.equal(f.calls.create.length, 2);
});

test('only definite pre-submission errors are labeled not_submitted', async t => {
  const f = fixture(t); await f.connect(); const preview = await f.preview(); f.advance(30000);
  await assert.rejects(f.confirm(preview), error => error.requestStatus === 'not_submitted');
  const next = await f.preview(); f.mode('TIMEOUT'); await f.confirm(next);
  await assert.rejects(f.runtime.confirm({ requestId: 'request-test-001', previewId: 'changed-id' }), error => error.requestStatus === undefined);
});

test('known SINGLE direction closes with NONE and reduce-only', async t => {
  const f = fixture(t); f.account({ position_mode: 'SINGLE' }); f.positions([{ user_id: '123', symbol: symbols[0], position_side: 'SHORT', position_qty: '1', mark_price: '100' }]);
  await f.connect(); const preview = await f.runtime.preview({ kind: 'close', positionId: `${symbols[0]}:SHORT` }); await f.confirm(preview);
  assert.equal(f.calls.create[0].position_side, 'NONE'); assert.equal(f.calls.create[0].side, 'BUY'); assert.equal(f.calls.create[0].reduce_only, 'true');
});

test('another runtime cannot write while the first owns its SQLite lease', async t => {
  const f = fixture(t); await f.connect(); const preview = await f.preview(), follower = createLiveRuntime(f.store, f.runtimeOptions);
  assert.equal(follower.view().live.tradingAllowed, false);
  await assert.rejects(follower.confirm({ previewId: preview.id, requestId: 'follower-confirm-1' }), /另一服务实例/);
  assert.equal(f.calls.create.length, 0); await follower.stop();
  assert.equal(f.runtime.view().live.tradingAllowed, true);
});

test('expired lease makes the process permanently read-only even when no new owner exists', async t => {
  const f = fixture(t); await f.connect(); const preview = await f.preview(); f.advance(61000);
  assert.equal(f.runtime.view().live.tradingAllowed, false);
  await assert.rejects(f.runtime.refresh(), /执行锁已失效/);
  await assert.rejects(f.confirm(preview), /执行锁已失效/); assert.equal(f.calls.create.length, 0);
  f.store.db.prepare('UPDATE live_owner SET expires_at=?').run(f.now + 60000);
  assert.equal(f.runtime.view().live.tradingAllowed, false, 'a late lease extension does not restore authority');
});

test('unknown account mode is observable but cannot submit orders', async t => {
  const f = fixture(t); f.account({ account_mode: null }); await f.connect();
  assert.equal(f.runtime.view().live.connection.connected, true);
  assert.equal(f.runtime.view().live.tradingAllowed, false);
  await assert.rejects(f.preview(), /账户模式不明/); assert.equal(f.calls.create.length, 0);
});

test('slow order reconciliation cannot make an older account snapshot look fresh', async t => {
  const f = fixture(t); f.mode('OPEN'); await f.connect(); const execution = await f.confirm(await f.preview());
  const order = f.remote.get(execution.legs[0].orderId); order.state = 'FILLED'; order.executed_qty = order.qty;
  f.onOrderRead(() => f.advance(16000)); await f.runtime.refresh();
  assert.equal(f.runtime.view().live.asOf, epoch); assert.equal(f.runtime.view().live.stale, true);
  assert.equal(f.runtime.view().live.tradingAllowed, false);
});

test('normal zero-base-quantity spot buy orders do not prevent read-only account synchronization', async t => {
  const f = fixture(t); f.orders([{ user_id: '123', order_id: 'spot-1', text: '', symbol: 'BINANCE_SPOT_BTC_USDT', qty: '0', executed_qty: '0', state: 'OPEN', side: 'BUY' }]);
  await f.connect(); assert.equal(f.runtime.view().live.connection.connected, true);
  assert.equal(f.runtime.view().live.orders[0].quantity, '0'); assert.equal(f.calls.create.length, 0);
});

test('hub summary has the standard health/metrics contract and does not evaluate market candidates', async t => {
  const f = fixture(t);
  assert.equal(f.runtime.summary().health.state, 'offline'); assert.equal(f.runtime.summary().updatedAt, null);
  await f.connect(); f.market.view = () => { throw new Error('summary must not evaluate market data'); };
  const summary = f.runtime.summary(); assert.equal(summary.health.state, 'online'); assert.ok(Array.isArray(summary.metrics));
  assert.equal(summary.health.staleAfterSeconds, 15); assert.equal(summary.updatedAt, new Date(epoch).toISOString());
  f.advance(16000); assert.equal(f.runtime.summary().health.state, 'stale');
  assert.equal(f.runtime.summary().updatedAt, new Date(epoch).toISOString());
});

test('changing settings while the first leg settles prevents the second leg from being sent', async t => {
  const f = fixture(t, { confirmationPollMs: 1000, pollIntervalMs: 5 }); f.mode('OPEN');
  f.mutate(row => { setTimeout(() => { f.changeConfig(); row.state = 'FILLED'; row.executed_qty = row.qty; }, 10); });
  await f.connect(); const result = await f.confirm(await f.preview());
  assert.equal(f.calls.create.length, 1); assert.equal(result.state, 'partial');
  assert.equal(result.legs[0].status, 'FILLED'); assert.equal(result.legs[1].status, 'UNSENT');
  assert.match(result.legs[1].error, /设置\/连接已变化/);
  await f.runtime.refresh(); assert.equal(f.calls.create.length, 1);
});

test('manual confirmations immediately refresh actual positions after complete or partial fills', async t => {
  for (const state of ['FILLED', 'PARTIALLY_FILLED']) {
    const f = fixture(t); f.mode(state);
    f.mutate(row => f.positions(f.calls.create.map((payload, i) => ({ user_id: '123', position_id: `position-${i}`, symbol: payload.symbol,
      position_side: payload.position_side, position_qty: state === 'FILLED' ? payload.qty : row.executed_qty, mark_price: payload.price }))));
    await f.connect(); const result = await f.confirm(await f.preview());
    const positions = f.runtime.view().live.positions;
    assert.equal(positions.length, state === 'FILLED' ? 2 : 1);
    assert.equal(positions[0].quantity, state === 'FILLED' ? '1' : '0.5');
    assert.equal(result.legs[0].executedQty, positions[0].quantity);
  }
});

test('a failed post-confirm account read preserves recorded fills and flags cached positions', async t => {
  const f = fixture(t); await f.connect(); const preview = await f.preview();
  f.mutate(() => f.credentialsFail(true)); const result = await f.confirm(preview);
  assert.equal(result.state, 'completed'); assert.equal(f.calls.create.length, 2);
  assert.ok(f.runtime.view().live.connection.error); assert.equal(f.runtime.view().live.tradingAllowed, false);
  assert.equal((await f.confirm(preview)).id, result.id);
});

test('post-confirm reads use a small bounded allowance and never delay durable execution indefinitely', async t => {
  const f = fixture(t, { postConfirmRefreshMs: 10 }); await f.connect(); const preview = await f.preview();
  f.onAccountRead(() => f.calls.create.length ? new Promise(() => {}) : undefined);
  const result = await f.confirm(preview);
  assert.equal(result.state, 'completed'); assert.equal(f.calls.create.length, 2);
  assert.ok(f.runtime.view().live.connection.error);
});

test('request status waits for preflight completion and reports a known non-submission without writes', async t => {
  const f = fixture(t, { requestTimeoutMs: 1000 }); await f.connect(); const preview = await f.preview();
  let release, settled = false;
  f.market.revalidateOpen = () => new Promise((_, reject) => { release = () => reject(new Error('read validation failed')); });
  const confirmation = f.confirm(preview); const rejected = assert.rejects(confirmation);
  await new Promise(setImmediate); assert.equal(typeof release, 'function');
  const lookup = f.runtime.requestStatus('request-test-001').then(value => { settled = true; return value; });
  await new Promise(setImmediate); assert.equal(settled, false);
  release(); await rejected;
  assert.deepEqual(await lookup, { requestId: 'request-test-001', requestStatus: 'not_submitted' });
  assert.equal(f.calls.create.length, 0); assert.equal(f.calls.cancel.length, 0);
  assert.equal(f.store.db.prepare('SELECT count(*) n FROM live_requests').get().n, 0);
});

test('request status recovers persisted confirmation and cancel results without exchange writes', async t => {
  const f = fixture(t); f.mode('OPEN'); await f.connect(); const result = await f.confirm(await f.preview());
  const confirmation = await f.runtime.requestStatus('request-test-001');
  assert.equal(confirmation.requestStatus, 'submitted'); assert.equal(confirmation.kind, 'confirm'); assert.equal(confirmation.result.id, result.id);
  await f.runtime.cancel({ orderId: result.legs[0].id, requestId: 'request-cancel-001' });
  const cancellation = await f.runtime.requestStatus('request-cancel-001');
  assert.equal(cancellation.requestStatus, 'submitted'); assert.equal(cancellation.kind, 'cancel'); assert.equal(cancellation.result.order.status, 'CANCEL_PENDING');
  assert.equal(f.calls.create.length, 1); assert.equal(f.calls.cancel.length, 1);
});

test('v1 request lookup bypasses the writer queue and uses the persisted original session', async t => {
  const f = fixture(t, { requestTimeoutMs: 1000 });
  f.mode('OPEN');
  await f.connect();
  const preview = await f.preview();
  const scope = { session: 'original-session', bind: true, numbered: true };
  const command = { previewId: preview.id, requestId: 'request:legacy.0001' };
  const execution = await f.runtime.confirm(command, scope);
  const cancel = { orderId: execution.legs[0].id, requestId: 'request-cancel-original' };
  await f.runtime.cancel(cancel, scope);

  const reader = crossexTradeRequests({ commandEvidence: (id, subject) => f.runtime.commandEvidence(id, subject) });
  const read = (operation, requestId, subject = scope.session) => reader.read(
    { domain: 'crossex', operation, requestId }, { subject, signal: new AbortController().signal },
  );
  let entered, unblock;
  const reading = new Promise(resolve => { entered = resolve; });
  const release = new Promise(resolve => { unblock = resolve; });
  f.onAccountRead(async () => { entered(); await release; });
  const writer = f.runtime.refresh();
  try {
    await reading;
    const calls = clone(f.calls);
    const confirmation = read('confirm', command.requestId);
    const cancellation = read('cancel', cancel.requestId);
    assert.equal(confirmation.receipt.reference.id, execution.id);
    assert.equal(cancellation.receipt.reference.id, cancel.orderId);
    assert.equal(cancellation.result.value.status, 'CANCEL_PENDING');
    assert.deepEqual(read('confirm', command.requestId, 'other-session'), { state: 'unknown' });
    assert.deepEqual(read('cancel', command.requestId), { state: 'unknown' });
    assert.deepEqual(read('confirm', 'missing-request-1'), { state: 'unknown' });
    assert.deepEqual(f.calls, calls, 'v1 reads must never enter the queue or the venue client');
  } finally { unblock(); await writer; }
  f.onAccountRead(null);

  await f.reopen();
  assert.equal(read('confirm', command.requestId).receipt.reference.id, execution.id);
  await assert.rejects(f.runtime.requestStatus(command.requestId, 'other-session'));
  await assert.rejects(f.runtime.confirm(command, { ...scope, session: 'other-session' }));
  await f.runtime.confirm(command, scope);
  await f.runtime.cancel(cancel, scope);
  assert.equal(f.calls.create.length, 1);
  assert.equal(f.calls.cancel.length, 1);
});

test('a failed v1 session write rolls back both the confirm intent and number reservation', async t => {
  const f = fixture(t);
  await f.connect();
  const preview = await f.preview();
  const command = { previewId: preview.id, requestId: 'private-disk-failure' };
  const scope = { session: 'original-session', bind: true, numbered: true };
  f.store.db.exec("CREATE TRIGGER fail_session_write BEFORE INSERT ON live_request_sessions BEGIN SELECT RAISE(ABORT,'fixture write failure'); END");
  await assert.rejects(f.runtime.confirm(command, scope), { requestStatus: 'not_submitted' });
  assert.equal(f.runtime.commandEvidence(command.requestId, scope.session), null);
  assert.equal(f.store.prepare('SELECT COUNT(*) AS n FROM live_numbered_requests').get().n, 0);
  assert.equal(f.store.prepare('SELECT COUNT(*) AS n FROM live_requests').get().n, 0);
  assert.equal(f.store.prepare('SELECT COUNT(*) AS n FROM live_executions').get().n, 0);
  assert.equal(f.store.prepare('SELECT consumed FROM live_previews WHERE id=?').get(preview.id).consumed, 0);
  assert.equal(f.calls.create.length, 0);

  f.store.db.exec('DROP TRIGGER fail_session_write');
  const execution = await f.runtime.confirm(command, scope);
  assert.equal(f.runtime.commandEvidence(command.requestId, scope.session).id, execution.id);
  assert.equal(f.calls.create.length, 2);
});

test('a failed v1 cancel receipt restores the active order and never sends DELETE', async t => {
  const f = fixture(t);
  f.mode('OPEN');
  await f.connect();
  const execution = await f.confirm(await f.preview());
  const command = { orderId: execution.legs[0].id, requestId: 'private-cancel-disk-failure' };
  const external = { ...f.remote.get(execution.legs[0].orderId), order_id: 'external-order', text: 'external-order-text' };
  f.remote.set(external.order_id, external);
  const cancelExternal = { orderId: external.order_id, requestId: 'private-external-disk-failure' };
  const scope = { session: 'original-session', bind: true, numbered: true };
  f.store.db.exec("CREATE TRIGGER fail_session_write BEFORE INSERT ON live_request_sessions BEGIN SELECT RAISE(ABORT,'fixture write failure'); END");
  await assert.rejects(f.runtime.cancel(command, scope), { requestStatus: 'not_submitted' });
  await assert.rejects(f.runtime.cancel(cancelExternal, scope), { requestStatus: 'not_submitted' });
  assert.equal(f.runtime.commandEvidence(command.requestId, scope.session), null);
  assert.equal(f.runtime.commandEvidence(cancelExternal.requestId, scope.session), null);
  assert.equal(f.store.prepare('SELECT COUNT(*) AS n FROM live_numbered_requests').get().n, 0);
  assert.equal(f.store.prepare('SELECT id FROM live_requests WHERE id=?').get(command.requestId), undefined);
  const order = JSON.parse(f.store.prepare('SELECT json FROM live_orders WHERE id=?').get(command.orderId).json);
  assert.equal(order.status, 'OPEN');
  assert.equal(order.writerCancelPrepared, undefined);
  assert.equal(f.store.prepare("SELECT id FROM live_orders WHERE json_extract(json,'$.orderId')=?").get(external.order_id), undefined);
  assert.deepEqual(f.calls.cancel, []);

  f.store.db.exec('DROP TRIGGER fail_session_write');
  await f.runtime.cancel(command, scope);
  await f.runtime.cancel(command, scope);
  await f.runtime.cancel(cancelExternal, scope);
  await f.runtime.cancel(cancelExternal, scope);
  assert.equal(f.runtime.commandEvidence(command.requestId, scope.session).id, order.id);
  assert.deepEqual(f.calls.cancel, [order.orderId, external.order_id]);
});

const productionHost = { createExecutorServer, registerModuleHttp, crossexHttp, crossexViews, openSessionStore };
const openPlatformStore = (directory, store = openCrossexStore) => store(directory, {
  secret: { apiKey: 'test-api-key-1234', apiSecret: 'test-secret-5678' },
  limits: { notionalPerLeg: 1000, maxOpen: 10, maxTotalNotional: 20000 },
});
const crossexPath = path => `/api/crossex/${path}`;
const writePath = operation => tradeRequestWritePath(crossexPath(operation));
const legacyReadPath = requestId => crossexPath(`requests/${encodeURIComponent(requestId)}`);
const receiptPath = (operation, requestId) => `${TRADE_REQUEST_STATUS_PATH}?${new URLSearchParams({ domain: 'crossex', operation, requestId })}`;

async function startReceiptHost(f, source = productionHost, overrideViews) {
  const socketPath = process.platform === 'win32' ? '\\\\.\\pipe\\crossex-' + randomUUID() : join(f.directory, 'executor.sock');
  const sessions = source.openSessionStore({ file: join(f.directory, 'http-session'), epoch: 'receipt-test', log() {} });
  const views = overrideViews ?? source.crossexViews({ market: f.market, config: { limits: {} }, get live() { return f.runtime; } });
  const accessToken = 'local-receipt-fixture-token';
  const executionBuild = 'receipt-fixture';
  const server = source.createExecutorServer({ executor: {}, accessToken, sessions, executionBuild, browserPort: 8888, log() {},
    moduleHttp: source.registerModuleHttp([source.crossexHttp(views)]),
    ...(source === productionHost ? { tradeRequests: { crossex: crossexTradeRequests(views) } } : {}),
  });
  server.listen(socketPath);
  await once(server, 'listening');
  function send(method, path, { cookie, body, headers = {} } = {}) {
    const payload = body === undefined ? undefined : JSON.stringify(body);
    return new Promise((resolve, reject) => {
      const request = httpRequest({ socketPath, path, method, agent: false, signal: AbortSignal.timeout(5000), headers: {
        host: 'localhost', [CLIENT_ADDRESS_HEADER]: '127.0.0.1', [EXECUTION_HEADER]: executionBuild,
        ...(cookie ? { cookie } : {}), ...(payload === undefined ? {} : {
          'x-pa-executor': '1', 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload),
        }), ...headers,
      } }, response => {
        let text = '';
        response.setEncoding('utf8').on('data', chunk => { text += chunk; });
        response.on('error', reject);
        response.on('end', () => {
          try { resolve({ status: response.statusCode, cookie: response.headers['set-cookie']?.[0]?.split(';')[0], body: text ? JSON.parse(text) : undefined }); }
          catch (error) { reject(error); }
        });
      });
      request.on('error', reject);
      request.end(payload);
    });
  }
  return {
    async login() {
      const answer = await send('GET', `/login?token=${accessToken}`);
      assert.equal(answer.status, 303);
      assert.ok(answer.cookie);
      return answer.cookie;
    },
    get: (path, cookie) => send('GET', path, { cookie }),
    post: (path, cookie, body, headers) => send('POST', path, { cookie, body, headers }),
    close: () => new Promise(resolve => server.close(resolve)),
  };
}

test('v1 cancel persists the pre-dispatch account sync refusal and can cancel with a new number after recovery', async t => {
  const f = fixture(t, { storeFactory: openPlatformStore });
  f.mode('OPEN');
  await f.connect();
  const { legs: [order] } = await f.confirm(await f.preview());
  const host = await startReceiptHost(f);
  try {
    const owner = await host.login(), other = await host.login();
    const statePath = crossexPath('state?opportunities=0');
    const before = await host.get(statePath, owner);
    assert.equal(before.body.live.orders.find(item => item.id === order.id)?.canCancel, true);

    const command = { orderId: order.id, requestId: 'private-cancel-account-sync' };
    const original = receiptPath('cancel', command.requestId);
    f.onAccountRead(() => { throw new Error('local fixture lost the account read'); });
    const refusal = await host.post(writePath('cancel'), owner, command);
    assert.equal(refusal.status, 409);
    assert.equal(refusal.body.requestStatus, 'not_submitted');
    assert.deepEqual(f.calls.cancel, []);
    assert.equal(f.store.db.prepare('SELECT state FROM live_orders WHERE id=?').get(order.id).state, 'OPEN');
    const evidence = await host.get(original, owner);
    assert.equal(evidence.status, 200);
    assert.equal(evidence.body.state, 'rejected');
    assert.equal(evidence.body.code, 'precondition_failed');
    assert.equal((await host.get(original, other)).body.state, 'unknown');
    assert.equal((await host.get(receiptPath('confirm', command.requestId), owner)).body.state, 'unknown');
    assert.equal((await host.get(legacyReadPath(command.requestId), owner)).status, 404);

    f.onAccountRead(null);
    await f.reopen({ openStore: openPlatformStore });
    await f.runtime.refresh();
    assert.equal((await host.get(statePath, owner)).body.live.orders.find(item => item.id === order.id)?.canCancel, true);
    assert.deepEqual(await host.get(original, owner), evidence);
    assert.deepEqual(await host.post(writePath('cancel'), owner, command), refusal);
    assert.deepEqual(f.calls.cancel, []);

    const retry = { ...command, requestId: 'private-cancel-account-recovered' };
    const accepted = await host.post(writePath('cancel'), owner, retry);
    assert.equal(accepted.status, 200);
    assert.equal(accepted.body.order.status, 'CANCEL_PENDING');
    assert.equal((await host.get(receiptPath('cancel', retry.requestId), owner)).body.state, 'accepted');
    assert.equal((await host.post(writePath('cancel'), owner, retry)).status, 200);
    assert.deepEqual(f.calls.cancel, [order.orderId]);
  } finally { await host.close(); }
});

test('v1 HTTP only reserves private numbers on the trusted alias and keeps explicit preflight refusals', async t => {
  const f = fixture(t, { storeFactory: openPlatformStore });
  await f.connect();
  const host = await startReceiptHost(f);
  try {
    const cookie = await host.login(), other = await host.login();
    const preview = await f.preview(), legacyId = 'legacy-http-confirm', legacyBody = { previewId: preview.id, requestId: legacyId };
    const legacy = await host.post(crossexPath('confirm'), cookie, { ...legacyBody, numberedTradeWrite: true }, { 'x-numbered-trade-write': 'true' });
    assert.equal(legacy.status, 200);
    assert.equal((await host.get(legacyReadPath(legacyId), cookie)).body.result.id, legacy.body.id);
    assert.equal((await host.get(legacyReadPath(legacyId), other)).status, 404);
    const occupied = await host.post(writePath('confirm'), cookie, legacyBody);
    assert.equal(occupied.status, 409);
    assert.equal(occupied.body.code, 'request_reused');
    assert.equal((await host.get(receiptPath('confirm', legacyId), cookie)).body.state, 'unknown');

    for (const [operation, body] of [
      ['confirm', { previewId: preview.id, requestId: 'private-refused-confirm' }],
      ['cancel', { orderId: 'no-venue-order', requestId: 'private-refused-cancel' }],
    ]) {
      const denied = await host.post(writePath(operation), cookie, body);
      assert.equal(denied.status, 409);
      assert.equal(denied.body.requestStatus, 'not_submitted');
      const status = await host.get(receiptPath(operation, body.requestId), cookie);
      assert.equal(status.body.state, 'rejected');
      assert.equal(status.body.code, 'precondition_failed');
      assert.equal((await host.get(receiptPath(operation, body.requestId), other)).body.state, 'unknown');
      const legacyRetry = await host.post(crossexPath(operation), cookie, body);
      assert.equal(legacyRetry.body.code, 'request_reused');
      assert.equal(legacyRetry.body.requestStatus, undefined);
      assert.deepEqual((await host.post(writePath(operation), cookie, body)).body, denied.body);
    }
    assert.equal(f.calls.create.length, 2);
    assert.equal(f.calls.cancel.length, 0);
  } finally { await host.close(); }
});

test('released CrossEx versions and v1 on the same database preserve private receipts and pending order recovery', async t => {
  const oldSource = process.env.TP_TRADE_REQUEST_ROLLBACK_SOURCE;
  if (!oldSource) { t.skip('没有提供 v0.166.2 或 v0.167.1 源码'); return; }
  const { version } = JSON.parse(readFileSync(join(oldSource, 'package.json'), 'utf8'));
  assert.ok(['0.166.2', '0.167.1'].includes(version), `不支持的 CrossEx 回滚版本 ${version}，需要 v0.166.2 或 v0.167.1`);
  t.diagnostic(`CrossEx 回滚源码版本 v${version}`);
  const modules = await Promise.all([
    'vendor/crossex/live-runtime.mjs', 'crossex/store.ts', 'http.ts', 'module-routes.ts', 'crossex/module-http.ts', 'service/crossex.ts', 'sessions.ts',
  ].map(file => import(pathToFileURL(join(oldSource, 'src', file)).href)));
  const { resolveRequestStatus } = await import(pathToFileURL(join(oldSource, 'web/src/crossex/live-requests.ts')).href);
  const old = Object.assign({}, ...modules);
  const openOldStore = directory => openPlatformStore(directory, old.openCrossexStore);
  const f = fixture(t, { storeFactory: openOldStore, liveFactory: old.createLiveRuntime });
  f.mode('OPEN');
  await f.connect();
  const oldPreview = await f.preview();
  const legacyId = 'legacy-pending-confirm';
  const oldHost = await startReceiptHost(f, old);
  let owner, other, legacy;
  try {
    owner = await oldHost.login();
    other = await oldHost.login();
    const response = await oldHost.post(crossexPath('confirm'), owner, { previewId: oldPreview.id, requestId: legacyId });
    assert.equal(response.status, 200);
    legacy = response.body;
    assert.equal(legacy.legs[0].status, 'OPEN');
  } finally { await oldHost.close(); }

  await f.reopen({ openStore: openPlatformStore });
  f.positions([{ user_id: '123', symbol: 'BINANCE_FUTURE_ETH_USDT', position_side: 'LONG', position_qty: '1', mark_price: '100' }]);
  const close = await f.runtime.preview({ kind: 'close', positionId: 'BINANCE_FUTURE_ETH_USDT:LONG', quantity: '1' });
  const confirm = { previewId: close.id, requestId: 'normal-crossex-confirm' };
  const current = await startReceiptHost(f);
  let execution, cancel;
  try {
    const accepted = await current.post(writePath('confirm'), owner, confirm);
    assert.equal(accepted.status, 200, JSON.stringify(accepted.body));
    execution = accepted.body;
    assert.equal(execution.requestId, confirm.requestId);
    cancel = { orderId: execution.legs[0].id, requestId: 'normal-crossex-cancel' };
    const cancelled = await current.post(writePath('cancel'), owner, cancel);
    assert.equal(cancelled.status, 200, JSON.stringify(cancelled.body));
    assert.equal(cancelled.body.requestId, cancel.requestId);
    assert.equal(cancelled.body.order.status, 'CANCEL_PENDING');
    assert.equal((await current.get(receiptPath('confirm', confirm.requestId), owner)).body.receipt.reference.id, execution.id);
    assert.equal((await current.get(receiptPath('cancel', cancel.requestId), owner)).body.receipt.reference.id, cancel.orderId);
    assert.equal((await current.get(receiptPath('confirm', confirm.requestId), other)).body.state, 'unknown');
    assert.equal((await current.get(receiptPath('cancel', cancel.requestId), other)).body.state, 'unknown');
    assert.equal((await current.post(writePath('confirm'), other, confirm)).body.code, 'request_reused');
    assert.equal((await current.post(writePath('cancel'), owner, { ...cancel, requestId: confirm.requestId })).body.code, 'request_reused');
    assert.equal((await current.post(crossexPath('cancel'), owner, cancel)).body.code, 'request_reused');
    assert.equal((await current.get(legacyReadPath(confirm.requestId), owner)).status, 404);
    const accountHistory = await current.get(crossexPath('state?opportunities=0'), other);
    assert.equal(accountHistory.body.live.executions.find(item => item.id === execution.id).requestId, undefined);
    assert.ok(!JSON.stringify(accountHistory.body).includes(cancel.requestId));
    assert.deepEqual(f.calls.create.map(call => call.text), [legacy.legs[0].text, execution.legs[0].text]);
    assert.deepEqual(f.calls.cancel, [execution.legs[0].orderId]);
  } finally { await current.close(); }

  const ids = f.store.prepare('SELECT request_id, receipt_id FROM live_numbered_requests').all();
  assert.deepEqual(new Set(ids.map(row => row.request_id)), new Set([confirm.requestId, cancel.requestId]));
  assert.ok(ids.every(row => !row.receipt_id.includes(row.request_id)));
  await f.runtime.stop();
  const starting = createCrossexSupervisor({ accountUid: '123' }, { apiKey: 'test-api-key-1234', apiSecret: 'test-secret-5678' }, f.directory);
  const unavailable = await startReceiptHost(f, productionHost, starting.views);
  try {
    for (const [operation, body] of [['confirm', confirm], ['cancel', cancel]]) {
      const retry = await unavailable.post(writePath(operation), owner, body);
      assert.equal(retry.status, 503);
      assert.equal(retry.body.requestStatus, undefined);
      assert.equal((await unavailable.get(receiptPath(operation, body.requestId), owner)).body.state, 'unavailable');
    }
    assert.equal((await unavailable.post(crossexPath('confirm'), owner, { ...confirm, requestId: 'legacy-startup-unavailable' })).body.requestStatus, 'not_submitted');
  } finally { await unavailable.close(); }

  await f.reopen({ createRuntime: old.createLiveRuntime, openStore: openOldStore });
  const rollback = await startReceiptHost(f, old);
  try {
    assert.equal((await rollback.post(writePath('confirm'), owner, confirm)).status, 404);
    assert.equal((await rollback.post(writePath('cancel'), owner, cancel)).status, 404);
    for (const session of [owner, other]) {
      const oldReceipt = await rollback.get(legacyReadPath(legacyId), session);
      assert.equal(oldReceipt.body.result.id, legacy.id);
      for (const { request_id, receipt_id } of ids) {
        const publicLookup = await rollback.get(legacyReadPath(request_id), session);
        assert.deepEqual(publicLookup.body, { requestId: request_id, requestStatus: 'submitted', kind: 'reserved', result: { orderId: null } });
        const kind = request_id === confirm.requestId ? 'confirm' : 'cancel';
        assert.deepEqual(resolveRequestStatus({ version: 1, kind, id: request_id }, publicLookup.body), { resolved: false, notSubmitted: false });
        assert.equal((await rollback.get(legacyReadPath(receipt_id), session)).status, 400);
        assert.equal((await rollback.get(crossexPath(`requests/%21${receipt_id.slice(1)}`), session)).status, 400);
      }
    }

    const legacyOrder = f.remote.get(legacy.legs[0].orderId), privateOrder = f.remote.get(execution.legs[0].orderId);
    legacyOrder.state = 'CANCELLED'; privateOrder.state = 'CANCELLED';
    await f.runtime.refresh();
    const continued = await rollback.get(legacyReadPath(legacyId), owner);
    assert.equal(continued.body.result.legs[0].status, 'CANCELLED');
    assert.equal(f.calls.create.length, 2);
    assert.equal(f.calls.cancel.length, 1);

    const retryPreview = await f.runtime.preview({ kind: 'close', positionId: 'BINANCE_FUTURE_ETH_USDT:LONG', quantity: '1' });
    for (const { request_id: requestId } of ids) {
      const wrongConfirm = await rollback.post(crossexPath('confirm'), owner, { requestId, previewId: retryPreview.id });
      assert.equal(wrongConfirm.status, 409);
      assert.equal(wrongConfirm.body.requestStatus, undefined);
    }
    assert.equal(f.store.prepare('SELECT consumed FROM live_previews WHERE id=?').get(retryPreview.id).consumed, 0);
    const external = { ...privateOrder, order_id: 'legacy-external-order', text: 'legacy-external-text', state: 'OPEN' };
    f.remote.set(external.order_id, external);
    for (const { request_id: requestId } of ids) {
      const wrongCancel = await rollback.post(crossexPath('cancel'), owner, { requestId, orderId: external.order_id });
      assert.equal(wrongCancel.status, 409);
      assert.equal(wrongCancel.body.requestStatus, undefined);
    }
    assert.equal(f.store.prepare("SELECT COUNT(*) AS n FROM live_orders WHERE json_extract(json,'$.writerCancelPrepared')=1").get().n, 0);
    assert.equal(f.calls.create.length, 2);
    assert.equal(f.calls.cancel.length, 1);
    const oldCancel = await rollback.post(crossexPath('cancel'), owner, { orderId: external.order_id, requestId: 'legacy-pending-cancel' });
    assert.equal(oldCancel.status, 200);
    assert.equal(oldCancel.body.order.status, 'CANCEL_PENDING');
  } finally { await rollback.close(); }

  await f.reopen({ openStore: openPlatformStore });
  const upgraded = await startReceiptHost(f);
  try {
    const first = (await upgraded.get(receiptPath('confirm', confirm.requestId), owner)).body;
    const second = (await upgraded.get(receiptPath('cancel', cancel.requestId), owner)).body;
    assert.equal(first.receipt.reference.id, execution.id);
    assert.equal(second.receipt.reference.id, cancel.orderId);
    assert.equal(second.result.value.status, 'CANCELLED');
    assert.equal((await upgraded.get(receiptPath('cancel', cancel.requestId), other)).body.state, 'unknown');
    assert.equal((await upgraded.post(writePath('confirm'), owner, confirm)).body.id, execution.id);
    assert.equal((await upgraded.post(writePath('cancel'), owner, cancel)).body.order.id, cancel.orderId);
    f.remote.get('legacy-external-order').state = 'CANCELLED';
    await f.runtime.refresh();
    assert.equal((await upgraded.get(legacyReadPath('legacy-pending-cancel'), other)).body.result.order.status, 'CANCELLED');
    assert.deepEqual(f.calls.create.map(call => call.text), [legacy.legs[0].text, execution.legs[0].text]);
    assert.deepEqual(f.calls.cancel, [execution.legs[0].orderId, 'legacy-external-order']);
  } finally { await upgraded.close(); }
});

test('a follower cannot claim that another process has not submitted a request', async t => {
  const f = fixture(t); await f.connect(); const follower = createLiveRuntime(f.store, f.runtimeOptions);
  try {
    await assert.rejects(follower.requestStatus('missing-request-1'), /执行锁已失效/);
    await assert.rejects(follower.confirm({ requestId: 'in-flight-request-1' }, { session: 'original-session', bind: true, numbered: true }),
      error => error.status === 503 && error.requestStatus === undefined);
  }
  finally { await follower.stop(); }
});

test('UID-less accounts remain readable and previewable but cannot confirm or cancel', async t => {
  const f = fixture(t); f.account({ user_id: undefined });
  f.mutate(row => { for (const key of ['user_id', 'position_side', 'reduce_only', 'time_in_force', 'price']) delete row[key]; });
  await f.connect(); assert.equal(f.runtime.view().live.connection.accountId, null);
  await assert.rejects(f.confirm(await f.preview()), /账户 UID 尚未核实/);
  assert.equal(f.runtime.view().live.tradingAllowed, false); assert.equal(f.calls.create.length, 0);
  f.orders([{ order_id: 'external-uidless', text: 'external-text', symbol: symbols[0], side: 'BUY', state: 'OPEN', qty: '1', executed_qty: '0' }]);
  await assert.rejects(f.runtime.cancel({ orderId: 'external-uidless', requestId: 'uidless-cancel-001' }), /账户 UID 尚未核实/);
  assert.equal(f.calls.cancel.length, 0); assert.equal(f.store.prepare('SELECT COUNT(*) n FROM live_orders').get().n, 0);
  const stored = JSON.parse(f.store.db.prepare('SELECT json FROM live_connection').get().json);
  assert.equal(typeof stored.accountReference, 'string'); assert.equal(stored.accountReference.length, 64);
  assert.ok(!JSON.stringify(f.runtime.view()).includes(stored.accountReference));
});

test.skip('known account identity permits sparse original-order descriptors without inventing UIDs', async t => {
  const f = fixture(t, { managed: true });
  f.mutate(row => { for (const key of ['user_id', 'position_side', 'reduce_only', 'time_in_force', 'price']) delete row[key]; });
  await f.connect(); const result = await f.confirm(await f.preview());
  assert.equal(result.state, 'completed'); assert.equal(f.calls.create.length, 2);
  assert.equal(f.writer.snapshot().operations.find(row => row.state === 'confirmed')?.count, 2);
});

test.skip('managed Gate identity survives key rotation and one subject covers every venue leg', async t => {
  const f = fixture(t, { managed: true }); await f.connect();
  const identity = { authority: 'gate-crossex', environment: 'mainnet', accountId: '123' };
  const first = f.writer.db.prepare('SELECT * FROM aw_bindings WHERE connection_id=?').get('crossex:live');
  assert.equal(first.account_key, accountKey(identity));
  await f.runtime.connection({ apiKey: 'rotated-test-api-9876', apiSecret: 'rotated-secret', accountUid: '999' });
  const next = f.writer.db.prepare('SELECT * FROM aw_bindings WHERE connection_id=?').get('crossex:live');
  assert.equal(next.account_key, first.account_key); assert.ok(next.generation > first.generation);
  const execution = await f.confirm(await f.preview());
  assert.equal(execution.state, 'completed'); assert.equal(f.calls.create.length, 2);
  assert.equal(f.writer.db.prepare('SELECT COUNT(*) n FROM aw_accounts').get().n, 1);
  assert.equal(f.writer.snapshot().operations.find(row => row.state === 'confirmed')?.count, 2);
});

test.skip('managed registration conflicts reject confirms and external cancels without false pending records', async t => {
  const f = fixture(t, { managed: true }); await f.connect(); const preview = await f.preview();
  f.writer.db.prepare("UPDATE aw_accounts SET module_id='other-module'").run();
  await assert.rejects(f.confirm(preview), error => error.code === 'ACCOUNT_PINNED' && error.requestStatus === 'not_submitted');
  f.orders([{ order_id: 'external-conflict', text: 'external-text', symbol: symbols[0], side: 'BUY', state: 'OPEN', qty: '1', executed_qty: '0' }]);
  await assert.rejects(f.runtime.cancel({ orderId: 'external-conflict', requestId: 'conflicting-cancel-001' }), error => error.code === 'ACCOUNT_PINNED');
  assert.equal(f.store.prepare('SELECT COUNT(*) n FROM live_orders').get().n, 0);
  assert.equal(f.store.prepare('SELECT COUNT(*) n FROM live_requests').get().n, 0);
  assert.equal(f.calls.create.length, 0); assert.equal(f.calls.cancel.length, 0);
});

test.skip('managed unknown orders survive restart and resolve only after strict original-order evidence', async t => {
  const f = fixture(t, { managed: true }); await f.connect(); f.mode('TIMEOUT');
  const execution = await f.confirm(await f.preview());
  const originalText = execution.legs[0].text;
  assert.equal(f.writer.snapshot().operations.find(row => row.state === 'unknown')?.count, 1);
  await f.reopen(); await f.runtime.refresh();
  assert.equal(f.writer.snapshot().operations.find(row => row.state === 'unknown')?.count, 1);
  assert.equal(f.calls.create.length, 1);
  const original = f.calls.create[0];
  f.remote.set('recovered-order', { ...original, user_id: '123', order_id: 'recovered-order', state: 'FILLED', executed_qty: original.qty, executed_avg_price: original.price });
  await f.runtime.refresh();
  assert.equal(f.writer.snapshot().operations.find(row => row.state === 'confirmed')?.count, 1);
  const duplicate = await f.runtime.requestStatus('request-test-001');
  assert.equal(duplicate.result.legs[0].text, originalText); assert.equal(duplicate.result.legs[0].status, 'FILLED');
  assert.equal(duplicate.result.legs[1].status, 'UNSENT'); assert.equal(f.calls.create.length, 1);
});

test.skip('legacy unresolved orders enter the shared registry before any new managed write', async t => {
  const f = fixture(t); await f.connect(); f.mode('TIMEOUT');
  const execution = await f.confirm(await f.preview());
  const row = f.store.prepare('SELECT json FROM live_orders WHERE id=?').get(execution.legs[0].id), legacy = JSON.parse(row.json);
  delete legacy.writerCreateId;
  f.store.prepare('UPDATE live_orders SET json=? WHERE id=?').run(JSON.stringify(legacy), legacy.id);
  await f.enableManagement(); await f.runtime.refresh();
  assert.equal(f.writer.snapshot().operations.find(row => row.state === 'unknown')?.count, 1);
  assert.equal(f.writer.db.prepare('SELECT operation_id FROM aw_operations').get().operation_id, `crossex:create:${legacy.text}`);
  assert.equal(f.calls.create.length, 1); assert.equal(f.calls.cancel.length, 0);
  await assert.rejects(f.preview(), /未知或待确认订单/);
});

test.skip('legacy unresolved conflicts isolate the already registered writer as well as CrossEx', async t => {
  const f = fixture(t); await f.connect(); f.mode('TIMEOUT'); await f.confirm(await f.preview());
  const other = createAccountWriter({ databasePath: join(f.directory, 'account-writer.sqlite'), moduleId: 'other-module', runtimeId: 'legacy-conflict-test', now: () => f.now });
  try {
    const identity = { authority: 'gate-crossex', environment: 'mainnet', accountId: '123' };
    other.bind('existing-writer', identity, 1); const ticket = other.claim([identity]);
    await f.enableManagement();
    assert.throws(() => other.assertOwned(ticket), error => error.code === 'ACCOUNT_ISOLATED');
    assert.equal(f.runtime.view().live.tradingAllowed, false); assert.equal(f.calls.create.length, 1);
    assert.equal(f.writer.db.prepare('SELECT COUNT(*) n FROM aw_isolations').get().n, 1);
  } finally { other.close(); }
});

test.skip('an unresolved shared operation cannot disconnect and discard the original credentials', async t => {
  const f = fixture(t, { managed: true }); await f.connect();
  const identity = { authority: 'gate-crossex', environment: 'mainnet', accountId: '123' };
  f.writer.prepare(f.writer.claim([identity]), 'crossex:orphan:original-operation', { action: 'durable-original-target' });
  await assert.rejects(f.runtime.disconnect(), error => error.code === 'BINDING_UNRESOLVED');
  assert.equal(f.runtime.connectionView().connected, true); assert.equal(f.runtime.connectionView().version, 1);
  const record = JSON.parse(f.store.prepare('SELECT json FROM live_connection').get().json);
  assert.ok(record.apiKey && record.apiSecret); assert.equal(f.calls.create.length, 0);
});

test.skip('shared unresolved originals block both account replacement and same-UID key rotation', async t => {
  let f, candidateReads = 0;
  f = fixture(t, { managed: true, clientFactory: options => options.apiKey.startsWith('candidate-') ? {
    ...f.client, async getAccount() { candidateReads++; return { user_id: '456', position_mode: 'DUAL', account_mode: 'CROSS_EXCHANGE', available_margin: '10000', assets: [] }; },
  } : f.client });
  await f.connect();
  const identity = { authority: 'gate-crossex', environment: 'mainnet', accountId: '123' }, ticket = f.writer.claim([identity]);
  f.writer.prepare(ticket, 'crossex:original:pending', { action: 'original-pending-operation' });
  const original = f.store.prepare('SELECT json FROM live_connection').get().json;
  for (const apiKey of ['candidate-other-account', 'rotated-same-account']) {
    await assert.rejects(f.runtime.connection({ apiKey, apiSecret: 'candidate-secret' }), error => error.code === 'BINDING_UNRESOLVED');
    assert.equal(f.store.prepare('SELECT json FROM live_connection').get().json, original);
    assert.equal(f.writer.db.prepare('SELECT account_key FROM aw_bindings WHERE connection_id=?').get('crossex:live').account_key, accountKey(identity));
  }
  assert.equal(candidateReads, 0); assert.equal(f.calls.create.length, 0);
  assert.equal(f.writer.unresolved(ticket)[0].operationId, 'crossex:original:pending');
  // The synthetic operation has no transport call; rejecting it is the test's
  // explicit evidence, after which rotating the same UID may proceed.
  f.writer.resolve('crossex:original:pending', ticket, 'rejected');
  await f.runtime.connection({ apiKey: 'rotated-same-account', apiSecret: 'rotated-secret' });
  assert.equal(f.runtime.connectionView().accountId, '123'); assert.equal(f.runtime.connectionView().version, 2);
  assert.equal(f.writer.db.prepare('SELECT state FROM aw_operations WHERE operation_id=?').get('crossex:original:pending').state, 'rejected');
});

test.skip('a pinned candidate rolls back the original account binding and leaves it writable', async t => {
  let f;
  f = fixture(t, { managed: true, clientFactory: options => options.apiKey === 'candidate-pinned' ? {
    ...f.client, async getAccount() { return { user_id: '456', position_mode: 'DUAL', account_mode: 'CROSS_EXCHANGE', available_margin: '10000', assets: [] }; },
  } : f.client });
  await f.connect(); const original = f.store.prepare('SELECT json FROM live_connection').get().json;
  const other = createAccountWriter({ databasePath: join(f.directory, 'account-writer.sqlite'), moduleId: 'other-module', runtimeId: 'candidate-pinned-test', now: () => f.now });
  try {
    const otherIdentity = { authority: 'gate-crossex', environment: 'mainnet', accountId: '456' };
    other.bind('other-live', otherIdentity, 1); other.claim([otherIdentity]);
    await assert.rejects(f.runtime.connection({ apiKey: 'candidate-pinned', apiSecret: 'candidate-secret' }), error => error.code === 'ACCOUNT_PINNED');
    assert.equal(f.store.prepare('SELECT json FROM live_connection').get().json, original);
    const originalIdentity = { authority: 'gate-crossex', environment: 'mainnet', accountId: '123' };
    assert.equal(f.writer.db.prepare('SELECT account_key FROM aw_bindings WHERE connection_id=?').get('crossex:live').account_key, accountKey(originalIdentity));
    assert.equal(f.runtime.view().live.tradingAllowed, true);
    const result = await f.confirm(await f.preview());
    assert.equal(result.state, 'completed'); assert.equal(f.calls.create.length, 2);
    assert.equal(f.runtime.connectionView().accountId, '123'); assert.equal(f.runtime.connectionView().version, 1);
  } finally { other.close(); }
});

test.skip('definite rejection evidence is durable before the shared result and survives either crash window', async t => {
  for (const status of ['UNSENT', 'REJECT']) {
    const f = fixture(t, { managed: true }); await f.connect();
    f.client.createOrder = async () => {
      if (status === 'UNSENT') throw Object.assign(new Error('blocked-before-fetch'), { code: 'GATE_SUBMISSION_BLOCKED' });
      throw Object.assign(new Error('readonly-credential'), { code: 'GATE_HTTP_ERROR', uncertain: false, label: 'READ_ONLY' });
    };
    const finish = f.writer.finish.bind(f.writer); let checkpoint;
    f.writer.finish = (operation, outcome) => {
      if (outcome === 'rejected') {
        const saved = JSON.parse(f.store.prepare('SELECT json FROM live_orders WHERE text=?').get(operation.operationId.slice('crossex:create:'.length)).json);
        assert.equal(saved.status, status); assert.equal(saved.writerRejectedState, status);
        checkpoint = { operation, saved };
        throw new Error('simulated-stop-before-shared-finish');
      }
      return finish(operation, outcome);
    };
    await assert.rejects(f.confirm(await f.preview()), /simulated-stop-before-shared-finish/);
    assert.ok(checkpoint); assert.equal(f.writer.db.prepare('SELECT state FROM aw_operations WHERE operation_id=?').get(checkpoint.operation.operationId).state, 'sending');
    await f.reopen(); await f.runtime.refresh();
    assert.equal(f.writer.db.prepare('SELECT state FROM aw_operations WHERE operation_id=?').get(checkpoint.operation.operationId).state, 'rejected');
    const restored = JSON.parse(f.store.prepare('SELECT json FROM live_orders WHERE id=?').get(checkpoint.saved.id).json);
    assert.equal(restored.status, status); assert.equal(restored.writerRejectedState, status);
    assert.equal(restored.text, checkpoint.saved.text); assert.equal(f.calls.create.length, 0); assert.equal(f.calls.cancel.length, 0);
  }
});

test.skip('an older shared rejection recovers a local SENDING record without inventing an unknown order', async t => {
  const f = fixture(t, { managed: true }); await f.connect();
  f.client.createOrder = async () => { throw Object.assign(new Error('blocked-before-fetch'), { code: 'GATE_SUBMISSION_BLOCKED' }); };
  const result = await f.confirm(await f.preview()), first = result.legs[0];
  const row = JSON.parse(f.store.prepare('SELECT json FROM live_orders WHERE id=?').get(first.id).json);
  row.status = 'SENDING'; delete row.writerRejectedState;
  f.store.prepare('UPDATE live_orders SET state=?,json=? WHERE id=?').run('SENDING', JSON.stringify(row), row.id);
  await f.reopen(); await f.runtime.refresh();
  const recovered = JSON.parse(f.store.prepare('SELECT json FROM live_orders WHERE id=?').get(row.id).json);
  assert.equal(recovered.status, 'REJECT'); assert.equal(recovered.writerRejectedState, 'REJECT');
  assert.equal(recovered.text, row.text); assert.equal(recovered.executedQty, '0');
  assert.equal(f.writer.snapshot().operations.find(item => item.state === 'unknown'), undefined);
  assert.equal(f.calls.create.length, 0); assert.equal(f.calls.cancel.length, 0);
});

test.skip('a later signed UID binds the same connection and migrates its existing unknown orders', async t => {
  const f = fixture(t); await f.connect(); f.mode('TIMEOUT'); await f.confirm(await f.preview());
  const connection = JSON.parse(f.store.prepare('SELECT json FROM live_connection').get().json);
  connection.accountUid = null;
  f.store.prepare('UPDATE live_connection SET json=?').run(JSON.stringify(connection));
  f.account({ user_id: undefined }); await f.enableManagement();
  assert.equal(f.runtime.view().live.tradingAllowed, false);
  f.client.getAccountDetail = async () => ({ user_id: 123 });
  await f.runtime.refresh();
  assert.equal(f.runtime.connectionView().accountId, '123');
  assert.equal(f.runtime.connectionView().version, connection.version);
  assert.equal(f.writer.snapshot().operations.find(row => row.state === 'unknown')?.count, 1);
  assert.equal(f.calls.create.length, 1);
});

test.skip('a crash after shared preparation leaves a durable never-sent leg rejected on recovery', async t => {
  const f = fixture(t, { managed: true }); await f.connect(); const plan = await f.preview();
  const order = { id: 'prepared-local-order', executionId: 'prepared-local-execution', index: 0, text: 'cx-prepared-original',
    writerCreateId: 'crossex:create:cx-prepared-original', version: 1, status: 'PREPARED', symbol: symbols[0], exchange: 'binance',
    side: 'BUY', positionSide: 'LONG', quantity: '1', price: '100', reduceOnly: false, orderType: 'LIMIT', timeInForce: 'IOC',
    executedQty: '0', orderId: null, createdAt: f.now, updatedAt: f.now, error: null };
  f.store.prepare('INSERT INTO live_executions VALUES (?,?,?,?)').run(order.executionId, plan.id, f.now,
    JSON.stringify({ id: order.executionId, previewId: plan.id, connectionVersion: 1, accountUid: '123', kind: 'open', createdAt: f.now }));
  f.store.prepare('INSERT INTO live_orders VALUES (?,?,?,?,?,?,?)').run(order.id, order.executionId, order.text, 1, order.status, f.now, JSON.stringify(order));
  const identity = { authority: 'gate-crossex', environment: 'mainnet', accountId: '123' };
  f.writer.prepare(f.writer.claim([identity]), order.writerCreateId, { action: 'create_order', identity,
    order: { symbol: order.symbol, side: order.side, position_side: order.positionSide, qty: order.quantity, price: order.price, type: order.orderType, time_in_force: order.timeInForce, reduce_only: 'false', text: order.text } });
  await f.reopen();
  assert.equal(JSON.parse(f.store.prepare('SELECT json FROM live_orders WHERE id=?').get(order.id).json).status, 'UNSENT');
  assert.equal(f.writer.db.prepare('SELECT state FROM aw_operations WHERE operation_id=?').get(order.writerCreateId).state, 'rejected');
  assert.equal(f.calls.create.length, 0);
});

test.skip('the actual Gate fetch guard catches a lease lost after the runtime submission check', async t => {
  let f, finalCheck, networkWrites = 0;
  f = fixture(t, { managed: true, clientFactory: options => { finalCheck = options.beforeSubmit; return f.client; } });
  f.client.createOrder = async body => {
    f.writer.db.prepare('UPDATE aw_accounts SET lease_until=?').run(f.now - 1);
    const gate = createGateClient({ apiKey: 'test-key', apiSecret: 'test-secret', clock: () => f.now, beforeSubmit: finalCheck,
      fetcher: async () => { networkWrites++; return new Response(JSON.stringify({ order_id: 'should-not-send', text: body.text })); } });
    return gate.createOrder(body);
  };
  await f.connect(); const result = await f.confirm(await f.preview());
  assert.equal(networkWrites, 0); assert.equal(result.legs[0].status, 'SENDING');
  assert.equal(result.legs[1].status, 'PREPARED'); assert.equal(f.runtime.view().live.tradingAllowed, false);
});

test.skip('the actual Gate fetch guard rejects payload drift before any remote write', async t => {
  let f, finalCheck, networkWrites = 0;
  f = fixture(t, { managed: true, clientFactory: options => { finalCheck = options.beforeSubmit; return f.client; } });
  f.client.createOrder = async body => createGateClient({ apiKey: 'test-key', apiSecret: 'test-secret', clock: () => f.now, beforeSubmit: finalCheck,
    fetcher: async () => { networkWrites++; return new Response('{}'); } }).createOrder({ ...body, qty: '2' });
  await f.connect(); const result = await f.confirm(await f.preview());
  assert.equal(networkWrites, 0); assert.ok(result.legs.every(leg => leg.status === 'UNSENT'));
  assert.equal(f.writer.snapshot().operations.find(row => row.state === 'rejected')?.count, 1);
  assert.equal(f.writer.snapshot().operations.find(row => row.state === 'unknown'), undefined);
});

test.skip('a prepared create cannot reach Gate after another shared operation becomes unknown', async t => {
  let f, finalCheck, networkWrites = 0;
  f = fixture(t, { managed: true, clientFactory: options => { finalCheck = options.beforeSubmit; return f.client; } });
  f.client.createOrder = async body => {
    const identity = { authority: 'gate-crossex', environment: 'mainnet', accountId: '123' };
    f.writer.importUnknown(f.writer.claim([identity]), 'crossex:other:late-unknown', { action: 'other-unresolved-original' });
    return createGateClient({ apiKey: 'test-key', apiSecret: 'test-secret', clock: () => f.now, beforeSubmit: finalCheck,
      fetcher: async () => { networkWrites++; return new Response(JSON.stringify({ order_id: 'should-not-send', text: body.text })); } }).createOrder(body);
  };
  await f.connect(); const result = await f.confirm(await f.preview());
  assert.equal(networkWrites, 0); assert.ok(result.legs.every(leg => leg.status === 'UNSENT'));
  assert.equal(f.writer.snapshot().operations.find(row => row.state === 'rejected')?.count, 1);
  assert.equal(f.writer.snapshot().operations.find(row => row.state === 'unknown')?.count, 1);
  assert.equal(f.writer.db.prepare('SELECT state FROM aw_operations WHERE operation_id=?').get(result.legs[0].writerCreateId).state, 'rejected');
  await f.runtime.refresh();
  assert.equal(f.runtime.view().live.tradingAllowed, false); assert.equal((await f.preview()).canConfirm, false);
});

test.skip('a finished create operation is rejected at the final Gate boundary without losing the valid lease', async t => {
  let f, finalCheck, networkWrites = 0, operation;
  f = fixture(t, { managed: true, clientFactory: options => { finalCheck = options.beforeSubmit; return f.client; } });
  const originalCreate = f.client.createOrder;
  const prepare = f.writer.prepare.bind(f.writer);
  f.writer.prepare = (...args) => { operation = prepare(...args); return operation; };
  f.client.createOrder = async body => {
    f.writer.finish(operation, 'rejected');
    return createGateClient({ apiKey: 'test-key', apiSecret: 'test-secret', clock: () => f.now, beforeSubmit: finalCheck,
      fetcher: async () => { networkWrites++; return new Response(JSON.stringify({ order_id: 'should-not-send', text: body.text })); } }).createOrder(body);
  };
  await f.connect(); const result = await f.confirm(await f.preview());
  assert.equal(networkWrites, 0); assert.ok(result.legs.every(leg => leg.status === 'UNSENT'));
  assert.equal(f.writer.snapshot().operations.find(row => row.state === 'unknown'), undefined);
  assert.equal(f.writer.assertOwned(operation, 0), true);
  f.client.createOrder = originalCreate;
  await f.runtime.refresh(); assert.equal(f.runtime.view().live.tradingAllowed, true);
  const next = await f.preview(); assert.equal(next.canConfirm, true);
  const retried = await f.confirm(next, 'after-finished-create-002');
  assert.equal(retried.state, 'completed'); assert.equal(f.calls.create.length, 2);
});

test.skip('a finished cancel operation cannot reach Gate or leave a false pending cancellation', async t => {
  let f, finalCheck, networkWrites = 0, operation;
  f = fixture(t, { managed: true, clientFactory: options => { finalCheck = options.beforeSubmit; return f.client; } });
  const prepare = f.writer.prepare.bind(f.writer);
  f.writer.prepare = (...args) => { operation = prepare(...args); return operation; };
  f.client.cancelOrder = async orderId => {
    f.writer.finish(operation, 'rejected');
    return createGateClient({ apiKey: 'test-key', apiSecret: 'test-secret', clock: () => f.now, beforeSubmit: finalCheck,
      fetcher: async () => { networkWrites++; return new Response(JSON.stringify({ order_id: orderId, text: 'external-text' })); } }).cancelOrder(orderId);
  };
  const raw = { order_id: 'external-late-cancel', text: 'external-text', symbol: symbols[0], side: 'BUY', state: 'OPEN', qty: '1', executed_qty: '0', type: 'LIMIT', price: '100', time_in_force: 'GTC', position_side: 'LONG' };
  f.orders([raw]); await f.connect();
  const request = { orderId: raw.order_id, requestId: 'late-cancel-operation-001' };
  const result = await f.runtime.cancel(request);
  assert.equal(networkWrites, 0); assert.equal(result.status, 'UNSENT'); assert.equal(result.order.status, 'OPEN');
  assert.equal(result.order.writerCancelId, undefined);
  assert.equal(f.writer.snapshot().operations.find(row => row.state === 'unknown'), undefined);
  const duplicate = await f.runtime.cancel(request);
  assert.equal(duplicate.status, 'UNSENT'); assert.equal(duplicate.order.status, 'OPEN'); assert.equal(networkWrites, 0);
  await f.runtime.refresh(); assert.equal(f.runtime.view().live.tradingAllowed, true);
  f.orders([]); f.remote.set(raw.order_id, { ...raw, state: 'CANCELLED' });
  await f.runtime.refresh();
  const next = await f.preview(); assert.equal(next.canConfirm, true);
  const retried = await f.confirm(next, 'after-finished-cancel-002');
  assert.equal(retried.state, 'completed'); assert.equal(f.calls.create.length, 2);
});

test.skip('a stale writer cannot persist a late fill or send the following leg', async t => {
  const f = fixture(t, { managed: true, requestTimeoutMs: 2000 }); await f.connect();
  let complete, started;
  const ready = new Promise(resolve => { started = resolve; });
  f.client.createOrder = body => { f.calls.create.push(clone(body)); started(); return new Promise(resolve => { complete = () => resolve({ ...body, user_id: '123', order_id: 'late-order', state: 'FILLED', executed_qty: body.qty }); }); };
  const pending = f.confirm(await f.preview()); await ready;
  f.writer.db.prepare('UPDATE aw_accounts SET fence=fence+1').run();
  complete(); const result = await pending;
  assert.equal(f.calls.create.length, 1); assert.equal(result.legs[0].status, 'SENDING');
  assert.equal(result.legs[0].executedQty, '0'); assert.equal(result.legs[0].orderId, null);
  assert.equal(result.legs[1].status, 'PREPARED');
});

test.skip('managed cancel intents stay unresolved on OPEN evidence and settle once without repeating DELETE', async t => {
  const f = fixture(t, { managed: true }); await f.connect(); f.mode('OPEN');
  const execution = await f.confirm(await f.preview());
  await f.runtime.cancel({ orderId: execution.legs[0].id, requestId: 'managed-cancel-001' });
  await f.runtime.refresh();
  assert.equal(f.writer.snapshot().operations.find(row => row.state === 'unknown')?.count, 1);
  const original = f.remote.get(execution.legs[0].orderId); original.state = 'CANCELLED';
  await f.runtime.refresh(); await f.reopen(); await f.runtime.refresh();
  assert.equal(f.writer.snapshot().operations.find(row => row.state === 'unknown'), undefined);
  assert.equal(f.calls.cancel.length, 1); assert.equal(f.calls.create.length, 1);
});

test.skip('a crash between shared cancel preparation and local sending rejects only the unsent cancel', async t => {
  const f = fixture(t, { managed: true }); await f.connect(); f.mode('OPEN');
  const execution = await f.confirm(await f.preview());
  const row = f.store.prepare('SELECT * FROM live_orders WHERE id=?').get(execution.legs[0].id), order = JSON.parse(row.json);
  order.writerCancelId = 'crossex:cancel:prepared-crash'; order.writerCancelPrepared = true;
  f.store.prepare('UPDATE live_orders SET json=? WHERE id=?').run(JSON.stringify(order), order.id);
  const identity = { authority: 'gate-crossex', environment: 'mainnet', accountId: '123' };
  const ticket = f.writer.claim([identity]);
  f.writer.prepare(ticket, order.writerCancelId, { action: 'cancel_order', identity, orderId: order.orderId, symbol: order.symbol, text: order.text });
  await f.reopen(); await f.runtime.refresh();
  const restored = JSON.parse(f.store.prepare('SELECT json FROM live_orders WHERE id=?').get(order.id).json);
  assert.equal(restored.status, 'OPEN'); assert.equal(restored.writerCancelId, undefined);
  assert.equal(f.writer.db.prepare('SELECT state FROM aw_operations WHERE operation_id=?').get(order.writerCancelId).state, 'rejected');
  assert.equal(f.calls.cancel.length, 0);
});

test('optional account detail UID is checked and later snapshots cannot mix account identities', async t => {
  const f = fixture(t); f.client.getAccountDetail = async () => ({ user_id: 456 });
  await assert.rejects(f.connect(), /账户验证/); assert.equal(f.runtime.view().live.connection.connected, false);
  f.account({ user_id: undefined }); f.client.getAccountDetail = async () => ({ user_id: Number.MAX_SAFE_INTEGER + 1 });
  await assert.rejects(f.connect(), /账户验证/);
  f.account({ user_id: undefined }); delete f.client.getAccountDetail; await f.connect();
  f.account({ user_id: '123' }); f.positions([{ user_id: '456', symbol: symbols[0], position_side: 'LONG', position_qty: '1' }]);
  await f.runtime.refresh(); assert.equal(f.runtime.view().live.tradingAllowed, false);
  assert.ok(f.runtime.view().live.connection.error); assert.equal(f.calls.create.length, 0);
});

test('native position amounts and negative SINGLE direction map without fabricated zeroes', async t => {
  const f = fixture(t); f.account({ position_mode: 'SINGLE' });
  f.positions([{ position_id: 'signed-short', symbol: symbols[0], position_side: 'NONE', position_qty: '-2', avg_price: '99', mark_price: '100',
    position_value: '-200', upnl: '-2', upnl_rate: '-0.01', initial_margin: '20', maintenance_margin: '3', leverage: '10', max_leverage: '100',
    risk_limit: '100000', fee: '-0.2', funding_fee: '0.4', funding_time: epoch - 1000, closed_pnl: '7', liq_price: '120', create_time: String(epoch - 86400000), update_time: epoch - 10 }]);
  f.client.getAdlRanks = async () => [{ symbol: symbols[0], crossex_adl_rank: 2, exchange_adl_rank: 3 }];
  await f.connect(); await f.runtime.refreshDetails();
  const p = f.runtime.view().live.positions[0];
  assert.equal(p.side, 'SHORT'); assert.equal(p.directionSource, 'quantity_sign'); assert.equal(p.signedQuantity, '-2'); assert.equal(p.quantity, '2');
  assert.equal(p.entryPrice, '99'); assert.equal(p.notional, '200'); assert.equal(p.positionValue, '-200'); assert.equal(p.unrealizedPnlRate, '-0.01');
  assert.equal(p.maintenanceMargin, '3'); assert.equal(p.fundingFee, '0.4'); assert.equal(p.realizedPnl, '7'); assert.equal(p.crossExAdlRank, 2); assert.equal(p.sourceAt, epoch - 10);
  assert.equal(p.openedAt, epoch - 86400000);
  const preview = await f.runtime.preview({ kind: 'close', positionId: p.id, quantity: '0.25' });
  await f.confirm(preview); assert.equal(f.calls.create[0].side, 'BUY'); assert.equal(f.calls.create[0].position_side, 'NONE');
  f.positions([{ position_id: 'sparse', symbol: symbols[0], position_side: 'NONE', position_qty: '-1' }]); await f.runtime.refresh();
  const sparse = f.runtime.view().live.positions[0]; assert.equal(sparse.unrealizedPnl, null); assert.equal(sparse.notional, null); assert.equal(sparse.liquidationPrice, null);
  assert.equal(sparse.openedAt, null);
  for (const create_time of ['0', String(epoch + 1), String(epoch - 5)]) {
    f.positions([{ position_id: 'invalid-time', symbol: symbols[0], position_side: 'LONG', position_qty: '1', create_time, update_time: epoch - 10 }]);
    await f.runtime.refresh(); assert.equal(f.runtime.view().live.positions[0].openedAt, null);
  }
});

test('supplemental records deduplicate, preserve known details, survive restart and isolate connection versions', async t => {
  const f = fixture(t);
  const trade = { transaction_id: 'trade-1', order_id: 'external-1', symbol: symbols[0], side: 'BUY', qty: '1', price: '100', create_time: epoch, fee: '0.05', fee_currency: 'USDT' };
  let trades = [trade, trade], entries = [{ id: 'entry-1', coin: 'USDT', change: '-0.05', create_time: epoch }];
  f.client.getTrades = async () => clone(trades);
  f.client.getAccountBook = async ({ from = 0, to }) => clone(entries.filter(e => e.create_time >= from && e.create_time <= to));
  await f.connect(); await f.runtime.refreshDetails();
  trades = [{ ...trade, fee: null, fee_currency: undefined }]; await f.runtime.refreshDetails();
  let live = f.runtime.view().live; assert.equal(live.recentTrades.length, 1); assert.equal(live.recentTrades[0].fee, '0.05'); assert.equal(live.accountBook.length, 1);
  assert.equal(live.recentTradesAsOf, epoch); await f.reopen(); assert.equal(f.runtime.view().live.recentTrades[0].fee, '0.05');
  trades = [{ ...trade, qty: '2' }]; await f.runtime.refreshDetails(); live = f.runtime.view().live;
  assert.ok(live.recentTradesError); assert.equal(live.recentTrades[0].qty, '1'); assert.equal(live.tradingAllowed, true);
  trades = []; entries = []; await f.connect(); await f.runtime.refreshDetails();
  assert.equal(f.runtime.view().live.recentTrades.length, 0); assert.equal(f.runtime.view().live.accountBook.length, 0);
  assert.equal(f.store.db.prepare('SELECT count(*) n FROM live_trades').get().n, 1);
  assert.deepEqual(f.calls.create, []); assert.deepEqual(f.calls.cancel, []);
});

test('ledger advances only complete pages, covers same-millisecond records, and resumes the overlap after restart', async t => {
  const f = fixture(t, { requestTimeoutMs: 1000 }), calls = [];
  const entry = (id, create_time) => ({ id, create_time, coin: 'USDT', change: '0.01', user_id: '123' });
  // An old database's displayed single-page timestamp alone is not proof of any covered range.
  f.store.prepare('INSERT INTO live_supplemental VALUES (1,?)').run(JSON.stringify({ accountBookAsOf: epoch - 1 }));
  const rows = Array.from({ length: 405 }, (_, i) => entry(`a${i}`, epoch - 5000));
  let failSecond = true, repeatSecond = false;
  f.client.getAccountBook = async ({ from = 0, to, limit, page = 1 }) => {
    calls.push({ from, to, page }); if (failSecond && page === 2) throw Error('page unavailable');
    const offset = (repeatSecond && page === 2 ? 0 : page - 1) * limit;
    return rows.filter(row => row.create_time >= from && row.create_time <= to).slice(offset, offset + limit);
  };
  const total = () => f.store.prepare('SELECT count(*) n FROM live_account_book WHERE version=1').get().n;
  const details = () => JSON.parse(f.store.prepare('SELECT json FROM live_supplemental WHERE version=1').get().json);
  await f.connect(); await f.runtime.refreshDetails();
  assert.equal(calls[0].from, epoch - 86400000);
  assert.equal(total(), 0); assert.equal(details().accountBookSync.through, null); assert.ok(details().accountBookError);
  failSecond = false; calls.length = 0; await f.runtime.refreshDetails();
  assert.deepEqual(calls.map(c => c.page), [1, 2, 3]); assert.equal(total(), 405);
  assert.equal(f.runtime.view().live.accountBook.length, 200); assert.equal(details().accountBookAsOf, epoch);
  await f.reopen(); f.advance(30_000);
  rows.push(entry('late', epoch - 50_000)); calls.length = 0; await f.runtime.refreshDetails();
  assert.equal(calls[0].from, epoch - 60_000); assert.ok(calls.every(c => c.to === f.now));
  assert.equal(total(), 406); assert.equal(details().accountBookAsOf, f.now);
  const through = f.now; f.advance(5000); repeatSecond = true;
  await f.runtime.refreshDetails();
  assert.equal(details().accountBookSync.through, through); assert.ok(details().accountBookError);
  assert.ok(details().accountBookSync.pending.to < f.now); assert.equal(total(), 406);
  repeatSecond = false; calls.length = 0; await f.reopen(); await f.runtime.refreshDetails();
  assert.ok(calls[0].to < f.now); await f.runtime.refreshDetails();
  assert.equal(details().accountBookSync.through, f.now); assert.equal(details().accountBookError, null);
  rows.push({ ...entry('wrong-account', f.now), user_id: '456' }); f.advance(1000);
  await f.runtime.refreshDetails(); assert.equal(details().accountBookSync.through, through + 5000);
  assert.equal(f.store.prepare("SELECT count(*) n FROM live_account_book WHERE id='wrong-account'").get().n, 0);
  await f.runtime.refresh();
  assert.ok(f.runtime.view().live.tradingAllowed);
});

test('ledger caps dense reads and keeps a quiet account\'s older recent entries outside verified coverage', async t => {
  const f = fixture(t, { requestTimeoutMs: 1000 }), day = 86_400_000;
  const old = { id: 'older', create_time: epoch - 7 * day, user_id: '123' }, calls = [];
  let dense = false;
  f.client.getAccountBook = async query => {
    calls.push(query);
    if (dense) return Array.from({ length: query.limit }, (_, i) => ({
      id: `p${query.page}-${i}`, create_time: query.to, user_id: '123',
    }));
    return old.create_time >= (query.from ?? 0) && old.create_time <= query.to ? [old] : [];
  };
  await f.connect(); await f.runtime.refreshDetails();
  assert.deepEqual(f.runtime.view().live.accountBook, [old]);
  const stored = () => JSON.parse(f.store.prepare('SELECT json FROM live_supplemental WHERE version=1').get().json);
  assert.equal(stored().accountBookSync.since, epoch - day);
  dense = true; f.advance(30_000); calls.length = 0; await f.runtime.refreshDetails();
  assert.equal(calls.length, 8); assert.equal(stored().accountBookSync.through, epoch);
  assert.ok(stored().accountBookSync.pending); assert.deepEqual(f.runtime.view().live.accountBook, [old]);
  dense = false; f.store.db.exec("CREATE TRIGGER ledger_unwritable BEFORE INSERT ON live_account_book BEGIN SELECT RAISE(ABORT, 'disk'); END");
  f.client.getAccountBook = async query => [{ ...old, create_time: query.to, id: 'new' }];
  await f.runtime.refreshDetails();
  assert.equal(stored().accountBookSync.through, epoch); assert.ok(stored().accountBookError);
  assert.deepEqual(f.runtime.view().live.accountBook, [old]);
});

test('a failed older display page leaves the recent ledger committed and resumes separately after a runtime restart', async t => {
  const f = fixture(t, { requestTimeoutMs: 1000 }), calls = [], day = 86_400_000;
  const recent = { id: 'new', user_id: '123', create_time: epoch - 1000 };
  const older = { id: 'old', user_id: '123', create_time: epoch - 2 * day };
  const next = { id: 'next', user_id: '123', create_time: epoch + 1000 };
  let offline = true;
  f.client.getAccountBook = async query => {
    calls.push(query);
    if (query.from === undefined) {
      if (offline) throw Error('older page unavailable');
      return [older];
    }
    return [recent, next].filter(row => row.create_time >= query.from && row.create_time <= query.to);
  };
  const details = () => JSON.parse(f.store.prepare('SELECT json FROM live_supplemental WHERE version=1').get().json);
  await f.connect(); await f.runtime.refreshDetails();
  assert.deepEqual(f.runtime.view().live.accountBook, [recent]);
  assert.equal(details().accountBookSync.through, epoch); assert.equal(details().accountBookAsOf, epoch);
  assert.equal(details().accountBookSync.olderLimit, 199); assert.match(details().accountBookError, /较早/);
  await f.reopen(); f.advance(5000); calls.length = 0; offline = false;
  f.store.db.exec("CREATE TRIGGER reject_old_page BEFORE INSERT ON live_account_book WHEN NEW.id='old' BEGIN SELECT RAISE(ABORT,'disk'); END");
  await f.runtime.refreshDetails();
  assert.deepEqual(calls, [{ from: epoch - 60000, to: f.now, page: 1, limit: 200 }, { to: epoch - day - 1, limit: 199 }]);
  assert.deepEqual(f.runtime.view().live.accountBook, [next, recent]);
  assert.equal(details().accountBookSync.through, f.now); assert.equal(details().accountBookSync.olderLimit, 199);
  await f.reopen(); f.store.db.exec('DROP TRIGGER reject_old_page');
  await f.runtime.refreshDetails();
  assert.deepEqual(f.runtime.view().live.accountBook, [next, recent, older]);
  assert.equal(details().accountBookSync.since, epoch - day); assert.equal(details().accountBookSync.olderLimit, 0);
  assert.equal(details().accountBookError, null);
  calls.length = 0; await f.runtime.refreshDetails();
  assert.equal(calls.length, 1); assert.ok(calls[0].from > epoch - day);
});

test('supplemental failures remain independent and cannot block a verified reduce-only close', async t => {
  const f = fixture(t); f.positions([{ position_id: 'closeable', symbol: symbols[0], position_side: 'LONG', position_qty: '1', mark_price: '100' }]);
  for (const method of ['getTrades', 'getAccountBook', 'getFees', 'getAdlRanks', 'getLeverages', 'getRiskLimits']) f.client[method] = async () => { throw new Error('unavailable'); };
  await f.connect(); await f.runtime.refreshDetails();
  const live = f.runtime.view().live; assert.ok(live.feesError); assert.ok(live.recentTradesError); assert.ok(live.accountBookError); assert.equal(live.tradingAllowed, true);
  const preview = await f.runtime.preview({ kind: 'close', positionId: 'closeable' }); assert.equal(preview.risk, null);
  assert.equal((await f.confirm(preview)).state, 'completed'); assert.equal(f.calls.create[0].reduce_only, 'true');
});

test('new opens require leverage, eligible risk tiers and sufficient reserved margin', async t => {
  for (const scenario of ['leverage', 'tier', 'margin', 'missing-margin']) {
    const f = fixture(t);
    if (scenario === 'leverage') f.client.getLeverages = async () => ({});
    if (scenario === 'tier') f.client.getRiskLimits = async selected => selected.map(symbol => ({ symbol, tiers: [{ leverage_max: '5', max_risk_limit_value: '1000000' }] }));
    if (scenario === 'margin') f.account({ available_margin: '22.21' });
    if (scenario === 'missing-margin') f.account({ available_margin: undefined });
    await f.connect(); await assert.rejects(f.preview(), /杠杆|保证金|风险档位/); assert.equal(f.calls.create.length, 0);
  }
  const f = fixture(t); await f.connect(); const preview = await f.preview();
  assert.equal(preview.risk.requiredMargin, '22.22'); assert.equal(preview.risk.reserveFactor, '1.10');
  f.client.getLeverages = async selected => Object.fromEntries(selected.map(symbol => [symbol, '5']));
  await assert.rejects(f.confirm(preview), /杠杆已变化/); assert.equal(f.calls.create.length, 0);
});

test('isolated accounts must cover each venue requirement independently', async t => {
  const f = fixture(t); let bybitMargin = '1'; const venues = [];
  f.client.getAccount = async venue => { venues.push(venue); return { user_id: '123', position_mode: 'DUAL', account_mode: 'ISOLATED_EXCHANGE',
    exchange_type: venue || 'BINANCE', available_margin: venue === 'BYBIT' ? bybitMargin : '10000', assets: [] }; };
  await f.connect(); await assert.rejects(f.preview(), /BYBIT.*保证金不足/); assert.equal(f.calls.create.length, 0);
  bybitMargin = '100'; const preview = await f.preview();
  assert.deepEqual(preview.risk.accounts.map(a => a.exchangeType).sort(), ['BINANCE', 'BYBIT']); assert.ok(venues.includes('BYBIT'));
  bybitMargin = '1'; await assert.rejects(f.confirm(preview), /BYBIT.*保证金不足/); assert.equal(f.calls.create.length, 0);
});

test('risk-tier valuation cannot shrink to a lower SELL protection price', async t => {
  const f = fixture(t), original = f.market.previewOpen;
  f.market.previewOpen = async () => { const plan = await original(); plan.legs[1].price = '90'; plan.legs[1].referencePrice = '101'; return plan; };
  f.client.getRiskLimits = async selected => selected.map(symbol => ({ symbol, tiers: [{ leverage_max: '100', max_risk_limit_value: '100' }] }));
  await f.connect(); await assert.rejects(f.preview(), /风险档位名义额/); assert.equal(f.calls.create.length, 0);
});

test('USDC isolated margin uses converted USDT cost while risk limits retain native quote units', async t => {
  const f = fixture(t), symbol = 'BYBIT_FUTURE_BTC_USDC'; let available = '12';
  f.client.getAccount = async () => ({ user_id: '123', position_mode: 'DUAL', account_mode: 'ISOLATED_EXCHANGE', exchange_type: 'BYBIT', available_margin: available, assets: [] });
  f.market.previewDirect = async () => ({ kind: 'open', base: 'BTC', expiresAt: f.now + 30000, limits: { maxOpen: 3, maxTotalNotional: '2000', cooldownSeconds: 0 },
    legs: [{ symbol, exchange: 'bybit', side: 'BUY', positionSide: 'LONG', quantity: '1', price: '100', referencePrice: '100', quoteCurrency: 'USDC', notionalUSDT: '120' }] });
  f.client.getRiskLimits = async () => [{ symbol, tiers: [{ leverage_max: '100', max_risk_limit_value: '105' }] }];
  await f.connect(); await assert.rejects(f.runtime.preview({ kind: 'open', order: { symbol } }), /保证金不足/);
  available = '13.2'; const preview = await f.runtime.preview({ kind: 'open', order: { symbol } });
  assert.equal(preview.risk.marginCurrency, 'USDT'); assert.equal(preview.risk.requiredMargin, '13.2');
  assert.equal(preview.risk.legs[0].projectedNotional, '100'); assert.equal(preview.risk.legs[0].quoteCurrency, 'USDC');
  assert.equal(f.calls.create.length, 0);
});

test('an unrelated active order blocks opening but permits a different-contract close', async t => {
  const f = fixture(t); f.orders([{ order_id: 'external-eth', text: '', symbol: 'GATE_FUTURE_ETH_USDT', qty: '1', executed_qty: '0', state: 'OPEN', side: 'BUY' }]);
  f.positions([{ position_id: 'held-btc', symbol: symbols[0], position_side: 'LONG', position_qty: '1', mark_price: '100' }]);
  await f.connect(); await assert.rejects(f.preview(), /活动委托/);
  const preview = await f.runtime.preview({ kind: 'close', positionId: 'held-btc' }); assert.equal(preview.canConfirm, true);
  assert.equal(f.calls.create.length, 0);
  f.orders([{ order_id: 'unknown-order', text: '', symbol: 'GATE_FUTURE_ETH_USDT', qty: '1', executed_qty: '0', state: 'UNRECOGNIZED', side: 'BUY' }]);
  await f.runtime.refresh(); assert.equal(f.runtime.view().live.tradingAllowed, false);
  await assert.rejects(f.runtime.preview({ kind: 'close', positionId: 'held-btc' }), /未知/);
});

test('manual LIMIT/GTC and MARKET orders preserve their execution contracts', async t => {
  for (const orderType of ['LIMIT', 'MARKET']) {
    const f = fixture(t); let received;
    f.market.previewDirect = async input => { received = input; const plan = await f.market.previewOpen(); return { ...plan, legs: [{ ...plan.legs[0], orderType, timeInForce: orderType === 'LIMIT' ? 'GTC' : 'IOC' }] }; };
    await f.connect(); const preview = await f.runtime.preview({ kind: 'open', order: { symbol: symbols[0], orderType, quantity: '1' } });
    assert.equal(received.orderType, orderType); assert.equal(preview.legs[0].orderType, orderType);
    assert.equal((await f.confirm(preview)).state, 'completed'); const payload = f.calls.create[0];
    assert.equal(payload.type, orderType); assert.equal(payload.time_in_force, orderType === 'LIMIT' ? 'GTC' : 'IOC');
    assert.equal(Object.hasOwn(payload, 'price'), orderType === 'LIMIT'); assert.equal(f.calls.create.length, 1);
  }
});

test('manual pair previews dispatch explicitly and retain guarded IOC sequential opens', async t => {
  const f = fixture(t); let received;
  f.market.previewPair = async input => { received = input; return f.market.previewOpen(); };
  await f.connect(); const pair = { base: 'BTC', longSymbol: symbols[0], shortSymbol: symbols[1], quantity: '1' };
  const preview = await f.runtime.preview({ kind: 'open', pair }); assert.deepEqual(received, pair);
  assert.equal((await f.confirm(preview)).state, 'completed'); assert.equal(f.calls.create.length, 2);
  assert.ok(f.calls.create.every(o => o.type === 'LIMIT' && o.time_in_force === 'IOC'));
  await assert.rejects(f.runtime.preview({ kind: 'open', pair, signalId: 'signal-1' }), /一种开仓方式/);
});

test('group close sends each selected reduce-only leg once despite earlier partial fill', async t => {
  const f = fixture(t); f.positions(symbols.map((symbol, i) => ({ position_id: `held-${i}`, symbol, position_side: i ? 'SHORT' : 'LONG', position_qty: '2', mark_price: '100' })));
  f.mode('PARTIALLY_FILLED'); await f.connect();
  const preview = await f.runtime.preview({ kind: 'close', positions: [{ positionId: 'held-0', quantity: '1' }, { positionId: 'held-1', quantity: '1' }] });
  const result = await f.confirm(preview); assert.equal(f.calls.create.length, 2); assert.equal(result.legs.length, 2);
  assert.deepEqual(f.calls.create.map(o => o.side), ['SELL', 'BUY']); assert.ok(f.calls.create.every(o => o.reduce_only === 'true'));
  assert.ok(result.legs.every(o => o.status === 'PARTIALLY_FILLED' && o.executedQty === '0.5'));
  await f.runtime.refresh(); await f.reopen(); await f.runtime.refresh(); assert.equal(f.calls.create.length, 2); assert.equal(f.calls.cancel.length, 0);
});

test('group close rejects duplicate, oversized, mixed-asset or over-position requests', async t => {
  const f = fixture(t); f.positions([{ position_id: 'btc', symbol: symbols[0], position_side: 'LONG', position_qty: '1', mark_price: '100' },
    { position_id: 'eth', symbol: 'GATE_FUTURE_ETH_USDT', position_side: 'SHORT', position_qty: '1', mark_price: '100' }]);
  await f.connect();
  await assert.rejects(f.runtime.preview({ kind: 'close', positions: [{ positionId: 'btc' }, { positionId: 'btc' }] }), /不同的真实持仓/);
  await assert.rejects(f.runtime.preview({ kind: 'close', positions: Array.from({ length: 17 }, (_, i) => ({ positionId: `held-${i}` })) }), /1–16/);
  await assert.rejects(f.runtime.preview({ kind: 'close', positions: [{ positionId: 'btc' }, { positionId: 'eth' }] }), /同一基础资产/);
  await assert.rejects(f.runtime.preview({ kind: 'close', positions: [{ positionId: 'btc', quantity: '1.01' }] }), /不能越过零/);
  assert.equal(f.calls.create.length, 0);
});

test('external cancellation retains descriptors and accepts its matching terminal response', async t => {
  const f = fixture(t); const raw = { order_id: 'external-limit', text: '', symbol: symbols[0], type: 'LIMIT', time_in_force: 'GTC', side: 'BUY',
    position_side: 'LONG', qty: '1', price: '100', executed_qty: '0', state: 'OPEN', reduce_only: false };
  f.orders([raw]); f.client.cancelOrder = async key => { f.calls.cancel.push(key); return { ...raw, state: 'CANCELLED' }; };
  await f.connect(); const result = await f.runtime.cancel({ orderId: raw.order_id, requestId: 'external-cancel-001' });
  assert.equal(result.order.status, 'CANCELLED'); assert.equal(result.order.orderType, 'LIMIT'); assert.equal(result.order.timeInForce, 'GTC');
  assert.equal(f.calls.cancel.length, 1); assert.equal(f.calls.create.length, 0);
});

test('external orders sharing one client text stay distinct after one is cancelled', async t => {
  const f = fixture(t); const base = { text: 'web', symbol: symbols[0], type: 'LIMIT', time_in_force: 'GTC', side: 'BUY',
    position_side: 'LONG', qty: '1', price: '100', executed_qty: '0', state: 'OPEN', reduce_only: false };
  const first = { ...base, order_id: 'external-web-a' }, second = { ...base, order_id: 'external-web-b' };
  f.orders([first, second]); f.client.cancelOrder = async key => { f.calls.cancel.push(key); return { ...first, state: 'CANCELLED' }; };
  await f.connect(); const result = await f.runtime.cancel({ orderId: first.order_id, requestId: 'external-web-cancel-1' });
  assert.equal(result.order.status, 'CANCELLED');
  f.orders([second]); await f.runtime.refresh();
  const orders = f.runtime.view().live.orders;
  assert.equal(orders.find(o => o.id === result.order.id).status, 'CANCELLED');
  assert.ok(orders.some(o => o.orderId === second.order_id), 'the other web order stays visible and cancellable');
  const other = await f.runtime.cancel({ orderId: second.order_id, requestId: 'external-web-cancel-2' });
  assert.equal(f.calls.cancel.length, 2); assert.notEqual(other.order.id, result.order.id);
});

test('an external order cancelled long after creation is reconciled from history by its exchange creation time', async t => {
  const f = fixture(t), created = epoch - 3600000;
  const raw = { order_id: 'external-old', text: 'web', symbol: symbols[0], type: 'LIMIT', time_in_force: 'GTC', side: 'BUY', position_side: 'LONG',
    qty: '1', price: '100', executed_qty: '0', state: 'OPEN', reduce_only: false, create_time: String(created), update_time: String(created) };
  f.orders([raw]); f.client.cancelOrder = async key => { f.calls.cancel.push(key); return { order_id: key, text: raw.text }; };
  // Gate filters history by creation time; an order created before `from` is not returned.
  f.client.getHistoryOrders = async input => { f.calls.history.push(input); return created >= input.from && created <= input.to ? [{ ...raw, state: 'CANCELLED', update_time: String(epoch) }] : []; };
  await f.connect(); const result = await f.runtime.cancel({ orderId: raw.order_id, requestId: 'external-old-cancel-1' });
  assert.equal(result.order.status, 'CANCEL_PENDING');
  f.orders([]); f.advance(1000); await f.runtime.refresh();
  assert.ok(f.calls.history.at(-1).from <= created);
  assert.equal(f.runtime.view().live.orders.find(o => o.id === result.order.id).status, 'CANCELLED');
});

test('a fresh position read that does not yet reflect a recent fill blocks the next preview for a bounded time', async t => {
  const f = fixture(t), stale = { user_id: '123', symbol: symbols[0], position_side: 'LONG', position_qty: '2', mark_price: '100', update_time: String(epoch - 5000) };
  f.positions([stale]); f.mutate(row => { row.update_time = String(epoch); }); await f.connect();
  const first = await f.runtime.preview({ kind: 'close', positionId: `${symbols[0]}:LONG`, quantity: '1' });
  assert.equal((await f.confirm(first)).state, 'completed');
  // Gate still returns the pre-fill position: the old quantity must not size the next order.
  f.advance(1000);
  await assert.rejects(f.runtime.preview({ kind: 'close', positionId: `${symbols[0]}:LONG`, quantity: '1' }), /尚未反映最近成交/);
  f.positions([{ ...stale, position_qty: '1', update_time: String(epoch) }]);
  const next = await f.runtime.preview({ kind: 'close', positionId: `${symbols[0]}:LONG`, quantity: '1' });
  assert.equal(next.positions[0].heldQuantity, '1');
  // A position endpoint that never advances its timestamp cannot freeze trading forever.
  f.positions([stale]); f.advance(30000);
  await f.runtime.preview({ kind: 'close', positionId: `${symbols[0]}:LONG`, quantity: '1' });
  assert.equal(f.calls.create.length, 1);
});

test('position projection only checks the traded direction and tolerates an IOC cancel stamp after the last fill', async t => {
  const f = fixture(t), at = String(epoch - 5000);
  const long = { user_id: '123', symbol: symbols[0], position_side: 'LONG', position_qty: '2', mark_price: '100', update_time: at };
  const short = { user_id: '123', symbol: symbols[0], position_side: 'SHORT', position_qty: '-2', mark_price: '100', update_time: at };
  f.positions([long, short]); f.mutate(row => { row.update_time = String(epoch + 500); }); await f.connect();
  await f.confirm(await f.runtime.preview({ kind: 'close', positionId: `${symbols[0]}:LONG`, quantity: '1' }));
  f.advance(1000);
  // The LONG fill says nothing about SHORT; its stale LONG row must not block the other side.
  await f.runtime.preview({ kind: 'close', positionId: `${symbols[0]}:SHORT`, quantity: '1' });
  await assert.rejects(f.runtime.preview({ kind: 'close', positionId: `${symbols[0]}:LONG`, quantity: '1' }), /尚未反映最近成交/);
  // Order update_time is the IOC cancel moment, 500 ms after the position's last fill.
  f.positions([{ ...long, position_qty: '1', update_time: String(epoch) }, short]);
  assert.equal((await f.runtime.preview({ kind: 'close', positionId: `${symbols[0]}:LONG`, quantity: '1' })).positions[0].heldQuantity, '1');
  // A missing position timestamp cannot prove the fill: wait, but only within the bounded window.
  const { update_time: _, ...untimed } = long;
  f.positions([{ ...untimed, position_qty: '1' }, short]);
  await assert.rejects(f.runtime.preview({ kind: 'close', positionId: `${symbols[0]}:LONG`, quantity: '1' }), /尚未反映最近成交/);
  f.advance(30000); await f.runtime.preview({ kind: 'close', positionId: `${symbols[0]}:LONG`, quantity: '1' });
});

test('position projection includes the one-hour write margin boundary and excludes older writes', async t => {
  for (const offset of [1, 0, -1]) {
    const f = fixture(t);
    f.positions([{ user_id: '123', symbol: symbols[0], position_side: 'LONG', position_qty: '2', mark_price: '100', update_time: String(epoch - 5000) }]);
    await f.connect();
    const version = f.runtime.connectionView().version, updatedAt = f.now - 30000 - 3600000 + offset;
    // Keep the fill recent even on the excluded row so a full-history fallback is observable.
    const order = { id: 'margin-fill', executionId: 'old-execution', text: 'margin-fill-text', version, index: 0, status: 'FILLED',
      symbol: symbols[0], side: 'SELL', positionSide: 'LONG', quantity: '1', executedQty: '1', reduceOnly: true, updatedAt,
      raw: { update_time: String(f.now - 1000) } };
    f.store.prepare('INSERT INTO live_orders VALUES (?,?,?,?,?,?,?)').run(order.id, order.executionId, order.text, version, order.status, updatedAt, JSON.stringify(order));
    const preview = () => f.runtime.preview({ kind: 'close', positionId: `${symbols[0]}:LONG`, quantity: '1' });
    if (offset >= 0) await assert.rejects(preview(), /尚未反映最近成交/, `write boundary offset ${offset}`);
    else assert.equal((await preview()).positions[0].heldQuantity, '2', 'writes before the margin window are excluded');
    assert.deepEqual(f.calls.create, []);
  }
});

test('CrossEx reads remain usable when either optional partial index is missing', async t => {
  for (const index of ['live_orders_unfinished', 'live_orders_finished']) await t.test(index, async t => {
    const f = fixture(t); await f.connect();
    const before = f.runtime.view(), summary = f.runtime.summary(), update = f.runtime.updateStatus();
    f.store.db.exec(`DROP INDEX ${index}`);
    assert.deepEqual(f.runtime.view(), before);
    assert.deepEqual(f.runtime.summary(), summary);
    assert.deepEqual(f.runtime.updateStatus(), update);
    assert.equal((await f.preview()).canConfirm, true, 'projection reads also work without the index');
    assert.deepEqual(f.calls.create, []);
  });
});

test('SQLite selects the CrossEx partial indexes for active, finished and projection reads', async t => {
  const f = fixture(t); await f.connect();
  const prepare = f.store.prepare, plans = new Map();
  f.store.prepare = sql => {
    const statement = prepare(sql);
    if (!/FROM live_orders (?:INDEXED BY \w+ )?WHERE (?:version=\? AND )?state (?:NOT )?IN/.test(sql)) return statement;
    const read = (method, args) => {
      const expected = sql.includes('state NOT IN') ? 'live_orders_unfinished' : 'live_orders_finished';
      const details = f.store.db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...args).map(row => row.detail);
      assert.ok(details.some(detail => new RegExp(`USING (?:COVERING )?INDEX ${expected}\\b`).test(detail)), `${sql}: ${details.join('; ')}`);
      plans.set(sql, expected);
      return statement[method](...args);
    };
    return { all: (...args) => read('all', args), get: (...args) => read('get', args) };
  };
  try {
    f.runtime.view(); f.runtime.summary(); f.runtime.updateStatus(); await f.preview();
    assert.equal(plans.size, 4, 'active rows, finished page, finished count and projection window are all checked');
    assert.deepEqual([...new Set(plans.values())].sort(), ['live_orders_finished', 'live_orders_unfinished']);
  } finally { f.store.prepare = prepare; }
});

test('external order history lookback is bounded and an older order stays pending with a visible reason', async t => {
  const f = fixture(t), created = epoch - 30 * 86400000;
  const raw = { order_id: 'external-ancient', text: 'app', symbol: symbols[0], type: 'LIMIT', time_in_force: 'GTC', side: 'BUY', position_side: 'LONG',
    qty: '1', price: '100', executed_qty: '0', state: 'OPEN', reduce_only: false, create_time: String(created), update_time: String(created) };
  f.orders([raw]); f.client.cancelOrder = async key => { f.calls.cancel.push(key); return { order_id: key, text: raw.text }; };
  f.client.getHistoryOrders = async input => { f.calls.history.push(input); return created >= input.from && created <= input.to ? [{ ...raw, state: 'CANCELLED', update_time: String(epoch) }] : []; };
  await f.connect(); const result = await f.runtime.cancel({ orderId: raw.order_id, requestId: 'external-ancient-cancel' });
  f.orders([]); f.advance(1000); await f.runtime.refresh();
  assert.ok(f.calls.history.at(-1).from >= f.now - 7 * 86400000);
  const order = f.runtime.view().live.orders.find(o => o.id === result.order.id);
  assert.equal(order.status, 'CANCEL_PENDING'); assert.match(order.error, /历史查询上限/);
});

test('workspace update readiness blocks queued work and unsettled orders but permits ordinary positions', async t => {
  const f = fixture(t);
  await f.connect();
  f.positions([{ symbol: symbols[0], position_side: 'LONG', position_qty: '1', user_id: '123' }]);
  await f.runtime.refresh();
  assert.deepEqual(f.runtime.updateStatus(), { busy: false });
  let release, started;
  const ready = new Promise(resolve => { started = resolve; });
  const gate = new Promise(resolve => { release = resolve; });
  f.onAccountRead(async () => { started(); await gate; });
  const pending = f.runtime.refresh();
  await ready;
  assert.equal(f.runtime.updateStatus().busy, true);
  release(); await pending;
  assert.deepEqual(f.runtime.updateStatus(), { busy: false });
  f.orders([{ symbol: symbols[0], order_id: 'exchange-open', state: 'OPEN', qty: '1', executed_qty: '0', user_id: '123' }]);
  await f.runtime.refresh();
  assert.equal(f.runtime.updateStatus().busy, true);
  f.orders([]); await f.runtime.refresh();
  assert.deepEqual(f.runtime.updateStatus(), { busy: false });
});

test('workspace update readiness rejects failed account or order reads until a complete refresh succeeds', async t => {
  for (const method of ['getAccount', 'getOpenOrders']) {
    const f = fixture(t);
    await f.connect();
    assert.deepEqual(f.runtime.updateStatus(), { busy: false });
    const original = f.client[method];
    f.client[method] = async () => { throw new Error('upstream read failed'); };
    await f.runtime.refresh();
    assert.ok(f.runtime.view().live.connection.error);
    assert.equal(f.runtime.view().live.orders.length, 0, 'last known empty orders cannot establish current safety');
    assert.equal(f.runtime.updateStatus().busy, true, method);
    f.client[method] = original;
    await f.runtime.refresh();
    assert.deepEqual(f.runtime.updateStatus(), { busy: false });
  }
});

test('workspace update readiness rejects stale, future, mismatched and incomplete connected snapshots', async t => {
  const f = fixture(t);
  assert.deepEqual(f.runtime.updateStatus(), { busy: false }, 'an unconfigured account needs no exchange snapshot');
  await f.connect();
  f.advance(20000);
  assert.equal(f.runtime.updateStatus().busy, true, 'the prior empty order snapshot is stale');
  await f.runtime.refresh();
  assert.deepEqual(f.runtime.updateStatus(), { busy: false });
  const saved = JSON.parse(f.store.prepare('SELECT json FROM live_cache WHERE singleton=1').get().json);
  for (const patch of [{ asOf: f.now + 1001 }, { asOf: null }, { version: saved.version + 1 }, { account: { ...saved.account, position_mode: 'UNKNOWN' } }, { account: { ...saved.account, account_mode: 'UNKNOWN' } }]) {
    f.store.prepare('UPDATE live_cache SET json=? WHERE singleton=1').run(JSON.stringify({ ...saved, ...patch }));
    assert.equal(f.runtime.updateStatus().busy, true, JSON.stringify(patch));
  }
  await f.runtime.refresh();
  assert.deepEqual(f.runtime.updateStatus(), { busy: false });
  await f.runtime.disconnect(); f.advance(20000);
  assert.deepEqual(f.runtime.updateStatus(), { busy: false }, 'an explicitly disconnected account does not require fresh private reads');
});

test('workspace update readiness cannot be authorized by a follower or expired execution lease', async t => {
  const f = fixture(t);
  await f.connect();
  const follower = createLiveRuntime(f.store, f.runtimeOptions);
  try { assert.equal(follower.updateStatus().busy, true); }
  finally { await follower.stop(); }
  assert.deepEqual(f.runtime.updateStatus(), { busy: false });
  f.store.prepare('UPDATE live_owner SET expires_at=? WHERE singleton=1').run(f.now - 1);
  assert.equal(f.runtime.updateStatus().busy, true, 'fresh data does not replace execution ownership');
  f.store.prepare('UPDATE live_owner SET expires_at=? WHERE singleton=1').run(f.now + 60000);
  assert.equal(f.runtime.updateStatus().busy, true, 'a lost lease remains invalid after a late extension');
});

test('finished local history never pushes active local or external orders out of the live view', async t => {
  const { visibleOrders, CLOSED_ORDER_DISPLAY_LIMIT } = await import('../../web/src/crossex/live-display.ts');
  for (const closedCount of [300, 301]) {
    const f = fixture(t);
    f.orders([{ user_id: '123', order_id: 'remote-local', text: 'local-active-text', symbol: symbols[0], side: 'BUY', state: 'NEW', qty: '1', executed_qty: '0' },
      { user_id: '123', order_id: 'external-new', text: 'external-new-text', symbol: symbols[1], side: 'SELL', state: 'NEW', qty: '2', executed_qty: '0' }]);
    await f.connect();
    const version = f.runtime.connectionView().version;
    const insert = f.store.prepare('INSERT INTO live_orders VALUES (?,?,?,?,?,?,?)');
    const save = (order, updatedAt) => insert.run(order.id, order.executionId, order.text, version, order.status, updatedAt,
      JSON.stringify({ symbol: symbols[0], side: 'BUY', quantity: '1', executedQty: '1', reduceOnly: false, version, updatedAt, ...order }));
    // The tracked active order is older than every finished order, so a shared cap would drop it first.
    save({ id: 'local-active', executionId: 'execution-active', text: 'local-active-text', orderId: 'remote-local', status: 'NEW', executedQty: '0' }, f.now - closedCount - 1);
    for (let i = 0; i < closedCount; i++) save({ id: `closed-${i}`, executionId: `execution-${i}`, text: `closed-text-${i}`, orderId: `closed-order-${i}`, status: 'FILLED' }, f.now - i);
    const live = f.runtime.view().live;
    const active = live.orders.filter(o => !['FILLED', 'CANCELLED', 'FAIL', 'REJECT', 'UNSENT'].includes(o.status));
    assert.deepEqual(active.map(o => [o.id, o.external, o.canCancel]), [['local-active', false, true], ['external-new', true, true]], `${closedCount} finished orders`);
    assert.equal(live.orders.length, 302); assert.equal(live.closedOrdersOmitted, closedCount - 300);
    assert.equal(f.runtime.summary().metrics.find(m => m.key === 'liveOrders').value, active.length, 'summary count matches the visible active orders');
    const hidden = visibleOrders(live.orders, false, live.closedOrdersOmitted);
    assert.deepEqual(hidden.orders.map(o => o.id), ['local-active', 'external-new']); assert.equal(hidden.hiddenClosed, 0);
    const shown = visibleOrders(live.orders, true, live.closedOrdersOmitted);
    assert.equal(shown.orders.length, 2 + CLOSED_ORDER_DISPLAY_LIMIT);
    assert.deepEqual(shown.orders.slice(0, 2).map(o => o.id), ['local-active', 'external-new']);
    assert.equal(shown.hiddenClosed, closedCount - CLOSED_ORDER_DISPLAY_LIMIT, 'the panel reports finished orders beyond both limits');
  }
});

test('live view, summary and update checks keep every unfinished order while finished history reads stay bounded', async t => {
  const results = [];
  for (const closedCount of [400, 800]) {
    const f = fixture(t);
    f.orders([{ user_id: '123', order_id: 'remote-local', text: 'local-active-text', symbol: symbols[0], side: 'BUY', state: 'NEW', qty: '1', executed_qty: '0' },
      { user_id: '123', order_id: 'external-new', text: 'external-new-text', symbol: symbols[1], side: 'SELL', state: 'NEW', qty: '2', executed_qty: '0' },
      // These match finished local orders by exchange id or, without one, by text; they stay attributed to them.
      { user_id: '123', order_id: 'closed-order-5', text: 'other-text', symbol: symbols[1], side: 'SELL', state: 'NEW', qty: '1', executed_qty: '0' },
      { user_id: '123', order_id: 'remote-noid', text: 'closed-noid-text', symbol: symbols[1], side: 'SELL', state: 'NEW', qty: '1', executed_qty: '0' }]);
    await f.connect();
    const version = f.runtime.connectionView().version, db = f.store.db;
    const insert = db.prepare('INSERT INTO live_orders VALUES (?,?,?,?,?,?,?)');
    const save = (order, updatedAt) => insert.run(order.id, order.executionId, order.text, version, order.status, updatedAt,
      JSON.stringify({ symbol: symbols[0], side: 'BUY', quantity: '1', executedQty: '1', reduceOnly: false, version, updatedAt, index: 0, ...order }));
    f.store.transaction(() => {
      // Unfinished orders are older than all finished history.
      save({ id: 'unknown-old', executionId: 'execution-unknown', text: 'unknown-old-text', orderId: null, status: 'UNKNOWN', executedQty: '0' }, f.now - 100000);
      save({ id: 'local-active', executionId: 'execution-active', text: 'local-active-text', orderId: 'remote-local', status: 'NEW', executedQty: '0' }, f.now - 90000);
      save({ id: 'closed-noid', executionId: 'execution-noid', text: 'closed-noid-text', orderId: null, status: 'UNSENT', executedQty: '0' }, f.now - 80000);
      for (let i = 0; i < closedCount; i++) {
        const executionId = `execution-${Math.floor(i / 2)}`;
        if (i % 2 === 0) db.prepare('INSERT INTO live_executions VALUES (?,?,?,?)').run(executionId, `preview-${executionId}`, f.now - closedCount + i, JSON.stringify({ id: executionId, kind: 'open', createdAt: f.now - closedCount + i }));
        // Pairs of legs share one timestamp, so ties must keep their stored order.
        save({ id: `closed-${i}`, executionId, index: i % 2, text: `closed-text-${i}`, orderId: `closed-order-${i}`, status: i % 3 ? 'FILLED' : 'CANCELLED', executedQty: i % 3 ? '1' : '0' }, f.now - closedCount + Math.floor(i / 2));
      }
    });
    // Existing databases gain the read indexes on the next start.
    for (const row of db.prepare("SELECT name FROM sqlite_master WHERE type='index' AND tbl_name IN ('live_orders','live_executions') AND sql IS NOT NULL").all()) db.exec(`DROP INDEX "${row.name}"`);
    await f.reopen();
    const prepare = f.store.prepare; let rows = 0;
    f.store.prepare = sql => {
      const statement = prepare(sql);
      if (!/^\s*SELECT[\s\S]*FROM live_(orders|executions)/i.test(sql)) return statement;
      return new Proxy(statement, { get(target, key) {
        const value = Reflect.get(target, key);
        if (key === 'all') return (...args) => { const found = value.apply(target, args); rows += found.length; return found; };
        if (key === 'get') return (...args) => { const found = value.apply(target, args); if (found) rows++; return found; };
        return typeof value === 'function' ? value.bind(target) : value;
      } });
    };
    try {
      rows = 0; const live = f.runtime.view().live, viewRows = rows;
      rows = 0; const summary = f.runtime.summary(), summaryRows = rows;
      rows = 0; const update = f.runtime.updateStatus(), updateRows = rows;
      const finished = ['FILLED', 'CANCELLED', 'FAIL', 'REJECT', 'UNSENT'];
      assert.deepEqual(live.orders.filter(o => !finished.includes(o.status)).map(o => [o.id, o.external]), [['local-active', false], ['unknown-old', false], ['external-new', true]]);
      assert.equal(live.orders.length, 3 + 300); assert.equal(live.closedOrdersOmitted, closedCount + 1 - 300);
      const reference = db.prepare("SELECT id FROM live_orders WHERE state IN ('FILLED','CANCELLED','FAIL','REJECT','UNSENT') ORDER BY updated_at DESC").all().map(row => row.id);
      assert.deepEqual(live.orders.slice(3).map(o => o.id), reference.slice(0, 300), 'finished page keeps the previous order, ties included');
      assert.equal(live.executions.length, 100);
      assert.ok(live.executions.every(e => e.legs.length === 2 && e.legs[0].index === 0 && ['completed', 'partial'].includes(e.state)));
      assert.equal(live.executions[0].id, `execution-${closedCount / 2 - 1}`);
      assert.equal(summary.metrics.find(m => m.key === 'liveOrders').value, 3);
      assert.equal(summary.metrics.find(m => m.key === 'unconfirmedOrders').value, 1);
      assert.equal(update.busy, true);
      results.push({ viewRows, summaryRows, updateRows });
    } finally { f.store.prepare = prepare; }
  }
  assert.deepEqual(results[0], results[1], 'order reads do not grow with finished history');
});

test.skip('writer recovery reads unfinished orders and only those finished orders whose shared operation is still open', async t => {
  const results = [];
  for (const finishedCount of [100, 400]) {
    const f = fixture(t, { managed: true }); await f.connect(); f.mode('OPEN');
    const execution = await f.confirm(await f.preview()), leg = execution.legs[0];
    await f.runtime.cancel({ orderId: leg.id, requestId: 'history-cancel-001' });
    f.remote.get(leg.orderId).state = 'CANCELLED'; await f.runtime.refresh();
    const order = JSON.parse(f.store.prepare('SELECT json FROM live_orders WHERE id=?').get(leg.id).json);
    assert.equal(order.status, 'CANCELLED');
    // The cancelled order is final privately, but a crash left both of its shared operations open.
    const shared = id => f.writer.db.prepare('SELECT state FROM aw_operations WHERE operation_id=?').get(id)?.state;
    f.writer.db.prepare("UPDATE aw_operations SET state='sending' WHERE operation_id=?").run(order.writerCreateId);
    f.writer.db.prepare("UPDATE aw_operations SET state='unknown' WHERE operation_id=?").run(order.writerCancelId);
    const version = f.runtime.connectionView().version, insert = f.store.db.prepare('INSERT INTO live_orders VALUES (?,?,?,?,?,?,?)');
    f.store.transaction(() => {
      for (let i = 0; i < finishedCount; i++) {
        const row = { id: `history-${i}`, executionId: `history-execution-${i}`, index: 0, text: `history-text-${i}`, version, status: i % 2 ? 'FILLED' : 'CANCELLED',
          symbol: symbols[0], side: 'BUY', positionSide: 'LONG', quantity: '1', executedQty: i % 2 ? '1' : '0', orderId: `history-order-${i}`, updatedAt: f.now - 100000 - i };
        insert.run(row.id, row.executionId, row.text, version, row.status, row.updatedAt, JSON.stringify(row));
      }
    });
    const prepare = f.store.prepare; let rows = 0, historySql = null;
    f.store.prepare = sql => {
      const statement = prepare(sql);
      if (/UNION ALL/.test(sql)) historySql = sql;
      if (!/^\s*SELECT[\s\S]*FROM live_orders/i.test(sql)) return statement;
      return new Proxy(statement, { get(target, key) {
        const value = Reflect.get(target, key);
        if (key === 'all') return (...args) => { const found = value.apply(target, args); rows += found.length; return found; };
        if (key === 'get') return (...args) => { const found = value.apply(target, args); if (found) rows++; return found; };
        return typeof value === 'function' ? value.bind(target) : value;
      } });
    };
    try { await f.reopen(); } finally { f.store.prepare = prepare; }
    assert.equal(shared(order.writerCreateId), 'confirmed');
    assert.equal(shared(order.writerCancelId), 'confirmed');
    assert.equal(f.writer.snapshot().operations.some(row => ['sending', 'unknown'].includes(row.state)), false);
    assert.equal(f.calls.create.length, 1); assert.equal(f.calls.cancel.length, 1);
    const plan = f.store.db.prepare(`EXPLAIN QUERY PLAN ${historySql}`).all(version, '[]', version).map(row => row.detail);
    assert.ok(plan.some(detail => /USING (?:COVERING )?INDEX live_orders_unfinished\b/.test(detail)) && !plan.some(detail => /^SCAN live_orders$/.test(detail)), plan.join('; '));
    results.push(rows);
  }
  assert.equal(results[0], results[1], `writer recovery reads ${results.join(' / ')} order rows`);
});

test.skip('writer recovery maps legacy cancels and request ids named legacy to their order, and reads the whole history for an unmapped cancel', async t => {
  for (const form of ['legacy', 'request named legacy', 'unmapped']) {
    const results = [];
    for (const finishedCount of [100, 400]) {
      const f = fixture(t, { managed: true }); await f.connect(); f.mode('OPEN');
      const version = f.runtime.connectionView().version, insert = f.store.db.prepare('INSERT INTO live_orders VALUES (?,?,?,?,?,?,?)');
      f.store.transaction(() => {
        for (let i = 0; i < finishedCount; i++) {
          const row = { id: `history-${i}`, executionId: `history-execution-${i}`, index: 0, text: `history-text-${i}`, version, status: i % 2 ? 'FILLED' : 'CANCELLED',
            symbol: symbols[0], side: 'BUY', positionSide: 'LONG', quantity: '1', executedQty: i % 2 ? '1' : '0', orderId: `history-order-${i}`, updatedAt: f.now - 100000 - i };
          insert.run(row.id, row.executionId, row.text, version, row.status, row.updatedAt, JSON.stringify(row));
        }
      });
      const execution = await f.confirm(await f.preview()), leg = execution.legs[0];
      // A request id may itself read as a legacy cancel id of another stored order.
      const requestId = form === 'request named legacy' ? 'legacy:history-0' : 'history-cancel-001';
      await f.runtime.cancel({ orderId: leg.id, requestId });
      f.remote.get(leg.orderId).state = 'CANCELLED'; await f.runtime.refresh();
      const order = JSON.parse(f.store.prepare('SELECT json FROM live_orders WHERE id=?').get(leg.id).json);
      assert.equal(order.status, 'CANCELLED'); assert.equal(order.writerCancelId, `crossex:cancel:${requestId}`);
      if (form === 'legacy') {
        const legacyId = `crossex:cancel:legacy:${order.id}`;
        f.writer.db.prepare('UPDATE aw_operations SET operation_id=? WHERE operation_id=?').run(legacyId, order.writerCancelId);
        f.writer.db.prepare('UPDATE aw_operation_accounts SET operation_id=? WHERE operation_id=?').run(legacyId, order.writerCancelId);
        order.writerCancelId = legacyId;
        f.store.prepare('UPDATE live_orders SET json=? WHERE id=?').run(JSON.stringify(order), order.id);
      }
      // A legacy cancel has no request row; an unmapped cancel lost it.
      if (form !== 'request named legacy') f.store.prepare('DELETE FROM live_requests WHERE id=?').run(requestId);
      f.writer.db.prepare("UPDATE aw_operations SET state='unknown' WHERE operation_id=?").run(order.writerCancelId);
      const prepare = f.store.prepare; let rows = 0;
      f.store.prepare = sql => {
        const statement = prepare(sql);
        if (!/^\s*SELECT[\s\S]*FROM live_orders/i.test(sql)) return statement;
        return new Proxy(statement, { get(target, key) {
          const value = Reflect.get(target, key);
          if (key === 'all') return (...args) => { const found = value.apply(target, args); rows += found.length; return found; };
          if (key === 'get') return (...args) => { const found = value.apply(target, args); if (found) rows++; return found; };
          return typeof value === 'function' ? value.bind(target) : value;
        } });
      };
      try { await f.reopen(); } finally { f.store.prepare = prepare; }
      assert.equal(f.writer.db.prepare('SELECT state FROM aw_operations WHERE operation_id=?').get(order.writerCancelId)?.state, 'confirmed', form);
      assert.equal(f.writer.snapshot().operations.some(row => ['sending', 'unknown'].includes(row.state)), false, form);
      assert.equal(f.calls.cancel.length, 1);
      results.push(rows);
    }
    if (form === 'unmapped') assert.ok(results[1] - results[0] >= 300, `an unmapped cancel reads the whole history: ${results.join(' / ')} order rows`);
    else assert.equal(results[0], results[1], `${form}: writer recovery reads ${results.join(' / ')} order rows`);
  }
});

test('#2 definite rejection errors (GATE_INVALID_INPUT and non-READ_ONLY HTTP 4xx) settle as REJECT rather than UNKNOWN', async t => {
  for (const err of [
    Object.assign(new Error('invalid quantity'), { code: 'GATE_INVALID_INPUT', uncertain: false }),
    Object.assign(new Error('insufficient balance'), { code: 'GATE_HTTP_ERROR', uncertain: false, label: 'INSUFFICIENT_MARGIN' }),
  ]) {
    const f = fixture(t); await f.connect();
    f.client.createOrder = async () => { throw err; };
    const execution = await f.confirm(await f.preview());
    assert.equal(execution.state, 'failed');
    assert.equal(execution.legs[0].status, 'REJECT');
    assert.notEqual(f.runtime.connectionView().permissions.trade, 'read_only');
    assert.equal(f.store.prepare("SELECT count(*) n FROM live_orders WHERE state = 'UNKNOWN'").get().n, 0);
  }
});

test('#8 stop() rejects new queued work/capacity reads immediately and awaits in-flight capacityFlights before releasing owner', async t => {
  const f = cooldownFixture(t); await f.connect(); await f.runtime.refresh();
  let releaseCap;
  f.market.openCapacityContext = async () => new Promise(resolve => { releaseCap = () => resolve({
    base: 'LUNA2', config: { maxOpen: 3, notionalPerLeg: 100, maxTotalNotional: '2000', cooldownSeconds: 60 }, sourceAt: f.now, expiresAt: f.now + 10000, notes: [],
    legs: f.selected.map(symbol => ({ symbol, exchange: 'gate', quoteCurrency: 'USDT', price: '0.05', budgetPrice: '0.05', fxRate: '1', depthQuantity: '10000',
      rule: { min_size: '1', lot_size: '1', min_notional: '5', max_market_size: '10000', max_limit_size: '10000' } })),
  }); });
  const inFlightCap = f.capacity();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(typeof releaseCap, 'function');
  let stopDone = false;
  const stopping = f.runtime.stop().then(() => { stopDone = true; });
  try {
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(stopDone, false);
    assert.equal(f.store.prepare('SELECT count(*) n FROM live_owner').get().n, 1);
    assert.equal((await f.capacity()).status, 'unavailable');
    await assert.rejects(f.preview(), /正在停止/);
  } finally {
    releaseCap?.();
  }
  await inFlightCap;
  await stopping;
  assert.equal(stopDone, true);
  assert.equal(f.store.prepare('SELECT count(*) n FROM live_owner').get().n, 0);
});

// Added in this repository (docs/crossex.md《排队上限、执行锁恢复与历史行清理》).
test('previews and refreshes beyond their queue limit are refused at once; status lookups and confirms still queue', async t => {
  const f = fixture(t, { queueLimits: { preview: 2, refresh: 1 }, requestTimeoutMs: 5000 }); await f.connect();
  let release; const held = new Promise(resolve => { release = resolve; });
  f.onAccountRead(() => held);
  const first = f.runtime.refresh();
  const tooMany = error => error.status === 429 && /请稍后重试/.test(error.message);
  await assert.rejects(f.runtime.refresh(), tooMany);
  const queued = [f.preview(), f.preview()];
  await assert.rejects(f.preview(), tooMany);
  // Neither kind's limit touches the other operations: this lookup waits behind the refresh and both previews.
  const status = f.runtime.requestStatus('request-queue-0001');
  const refusedConfirm = f.runtime.confirm({ previewId: 'no-such-preview', requestId: 'request-queue-0002' });
  release();
  await first;
  const previews = await Promise.all(queued);
  assert.deepEqual(previews.map(preview => preview.canConfirm), [true, true]);
  assert.deepEqual(await status, { requestId: 'request-queue-0001', requestStatus: 'not_submitted' });
  await assert.rejects(refusedConfirm, error => error.status !== 429 && error.requestStatus === 'not_submitted');
  // A refused preview left nothing to confirm, and the counters were released.
  assert.equal(f.store.db.prepare('SELECT count(*) n FROM live_previews').get().n, 2);
  await f.runtime.refresh(); await f.preview();
  assert.equal(f.store.db.prepare('SELECT count(*) n FROM live_previews').get().n, 3);
  assert.deepEqual(f.calls.create, []);
});

test('ownsLock follows the lease and stays false once it was lost; live_trades has its time index', async t => {
  const f = fixture(t); await f.connect();
  assert.equal(f.runtime.ownsLock(), true);
  assert.equal(f.store.db.prepare("SELECT count(*) n FROM sqlite_master WHERE type='index' AND name='live_trades_created'").get().n, 1);
  f.advance(60001);
  assert.equal(f.runtime.ownsLock(), false);
  f.advance(-60001);
  assert.equal(f.runtime.ownsLock(), false);
});

test('lock watch: a confirm waiting on the exchange is never replaced under; the rebuilt runtime sends nothing again and answers the same request', async t => {
  const f = fixture(t, { requestTimeoutMs: 5000 }); await f.connect();
  const preview = await f.preview();
  let release, entered; const held = new Promise(resolve => { release = resolve; }), reached = new Promise(resolve => { entered = resolve; });
  const send = f.client.createOrder; let sends = 0;
  f.client.createOrder = async payload => { sends++; entered(); await held; return send(payload); };
  const confirming = f.confirm(preview, 'request-lock-0001').then(value => ({ value }), error => ({ error }));
  await reached;
  // The lease runs out while the first leg's request is at the exchange.
  f.advance(60001);
  const old = f.runtime, sent = [], keys = new Set(); let rebuilt = null;
  const live = { live: old, store: f.store, createLive: () => rebuilt = createLiveRuntime(f.store, f.runtimeOptions) };
  const watch = createLockWatch(live, { notifyOnce: key => { if (!keys.has(key)) { keys.add(key); sent.push(key.split(':')[1]); } }, log() {}, now: () => f.now, leaseNow: () => f.now, elapsed: () => f.now, stopWaitMs: 20 });
  try {
    await watch();
    assert.equal(live.live, old, 'still draining: not replaced');
    assert.equal(rebuilt, null);
    assert.deepEqual(sent, ['lock-lost']);
    // Still not stopped five minutes on: one more message, and still nothing replaced.
    f.advance(5 * 60000);
    await watch();
    assert.equal(live.live, old);
    assert.deepEqual(sent, ['lock-lost', 'lock-stuck']);
    release();
    const outcome = await confirming;
    // The lost runtime cannot record the answer: the execution is left to be reconciled, not reported as done.
    assert.equal(outcome.value?.state, 'reconciling');
    assert.deepEqual(outcome.value.legs.map(leg => leg.status), ['SENDING', 'PREPARED']);
    await watch();
    assert.equal(live.live, rebuilt);
    assert.equal(rebuilt.ownsLock(), true);
    assert.deepEqual(sent, ['lock-lost', 'lock-stuck', 'lock-recovered']);
    // As after a restart: the leg that was at the exchange is unknown, the one never sent is marked so.
    assert.deepEqual(f.store.db.prepare('SELECT state FROM live_orders ORDER BY rowid').all().map(row => row.state), ['UNKNOWN', 'UNSENT']);
    assert.equal(sends, 1);
    // The same request id finds its execution instead of confirming again; reconciling reads, never sends.
    const again = await rebuilt.confirm({ previewId: preview.id, requestId: 'request-lock-0001' });
    assert.equal(again.id, f.store.db.prepare('SELECT id FROM live_executions').get().id);
    await rebuilt.refresh();
    assert.equal(sends, 1);
    assert.equal(f.store.db.prepare('SELECT count(*) n FROM live_executions').get().n, 1);
    assert.equal(f.store.db.prepare("SELECT state FROM live_orders ORDER BY rowid LIMIT 1").get().state, 'FILLED', 'found by its order text');
  } finally { release(); await rebuilt?.stop(); }
});
