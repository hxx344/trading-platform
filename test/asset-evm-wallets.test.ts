// The EVM wallet scan (docs/asset.md《EVM 钱包地址资产扫描》) through the store on an imported ledger, with Zerion
// replaced and a clock of the test's own: the key and address writes, the summary row, the due reads of the sync with
// their retry times, the merge after a key or address changed mid-read, and the HTTP answers. No answer, setting or
// snapshot may hold a full address or the key.
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import { createExecutorServer } from './executor-http-fixture.ts';
import { ASSET_DB_FILE, openAssetDb, type AssetDb } from '../src/asset/db.ts';
import { CREDENTIAL_KEY_FILE, dataDirVault } from '../src/asset/credentials.ts';
import { importLedger } from '../src/asset/import.ts';
import { createAssetStore, currentLedger } from '../src/asset/store.ts';
import {
  addEvmWallet as writeEvmWallet, deleteEvmKey as removeEvmKey, deleteEvmWallet as removeEvmWallet, saveEvmKey as writeEvmKey,
  type AssetSources, type SyncContext,
} from '../src/asset/sync.ts';
import type { SyncLease, Synchronous } from '../src/asset/sync-lock.ts';
import {
  aggregateEvmWallets, emptyEvmWallets, evmRetryMs, evmWalletDue, readEvmWallets, type EvmWalletState,
} from '../src/asset/evm-wallets.ts';
import { ZerionError, type ZerionRead } from '../src/asset/sources/zerion.ts';
import { importPlan } from '../src/asset/source-import.ts';
import { EXAMPLE_SOURCE, parseSource } from '../src/asset/source-ledger.ts';
import type { Asset, FxStatus } from '../src/asset/types.ts';
import { bindAccounts, createHarness } from './harness.ts';
import { OWNER, dayBefore, writeWorkbenchLedger } from './asset-fixture.ts';

const NOW = Date.parse('2026-12-09T04:00:00Z');
const MINUTE = 60_000;
const KEY = 'zk_dev_test_key_A1B2';
const OTHER_KEY = 'zk_dev_test_key_C3D4';
const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const address = (n: number) => '0x' + String(n).padStart(4, '0').repeat(10);
type Answer = ZerionRead | ZerionError | ((addr: string) => Promise<ZerionRead>);
const valued = (total: number, coin = 'ETH'): ZerionRead => ({ total, details: [{ coin, account: 'Ethereum · 钱包 · 余额', quantity: 1, price: total, value: total }], updatedAt: new Date(NOW).toISOString() });

function setup(t: TestContext, { emptyExample = false, spacingMs = 0, sleepAdvance = true } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'tp-evm-wallets-'));
  const from = join(root, 'ledger.sqlite'), dataDir = join(root, 'data'), file = join(dataDir, ASSET_DB_FILE);
  writeWorkbenchLedger(from, { now: NOW });
  importLedger({ from, owner: OWNER, dataDir, now: () => NOW });
  if (process.platform === 'win32') writeFileSync(join(dataDir, CREDENTIAL_KEY_FILE), '1'.repeat(64) + '\n', { mode: 0o600, flag: 'wx' });
  const writable = (run: (db: AssetDb) => void) => { const db = openAssetDb(file, { mode: 'service' }); try { run(db); } finally { db.close(); } };
  if (emptyExample) writable(db => {
    const source = JSON.parse(db.prepare("SELECT value FROM settings WHERE key = 'source-ledger'").get<{ value: string }>()!.value);
    db.prepare("UPDATE settings SET value = ? WHERE key = 'source-ledger'").bind(JSON.stringify({ ...source, source: EXAMPLE_SOURCE })).run();
  });
  const clock = { at: NOW };
  const control = {
    verify: null as ZerionError | null, verified: [] as string[],
    answers: new Map<string, Answer[]>(), fallback: new Map<string, Answer>(),
    reads: [] as { key: string; address: string }[], sleeps: [] as number[], quoteReads: 0,
  };
  const iso = () => new Date(clock.at).toISOString();
  const sources: Partial<AssetSources> = {
    async quotes() { control.quoteReads++; const at = iso(); return { VIRTUAL: { price: 1, at, source: 'test' }, USDC: { price: 1, at, source: 'test' }, USDT: { price: 1, at, source: 'test' } }; },
    async yuanQuote(): Promise<{ rate: number; status: FxStatus }> { return { rate: 7.2, status: { source: 'Coinbase', fetchedAt: iso(), rateDate: null, error: null } }; },
    async verifyZerionKey(apiKey) { control.verified.push(apiKey); if (control.verify) throw control.verify; },
    async readZerionPositions(apiKey, addr) {
      control.reads.push({ key: apiKey, address: addr });
      const queued = control.answers.get(addr);
      const answer = queued?.length ? queued.shift()! : control.fallback.get(addr) ?? valued(100);
      if (answer instanceof ZerionError) throw answer;
      if (typeof answer === 'function') return answer(addr);
      return { ...answer, updatedAt: iso() };
    },
  };
  const store = createAssetStore(file, {
    now: () => clock.at, fetch: async () => { throw new Error('no network in tests'); }, sources,
    evm: { spacingMs, sleep: async ms => { control.sleeps.push(ms); if (sleepAdvance) clock.at += ms; } },
  });
  const peek = <T>(run: (db: AssetDb) => T): T => { const db = openAssetDb(file, { readOnly: true }); try { return run(db); } finally { db.close(); } };
  const setting = () => peek(db => db.prepare("SELECT value FROM settings WHERE key = 'evm-wallets'").get<{ value: string }>()?.value);
  const state = () => readEvmWallets(setting());
  const row = () => peek(db => currentLedger(db, clock.at)).assets.find(a => a.mode === 'evm-wallet');
  const connections = () => peek(db => db.prepare('SELECT exchange, encrypted FROM connections ORDER BY exchange').rows<{ exchange: string; encrypted: string }>());
  /** A sync a little over the 30 s throttle after the last one. */
  const sync = async (advance = 31_000) => { clock.at += advance; return store.sync({}); };
  t.after(() => {
    store.close();
    for (const entry of readdirSync(dataDir, { withFileTypes: true })) chmodSync(join(dataDir, entry.name), entry.isDirectory() ? 0o700 : 0o644);
    rmSync(root, { recursive: true, force: true });
  });
  const vault = dataDirVault(dataDir);
  // A second writer on its own database connection, like another service process; it does not reuse the first writer's lease.
  const other = async <T>(run: (context: SyncContext) => Promise<T>): Promise<T> => {
    const db = openAssetDb(file, { mode: 'service' });
    const lease: SyncLease = {
      token: 'competing-writer',
      write: <R>(operation: () => Synchronous<R>): R => db.transaction(operation),
      release: async () => {},
    };
    const competingSources = {
      ...sources,
      verifyZerionKey: async () => {},
      readZerionPositions: async () => valued(100),
    } as AssetSources;
    try {
      return await run({ database: db, lease, vault, sources: competingSources, now: () => clock.at, evm: { spacingMs: 0, sleep: async () => {} } });
    } finally { db.close(); }
  };
  return {
    file, store, control, clock, writable, peek, setting, state, row, connections, sync, vault,
    other: {
      add: (input: { id: string; name: string; walletAddress: string }) => other(ctx => writeEvmWallet(ctx, input)),
      saveKey: (apiKey: string) => other(ctx => writeEvmKey(ctx, apiKey)),
      deleteKey: () => other(ctx => removeEvmKey(ctx)),
      deleteWallet: (id: string) => other(ctx => removeEvmWallet(ctx, id)),
    },
  };
}
type World = ReturnType<typeof setup>;
const add = (w: World, n: number, name = '钱包' + n) => w.store.addEvmWallet({ id: uuid(n), name, walletAddress: address(n) });
const rejects = async (run: Promise<unknown>, message: RegExp) => { await assert.rejects(run, (error: unknown) => error instanceof Error && message.test(error.message)); };
const deferred = () => {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
};
/** No full address, its hex digits or the key in a text the service keeps or answers. */
function assertNoSecrets(texts: string[], addresses: string[], keys: string[] = [KEY, OTHER_KEY]) {
  for (const text of texts) {
    const lower = text.toLowerCase();
    for (const addr of addresses) assert.ok(!lower.includes(addr.slice(2).toLowerCase()), '含完整地址');
    for (const key of keys) assert.ok(!text.includes(key), '含 API Key');
  }
}

test('纯函数：状态解析容错、到期判断、退避时间与汇总行文案', () => {
  assert.deepEqual(readEvmWallets('not json'), emptyEvmWallets());
  const parsed = readEvmWallets(JSON.stringify({ wallets: [{ id: uuid(1), name: 'A', label: 'abcd', value: 'x', details: [{ coin: 1 }], updatedAt: 5, lastSync: null, nextAttemptAt: null, error: null }, { id: 'bad', name: 'B' }], key: { label: 'A1B2', error: 7 } }));
  assert.equal(parsed.wallets.length, 1);
  assert.equal(parsed.wallets[0]!.value, null);
  assert.deepEqual(parsed.wallets[0]!.details, []);
  assert.deepEqual(parsed.key, { label: 'A1B2', error: null, lastSync: null });

  assert.equal(evmWalletDue({ nextAttemptAt: null }, NOW), true);
  assert.equal(evmWalletDue({ nextAttemptAt: new Date(NOW + 1).toISOString() }, NOW), false);
  assert.equal(evmWalletDue({ nextAttemptAt: new Date(NOW).toISOString() }, NOW), true);

  assert.equal(evmRetryMs({ kind: 'preparing', retryAfterMs: 1000 }), 10_000);
  assert.equal(evmRetryMs({ kind: 'preparing', retryAfterMs: 3_600_000 }), 5 * MINUTE);
  assert.equal(evmRetryMs({ kind: 'rate-limited', retryAfterMs: 60_000 }), 30 * MINUTE);
  assert.equal(evmRetryMs({ kind: 'rate-limited', retryAfterMs: 3 * 3_600_000 }), 3 * 3_600_000);
  assert.equal(evmRetryMs({ kind: 'rate-limited', retryAfterMs: 3 * 86_400_000 }), 86_400_000);
  assert.equal(evmRetryMs({ kind: 'network', retryAfterMs: null }), 5 * MINUTE);
  assert.equal(evmRetryMs({ kind: 'server', retryAfterMs: null }), 5 * MINUTE);

  const wallet = (n: number, patch: Partial<EvmWalletState> = {}): EvmWalletState => ({ id: uuid(n), name: 'W' + n, label: '000' + n, value: 100 * n, details: [{ coin: 'ETH', account: 'Ethereum · 钱包 · 余额', quantity: 1, price: 100 * n, value: 100 * n }], updatedAt: new Date(NOW - n * MINUTE).toISOString(), lastSync: null, nextAttemptAt: null, error: null, ...patch });
  const allocate = () => ({ id: 'row-77', cell: 'E77' });
  const at = new Date(NOW).toISOString();
  assert.equal(aggregateEvmWallets(emptyEvmWallets(), true, undefined, allocate, at), null);
  const ok = aggregateEvmWallets({ ...emptyEvmWallets(), wallets: [wallet(1), wallet(2)] }, true, undefined, allocate, at)!;
  assert.deepEqual([ok.id, ok.project, ok.mode, ok.value, ok.quantity, ok.price, ok.status, ok.error], ['row-77', 'EVM 钱包', 'evm-wallet', 300, 300, 1, '只读同步 · 2 个地址', undefined]);
  assert.equal(ok.updatedAt, wallet(2).updatedAt);
  assert.deepEqual(ok.details!.map(d => d.account), ['W1 / Ethereum · 钱包 · 余额', 'W2 / Ethereum · 钱包 · 余额']);
  const failed = aggregateEvmWallets({ ...emptyEvmWallets(), wallets: [wallet(1, { error: '限流' }), wallet(2)] }, true, ok, allocate, at)!;
  assert.deepEqual([failed.id, failed.value, failed.status, failed.error], ['row-77', 300, '部分地址未更新 · 保留旧值', 'W1：限流']);
  const missing = aggregateEvmWallets({ ...emptyEvmWallets(), wallets: [wallet(1, { value: null, details: [], updatedAt: '' }), wallet(2)] }, true, ok, allocate, at)!;
  assert.deepEqual([missing.value, missing.status, missing.updatedAt], [null, '部分地址估值缺失', wallet(2).updatedAt]);
  const disconnected = aggregateEvmWallets({ ...emptyEvmWallets(), wallets: [wallet(1)] }, false, ok, allocate, at)!;
  assert.deepEqual([disconnected.value, disconnected.status], [100, '已断开 · 保留旧值']);
});

test('Zerion Key：验证失败不保存；保存后只显示末 4 位，删除后地址保留旧值且同步不再读取', async t => {
  const w = setup(t);
  w.control.verify = new ZerionError('unauthorized');
  await rejects(w.store.saveEvmKey({ apiKey: KEY }), /HTTP 401/);
  assert.equal(w.connections().some(c => c.exchange === 'zerion'), false);
  assert.equal(w.setting(), undefined);
  await rejects(add(w, 1), /请先保存 Zerion API Key/);

  w.control.verify = null;
  let view = await w.store.saveEvmKey({ apiKey: '  ' + KEY + ' ' });
  assert.deepEqual(w.control.verified, [KEY, KEY]);
  assert.deepEqual(view.evmWallets!.key, { configured: true, label: 'A1B2', error: null });
  assert.equal(view.evmWallets!.limit, 10);
  assert.equal(view.evmWallets!.intervalMinutes, 30);
  view = await add(w, 1);
  assert.equal(view.rows.find(a => a.mode === 'evm-wallet')!.value, 100);

  view = await w.store.deleteEvmKey({});
  assert.deepEqual(view.evmWallets!.key, { configured: false, label: 'A1B2', error: null });
  assert.equal(w.connections().some(c => c.exchange === 'zerion'), false);
  const kept = w.row()!;
  assert.deepEqual([kept.value, kept.status], [100, '已断开 · 保留旧值']);
  await rejects(w.store.deleteEvmKey({}), /尚未保存/);
  w.control.reads.length = 0;
  await w.sync(31 * MINUTE);
  assert.equal(w.control.reads.length, 0);
  await rejects(add(w, 2), /请先保存 Zerion API Key/);

  view = await w.store.saveEvmKey({ apiKey: OTHER_KEY });
  assert.equal(view.evmWallets!.wallets[0]!.nextAttemptAt, null);
  await w.sync();
  assert.deepEqual(w.control.reads, [{ key: OTHER_KEY, address: address(1) }]);
  assert.equal(w.row()!.status, '只读同步 · 1 个地址');
  assertNoSecrets([w.setting()!, JSON.stringify(view), ...w.connections().map(c => c.encrypted)], [address(1)]);
});

test('添加地址：保存前实读一次；重复、同名、超过 10 个与 401/400/429 拒绝且不保存；改名与删除', async t => {
  const w = setup(t);
  await w.store.saveEvmKey({ apiKey: KEY });
  w.control.fallback.set(address(1), { total: 1234.5, details: [
    { coin: 'ETH', account: 'Ethereum · 钱包 · 余额', quantity: 0.5, price: 2000, value: 1000 },
    { coin: 'USDC', account: 'Base · Aave V3 · 存款', quantity: 434.5, price: 1, value: 434.5 },
    { coin: 'USDT', account: 'Arbitrum · Aave V3 · 借款', quantity: -200, price: 1, value: -200 },
  ], updatedAt: '' });
  let view = await add(w, 1, '主钱包');
  const summary = view.rows.find(a => a.mode === 'evm-wallet')!;
  assert.deepEqual([summary.project, summary.value, summary.quantity, summary.price, summary.status], ['EVM 钱包', 1234.5, 1234.5, 1, '只读同步 · 1 个地址']);
  assert.deepEqual(summary.details!.map(d => d.account), ['主钱包 / Ethereum · 钱包 · 余额', '主钱包 / Base · Aave V3 · 存款', '主钱包 / Arbitrum · Aave V3 · 借款']);
  const saved = view.evmWallets!.wallets[0]!;
  assert.deepEqual([saved.name, saved.label, saved.value, saved.error], ['主钱包', '0001', 1234.5, null]);
  assert.equal(saved.nextAttemptAt, new Date(w.clock.at + 30 * MINUTE).toISOString());
  assert.equal('details' in saved, false);
  assert.equal(view.summary!.byExchange.find(e => e.mode === 'evm-wallet')?.total, 1234.5);
  const daily = w.peek(db => db.prepare("SELECT data FROM snapshots WHERE date GLOB '[0-9]*' ORDER BY date DESC LIMIT 1").get<{ data: string }>())!;
  assert.ok((JSON.parse(daily.data).assets as Asset[]).some(a => a.mode === 'evm-wallet' && a.value === 1234.5), '日快照含汇总行');

  await rejects(w.store.addEvmWallet({ id: uuid(2), name: '副本', walletAddress: address(1).toUpperCase().replace('0X', '0x') }), /该地址已添加/);
  await rejects(w.store.addEvmWallet({ id: uuid(2), name: '主钱包', walletAddress: address(2) }), /地址名称已存在/);
  await rejects(w.store.addEvmWallet({ id: uuid(1), name: '新', walletAddress: address(2) }), /编号已存在/);
  for (const [n, error] of [[3, new ZerionError('unauthorized')], [4, new ZerionError('rejected')], [5, new ZerionError('rate-limited', 60_000)]] as const) {
    w.control.answers.set(address(n), [error]);
    await rejects(add(w, n), new RegExp(error.message.slice(0, 12)));
  }
  assert.equal(w.state().wallets.length, 1);
  assert.equal(w.connections().filter(c => c.exchange.startsWith('evm-wallet:')).length, 1);

  for (let n = 10; n < 19; n++) await add(w, n);
  assert.equal(w.state().wallets.length, 10);
  await rejects(add(w, 30), /最多添加 10 个/);

  view = await w.store.editEvmWallet({ id: uuid(1), name: '冷钱包' });
  assert.ok(view.rows.find(a => a.mode === 'evm-wallet')!.details!.some(d => d.account === '冷钱包 / Ethereum · 钱包 · 余额'));
  await rejects(w.store.editEvmWallet({ id: uuid(1), name: '钱包10' }), /地址名称已存在/);
  await rejects(w.store.editEvmWallet({ id: uuid(99), name: 'x' }), /未找到该 EVM 地址/);
  for (let n = 10; n < 19; n++) await w.store.deleteEvmWallet({ id: uuid(n) });
  view = await w.store.deleteEvmWallet({ id: uuid(1) });
  assert.equal(view.rows.some(a => a.mode === 'evm-wallet'), false);
  assert.equal(w.row(), undefined);
  assert.deepEqual(view.evmWallets!.wallets, []);
  assert.equal(w.connections().some(c => c.exchange.startsWith('evm-wallet:')), false);
  await rejects(w.store.deleteEvmWallet({ id: uuid(1) }), /未找到该 EVM 地址/);
});

test('添加地址遇 503：按 Retry-After（1–12 秒）最多再试两次，仍未就绪保存为待估值并 1 分钟后重读', async t => {
  const w = setup(t);
  await w.store.saveEvmKey({ apiKey: KEY });
  w.control.answers.set(address(1), [new ZerionError('preparing', 500), new ZerionError('preparing', null), valued(42)]);
  let view = await add(w, 1);
  assert.deepEqual(w.control.sleeps, [1000, 5000]);
  assert.equal(view.evmWallets!.wallets[0]!.value, 42);

  w.control.sleeps.length = 0;
  w.control.answers.set(address(2), [new ZerionError('preparing', 30_000), new ZerionError('preparing', 30_000), new ZerionError('preparing', 30_000)]);
  view = await add(w, 2);
  assert.deepEqual(w.control.sleeps, [12_000, 12_000]);
  const pending = view.evmWallets!.wallets.find(x => x.id === uuid(2))!;
  assert.equal(pending.value, null);
  assert.match(pending.error!, /准备/);
  assert.equal(pending.nextAttemptAt, new Date(w.clock.at + MINUTE).toISOString());
  const summary = w.row()!;
  assert.deepEqual([summary.value, summary.status], [null, '部分地址估值缺失']);

  w.control.reads.length = 0;
  w.control.fallback.set(address(2), valued(8));
  await w.sync(61_000);
  assert.deepEqual(w.control.reads.map(r => r.address), [address(2)]);
  assert.deepEqual([w.row()!.value, w.row()!.status], [50, '只读同步 · 2 个地址']);
});

test('同步：只读到期地址并保持间隔，30 分钟内不重读；超出 40 秒预算的留到下一轮', async t => {
  const w = setup(t, { spacingMs: 400 });
  await w.store.saveEvmKey({ apiKey: KEY });
  for (const n of [1, 2, 3]) await add(w, n);
  w.control.reads.length = 0;
  await w.sync();
  assert.equal(w.control.reads.length, 0, '刚添加的地址未到期');
  await w.sync(10 * MINUTE);
  assert.equal(w.control.reads.length, 0);

  w.control.fallback.set(address(2), valued(222));
  await w.sync(21 * MINUTE);
  assert.deepEqual(w.control.reads.map(r => r.address), [address(1), address(2), address(3)]);
  assert.deepEqual(w.control.sleeps, [400, 400]);
  assert.equal(w.row()!.value, 422);
  w.control.reads.length = 0;
  await w.sync(5 * MINUTE);
  assert.equal(w.control.reads.length, 0);

  // A pause of 20 s between reads: the third read would start at 40 s and waits for the next round.
  w.control.sleeps.length = 0;
  const slow = setup(t, { spacingMs: 20_000 });
  await slow.store.saveEvmKey({ apiKey: KEY });
  for (const n of [1, 2, 3]) await add(slow, n);
  slow.control.reads.length = 0;
  await slow.sync(31 * MINUTE);
  assert.deepEqual(slow.control.reads.map(r => r.address), [address(1), address(2)]);
  const third = slow.state().wallets.find(x => x.id === uuid(3))!;
  assert.ok(evmWalletDue(third, slow.clock.at), '第三个地址仍到期');
  slow.control.reads.length = 0;
  await slow.sync();
  assert.deepEqual(slow.control.reads.map(r => r.address), [address(3)]);
});

test('同步失败：保留旧值并按种类退避；429 停止本轮；401 记到 Key 上、停止本轮并暂停 30 分钟，换 Key 后重读', async t => {
  const w = setup(t);
  await w.store.saveEvmKey({ apiKey: KEY });
  for (const n of [1, 2, 3]) await add(w, n);
  const nextOf = (n: number) => Date.parse(w.state().wallets.find(x => x.id === uuid(n))!.nextAttemptAt!);

  w.control.answers.set(address(1), [new ZerionError('preparing', 1000)]);
  w.control.answers.set(address(2), [new ZerionError('network')]);
  w.control.answers.set(address(3), [new ZerionError('rate-limited', 2 * 86_400_000)]);
  await w.sync(31 * MINUTE);
  const at = w.clock.at;
  assert.equal(nextOf(1), at + 10_000);
  assert.equal(nextOf(2), at + 5 * MINUTE);
  assert.equal(nextOf(3), at + 86_400_000);
  const summary = w.row()!;
  assert.deepEqual([summary.value, summary.status], [300, '部分地址未更新 · 保留旧值']);
  assert.match(summary.error!, /钱包1：Zerion 正在准备/);
  assert.match(summary.error!, /钱包2：Zerion 读取失败/);

  // 429 on the first due wallet: the second is not asked this round.
  w.control.reads.length = 0;
  w.control.answers.set(address(1), [new ZerionError('rate-limited', null)]);
  await w.sync(6 * MINUTE);
  assert.deepEqual(w.control.reads.map(r => r.address), [address(1)]);
  assert.equal(nextOf(1), w.clock.at + 30 * MINUTE);
  assert.ok(evmWalletDue(w.state().wallets.find(x => x.id === uuid(2))!, w.clock.at));

  w.control.reads.length = 0;
  w.control.answers.set(address(2), [new ZerionError('unauthorized')]);
  let view = await w.sync();
  assert.deepEqual(w.control.reads.map(r => r.address), [address(2)]);
  assert.match(view.evmWallets!.key.error!, /HTTP 401/);
  for (const n of [1, 2]) assert.ok(nextOf(n) >= w.clock.at + 30 * MINUTE);
  assert.equal(nextOf(3), at + 86_400_000, '更晚的重读时间不提前');
  assert.match(w.row()!.error!, /Zerion API Key：/);
  w.control.reads.length = 0;
  await w.sync(29 * MINUTE);
  assert.equal(w.control.reads.length, 0);

  view = await w.store.saveEvmKey({ apiKey: OTHER_KEY });
  assert.equal(view.evmWallets!.key.error, null);
  await w.sync();
  assert.deepEqual(w.control.reads.map(r => r.address).sort(), [address(1), address(2), address(3)]);
  assert.ok(w.control.reads.every(r => r.key === OTHER_KEY));
  assert.deepEqual([w.row()!.status, w.row()!.error], ['只读同步 · 3 个地址', undefined]);
});

test('竞争：添加实读期间另一写者加入同地址，迟到写入被拒绝且不重复计值', async t => {
  const w = setup(t);
  await w.store.saveEvmKey({ apiKey: KEY });
  const entered = deferred(), resume = deferred();
  w.control.fallback.set(address(1), async () => { entered.resolve(); await resume.promise; return valued(999); });
  const late = add(w, 1);
  await entered.promise;
  await w.other.add({ id: uuid(2), name: '竞争钱包', walletAddress: address(1).toUpperCase().replace('0X', '0x') });
  resume.resolve();
  await rejects(late, /该地址已添加/);
  assert.deepEqual(w.state().wallets.map(wallet => [wallet.id, wallet.value]), [[uuid(2), 100]]);
  assert.equal(w.row()!.value, 100);
  assert.deepEqual(w.connections().filter(row => row.exchange.startsWith('evm-wallet:')).map(row => row.exchange), ['evm-wallet:' + uuid(2)]);
  assertNoSecrets([w.setting()!, JSON.stringify(w.row())], [address(1)]);
});

test('竞争：添加实读期间 Key 更换，迟到结果与新地址都不保存', async t => {
  const w = setup(t);
  await w.store.saveEvmKey({ apiKey: KEY });
  const entered = deferred(), resume = deferred();
  w.control.fallback.set(address(1), async () => { entered.resolve(); await resume.promise; return valued(999); });
  const late = add(w, 1);
  await entered.promise;
  await w.other.saveKey(OTHER_KEY);
  resume.resolve();
  await rejects(late, /Zerion API Key 已更换/);
  assert.deepEqual(w.state().wallets, []);
  assert.equal(w.state().key.label, 'C3D4');
  assert.equal(w.row(), undefined);
  assert.equal(w.connections().some(row => row.exchange.startsWith('evm-wallet:')), false);
});

test('竞争：同步实读期间删除最后一个地址，旧估值和孤儿汇总行都不得写回', async t => {
  const w = setup(t);
  await w.store.saveEvmKey({ apiKey: KEY });
  await add(w, 1);
  const entered = deferred(), resume = deferred();
  w.control.fallback.set(address(1), async () => { entered.resolve(); await resume.promise; return valued(999); });
  const late = w.sync(31 * MINUTE);
  await entered.promise;
  await w.other.deleteWallet(uuid(1));
  resume.resolve();
  await late;
  assert.deepEqual(w.state().wallets, []);
  assert.equal(w.row(), undefined);
  assert.equal(w.connections().some(row => row.exchange.startsWith('evm-wallet:')), false);
  const latest = w.peek(db => db.prepare("SELECT data FROM snapshots WHERE date GLOB '[0-9]*' ORDER BY date DESC LIMIT 1").get<{ data: string }>())!;
  assert.equal(latest.data.includes('"mode":"evm-wallet"'), false, '最新快照没有孤儿汇总行');
});

test('竞争：同步实读期间删除 Key，迟到估值不得写回且地址保持断开旧值', async t => {
  const w = setup(t);
  await w.store.saveEvmKey({ apiKey: KEY });
  await add(w, 1);
  const before = w.state().wallets[0]!;
  const entered = deferred(), resume = deferred();
  w.control.fallback.set(address(1), async () => { entered.resolve(); await resume.promise; return valued(999); });
  const late = w.sync(31 * MINUTE);
  await entered.promise;
  await w.other.deleteKey();
  resume.resolve();
  await late;
  assert.deepEqual(w.state().wallets[0], before);
  assert.equal(w.connections().some(row => row.exchange === 'zerion'), false);
  assert.deepEqual([w.row()!.value, w.row()!.status], [100, '已断开 · 保留旧值']);
});

test('竞争：同步实读期间同编号地址密文被替换，旧地址结果被丢弃', async t => {
  const w = setup(t);
  await w.store.saveEvmKey({ apiKey: KEY });
  await add(w, 1);
  const before = w.state().wallets[0]!;
  const entered = deferred(), resume = deferred();
  w.control.fallback.set(address(1), async () => { entered.resolve(); await resume.promise; return valued(999); });
  const late = w.sync(31 * MINUTE);
  await entered.promise;
  const connection = 'evm-wallet:' + uuid(1);
  const replacement = w.vault.seal({ walletAddress: address(2) }, connection);
  w.writable(db => db.prepare('UPDATE connections SET encrypted = ? WHERE exchange = ?').bind(replacement, connection).run());
  resume.resolve();
  await late;
  assert.deepEqual(w.state().wallets[0], before);
  assert.equal(w.row()!.value, 100);
  assert.equal((w.vault.unseal(replacement, connection) as { walletAddress: string }).walletAddress, address(2));
});

test('Zerion Key 解密失败：固定文案、全部地址退避 30 分钟，不发请求且不影响其他数据源', async t => {
  const w = setup(t);
  await w.store.saveEvmKey({ apiKey: KEY });
  for (const n of [1, 2]) await add(w, n);
  w.writable(db => db.prepare("UPDATE connections SET encrypted = 'damaged-secret' WHERE exchange = 'zerion'").run());
  w.control.reads.length = 0;
  w.control.quoteReads = 0;
  const view = await w.sync(31 * MINUTE);
  assert.equal(w.control.reads.length, 0);
  assert.equal(w.control.quoteReads, 1, '行情数据源仍完成本轮读取');
  assert.match(view.evmWallets!.key.error!, /^Zerion API Key 无法读取，请重新保存 Key$/);
  const held = w.clock.at + 30 * MINUTE;
  assert.deepEqual(w.state().wallets.map(wallet => [wallet.value, Date.parse(wallet.nextAttemptAt!)]), [[100, held], [100, held]]);
  assert.equal(w.row()!.value, 200);
  assert.match(w.row()!.error!, /Zerion API Key 无法读取/);
  const latest = w.peek(db => db.prepare("SELECT data FROM snapshots WHERE date GLOB '[0-9]*' ORDER BY date DESC LIMIT 1").get<{ data: string }>())!;
  assertNoSecrets([JSON.stringify(view), w.setting()!, latest.data], [address(1), address(2)]);
});

test('单个地址解密失败：保留旧值并退避 30 分钟，其他地址与数据源照常同步，不泄露秘密', async t => {
  const w = setup(t);
  await w.store.saveEvmKey({ apiKey: KEY });
  for (const n of [1, 2]) await add(w, n);
  w.writable(db => db.prepare("UPDATE connections SET encrypted = 'damaged-address' WHERE exchange = ?").bind('evm-wallet:' + uuid(1)).run());
  w.control.fallback.set(address(2), valued(222));
  w.control.reads.length = 0;
  w.control.quoteReads = 0;
  const view = await w.sync(31 * MINUTE);
  assert.deepEqual(w.control.reads.map(read => read.address), [address(2)]);
  assert.equal(w.control.quoteReads, 1, '行情数据源仍完成本轮读取');
  const [broken, healthy] = w.state().wallets;
  assert.deepEqual([broken!.value, broken!.error, Date.parse(broken!.nextAttemptAt!)], [100, '地址无法读取，请删除后重新添加', w.clock.at + 30 * MINUTE]);
  assert.deepEqual([healthy!.value, healthy!.error], [222, null]);
  assert.deepEqual([w.row()!.value, w.row()!.status], [322, '部分地址未更新 · 保留旧值']);
  const latest = w.peek(db => db.prepare("SELECT data FROM snapshots WHERE date GLOB '[0-9]*' ORDER BY date DESC LIMIT 1").get<{ data: string }>())!;
  assertNoSecrets([JSON.stringify(view), w.setting()!, latest.data, ...w.connections().map(row => row.encrypted)], [address(1), address(2)]);
});

test('原表导入保留 EVM 钱包汇总行；HTTP 接口要登录与页面标记，严格校验，任何回应不含完整地址与 Key', async t => {
  const w = setup(t, { emptyExample: true });
  const h = createHarness();
  bindAccounts(h.ex);
  const server = createExecutorServer({ executor: h.ex, accessToken: 'evm-http-token-0001', session: 'evm-http-session-0001', views: { asset: w.store } });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const texts: string[] = [];
  try {
    const anonymous = await fetch(base + '/api/asset/evm-wallets/key', { method: 'POST', headers: { 'x-pa-executor': '1', 'content-type': 'application/json' }, body: JSON.stringify({ apiKey: KEY }) });
    assert.ok(anonymous.status === 401 || anonymous.status === 403, String(anonymous.status));
    const cookie = ((await fetch(`${base}/login?token=evm-http-token-0001`, { redirect: 'manual' })).headers.get('set-cookie') ?? '').split(';')[0]!;
    const post = async (path: string, body: unknown, headers: Record<string, string> = { 'x-pa-executor': '1', 'content-type': 'application/json' }) => {
      const response = await fetch(base + path, { method: 'POST', headers: { cookie, ...headers }, body: JSON.stringify(body) });
      const text = await response.text(); texts.push(text);
      return { status: response.status, body: JSON.parse(text) as Record<string, unknown> };
    };
    const ledger = async () => (await fetch(base + '/api/asset/ledger', { headers: { cookie } })).json();
    assert.equal((await post('/api/asset/evm-wallets/key', { apiKey: KEY }, { 'content-type': 'application/json' })).status, 403);
    for (const [path, body] of [
      ['/api/asset/evm-wallets/key', { apiKey: 'short' }], ['/api/asset/evm-wallets/key', { apiKey: KEY, extra: 1 }],
      ['/api/asset/evm-wallets/key/delete', { force: true }],
      ['/api/asset/evm-wallets/add', { id: uuid(1), name: 'A', walletAddress: '0x1234' }], ['/api/asset/evm-wallets/add', { id: 'x', name: 'A', walletAddress: address(1) }],
      ['/api/asset/evm-wallets/add', { id: uuid(1), name: 'x'.repeat(41), walletAddress: address(1) }],
      ['/api/asset/evm-wallets/edit', { id: uuid(1), name: '' }], ['/api/asset/evm-wallets/delete', { id: uuid(1), walletAddress: address(1) }],
    ] as const) {
      const answer = await post(path, body);
      assert.deepEqual([answer.status, answer.body.code], [400, 'invalid_input'], path + ' ' + JSON.stringify(body).slice(0, 40));
    }
    w.control.verify = new ZerionError('unauthorized');
    const refused = await post('/api/asset/evm-wallets/key', { apiKey: KEY });
    assert.deepEqual([refused.status, refused.body.code], [400, 'asset_rejected']);
    w.control.verify = null;
    const saved = await post('/api/asset/evm-wallets/key', { apiKey: KEY });
    assert.equal(saved.status, 200);
    assert.deepEqual(saved.body, await ledger());
    const added = await post('/api/asset/evm-wallets/add', { id: uuid(1), name: '主钱包', walletAddress: address(1) });
    assert.equal(added.status, 200);
    assert.equal((added.body.evmWallets as { wallets: unknown[] }).wallets.length, 1);
    assert.equal((await post('/api/asset/evm-wallets/edit', { id: uuid(1), name: '冷钱包' })).status, 200);
    const duplicate = await post('/api/asset/evm-wallets/add', { id: uuid(2), name: '副本', walletAddress: address(1) });
    assert.deepEqual([duplicate.status, duplicate.body.code], [400, 'asset_rejected']);
    texts.push(JSON.stringify(await ledger()), JSON.stringify(await (await fetch(base + '/api/asset/history', { headers: { cookie } })).json()));

    const wb = {
      source: '实盘统计.xlsx', sheet: 'Sheet1', startedAt: dayBefore(NOW, 3), baselineId: 'H1', baselineDate: dayBefore(NOW, 5), fx: 7.2,
      periods: [{ id: 'H1', date: dayBefore(NOW, 5), total: 18_900, fx: 7.2, cny: 18_900 * 7.2, future: false, rowSum: 18_900, difference: 0, rows: [
        { id: 'row-2', project: 'bybit', kind: '交易所', quantity: null, price: null, value: 12_000, cell: 'G2', formula: null },
        { id: 'row-3', project: 'aster', kind: '交易所', quantity: null, price: null, value: 6_000, cell: 'G3', formula: null },
        { id: 'row-4', project: 'virtual', kind: 'VIRTUAL', quantity: 1000, price: 0.9, value: 900, cell: 'G4', formula: null },
      ] }],
    };
    const preview = await w.store.importSource({ source: wb, apply: false });
    assert.equal(preview.preview, true);
    if (preview.preview) assert.ok(preview.summary.retained.includes('EVM 钱包 已同步余额（额外保留）'));
    const current = w.peek(db => currentLedger(db, w.clock.at));
    const previous = w.peek(db => JSON.parse(db.prepare("SELECT value FROM settings WHERE key = 'source-ledger'").get<{ value: string }>()!.value));
    assert.equal(importPlan(parseSource(wb), current, previous, w.clock.at).ledger.assets.find(a => a.mode === 'evm-wallet')?.value, 100);

    const deleted = await post('/api/asset/evm-wallets/delete', { id: uuid(1) });
    assert.equal(deleted.status, 200);
    assert.equal((deleted.body.rows as Asset[]).some(a => a.mode === 'evm-wallet'), false);
    assert.equal((await post('/api/asset/evm-wallets/key/delete', {})).status, 200);
    const snapshots = w.peek(db => db.prepare('SELECT data FROM snapshots').rows<{ data: string }>().map(r => r.data));
    assertNoSecrets([...texts, w.setting()!, ...snapshots], [address(1)]);
  } finally { await new Promise(resolve => server.close(resolve)); h.dispose(); }
});
