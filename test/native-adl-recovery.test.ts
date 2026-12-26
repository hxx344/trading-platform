import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { VenueError, type OrderReport, type OrderRequest, type VenueConnector } from '../src/connector.ts';
import { ACCOUNT_MODES, accountKey, VENUE_SETTLE_ASSET, type AccountBinding, type Venue } from '../src/contracts.ts';
import { isZero, sub } from '../src/decimal.ts';
import { WriterLostError } from '../src/legs/executor.ts';
import { adlClientOrderId, createNativeAdlGuard, type NativeAdlAttemptRecord, type NativeAdlIncident } from '../src/native-spread/adl-guard.ts';

const START = Date.UTC(2026, 11, 27, 2, 10, 0);
const LONG: Venue = 'aster', SHORT: Venue = 'hyperliquid';

function venueFake(venue: Venue, now: () => number) {
  const binding: AccountBinding = {
    venue, environment: 'mainnet', accountId: `0x${venue.padEnd(40, 'a').slice(0, 40).replace(/[^a-z0-9]/g, 'a')}`,
    accountMode: ACCOUNT_MODES[venue][0]!, credentialVersion: 1,
  };
  const state = {
    binding, long: '0', short: '0', bid: '3000', calls: [] as string[], placed: [] as OrderRequest[],
    onPlace: null as null | ((request: OrderRequest) => OrderReport),
    onQuery: (_request: OrderRequest): OrderReport | null => null,
  };
  const connector = {
    venue,
    capabilities: { transport: 'live', clientOrderId: true, queryByClientOrderId: true, cancelByClientOrderId: true, cancelable: true, maxClientOrderIdLength: 36, requestValidityMs: 30_000 },
    available: () => true,
    matchesBinding: () => true,
    instrument: async (symbol: string) => ({
      venue, symbol, kind: 'linear-perpetual', settleAsset: VENUE_SETTLE_ASSET[venue], contractSize: '1', tickSize: '0.1', quantityStep: '0.01',
      minQuantity: '0.01', maxQuantity: '10000', maxMarketQuantity: '10000', minNotional: '5', assetClass: 'crypto', catalogVersion: 'v1',
    }),
    quote: async (symbol: string) => ({ venue, symbol, bid: state.bid, ask: '3001', sourceTime: now(), receivedAt: now(), connectionGeneration: 1, sequence: now(), complete: true }),
    account: async (_b: AccountBinding, symbols: string[]) => {
      state.calls.push('account');
      return {
        venue, accountId: binding.accountId, positionModes: Object.fromEntries(symbols.map(s => [s, 'one-way'])),
        positions: [
          ...(isZero(state.long) ? [] : [{ symbol: symbols[0]!, side: 'long', quantity: state.long }]),
          ...(isZero(state.short) ? [] : [{ symbol: symbols[0]!, side: 'short', quantity: state.short }]),
        ],
        openOrders: [], receivedAt: now(),
      };
    },
    place: async (_b: AccountBinding, request: OrderRequest, options: { beforeSend: () => void }) => {
      options.beforeSend();
      state.calls.push(`place:${request.clientOrderId}`);
      state.placed.push(request);
      if (state.onPlace) return state.onPlace(request);
      state.long = sub(state.long, request.quantity);
      return report(request, 'filled', request.quantity, now());
    },
    query: async (_b: AccountBinding, request: OrderRequest) => {
      state.calls.push(`query:${request.clientOrderId}`);
      return state.onQuery(request);
    },
  } as unknown as VenueConnector;
  return { state, connector };
}

function report(request: OrderRequest, status: 'filled' | 'canceled', filled: string, at: number): OrderReport {
  return {
    clientOrderId: request.clientOrderId, remoteId: `r-${request.clientOrderId}`, symbol: request.symbol, side: 'sell', quantity: request.quantity,
    filledQuantity: filled, averagePrice: isZero(filled) ? null : '2995', status, terminal: true, updatedAt: at,
  };
}

function harness() {
  const clock = { now: START };
  const db = new DatabaseSync(':memory:');
  db.exec(`CREATE TABLE locks(resource TEXT); CREATE TABLE jobs(id TEXT, final INTEGER, updated_at INTEGER, json TEXT);
    CREATE TABLE operations(client_order_id TEXT, json TEXT);
    CREATE TABLE native_manual_positions(account_key TEXT, venue_symbol TEXT, side TEXT, quantity TEXT);`);
  const long = venueFake(LONG, () => clock.now), short = venueFake(SHORT, () => clock.now);
  let writer = true;
  const start = () => createNativeAdlGuard({
    db, connectors: [long.connector, short.connector],
    boundAccount: venue => venue === LONG ? long.state.binding : venue === SHORT ? short.state.binding : undefined,
    assertWriter: () => { if (!writer) throw new WriterLostError('写权已失去'); },
    fence: work => { if (!writer) throw new WriterLostError('写权已失去'); return work(); },
    now: () => clock.now,
  });
  const read = (id: string) => JSON.parse((db.prepare('SELECT json FROM native_adl_incidents WHERE id=?').get(id) as { json: string }).json) as NativeAdlIncident;
  const put = (item: NativeAdlIncident) => db.prepare('INSERT INTO native_adl_incidents(id,pair_key,status,created_at,updated_at,json) VALUES (?,?,?,?,?,?)')
    .run(item.id, item.pairKey, item.status, item.createdAt, item.updatedAt, JSON.stringify(item));
  const incident = (over: Partial<NativeAdlIncident> = {}): NativeAdlIncident => ({
    id: randomUUID(), pairKey: `ETHUSDT:${LONG}:${SHORT}`, symbol: 'ETHUSDT',
    shortVenue: SHORT, shortAccountKey: accountKey(short.state.binding), shortAccountMasked: 's',
    longVenue: LONG, longAccountKey: accountKey(long.state.binding), longAccountMasked: 'l',
    previousShortQuantity: '10', confirmedShortQuantity: '8', targetReduceQuantity: '2', reducedQuantity: '0', remainingQuantity: '2',
    sendAttempts: 0, maxSendAttempts: 3, refusalCount: 0, maxRefusals: 3, status: 'reducing', freezeExempt: true, pausedRuleId: null,
    attempts: [], lastLongPosition: '10', reason: '', acknowledgedAt: null, createdAt: clock.now, updatedAt: clock.now, ...over,
  });
  const attempt = (id: string, index: number, over: Partial<NativeAdlAttemptRecord> = {}): NativeAdlAttemptRecord => ({
    attempt: index, tier: 1, clientOrderId: adlClientOrderId(id, index), remoteId: null, quantity: '2', orderQuantity: '2', limitPrice: '2994',
    filledQuantity: '0', averagePrice: null, state: 'sending', reconcileChecks: 0, sentAt: clock.now, updatedAt: clock.now, note: null, ...over,
  });
  return { clock, db, long, short, start, read, put, incident, attempt, loseWriter: () => { writer = false; }, regainWriter: () => { writer = true; } };
}

/** 交易所已受理、写回前进程失去写权，等同于在落盘 sending 之后崩溃。 */
async function crashAfterAccept(h: ReturnType<typeof harness>) {
  h.long.state.long = '10';
  h.short.state.short = '8';
  h.long.state.onPlace = request => { h.loseWriter(); return report(request, 'filled', '2', h.clock.now); };
  await assert.rejects(h.start().evaluateAndGuard({
    symbol: 'ETHUSDT', shortVenue: SHORT, longVenue: LONG, previousShortQuantity: '10', shortProfitable: true, eventTag: 'Auto-Deleveraging',
  }), WriterLostError);
  const id = (h.db.prepare('SELECT id FROM native_adl_incidents').get() as { id: string }).id;
  h.regainWriter();
  h.long.state.onPlace = null;
  h.long.state.calls.length = 0;
  h.long.state.placed.length = 0;
  return id;
}

test('受理后写回前中断，重启先按原号核对，旧仓快照也不重发', async () => {
  const h = harness();
  const id = await crashAfterAccept(h);
  assert.deepEqual([h.read(id).status, h.read(id).attempts[0]?.state], ['awaiting_reconcile', 'sending']);
  h.long.state.onQuery = request => report(request, 'filled', '2', h.clock.now);
  const guard = h.start();
  await guard.inspectPortfolio([]);
  await guard.inspectPortfolio([]);
  assert.deepEqual(h.long.state.calls, [`query:${adlClientOrderId(id, 0)}`]);
  assert.deepEqual([h.read(id).status, h.read(id).reducedQuantity, h.read(id).attempts.length], ['completed', '2', 1]);
});

test('中断后快照已对齐也要核清原单才完成', async () => {
  const h = harness();
  const id = await crashAfterAccept(h);
  h.long.state.long = '8';
  h.long.state.onQuery = request => report(request, 'filled', '2', h.clock.now);
  await h.start().inspectPortfolio([]);
  assert.equal(h.long.state.calls[0], `query:${adlClientOrderId(id, 0)}`);
  assert.deepEqual([h.read(id).status, h.read(id).attempts[0]?.state, h.read(id).reducedQuantity], ['completed', 'filled', '2']);
});

test('中断后查无原单，达到上限转人工，全程零重发', async () => {
  const h = harness();
  const id = await crashAfterAccept(h);
  const guard = h.start();
  for (let i = 0; i < 5; i++) await guard.inspectPortfolio([]);
  assert.equal(h.long.state.placed.length, 0);
  assert.deepEqual([h.read(id).status, h.read(id).attempts[0]?.state], ['manual_review', 'unknown']);
  h.long.state.calls.length = 0;
  await h.start().inspectPortfolio([]);
  assert.deepEqual(h.long.state.calls, [], '已核对到上限的事件重启后不再重复查单');
});

test('中断后原单部分成交，只补差额且成交只记一次', async () => {
  const h = harness();
  const id = await crashAfterAccept(h);
  h.long.state.onQuery = request => report(request, 'canceled', '0.5', h.clock.now);
  await h.start().inspectPortfolio([]);
  assert.equal(h.long.state.calls[0], `query:${adlClientOrderId(id, 0)}`);
  assert.deepEqual(h.long.state.placed.map(item => [item.clientOrderId, item.quantity]), [[adlClientOrderId(id, 1), '1.5']]);
  assert.deepEqual([h.read(id).status, h.read(id).reducedQuantity], ['completed', '2']);
});

test('旧库 reducing 事件带多笔未决原单，逐笔核清前不续发', async () => {
  const h = harness();
  h.long.state.long = '10';
  h.short.state.short = '8';
  const guard = h.start();
  const base = h.incident();
  h.put({ ...base, sendAttempts: 2, attempts: [h.attempt(base.id, 0), h.attempt(base.id, 1, { state: 'unknown' })] });
  h.long.state.onQuery = request => request.clientOrderId === adlClientOrderId(base.id, 1) ? report(request, 'filled', '2', h.clock.now) : null;
  await guard.inspectPortfolio([]);
  assert.equal(h.read(base.id).status, 'awaiting_reconcile', '目标已达成，但首笔原单仍未核清');
  h.long.state.onQuery = request => report(request, 'filled', '2', h.clock.now);
  await guard.inspectPortfolio([]);
  assert.equal(h.read(base.id).status, 'manual_review');
  assert.match(h.read(base.id).reason, /累计减仓 4，超过目标 2/);
  assert.equal(h.long.state.placed.length, 0);
});

test('旧库已完成却带未决原单的事件只核对，不自动续发', async () => {
  const h = harness();
  h.long.state.long = '10';
  h.short.state.short = '8';
  const guard = h.start();
  const partial = h.incident({ status: 'completed', remainingQuantity: '0', sendAttempts: 1 });
  h.put({ ...partial, attempts: [h.attempt(partial.id, 0)] });
  const acked = h.incident({ symbol: 'BTCUSDT', status: 'manual_review', acknowledgedAt: START });
  h.put({ ...acked, attempts: [h.attempt(acked.id, 0)] });
  h.long.state.onQuery = request => report(request, 'canceled', '0.5', h.clock.now);
  await guard.inspectPortfolio([]);
  assert.deepEqual(h.long.state.calls, [`query:${adlClientOrderId(partial.id, 0)}`]);
  assert.deepEqual([h.read(partial.id).status, h.read(partial.id).reducedQuantity], ['manual_review', '0.5']);
  assert.deepEqual([h.read(acked.id).status, h.read(acked.id).acknowledgedAt], ['manual_review', START]);
});

test('一条旧待核加 20 条新完成，重启后仍会核对并显示', async () => {
  const h = harness();
  const guard = h.start();
  const old = h.incident({ status: 'awaiting_reconcile', updatedAt: START - 1_000 });
  h.put({ ...old, attempts: [h.attempt(old.id, 0, { state: 'unknown' })] });
  for (let i = 0; i < 20; i++) h.put(h.incident({ status: 'completed', remainingQuantity: '0', updatedAt: START + i }));
  assert.equal(guard.view().pendingReviewCount, 1);
  assert.equal(guard.view().incidents[0]?.id, old.id);
  h.long.state.onQuery = request => report(request, 'filled', '2', h.clock.now);
  await guard.inspectPortfolio([]);
  assert.equal(h.read(old.id).status, 'completed');
});

test('45 条未决事件多轮推进无饥饿、不派单，坏记录不挡后续', async () => {
  const h = harness();
  const guard = h.start();
  h.db.prepare("INSERT INTO native_adl_incidents(id,pair_key,status,created_at,updated_at,json) VALUES ('bad','x','reducing',0,0,'{')").run();
  const ids: string[] = [];
  for (let i = 0; i < 45; i++) {
    const item = h.incident({ status: 'awaiting_reconcile' });
    ids.push(item.id);
    h.put({ ...item, attempts: [h.attempt(item.id, 0, { state: 'unknown' })] });
  }
  for (let round = 0; round < 3; round++) await guard.inspectPortfolio([]).catch(error => assert.ok(error instanceof SyntaxError));
  const queried = new Set(h.long.state.calls.filter(call => call.startsWith('query:')).map(call => call.slice(6)));
  assert.deepEqual(ids.filter(id => !queried.has(adlClientOrderId(id, 0))), []);
  assert.equal(h.long.state.placed.length, 0);
});

test('搁置的事件续发前重读空腿，已补回则不减仓，读不到不发单', async () => {
  const h = harness();
  const guard = h.start();
  h.long.state.long = '10';
  h.short.state.short = '10';
  const item = h.incident({ createdAt: START - 3_600_000 });
  h.put(item);
  await guard.inspectPortfolio([]);
  assert.deepEqual([h.read(item.id).status, h.long.state.placed.length], ['completed', 0]);

  const blocked = h.incident({ createdAt: START - 3_600_000, shortAccountKey: 'replaced' });
  h.put(blocked);
  for (let i = 0; i < 3; i++) await guard.inspectPortfolio([]);
  assert.deepEqual([h.read(blocked.id).status, h.long.state.placed.length], ['manual_review', 0]);
});

test('明确未发送后仍可在上限内继续，不会卡在待核', async () => {
  const h = harness();
  h.long.state.long = '10';
  h.short.state.short = '8';
  let first = true;
  const place = h.long.connector.place.bind(h.long.connector);
  h.long.connector.place = async (...args) => {
    if (first) { first = false; throw new VenueError('not-sent', '发送前拦截'); }
    return place(...args);
  };
  const result = await h.start().evaluateAndGuard({
    symbol: 'ETHUSDT', shortVenue: SHORT, longVenue: LONG, previousShortQuantity: '10', shortProfitable: true, eventTag: 'Auto-Deleveraging',
  });
  assert.deepEqual([result.incident?.status, result.incident?.reducedQuantity, h.long.state.placed.length], ['completed', '2', 1]);
});