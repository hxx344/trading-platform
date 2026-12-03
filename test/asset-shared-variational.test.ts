import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import { ContractError } from '../src/contracts.ts';
import { createExecutorServer } from './executor-http-fixture.ts';
import { createReadTokens, READ_SCOPES } from '../src/read-token.ts';
import { ASSET_DB_FILE, openAssetDb, type AssetDb } from '../src/asset/db.ts';
import { importLedger } from '../src/asset/import.ts';
import { CREDENTIAL_KEY_FILE } from '../src/asset/credentials.ts';
import { createAssetStore, type AssetVariationalSession, type AssetVariationalSessionView } from '../src/asset/store.ts';
import type { AssetSources } from '../src/asset/sync.ts';
import { VARIATIONAL_ERRORS } from '../src/asset/sources/variational-shared.ts';
import type { Position } from '../src/asset/positions-types.ts';
import type { Balance, FxStatus } from '../src/asset/types.ts';
import { createVariationalSession, VARIATIONAL_SESSION_FILE } from '../src/monitor/variational-session.ts';
import type { VariationalFetcher } from '../src/vendor/variational-market.mjs';
import { bindAccounts, createHarness } from './harness.ts';
import { OWNER, writeWorkbenchLedger } from './asset-fixture.ts';

const NOW = Date.parse('2026-12-03T10:00:00Z');
const ADDR_A = '0x' + 'aa'.repeat(20);
const ADDR_B = '0x' + 'bb'.repeat(20);
const settle = () => new Promise(resolve => setImmediate(resolve));

function jwtFor(expMs: number, address: string): string {
  const header = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url');
  const payload = Buffer.from(JSON.stringify({ address, exp: Math.floor(expMs / 1000) })).toString('base64url');
  return `${header}.${payload}.sig`;
}

function fakeSources(overrides: Partial<AssetSources> = {}): Partial<AssetSources> {
  const nowIso = () => new Date(NOW).toISOString();
  return {
    async quotes() {
      const at = nowIso();
      return { VIRTUAL: { price: 1, at, source: 'test' }, USDC: { price: 1, at, source: 'test' }, USDT: { price: 1, at, source: 'test' } };
    },
    async yuanQuote(): Promise<{ rate: number; status: FxStatus }> {
      return { rate: 7.2, status: { source: 'Frankfurter', fetchedAt: nowIso(), rateDate: null, error: null } };
    },
    async syncBybit() { return { total: 10_000, details: [] }; },
    async syncAster() { return { total: 5_000, details: [] }; },
    validateAsterWallet: c => ({ address: c.walletAddress }),
    ...overrides,
  };
}

function setupImportedDir() {
  const root = mkdtempSync(join(tmpdir(), 'tp-asset-shared-var-'));
  const from = join(root, 'ledger.sqlite');
  const dataDir = join(root, 'data');
  const file = join(dataDir, ASSET_DB_FILE);
  writeWorkbenchLedger(from, { now: NOW });
  importLedger({ from, owner: OWNER, dataDir, now: () => NOW });
  if (process.platform === 'win32') {
    writeFileSync(join(dataDir, CREDENTIAL_KEY_FILE), '1'.repeat(64) + '\n', { mode: 0o600, flag: 'wx' });
  }
  const dbOp = <T>(run: (db: AssetDb) => T) => {
    const db = openAssetDb(file, { mode: 'service' });
    try { return run(db); } finally { db.close(); }
  };
  dbOp(db => {
    db.prepare("UPDATE settings SET value = '[]' WHERE key = 'aster-accounts'").run();
    db.prepare("DELETE FROM connections WHERE exchange = 'bybit'").run();
    db.prepare("UPDATE settings SET value = '0' WHERE key = 'last-attempt'").run();
  });
  return { root, dataDir, file, dbOp, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

class MemoryVarSession {
  state: AssetVariationalSessionView = {
    available: true,
    configured: false,
    revision: 0,
    expiresAt: null,
    updatedAt: null,
    status: 'missing',
    error: '',
    autoRefresh: { configured: false, status: 'disabled', updatedAt: null, expiresAt: null, lastRefreshedAt: null, error: '' },
    addressMasked: null,
    credentialVersion: 0,
    canRemove: false,
  };
  token: string | null = null;
  reported: { revision: number; next: string; reason?: string }[] = [];
  onUpdate?: (body: unknown) => Promise<AssetVariationalSessionView>;
  onRefresh?: (body: unknown) => Promise<AssetVariationalSessionView & { rotated: boolean }>;
  onRemove?: (body: unknown) => Promise<AssetVariationalSessionView>;

  setConfigured(opts: { token: string | null; status?: AssetVariationalSessionView['status']; address?: string; revision?: number; credentialVersion?: number; error?: string }) {
    this.token = opts.token;
    const address = opts.address ?? ADDR_A;
    this.state = {
      ...this.state,
      configured: true,
      revision: opts.revision ?? this.state.revision + 1,
      credentialVersion: opts.credentialVersion ?? (this.state.credentialVersion || 1),
      status: opts.status ?? 'ready',
      expiresAt: new Date(NOW + 3_600_000).toISOString(),
      updatedAt: new Date(NOW).toISOString(),
      addressMasked: `${address.slice(0, 6)}…${address.slice(-4)}`,
      canRemove: true,
      error: opts.error ?? '',
    };
  }

  clear() {
    this.token = null;
    this.state = {
      ...this.state,
      configured: false,
      revision: this.state.revision + 1,
      credentialVersion: this.state.credentialVersion + 1,
      status: 'missing',
      expiresAt: null,
      updatedAt: null,
      addressMasked: null,
      canRemove: false,
      error: '',
    };
  }

  handle(): AssetVariationalSession {
    return {
      view: () => ({ ...this.state, autoRefresh: { ...this.state.autoRefresh } }),
      current: () => ({
        token: this.state.configured && !['missing', 'expired', 'rejected'].includes(this.state.status) ? this.token : null,
        revision: this.state.revision,
        status: this.state.status,
      }),
      report: (revision, next, reason) => {
        this.reported.push({ revision, next, reason });
        if (this.state.revision === revision && next === 'rejected') {
          this.state = { ...this.state, status: 'rejected', error: 'Variational 未通过会话认证，请更新 token；公开行情不受影响。' };
        }
      },
      update: async body => (this.onUpdate ? this.onUpdate(body) : this.state),
      refreshNow: async body => (this.onRefresh ? this.onRefresh(body) : { ...this.state, rotated: false }),
      remove: async body => (this.onRemove ? this.onRemove(body) : this.state),
    };
  }
}

test('资产账本忽略旧库独立 variational 连接，拦截旧写接口并按共享会话状态展示', async t => {
  const { file, dbOp, cleanup } = setupImportedDir();
  dbOp(db => {
    db.prepare("INSERT INTO connections(exchange, encrypted, updated_at) VALUES ('variational', 'legacy-cipher', ?)").bind(new Date(NOW).toISOString()).run();
    db.prepare("INSERT INTO assets(id, data) VALUES ('row-pending-var', ?)").bind(JSON.stringify({
      id: 'row-pending-var', project: 'var', kind: '资产', quantity: null, price: null, value: 123, cell: 'D101',
      mode: 'variational', updatedAt: new Date(NOW).toISOString(), status: '待连接 · 表格值',
    })).run();
  });
  const shared = new MemoryVarSession();
  const store = createAssetStore(file, {
    now: () => NOW,
    sources: fakeSources(),
    positions: { read: async () => [] },
    variationalSession: shared.handle(),
  });
  t.after(() => { store.close(); cleanup(); });

  const initial = await store.ledger();
  assert.equal(initial.ledger?.connections.variational.configured, false);
  assert.equal(initial.ledger?.connections.variational.error, null);

  // 未启用共享 Var 时执行同步，原表初次未连接行保持 '待连接 · 表格值'，不强行改为 '已断开 · 保留旧值'
  const syncedUnconfigured = await store.sync({});
  assert.equal(syncedUnconfigured.ledger?.assets.find(a => a.id === 'row-pending-var')?.status, '待连接 · 表格值');

  await assert.rejects(store.connect({ exchange: 'variational', vrToken: 'vr-legacy-token-12345' }), /共享会话/);
  await assert.rejects(store.disconnect({ exchange: 'variational' }), /共享会话/);

  // 模拟从工作台导入或 v0.161.3 升级来的遗留 variational-status（不含 sessionRevision 字段）
  dbOp(db => {
    db.prepare("INSERT INTO settings(key, value) VALUES ('variational-status', ?)").bind(JSON.stringify({
      configured: true, lastSync: new Date(NOW - 60_000).toISOString(), error: '旧版独立连接报错', scope: 'Omni 真实账户净权益（USDC 折合 USD）',
    })).run();
  });
  const legacyUnconfigured = await store.ledger();
  assert.equal(legacyUnconfigured.ledger?.connections.variational.configured, false);
  assert.equal(legacyUnconfigured.ledger?.connections.variational.error, null);

  // 遗留无 sessionRevision 的旧版报错在健康的共享会话下不展示
  shared.setConfigured({ token: 'tok-v1', status: 'ready', revision: 1 });
  const readyView = await store.ledger();
  assert.equal(readyView.ledger?.connections.variational.configured, true);
  assert.equal(readyView.ledger?.connections.variational.error, null);

  shared.setConfigured({ token: 'tok-v1', status: 'expired', revision: 1 });
  const expiredView = await store.ledger();
  assert.equal(expiredView.ledger?.connections.variational.configured, true);
  assert.match(expiredView.ledger?.connections.variational.error ?? '', /已过期/);

  shared.setConfigured({ token: 'tok-v2', status: 'ready', revision: 2 });
  const freshView = await store.ledger();
  assert.equal(freshView.ledger?.connections.variational.configured, true);
  assert.equal(freshView.ledger?.connections.variational.error, null, '换到新 revision 后屏蔽旧 revision 的报错');
});

test('共享会话余额同步：自动建行/接管手动行、同钱包续期兼容、401 唤醒与 L089/L207 竞态保护', async t => {
  const { file, dbOp, cleanup } = setupImportedDir();
  let clock = NOW;
  const syncCalls: string[] = [];
  let mode: 'ok' | 'unauth' | 'hold' = 'ok';
  let heldResolve!: (value: { total: number; details: Balance[]; updatedAt: string }) => void;
  let heldReject!: (error: Error) => void;
  let syncStarted!: () => void;

  const shared = new MemoryVarSession();
  const store = createAssetStore(file, {
    now: () => clock,
    positions: { read: async () => [] },
    variationalSession: shared.handle(),
    sources: fakeSources({
      async syncVariational(c) {
        syncCalls.push(c.vrToken);
        if (mode === 'unauth') throw new Error(VARIATIONAL_ERRORS.unauthorized);
        if (mode === 'hold') {
          syncStarted();
          return await new Promise((resolve, reject) => {
            heldResolve = resolve;
            heldReject = reject;
          });
        }
        return {
          total: 2_345.67,
          details: [{ coin: 'USDC', account: 'Omni 账户净权益（含未实现盈亏）', quantity: 2_345.67, price: 1, value: 2_345.67 }],
          updatedAt: new Date(clock).toISOString(),
        };
      },
    }),
  });
  t.after(() => { store.close(); cleanup(); });

  // 1. 尚无 var 行时自动建行并写入估值
  shared.setConfigured({ token: 'tok-1', revision: 1, credentialVersion: 1 });
  let view = await store.sync({});
  assert.deepEqual(syncCalls, ['tok-1']);
  let varRow = view.ledger?.assets.find(a => a.mode === 'variational');
  assert.equal(varRow?.value, 2_345.67);

  // 2. vr-ll-token 静默续期出新 token（同 credentialVersion，revision 递增），下轮用新 token 同步
  clock += 60_000;
  shared.setConfigured({ token: 'tok-2', revision: 2, credentialVersion: 1 });
  view = await store.sync({});
  assert.deepEqual(syncCalls, ['tok-1', 'tok-2']);
  assert.equal(view.ledger?.connections.variational.error, null);

  // 3. token 过期时不启动 Python（syncCalls 不增加），标为同步失败并保留旧估值
  clock += 60_000;
  shared.setConfigured({ token: null, status: 'expired', revision: 3, credentialVersion: 1 });
  view = await store.sync({});
  assert.equal(syncCalls.length, 2);
  varRow = view.ledger?.assets.find(a => a.mode === 'variational');
  assert.equal(varRow?.value, 2_345.67);
  assert.equal(varRow?.status, '同步失败 · 保留旧值');

  // 4. 收到 401 时调用 report(rev, 'rejected') 唤醒自动续期
  clock += 60_000;
  shared.setConfigured({ token: 'tok-4', status: 'ready', revision: 4, credentialVersion: 1 });
  mode = 'unauth';
  view = await store.sync({});
  assert.ok(shared.reported.some(r => r.revision === 4 && r.next === 'rejected'));
  assert.equal(view.ledger?.assets.find(a => a.mode === 'variational')?.value, 2_345.67);

  // 5. 并发竞态 A（L207/L089）：同步读进行中时，如果会话被移除或切钱包（credentialVersion 改变），丢弃旧读取结果
  clock += 60_000;
  shared.setConfigured({ token: 'tok-5', status: 'ready', revision: 5, credentialVersion: 1 });
  mode = 'hold';
  const startedA = new Promise<void>(resolve => { syncStarted = resolve; });
  const syncA = store.sync({});
  await startedA;
  shared.clear();
  heldResolve({ total: 9_999, details: [], updatedAt: new Date(clock).toISOString() });
  view = await syncA;
  assert.equal(view.ledger?.assets.find(a => a.mode === 'variational')?.value, 2_345.67, '被移除后不覆盖旧估值');
  assert.equal(view.ledger?.connections.variational.configured, false);

  // 6. 并发竞态 B（L089）：失败途中已保存新 revision 的有效会话，旧失败不覆盖新状态
  clock += 60_000;
  shared.setConfigured({ token: 'tok-6', status: 'ready', revision: 6, credentialVersion: 2 });
  dbOp(db => db.prepare("UPDATE settings SET value = '0' WHERE key = 'last-attempt'").run());
  const startedB = new Promise<void>(resolve => { syncStarted = resolve; });
  const syncB = store.sync({});
  await startedB;
  shared.setConfigured({ token: 'tok-7', status: 'ready', revision: 7, credentialVersion: 2 });
  heldReject(new Error('Var 读取超时，请稍后重试；已保留上次数据'));
  view = await syncB;
  assert.equal(view.ledger?.connections.variational.error, null, '旧 revision 失败不能覆盖已切换的新 revision');

  // 6b. 并发竞态 C（切钱包 credentialVersion 1 -> 2 且仍 configured）：旧钱包的成功结果被丢弃，不写入新钱包名下
  clock += 60_000;
  shared.setConfigured({ token: 'tok-switch-1', status: 'ready', revision: 8, credentialVersion: 1, address: ADDR_A });
  dbOp(db => db.prepare("UPDATE settings SET value = '0' WHERE key = 'last-attempt'").run());
  mode = 'hold';
  const startedC = new Promise<void>(resolve => { syncStarted = resolve; });
  const syncC = store.sync({});
  await startedC;
  shared.setConfigured({ token: 'tok-switch-2', status: 'ready', revision: 9, credentialVersion: 2, address: ADDR_B });
  heldResolve({ total: 7_777, details: [], updatedAt: new Date(clock).toISOString() });
  view = await syncC;
  assert.equal(view.ledger?.assets.find(a => a.mode === 'variational')?.value, 2_345.67, '切钱包期间返回的旧钱包余额不得落盘');
  assert.equal(view.ledger?.connections.variational.configured, true);

  // 7. 只有当手动 var 行存在时也能被自动接管为 mode: 'variational'
  dbOp(db => {
    db.prepare("DELETE FROM assets WHERE json_extract(data, '$.mode') = 'variational'").run();
    db.prepare("INSERT INTO assets(id, data) VALUES ('row-99', ?)").bind(JSON.stringify({
      id: 'row-99', project: 'Var', kind: '资产', quantity: null, price: null, value: 100, cell: 'D100',
      mode: 'manual', updatedAt: new Date(clock).toISOString(), status: '手动估值',
    })).run();
    db.prepare("UPDATE settings SET value = '0' WHERE key = 'last-attempt'").run();
  });
  clock += 60_000;
  mode = 'ok';
  view = await store.sync({});
  const adopted = view.ledger?.assets.find(a => a.id === 'row-99');
  assert.equal(adopted?.mode, 'variational');
  assert.equal(adopted?.value, 2_345.67);
});

test('共享会话持仓读取、每日快照 generation 稳定性与 401 后立即重刷', async t => {
  const { file, dbOp, cleanup } = setupImportedDir();
  let clock = NOW;
  const shared = new MemoryVarSession();
  shared.setConfigured({ token: 'tok-pos-1', revision: 1, credentialVersion: 1, address: ADDR_A });

  const seenTokens: string[] = [];
  let nextError: Error | null = null;
  const positions: Position[] = [{
    id: 'a'.repeat(64),
    symbol: 'BTC',
    instrumentId: 'b'.repeat(64),
    side: 'long',
    quantity: '0.5',
    quantityUnit: 'BTC',
    contractSize: '1',
    entryPrice: '90000',
    markPrice: '95000',
    notional: '47500',
    unrealizedPnl: '2500',
    leverage: null,
    liquidationPrice: null,
    priceCurrency: 'USDC',
    notionalCurrency: 'USDC',
    pnlCurrency: 'USDC',
    marginMode: null,
    sourceUpdatedAt: new Date(NOW).toISOString(),
  }];

  const store = createAssetStore(file, {
    now: () => clock,
    variationalSession: shared.handle(),
    sources: fakeSources(),
    positions: {
      read: async credentials => {
        if (credentials.exchange !== 'variational') return [];
        seenTokens.push(credentials.vrToken);
        if (nextError) throw nextError;
        return positions;
      },
    },
  });
  t.after(() => { store.close(); cleanup(); });
  const snapshotPositions = (day: string) => dbOp(db => {
    const row = db.prepare('SELECT data FROM snapshots WHERE date = ?').bind(day).get<{ data: string }>();
    return (JSON.parse(row!.data) as { positions?: { scopes: { exchange: string; generation: string }[] } }).positions;
  });

  let report = await store.positions();
  let varAcc = report.exchanges.find(item => item.id === 'variational')!.accounts[0]!;
  // 首次读启动异步后台读，等 microtask 完成后再读到 live 状态
  for (let i = 0; i < 20 && varAcc.scopes[0]!.status === 'loading'; i++) {
    await settle();
    report = await store.positions();
    varAcc = report.exchanges.find(item => item.id === 'variational')!.accounts[0]!;
  }
  assert.equal(varAcc.configured, true);
  assert.equal(varAcc.scopes[0]!.status, 'live');
  assert.equal(varAcc.scopes[0]!.positions.length, 1);

  // 触发写快照并记录 generation
  const ledgerNow = await store.editFx({ fx: 7.3 });
  const snap1 = snapshotPositions(ledgerNow.today);
  const gen1 = snap1?.scopes.find(s => s.exchange === 'variational')?.generation;
  assert.ok(gen1);

  // 1. 同钱包 vr-ll-token 续期换了新 vr-token 与 revision，但 credentialVersion 和地址未变 -> generation 保持稳定
  clock += 35_000;
  shared.setConfigured({ token: 'tok-pos-2', revision: 2, credentialVersion: 1, address: ADDR_A });
  report = await store.positions();
  for (let i = 0; i < 20 && seenTokens.length < 2; i++) {
    await settle();
    report = await store.positions();
  }
  assert.deepEqual(seenTokens, ['tok-pos-1', 'tok-pos-2']);
  await store.editFx({ fx: 7.31 });
  const snap2 = snapshotPositions(ledgerNow.today);
  const gen2 = snap2?.scopes.find(s => s.exchange === 'variational')?.generation;
  assert.equal(gen2, gen1, '同钱包自动续期不破坏每日持仓快照 generation');

  // 2. 遭遇 401 报错后即使在 30s TTL 内，只要写入了新 sessionRevision 就立刻触发重读
  clock += 35_000;
  nextError = new Error(VARIATIONAL_ERRORS.unauthorized);
  await store.positions();
  for (let i = 0; i < 20 && seenTokens.length < 3; i++) await settle();
  report = await store.positions();
  assert.equal(report.exchanges.find(item => item.id === 'variational')!.accounts[0]!.scopes[0]!.status, 'error');
  assert.ok(shared.reported.some(r => r.revision === 2 && r.next === 'rejected'));

  // 仅推进 5 秒（远低于 30s SLOW_TTL），写入新 revision 后立即重读恢复 live
  clock += 5_000;
  nextError = null;
  shared.setConfigured({ token: 'tok-pos-3', revision: 3, credentialVersion: 1, address: ADDR_A });
  await store.positions();
  for (let i = 0; i < 20 && seenTokens.length < 4; i++) await settle();
  report = await store.positions();
  varAcc = report.exchanges.find(item => item.id === 'variational')!.accounts[0]!;
  assert.equal(seenTokens.at(-1), 'tok-pos-3');
  assert.equal(varAcc.scopes[0]!.status, 'live');

  // 3. 切换钱包（credentialVersion 与地址改变）后立刻失效缓存、重新拉取且每日快照 generation 换代
  clock += 5_000;
  shared.setConfigured({ token: 'tok-pos-4', revision: 4, credentialVersion: 2, address: ADDR_B });
  report = await store.positions();
  for (let i = 0; i < 20 && seenTokens.length < 5; i++) await settle();
  report = await store.positions();
  varAcc = report.exchanges.find(item => item.id === 'variational')!.accounts[0]!;
  assert.equal(seenTokens.at(-1), 'tok-pos-4');
  assert.equal(varAcc.scopes[0]!.status, 'live');
  await store.editFx({ fx: 7.315 });
  const snapSwitch = snapshotPositions(ledgerNow.today);
  const genSwitch = snapSwitch?.scopes.find(s => s.exchange === 'variational')?.generation;
  assert.ok(genSwitch && genSwitch !== gen1, '更换钱包后每日快照 generation 应立即换代');

  // 4. 移除会话后立即变为 unconfigured 且快照中不再包含 variational（L207）
  shared.clear();
  report = await store.positions();
  varAcc = report.exchanges.find(item => item.id === 'variational')!.accounts[0]!;
  assert.equal(varAcc.configured, false);
  assert.equal(varAcc.scopes[0]!.status, 'unconfigured');
  await store.editFx({ fx: 7.32 });
  const snap3 = snapshotPositions(ledgerNow.today);
  assert.equal(snap3?.scopes.some(s => s.exchange === 'variational'), false);
});

test('HTTP 接口：/api/asset/variational/session* 鉴权、只读令牌拒绝、409 透传、保存联动同步与移除断开', async t => {
  const { file, dataDir, cleanup } = setupImportedDir();
  let clock = NOW;
  let blockSave = false;
  let refreshCalls = 0;
  const fetcher: VariationalFetcher = async url => {
    const path = new URL(url).pathname;
    if (path === '/api/me') {
      return Response.json({ token: jwtFor(clock + 3_600_000, ADDR_A), address: ADDR_A });
    }
    if (path === '/api/auth/refresh') {
      refreshCalls++;
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: {
          'content-type': 'application/json',
          'set-cookie': `vr-token=${jwtFor(clock + 7_200_000, ADDR_A)}; Path=/; HttpOnly`,
        },
      });
    }
    return Response.json({ error: 'unexpected' }, { status: 404 });
  };
  const session = createVariationalSession({
    dir: dataDir,
    fetcher,
    now: () => clock,
    beforeSave: () => {
      if (blockSave) throw new ContractError(409, 'account_busy', '该 Variational 钱包有未结束任务，先完成核对再更换账号');
    },
    log: () => {},
  });

  let balanceTotal = 1_234.56;
  const asset = createAssetStore(file, {
    now: () => clock,
    positions: { read: async () => [] },
    sources: fakeSources({
      async syncVariational() {
        return { total: balanceTotal, details: [], updatedAt: new Date(clock).toISOString() };
      },
    }),
    variationalSession: {
      view: () => session.tradingView(),
      current: () => session.current(),
      report: (rev, next, reason) => session.report(rev, next, reason),
      update: async body => { await session.update(body); return session.tradingView(); },
      refreshNow: async body => { const reply = await session.refreshNow(body); return { ...session.tradingView(), rotated: reply.rotated }; },
      remove: body => session.remove(body),
    },
  });

  const h = createHarness();
  bindAccounts(h.ex);
  const readTokens = createReadTokens({ dir: dataDir, now: () => clock, log: () => {} });
  const server = createExecutorServer({
    executor: h.ex,
    accessToken: 'access-token-shared-var',
    readTokens,
    views: { asset },
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    server.closeAllConnections?.();
    await new Promise<void>(resolve => server.close(() => resolve()));
    session.stop();
    asset.close();
    h.dispose();
    cleanup();
  });
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  // 未登录 401
  assert.equal((await fetch(base + '/api/asset/variational/session')).status, 401);

  const login = await fetch(base + '/login?token=access-token-shared-var', { redirect: 'manual' });
  const cookie = login.headers.get('set-cookie')!.split(';')[0]!;
  const readOnlyToken = await (async () => {
    const res = await fetch(base + '/api/read-token/generate', {
      method: 'POST',
      headers: { cookie, 'content-type': 'application/json', 'x-pa-executor': '1' },
      body: JSON.stringify({ name: 'ro', scopes: READ_SCOPES }),
    });
    return ((await res.json()) as { token: string }).token;
  })();

  // 只读令牌拒绝访问会话状态接口
  assert.equal((await fetch(base + '/api/asset/variational/session', { headers: { authorization: `Bearer ${readOnlyToken}` } })).status, 403);

  // POST 缺少 CSRF 头 403
  assert.equal((await fetch(base + '/api/asset/variational/session', {
    method: 'POST', headers: { cookie, 'content-type': 'application/json' }, body: '{}',
  })).status, 403);

  // 旧独立连接入口返回 400
  const oldConnect = await fetch(base + '/api/asset/connections', {
    method: 'POST',
    headers: { cookie, 'content-type': 'application/json', 'x-pa-executor': '1' },
    body: JSON.stringify({ exchange: 'variational', vrToken: 'vr-legacy-token-12345' }),
  });
  assert.equal(oldConnect.status, 400);

  // GET 初始会话视图不含明文 token
  const getRes = await fetch(base + '/api/asset/variational/session', { headers: { cookie } });
  assert.equal(getRes.status, 200);
  const initialView = await getRes.json() as AssetVariationalSessionView;
  assert.equal(initialView.configured, false);
  assert.equal(JSON.stringify(initialView).includes('vrToken'), false);

  // POST 保存会话 + vr-ll-token -> 自动同步 Variational 资产行
  const firstToken = jwtFor(clock + 3_600_000, ADDR_A);
  const saveRes = await fetch(base + '/api/asset/variational/session', {
    method: 'POST',
    headers: { cookie, 'content-type': 'application/json', 'x-pa-executor': '1' },
    body: JSON.stringify({ token: firstToken, llToken: 'll-secret-token-1234567890', revision: initialView.revision }),
  });
  assert.equal(saveRes.status, 200);
  const savedView = await saveRes.json() as AssetVariationalSessionView;
  assert.equal(savedView.configured, true);
  assert.equal(savedView.autoRefresh.configured, true);
  assert.equal(JSON.stringify(savedView).includes(firstToken), false);
  assert.equal(JSON.stringify(savedView).includes('ll-secret-token'), false);

  let ledgerRes = await fetch(base + '/api/asset/ledger', { headers: { cookie } });
  let ledgerJson = await ledgerRes.json() as { ledger: { assets: { mode: string; value: number | null; status: string }[]; connections: { variational: { configured: boolean } } } };
  assert.equal(ledgerJson.ledger.connections.variational.configured, true);
  assert.equal(ledgerJson.ledger.assets.find(a => a.mode === 'variational')?.value, 1_234.56);

  // 409 session_conflict 透传不被 assetWriteError 转成 500
  const conflictRes = await fetch(base + '/api/asset/variational/session', {
    method: 'POST',
    headers: { cookie, 'content-type': 'application/json', 'x-pa-executor': '1' },
    body: JSON.stringify({ token: firstToken, revision: 0 }),
  });
  assert.equal(conflictRes.status, 409);
  assert.equal(((await conflictRes.json()) as { code: string }).code, 'session_conflict');

  // 409 account_busy 透传
  blockSave = true;
  clock += 4_000;
  const busyRes = await fetch(base + '/api/asset/variational/session', {
    method: 'POST',
    headers: { cookie, 'content-type': 'application/json', 'x-pa-executor': '1' },
    body: JSON.stringify({ token: jwtFor(clock + 3_600_000, ADDR_B), revision: savedView.revision }),
  });
  assert.equal(busyRes.status, 409);
  assert.equal(((await busyRes.json()) as { code: string }).code, 'account_busy');
  blockSave = false;

  // 手动立即续期 -> rotated: true 自动触发同步新余额
  balanceTotal = 2_468.10;
  clock += 4_000;
  const refreshRes = await fetch(base + '/api/asset/variational/session/refresh', {
    method: 'POST',
    headers: { cookie, 'content-type': 'application/json', 'x-pa-executor': '1' },
    body: JSON.stringify({ revision: savedView.revision }),
  });
  assert.equal(refreshRes.status, 200);
  const refreshed = await refreshRes.json() as AssetVariationalSessionView & { rotated: boolean };
  assert.equal(refreshCalls, 1);
  assert.equal(refreshed.rotated, true);

  ledgerRes = await fetch(base + '/api/asset/ledger', { headers: { cookie } });
  ledgerJson = await ledgerRes.json() as typeof ledgerJson;
  assert.equal(ledgerJson.ledger.assets.find(a => a.mode === 'variational')?.value, 2_468.10);

  // 移除共享会话 -> 资产页 var 行标记为「已断开 · 保留旧值」
  const removeRes = await fetch(base + '/api/asset/variational/session/remove', {
    method: 'POST',
    headers: { cookie, 'content-type': 'application/json', 'x-pa-executor': '1' },
    body: JSON.stringify({ revision: refreshed.revision }),
  });
  assert.equal(removeRes.status, 200);
  const removed = await removeRes.json() as AssetVariationalSessionView;
  assert.equal(removed.configured, false);

  ledgerRes = await fetch(base + '/api/asset/ledger', { headers: { cookie } });
  ledgerJson = await ledgerRes.json() as typeof ledgerJson;
  assert.equal(ledgerJson.ledger.connections.variational.configured, false);
  const retainedRow = ledgerJson.ledger.assets.find(a => a.mode === 'variational');
  assert.equal(retainedRow?.value, 2_468.10);
  assert.equal(retainedRow?.status, '已断开 · 保留旧值');

  // 旧 disconnect 入口也拒绝 variational
  const oldDisconnect = await fetch(base + '/api/asset/connections/delete', {
    method: 'POST',
    headers: { cookie, 'content-type': 'application/json', 'x-pa-executor': '1' },
    body: JSON.stringify({ exchange: 'variational' }),
  });
  assert.equal(oldDisconnect.status, 400);

  // 3 秒限流透传 429 session_rate_limited（先保存一次更新 lastAttempt，保留 clock 不前进立即再次保存）
  const saveBeforeRateLimit = await fetch(base + '/api/asset/variational/session', {
    method: 'POST',
    headers: { cookie, 'content-type': 'application/json', 'x-pa-executor': '1' },
    body: JSON.stringify({ token: jwtFor(clock + 3_600_000, ADDR_A), revision: removed.revision }),
  });
  assert.equal(saveBeforeRateLimit.status, 200);
  const savedBeforeRateLimit = (await saveBeforeRateLimit.json()) as { revision: number };

  const rateLimited = await fetch(base + '/api/asset/variational/session', {
    method: 'POST',
    headers: { cookie, 'content-type': 'application/json', 'x-pa-executor': '1' },
    body: JSON.stringify({ token: jwtFor(clock + 3_600_000, ADDR_A), revision: savedBeforeRateLimit.revision }),
  });
  assert.equal(rateLimited.status, 429);
  assert.equal(((await rateLimited.json()) as { code: string }).code, 'session_rate_limited');
});

test('真实 createVariationalSession 文件删除与损坏（L207）立即撤销账本与持仓，及未接入共享会话返回 404 / 502 透传', async t => {
  const { file, dataDir, dbOp, cleanup } = setupImportedDir();
  let clock = NOW;
  let verifyStatus = 200;
  const fetcher: VariationalFetcher = async () => {
    if (verifyStatus !== 200) return Response.json({ message: 'upstream failed' }, { status: verifyStatus });
    return Response.json({ token: jwtFor(clock + 3_600_000, ADDR_A), address: ADDR_A });
  };
  const session = createVariationalSession({ dir: dataDir, fetcher, now: () => clock, log: () => {} });
  const syncTokens: string[] = [];
  const asset = createAssetStore(file, {
    now: () => clock,
    sources: fakeSources({
      async syncVariational(c) {
        syncTokens.push(c.vrToken);
        return { total: 888, details: [], updatedAt: new Date(clock).toISOString() };
      },
    }),
    positions: { read: async () => [] },
    variationalSession: {
      view: () => session.tradingView(),
      current: () => session.current(),
      report: (rev, next, reason) => session.report(rev, next, reason),
      update: async body => { await session.update(body); return session.tradingView(); },
      refreshNow: async body => { const reply = await session.refreshNow(body); return { ...session.tradingView(), rotated: reply.rotated }; },
      remove: body => session.remove(body),
    },
  });

  // 未开启 variationalSession 的独立 store 对会话路径返回 404
  const plainAsset = createAssetStore(file, { now: () => clock, sources: fakeSources(), positions: { read: async () => [] } });
  const h = createHarness();
  bindAccounts(h.ex);
  const server = createExecutorServer({ executor: h.ex, accessToken: 'l207-token', views: { asset } });
  const plainServer = createExecutorServer({ executor: h.ex, accessToken: 'l207-plain', views: { asset: plainAsset } });
  await Promise.all([
    new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve)),
    new Promise<void>(resolve => plainServer.listen(0, '127.0.0.1', resolve)),
  ]);
  t.after(async () => {
    server.closeAllConnections?.();
    plainServer.closeAllConnections?.();
    await Promise.all([
      new Promise<void>(resolve => server.close(() => resolve())),
      new Promise<void>(resolve => plainServer.close(() => resolve())),
    ]);
    session.stop();
    asset.close();
    plainAsset.close();
    h.dispose();
    cleanup();
  });

  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const plainBase = `http://127.0.0.1:${(plainServer.address() as AddressInfo).port}`;
  const cookie = (await fetch(base + '/login?token=l207-token', { redirect: 'manual' })).headers.get('set-cookie')!.split(';')[0]!;
  const plainCookie = (await fetch(plainBase + '/login?token=l207-plain', { redirect: 'manual' })).headers.get('set-cookie')!.split(';')[0]!;

  assert.equal((await fetch(plainBase + '/api/asset/variational/session', { headers: { cookie: plainCookie } })).status, 404);
  assert.equal((await fetch(plainBase + '/api/asset/variational/session', {
    method: 'POST', headers: { cookie: plainCookie, 'content-type': 'application/json', 'x-pa-executor': '1' }, body: '{}',
  })).status, 404);

  // 上游校验 502 透传 session_unverified
  verifyStatus = 502;
  const badVerify = await fetch(base + '/api/asset/variational/session', {
    method: 'POST',
    headers: { cookie, 'content-type': 'application/json', 'x-pa-executor': '1' },
    body: JSON.stringify({ token: jwtFor(clock + 3_600_000, ADDR_A), revision: 0 }),
  });
  assert.equal(badVerify.status, 502);
  assert.equal(((await badVerify.json()) as { code: string }).code, 'session_unverified');
  verifyStatus = 200;

  // 保存成功并获取快照
  clock += 4_000;
  await session.update({ token: jwtFor(clock + 3_600_000, ADDR_A), revision: 0 });
  await asset.sync({});
  assert.equal(syncTokens.length, 1);

  const posReady = await asset.positions();
  assert.equal(posReady.exchanges.find(e => e.id === 'variational')?.accounts[0]?.configured, true);

  // 1. 删除磁盘会话文件（L207）-> 立刻停止读余额、持仓与快照
  const sessionFile = join(dataDir, VARIATIONAL_SESSION_FILE);
  rmSync(sessionFile, { force: true });
  assert.equal((await asset.ledger()).ledger?.connections.variational.configured, false);
  assert.equal((await asset.positions()).exchanges.find(e => e.id === 'variational')?.accounts[0]?.configured, false);
  clock += 60_000;
  dbOp(db => db.prepare("UPDATE settings SET value = '0' WHERE key = 'last-attempt'").run());
  const afterDelete = await asset.sync({});
  assert.equal(syncTokens.length, 1, '删文件后不得用内存残留 token 起同步');
  assert.equal(afterDelete.ledger?.assets.find(a => a.mode === 'variational')?.status, '已断开 · 保留旧值');

  // 2. 重写后损坏文件内容 -> 同样立即撤销
  clock += 4_000;
  await session.update({ token: jwtFor(clock + 3_600_000, ADDR_A), revision: session.tradingView().revision });
  assert.equal((await asset.ledger()).ledger?.connections.variational.configured, true);
  writeFileSync(sessionFile, '{bad-json', { mode: 0o600 });
  assert.equal((await asset.ledger()).ledger?.connections.variational.configured, false);
  assert.equal((await asset.positions()).exchanges.find(e => e.id === 'variational')?.accounts[0]?.configured, false);
  if (process.platform !== 'win32') {
    clock += 4_000;
    await session.update({ token: jwtFor(clock + 3_600_000, ADDR_A), revision: session.tradingView().revision });
    chmodSync(sessionFile, 0o644);
    assert.equal((await asset.ledger()).ledger?.connections.variational.configured, false);
  }
});
