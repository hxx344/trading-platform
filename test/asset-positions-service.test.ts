// Copied from project_aggregation modules/asset/tests/hub-positions.test.ts at 7745181. Changes follow the service
// (src/asset/positions-service.ts): no owner (the cross-owner read is left out, connections and settings have no owner
// column), the database is passed as a getter, and the credential opener is synchronous (vault.unseal). Every read is
// a fake reader; nothing connects to an exchange.
import test from 'node:test';
import assert from 'node:assert/strict';
import { openAssetDb } from '../src/asset/db.ts';
import { createPositionsService as positionsService, type PositionsServiceOptions } from '../src/asset/positions-service.ts';
import { createFillsService } from '../src/asset/fills-service.ts';
import { position, POSITIONS_FAILED, PositionsPermissionError } from '../src/asset/positions-values.ts';
import { HISTORY_OVERLAP } from '../src/asset/history-cache.ts';
import type { HubPositions, Position } from '../src/asset/positions-types.ts';
import type { Credentials } from '../src/asset/validation.ts';
import { CycleRetry } from '../src/asset/positions-cycle-readers.ts';

const credential: Credentials = { exchange: 'binance', apiKey: 'synthetic-key', apiSecret: 'synthetic-secret' };
const createPositionsService = (options: PositionsServiceOptions) => positionsService(options.read ? { permission: async () => {}, ...options } : options);
const at = Date.parse('2026-10-01T00:00:00.000Z');
const sample = [position('BTCUSDT', 'long', '1.000000000000000001', 'BTC')];
const flush = () => new Promise<void>(resolve => setImmediate(resolve));
const scope = (report: HubPositions, exchange = 'binance', account = 'default', id = 'um') => report.exchanges.find(item => item.id === exchange)!.accounts.find(item => item.id === account)!.scopes.find(item => item.id === id)!;
function deferred<T>() { let resolve!: (value: T) => void; const promise = new Promise<T>(done => { resolve = done; }); return { promise, resolve }; }
function fixture() {
  const database = openAssetDb(':memory:'); const credentials = new Map<string, unknown>(); let revision = 0;
  const save = async (_owner = 'owner', key = 'binance', value: unknown = credential) => {
    const encrypted = 'synthetic-encrypted-' + ++revision; credentials.set(encrypted, value);
    database.prepare('INSERT INTO connections(exchange,encrypted,updated_at) VALUES(?,?,?) ON CONFLICT(exchange) DO UPDATE SET encrypted=excluded.encrypted')
      .bind(key, encrypted, new Date(at).toISOString()).run();
  };
  const unseal = (value: string) => credentials.get(value);
  return { database, save, unseal };
}

test('the default position reader rechecks account permissions and positions on a warm ledger and a denied fill refresh invalidates its in-flight cycle', async t => {
  const f = fixture(); t.after(() => f.database.close());
  await f.save('owner', 'okx', { exchange: 'okx', apiKey: 'synthetic', apiSecret: 'synthetic', passphrase: 'synthetic' });
  let clock = at, heldRead = false;
  const waiting = deferred<void>(), arrived = deferred<void>(), calls: URL[] = [], symbol = 'CL-USDT-SWAP';
  const fetcher: typeof fetch = async input => {
    const url = new URL(String(input)); calls.push(url);
    if (url.pathname.endsWith('/config')) return Response.json({ code: '0', data: [{ perm: 'read_only' }] });
    if (url.pathname.endsWith('/positions')) return Response.json({ code: '0', data: url.searchParams.get('instType') === 'SWAP'
      ? (heldRead ? ['CL', 'BZ'] : ['CL']).map(base => ({ instType: 'SWAP', instId: base + '-USDT-SWAP', posId: base, pos: '1', posSide: 'net', mgnMode: 'cross' })) : [] });
    if (url.pathname.endsWith('/instruments')) {
      const instId = url.searchParams.get('instId')!;
      return Response.json({ code: '0', data: [{ instId, instType: 'SWAP', uly: instId.slice(0, -5), settleCcy: 'USDT', ctVal: '1', ctMult: '1', ctValCcy: instId.split('-')[0] }] });
    }
    if (url.pathname.endsWith('/bills-archive')) return Response.json({ code: '0', data: [] });
    assert.ok(url.pathname.endsWith('/fills-history'));
    if (heldRead) { arrived.resolve(); await waiting.promise; }
    const time = at - 2 * 86_400_000;
    return Response.json({ code: '0', data: time >= Number(url.searchParams.get('begin')) && time <= Number(url.searchParams.get('end') ?? Infinity)
      ? [{ instId: symbol, billId: '1', ts: String(time), side: 'buy', posSide: 'net', fillSz: '1', fillPx: '80', fillPnl: '0', fee: '-0.1', feeCcy: 'USDT' }] : [] });
  };
  const service = () => createPositionsService({ now: () => clock, fetcher });
  let positions = service(); t.after(() => positions.close());
  const read = () => positions.read(() => f.database, f.unseal);
  await read(); await positions.idle();
  assert.equal(scope(await read(), 'okx', 'default', 'SWAP').positions[0].cycle?.net, '-0.1');
  assert.ok(f.database.prepare('DELETE FROM asset_history_windows WHERE start=?').bind(at - 2 * 86_400_000).run());
  positions.close(); positions = service(); clock += 360_000; calls.length = 0;
  await read(); await positions.idle();
  assert.equal(scope(await read(), 'okx', 'default', 'SWAP').positions[0].cycle?.net, '-0.1');
  for (const path of ['/config', '/positions', '/fills-history', '/bills-archive']) assert.ok(calls.some(url => url.pathname.endsWith(path)), path);
  assert.deepEqual([...new Set(calls.filter(url => url.searchParams.has('begin')).map(url => Number(url.searchParams.get('begin'))))].sort(),
    [at - HISTORY_OVERLAP, at - 2 * 86_400_000].sort());
  const count = () => f.database.prepare('SELECT COUNT(*) AS count FROM asset_history_windows').get<{ count: number }>()!.count;
  assert.ok(count() > 0);
  clock += 360_000; heldRead = true;
  await read(); await arrived.promise;
  const fills = createFillsService({ now: () => clock, permission: async () => { throw new PositionsPermissionError(); } });
  try { await fills.read(() => f.database, f.unseal); await fills.idle(); assert.equal(count(), 0); }
  finally { fills.close(); waiting.resolve(); }
  await positions.idle();
  assert.equal(count(), 0, 'the old cycle cannot restore the revoked history after its HTTP response arrives');
  assert.equal(scope(await read(), 'okx', 'default', 'SWAP').positions[0].cycle?.net, null);
  assert.ok(!calls.some(url => url.pathname.endsWith('/fills-history') && url.searchParams.get('instId') === 'BZ-USDT-SWAP'),
    'the second held position belongs to the same pre-denial snapshot');
});

test('permission loss while an OKX snapshot is pending cancels its historical work and earlier queued reads', async t => {
  for (const pending of ['fills', 'positions'] as const) await t.test(pending, async () => {
    const f = fixture(); await f.save('owner', 'okx', { exchange: 'okx', apiKey: 'synthetic', apiSecret: 'synthetic', passphrase: 'synthetic' });
    const ready = deferred<void>(), release = deferred<void>(), paths: string[] = [];
    const fetcher: typeof fetch = async input => {
      const url = new URL(String(input)); paths.push(url.pathname);
      if (url.pathname.endsWith('/config')) return Response.json({ code: '0', data: [{ perm: 'read_only' }] });
      if (url.pathname.endsWith('/positions')) {
        const swap = url.searchParams.get('instType') === 'SWAP';
        if (swap) { ready.resolve(); await release.promise; }
        return Response.json({ code: '0', data: swap ? ['CL', 'BZ'].map(base => ({ instType: 'SWAP', instId: base + '-USDT-SWAP',
          posId: base, pos: '1', posSide: 'net', mgnMode: 'cross' })) : [] });
      }
      if (url.pathname.endsWith('/instruments')) {
        const instId = url.searchParams.get('instId')!;
        return Response.json({ code: '0', data: [{ instId, instType: 'SWAP', uly: instId.slice(0, -5), settleCcy: 'USDT', ctVal: '1', ctMult: '1', ctValCcy: instId.split('-')[0] }] });
      }
      return Response.json({ code: '0', data: [] });
    };
    const revoked: typeof fetch = async () => Response.json({ code: '0', data: [{ perm: 'trade,read_only' }] });
    const positions = createPositionsService({ now: () => at, fetcher: pending === 'positions' ? fetcher : revoked });
    const fills = createFillsService({ now: () => at, fetcher: pending === 'fills' ? fetcher : revoked });
    const db = () => f.database;
    try {
      if (pending === 'positions') await positions.read(db, f.unseal); else await fills.read(db, f.unseal, 'oil');
      await ready.promise;
      if (pending === 'positions') { await fills.read(db, f.unseal); await fills.idle(); }
      else {
        await fills.read(db, f.unseal, 'hynix'); // Shares an exchange queue with the pending oil snapshot.
        await positions.read(db, f.unseal); await positions.idle();
      }
      const permissions = paths.filter(path => path.endsWith('/config')).length;
      release.resolve(); await Promise.all([positions.idle(), fills.idle()]);
      assert.equal(paths.filter(path => path.endsWith('/config')).length, permissions, 'work queued before the denial cannot acquire a new generation');
      assert.ok(!paths.some(path => path.endsWith('/fills-history') || path.endsWith('/bills-archive')));
      for (const table of ['asset_history_windows', 'fill_cache']) assert.equal(f.database.prepare('SELECT COUNT(*) AS n FROM ' + table).get<{ n: number }>()!.n, 0);
    } finally { release.resolve(); positions.close(); fills.close(); f.database.close(); }
  });
});

test('Asset catalog includes every positions exchange before setup and never exposes credentials', async t => {
  const f = fixture(); t.after(() => f.database.close());
  await f.save('owner', 'gate', { exchange: 'gate', apiKey: 'gate-asset-key', apiSecret: 'gate-asset-secret' });
  const service = createPositionsService({ read: async () => assert.fail('unconfigured must not read') });
  const report = await service.read(() => f.database, () => assert.fail('asset-only Gate and unconfigured accounts must not decrypt'));
  assert.deepEqual(report.exchanges.map(item => item.id), ['binance', 'bybit', 'okx', 'aster', 'variational', 'rh-lighter', 'hyperliquid']);
  for (const exchange of report.exchanges) for (const account of exchange.accounts) {
    assert.equal(account.configured, false); assert.equal(account.revision, null);
    for (const item of account.scopes) { assert.equal(item.status, 'unconfigured'); assert.equal(item.fetchedAt, null); assert.deepEqual(item.positions, []); }
  }
});

test('资产库无法写入时两个只读入口仍共用五秒内的持仓，写锁失败只试一次', async t => {
  const f = fixture(); t.after(() => f.database.close());
  await f.save('owner', 'okx', { exchange: 'okx', apiKey: 'fixture', apiSecret: 'fixture', passphrase: 'fixture' });
  const prepare = f.database.prepare; let writes = 0, extraReads = 0, clock = at;
  f.database.prepare = sql => {
    if (sql.startsWith('INSERT INTO asset_position_snapshots')) { writes++; throw new Error('SQLite busy'); }
    return prepare(sql);
  };
  const db = () => f.database;
  const positions = createPositionsService({ now: () => clock, read: async () => sample });
  const fills = createFillsService({ now: () => clock, permission: async () => {}, read: async () => { extraReads++; return []; }, fills: async () => [] });
  try {
    await positions.read(db, f.unseal); await positions.idle();
    assert.equal(writes, 1);
    await fills.read(db, f.unseal, 'oil'); await fills.idle();
    assert.equal(extraReads, 0);
    const swap = (await fills.read(db, f.unseal, 'oil')).exchanges.find(e => e.id === 'okx')!.accounts[0].scopes.find(item => item.id === 'SWAP')!;
    assert.equal(swap.status, 'live'); assert.equal(swap.fetchedAt, new Date(at).toISOString());
    clock += 5_000;
    await fills.read(db, f.unseal, 'hynix'); await fills.idle();
    assert.equal(extraReads, 1); assert.equal(writes, 2);
  } finally { positions.close(); fills.close(); }
});

test('拒权清理遇到库写锁时，重新核验后仍须跳过拒权前落盘的合约样本', async t => {
  const f = fixture(); t.after(() => f.database.close()); await f.save();
  const db = () => f.database;
  const prepare = f.database.prepare;
  const storedAt = () => prepare("SELECT started_at FROM asset_position_snapshots WHERE scope='um'").get<{ started_at: number }>()?.started_at;
  let clock = at, futuresReads = 0;
  const reader = () => createPositionsService({ now: () => clock, cycle: null, read: async (_c, id) => id === 'um'
    ? [position('BTCUSDT', 'long', String(++futuresReads), 'BTC')] : [] });
  const first = reader();
  try { await first.refreshForSnapshot(db, f.unseal); }
  finally { first.close(); }
  assert.equal(storedAt(), at);

  f.database.prepare = sql => {
    if (sql.startsWith('DELETE FROM asset_position_snapshots')) throw new Error('SQLite busy');
    return prepare(sql);
  };
  clock += 1_000;
  const denied = createPositionsService({ now: () => clock, read: async () => assert.fail('permission required'),
    permission: async () => { throw new PositionsPermissionError(); } });
  try { await denied.refreshForSnapshot(db, f.unseal); }
  finally { denied.close(); }
  assert.equal(storedAt(), at, 'the busy database retained the pre-denial sample');

  clock += 1_000;
  const renewed = reader();
  try {
    await renewed.refreshForSnapshot(db, f.unseal);
    const latest = renewed.peek(f.database).find(item => item.scope === 'um')!;
    assert.deepEqual([latest.status, latest.fetchedAt, latest.positions[0].quantity], ['live', new Date(clock).toISOString(), '2']);
    assert.equal(storedAt(), clock);
  } finally { renewed.close(); }
});

test('Hyperliquid cache preserves an observation when the venue repeats or rolls back its time', async t => {
  const f = fixture(); t.after(() => f.database.close());
  await f.save('owner', 'hyperliquid', { exchange: 'hyperliquid', walletAddress: '0x00000000000000000000000000000000000000ab' });
  let clock = at, sourceAt = at - 10_000, held = true;
  const service = createPositionsService({ now: () => clock, fetcher: async (_url, init) => {
    const { type, dex } = JSON.parse(String(init?.body));
    if (type === 'perpDexs') return Response.json([null, { name: 'xyz' }, { name: 'io' }]);
    if (type === 'meta') return Response.json({ collateralToken: 0 });
    const assetPositions = held && dex === 'xyz' ? [{ type: 'oneWay', position: { coin: 'xyz:ANT', szi: '-1', unrealizedPnl: '8' } }] : [];
    return Response.json({ time: sourceAt, assetPositions });
  } });
  t.after(() => service.close());
  const refresh = async () => {
    await service.refreshForSnapshot(() => f.database, f.unseal);
    return service.peek(f.database).find(item => item.scope === 'xyz')!;
  };
  const first = await refresh();
  assert.deepEqual([first.status, first.fetchedAt, first.positions[0].symbol], ['live', new Date(sourceAt).toISOString(), 'xyz:ANT']);
  clock += 30_000; held = false;
  assert.deepEqual(await refresh(), first, 'same venue timestamp must be idempotent');
  clock += 30_000; sourceAt -= 1000;
  assert.deepEqual(await refresh(), { ...first, status: 'stale' }, 'older empty response cannot replace a newer held position');
  clock += 30_000; sourceAt = clock;
  const fresh = await refresh();
  assert.deepEqual([fresh.status, fresh.fetchedAt, fresh.positions], ['live', new Date(sourceAt).toISOString(), []]);
});

test('GET returns loading promptly, single-flights within TTL and marks only successful empty results live', async t => {
  const f = fixture(); t.after(() => f.database.close()); await f.save();
  const pending = deferred<Position[]>(); let reads = 0; let clock = at;
  const service = createPositionsService({ now: () => clock, read: async () => { reads++; return pending.promise; } });
  const initial = await service.read(() => f.database, f.unseal);
  assert.equal(scope(initial).status, 'loading'); assert.equal(scope(initial).refreshing, true); assert.equal(scope(initial).fetchedAt, null);
  assert.equal(scope(initial, 'binance', 'default', 'options').status, 'loading');
  await flush(); await service.read(() => f.database, f.unseal); assert.equal(reads, 3, 'remaining Binance scopes wait for the global cap');
  pending.resolve([]); await service.idle(); assert.equal(reads, 5);
  const result = await service.read(() => f.database, f.unseal);
  assert.equal(scope(result).status, 'live'); assert.deepEqual(scope(result).positions, []); assert.equal(scope(result).fetchedAt, new Date(at).toISOString());
  assert.equal(scope(result, 'binance', 'default', 'options').status, 'live');
  clock += 4_999; await service.read(() => f.database, f.unseal); assert.equal(reads, 5);
  assert.equal(JSON.stringify(result).includes('synthetic-secret'), false);
});

test('OKX 持仓读取超时后再收到权限拒绝仍撤销缓存世代且无未捕获拒绝', async t => {
  const f = fixture(); t.after(() => f.database.close());
  await f.save('owner', 'okx', { exchange: 'okx', apiKey: 'synthetic', apiSecret: 'synthetic', passphrase: 'synthetic' });
  let clock = at;
  const fills = createFillsService({ now: () => clock, permission: async () => {}, read: async () => [], fills: async () => [] });
  await fills.read(() => f.database, f.unseal); await fills.idle(); fills.close();
  const cacheCount = () => f.database.prepare("SELECT COUNT(*) AS count FROM fill_cache WHERE account = 'okx'").get<{ count: number }>()!.count;
  assert.equal(cacheCount(), 1);

  let unhandled = 0;
  const onUnhandled = () => { unhandled++; };
  process.on('unhandledRejection', onUnhandled);
  t.after(() => process.off('unhandledRejection', onUnhandled));

  const entered = deferred<void>(), waiting = deferred<void>();
  const service = createPositionsService({
    now: () => clock,
    deadline: 15,
    read: async () => { entered.resolve(); await waiting.promise; throw new PositionsPermissionError(); },
  });
  t.after(() => service.close());
  await service.read(() => f.database, f.unseal);
  await entered.promise;
  await service.idle();
  waiting.resolve();
  await flush();
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(cacheCount(), 0);
  assert.equal(unhandled, 0);
});

test('本地时钟回拨后持仓与每日快照撤下实时标记，合并刷新后恢复', async t => {
  const f = fixture(); t.after(() => f.database.close()); await f.save();
  let clock = at, reads = 0;
  const waiting = deferred<Position[]>();
  const service = createPositionsService({ now: () => clock, read: async () => {
    reads++;
    return clock === at ? sample : waiting.promise;
  } });
  t.after(() => service.close());
  const read = async () => scope(await service.read(() => f.database, f.unseal));
  await read(); await service.idle();
  const before = reads;
  const previous = await read();
  assert.equal(previous.status, 'live');
  clock -= 3_600_000;
  const daily = service.peek(f.database).find(item => item.scope === 'um')!;
  assert.equal(daily.status, 'stale');
  assert.equal(reads, before);
  for (let i = 0; i < 2; i++) {
    const cached = await read();
    assert.equal(cached.status, 'stale');
    assert.equal(cached.fetchedAt, previous.fetchedAt);
    assert.equal(cached.refreshing, true);
  }
  waiting.resolve([]); await service.idle();
  const fresh = await read();
  assert.equal(fresh.status, 'live');
  assert.equal(fresh.fetchedAt, new Date(clock).toISOString());
  assert.deepEqual(fresh.positions, []);
  assert.equal(reads, before * 2);
});

test('TTL refresh keeps a full snapshot, 90s aging marks stale, and failed refresh preserves data and original fetch time', async t => {
  const f = fixture(); t.after(() => f.database.close()); await f.save(); let clock = at; let fail = false;
  const wait = deferred<Position[]>(); let mode = 'success';
  const service = createPositionsService({ now: () => clock, read: async () => {
    if (fail) throw new Error('PRIVATE provider signature and synthetic-secret');
    if (mode === 'wait') return wait.promise;
    return sample;
  } });
  await service.read(() => f.database, f.unseal); await service.idle();
  clock += 30_000; mode = 'wait';
  const refreshing = await service.read(() => f.database, f.unseal);
  assert.equal(scope(refreshing).status, 'live'); assert.equal(scope(refreshing).refreshing, true); assert.deepEqual(scope(refreshing).positions, sample);
  clock += 60_000; const stale = await service.read(() => f.database, f.unseal); assert.equal(scope(stale).status, 'stale');
  wait.resolve(sample); await service.idle();
  const fetchedAt = scope(await service.read(() => f.database, f.unseal)).fetchedAt;
  fail = true; clock += 30_000; await service.read(() => f.database, f.unseal); await service.idle();
  const failure = await service.read(() => f.database, f.unseal);
  assert.equal(scope(failure).status, 'error'); assert.equal(scope(failure).fetchedAt, fetchedAt); assert.deepEqual(scope(failure).positions, sample);
  assert.equal(JSON.stringify(failure).includes('PRIVATE'), false); assert.equal(JSON.stringify(failure).includes('synthetic-secret'), false);
});

test('credential replacement clears cached holdings immediately and rejects earlier in-flight completion', async t => {
  const f = fixture(); t.after(() => f.database.close()); await f.save();
  const old = deferred<Position[]>(); const replacement = deferred<Position[]>(); const started: string[] = [];
  const service = createPositionsService({ read: async credentials => {
    assert.ok('apiKey' in credentials); started.push(credentials.apiKey);
    return credentials.apiKey === 'synthetic-key' ? old.promise : replacement.promise;
  } });
  const initial = await service.read(() => f.database, f.unseal); await flush();
  await f.save('owner', 'binance', { ...credential, apiKey: 'replacement-key' });
  const changed = await service.read(() => f.database, f.unseal);
  assert.notEqual(changed.exchanges[0].accounts[0].revision, initial.exchanges[0].accounts[0].revision);
  assert.equal(scope(changed).status, 'loading'); assert.deepEqual(scope(changed).positions, []);
  old.resolve(sample); await flush(); assert.ok(started.includes('replacement-key'));
  const stillLoading = await service.read(() => f.database, f.unseal); assert.deepEqual(scope(stillLoading).positions, []);
  replacement.resolve([]); await service.idle(); assert.equal(scope(await service.read(() => f.database, f.unseal)).status, 'live');
  assert.deepEqual(scope(await service.read(() => f.database, f.unseal)).positions, []);
});

test('disconnect cannot expose old holdings, including late refresh results', async t => {
  const f = fixture(); t.after(() => f.database.close()); await f.save(); const pending = deferred<Position[]>();
  const service = createPositionsService({ read: async () => pending.promise });
  await service.read(() => f.database, f.unseal); await flush();
  f.database.prepare('DELETE FROM connections').run();
  const disconnected = await service.read(() => f.database, f.unseal);
  for (const item of disconnected.exchanges[0].accounts[0].scopes) { assert.equal(item.status, 'unconfigured'); assert.deepEqual(item.positions, []); }
  pending.resolve(sample); await flush();
  assert.deepEqual(scope(await service.read(() => f.database, f.unseal)).positions, []);
});

test('Aster account directory comes from Asset saved accounts, including disconnected names and legacy default', async t => {
  const f = fixture(); t.after(() => f.database.close());
  const aster: Credentials = { exchange: 'aster', privateKey: '0'.repeat(63) + '1', walletAddress: '0x' + '1'.repeat(40), includeSpot: false };
  const id = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'; const disconnected = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
  await f.save('owner', 'aster', aster); await f.save('owner', 'aster:' + id, aster);
  await f.database.prepare('INSERT INTO settings(key,value) VALUES(?,?)').bind('aster-accounts', JSON.stringify([{ id, name: '策略二' }, { id: disconnected, name: '已断开策略' }])).run();
  const service = createPositionsService({ read: async () => sample });
  const result = await service.read(() => f.database, f.unseal);
  const accounts = result.exchanges.find(item => item.id === 'aster')!.accounts;
  assert.deepEqual(accounts.map(item => item.name), ['策略二', '已断开策略', '默认账号']);
  assert.equal(accounts[1].configured, false); assert.equal(accounts[0].configured, true); assert.equal(accounts[2].configured, true);
  await service.idle();
});

test('global refresh concurrency is bounded and a timed-out provider cannot overwrite a later snapshot', async t => {
  const f = fixture(); t.after(() => f.database.close()); await f.save();
  let active = 0, maximum = 0, clock = at; const pending = deferred<Position[]>(); let phase = 0;
  const service = createPositionsService({ now: () => clock, deadline: 15, concurrency: 2, read: async (_c, _scope, signal) => {
    active++; maximum = Math.max(maximum, active); signal.addEventListener('abort', () => { active--; }, { once: true });
    if (phase === 0) return pending.promise;
    active--; return [];
  } });
  await service.read(() => f.database, f.unseal); await service.idle(); assert.equal(maximum, 2);
  const failed = await service.read(() => f.database, f.unseal); assert.equal(scope(failed).status, 'error'); assert.equal(scope(failed).fetchedAt, null);
  phase = 1; clock += 30_000; await service.read(() => f.database, f.unseal); await service.idle();
  pending.resolve(sample); await flush();
  assert.deepEqual(scope(await service.read(() => f.database, f.unseal)).positions, []);
});

test('vault decryption failures are sanitized and never become successful empty positions', async t => {
  const f = fixture(); t.after(() => f.database.close()); await f.save();
  const service = createPositionsService({ read: async () => assert.fail('cannot read after failed decrypt') });
  await service.read(() => f.database, () => { throw new Error('PRIVATE encrypted content'); }); await service.idle();
  const result = await service.read(() => f.database, f.unseal);
  assert.equal(scope(result).status, 'error'); assert.equal(scope(result).fetchedAt, null); assert.equal(JSON.stringify(result).includes('PRIVATE'), false);
});

test('Binance hides and stops polling the account mode that fails while the other mode reads, and restores it on failure', async t => {
  const ids = (report: HubPositions) => report.exchanges.find(item => item.id === 'binance')!.accounts[0].scopes.map(item => item.id);
  for (const [working, restricted] of [[['pm-um', 'pm-cm'], ['um', 'cm']], [['um', 'cm'], ['pm-um', 'pm-cm']]]) {
    const f = fixture(); t.after(() => f.database.close()); await f.save(); let clock = at; let broken = false; const reads: string[] = [];
    const service = createPositionsService({ now: () => clock, read: async (_c, id) => {
      reads.push(id);
      if (restricted.includes(id) || broken) throw new Error(POSITIONS_FAILED);
      return id === working[0] ? sample : [];
    } });
    const first = await service.read(() => f.database, f.unseal); await service.idle();
    assert.deepEqual(ids(first), ['um', 'pm-um', 'cm', 'pm-cm', 'options']);
    const settled = await service.read(() => f.database, f.unseal);
    assert.deepEqual(ids(settled), ids(first).filter(id => !restricted.includes(id)));
    assert.equal(scope(settled, 'binance', 'default', working[0]).positions.length, 1);
    clock += 30_000; reads.length = 0; await service.read(() => f.database, f.unseal); await service.idle();
    assert.deepEqual(reads.sort(), [...working, 'options'].sort(), 'options are polled with either account mode');
    broken = true; clock += 30_000; await service.read(() => f.database, f.unseal); await service.idle();
    const failed = await service.read(() => f.database, f.unseal);
    assert.deepEqual(ids(failed), ['um', 'pm-um', 'cm', 'pm-cm', 'options']);
    for (const id of working) assert.equal(scope(failed, 'binance', 'default', id).status, 'error');
    await service.idle(); assert.ok(restricted.every(id => reads.includes(id)), 'restored mode is polled again');
  }
});

test('exchange scopes refresh every 5 s, Variational and Lighter RH every 30 s', async t => {
  const f = fixture(); t.after(() => f.database.close()); let clock = at; const reads: string[] = [];
  await f.save('owner', 'variational', { exchange: 'variational', vrToken: 'synthetic-token' });
  await f.save('owner', 'rh-lighter', { exchange: 'rh-lighter', walletAddress: '0x' + '1'.repeat(40) });
  await f.save('owner', 'okx', { exchange: 'okx', apiKey: 'synthetic-key', apiSecret: 'synthetic-secret', passphrase: 'synthetic' });
  const service = createPositionsService({ now: () => clock, read: async (c, id) => { reads.push(c.exchange + ':' + id); return []; } });
  const cycle = async (ms: number) => { clock += ms; reads.length = 0; await service.read(() => f.database, f.unseal); await service.idle(); return [...new Set(reads.map(item => item.split(':')[0]))].sort(); };
  assert.deepEqual(await cycle(0), ['okx', 'rh-lighter', 'variational']);
  assert.deepEqual(await cycle(4_999), []);
  assert.deepEqual(await cycle(1), ['okx']);
  assert.deepEqual(await cycle(25_000), ['okx', 'rh-lighter', 'variational']);
});

for (const delayed of [false, true]) {
  test(`持仓不变也不得沿用未来的周期金额，迟到回包=${delayed}`, async t => {
    const f = fixture(); t.after(() => f.database.close()); await f.save();
    let clock = at;
    const started = deferred<void>(), release = deferred<void>();
    const held = [{ ...position('BTCUSDT', 'long', '2', 'BTC'), pnlCurrency: 'USDT' }];
    const service = createPositionsService({ now: () => clock, read: async (_c, id) => id === 'um' ? held : [], cycle: async (_c, _scope, request) => {
      const old = request.snapshotAt === at;
      if (old && delayed) { started.resolve(); await release.promise; }
      return { status: 'complete', since: new Date(at - 7_200_000).toISOString(), closedQuantity: '1', closePrice: '100',
        realizedPnl: '1', fees: '0', funding: old ? '7' : '2', net: old ? '8' : '3', currency: 'USDT', note: null, updatedAt: new Date(request.snapshotAt).toISOString() };
    } });
    t.after(() => { release.resolve(); service.close(); });
    const read = async () => scope(await service.read(() => f.database, f.unseal)).positions[0]?.cycle;
    const daily = () => service.peek(f.database).find(item => item.scope === 'um')?.positions[0]?.cycle;
    await service.read(() => f.database, f.unseal, { wait: true });
    if (delayed) await started.promise;
    else { await service.idle(); assert.equal((await read())?.net, '8'); }
    clock -= 3_600_000;
    assert.notEqual(daily()?.net, '8');
    assert.notEqual((await read())?.net, '8');
    release.resolve(); await service.idle();
    assert.equal((await read())?.net, '3');
    assert.equal(daily()?.net, '3');
  });
}

test('cycle summaries load in the background, stay cached by side and quantity, and retry after failures', async t => {
  const f = fixture(); t.after(() => f.database.close()); await f.save(); let clock = at;
  let held = [{ ...position('BTCUSDT', 'long', '2', 'BTC'), pnlCurrency: 'USDT' }];
  const requests: { scope: string; quantity: string; snapshotAt: number }[] = []; let outcome: 'ok' | 'retry' | 'throw' = 'ok';
  const done = (quantity: string) => ({ status: 'complete' as const, since: new Date(at - 3_600_000).toISOString(), closedQuantity: quantity, closePrice: '100',
    realizedPnl: '1', fees: '-0.1', funding: '0', net: '0.9', currency: 'USDT', note: null, updatedAt: new Date(clock).toISOString() });
  const service = createPositionsService({ now: () => clock, read: async () => held, cycle: async (_c, scope, request) => {
    requests.push({ scope, quantity: request.position.quantity, snapshotAt: request.snapshotAt });
    if (outcome === 'retry') throw new CycleRetry();
    if (outcome === 'throw') throw new Error('PRIVATE timeout');
    return done(request.position.quantity);
  } });
  const cycleOf = (report: HubPositions, id = 'um') => scope(report, 'binance', 'default', id).positions[0]?.cycle;
  await service.read(() => f.database, f.unseal); await service.idle();
  assert.deepEqual(requests.map(item => item.scope).sort(), ['pm-um', 'um'], 'only linear scopes with fill history are summarized');
  assert.equal(requests[0].snapshotAt, at);
  const first = await service.read(() => f.database, f.unseal);
  assert.equal(cycleOf(first)?.status, 'complete'); assert.equal(cycleOf(first)?.net, '0.9');
  assert.equal(cycleOf(first, 'cm'), undefined, 'unsupported scopes carry no cycle field');
  clock += 10_000; requests.length = 0; await service.read(() => f.database, f.unseal); await service.idle();
  assert.equal(requests.length, 0, 'unchanged positions reuse the summary');
  held = [{ ...held[0], quantity: '1' }]; clock += 10_000; await service.read(() => f.database, f.unseal); await service.idle();
  assert.equal(requests.length, 0, 'a quantity change waits for the minimum age');
  assert.equal(cycleOf(await service.read(() => f.database, f.unseal))?.closedQuantity, '2', 'the older same-side summary stays visible');
  clock += 10_000; await service.read(() => f.database, f.unseal); await service.idle();
  assert.deepEqual(requests.map(item => item.quantity), ['1', '1']);
  held = [{ ...held[0], entryPrice: '101' }]; requests.length = 0; clock += 30_000; await service.read(() => f.database, f.unseal); await service.idle();
  assert.equal(requests.length, 2, 'a same-size reopen at a new entry price is summarized again');
  held = [{ ...held[0], id: 'flipped', side: 'short' }]; outcome = 'retry'; requests.length = 0; clock += 5_000;
  await service.read(() => f.database, f.unseal); await service.idle();
  assert.equal(requests.length, 2); assert.equal(cycleOf(await service.read(() => f.database, f.unseal))?.status, 'loading');
  outcome = 'throw'; clock += 5_000; await service.read(() => f.database, f.unseal); await service.idle();
  const failed = cycleOf(await service.read(() => f.database, f.unseal));
  assert.equal(failed?.status, 'unavailable'); assert.equal(JSON.stringify(failed).includes('PRIVATE'), false);
  outcome = 'ok'; requests.length = 0; clock += 30_000; await service.read(() => f.database, f.unseal); await service.idle();
  assert.equal(requests.length, 0, 'failures retry after a minute');
  clock += 30_000; await service.read(() => f.database, f.unseal); await service.idle();
  assert.equal(cycleOf(await service.read(() => f.database, f.unseal))?.status, 'complete');
});

test('peek returns cached holdings for snapshots without reading, and drops replaced credentials', async t => {
  const f = fixture(); t.after(() => f.database.close()); await f.save(); let clock = at; let reads = 0;
  const service = createPositionsService({ now: () => clock, read: async () => { reads++; return sample; } });
  const cold = service.peek(f.database);
  assert.ok(cold.length && cold.every(item => item.status === 'stale' && item.positions.length === 0), 'unread configured scopes remain unknown');
  await service.read(() => f.database, f.unseal); await service.idle();
  const before = reads, live = await service.peek(f.database);
  const um = live.find(item => item.scope === 'um')!;
  assert.equal(um.status, 'live'); assert.equal(um.exchange, 'binance'); assert.equal(um.fetchedAt, new Date(at).toISOString());
  assert.deepEqual(um.positions.map(item => [item.symbol, item.quantity, item.cycle]), [['BTCUSDT', '1.000000000000000001', null]]);
  assert.equal(live.find(item => item.scope === 'options')?.status, 'live');
  clock += 90_000; assert.equal((await service.peek(f.database)).find(item => item.scope === 'um')!.status, 'stale');
  assert.equal(reads, before, 'peek never starts a read');
  await f.save();
  assert.ok(service.peek(f.database).every(item => item.status === 'stale' && item.positions.length === 0 && item.generation !== um.generation), 'replaced credentials invalidate cached holdings');
  assert.equal(JSON.stringify(live).includes('synthetic'), false);
});

test('同轮币安拒权后，已完成的期权采样须重新读取才能进入每日归因', async t => {
  const f = fixture(); t.after(() => f.database.close()); await f.save();
  const firstFutures = deferred<Response>(), nextOptions = deferred<Response>();
  let clock = at, enabledWriting = false, recovering = false;
  const option = (unrealizedPNL: string) => Response.json([{ symbol: 'BTC-261225-70000-C', quantity: '-1', side: 'SHORT', quoteAsset: 'USDT', unrealizedPNL }]);
  const fetcher: typeof fetch = async input => {
    const path = new URL(String(input)).pathname;
    if (path.endsWith('/apiRestrictions')) return Response.json({ enableReading: true, enableWithdrawals: false, enableInternalTransfer: false,
      enableMargin: false, enableFutures: false, permitsUniversalTransfer: false, enableVanillaOptions: enabledWriting, enableSpotAndMarginTrading: false });
    if (path === '/fapi/v3/positionRisk' && !recovering) return firstFutures.promise;
    if (path === '/eapi/v1/position') return recovering ? nextOptions.promise : option('12');
    assert.ok(path.endsWith('/positionRisk'), path);
    return Response.json([]);
  };
  const service = createPositionsService({ now: () => clock, fetcher });
  const read = () => service.read(() => f.database, f.unseal);
  const options = () => service.peek(f.database).find(item => item.scope === 'options')!;
  try {
    await read(); await flush();
    assert.deepEqual([options().status, options().positions[0]?.unrealizedPnl], ['live', '12']);
    enabledWriting = true;
    firstFutures.resolve(Response.json({ code: -2015 }, { status: 401 }));
    await service.idle();
    assert.equal(options().status, 'stale');
    assert.deepEqual(options().positions, []);
    assert.deepEqual(scope(await read(), 'binance', 'default', 'options').positions, []);

    enabledWriting = false; recovering = true; clock += 5000;
    await read(); await flush();
    assert.equal(scope(await read()).status, 'live');
    assert.equal(options().status, 'stale', 'renewed permissions cannot validate the previous sample');
    assert.deepEqual(scope(await read(), 'binance', 'default', 'options').positions, []);
    nextOptions.resolve(option('18'));
    await service.idle();
    assert.deepEqual([options().status, options().positions[0]?.unrealizedPnl], ['live', '18']);
  } finally {
    firstFutures.resolve(Response.json([])); nextOptions.resolve(Response.json([]));
    service.close(); await service.idle();
  }
});

test('peek keeps a cycle summary only while it matches the held size and entry, and digests the credential', async t => {
  const f = fixture(); t.after(() => f.database.close()); await f.save(); let clock = at;
  let held = [{ ...position('CLUSDT', 'long', '2', 'CL'), pnlCurrency: 'USDT' }];
  const service = createPositionsService({ now: () => clock, read: async () => held, cycle: async (_c, _scope, request) => ({ status: 'complete' as const,
    since: new Date(at - 3_600_000).toISOString(), closedQuantity: '0', closePrice: null, realizedPnl: '0', fees: '0', funding: '0', net: '0', currency: 'USDT', note: null,
    updatedAt: new Date(clock).toISOString(), ...(request.position.quantity === '1' ? { net: '50' } : {}) }) });
  const um = async () => (await service.peek(f.database)).find(item => item.scope === 'um')!;
  await service.read(() => f.database, f.unseal); await service.idle();
  const first = await um();
  assert.equal(first.positions[0].cycle?.net, '0');
  assert.match(first.generation, /^[a-f0-9]{16}$/);
  assert.equal(JSON.stringify(first).includes('synthetic-encrypted'), false, 'the credential blob is not stored');
  held = [{ ...held[0], quantity: '1' }]; clock += 10_000; await service.read(() => f.database, f.unseal); await service.idle();
  const reduced = await um();
  assert.equal(reduced.positions[0].quantity, '1');
  assert.equal(reduced.positions[0].cycle?.status, 'loading', 'the old summary does not describe the reduced position');
  assert.equal(reduced.positions[0].cycle?.net, null);
  assert.equal(scope(await service.read(() => f.database, f.unseal)).positions[0].cycle?.net, '0', 'the live view still shows the older summary');
  await f.save(); await service.read(() => f.database, f.unseal); await service.idle();
  assert.notEqual((await um()).generation, first.generation, 'a replaced credential changes the generation');
});

test('冷启动的慢币安期权不会把其他交易所的持仓挤出十二秒快照窗口', async t => {
  for (const eapiMs of [0, 10_000]) await t.test(`EAPI ${eapiMs} ms`, async t => {
    t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: at });
    const f = fixture();
    await f.save();
    await f.save('owner', 'okx', { exchange: 'okx', apiKey: 'fixture', apiSecret: 'fixture', passphrase: 'fixture' });
    const elapsed = () => Date.now() - at;
    const times = new Map<string, { start: number; end?: number }>();
    let active = 0, peak = 0, calls = 0;
    const service = createPositionsService({ ttl: 60_000, read: async (account, id, signal) => {
      const key = account.exchange + '/' + id;
      calls++;
      const timing: { start: number; end?: number } = { start: elapsed() };
      times.set(key, timing);
      peak = Math.max(peak, ++active);
      const delay = id === 'um' || id === 'pm-um' ? 10_000 : id === 'options' ? eapiMs : id === 'SWAP' ? 3_000 : 0;
      if (delay) await new Promise<void>(resolve => setTimeout(resolve, delay));
      active--; timing.end = elapsed();
      signal.throwIfAborted();
      return id === 'SWAP' || id === 'options' ? sample : [];
    } });
    const db = () => f.database;
    try {
      const daily = service.refreshForSnapshot(db, f.unseal).then(() => ({ at: elapsed(), scopes: service.peek(f.database) }));
      const all = service.read(db, f.unseal, { wait: true });
      const filtered = service.read(db, f.unseal, { exchange: 'okx', wait: true });
      const ac = new AbortController();
      const leaving = service.read(db, f.unseal, { wait: true, signal: ac.signal });
      await flush(); ac.abort(); await leaving;
      for (let second = 1; second <= 13; second++) { t.mock.timers.tick(1_000); await flush(); }
      const [capture, full, okx] = await Promise.all([daily, all, filtered]);
      t.diagnostic('入队 0 ms，截止 12000 ms，各范围的开始/结束与实际返回 ' + JSON.stringify({
        reads: Object.fromEntries(times), daily: capture.at, all: Date.parse(full.generatedAt) - at, okx: Date.parse(okx.generatedAt) - at,
      }));
      assert.equal(peak, 3);
      assert.equal(calls, 7, '每日采样、全部与单所等待者共用每个范围的首次读取');
      assert.equal(times.size, 7);
      assert.ok(capture.at <= 12_000 && Date.parse(full.generatedAt) - at <= 12_000);
      const fast = times.get('okx/SWAP')!;
      assert.ok(fast.end! <= 12_000, 'OKX 读取在共同截止前完成，实际 ' + fast.end);
      const fetchedAt = new Date(at + fast.end!).toISOString();
      const saved = capture.scopes.find(item => item.exchange === 'okx' && item.scope === 'SWAP')!;
      assert.deepEqual([saved.status, saved.fetchedAt, saved.positions[0]?.quantity], ['live', fetchedAt, sample[0]!.quantity]);
      for (const report of [full, okx]) {
        const swap = scope(report, 'okx', 'default', 'SWAP');
        assert.deepEqual([swap.status, swap.fetchedAt, swap.positions[0]?.quantity], ['live', fetchedAt, sample[0]!.quantity]);
      }
      if (times.get('binance/options')!.end! > capture.at) {
        const absent = capture.scopes.find(item => item.scope === 'options')!;
        assert.deepEqual([absent.status, absent.fetchedAt, absent.positions], ['stale', '', []]);
        const loading = scope(full, 'binance', 'default', 'options');
        assert.deepEqual([loading.status, loading.fetchedAt, loading.refreshing], ['loading', null, true]);
        assert.equal(capture.at, 12_000);
        assert.equal(Date.parse(full.generatedAt) - at, 12_000);
      }
      const late = await service.read(db, f.unseal, { exchange: 'binance', wait: true });
      assert.deepEqual(scope(late, 'binance', 'default', 'options').positions[0]?.quantity, sample[0]!.quantity);
    } finally { service.close(); f.database.close(); }
  });
});

test('单交易所过滤不触发也不驱逐其他已配置交易所缓存，wait=true 冷启动一次拿到最新持仓且不因超 TTL 重刷', async t => {
  const f = fixture(); t.after(() => f.database.close());
  await f.save('owner', 'binance', credential);
  await f.save('owner', 'okx', { exchange: 'okx', apiKey: 'okx-key', apiSecret: 'okx-sec', passphrase: 'okx-p' });
  let clock = at;
  const calls: string[] = [];
  const service = createPositionsService({
    now: () => clock,
    ttl: 5_000,
    cycle: null,
    read: async (c, id) => {
      calls.push(`${c.exchange}:${id}`);
      if (c.exchange === 'okx') return id === 'SWAP' ? [position('ETH-USDT-SWAP', 'long', '2', 'ETH')] : [];
      // 模拟 Binance 为 Portfolio Margin：classic 失败，pm-um 与 options 成功，且耗时 6s (> ttl 5s)
      if (id === 'um' || id === 'cm') throw new Error(POSITIONS_FAILED);
      clock += 6_000;
      if (id === 'pm-um') return [position('BTCUSDT', 'short', '1.85', 'BTC')];
      if (id === 'options') return [position('BTC-261211-52000-C', 'short', '1', 'BTC')];
      return [];
    },
  });
  t.after(async () => { service.close(); await service.idle(); });

  // 先预热 OKX 缓存
  const okxWarm = await service.read(() => f.database, f.unseal, { exchange: 'okx', wait: true });
  assert.deepEqual(okxWarm.exchanges.map(e => e.id), ['okx']);
  assert.equal(scope(okxWarm, 'okx', 'default', 'SWAP').status, 'live');
  assert.equal(calls.some(c => c.startsWith('binance:')), false, '过滤 okx 时不应触发 binance');

  // 单查 binance 并 wait=true：不应再查 okx，也不应驱逐 okx 缓存，且 pm-um 成功后自动隐藏 classic，不触发二轮刷新
  const beforeBinance = calls.length;
  const binanceLive = await service.read(() => f.database, f.unseal, { exchange: 'binance', wait: true });
  const binanceCalls = calls.slice(beforeBinance);
  assert.equal(binanceCalls.some(c => c.startsWith('okx:')), false, '单查 binance 不应触发 okx');
  assert.deepEqual(binanceLive.exchanges.map(e => e.id), ['binance']);
  const scopes = binanceLive.exchanges[0]!.accounts[0]!.scopes;
  assert.deepEqual(scopes.map(s => s.id), ['pm-um', 'pm-cm', 'options'], '二次只读快照自动隐藏已失效的 classic scopes');
  assert.equal(scopes.find(s => s.id === 'pm-um')!.positions[0]!.symbol, 'BTCUSDT');
  assert.equal(scopes.find(s => s.id === 'options')!.positions[0]!.symbol, 'BTC-261211-52000-C');
  assert.equal(scopes.every(s => s.status === 'live' && !s.refreshing), true);
  assert.equal(binanceCalls.filter(c => c === 'binance:pm-um').length, 1, '耗时超 ttl 时二次只读快照不得触发第二轮刷新');

  // 验证 OKX 缓存未被驱逐
  const peekedOkx = service.peek(f.database).find(s => s.exchange === 'okx' && s.scope === 'SWAP')!;
  assert.equal(peekedOkx.status, 'live');
  assert.equal(peekedOkx.positions[0]!.symbol, 'ETH-USDT-SWAP');
});

test('wait=true 超时与调用方 signal 中止均优雅返回且不中断后台共享刷新，等待期遇 L209 拒权隐藏期权仓位', async t => {
  const f = fixture(); t.after(() => f.database.close());
  await f.save();
  const slow = deferred<Position[]>();
  let slowAborted = false;
  const service = createPositionsService({
    now: () => at,
    waitMs: 25,
    cycle: null,
    read: async (_c, id, signal) => {
      if (id === 'um') return sample;
      if (id === 'options') {
        signal.addEventListener('abort', () => { slowAborted = true; });
        return slow.promise;
      }
      return [];
    },
  });
  try {
    // 1. 等待超时：已完成的 um 返回 live，慢的 options 返回 loading + refreshing，且后台刷新不被取消
    const partial = await service.read(() => f.database, f.unseal, { exchange: 'binance', wait: true });
    assert.equal(scope(partial, 'binance', 'default', 'um').status, 'live');
    const optScope = scope(partial, 'binance', 'default', 'options');
    assert.equal(optScope.status, 'loading');
    assert.equal(optScope.refreshing, true);
    assert.equal(slowAborted, false, 'wait 超时不取消后台共享刷新');

    // 2. 调用方 signal 中止：立即返回且不取消共享刷新
    const ac = new AbortController();
    const waitCall = service.read(() => f.database, f.unseal, { exchange: 'binance', wait: true, waitMs: 5_000, signal: ac.signal });
    await flush();
    ac.abort();
    await waitCall;
    assert.equal(slowAborted, false, '客户端断连不取消后台共享刷新');

    slow.resolve([position('BTC-261206-52000-C', 'short', '1', 'BTC')]);
    await service.idle();
    const after = await service.read(() => f.database, f.unseal, { exchange: 'binance', wait: false });
    assert.equal(scope(after, 'binance', 'default', 'options').status, 'live');
  } finally {
    slow.resolve([]);
    service.close();
    await service.idle();
  }

  // 3. L209：wait=true 等待期间同轮触发币安权限拒绝，二次快照不返回被拒权的期权持仓
  const f2 = fixture(); t.after(() => f2.database.close());
  await f2.save();
  let allowReadOnly = true;
  const gateFutures = deferred<Response>();
  const deniedService = createPositionsService({
    now: () => at,
    waitMs: 2_000,
    fetcher: async input => {
      const path = new URL(String(input)).pathname;
      if (path.endsWith('/apiRestrictions')) {
        return Response.json({
          enableReading: true, enableWithdrawals: false, enableInternalTransfer: false,
          enableMargin: false, enableFutures: false, permitsUniversalTransfer: false,
          enableVanillaOptions: !allowReadOnly, enableSpotAndMarginTrading: false,
        });
      }
      if (path === '/eapi/v1/position') {
        allowReadOnly = false;
        gateFutures.resolve(Response.json({ code: -2015 }, { status: 401 }));
        return Response.json([{ symbol: 'BTC-261225-70000-C', quantity: '-1', side: 'SHORT', quoteAsset: 'USDT', unrealizedPNL: '5' }]);
      }
      if (path === '/fapi/v3/positionRisk') return gateFutures.promise;
      return Response.json([]);
    },
  });
  try {
    const res = await deniedService.read(() => f2.database, f2.unseal, { exchange: 'binance', wait: true });
    const bnScopes = res.exchanges[0]!.accounts[0]!.scopes;
    const opt = scope(res, 'binance', 'default', 'options');
    assert.deepEqual(opt.positions, [], '同轮触发写权限拒权后 wait=true 不得返回已读期权持仓');
    assert.equal(opt.status, 'error');
    assert.equal(bnScopes.some(s => s.status === 'live'), false, '同轮拒权后任何同世代合约范围均不得保持 live');
    assert.equal(bnScopes.some(s => s.id === 'um'), true, '被拒权的同世代范围不得经 inactiveScopes 隐藏对侧模式');
  } finally {
    gateFutures.resolve(Response.json([]));
    deniedService.close();
    await deniedService.idle();
  }

  // 4. L209 反向顺序：PM 合约先于 classic 完成并落槽 live，随后 classic 触发写权限拒权，pm-um 不得保持 live 且不得隐藏 classic
  const f3 = fixture(); t.after(() => f3.database.close());
  await f3.save();
  let pmAllowReadOnly = true;
  let pmDeniedService!: ReturnType<typeof createPositionsService>;
  pmDeniedService = createPositionsService({
    now: () => at,
    waitMs: 2_000,
    fetcher: async input => {
      const path = new URL(String(input)).pathname;
      if (path.endsWith('/apiRestrictions')) {
        return Response.json({
          enableReading: true, enableWithdrawals: false, enableInternalTransfer: false,
          enableMargin: false, enableFutures: !pmAllowReadOnly, permitsUniversalTransfer: false,
          enableVanillaOptions: false, enableSpotAndMarginTrading: false,
        });
      }
      if (path === '/papi/v1/um/positionRisk') {
        return Response.json([{ symbol: 'BTCUSDT', positionAmt: '-1.5', positionSide: 'BOTH', entryPrice: '51000', markPrice: '50000', notional: '-75000', unRealizedProfit: '1500', leverage: '5', marginType: 'cross', updateTime: at }]);
      }
      if (path === '/fapi/v1/exchangeInfo') {
        return Response.json({ symbols: [{ symbol: 'BTCUSDT', baseAsset: 'BTC', quoteAsset: 'USDT', marginAsset: 'USDT' }] });
      }
      if (path === '/fapi/v3/positionRisk') {
        for (let i = 0; i < 80; i++) {
          if (pmDeniedService.peek(f3.database).some(s => s.scope === 'pm-um' && s.status === 'live')) break;
          await new Promise(resolve => setTimeout(resolve, 5));
        }
        pmAllowReadOnly = false;
        return Response.json({ code: -2015 }, { status: 401 });
      }
      if (path === '/eapi/v1/position') {
        return Response.json([{ symbol: 'BTC-261225-70000-C', quantity: '-1', side: 'SHORT', quoteAsset: 'USDT', unrealizedPNL: '5' }]);
      }
      return Response.json([]);
    },
  });
  try {
    const res = await pmDeniedService.read(() => f3.database, f3.unseal, { exchange: 'binance', wait: true });
    const bnScopes = res.exchanges[0]!.accounts[0]!.scopes;
    assert.deepEqual(bnScopes.map(s => s.id).sort(), ['cm', 'options', 'pm-cm', 'pm-um', 'um'], '已失权世代的 pm-um 不得隐藏 classic scopes');
    const pmUm = scope(res, 'binance', 'default', 'pm-um');
    assert.equal(pmUm.status, 'error', '同轮失权后已完成的合约范围应标为 error 而非 live');
    assert.equal(pmUm.error, POSITIONS_FAILED);
    assert.equal(pmUm.positions[0]?.symbol, 'BTCUSDT', '合约范围保留上次完整快照');
    const opt = scope(res, 'binance', 'default', 'options');
    assert.equal(opt.status, 'error');
    assert.deepEqual(opt.positions, [], '期权持仓仍清空');
  } finally {
    pmDeniedService.close();
    await pmDeniedService.idle();
  }

  // 5. wait=true 等待期间发生凭据轮换、断开连接与库句柄切换（重导），二次只读快照不泄漏旧持仓且不抛错
  const f4 = fixture(); t.after(() => f4.database.close());
  await f4.save();
  const rotEntered = deferred<void>(), rotRelease = deferred<Position[]>();
  const rotService = createPositionsService({
    now: () => at,
    waitMs: 500,
    cycle: null,
    read: async () => { rotEntered.resolve(); return rotRelease.promise; },
  });
  try {
    const waitingRotate = rotService.read(() => f4.database, f4.unseal, { exchange: 'binance', wait: true });
    await rotEntered.promise;
    await f4.save('owner', 'binance', { ...credential, apiKey: 'rotated-key' });
    rotRelease.resolve(sample);
    const rotated = await waitingRotate;
    assert.equal(scope(rotated, 'binance', 'default', 'um').status, 'loading');
    assert.deepEqual(scope(rotated, 'binance', 'default', 'um').positions, []);
  } finally {
    rotRelease.resolve([]);
    rotService.close();
    await rotService.idle();
  }

  const f5 = fixture(); t.after(() => f5.database.close());
  await f5.save();
  const discEntered = deferred<void>(), discRelease = deferred<Position[]>();
  const discService = createPositionsService({
    now: () => at,
    waitMs: 500,
    cycle: null,
    read: async () => { discEntered.resolve(); return discRelease.promise; },
  });
  try {
    const waitingDisc = discService.read(() => f5.database, f5.unseal, { exchange: 'binance', wait: true });
    await discEntered.promise;
    f5.database.prepare('DELETE FROM connections').run();
    discRelease.resolve(sample);
    const disconnected = await waitingDisc;
    assert.equal(scope(disconnected, 'binance', 'default', 'um').status, 'unconfigured');
    assert.deepEqual(scope(disconnected, 'binance', 'default', 'um').positions, []);
  } finally {
    discRelease.resolve([]);
    discService.close();
    await discService.idle();
  }

  const f6a = fixture(); t.after(() => f6a.database.close());
  const f6b = fixture(); t.after(() => f6b.database.close());
  await f6a.save();
  let activeDb = f6a.database;
  const swapEntered = deferred<void>(), swapRelease = deferred<Position[]>();
  const swapService = createPositionsService({
    now: () => at,
    waitMs: 500,
    cycle: null,
    read: async () => { swapEntered.resolve(); return swapRelease.promise; },
  });
  try {
    const waitingSwap = swapService.read(() => activeDb, f6a.unseal, { exchange: 'binance', wait: true });
    await swapEntered.promise;
    activeDb = f6b.database;
    swapRelease.resolve(sample);
    const swapped = await waitingSwap;
    assert.equal(scope(swapped, 'binance', 'default', 'um').status, 'unconfigured', '切库重导后不泄漏旧库持仓');
    assert.deepEqual(scope(swapped, 'binance', 'default', 'um').positions, []);
  } finally {
    swapRelease.resolve([]);
    swapService.close();
    await swapService.idle();
  }
});

test('跨模块复用 Hyperliquid 持仓回退：无独立连接时读复用地址、独立连接优先、撤销复用后即时回到 unconfigured', async t => {
  const f = fixture();
  t.after(() => f.database.close());
  const reusedAddr = '0x' + '11'.repeat(20);
  const ownAddr = '0x' + '22'.repeat(20);
  let activeFallback: { walletAddress: string; sourceId: string; sourceLabel: string; revision: string } | null = {
    walletAddress: reusedAddr,
    sourceId: 'native-spread:hyperliquid',
    sourceLabel: '原生跨所 · Hyperliquid 交易地址',
    revision: 'hl-reuse-1',
  };
  const seenWallets: string[] = [];

  const service = createPositionsService({
    now: () => at,
    cycle: null,
    credentialFallback: {
      gate: () => null,
      hyperliquid: () => activeFallback,
      revision: () => activeFallback?.revision ?? 'none',
    },
    read: async creds => {
      if (creds.exchange === 'hyperliquid') {
        seenWallets.push(creds.walletAddress);
        return [position(creds.walletAddress === ownAddr ? 'ETH' : 'BTC', 'long', '1', 'USD')];
      }
      return [];
    },
  });
  t.after(() => service.close());

  // 1. 仅启用复用回退 -> 命中复用地址持仓
  const r1 = await service.read(() => f.database, f.unseal, { exchange: 'hyperliquid', wait: true });
  const perp1 = scope(r1, 'hyperliquid', 'default', 'xyz');
  assert.equal(perp1.status, 'live');
  assert.equal(perp1.positions[0]?.symbol, 'BTC');
  assert.ok(seenWallets.includes(reusedAddr));

  // 2. 保存独立 Hyperliquid 连接 -> 立即优先使用独立连接
  await f.save('owner', 'hyperliquid', { exchange: 'hyperliquid', walletAddress: ownAddr });
  const r2 = await service.read(() => f.database, f.unseal, { exchange: 'hyperliquid', wait: true });
  const perp2 = scope(r2, 'hyperliquid', 'default', 'xyz');
  assert.equal(perp2.status, 'live');
  assert.equal(perp2.positions[0]?.symbol, 'ETH');
  assert.equal(seenWallets.at(-1), ownAddr);

  // 3. 删除独立连接并撤销复用 -> 立即回到 unconfigured 且不泄漏旧持仓
  f.database.prepare("DELETE FROM connections WHERE exchange = 'hyperliquid'").run();
  activeFallback = null;
  const r3 = await service.read(() => f.database, f.unseal, { exchange: 'hyperliquid', wait: true });
  const perp3 = scope(r3, 'hyperliquid', 'default', 'xyz');
  assert.equal(perp3.status, 'unconfigured');
  assert.deepEqual(perp3.positions, []);
});

test('Cap YT 仅调度 Binance USDⓈ-M，空单筛选不污染完整持仓、其他账户缓存或触发无关成交回放', async t => {
  const f = fixture();
  await f.save('owner', 'okx', { exchange: 'okx', apiKey: 'fixture', apiSecret: 'fixture', passphrase: 'fixture' });
  const db = () => f.database;
  const calls: string[] = [], cycles: string[] = [];
  const held = [position('CAPUSDT', 'short', '123', 'CAP'), position('CAPUSDT', 'long', '30', 'CAP'),
    position('CAPTAINUSDT', 'short', '50', 'CAPTAIN'), ...sample];
  const service = createPositionsService({
    now: () => at,
    read: async (c, id) => {
      calls.push(c.exchange + '/' + id);
      if (c.exchange === 'okx') return sample;
      if (id === 'pm-um') return held;
      throw new Error('portfolio only');
    },
    cycle: async (c, id, req) => { cycles.push(c.exchange + '/' + id + '/' + req.position.instrumentId); throw new CycleRetry(); },
  });
  t.after(() => { service.close(); f.database.close(); });
  const read = () => service.readForCapYt(db, f.unseal);
  const disconnected = await read();
  assert.deepEqual(disconnected.exchanges.map(item => item.id), ['binance']);
  assert.equal(disconnected.exchanges[0].accounts[0].configured, false);
  assert.equal(calls.length, 0);
  await service.read(db, f.unseal, { exchange: 'okx', wait: true });
  await service.idle();
  calls.length = 0; cycles.length = 0;
  await f.save();
  // A broken unrelated account directory must not prevent the private Cap read.
  f.database.prepare("INSERT OR REPLACE INTO settings(key,value) VALUES('aster-accounts','invalid')").run();
  const cap = await read();
  await service.idle();
  assert.deepEqual(calls.sort(), ['binance/pm-um', 'binance/um']);
  assert.equal(cycles.length, 0);
  assert.deepEqual(cap.exchanges.map(item => item.id), ['binance']);
  assert.deepEqual(cap.exchanges[0].accounts[0].scopes.map(item => item.id), ['pm-um']);
  assert.deepEqual(scope(cap, 'binance', 'default', 'pm-um').positions, [held[0]]);
  f.database.prepare("DELETE FROM settings WHERE key='aster-accounts'").run();
  const cached = await service.readCached(db, f.unseal);
  assert.equal(scope(cached, 'okx', 'default', 'SWAP').status, 'live');
  assert.deepEqual(scope(cached, 'binance', 'default', 'pm-um').positions.map(p => p.id), held.map(p => p.id));
  await service.read(db, f.unseal, { exchange: 'binance', wait: true });
  await service.idle();
  assert.ok(cycles.includes('binance/pm-um/BTCUSDT'));
  assert.equal(calls.filter(id => id === 'binance/pm-um').length, 1, '普通入口复用同一份已验完整快照');
});

test('Cap YT 不让健康的币本位缓存遮挡组合保证金，普通持仓并发加入时照常统计本轮成交', async t => {
  const f = fixture(); await f.save();
  const db = () => f.database;
  const joined = deferred<void>(), release = deferred<void>();
  let portfolio = false, cycles = 0;
  const service = createPositionsService({
    now: () => at,
    ttl: 0,
    read: async (_c, id) => {
      if (id === 'cm' && !portfolio) return [];
      if (id === 'pm-um' && portfolio) {
        joined.resolve(); await release.promise;
        return [position('CAPUSDT', 'short', '55', 'CAP')];
      }
      throw new Error('unavailable');
    },
    cycle: async () => { cycles++; throw new CycleRetry(); },
  });
  t.after(() => { release.resolve(); service.close(); f.database.close(); });
  const ordinary = () => service.read(db, f.unseal, { exchange: 'binance', wait: true });
  const before = await ordinary();
  assert.equal(scope(before, 'binance', 'default', 'cm').status, 'live');
  portfolio = true;
  const pending = service.readForCapYt(db, f.unseal);
  await joined.promise;
  release.resolve();
  const cap = await pending;
  assert.equal(scope(cap, 'binance', 'default', 'pm-um').positions[0].quantity, '55');
  assert.equal(cycles, 0);
  const again = service.readForCapYt(db, f.unseal);
  await Promise.all([again, ordinary()]);
  await service.idle();
  assert.ok(cycles > 0);
});

test('Cap YT 单独采样发现平仓后，同价同量重开不复用旧周期或迟到的成交统计', async t => {
  for (const delayed of [false, true]) {
    const f = fixture(); await f.save();
    const db = () => f.database;
    const started = deferred<void>(), release = deferred<void>();
    const btc = { ...position('BTCUSDT', 'long', '1', 'BTC'), entryPrice: '93000' };
    const eth = { ...position('ETHUSDT', 'long', '2', 'ETH'), entryPrice: '3000' };
    let clock = at, held = [btc, eth];
    const calls: string[] = [];
    const service = createPositionsService({
      now: () => clock,
      read: async (_c, id) => {
        if (id === 'um') return held;
        throw new Error('classic only');
      },
      cycle: async (_c, _scope, req) => {
        calls.push(req.position.symbol);
        if (delayed && req.snapshotAt === at && req.position.id === btc.id) { started.resolve(); await release.promise; }
        const net = req.snapshotAt === at ? '8' : '3';
        return { status: 'complete', since: null, closedQuantity: '0', closePrice: null, realizedPnl: '0',
          fees: '0', funding: net, net, currency: 'USDT', note: null, updatedAt: new Date(req.snapshotAt).toISOString() };
      },
    });
    t.after(() => { release.resolve(); service.close(); f.database.close(); });
    const ordinary = () => service.read(db, f.unseal, { wait: true });
    const cached = async () => scope(await service.readCached(db, f.unseal)).positions;
    const daily = () => service.peek(f.database).find(item => item.scope === 'um')!.positions;
    await ordinary();
    if (delayed) await started.promise;
    else { await service.idle(); assert.equal((await cached())[0].cycle?.net, '8'); }
    clock += 30_000; held = [eth];
    await service.readForCapYt(db, f.unseal);
    clock += 30_000; held = [btc, eth];
    await service.readForCapYt(db, f.unseal);
    release.resolve(); await service.idle();
    assert.deepEqual(calls, ['BTCUSDT', 'ETHUSDT']);
    assert.equal((await cached())[0].cycle?.net, null, '重开的 BTC 不能显示旧周期');
    assert.equal(daily()[0].cycle?.net, null);
    assert.equal(daily()[1].cycle?.net, '8', '持续持仓的 ETH 保留本轮统计');
    await ordinary(); await service.idle();
    assert.deepEqual(calls, ['BTCUSDT', 'ETHUSDT', 'BTCUSDT']);
    assert.equal((await cached())[0].cycle?.net, '3');
    assert.equal(daily()[0].cycle?.net, '3');
  }
});

test('Cap YT 同持 CAPUSDT 多空时只返回空单，净收支仍以多空两侧核对', async t => {
  const f = fixture(); await f.save();
  const start = Date.parse('2026-11-26T09:00:00Z');
  let clock = start + 300_000, longQty = '25';
  const paths: string[] = [];
  const service = createPositionsService({
    now: () => clock, permission: async () => {},
    fetcher: async input => {
      const url = new URL(String(input));
      paths.push(url.pathname);
      if (url.pathname === '/papi/v1/um/positionRisk') throw new Error('classic only');
      if (url.pathname === '/fapi/v3/positionRisk') return Response.json([
        { symbol: 'CAPUSDT', positionSide: 'SHORT', positionAmt: '-100', entryPrice: '0.09' },
        { symbol: 'CAPUSDT', positionSide: 'LONG', positionAmt: longQty, entryPrice: '0.08' },
      ]);
      if (url.pathname === '/fapi/v1/exchangeInfo') return Response.json({
        symbols: [{ symbol: 'CAPUSDT', baseAsset: 'CAP', quoteAsset: 'USDT', marginAsset: 'USDT' }],
      });
      if (url.pathname.endsWith('/income')) return Response.json([]);
      if (url.pathname.endsWith('/userTrades')) return Response.json([
        { symbol: 'CAPUSDT', positionSide: 'SHORT', side: 'SELL', time: start, qty: '100', price: '0.09',
          id: 10, realizedPnl: '0', commission: '1', commissionAsset: 'USDT' },
        { symbol: 'CAPUSDT', positionSide: 'LONG', side: 'BUY', time: start + 1, qty: '25', price: '0.08',
          id: 11, realizedPnl: '0', commission: '2', commissionAsset: 'USDT' },
      ]);
      throw new Error('unexpected path');
    },
  });
  t.after(() => { service.close(); f.database.close(); });
  const read = () => service.readForCapYt(() => f.database, f.unseal);
  const snap = await read();
  await service.idle();
  assert.deepEqual(scope(snap).positions.map(p => [p.side, p.quantity]), [['short', '100']]);
  assert.equal(snap.capCash().cash?.netUsd, -1, snap.capCash().issue ?? undefined);
  assert.ok(paths.every(path => !path.includes('/cm/') && !path.startsWith('/eapi/') && !path.startsWith('/dapi/')));
  longQty = '30'; clock += 6000;
  const changed = await read();
  await service.idle();
  assert.equal(snap.capCash().cash, null, '只有多单变动也须立即撤下旧汇总');
  assert.equal(changed.capCash().cash, null, '多单余额与成交回放不一致');
});

test('Cap YT 在空仓读取完整历史，普通持仓入口不触发或泄漏，拒权和换账户立即撤下', async t => {
  const f = fixture(); await f.save();
  const start = Date.parse('2026-11-26T09:00:00Z');
  let clock = start + 300_000, calls = 0, denied = false;
  const service = createPositionsService({ now: () => clock, cycle: null,
    permission: async () => { if (denied) throw new PositionsPermissionError(POSITIONS_FAILED); },
    fetcher: async input => {
      const url = new URL(String(input));
      if (url.hostname === 'papi.binance.com') throw new Error('classic only');
      if (url.pathname.endsWith('/positionRisk') || url.pathname.endsWith('/position')) return Response.json([]);
      assert.equal(url.searchParams.get('symbol'), 'CAPUSDT');
      calls++;
      if (url.pathname.endsWith('/income')) return Response.json([
        { symbol: 'CAPUSDT', incomeType: 'FUNDING_FEE', asset: 'USDT', income: '5', time: start + 1, tranId: 1 },
      ]);
      return Response.json(['SELL', 'BUY'].map((side, i) => ({ symbol: 'CAPUSDT', positionSide: 'SHORT', side,
        time: start + i * 2, qty: '100', price: '0.09', id: 10 + i, realizedPnl: i ? '3' : '0', commission: '1', commissionAsset: 'USDT' })));
    },
  });
  t.after(() => { service.close(); f.database.close(); });
  const read = () => service.readForCapYt(() => f.database, f.unseal);
  await service.read(() => f.database, f.unseal, { wait: true });
  await service.idle();
  assert.equal(calls, 0);
  // 其他页面刚读取了同一账户，Cap 首次打开应立刻复用该样本发起历史核对。
  const snap = await read();
  await service.idle();
  assert.equal(snap.capCash().cash?.netUsd, 6);
  assert.equal(calls, 2);
  assert.ok(!JSON.stringify(snap).includes('netUsd'));
  assert.ok(!('capCash' in await service.read(() => f.database, f.unseal)));
  denied = true; clock += 6000;
  await read(); await service.idle();
  assert.equal(snap.capCash().cash, null);
  assert.equal(calls, 2);
  denied = false; clock += 6000;
  const renewed = await read(); await service.idle();
  assert.equal(renewed.capCash().cash?.netUsd, 6);
  assert.equal(snap.capCash().cash, null);
  await f.save();
  assert.equal(renewed.capCash().cash, null);
});

test('Cap YT 重建服务先验权，同一仓位只恢复原核算时刻，满一分钟只补尾部', async t => {
  const f = fixture(); await f.save();
  const start = Date.parse('2026-11-26T09:00:00Z'), initial = start + 3_600_000;
  let clock = initial, checks = 0, denied = false;
  const starts: number[] = [];
  const open = () => createPositionsService({ now: () => clock, cycle: null,
    permission: async () => {
      checks++;
      if (denied) throw new PositionsPermissionError(POSITIONS_FAILED);
    },
    fetcher: async input => {
      const url = new URL(String(input));
      if (url.hostname === 'papi.binance.com') throw new Error('classic only');
      if (url.pathname.endsWith('/positionRisk') || url.pathname.endsWith('/position')) return Response.json([]);
      const from = Number(url.searchParams.get('startTime'));
      starts.push(from);
      if (url.pathname.endsWith('/income') || from > start) return Response.json([]);
      return Response.json(['SELL', 'BUY'].map((side, i) => ({ symbol: 'CAPUSDT', positionSide: 'SHORT', side,
        time: start + i, qty: '100', price: '0.09', id: i + 1, realizedPnl: i ? '5' : '0', commission: '1', commissionAsset: 'USDT' })));
    },
  });
  let service = open();
  t.after(() => { service.close(); f.database.close(); });
  const read = async () => {
    const snap = await service.readForCapYt(() => f.database, f.unseal);
    await service.idle();
    return snap.capCash().cash;
  };
  const cold = await read();
  assert.equal(cold?.netUsd, 3);
  assert.deepEqual(starts, [start, start]);
  const before = checks;
  service.close(); clock += 10_000; service = open();
  assert.deepEqual(await read(), cold);
  assert.ok(checks > before);
  assert.equal(starts.length, 2);
  clock = initial + 60_000;
  assert.deepEqual(await read(), { ...cold, at: clock });
  assert.deepEqual(starts.slice(2), [initial - 600_000, initial - 600_000]);
  service.close(); clock += 10_000; denied = true; service = open();
  assert.equal(await read(), null);
  assert.equal(starts.length, 4);
});

test('Cap YT 同一服务改用独立数据库 getter，旧库未完成的回补不得写入新库', async t => {
  const a = fixture(), b = fixture(); await a.save(); await b.save(); await b.save();
  const start = Date.parse('2026-11-26T09:00:00Z');
  const starts: number[] = [];
  let first = true;
  const service = createPositionsService({ now: () => start + 3_600_000, cycle: null,
    permission: async () => {}, fetcher: async input => {
      const url = new URL(String(input));
      if (url.hostname === 'papi.binance.com') throw new Error('classic only');
      if (url.pathname.endsWith('/positionRisk') || url.pathname.endsWith('/position')) return Response.json([]);
      if (url.pathname.endsWith('/income')) {
        if (first) throw new Error('timeout');
        return Response.json([]);
      }
      starts.push(Number(url.searchParams.get('startTime')));
      return Response.json(first ? ['SELL', 'BUY'].map((side, i) => ({ symbol: 'CAPUSDT', positionSide: 'SHORT', side,
        time: start + i, qty: '10', price: '0.09', id: 10 + i, realizedPnl: i ? '8' : '0', commission: '1', commissionAsset: 'USDT' })) : []);
    },
  });
  t.after(() => { service.close(); a.database.close(); b.database.close(); });
  const old = await service.readForCapYt(() => a.database, a.unseal); await service.idle();
  assert.equal(old.capCash().cash, null);
  first = false;
  const fresh = await service.readForCapYt(() => b.database, b.unseal); await service.idle();
  assert.deepEqual(starts, [start, start]);
  assert.equal(fresh.capCash().cash?.netUsd, 0);
  assert.equal(old.capCash().cash, null);
  assert.equal(b.database.prepare("SELECT COUNT(*) AS n FROM asset_history_windows WHERE data!='[]'").get<{ n: number }>()!.n, 0);
});
