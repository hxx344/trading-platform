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
  aggregateEvmWallets, emptyEvmCooldown, emptyEvmWallets, EVM_MANUAL_COOLDOWN_MS, evmRateLimitRemainingMs, evmRetryMs, evmWalletCooldownRemainingMs, evmWalletDue,
  isEvmPortfolioFailure, nextEvmCapReward, readEvmCooldown, readEvmWallets, type EvmCapRewardsRead, type EvmWalletState,
} from '../src/asset/evm-wallets.ts';
import { AssetConflict } from '../src/asset/sync-lock.ts';
import { createReadTokens } from '../src/read-token.ts';
import { ZerionError, ZERION_ERRORS, type ZerionRead } from '../src/asset/sources/zerion.ts';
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
type Answer = ZerionRead | ZerionError | ((addr: string, signal?: AbortSignal) => Promise<ZerionRead>);
const valued = (total: number, coin = 'ETH'): ZerionRead => ({ total, details: [{ coin, account: 'Ethereum · 钱包 · 余额', quantity: 1, price: total, value: total }], updatedAt: new Date(NOW).toISOString() });

function setup(t: TestContext, { emptyExample = false, spacingMs = 0, sleepAdvance = true, budgetMs, capRewards }: { emptyExample?: boolean; spacingMs?: number; sleepAdvance?: boolean; budgetMs?: number; capRewards?: () => EvmCapRewardsRead | null } = {}) {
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
    reads: [] as { key: string; address: string }[], modes: [] as string[], sleeps: [] as number[], quoteReads: 0,
  };
  const iso = () => new Date(clock.at).toISOString();
  const sources: Partial<AssetSources> = {
    async quotes() { control.quoteReads++; const at = iso(); return { VIRTUAL: { price: 1, at, source: 'test' }, USDC: { price: 1, at, source: 'test' }, USDT: { price: 1, at, source: 'test' } }; },
    async yuanQuote(): Promise<{ rate: number; status: FxStatus }> { return { rate: 7.2, status: { source: 'Coinbase', fetchedAt: iso(), rateDate: null, error: null } }; },
    async verifyZerionKey(apiKey) { control.verified.push(apiKey); if (control.verify) throw control.verify; },
    async readZerionPositions(apiKey, addr, signal, mode = 'positions') {
      control.reads.push({ key: apiKey, address: addr });
      control.modes.push(mode);
      const queued = control.answers.get(addr);
      const answer = queued?.length ? queued.shift()! : control.fallback.get(addr) ?? valued(100);
      if (answer instanceof ZerionError) throw answer;
      if (typeof answer === 'function') return answer(addr, signal);
      return { ...answer, updatedAt: iso(), summaryOnly: mode === 'portfolio' };
    },
  };
  const openStore = () => createAssetStore(file, {
    now: () => clock.at, fetch: async () => { throw new Error('no network in tests'); }, sources,
    evm: { spacingMs, ...(budgetMs !== undefined ? { budgetMs } : {}), sleep: async ms => { control.sleeps.push(ms); if (sleepAdvance) clock.at += ms; } },
    ...(capRewards ? { capRewards } : {}),
  });
  const store = openStore();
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
    file, store, openStore, control, clock, writable, peek, setting, state, row, connections, sync, vault,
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
  assert.equal(evmRetryMs({ kind: 'rate-limited', retryAfterMs: 60_000 }), 5 * MINUTE);
  assert.equal(evmRetryMs({ kind: 'rate-limited', retryAfterMs: null }), 5 * MINUTE);
  assert.equal(evmRetryMs({ kind: 'quota-exhausted', retryAfterMs: null }), 30 * MINUTE);
  assert.equal(evmRetryMs({ kind: 'quota-exhausted', retryAfterMs: 3 * 3_600_000 }), 3 * 3_600_000);
  assert.equal(evmRetryMs({ kind: 'month-exhausted', retryAfterMs: 10 * 86_400_000 }), 10 * 86_400_000);
  assert.equal(evmRetryMs({ kind: 'ip-limited', retryAfterMs: 3 * 3_600_000 }), 3 * 3_600_000);
  assert.equal(evmRetryMs({ kind: 'rate-limited', retryAfterMs: 3 * 3_600_000 }), 3 * 3_600_000);
  assert.equal(evmRetryMs({ kind: 'rate-limited', retryAfterMs: 3 * 86_400_000 }), 86_400_000);
  assert.equal(evmRetryMs({ kind: 'network', retryAfterMs: null }), 5 * MINUTE);
  assert.equal(evmRetryMs({ kind: 'server', retryAfterMs: null }), 5 * MINUTE);
  assert.equal(evmRetryMs({ kind: 'invalid', retryAfterMs: null }), 30 * MINUTE);
  assert.equal(isEvmPortfolioFailure(null), false);
  assert.equal(isEvmPortfolioFailure(ZERION_ERRORS['rate-limited']), false);
  assert.equal(isEvmPortfolioFailure(ZERION_ERRORS.rejected), true);
  assert.equal(isEvmPortfolioFailure(ZERION_ERRORS.invalid), true);
  assert.equal(isEvmPortfolioFailure(new ZerionError('invalid', null, false, 'portfolio_reconcile').message), true);
  assert.equal(isEvmPortfolioFailure(new ZerionError('invalid', null, false, 'too_many_positions').message), false);
  assert.equal(isEvmPortfolioFailure(new ZerionError('invalid', null, false, 'duplicate_conflict').message), false);

  assert.deepEqual(readEvmCooldown(undefined), emptyEvmCooldown());
  assert.deepEqual(readEvmCooldown('{bad'), emptyEvmCooldown());
  assert.deepEqual(readEvmCooldown(JSON.stringify({ wallets: { bad: 1, [uuid(1)]: NOW, [uuid(2)]: -1 }, rateLimitedUntil: NOW + 60_000 })), {
    wallets: { [uuid(1)]: NOW }, rateLimitedUntil: NOW + 60_000,
  });
  const cd = { wallets: { [uuid(1)]: NOW }, rateLimitedUntil: NOW + 5 * MINUTE };
  assert.equal(evmWalletCooldownRemainingMs({ id: uuid(1), lastSync: new Date(NOW).toISOString(), nextAttemptAt: new Date(NOW + 30 * MINUTE).toISOString() }, cd, NOW + 4_000), EVM_MANUAL_COOLDOWN_MS - 4_000);
  assert.equal(evmWalletCooldownRemainingMs({ id: uuid(1), lastSync: new Date(NOW).toISOString(), nextAttemptAt: new Date(NOW + 30 * MINUTE).toISOString() }, cd, NOW + 10_000), 0);
  // Resetting nextAttemptAt to null (after saving a new key) or clock skew never locks out manual refresh.
  assert.equal(evmWalletCooldownRemainingMs({ id: uuid(1), lastSync: new Date(NOW).toISOString(), nextAttemptAt: null }, cd, NOW + 1_000), 0);
  assert.equal(evmWalletCooldownRemainingMs({ id: uuid(1), lastSync: new Date(NOW).toISOString(), nextAttemptAt: new Date(NOW + 30 * MINUTE).toISOString() }, cd, NOW - 5_000), 0);
  assert.equal(evmRateLimitRemainingMs(emptyEvmWallets(), cd, NOW + MINUTE), 4 * MINUTE);
  // Persisted cooldown is the single source of truth; legacy wallet errors only apply when fallbackToWallets is true.
  const legacy429 = {
    key: { label: 'A1B2', error: null, lastSync: new Date(NOW).toISOString() },
    wallets: [{ id: uuid(1), name: 'W1', label: '0001', value: 100, details: [], updatedAt: new Date(NOW).toISOString(), lastSync: new Date(NOW).toISOString(), nextAttemptAt: new Date(NOW + 30 * MINUTE).toISOString(), error: ZERION_ERRORS['rate-limited'] }],
  };
  assert.equal(evmRateLimitRemainingMs(legacy429, emptyEvmCooldown(), NOW + MINUTE, false), 0);
  assert.equal(evmRateLimitRemainingMs(legacy429, emptyEvmCooldown(), NOW + MINUTE, true), 29 * MINUTE);
  const legacyQuota = { ...legacy429, wallets: legacy429.wallets.map(x => ({ ...x, error: ZERION_ERRORS['quota-exhausted'] })) };
  assert.equal(evmRateLimitRemainingMs(legacyQuota, emptyEvmCooldown(), NOW + MINUTE, true), 29 * MINUTE);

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

  // Cap Pendle YT 累计 $CAP：按价格计入地址与汇总值，明细排在该地址最前；无价时只列数量、不计入。
  const capped = aggregateEvmWallets({ ...emptyEvmWallets(), wallets: [wallet(1, { capReward: { quantity: 1000, price: 0.05, at } }), wallet(2)] }, true, ok, allocate, at)!;
  assert.equal(capped.value, 350);
  assert.deepEqual(capped.details![0], { coin: 'CAP', account: 'W1 / Ethereum · Cap Pendle YT · 累计 $CAP 奖励', quantity: 1000, price: 0.05, value: 50 });
  const unpriced = aggregateEvmWallets({ ...emptyEvmWallets(), wallets: [wallet(1, { capReward: { quantity: 1000, price: null, at } })] }, true, ok, allocate, at)!;
  assert.deepEqual([unpriced.value, unpriced.details![0]!.value, unpriced.details![0]!.quantity], [100, 0, 1000]);
  const neverValued = aggregateEvmWallets({ ...emptyEvmWallets(), wallets: [wallet(1, { value: null, details: [], capReward: { quantity: 10, price: 1, at } })] }, true, ok, allocate, at)!;
  assert.equal(neverValued.value, null, 'Zerion 未估值的地址仍算估值缺失');
  assert.equal(readEvmWallets(JSON.stringify({ wallets: [{ id: uuid(1), name: 'A', capReward: { quantity: -1, price: 1 } }] })).wallets[0]!.capReward, null);

  const read = (accruedCap: number | null, priceUsd: number | null): EvmCapRewardsRead => ({ wallets: [{ id: uuid(1), accruedCap }], priceUsd, at: NOW });
  const first = nextEvmCapReward({ id: uuid(1) }, read(12.34567, 0.05))!;
  assert.deepEqual(first, { quantity: 12.3457, price: 0.05, at });
  assert.equal(nextEvmCapReward({ id: uuid(1), capReward: first }, read(12.34567, 0.05)), first, '无变化时返回原对象');
  assert.deepEqual(nextEvmCapReward({ id: uuid(1), capReward: first }, { ...read(12.34567, 0.05), at: NOW + 6 * MINUTE }), { ...first, at: new Date(NOW + 6 * MINUTE).toISOString() }, '未变也定期刷新时间');
  assert.equal(nextEvmCapReward({ id: uuid(1) }, read(0.00001, 0.05)), null, '舍入为 0 不加空行');
  const stale = aggregateEvmWallets({ ...emptyEvmWallets(), wallets: [wallet(1, { capReward: { quantity: 1000, price: 0.05, at: new Date(NOW - 46 * MINUTE).toISOString() } })] }, true, ok, allocate, at)!;
  assert.deepEqual([stale.value, stale.status, stale.error], [150, '部分地址未更新 · 保留旧值', 'W1：Cap YT 累计 $CAP 未更新 · 保留旧值']);
  assert.equal(nextEvmCapReward({ id: uuid(1), capReward: first }, read(null, 0.06)), first, '未知数量保留旧值');
  assert.equal(nextEvmCapReward({ id: uuid(2), capReward: first }, read(99, 0.06)), first, '未包含的地址保留旧值');
  assert.equal(nextEvmCapReward({ id: uuid(1), capReward: first }, read(20, null))!.price, 0.05, '缺价沿用上次价格');
  assert.equal(nextEvmCapReward({ id: uuid(1) }, read(0, 0.05)), null, '从未累计不加空行');
});

test('同步带入 Cap YT 累计 $CAP：每轮更新数量与价格并计入总额，Zerion 重读不覆盖，Cap 数据缺失时保留', async t => {
  let current: EvmCapRewardsRead | null = null;
  const w = setup(t, { capRewards: () => current });
  await w.store.saveEvmKey({ apiKey: KEY });
  await add(w, 1);
  assert.equal(w.row()!.value, 100);
  current = { wallets: [{ id: uuid(1), accruedCap: 2000 }], priceUsd: 0.05, at: NOW };
  await w.sync();
  assert.equal(w.row()!.value, 200);
  assert.equal(w.row()!.details![0]!.coin, 'CAP');
  current = { wallets: [{ id: uuid(1), accruedCap: 3000 }], priceUsd: 0.05, at: NOW };
  await w.sync(31 * MINUTE);
  assert.equal(w.control.reads.length > 0, true, 'Zerion 已重读');
  assert.equal(w.row()!.value, 250);
  current = null;
  await w.sync();
  assert.equal(w.row()!.value, 250, 'Cap YT 无数据时保留上次累计');
  const daily = w.peek(db => db.prepare("SELECT data FROM snapshots WHERE date GLOB '[0-9]*' ORDER BY date DESC LIMIT 1").get<{ data: string }>())!;
  assert.ok((JSON.parse(daily.data).assets as Asset[]).some(a => a.mode === 'evm-wallet' && a.value === 250), '日快照含累计 $CAP');
  const view = await w.store.ledger();
  assert.equal('capReward' in view.evmWallets!.wallets[0]!, false);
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

  const reads = w.control.reads.length;
  await rejects(add(w, 10), /限流退避期/);
  await rejects(w.store.refreshEvmWallets({}), /限流退避期/);
  assert.equal(w.control.reads.length, reads);
  w.clock.at += 5 * MINUTE;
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

test('首次添加限流后标准汇总无效或被拒，下一次恢复明细，无需等其他已保存地址同步', async t => {
  const w = setup(t);
  for (const reason of ['invalid', 'rejected'] as const) {
    await w.store.saveEvmKey({ apiKey: KEY });
    w.control.modes.length = 0;
    w.control.answers.set(address(1), [new ZerionError('rate-limited', MINUTE), new ZerionError(reason), valued(105)]);
    await assert.rejects(add(w, 1), { code: 'rate_limited' });
    w.clock.at += 5 * MINUTE;
    await rejects(add(w, 1), new RegExp(ZERION_ERRORS[reason].slice(0, 10)));
    assert.equal(w.state().wallets.length, 0);
    const view = await add(w, 1);
    assert.deepEqual(w.control.modes, ['positions', 'portfolio', 'positions']);
    assert.equal(view.evmWallets?.wallets[0].value, 105);
    await w.store.deleteEvmWallet({ id: uuid(1) });
  }
});

test('首次添加的迟到限流或汇总失败不能覆盖替换 Key 的限流窗口', async t => {
  const w = setup(t);
  for (const summary of [false, true]) {
    await w.store.saveEvmKey({ apiKey: KEY });
    if (summary) {
      w.control.answers.set(address(1), [new ZerionError('rate-limited', MINUTE)]);
      await assert.rejects(add(w, 1), { code: 'rate_limited' });
      w.clock.at += 5 * MINUTE;
    }
    w.control.answers.set(address(1), [async () => {
      await w.other.saveKey(OTHER_KEY);
      throw new ZerionError(summary ? 'invalid' : 'month-exhausted');
    }]);
    await assert.rejects(add(w, 1), { code: 'busy' });
    assert.equal(w.state().wallets.length, 0);
    await add(w, 1);
    assert.equal(w.control.reads.at(-1)?.key, OTHER_KEY);
    assert.equal(w.control.modes.at(-1), 'positions');
    await w.store.deleteEvmWallet({ id: uuid(1) });
  }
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

test('同步遇短暂 429：本轮按 Retry-After 补读一次，成功即不退避；当日额度用完不补读并退避到重置', async t => {
  const w = setup(t);
  await w.store.saveEvmKey({ apiKey: KEY });
  for (const n of [1, 2]) await add(w, n);
  const walletOf = (n: number) => w.state().wallets.find(x => x.id === uuid(n))!;
  w.control.reads.length = 0;
  w.control.sleeps.length = 0;
  w.control.answers.set(address(2), [new ZerionError('rate-limited', 1000, true)]);
  await w.sync(31 * MINUTE);
  assert.deepEqual(w.control.reads.map(r => r.address), [address(1), address(2), address(2)]);
  assert.deepEqual(w.control.sleeps, [2000]);
  assert.deepEqual(w.control.modes.slice(-3), ['positions', 'positions', 'positions']);
  assert.equal(walletOf(2).error, null);
  assert.equal(Date.parse(walletOf(2).nextAttemptAt!), w.clock.at + 30 * MINUTE);

  // Retry-After longer than 30 s: no in-round retry, 5-minute backoff, the round stops.
  w.control.reads.length = 0;
  w.control.sleeps.length = 0;
  w.control.answers.set(address(1), [new ZerionError('rate-limited', 60_000)]);
  await w.sync(31 * MINUTE);
  assert.deepEqual(w.control.reads.map(r => r.address), [address(1)]);
  assert.deepEqual(w.control.sleeps, []);
  assert.equal(Date.parse(walletOf(1).nextAttemptAt!), w.clock.at + 5 * MINUTE);

  // Daily quota spent: no in-round retry, backoff to the reset, manual refresh blocked.
  w.control.reads.length = 0;
  w.control.answers.set(address(2), [new ZerionError('quota-exhausted', 3 * 3_600_000)]);
  await w.sync(31 * MINUTE);
  assert.deepEqual(w.control.reads.map(r => r.address), [address(2)]);
  assert.equal(Date.parse(walletOf(2).nextAttemptAt!), w.clock.at + 3 * 3_600_000);
  assert.match(walletOf(2).error!, /当日请求额度已用完/);
  await rejects(w.store.refreshEvmWallets({}), /限流退避期/);

  // No room left in the budget for the wait: no retry, plain backoff.
  const tight = setup(t, { budgetMs: 2_500 });
  await tight.store.saveEvmKey({ apiKey: KEY });
  await add(tight, 1);
  tight.control.reads.length = 0;
  tight.control.answers.set(address(1), [new ZerionError('rate-limited', null)]);
  await tight.sync(31 * MINUTE);
  assert.deepEqual(tight.control.reads.map(r => r.address), [address(1)]);
  assert.deepEqual(tight.control.sleeps, []);
  assert.equal(Date.parse(tight.state().wallets[0]!.nextAttemptAt!), tight.clock.at + 5 * MINUTE);
});

test('两个地址明细受限后改用标准净值，同一 Key 共用窗口，到期恢复明细且手动读取不延长窗口', async t => {
  const w = setup(t);
  await w.store.saveEvmKey({ apiKey: KEY });
  for (const n of [1, 2]) await add(w, n);
  w.control.modes.length = 0;
  w.control.answers.set(address(1), [new ZerionError('rate-limited'), valued(105, 'USD')]);
  w.control.answers.set(address(2), [valued(215, 'USD')]);
  const view = await w.sync(31 * MINUTE);
  const switchedAt = w.clock.at;
  assert.deepEqual(w.control.modes, ['positions', 'portfolio', 'portfolio']);
  assert.deepEqual(w.control.sleeps, [3000]);
  assert.ok(view.evmWallets?.wallets.every(wallet => wallet.summaryOnly && wallet.error === null));
  assert.equal(w.row()?.value, 320);
  assert.equal(w.row()?.evmSummaryOnly, true);
  assert.deepEqual(w.row()?.details?.map(d => d.coin), ['USD', 'USD']);
  assert.equal(view.evmWallets?.rateLimitedUntil, undefined);
  w.clock.at += 60 * MINUTE;
  const reopened = w.openStore();
  try { await reopened.refreshEvmWallets({ id: uuid(2) }); }
  finally { reopened.close(); }
  await add(w, 3);
  assert.deepEqual(w.control.modes.slice(-2), ['portfolio', 'portfolio']);
  w.clock.at = switchedAt + 360 * MINUTE;
  await w.sync(0);
  assert.deepEqual(w.control.modes.slice(-3), ['positions', 'positions', 'positions']);
  assert.equal(w.row()?.evmSummaryOnly, undefined);
  assert.ok(w.state().wallets.every(wallet => !wallet.summaryOnly && !wallet.error));
});

test('持续 429 跨地址递增退避，显示实际下次读取时间，冷却中自动、手动和添加都不发请求', async t => {
  const w = setup(t);
  await w.store.saveEvmKey({ apiKey: KEY });
  for (const n of [1, 2]) {
    await add(w, n);
    w.control.fallback.set(address(n), new ZerionError('rate-limited'));
  }
  w.control.reads.length = 0;
  const before = w.state().wallets.map(({ lastSync, value, details }) => ({ lastSync, value, details }));
  let advance = 31 * MINUTE;
  for (const [index, minutes] of [5, 10, 20, 40, 60, 60].entries()) {
    const view = await w.sync(advance);
    const until = new Date(w.clock.at + minutes * MINUTE).toISOString();
    assert.equal(view.evmWallets?.rateLimitedUntil, until);
    assert.deepEqual(view.evmWallets?.wallets.map(x => x.nextAttemptAt), [until, until]);
    assert.deepEqual(w.state().wallets.map(({ lastSync, value, details }) => ({ lastSync, value, details })), before);
    assert.equal(w.control.reads.length, index + 2);
    assert.equal(w.control.reads.at(-1)?.address, address(index % 2 + 1));
    await w.sync(MINUTE);
    await rejects(w.store.refreshEvmWallets({}), /限流退避期/);
    await rejects(add(w, 3), /限流退避期/);
    assert.equal(w.control.reads.length, index + 2);
    advance = (minutes - 1) * MINUTE;
  }
  assert.deepEqual(w.control.sleeps, [3000]);
  w.control.fallback.clear();
  await w.sync(advance);
  assert.ok(w.state().wallets.every(wallet => !wallet.error));
  w.control.answers.set(address(1), [new ZerionError('month-exhausted', 3 * 86_400_000)]);
  const view = await w.sync(31 * MINUTE);
  assert.equal(view.evmWallets?.rateLimitedUntil, new Date(w.clock.at + 3 * 86_400_000).toISOString());
  await w.store.saveEvmKey({ apiKey: OTHER_KEY });
  await w.store.refreshEvmWallets({});
  assert.deepEqual(w.control.modes.slice(-2), ['positions', 'positions']);
});

test('明细 429 后标准汇总无效或补读超时，保留原估值和限流证据', async t => {
  for (const timeout of [false, true]) {
    const w = setup(t, { budgetMs: timeout ? 2100 : 40_000 });
    await w.store.saveEvmKey({ apiKey: KEY });
    await add(w, 1);
    w.clock.at += MINUTE;
    const invalid: Answer = timeout ? async (_address, signal) => new Promise((_resolve, reject) => {
      signal?.addEventListener('abort', () => reject(new ZerionError('network')), { once: true });
    }) : new ZerionError('invalid');
    w.control.answers.set(address(1), [new ZerionError('rate-limited', 1000), invalid]);
    const view = await w.store.refreshEvmWallets({});
    assert.deepEqual(w.control.modes, ['positions', 'positions', 'portfolio']);
    assert.equal(view.evmWallets?.rateLimitedUntil, new Date(w.clock.at + 5 * MINUTE).toISOString());
    assert.equal(w.row()?.value, 100);
    assert.equal(w.state().wallets[0].lastSync, new Date(NOW).toISOString());
    assert.match(w.state().wallets[0].error!, timeout ? /429/ : /数据格式/);
  }
});

test('明细限流后在按链读取中停机或换 Key，旧请求不得覆盖新一轮', async t => {
  const w = setup(t);
  await w.store.saveEvmKey({ apiKey: KEY });
  await add(w, 1);
  const before = w.setting();
  const controller = new AbortController();
  w.control.answers.set(address(1), [new ZerionError('rate-limited'), async () => {
    controller.abort();
    throw new ZerionError('rate-limited');
  }]);
  w.clock.at += 31 * MINUTE;
  await w.store.sync({}, { signal: controller.signal });
  assert.deepEqual(w.control.modes.slice(-2), ['positions', 'portfolio']);
  assert.equal(w.setting(), before);
  w.control.answers.set(address(1), [new ZerionError('rate-limited'), async () => {
    await w.other.saveKey(OTHER_KEY);
    throw new ZerionError('month-exhausted', 2 * 86_400_000);
  }]);
  await rejects(w.store.refreshEvmWallets({}), /Key 已变更/);
  const view = await w.store.refreshEvmWallets({});
  assert.equal(view.evmWallets?.rateLimitedUntil, undefined);
  assert.equal(w.control.modes.at(-1), 'positions');
  assert.equal(w.control.reads.at(-1)?.key, OTHER_KEY);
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

  // The key-wide 429 window from wallet 3 stops every auto read; cleared here to go on with the other paths.
  w.control.reads.length = 0;
  await w.sync(6 * MINUTE);
  assert.equal(w.control.reads.length, 0);
  w.writable(db => { db.prepare("UPDATE settings SET value = ? WHERE key = 'evm-wallets-cooldown'").bind(JSON.stringify({ wallets: {}, rateLimitedUntil: null })).run(); });

  // A 429 that stays after the in-round retry on the first due wallet: the second is not asked this round.
  w.control.reads.length = 0;
  w.control.answers.set(address(1), [new ZerionError('rate-limited', null), new ZerionError('rate-limited', null)]);
  await w.sync(6 * MINUTE);
  assert.deepEqual(w.control.reads.map(r => r.address), [address(1), address(1)]);
  assert.equal(nextOf(1), w.clock.at + 5 * MINUTE);
  assert.ok(evmWalletDue(w.state().wallets.find(x => x.id === uuid(2))!, w.clock.at));

  w.control.reads.length = 0;
  await w.sync();
  assert.equal(w.control.reads.length, 0, '退避期内自动同步不再请求其余到期地址');

  w.control.reads.length = 0;
  w.control.answers.set(address(2), [new ZerionError('unauthorized')]);
  let view = await w.sync(5 * MINUTE);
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
  const readTokenDir = mkdtempSync(join(tmpdir(), 'tp-evm-readtoken-'));
  t.after(() => rmSync(readTokenDir, { recursive: true, force: true }));
  const readTokens = createReadTokens({ dir: readTokenDir, now: () => w.clock.at });
  const bearerToken = readTokens.generate({ name: 'evm-ro', scopes: ['portfolio'] }).token;
  const server = createExecutorServer({ executor: h.ex, accessToken: 'evm-http-token-0001', session: 'evm-http-session-0001', readTokens, views: { asset: w.store } });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const texts: string[] = [];
  try {
    const anonymous = await fetch(base + '/api/asset/evm-wallets/key', { method: 'POST', headers: { 'x-pa-executor': '1', 'content-type': 'application/json' }, body: JSON.stringify({ apiKey: KEY }) });
    assert.ok(anonymous.status === 401 || anonymous.status === 403, String(anonymous.status));
    const anonymousRefresh = await fetch(base + '/api/asset/evm-wallets/refresh', { method: 'POST', headers: { 'x-pa-executor': '1', 'content-type': 'application/json' }, body: '{}' });
    assert.equal(anonymousRefresh.status, 401);
    const readOnlyRefresh = await fetch(base + '/api/asset/evm-wallets/refresh', {
      method: 'POST', headers: { authorization: `Bearer ${bearerToken}`, 'x-pa-executor': '1', 'content-type': 'application/json' }, body: '{}',
    });
    assert.equal(readOnlyRefresh.status, 403);
    assert.equal((await readOnlyRefresh.json() as { code?: string }).code, 'read_only');
    const cookie = ((await fetch(`${base}/login?token=evm-http-token-0001`, { redirect: 'manual' })).headers.get('set-cookie') ?? '').split(';')[0]!;
    const { generation } = await w.store.ledger();
    const post = async (path: string, body: unknown, headers: Record<string, string> = { 'x-pa-executor': '1', 'content-type': 'application/json' }) => {
      const input = body && typeof body === 'object' && !Array.isArray(body) ? { generation, ...body } : body;
      const response = await fetch(base + path, { method: 'POST', headers: { cookie, ...headers }, body: JSON.stringify(input) });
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
      ['/api/asset/evm-wallets/refresh', { id: 'not-a-uuid' }], ['/api/asset/evm-wallets/refresh', { id: null }],
      ['/api/asset/evm-wallets/refresh', { force: true }], ['/api/asset/evm-wallets/refresh', []],
    ] as const) {
      const answer = await post(path, body);
      assert.deepEqual([answer.status, answer.body.code], [400, 'invalid_input'], path + ' ' + JSON.stringify(body).slice(0, 40));
    }
    assert.equal((await post('/api/asset/evm-wallets/refresh', {}, { 'content-type': 'application/json' })).status, 403);
    const stale = await post('/api/asset/evm-wallets/key', { apiKey: KEY, generation: 'stale' });
    assert.deepEqual([stale.status, stale.body.code, w.control.verified], [409, 'reimported', []]);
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
    // Immediate manual refresh hits 10s anti-spam cooldown (409); advancing clock refreshes immediately.
    const tooFast = await post('/api/asset/evm-wallets/refresh', { id: uuid(1) });
    assert.deepEqual([tooFast.status, tooFast.body.code], [409, 'cooldown']);
    w.clock.at += 11_000;
    w.control.answers.set(address(1), [valued(250)]);
    const refreshedOne = await post('/api/asset/evm-wallets/refresh', { id: uuid(1) });
    assert.equal(refreshedOne.status, 200);
    assert.equal((refreshedOne.body.rows as Asset[]).find(a => a.mode === 'evm-wallet')?.value, 250);
    w.clock.at += 11_000;
    w.control.answers.set(address(1), [valued(300)]);
    const refreshedAll = await post('/api/asset/evm-wallets/refresh', {});
    assert.equal(refreshedAll.status, 200);
    assert.equal((refreshedAll.body.rows as Asset[]).find(a => a.mode === 'evm-wallet')?.value, 300);
    assert.equal((await post('/api/asset/evm-wallets/edit', { id: uuid(1), name: '冷钱包' })).status, 200);
    const duplicate = await post('/api/asset/evm-wallets/add', { id: uuid(2), name: '副本', walletAddress: address(1) });
    assert.deepEqual([duplicate.status, duplicate.body.code], [400, 'asset_rejected']);
    w.control.answers.set(address(2), [new ZerionError('quota-exhausted', 60 * MINUTE)]);
    const limited = await post('/api/asset/evm-wallets/add', { id: uuid(2), name: '另一地址', walletAddress: address(2) });
    assert.deepEqual([limited.status, limited.body.code], [409, 'rate_limited']);
    assert.match(String(limited.body.message), /当日请求额度已用完.*地址未添加/);
    assert.equal(w.state().wallets.length, 1);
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
    assert.equal(importPlan(parseSource(wb), current, previous, w.clock.at).ledger.assets.find(a => a.mode === 'evm-wallet')?.value, 300);

    const deleted = await post('/api/asset/evm-wallets/delete', { id: uuid(1) });
    assert.equal(deleted.status, 200);
    assert.equal((deleted.body.rows as Asset[]).some(a => a.mode === 'evm-wallet'), false);
    assert.equal((await post('/api/asset/evm-wallets/key/delete', {})).status, 200);
    const snapshots = w.peek(db => db.prepare('SELECT data FROM snapshots').rows<{ data: string }>().map(r => r.data));
    assertNoSecrets([...texts, w.setting()!, ...snapshots], [address(1)]);
  } finally { await new Promise(resolve => server.close(resolve)); h.dispose(); }
});

test('手动更新：单地址与全部刷新绕过 30 分钟间隔并重排下次读取，更新当日快照，10 秒内防连点', async t => {
  const w = setup(t);
  await rejects(w.store.refreshEvmWallets({}), /请先保存 Zerion API Key/);
  await w.store.saveEvmKey({ apiKey: KEY });
  await rejects(w.store.refreshEvmWallets({}), /尚未添加 EVM 地址/);
  await rejects(w.store.refreshEvmWallets({ id: uuid(9) }), /未找到该 EVM 地址/);

  w.control.fallback.set(address(1), valued(100));
  w.control.fallback.set(address(2), valued(200));
  await add(w, 1, '钱包一');
  await add(w, 2, '钱包二');
  w.control.reads.length = 0;

  // Within 10 s of adding, single and all refreshes are refused with 409 cooldown and send no Zerion calls.
  await assert.rejects(w.store.refreshEvmWallets({ id: uuid(1) }), (error: unknown) => error instanceof AssetConflict && error.code === 'cooldown' && /该地址刚刚更新过/.test(error.message));
  await assert.rejects(w.store.refreshEvmWallets({}), (error: unknown) => error instanceof AssetConflict && error.code === 'cooldown' && /EVM 钱包刚刚更新过/.test(error.message));
  assert.equal(w.control.reads.length, 0);

  // After 11 s (still well inside the 30-minute auto interval), single refresh updates wallet 1 and today's snapshot.
  w.clock.at += 11_000;
  const refreshedAt1 = w.clock.at;
  w.control.answers.set(address(1), [valued(180)]);
  const singleView = await w.store.refreshEvmWallets({ id: uuid(1) });
  assert.deepEqual(w.control.reads.map(r => r.address), [address(1)]);
  assert.equal(w.row()?.value, 380);
  assert.equal(singleView.evmWallets?.wallets[0]?.nextAttemptAt, new Date(refreshedAt1 + 30 * MINUTE).toISOString());
  const snapAfterSingle = w.peek(db => db.prepare("SELECT data FROM snapshots WHERE date = '2026-12-09'").get<{ data: string }>()?.data);
  assert.ok(snapAfterSingle && JSON.parse(snapAfterSingle).assets.find((a: Asset) => a.mode === 'evm-wallet')?.value === 380);

  // Right after refreshing wallet 1, refreshing all skips wallet 1 (in 10 s cooldown) and refreshes only wallet 2.
  w.control.reads.length = 0;
  w.clock.at += 2_000;
  w.control.answers.set(address(2), [valued(260)]);
  await w.store.refreshEvmWallets({});
  assert.deepEqual(w.control.reads.map(r => r.address), [address(2)]);
  assert.equal(w.row()?.value, 440);

  // After 11 s, refreshing all updates both wallets even though neither reached the 30-minute auto interval.
  w.control.reads.length = 0;
  w.clock.at += 11_000;
  w.control.answers.set(address(1), [valued(500)]);
  w.control.answers.set(address(2), [valued(600)]);
  await w.store.refreshEvmWallets({});
  assert.deepEqual(w.control.reads.map(r => r.address), [address(1), address(2)]);
  assert.equal(w.row()?.value, 1_100);
});

test('手动更新失败保护：429 退避期内拒绝并在换 Key 后解除，401 停止本轮并推迟 30 分钟，40 秒预算截断安全', async t => {
  const w = setup(t, { spacingMs: 25_000, sleepAdvance: true });
  await w.store.saveEvmKey({ apiKey: KEY });
  w.control.fallback.set(address(1), valued(100));
  w.control.fallback.set(address(2), valued(200));
  await add(w, 1, '钱包一');
  await add(w, 2, '钱包二');

  // 40-second budget: wallet 1 succeeds, spacingMs (25 s) + wallet 1 read leaves wallet 2 past budget -> partial save.
  w.clock.at += 20_000;
  w.control.reads.length = 0;
  w.control.answers.set(address(1), [async () => { w.clock.at += 20_000; return valued(150); }]);
  await w.store.refreshEvmWallets({});
  assert.deepEqual(w.control.reads.map(r => r.address), [address(1)]);
  assert.equal(w.row()?.value, 350);

  // 429 on wallet 1 stops the round and blocks subsequent manual refresh until backoff expires or key is replaced.
  w.clock.at += 15_000;
  w.control.reads.length = 0;
  w.control.answers.set(address(1), [new ZerionError('rate-limited', 45 * MINUTE)]);
  await w.store.refreshEvmWallets({ id: uuid(1) });
  assert.equal(w.state().wallets[0]?.value, 150);
  assert.match(w.state().wallets[0]?.error ?? '', /429/);

  w.clock.at += 20_000;
  w.control.reads.length = 0;
  await assert.rejects(w.store.refreshEvmWallets({ id: uuid(2) }), (error: unknown) => error instanceof AssetConflict && error.code === 'rate_limited' && /限流退避期/.test(error.message));
  await assert.rejects(w.store.refreshEvmWallets({}), (error: unknown) => error instanceof AssetConflict && error.code === 'rate_limited');
  assert.equal(w.control.reads.length, 0);

  // Saving a new Zerion key clears the 429 window and 10 s cooldown so manual refresh works right away.
  await w.store.saveEvmKey({ apiKey: OTHER_KEY });
  w.control.answers.set(address(1), [valued(170)]);
  await w.store.refreshEvmWallets({ id: uuid(1) });
  assert.equal(w.state().wallets[0]?.value, 170);
  assert.equal(w.state().wallets[0]?.error, null);

  // 401 stops the round, records key error and holds all wallets for 30 minutes.
  w.clock.at += 15_000;
  w.control.reads.length = 0;
  w.control.answers.set(address(2), [new ZerionError('unauthorized')]);
  const authAt = w.clock.at;
  await w.store.refreshEvmWallets({});
  assert.equal(w.control.reads.length, 1);
  assert.match(w.state().key.error ?? '', /401/);
  assert.ok(w.state().wallets.every(wallet => Date.parse(wallet.nextAttemptAt!) >= authAt + 30 * MINUTE));
});

test('手动更新竞争：读取期间 Key 更换、单地址删除或密文替换均拒绝写回', async t => {
  const w = setup(t);
  await w.store.saveEvmKey({ apiKey: KEY });
  w.control.fallback.set(address(1), valued(100));
  await add(w, 1, '钱包一');

  // Key changed mid-read -> 409 busy, stale read discarded.
  w.clock.at += 15_000;
  const gate1 = deferred(), entered1 = deferred();
  w.control.answers.set(address(1), [async () => { entered1.resolve(); await gate1.promise; return valued(999); }]);
  const pendingKey = w.store.refreshEvmWallets({ id: uuid(1) });
  await entered1.promise;
  await w.other.saveKey(OTHER_KEY);
  gate1.resolve();
  await assert.rejects(pendingKey, (error: unknown) => error instanceof AssetConflict && error.code === 'busy' && /Key 已变更/.test(error.message));
  assert.equal(w.row()?.value, 100);

  // Single wallet deleted mid-read -> rejected, no orphan row written back.
  w.clock.at += 15_000;
  const gate2 = deferred(), entered2 = deferred();
  w.control.answers.set(address(1), [async () => { entered2.resolve(); await gate2.promise; return valued(888); }]);
  const pendingDelete = w.store.refreshEvmWallets({ id: uuid(1) });
  await entered2.promise;
  await w.other.deleteWallet(uuid(1));
  gate2.resolve();
  await rejects(pendingDelete, /未找到该 EVM 地址/);
  assert.equal(w.row(), undefined);

  // Single wallet ciphertext replaced mid-read -> 409 busy, stale value discarded.
  await add(w, 2, '钱包二');
  w.clock.at += 15_000;
  const gate3 = deferred(), entered3 = deferred();
  w.control.answers.set(address(2), [async () => { entered3.resolve(); await gate3.promise; return valued(777); }]);
  const pendingReplace = w.store.refreshEvmWallets({ id: uuid(2) });
  await entered3.promise;
  w.writable(db => {
    const sealed = w.vault.seal({ walletAddress: address(3) }, `evm-wallet:${uuid(2)}`);
    db.prepare('UPDATE connections SET encrypted = ? WHERE exchange = ?').bind(sealed, `evm-wallet:${uuid(2)}`).run();
  });
  gate3.resolve();
  await assert.rejects(pendingReplace, (error: unknown) => error instanceof AssetConflict && error.code === 'busy' && /地址已变更/.test(error.message));
  assert.equal(w.row()?.value, 100);

  // Re-import while reading -> 409 reimported, stale value discarded.
  w.clock.at += 15_000;
  const gate4 = deferred(), entered4 = deferred();
  w.control.answers.set(address(3), [async () => { entered4.resolve(); await gate4.promise; return valued(666); }]);
  const pendingReimport = w.store.refreshEvmWallets({ id: uuid(2) });
  await entered4.promise;
  w.writable(db => {
    db.prepare("UPDATE settings SET value = ? WHERE key = 'import-info'").bind(JSON.stringify({ importedAt: new Date(w.clock.at).toISOString(), source: { owner: OWNER } })).run();
  });
  gate4.resolve();
  await assert.rejects(pendingReimport, (error: unknown) => error instanceof AssetConflict && error.code === 'reimported');
  assert.equal(w.row()?.value, 100);
});

test('手动更新 429 跨路径与老数据兼容：解除后不被旧钱包错误复活，换 Key 再遇 401 不误报 429', async t => {
  const w = setup(t);
  await w.store.saveEvmKey({ apiKey: KEY });
  w.control.fallback.set(address(1), valued(100));
  w.control.fallback.set(address(2), valued(200));
  await add(w, 1, '钱包一');
  await add(w, 2, '钱包二');

  // Auto-sync hits 429 on wallet 1 -> manual refresh is blocked during the 429 backoff window.
  w.clock.at += 31 * MINUTE;
  w.control.answers.set(address(1), [new ZerionError('rate-limited', 45 * MINUTE)]);
  await w.sync(0);
  w.clock.at += 20_000;
  await assert.rejects(w.store.refreshEvmWallets({ id: uuid(2) }), (error: unknown) => error instanceof AssetConflict && error.code === 'rate_limited');

  // Legacy upgrade compatibility: deleting evm-wallets-cooldown still blocks via legacy wallet 429 error.
  w.writable(db => { db.prepare("DELETE FROM settings WHERE key = 'evm-wallets-cooldown'").run(); });
  await assert.rejects(w.store.refreshEvmWallets({ id: uuid(2) }), (error: unknown) => error instanceof AssetConflict && error.code === 'rate_limited');

  // The legacy window also covers adds. After expiry wallet 1's stale error must not resurrect the block.
  await rejects(add(w, 3), /限流退避期/);
  w.clock.at += 45 * MINUTE;
  w.control.answers.set(address(3), [valued(300)]);
  await add(w, 3, '钱包三');
  w.control.answers.set(address(2), [valued(250)]);
  await w.store.refreshEvmWallets({ id: uuid(2) });
  assert.equal(w.state().wallets[1]?.value, 250);

  // Wallet 1 still has legacy 429 error; replacing the key and then hitting 401 must NOT resurrect 429 rate_limited.
  await w.store.saveEvmKey({ apiKey: OTHER_KEY });
  w.control.answers.set(address(2), [new ZerionError('unauthorized')]);
  await w.store.refreshEvmWallets({ id: uuid(2) });
  assert.match(w.state().key.error ?? '', /401/);
  w.clock.at += 15_000;
  w.control.answers.set(address(2), [valued(260)]);
  await w.store.refreshEvmWallets({ id: uuid(2) });
  assert.equal(w.state().wallets[1]?.value, 260);
});

test('手动更新异常路径：首地址 40 秒预算超时不篡改旧值，单请求网络超时记错，密文损坏与缺行不泄漏秘密', async t => {
  const w = setup(t, { budgetMs: 30 });
  await w.store.saveEvmKey({ apiKey: KEY });
  w.control.fallback.set(address(1), valued(100));
  w.control.fallback.set(address(2), valued(200));
  await add(w, 1, '钱包一');
  await add(w, 2, '钱包二');

  // First wallet exceeds overall round budget -> throws EVM_TIMEOUT without mutating old value or nextAttemptAt.
  const prevNext = w.state().wallets[0]!.nextAttemptAt;
  w.clock.at += 15_000;
  w.control.answers.set(address(1), [async (_addr, signal) => new Promise((_resolve, reject) => {
    signal?.addEventListener('abort', () => reject(new ZerionError('network')), { once: true });
  })]);
  await rejects(w.store.refreshEvmWallets({ id: uuid(1) }), /Zerion 请求超时/);
  assert.equal(w.state().wallets[0]?.value, 100);
  assert.equal(w.state().wallets[0]?.error, null);
  assert.equal(w.state().wallets[0]?.nextAttemptAt, prevNext);

  // Single-request network error (within overall budget) records wallet error with 5-minute retry.
  w.clock.at += 15_000;
  const errAt = w.clock.at;
  w.control.answers.set(address(1), [new ZerionError('network')]);
  await w.store.refreshEvmWallets({ id: uuid(1) });
  assert.match(w.state().wallets[0]?.error ?? '', /请求未完成或超时/);
  assert.equal(w.state().wallets[0]?.nextAttemptAt, new Date(errAt + 5 * MINUTE).toISOString());

  // Corrupted ciphertext & missing connection row both record fixed unreadable error without leaking secrets.
  w.writable(db => {
    db.prepare('UPDATE connections SET encrypted = ? WHERE exchange = ?').bind('corrupted', `evm-wallet:${uuid(1)}`).run();
    db.prepare('DELETE FROM connections WHERE exchange = ?').bind(`evm-wallet:${uuid(2)}`).run();
  });
  w.clock.at += 15_000;
  await w.store.refreshEvmWallets({});
  assert.equal(w.state().wallets[0]?.error, '地址无法读取，请删除后重新添加');
  assert.equal(w.state().wallets[1]?.error, '地址无法读取，请删除后重新添加');
  assertNoSecrets([w.setting()!], [address(1), address(2)]);
});

test('单地址标准汇总失败不清空共享降级窗口，阻止 60 分钟限流乒乓死循环', async t => {
  const w = setup(t);
  await w.store.saveEvmKey({ apiKey: KEY });
  w.control.fallback.set(address(1), valued(39692.91));
  w.control.fallback.set(address(2), valued(7.34));
  await add(w, 1, 'onekey01');
  await add(w, 2, 'onekey03');

  // Seed production-like state: portfolioUntil active, limitedRounds at cap (5), rateLimitedUntil just expired,
  // wallet 1 due earlier than wallet 2.
  w.clock.at += 61 * MINUTE;
  const expiredAt = w.clock.at - 1_000;
  const portfolioUntil = w.clock.at + 5 * 3_600_000;
  w.writable(db => {
    const state = readEvmWallets(w.setting());
    state.wallets[0]!.nextAttemptAt = new Date(expiredAt - 10 * MINUTE).toISOString();
    state.wallets[1]!.nextAttemptAt = new Date(expiredAt).toISOString();
    db.prepare("UPDATE settings SET value = ? WHERE key = 'evm-wallets'").bind(JSON.stringify(state)).run();
    db.prepare("UPDATE settings SET value = ? WHERE key = 'evm-wallets-cooldown'")
      .bind(JSON.stringify({ wallets: {}, rateLimitedUntil: expiredAt, limitedRounds: 5, portfolioUntil })).run();
  });

  w.control.modes.length = 0;
  w.control.answers.set(address(1), [new ZerionError('invalid', null, false, 'portfolio_reconcile')]);
  w.control.answers.set(address(2), [{ ...valued(7.34, 'USD'), summaryOnly: true }]);
  const view = await w.sync(0);
  const syncedAt = w.clock.at;
  assert.deepEqual(w.control.modes, ['portfolio', 'portfolio']);
  assert.equal(view.evmWallets?.rateLimitedUntil, undefined);
  assert.match(w.state().wallets[0]!.error ?? '', /汇总口径校验未通过/);
  assert.equal(Date.parse(w.state().wallets[0]!.nextAttemptAt!), syncedAt + 30 * MINUTE);
  assert.equal(w.state().wallets[1]!.error, null);
  assert.equal(w.state().wallets[1]!.summaryOnly, true);

  // Manual single-wallet refresh of wallet 1 failing portfolio must still keep portfolioUntil for wallet 2.
  w.clock.at += 15_000;
  w.control.modes.length = 0;
  w.control.answers.set(address(1), [new ZerionError('invalid', null, false, 'portfolio_reconcile')]);
  await w.store.refreshEvmWallets({ id: uuid(1) });
  w.control.answers.set(address(2), [{ ...valued(8.12, 'USD'), summaryOnly: true }]);
  await w.store.refreshEvmWallets({ id: uuid(2) });
  assert.deepEqual(w.control.modes, ['portfolio', 'portfolio']);
  assert.equal(w.state().wallets[1]!.value, 8.12);

  // Adding a new wallet whose portfolio fails must NOT clear portfolioUntil while wallet 2 is healthy.
  w.control.modes.length = 0;
  w.control.answers.set(address(3), [new ZerionError('invalid', null, false, 'portfolio_reconcile')]);
  await rejects(add(w, 3, 'onekey04'), /汇总口径校验未通过/);
  assert.equal(w.state().wallets.length, 2);
  w.clock.at += 15_000;
  w.control.answers.set(address(2), [{ ...valued(8.5, 'USD'), summaryOnly: true }]);
  await w.store.refreshEvmWallets({ id: uuid(2) });
  assert.deepEqual(w.control.modes, ['portfolio', 'portfolio']);
});

test('明细 429 转标准汇总失败：多地址保留窗口供其余地址降级，全地址均失败后退出降级窗口', async t => {
  const w = setup(t);
  await w.store.saveEvmKey({ apiKey: KEY });
  await add(w, 1, 'W1');
  await add(w, 2, 'W2');

  // Wallet 1 hits 429 on positions -> in-round portfolio fails invalid -> wallet 1 backs off 30m,
  // global cooldown is 5m, and portfolioUntil stays active for wallet 2.
  w.control.modes.length = 0;
  w.control.answers.set(address(1), [new ZerionError('rate-limited', 1000), new ZerionError('invalid', null, false, 'portfolio_reconcile')]);
  const view1 = await w.sync(31 * MINUTE);
  const failedAt = w.clock.at;
  assert.deepEqual(w.control.modes, ['positions', 'portfolio']);
  assert.equal(view1.evmWallets?.rateLimitedUntil, new Date(failedAt + 5 * MINUTE).toISOString());
  assert.equal(Date.parse(w.state().wallets[0]!.nextAttemptAt!), failedAt + 30 * MINUTE);

  // 5 minutes later: wallet 1 is still cooling down (30m), so wallet 2 runs directly in portfolio mode and clears 429.
  w.control.modes.length = 0;
  w.control.answers.set(address(2), [{ ...valued(220, 'USD'), summaryOnly: true }]);
  const view2 = await w.sync(5 * MINUTE);
  assert.deepEqual(w.control.modes, ['portfolio']);
  assert.equal(view2.evmWallets?.rateLimitedUntil, undefined);
  assert.equal(w.state().wallets[1]!.value, 220);
  assert.equal(w.state().wallets[1]!.summaryOnly, true);

  // Once every saved wallet fails portfolio, portfolioUntil is cleared so the next round retries positions.
  w.control.modes.length = 0;
  w.control.answers.set(address(1), [new ZerionError('invalid', null, false, 'portfolio_reconcile')]);
  w.control.answers.set(address(2), [new ZerionError('rejected')]);
  await w.sync(31 * MINUTE);
  assert.deepEqual(w.control.modes, ['portfolio', 'portfolio']);

  w.control.modes.length = 0;
  w.control.answers.set(address(1), [valued(111)]);
  w.control.answers.set(address(2), [valued(222)]);
  await w.sync(31 * MINUTE);
  assert.deepEqual(w.control.modes, ['positions', 'positions']);
  assert.deepEqual(w.state().wallets.map(x => x.value), [111, 222]);

  // A positions-only error on wallet 1 (e.g. too_many_positions) must NOT cause wallet 2's portfolio failure
  // to clear the shared portfolioUntil window before wallet 1 ever tries portfolio.
  w.control.modes.length = 0;
  w.control.answers.set(address(1), [new ZerionError('invalid', null, false, 'too_many_positions')]);
  w.control.answers.set(address(2), [new ZerionError('rate-limited', 1000), new ZerionError('invalid', null, false, 'portfolio_reconcile')]);
  await w.sync(31 * MINUTE);
  assert.deepEqual(w.control.modes, ['positions', 'positions', 'portfolio']);
  assert.match(w.state().wallets[0]!.error ?? '', /仓位数量超限/);

  w.control.modes.length = 0;
  w.control.answers.set(address(1), [{ ...valued(333, 'USD'), summaryOnly: true }]);
  await w.sync(31 * MINUTE);
  assert.equal(w.control.modes[0], 'portfolio');
  assert.equal(w.state().wallets[0]!.value, 333);
  assert.equal(w.state().wallets[0]!.summaryOnly, true);
});
