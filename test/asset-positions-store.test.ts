// A-5 through the store and the HTTP layer: the positions and fills of the saved connections (positions-service.ts,
// fills-service.ts) on an imported ledger, the cached positions in the daily snapshot (peek, never a read), the fill
// cache cleared on disconnect and dropped on a key change, a file imported before A-5 (no fill_cache table), and the
// GET /api/asset/positions and /api/asset/fills answers (400, 404, 503, no credential in any). Every external read is a
// fake; nothing connects to an exchange.
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { chmodSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import { createExecutorServer } from './executor-http-fixture.ts';
import { ASSET_DB_FILE, openAssetDb, type AssetDb } from '../src/asset/db.ts';
import { CREDENTIAL_KEY_FILE } from '../src/asset/credentials.ts';
import { importLedger } from '../src/asset/import.ts';
import { createAssetStore, type AssetStore, type AssetStoreOptions } from '../src/asset/store.ts';
import type { AssetSources } from '../src/asset/sync.ts';
import { syncBinance } from '../src/asset/sources/exchanges.ts';
import { readFills } from '../src/asset/fills-readers.ts';
import { FILLS_PERMISSION } from '../src/asset/fills-types.ts';
import type { FxStatus } from '../src/asset/types.ts';
import { position } from '../src/asset/positions-values.ts';
import { createPositionsService, revisionOf } from '../src/asset/positions-service.ts';
import { historyGeneration } from '../src/asset/history-cache.ts';
import { verifyAssetPermission } from '../src/asset/positions-readers.ts';
import type { PositionsCapture } from '../src/asset/daily-positions.ts';
import type { HubPositions, Position, PositionCycle } from '../src/asset/positions-types.ts';
import type { HubFills, ReadFill } from '../src/asset/fills-types.ts';
import { bindAccounts, createHarness } from './harness.ts';
import { OWNER, writeWorkbenchLedger } from './asset-fixture.ts';
import { assertMasked, moduleReader } from './module-read-fixture.ts';

const NOW = Date.parse('2026-11-10T04:00:00Z');
const KEY = 'binance-key-B1N4', SECRET = 'binance-secret-0001';
const settle = () => new Promise(resolve => setImmediate(resolve));
function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
}
const held = (quantity = '1'): Position[] => [position('BTCUSDT', 'long', quantity, 'BTC')];
const oilFill = (id: string, time: number): ReadFill => ({ id, symbol: 'CLUSDT', base: 'CL', time: new Date(time).toISOString(), side: 'buy', positionSide: 'net',
  quantity: '1', quantityUnit: 'CL', price: '70', priceCurrency: 'USDT', fee: '-0.01', feeCurrency: 'USDT', realizedPnl: '0' });
const scopeOf = (report: HubPositions, exchange = 'binance', id = 'um') =>
  report.exchanges.find(item => item.id === exchange)!.accounts[0]!.scopes.find(item => item.id === id)!;
const fillScope = (report: HubFills, exchange = 'binance', id = 'um') =>
  report.exchanges.find(item => item.id === exchange)!.accounts[0]!.scopes.find(item => item.id === id)!;

const sources: Partial<AssetSources> = {
  async quotes() { return {}; },
  async yuanQuote(): Promise<{ rate: number; status: FxStatus }> { return { rate: 7.25, status: { source: 'Frankfurter', fetchedAt: new Date(NOW).toISOString(), rateDate: null, error: null } }; },
  async syncBinance() { return { total: 10, details: [] }; },
};

function world(t: TestContext, options: Omit<AssetStoreOptions, 'now'> = {}, { importIt = true } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'tp-asset-positions-'));
  const from = join(root, 'ledger.sqlite'), dataDir = join(root, 'data'), file = join(dataDir, ASSET_DB_FILE);
  writeWorkbenchLedger(from, { now: NOW });
  if (importIt) {
    importLedger({ from, owner: OWNER, dataDir, now: () => NOW });
    // The ledger opens an existing key here. Creating a durable key is covered separately and needs directory fsync.
    writeFileSync(join(dataDir, CREDENTIAL_KEY_FILE), '1'.repeat(64) + '\n', { mode: 0o600, flag: 'wx' });
  }
  const clock = { at: NOW };
  const urls: string[] = [];
  const fetcher = (async (input: string | URL | Request) => { urls.push(String(input)); throw new Error('no network in tests'); }) as typeof fetch;
  const store = createAssetStore(file, { now: () => clock.at, fetch: fetcher, sources, ...options,
    positions: options.positions?.read ? { permission: async () => {}, ...options.positions } : options.positions,
    fills: options.fills?.read ? { permission: async () => {}, ...options.fills } : options.fills });
  const read = <T>(run: (database: AssetDb) => T): T => { const database = openAssetDb(file, { readOnly: true }); try { return run(database); } finally { database.close(); } };
  const fillRows = () => read(database => database.prepare('SELECT account, scope FROM fill_cache ORDER BY scope').rows<{ account: string; scope: string }>());
  const historyCount = () => read(database => database.prepare('SELECT COUNT(*) AS count FROM asset_history_windows').get<{ count: number }>()!.count);
  const positionRows = () => read(database => database.prepare('SELECT scope,started_at,completed_at FROM asset_position_snapshots ORDER BY scope')
    .rows<{ scope: string; started_at: number; completed_at: number }>());
  const seedHistory = () => {
    const db = openAssetDb(file, { mode: 'service' });
    try { db.prepare("INSERT INTO asset_history_windows VALUES('binance','old','pm-um','CLUSDT','trades',1,2,'[]')").run(); }
    finally { db.close(); }
  };
  const latestDaily = () => read(database => JSON.parse(database.prepare("SELECT data FROM snapshots WHERE date GLOB '[0-9]*' ORDER BY date DESC LIMIT 1").get<{ data: string }>()!.data) as Record<string, unknown>);
  t.after(() => { store.close(); rmSync(root, { recursive: true, force: true }); });
  return { root, file, dataDir, from, store, clock, urls, read, fillRows, historyCount, positionRows, seedHistory, latestDaily };
}
async function idle(store: AssetStore, rounds = 20) { for (let i = 0; i < rounds; i++) await settle(); void store; }

test('原样导入演示账本后持仓和成交可读，断开的 Aster 不访问网络', async t => {
  const w = world(t);
  const positions = await w.store.positions();
  const accounts = positions.exchanges.find(item => item.id === 'aster')!.accounts;
  assert.deepEqual(accounts.map(a => [a.name, a.configured]), [['主号', false]]);
  assert.ok((await w.store.fills('oil')).exchanges.length > 0);
  await idle(w.store);
  assert.deepEqual(w.urls, []);
});

const okx = { exchange: 'okx', apiKey: 'okx-fixture', apiSecret: 'secret-fixture', passphrase: 'phrase-fixture' };
const okxSources = { ...sources, syncOkx: async () => ({ total: 10, details: [], updatedAt: new Date(NOW).toISOString() }) };

test('资产持仓令牌只触发许可的 OKX 读取，冷刷共享一次，热读和拒绝不增加请求', { timeout: 10_000 }, async t => {
  const calls: string[] = [], started = deferred(), resume = deferred(), symbol = 'BTC-USDT-SWAP', original = 'fixture-okx-position-731';
  const historyStarted = deferred(), historyResume = deferred(), billsRead = deferred(), fillId = '978512304601', billId = '978512304602';
  t.after(() => { resume.resolve(); historyResume.resolve(); });
  const fetcher: typeof fetch = async (input, init) => {
    const u = new URL(String(input));
    const key = (init?.method ?? 'GET') + ' ' + u.pathname + (u.searchParams.has('instType') ? ' ' + u.searchParams.get('instType') : '');
    calls.push(key);
    const answer = (data: unknown[]) => Response.json({ code: '0', data });
    switch (key) {
      case 'GET /api/v5/account/config': return answer([{ perm: 'read_only' }]);
      case 'GET /api/v5/account/positions FUTURES': return answer([]);
      case 'GET /api/v5/account/positions SWAP':
        started.resolve(); await resume.promise;
        return answer([{ instId: symbol, instType: 'SWAP', pos: '-3', posSide: 'net', posId: original, mgnMode: 'cross', avgPx: '70500', markPx: '71000', uTime: String(NOW) }]);
      case 'GET /api/v5/public/instruments SWAP':
        return answer([{ instId: symbol, instType: 'SWAP', uly: 'BTC-USDT', settleCcy: 'USDT', ctVal: '0.01', ctMult: '1', ctValCcy: 'BTC' }]);
      case 'GET /api/v5/trade/fills-history SWAP':
        assert.equal(u.searchParams.get('instId'), symbol);
        historyStarted.resolve();
        await historyResume.promise;
        return answer([{ billId: fillId, instId: symbol, ts: String(NOW - 3600_000), side: 'sell', posSide: 'net', fillSz: '3', fillPx: '70500', fillPnl: '0', fee: '-0.25', feeCcy: 'USDT' }]);
      case 'GET /api/v5/account/bills-archive SWAP':
        assert.equal(u.searchParams.get('instId'), symbol);
        assert.equal(u.searchParams.get('type'), '8');
        billsRead.resolve();
        return answer([{ billId, instId: symbol, ts: String(NOW - 1800_000), type: '8', subType: '173', pnl: '0.75', ccy: 'USDT' }]);
      default: throw new Error('unexpected fixture request ' + key);
    }
  };
  const w = world(t, { sources: okxSources, fetch: fetcher });
  await w.store.connect(okx);
  const r = await moduleReader(t, { asset: w.store }, ['portfolio']);
  const path = '/api/asset/positions?exchange=okx', pub = r.issue(['public']);
  calls.length = 0;
  assert.equal((await r.read(path, pub)).status, 403);
  assert.deepEqual(calls, []);
  assert.equal(w.historyCount(), 0);
  const cold = r.read(path);
  try {
    await started.promise;
    assert.equal((await r.read(path + '&wait=0')).status, 200);
  } finally { resume.resolve(); }
  const res = await cold;
  assert.equal(res.status, 200);
  const projection = await res.json() as HubPositions;
  const scope = scopeOf(projection, 'okx', 'SWAP');
  assert.equal(scope.positions[0]?.quantity, '3');
  assert.equal(scope.positions[0]?.symbol, symbol);
  assert.equal(scope.positions[0]?.cycle?.status, 'loading');
  await historyStarted.promise;
  historyResume.resolve();
  await billsRead.promise;
  await settle();
  const page = await (await r.page(path)).json() as HubPositions;
  const cycle = scopeOf(page, 'okx', 'SWAP').positions[0]?.cycle;
  assert.equal(cycle?.status, 'complete', cycle?.note ?? undefined);
  assert.deepEqual([cycle.fees, cycle.funding, cycle.net], ['-0.25', '0.75', '0.5']);
  assert.ok(scopeOf(page, 'okx', 'SWAP').positions[0]!.id);
  assert.ok(!Object.hasOwn(scope.positions[0]!, 'id'));
  assert.ok(!JSON.stringify(projection).includes(okx.apiKey));
  const expected = ['GET /api/v5/account/config', 'GET /api/v5/account/positions SWAP', 'GET /api/v5/account/positions FUTURES',
    'GET /api/v5/public/instruments SWAP', 'GET /api/v5/trade/fills-history SWAP', 'GET /api/v5/account/bills-archive SWAP'].sort();
  assert.deepEqual([...calls].sort(), expected);
  const savedHistory = () => w.read(db => db.prepare('SELECT source, data FROM asset_history_windows WHERE instrument=? ORDER BY source,start')
    .bind(symbol).rows<{ source: string; data: string }>());
  const rows = w.positionRows(), windows = savedHistory();
  assert.ok(windows.some(row => row.source === 'okx-fills' && row.data.includes(fillId)));
  assert.ok(windows.some(row => row.source === 'okx-funding' && row.data.includes(billId)));
  const hot = await (await r.read(path)).json() as HubPositions;
  assert.equal(scopeOf(hot, 'okx', 'SWAP').positions[0]?.cycle?.net, '0.5');
  assertMasked(page, hot, [fillId, billId]);
  const tool = await r.tool<HubPositions>('asset_positions', { exchange: 'okx' });
  assert.equal(scopeOf(tool, 'okx', 'SWAP').positions[0]?.cycle?.net, '0.5');
  assertMasked(page, tool, [fillId, billId]);
  w.clock.at += 10 * 60_000; // Both position and cycle caches would be eligible for another refresh.
  assert.equal((await r.read(path, pub)).status, 403);
  r.revoke();
  assert.equal((await r.read(path)).status, 401);
  assert.deepEqual([...calls].sort(), expected);
  assert.deepEqual(w.positionRows(), rows);
  assert.deepEqual(savedHistory(), windows);
});

test('持仓和两个成交市场共享一次 SWAP 读取，入出场与覆盖区间使用原查询起止时间', async t => {
  const started = deferred(), release = deferred(), ends = new Map<string, number>();
  const calls: string[] = [];
  const w = world(t, { sources: okxSources, positions: { cycle: null, read: async (_c, scope) => {
    calls.push(scope);
    if (scope !== 'SWAP') return [];
    started.resolve(); await release.promise;
    return ['CL', 'SKHY'].map(base => position(base + '-USDT-SWAP', 'long', '1', '张'));
  } }, fills: { read: async () => { calls.push('duplicate'); return []; }, fills: async (_c, _scope, request) => {
    ends.set(request.market, request.end);
    const base = request.market === 'oil' ? 'CL' : 'SKHY';
    return [{ ...oilFill(base, NOW - 59_500), base, symbol: base + '-USDT-SWAP', quantityUnit: '张' }];
  } } });
  await w.store.connect(okx);
  try {
    await w.store.positions(); await started.promise;
    await w.store.fills('oil'); await idle(w.store);
    assert.equal(ends.size, 0);
    w.clock.at += 1_000; release.resolve(); await idle(w.store);
    assert.equal(ends.get('oil'), NOW + 1_000);
    w.clock.at = NOW + 4_000;
    await w.store.fills('hynix'); await idle(w.store);
    const later = fillScope(await w.store.fills('hynix'), 'okx', 'SWAP');
    assert.equal(ends.get('hynix'), NOW + 1_000);
    assert.equal(later.fetchedAt, new Date(NOW + 1_000).toISOString());
    assert.equal(later.fills[0].positionBefore, null, '该成交与原持仓查询相隔不到 60 秒');
    assert.deepEqual(calls.sort(), ['FUTURES', 'SWAP']);
    const stored = w.positionRows().find(row => row.scope === 'SWAP')!;
    assert.deepEqual([stored.started_at, stored.completed_at], [NOW, NOW + 1_000]);
    w.clock.at = NOW + 5_100;
    await w.store.positions(); await idle(w.store);
    assert.equal(calls.filter(scope => scope === 'SWAP').length, 2);
  } finally { release.resolve(); }
});

test('资金费调度只借用有效持仓的合约键，冷缓存、过期和拒权时撤下提示，不触发账户读取', async t => {
  const calls: string[] = [];
  let allow = true;
  const w = world(t, {
    sources: okxSources,
    fetch: async input => {
      const path = new URL(String(input)).pathname;
      calls.push(path);
      assert.equal(path, '/api/v5/account/config');
      return Response.json({ code: '0', data: [{ perm: allow ? 'read_only' : 'trade,read_only' }] });
    },
    positions: {
      permission: verifyAssetPermission, cycle: null,
      read: async (_c, scope) => {
        calls.push(scope);
        return [position(scope === 'SWAP' ? 'CL-USDT-SWAP' : 'BTC-USD-261225', 'long', '3', '张')];
      },
    },
  });
  await w.store.connect(okx);
  const cached = async (expected: string[]) => {
    const before = calls.length;
    assert.deepEqual([...w.store.cachedFundingContracts()], expected);
    await idle(w.store);
    assert.equal(calls.length, before);
  };
  await cached([]);
  await w.store.positions({ wait: true });
  await cached(['okx:CL-USDT-SWAP']);
  w.clock.at += 90_000;
  await cached([]);
  await w.store.positions({ wait: true });
  await cached(['okx:CL-USDT-SWAP']);
  allow = false;
  await w.store.fills('oil');
  await idle(w.store);
  assert.equal(fillScope(await w.store.fills('oil'), 'okx', 'SWAP').error, FILLS_PERMISSION);
  await cached([]);
});

test('重开账本先核验只读权限，旧快照标为过期，拒权后的在途读取不能把持仓写回', async t => {
  const sample = [position('CL-USDT-SWAP', 'long', '3', '张')];
  const w = world(t, { sources: okxSources, positions: { read: async (_c, scope) => scope === 'SWAP' ? sample : [] } });
  await w.store.connect(okx); await w.store.positions(); await idle(w.store); w.store.close();
  w.clock.at += 1_000;
  let checks = 0, redundant = 0;
  const fresh = createAssetStore(w.file, { now: () => w.clock.at, fetch: async input => {
    assert.equal(new URL(String(input)).pathname, '/api/v5/account/config'); checks++;
    return Response.json({ code: '0', data: [{ perm: 'read_only' }] });
  }, positions: { read: async () => { redundant++; return []; } } });
  try {
    const initial = scopeOf(await fresh.positions(), 'okx', 'SWAP');
    assert.equal(initial.status, 'loading'); assert.deepEqual(initial.positions, []);
    await idle(fresh);
    const verified = scopeOf(await fresh.positions(), 'okx', 'SWAP');
    assert.equal(verified.status, 'live'); assert.equal(verified.positions[0].quantity, '3');
    assert.equal(verified.fetchedAt, new Date(NOW).toISOString()); assert.equal(checks, 1); assert.equal(redundant, 0);
  } finally { fresh.close(); }
  w.clock.at = NOW + 90_000;
  const probe = deferred(), confirm = deferred(), reading = deferred(), finish = deferred();
  let allow = true, calls = 0, cycles = 0;
  const reopened = createAssetStore(w.file, { now: () => w.clock.at, fetch: async input => {
    assert.equal(new URL(String(input)).pathname, '/api/v5/account/config');
    probe.resolve(); await confirm.promise;
    return Response.json({ code: '0', data: [{ perm: allow ? 'read_only' : 'trade,read_only' }] });
  }, positions: { permission: verifyAssetPermission, read: async (_c, scope) => {
    calls++;
    if (scope !== 'SWAP') return [];
    reading.resolve(); await finish.promise; return sample;
  }, cycle: async () => { cycles++; throw new Error('revoked'); } } });
  const view = async () => scopeOf(await reopened.positions(), 'okx', 'SWAP');
  try {
    assert.deepEqual((await view()).positions, []); await probe.promise;
    assert.equal((await view()).fetchedAt, null); assert.equal(calls, 0);
    confirm.resolve(); await reading.promise;
    const stale = await view();
    assert.equal(stale.status, 'stale'); assert.equal(stale.refreshing, true);
    assert.equal(stale.positions[0].quantity, '3'); assert.equal(stale.fetchedAt, new Date(NOW).toISOString()); assert.equal(cycles, 0);
    allow = false; await reopened.fills('oil'); await idle(reopened);
    assert.equal(fillScope(await reopened.fills('oil'), 'okx', 'SWAP').error, FILLS_PERMISSION);
    assert.deepEqual((await view()).positions, []); assert.deepEqual(w.positionRows(), []);
    finish.resolve(); await idle(reopened);
    assert.deepEqual(w.positionRows(), []); assert.equal(cycles, 0);
  } finally { confirm.resolve(); finish.resolve(); reopened.close(); }
});

test('余额同步的只读拒绝立即关闭已保存账户的历史，候选密钥试连失败保留原账户', async t => {
  let denied = false, hold = false, signal: AbortSignal | undefined;
  const started = deferred(), resume = deferred(), refused = deferred();
  const w = world(t, { sources: { ...sources,
    async quotes() { return { VIRTUAL: { at: new Date(NOW).toISOString(), price: 1, source: 'fixture' } }; }, syncBinance: async c => {
    if (c.apiKey === KEY && !denied) return { total: 10, details: [] };
    try {
      return await syncBinance(c, { USDT: { at: new Date().toISOString(), price: 1, source: 'fixture' } },
        async () => Response.json({ enableReading: true, enableWithdrawals: true }));
    } finally { if (c.apiKey === KEY) refused.resolve(); }
  } }, positions: { permission: async () => { throw new Error('unreachable'); }, read: async () => [] },
    fills: { permission: async (_c, _fetch, shared) => { if (hold) { signal = shared; started.resolve(); await resume.promise; } },
      read: async () => [], fills: async () => [oilFill('1', NOW - 60_000)] } });
  const view = async () => fillScope(await w.store.fills('oil'), 'binance', 'pm-um');
  await w.store.connect({ exchange: 'binance', apiKey: KEY, apiSecret: SECRET });
  await view(); await idle(w.store); assert.equal((await view()).fills[0].price, '70');
  const db = openAssetDb(w.file, { mode: 'service' });
  try {
    db.prepare("INSERT INTO asset_history_windows SELECT account,revision,scope,'CLUSDT','trades',1,2,'[]' FROM fill_cache WHERE account='binance'").run();
  } finally { db.close(); }
  await assert.rejects(w.store.connect({ exchange: 'binance', apiKey: 'candidate-key', apiSecret: 'candidate-secret' }), /只读/);
  assert.equal((await view()).fills[0].price, '70'); assert.ok(w.fillRows().length > 0); assert.ok(w.historyCount() > 0);
  denied = true; hold = true; w.clock.at += 5 * 60_000;
  await view(); await started.promise;
  const syncing = w.store.sync({});
  try {
    await refused.promise; await settle();
    assert.equal(signal?.aborted, true); assert.equal((await view()).error, FILLS_PERMISSION);
  } finally { resume.resolve(); await syncing; }
  await idle(w.store);
  const result = await view();
  assert.equal(result.error, FILLS_PERMISSION); assert.deepEqual(result.fills, []);
  assert.deepEqual(w.fillRows(), []); assert.equal(w.historyCount(), 0);
});

test('成交价格冲突期间的在途权限答复仍属于发起请求的授权', async t => {
  for (const result of ['余额拒权', '持仓拒权', '更换凭据', '原凭据已重新获准'] as const) await t.test(result, async t => {
    const observer = result === '余额拒权' || result === '原凭据已重新获准' ? 'balance' : 'positions';
    const tradeStarted = deferred(), resumeTrade = deferred(), permissionStarted = deferred(), resumePermission = deferred();
    const key = 'test-okx-first', replacement = 'test-okx-second', time = NOW - 2 * 60_000;
    let conflict = false, holdPermission = false, denyNext = false;
    const venue = (reader: 'fills' | 'positions' | 'balance'): typeof fetch => async (input, init) => {
      const url = new URL(String(input)), savedKey = new Headers(init?.headers).get('ok-access-key');
      const answer = (data: unknown[]) => Response.json({ code: '0', data });
      if (url.pathname.endsWith('/config')) {
        if (holdPermission && reader === observer && savedKey === key) {
          holdPermission = false; permissionStarted.resolve(); await resumePermission.promise;
          return answer([{ perm: 'read_only,trade' }]);
        }
        return answer([{ perm: denyNext ? 'read_only,trade' : 'read_only' }]);
      }
      if (url.pathname.endsWith('/asset-valuation')) return answer([{ totalBal: '1', ts: String(Date.now()), details: { funding: '0', trading: '1', earn: '0' } }]);
      if (url.pathname.endsWith('/positions')) return answer([]);
      assert.ok(url.pathname.endsWith('/fills-history'));
      const symbol = url.searchParams.get('instId'), oil = symbol === 'CL-USDT-SWAP';
      if ((!oil && symbol !== 'SKHY-USDT-SWAP') || time < Number(url.searchParams.get('begin')) || time > Number(url.searchParams.get('end') ?? Infinity)) return answer([]);
      let price = savedKey === replacement ? '81' : '80';
      if (conflict && oil && savedKey === key) { tradeStarted.resolve(); await resumeTrade.promise; price = '999'; }
      return answer([{ instId: symbol, billId: oil ? '1' : '2', ts: String(time), side: 'buy', posSide: 'net', fillSz: '1',
        fillPx: price, fillPnl: '0', fee: '-0.1', feeCcy: 'USDT' }]);
    };
    const w = world(t, { fetch: venue('balance'), positions: { fetcher: venue('positions') },
      fills: { fetcher: venue('fills'), fills: (c, scope, request, opts) => readFills(c, scope, request, { ...opts, spacing: false }) },
      sources: { ...sources, async quotes() { return { VIRTUAL: { price: 1, at: new Date(NOW).toISOString(), source: 'fixture' } }; } } });
    const connect = (apiKey: string) => w.store.connect({ exchange: 'okx', apiKey, apiSecret: 'synthetic-secret', passphrase: 'synthetic' });
    const view = async (market: 'oil' | 'hynix') => fillScope(await w.store.fills(market), 'okx', 'SWAP');
    await connect(key);
    for (const market of ['oil', 'hynix'] as const) {
      await view(market); await idle(w.store);
      assert.equal((await view(market)).fills[0]?.price, '80');
    }
    conflict = true; w.clock.at += 5 * 60_000;
    await view('oil'); await tradeStarted.promise;
    holdPermission = true;
    const observation = observer === 'balance' ? w.store.sync({}) : w.store.positions();
    try {
      await permissionStarted.promise; resumeTrade.resolve(); await idle(w.store);
      assert.match((await view('oil')).error!, /冲突/);
      assert.deepEqual(w.fillRows().map(row => row.scope), ['hynix:SWAP']);
      if (result === '更换凭据') {
        await connect(replacement); await view('hynix'); await idle(w.store);
        assert.equal((await view('hynix')).fills[0]?.price, '81');
      } else if (result === '原凭据已重新获准') {
        denyNext = true; w.clock.at += 5_001;
        await w.store.positions(); await idle(w.store);
        assert.equal((await view('hynix')).error, FILLS_PERMISSION);
        denyNext = false; w.clock.at += 60_001;
        await view('hynix'); await idle(w.store);
        assert.equal((await view('hynix')).fills[0]?.price, '80');
      }
    } finally { resumeTrade.resolve(); resumePermission.resolve(); await observation; await idle(w.store); }
    if (result === '更换凭据' || result === '原凭据已重新获准') {
      assert.equal((await view('hynix')).fills[0]?.price, result === '更换凭据' ? '81' : '80');
      assert.ok(w.fillRows().length > 0 && w.historyCount() > 0);
    } else {
      for (const market of ['oil', 'hynix'] as const) {
        const denied = await view(market); assert.equal(denied.error, FILLS_PERMISSION); assert.deepEqual(denied.fills, []);
      }
      assert.deepEqual(w.fillRows(), []); assert.equal(w.historyCount(), 0);
    }
  });
});

test('导入前：持仓与成交全部为未配置，不读取任何连接', async t => {
  const w = world(t, { positions: { read: async () => assert.fail('未导入时不应读取') }, fills: { read: async () => assert.fail('未导入时不应读取') } }, { importIt: false });
  const positions = await w.store.positions();
  assert.ok(positions.exchanges.length > 0);
  for (const exchange of positions.exchanges) for (const account of exchange.accounts) assert.equal(account.configured, false);
  const fills = await w.store.fills('hynix');
  for (const exchange of fills.exchanges) for (const account of exchange.accounts) for (const scope of account.scopes) assert.equal(scope.status, 'unconfigured');
  assert.deepEqual(w.urls, []);
});

test('持仓：用资产已保存的连接只读读取，默认读取经过 store 的 fetch；本轮盈亏随持仓返回；快照经 peek 带上缓存持仓', async t => {
  // Default reader: the store's fetch (a fake) is the one the Binance reader calls; the failure is an error scope, never a live empty one.
  const plain = world(t);
  await plain.store.connect({ exchange: 'binance', apiKey: KEY, apiSecret: SECRET });
  await plain.store.positions();
  for (let i = 0; i < 50 && plain.urls.length === 0; i++) await settle();
  await idle(plain.store);
  assert.ok(plain.urls.length > 0 && plain.urls.every(url => new URL(url).hostname.endsWith('binance.com')), '读取走注入的 fetch');
  const failed = scopeOf(await plain.store.positions());
  assert.equal(failed.status, 'error'); assert.deepEqual(failed.positions, []);

  const cycles: string[] = [];
  const cycle: PositionCycle = { status: 'complete', since: new Date(NOW - 3_600_000).toISOString(), closedQuantity: '0.5', closePrice: '100', realizedPnl: '2.5',
    fees: '-0.1', funding: '0.05', net: '2.45', currency: 'USDT', note: null, updatedAt: new Date(NOW).toISOString() };
  const w = world(t, { positions: { read: async (credentials, scope) => {
    assert.equal(credentials.exchange, 'binance');
    return scope === 'um' ? held() : [];
  }, cycle: async (_c, scope, request) => { cycles.push(scope + ':' + request.position.symbol); return cycle; } } });
  await w.store.connect({ exchange: 'binance', apiKey: KEY, apiSecret: SECRET });
  const before = w.latestDaily();
  const cold = (before.positions as PositionsCapture).scopes;
  assert.ok(cold.length && cold.every(item => item.status === 'stale' && !item.positions.length), '冷缓存保留未读到的范围');
  const loading = scopeOf(await w.store.positions());
  assert.equal(loading.status, 'loading');
  await idle(w.store);
  let live = scopeOf(await w.store.positions());
  assert.equal(live.status, 'live'); assert.equal(live.positions.length, 1);
  for (let i = 0; i < 50 && !live.positions[0]!.cycle?.realizedPnl; i++) { await settle(); live = scopeOf(await w.store.positions()); }
  assert.deepEqual(cycles, ['um:BTCUSDT']);
  assert.equal(live.positions[0]!.cycle?.net, '2.45');
  // A ledger write takes the cached positions into today's snapshot without reading again.
  w.clock.at += 1000;
  await w.store.editFx({ fx: 7.1 });
  const snapshot = w.latestDaily().positions as { scopes: { exchange: string; scope: string; status: string; positions: { symbol: string; cycle: { net: string } | null }[] }[] };
  const um = snapshot.scopes.find(item => item.exchange === 'binance' && item.scope === 'um')!;
  assert.equal(um.status, 'live');
  assert.deepEqual(um.positions.map(item => [item.symbol, item.cycle?.net]), [['BTCUSDT', '2.45']]);
  assert.equal(JSON.stringify(snapshot).includes(SECRET) || JSON.stringify(snapshot).includes(KEY), false);
});

test('仅刷新资产即可积累套利仓位快照，缺失的一侧保留部分金额', async t => {
  let latest = false, failed = false;
  let sourceAt = NOW;
  const holding = (symbol: string, unrealizedPnl: string): Position => ({ ...position(symbol, 'long', '1', '标的'), unrealizedPnl, pnlCurrency: 'USDC' });
  const w = world(t, {
    sources: { ...sources,
      async quotes() { return { VIRTUAL: { price: 1, at: new Date(sourceAt).toISOString(), source: '替身' } }; },
      async syncBinance() { return { total: 10, details: [{ coin: 'USDC', account: 'USDⓈ-M', quantity: 10, price: 1, value: 10 }] }; },
      async syncHyperliquid() { return { total: 20, details: [], updatedAt: new Date(sourceAt).toISOString() }; },
    },
    positions: { read: async (credentials, scope) => {
      if (credentials.exchange === 'binance') return scope === 'um'
        ? [holding('CLUSDT', latest ? '9' : '4'), holding('ANTHROPICUSDT', latest ? '3' : '0')] : [];
      assert.equal(credentials.exchange, 'hyperliquid');
      if (failed) throw new Error('读仓失败');
      return scope === 'xyz' ? [holding('xyz:SKHY', latest ? '2' : '4'), holding('xyz:SKHX', '5'), holding('xyz:ANT', latest ? '1' : '3')]
        : [holding('io:ANTH', latest ? '7' : '2')];
    } },
  });
  await w.store.connect({ exchange: 'binance', apiKey: KEY, apiSecret: SECRET });
  await w.store.connect({ exchange: 'hyperliquid', walletAddress: '0x00000000000000000000000000000000000000ab' });
  await w.store.sync({});
  w.clock.at += 86_400_000; sourceAt = w.clock.at; latest = true;
  await w.store.sync({});
  const day = (await w.store.dailyChanges()).days[0];
  assert.deepEqual(day.positions?.groups.map(({ id, change, legs }) => [id, change, legs]), [
    ['oil', 5, 1], ['hynix', -2, 2], ['anthropic', 6, 3], ['binance-options', 0, 0], ['other', 0, 0],
  ]);
  assert.equal(day.change, 0, '持仓贡献与资产余额口径分开');
  w.clock.at += 86_400_000; sourceAt = w.clock.at; failed = true;
  await w.store.sync({});
  const incomplete = (await w.store.dailyChanges()).days[0];
  assert.deepEqual(incomplete.positions?.groups.map(({ id, change, complete }) => [id, change, complete]), [
    ['oil', 0, false], ['hynix', null, false], ['anthropic', 0, false], ['binance-options', 0, true], ['other', null, false],
  ]);
});

test('资产同步通过币安期权接口写入每日快照，读取失败时仍可比较其他仓位', async t => {
  const symbol = 'BTC-261225-70000-C', price = 0.875;
  let unrealizedPNL = '-10', balance = 200, optionsDenied = false, walletFailed = false;
  const fetch: typeof globalThis.fetch = async input => {
    const { pathname } = new URL(String(input));
    if (pathname.endsWith('/apiRestrictions')) return Response.json({ enableReading: true, enableWithdrawals: false, enableInternalTransfer: false,
      enableMargin: false, enableFutures: false, permitsUniversalTransfer: false, enableVanillaOptions: false, enableSpotAndMarginTrading: false });
    if (pathname.endsWith('/positionRisk')) return Response.json([]);
    assert.equal(pathname, '/eapi/v1/position');
    return optionsDenied ? Response.json({ code: -2015 }, { status: 401 })
      : Response.json([{ symbol, side: 'SHORT', quantity: '-1', unrealizedPNL, quoteAsset: 'USDT' }]);
  };
  const w = world(t, { fetch, sources: { ...sources,
    async quotes() { return { VIRTUAL: { price: 1, at: new Date(NOW).toISOString(), source: '替身' } }; },
    async syncBinance() {
      if (walletFailed) throw new Error('模拟钱包读取失败');
      return { total: balance * price, details: [{ coin: 'USDT', account: 'Options', quantity: balance, price, value: balance * price }] };
    },
  } });
  await w.store.connect({ exchange: 'binance', apiKey: KEY, apiSecret: SECRET });
  await w.store.sync({});
  w.clock.at += 86_400_000;
  unrealizedPNL = '10'; balance = 240;
  await w.store.sync({});
  const snapshot = w.latestDaily().positions as PositionsCapture;
  const saved = snapshot.scopes.find(scope => scope.exchange === 'binance' && scope.scope === 'options')!;
  assert.equal(saved.status, 'live');
  assert.deepEqual(saved.positions.map(held => [held.symbol, held.unrealizedPnl, held.pnlCurrency, held.cycle]), [[symbol, '10', 'USDT', null]]);
  assert.equal(w.positionRows().some(row => row.scope === 'options'), false, '期权样本只写入每日历史');
  const [day] = (await w.store.dailyChanges()).days;
  assert.deepEqual(day.positions?.groups.find(group => group.id === 'binance-options'), { id: 'binance-options', label: '币安期权', change: 17.5, complete: false, legs: 1 });
  assert.deepEqual([day.change, day.attribution.knownPositionChange, day.attribution.unexplained], [35, 17.5, 17.5]);

  w.clock.at += 86_400_000; walletFailed = true; unrealizedPNL = '25';
  await w.store.sync({});
  const whenWalletFailed = w.latestDaily().positions as PositionsCapture;
  assert.equal(whenWalletFailed.scopes.find(scope => scope.scope === 'options')?.status, 'live');
  const [noValuation] = (await w.store.dailyChanges()).days;
  assert.equal(noValuation.positions?.groups.find(group => group.id === 'binance-options')?.change, null);

  w.clock.at += 86_400_000; walletFailed = false; optionsDenied = true;
  await w.store.sync({});
  const [incomplete] = (await w.store.dailyChanges()).days;
  assert.equal(incomplete.positions?.groups.find(group => group.id === 'binance-options')?.change, null);
  assert.equal(incomplete.positions?.groups.find(group => group.id === 'other')?.complete, true);
});

test('拒权清理失败后重开账本，币安期权须重新采样才能用于页面和日归因', async t => {
  const w = world(t), credentials = { exchange: 'binance' as const, apiKey: KEY, apiSecret: SECRET };
  const old = { ...position('BTC-261225-70000-C', 'long', '1', 'contracts'), unrealizedPnl: '-10', pnlCurrency: 'USDT' };
  await w.store.connect(credentials);
  w.store.close();
  const seed = openAssetDb(w.file, { mode: 'service' });
  let revision: string;
  try {
    revision = revisionOf(seed.prepare("SELECT encrypted FROM connections WHERE exchange='binance'").get<{ encrypted: string }>()!.encrypted);
    seed.prepare('INSERT INTO asset_position_snapshots(account,scope,revision,started_at,completed_at,data) VALUES (?,?,?,?,?,?)').bind('binance', 'options', revision, NOW, NOW, JSON.stringify([old])).run();
  } finally { seed.close(); }

  const revoked = openAssetDb(w.file, { readOnly: true });
  try { historyGeneration(() => revoked, 'binance', revision, () => NOW + 500).deny(); }
  finally { revoked.close(); }
  const storedOptions = () => w.positionRows().find(row => row.scope === 'options');
  assert.equal(storedOptions()?.started_at, NOW, '只读句柄无法清理旧持仓缓存');

  const reopened = openAssetDb(w.file, { mode: 'service' }), resume = deferred();
  let optionReads = 0;
  const service = createPositionsService({ now: () => NOW + 1000, cycle: null, permission: async () => {}, read: async (_credentials, id) => {
    if (id !== 'options') return [];
    optionReads++; await resume.promise;
    return [{ ...old, unrealizedPnl: '18' }];
  } });
  const read = async () => scopeOf(await service.read(() => reopened, () => credentials), 'binance', 'options');
  const peek = () => service.peek(reopened).find(item => item.scope === 'options')!;
  try {
    await read(); await settle();
    assert.equal(optionReads, 1);
    const waiting = await read();
    assert.deepEqual([waiting.fetchedAt, waiting.positions], [null, []]);
    assert.deepEqual([peek().status, peek().positions], ['stale', []]);
    resume.resolve(); await service.idle();
    assert.deepEqual([peek().status, peek().positions[0]?.unrealizedPnl], ['live', '18']);
    const live = await read();
    assert.deepEqual([live.status, live.positions[0]?.unrealizedPnl, optionReads, storedOptions()?.started_at], ['live', '18', 1, NOW]);
  } finally { resume.resolve(); service.close(); reopened.close(); }
});

test('成交：读取写入 fill_cache；换密钥后旧成交作废，断开连接清掉该连接的缓存；海力士与原油各自一行', async t => {
  let reads = 0;
  const w = world(t, { positions: { read: async () => [] }, fills: { read: async () => [], fills: async (_c, scope, request) => {
    reads++;
    return scope === 'pm-um' ? [oilFill(request.market + '-' + reads, NOW - 60_000)] : [];
  } } });
  await w.store.connect({ exchange: 'binance', apiKey: KEY, apiSecret: SECRET });
  await w.store.fills('oil'); await idle(w.store, 40);
  // Binance probes PM first; a healthy PM snapshot hides the classic mode (the workbench's account-mode rule).
  const oil = fillScope(await w.store.fills('oil'), 'binance', 'pm-um');
  assert.equal(oil.status, 'live'); assert.equal(oil.fills.length, 1);
  await w.store.fills('hynix'); await idle(w.store, 40);
  assert.deepEqual(w.fillRows().filter(row => row.account === 'binance').map(row => row.scope).sort(), ['hynix:pm-um', 'pm-um']);
  // A replaced key: the cached fills of the old key are not served, and their stored rows go on the next read.
  w.seedHistory();
  await w.store.connect({ exchange: 'binance', apiKey: 'binance-key-N3W1', apiSecret: 'binance-secret-0002' });
  assert.equal(w.historyCount(), 0);
  assert.deepEqual(w.positionRows(), []);
  const replaced = fillScope(await w.store.fills('oil'), 'binance', 'pm-um');
  assert.equal(replaced.status, 'loading'); assert.deepEqual(replaced.fills, []);
  await idle(w.store, 40);
  w.seedHistory();
  await w.store.disconnect({ exchange: 'binance' });
  assert.equal(w.historyCount(), 0);
  assert.deepEqual(w.fillRows().filter(row => row.account === 'binance'), [], '断开连接在同一事务里清掉缓存');
  const gone = fillScope(await w.store.fills('oil'));
  assert.equal(gone.status, 'unconfigured');
});

test('#270 旧持仓表升级保留原列读写，缺少授权起点的旧快照不得直接补证', async t => {
  const w = world(t, { positions: { cycle: null, read: async () => [] } });
  const raw = new DatabaseSync(w.file);
  try {
    raw.exec('ALTER TABLE asset_position_snapshots DROP COLUMN authorization_started_at');
    raw.prepare('INSERT INTO asset_position_snapshots VALUES (?,?,?,?,?,?)').run('binance', 'um', 'old', NOW, NOW, '[]');
  } finally { raw.close(); }
  assert.equal(w.positionRows()[0]?.started_at, NOW);
  const upgraded = openAssetDb(w.file, { mode: 'service' });
  try {
    assert.equal(upgraded.prepare('SELECT authorization_started_at AS at FROM asset_position_snapshots')
      .get<{ at: number | null }>()!.at, null);
    upgraded.prepare(`INSERT INTO asset_position_snapshots(account,scope,revision,started_at,completed_at,data)
      VALUES (?,?,?,?,?,?)`).bind('binance', 'pm-um', 'old', NOW, NOW, '[]').run();
  } finally { upgraded.close(); }
  assert.equal(w.positionRows().length, 2);
  await w.store.connect({ exchange: 'binance', apiKey: KEY, apiSecret: SECRET });
  await w.store.positions({ exchange: 'binance', wait: true });
  const binance = (await w.store.readExternalArbSources!()).binance!;
  assert.deepEqual(binance.readStrcAuthorization!(), { 'pm-um': NOW, um: NOW });
});

test('#270 只读句柄拒权清理失败，重开后旧空仓与授权起点不可用，重新采样可恢复', async t => {
  const w = world(t, { positions: { cycle: null, read: async () => [] } });
  await w.store.connect({ exchange: 'binance', apiKey: KEY, apiSecret: SECRET });
  await w.store.positions({ exchange: 'binance', wait: true });
  const before = (await w.store.readExternalArbSources!()).binance!;
  assert.equal(before.readStrcZeroSnapshots!().length, 2);
  w.store.close();
  const readOnly = openAssetDb(w.file, { readOnly: true });
  try { historyGeneration(() => readOnly, 'binance', before.revision, () => NOW + 1).deny(); }
  finally { readOnly.close(); }
  assert.ok(w.positionRows().some(row => row.scope === 'um'), '只读连接未改动资产库');
  const reopened = createAssetStore(w.file, {
    sources, now: () => w.clock.at, fetch: async () => { throw new Error('no network'); },
    positions: { cycle: null, permission: async () => {}, read: async () => [] },
  });
  try {
    w.clock.at = NOW + 2;
    const active = (await reopened.readExternalArbSources!()).binance!;
    assert.deepEqual(active.readStrcAuthorization!(), {});
    await reopened.positions({ exchange: 'binance', wait: true });
    assert.deepEqual(active.readStrcZeroSnapshots!(), [], '即使只读权限已重新验证，也不能复用拒权以前的零仓');
    w.clock.at += 65_000;
    await reopened.positions({ exchange: 'binance', wait: true });
    assert.ok(active.readStrcZeroSnapshots!().every(row => row.startedAt > NOW + 1));
    assert.equal(active.readStrcZeroSnapshots!().length, 2);
    assert.ok(active.readStrcAuthorization!().um! > NOW + 1);
  } finally { reopened.close(); }
});

test('A-5 之前导入的库没有 fill_cache：服务打开时补表，成交照常读取；重新导入时清空', async t => {
  const w = world(t, { positions: { read: async () => [] }, fills: { read: async () => [], fills: async () => [oilFill('a', NOW - 60_000)] } });
  const raw = new DatabaseSync(w.file);
  raw.exec('DROP TABLE fill_cache; DROP TABLE asset_history_windows; DROP TABLE asset_position_snapshots'); raw.close();
  await w.store.connect({ exchange: 'binance', apiKey: KEY, apiSecret: SECRET });
  await w.store.fills('oil'); await idle(w.store, 40);
  assert.ok(w.fillRows().length > 0);
  assert.ok(w.positionRows().length > 0);
  w.seedHistory();
  w.store.close();
  importLedger({ from: w.from, owner: OWNER, dataDir: w.dataDir, now: () => NOW });
  assert.deepEqual(w.fillRows(), []);
  assert.deepEqual(w.positionRows(), []);
  assert.equal(w.historyCount(), 0);
  for (const name of readdirSync(w.dataDir)) chmodSync(join(w.dataDir, name), 0o644);
});

const TOKEN = 'asset-access-token-0005';
const SESSION = 'asset-session-value-0005';
test('持仓 HTTP 在 Binance 冷读期间从共享刷新返回 OKX，待完成的期权保留采样状态', async t => {
  const hold = deferred(), reads: string[] = [];
  const w = world(t, { sources: okxSources, positions: { waitMs: 100, cycle: null, read: async (account, id) => {
    reads.push(account.exchange + '/' + id);
    if (['um', 'pm-um', 'options'].includes(id)) await hold.promise;
    return id === 'options' || id === 'SWAP' ? held('2') : [];
  } } });
  await w.store.connect({ exchange: 'binance', apiKey: KEY, apiSecret: SECRET });
  await w.store.connect(okx);
  const h = createHarness();
  bindAccounts(h.ex);
  const server = createExecutorServer({ executor: h.ex, accessToken: TOKEN, session: SESSION, views: { asset: w.store } });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  try {
    const base = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
    const login = await fetch(base + '/login?token=' + TOKEN, { redirect: 'manual' });
    const cookie = login.headers.get('set-cookie')!.split(';')[0]!;
    const get = async (query: string) => {
      const reply = await fetch(base + '/api/asset/positions?' + query, { headers: { cookie } });
      assert.equal(reply.status, 200);
      return await reply.json() as HubPositions;
    };
    await get('exchange=binance&wait=0');
    const [all, filtered] = await Promise.all([get('wait=1'), get('exchange=okx&wait=1')]);
    assert.deepEqual(filtered.exchanges.map(item => item.id), ['okx']);
    for (const report of [all, filtered]) {
      const swap = scopeOf(report, 'okx', 'SWAP');
      assert.deepEqual([swap.status, swap.positions[0]?.quantity, swap.fetchedAt], ['live', '2', new Date(NOW).toISOString()]);
    }
    const pending = scopeOf(all, 'binance', 'options');
    assert.deepEqual([pending.status, pending.refreshing, pending.fetchedAt], ['loading', true, null]);
    hold.resolve();
    const late = scopeOf(await get('exchange=binance&wait=1'), 'binance', 'options');
    assert.deepEqual([late.status, late.positions[0]?.quantity], ['live', '2']);
    assert.equal(reads.length, 7);
    assert.equal(new Set(reads).size, 7);
  } finally {
    hold.resolve();
    await w.store.positions({ wait: true });
    await new Promise<void>(resolve => server.close(() => resolve()));
    h.dispose();
  }
});

test('接口：GET /api/asset/positions 与 /api/asset/fills 的参数校验、404、503，回应不含凭据', async t => {
  const w = world(t, { positions: { read: async () => held() }, fills: { read: async () => [], fills: async () => [] } });
  await w.store.connect({ exchange: 'binance', apiKey: KEY, apiSecret: SECRET });
  const h = createHarness();
  bindAccounts(h.ex);
  const failing = { ...w.store, positions: async () => { throw new Error('SQLITE_IOERR ' + SECRET); }, fills: async () => { throw new Error('PRIVATE ' + SECRET); } };
  const servers = [
    createExecutorServer({ executor: h.ex, accessToken: TOKEN, session: SESSION, views: { asset: w.store } }),
    createExecutorServer({ executor: h.ex, accessToken: TOKEN, session: SESSION, views: { asset: failing } }),
    createExecutorServer({ executor: h.ex, accessToken: TOKEN, session: SESSION, views: {} }),
  ];
  const bases: string[] = [];
  for (const server of servers) {
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    bases.push(`http://127.0.0.1:${(server.address() as AddressInfo).port}`);
  }
  t.after(() => { for (const server of servers) server.close(); });
  const cookies = new Map<string, string>();
  for (const base of bases) cookies.set(base, ((await fetch(`${base}/login?token=${TOKEN}`, { redirect: 'manual' })).headers.get('set-cookie') ?? '').split(';')[0]!);
  const texts: string[] = [];
  const get = async (base: string, path: string) => {
    const response = await fetch(base + path, { headers: { cookie: cookies.get(base)! } });
    const text = await response.text(); texts.push(text);
    return { status: response.status, body: JSON.parse(text) as Record<string, unknown> };
  };
  const [ok, broken, none] = bases as [string, string, string];
  assert.equal((await fetch(ok + '/api/asset/positions')).status, 401, '未登录不可读');
  assert.equal((await get(ok, '/api/asset/positions')).status, 200);
  assert.equal((await get(ok, '/api/asset/positions?schemaVersion=1')).status, 200);
  assert.equal((await get(ok, '/api/asset/positions?exchange=binance&wait=1')).status, 200);
  assert.equal((await get(ok, '/api/asset/positions?exchange=binance&wait=0')).status, 200);
  const fullSession = (await get(ok, '/api/asset/positions?exchange=binance&wait=1')).body as unknown as HubPositions;
  assert.deepEqual(fullSession.exchanges.map(e => e.id), ['binance']);
  assert.equal(fullSession.exchanges[0]!.accounts[0]!.id, 'default', '会话仍保留完整账户字段');
  assert.ok(fullSession.exchanges[0]!.accounts[0]!.revision, '会话仍保留 revision');
  assert.deepEqual(await get(ok, '/api/asset/positions?schemaVersion=2'), { status: 400, body: { code: 'invalid_version', message: '不支持的仓位版本' } });
  assert.deepEqual(await get(ok, '/api/asset/positions?schemaVersion=1&schemaVersion=1'), { status: 400, body: { code: 'invalid_version', message: '不支持的仓位版本' } });
  assert.deepEqual(await get(ok, '/api/asset/positions?exchange=gate'), { status: 400, body: { code: 'invalid_query', message: '不支持的交易所筛选参数' } });
  assert.deepEqual(await get(ok, '/api/asset/positions?exchange=binance&exchange=okx'), { status: 400, body: { code: 'invalid_query', message: '不支持的交易所筛选参数' } });
  assert.deepEqual(await get(ok, '/api/asset/positions?wait=2'), { status: 400, body: { code: 'invalid_query', message: 'wait 须为 0 或 1' } });
  assert.deepEqual(await get(ok, '/api/asset/positions?wait=0&wait=1'), { status: 400, body: { code: 'invalid_query', message: 'wait 须为 0 或 1' } });
  for (const query of ['?exchnage=binance', '?owner=x', '?waitMs=1000', '?exchange=binance&extra=1']) {
    assert.deepEqual(await get(ok, '/api/asset/positions' + query), { status: 400, body: { code: 'invalid_query', message: '不支持的仓位查询参数' } }, query);
  }
  for (const query of ['', '?market=oil', '?market=hynix', '?schemaVersion=1&market=hynix']) assert.equal((await get(ok, '/api/asset/fills' + query)).status, 200, query);
  for (const query of ['?market=anthropic', '?market=oil&market=hynix', '?schemaVersion=2', '?market=oil&owner=x', '?limit=1']) {
    assert.deepEqual(await get(ok, '/api/asset/fills' + query), { status: 400, body: { code: 'invalid_query', message: '不支持的成交查询参数' } }, query);
  }
  const hynix = (await get(ok, '/api/asset/fills?market=hynix')).body as unknown as HubFills;
  assert.equal(hynix.schemaVersion, 1);
  assert.deepEqual(await get(broken, '/api/asset/positions'), { status: 503, body: { code: 'unavailable', message: '仓位服务暂不可用，请稍后重试' } });
  assert.deepEqual(await get(broken, '/api/asset/fills?market=oil'), { status: 503, body: { code: 'unavailable', message: '成交服务暂不可用，请稍后重试' } });
  assert.equal((await get(none, '/api/asset/positions')).status, 404);
  assert.equal((await get(none, '/api/asset/fills')).status, 404);
  for (const text of texts) for (const secret of [KEY, SECRET]) assert.equal(text.includes(secret), false);
});

test('持仓无变更 5 秒轮询跳过无谓写盘，账本读缓存免疫瞬态持仓变更并在账本改写时立即失效', async t => {
  let qty = '1';
  const w = world(t, {
    sources: okxSources,
    positions: { cycle: null, read: async (_c, scope) => scope === 'SWAP' ? [position('CL-USDT-SWAP', 'long', qty, '张')] : [] },
  });
  await w.store.connect(okx);
  // 首轮持仓采样落盘并预热 dailyChanges 读缓存
  await w.store.positions({ wait: true });
  const probe = openAssetDb(w.file, { mode: 'snapshot' });
  try {
    const dv = () => Number(probe.prepare('PRAGMA data_version').get<{ data_version: number }>()?.data_version ?? -1);
    const firstDaily = await w.store.dailyChanges();
    const dvAfterFirst = dv();

    // 连续 3 次超过 5s TTL 的相同持仓重采：不递增 SQLite data_version，且 dailyChanges 100% 命中同一不可变缓存对象
    for (let i = 0; i < 3; i++) {
      w.clock.at += 5_500;
      await w.store.positions({ wait: true });
      assert.equal(dv(), dvAfterFirst, `第 ${i + 1} 次无变更持仓轮询不得触发 SQLite 写盘`);
      assert.equal(await w.store.dailyChanges(), firstDaily, '无变更轮询期间 dailyChanges 须命中读缓存');
    }

    // 持仓数量实际变化会写入 asset_position_snapshots（递增 data_version），但账本四表未变，dailyChanges 仍命中读缓存
    qty = '2';
    w.clock.at += 5_500;
    await w.store.positions({ wait: true });
    assert.notEqual(dv(), dvAfterFirst, '持仓发生真实变更必须落盘');
    assert.equal(await w.store.dailyChanges(), firstDaily, '仅持仓快照表变更不得冲毁账本读缓存');

    // 外部直接改写账本表（同字节长度改动）：必须立即失效读缓存并反映新值
    const ext = openAssetDb(w.file, { mode: 'service' });
    try {
      const row = ext.prepare('SELECT id, data FROM assets ORDER BY id LIMIT 1').get<{ id: string; data: string }>()!;
      const parsed = JSON.parse(row.data) as { value: number };
      parsed.value = (parsed.value || 100) + 1;
      ext.prepare('UPDATE assets SET data = ? WHERE id = ?').bind(JSON.stringify(parsed), row.id).run();
    } finally {
      ext.close();
    }
    const afterLedgerEdit = await w.store.dailyChanges();
    assert.notEqual(afterLedgerEdit, firstDaily, '账本表发生外部改写必须立即失效读缓存');
  } finally {
    probe.close();
  }
});
