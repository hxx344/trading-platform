// The /api/asset/* reads over HTTP: behind the login, absent without asset, the reader's answers passed through, and
// the service wiring that opens <data-dir>/asset.sqlite when config.json has `asset`.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ServiceViews } from './executor-http-fixture.ts';
import { ASSET_DB_FILE } from '../src/asset/db.ts';
import { importLedger } from '../src/asset/import.ts';
import { createAssetStore } from '../src/asset/store.ts';
import { assetHttp } from '../src/asset/http.ts';
import { PositionsPermissionError } from '../src/asset/positions-values.ts';
import { BitgetReadThrottle } from '../src/asset/sources/bitget-deposit.ts';
import { parseServiceConfig } from '../src/service/config.ts';
import { FakeAster } from './aster-fake.ts';
import { OWNER, writeWorkbenchLedger } from './asset-fixture.ts';
import { withAuthServer } from './helpers/http-server.ts';
import { makeTempDir, removeTempDir, withTempDir } from './helpers/temp-dir.ts';

const TOKEN = 'asset-access-token-0001';
const SESSION = 'asset-session-value-0001';
const NOW = Date.parse('2026-11-10T04:00:00Z');
const PATHS = ['/api/asset/state', '/api/asset/ledger', '/api/asset/history', '/api/asset/daily-changes', '/api/asset/withdrawals', '/api/asset/cash-flows', '/api/asset/period?id=P1'];

const withServer = (views: ServiceViews | undefined, run: (get: (path: string, cookie?: boolean) => Promise<Response>) => Promise<void>) =>
  withAuthServer({ views, accessToken: TOKEN, session: SESSION }, ({ get }) => run(get));

function imported() {
  const root = makeTempDir('tp-asset-http-');
  const from = join(root, 'ledger.sqlite'), dataDir = join(root, 'data');
  writeWorkbenchLedger(from, { now: NOW });
  importLedger({ from, owner: OWNER, dataDir, now: () => NOW });
  const reader = createAssetStore(join(dataDir, ASSET_DB_FILE), { now: () => NOW });
  return { reader, reload: () => importLedger({ from, owner: OWNER, dataDir, now: () => NOW }), done: () => { reader.close(); removeTempDir(root); } };
}

test('资产接口：须登录；服务没有 asset 时 404', () => withServer(undefined, async get => {
  for (const path of PATHS) assert.equal((await get(path, false)).status, 401, path);
  for (const path of PATHS) {
    const response = await get(path);
    assert.equal(response.status, 404, path);
    assert.equal(((await response.json()) as { message: string }).message, '本服务没有配置资产账本');
  }
}));

test('资产接口：未导入时 200 与空数据，导入后给出账本；期次编号无效 400、不存在 404', async () => {
  await withTempDir('tp-asset-http-empty-', async root => {
    const empty = createAssetStore(join(root, ASSET_DB_FILE), { now: () => NOW });
    try {
      await withServer({ asset: empty }, async get => {
        for (const path of PATHS) {
          const response = await get(path);
          assert.equal(response.status, 200, path);
          assert.equal(((await response.json()) as { imported: boolean }).imported, false, path);
        }
      });
    } finally { empty.close(); }
  });
  const w = imported();
  try {
    await withServer({ asset: w.reader }, async get => {
      const state = await (await get('/api/asset/state')).json() as { imported: boolean; assets: number; source: { owner: string } };
      assert.deepEqual([state.imported, state.assets, state.source.owner], [true, 6, OWNER]);
      const ledger = await (await get('/api/asset/ledger')).json() as { generation: string; rows: unknown[]; summary: { valuation: { total: number } } };
      assert.equal(ledger.rows.length, 7);
      assert.equal(ledger.summary.valuation.total, 24_250);
      const period = (id: string, generation = ledger.generation) => get(`/api/asset/period?id=${id}&generation=${generation}`);
      assert.equal(((await (await period('P1')).json()) as { rows: unknown[] }).rows.length, 6);
      const emptyPeriod = await period('archive-0f1e2d3c-4b5a-4968-8776-655443322110-1');
      assert.equal(emptyPeriod.status, 200);
      assert.deepEqual((await emptyPeriod.json() as { rows: unknown[] }).rows, []);
      for (const id of ['', '../x', 'a b', 'x'.repeat(81)]) assert.equal((await get(`/api/asset/period?id=${encodeURIComponent(id)}`)).status, 400, id);
      for (const id of ['P9', 'daily-2030-01-01']) assert.equal((await period(id)).status, 404, id);
      assert.equal((await get('/api/asset/period?id=P1')).status, 409);
      w.reload();
      for (const id of ['P1', 'P9']) {
        const stale = await period(id);
        assert.equal(stale.status, 409, 'wrong generation takes precedence over a reused or missing id');
        assert.equal((await stale.json() as { code: string }).code, 'reimported');
      }
      const next = (await w.reader.history()).generation!;
      assert.notEqual(next, ledger.generation);
      assert.equal((await period('P1', next)).status, 200);
      assert.equal((await get('/api/asset/other')).status, 404);
    });
  } finally { w.done(); }
});

test('资产接口：数据库读取失败时返回固定 503 文案', async () => {
  const failing = { ...createAssetStore(join(tmpdir(), 'tp-asset-none', ASSET_DB_FILE)), ledger: async () => { throw new Error('database disk image is malformed'); } };
  await withServer({ asset: failing }, async get => {
    const response = await get('/api/asset/ledger');
    assert.equal(response.status, 503);
    assert.deepEqual(await response.json(), { code: 'asset_unavailable', message: '服务暂时不可用，已保留上次数据，请稍后重试' });
    assert.equal((await get('/api/asset/state')).status, 200);
  });
});

test('资产接口：Bitget 连接权限拒权映射为 400、429 限流映射为 429，不返回 500 内部错误', async () => {
  const base = createAssetStore(join(tmpdir(), 'tp-asset-http-bg', ASSET_DB_FILE));
  let mode: 'perm' | 'throttle' = 'perm';
  const mod = assetHttp({
    ...base,
    connect: async () => {
      if (mode === 'perm') throw new PositionsPermissionError('Bitget 当前账户模式或 API 权限不符合要求，请使用所选账户的只读 API');
      throw new BitgetReadThrottle(60_000);
    },
  });
  const route = mod.routes.find(r => r.method === 'POST' && r.path === '/api/asset/connections')!;
  const fakeReq = {
    method: 'POST',
    url: new URL('http://127.0.0.1/api/asset/connections'),
    access: 'session' as const,
    sessionId: 's1',
    signal: new AbortController().signal,
    readJson: async () => ({ exchange: 'bitget', apiKey: 'k12345', apiSecret: 's12345', passphrase: 'p1', generation: 'g1' }),
    header: () => undefined,
  };
  await assert.rejects(
    () => Promise.resolve(route.handle(fakeReq as never)),
    (err: unknown) => err instanceof Error && (err as { status?: number; code?: string }).status === 400 && (err as { code?: string }).code === 'asset_rejected' && /只读/.test(err.message),
  );
  mode = 'throttle';
  await assert.rejects(
    () => Promise.resolve(route.handle(fakeReq as never)),
    (err: unknown) => err instanceof Error && (err as { status?: number; code?: string }).status === 429 && (err as { code?: string }).code === 'rate_limited' && /受限/.test(err.message),
  );

  // /api/asset/sync 须透传 request.signal，并在客户端断连中止时返回 disconnect
  let receivedSignal: AbortSignal | undefined;
  const syncMod = assetHttp({
    ...base,
    sync: async (_body, opts) => {
      receivedSignal = opts?.signal;
      return { imported: false, importedAt: null, generation: null, today: '2026-11-10', ledger: null, summary: null, rows: [], total: 0, held: 0, withdrawn: 0, fx: 7.2, evmWallets: null } as never;
    },
  });
  const syncRoute = syncMod.routes.find(r => r.method === 'POST' && r.path === '/api/asset/sync')!;
  const syncCtrl = new AbortController();
  const syncRes = await syncRoute.handle({
    ...fakeReq,
    url: new URL('http://127.0.0.1/api/asset/sync'),
    signal: syncCtrl.signal,
    readJson: async () => ({}),
  } as never);
  assert.equal(receivedSignal, syncCtrl.signal);
  assert.equal((syncRes as { status?: number }).status, 200);
  syncCtrl.abort();
  const abortedRes = await syncRoute.handle({
    ...fakeReq,
    url: new URL('http://127.0.0.1/api/asset/sync'),
    signal: syncCtrl.signal,
    readJson: async () => ({}),
  } as never);
  assert.deepEqual(abortedRes, { kind: 'disconnect' });
});

// The service holds per-account process locks that exist on Linux only (live/setup.ts).
test('服务进程：配置了 asset 时读数据目录里的 asset.sqlite，导入后无需重启', { skip: process.platform !== 'linux' && '服务进程只在 Linux 上运行' }, () => withTempDir('tp-asset-service-', async dir => {
  const fake = new FakeAster();
  const { createServer } = await import('node:net');
  const port = await new Promise<number>(resolve => { const probe = createServer().listen(0, '127.0.0.1', () => { const { port } = probe.address() as { port: number }; probe.close(() => resolve(port)); }); });
  const { startService } = await import('../src/service/main.ts');
  const app = { index: Buffer.from('<!doctype html><title>统一交易平台</title><script type="module" src="/assets/app-1.js"></script>'), assets: new Map([['app-1.js', { body: Buffer.from('void 0;'), type: 'text/javascript; charset=utf-8' }]]) };
  const data = join(dir, 'data');
  try {
    const run = await startService({ config: parseServiceConfig({ secretsFile: '/etc/tp/secrets.json', asset: {} }), secrets: { accounts: new Map(), feishu: null }, dir: data, port, fetchImpl: fake.fetch, app });
    try {
      let link = '';
      for (let i = 0; i < 100 && !link; i++) { try { link = readFileSync(join(data, 'access-url'), 'utf8').trim().split('\n').at(-1)!; } catch { await new Promise(resolve => setTimeout(resolve, 20)); } }
      const cookie = (await fetch(link, { redirect: 'manual' })).headers.get('set-cookie')!.split(';')[0]!;
      const state = async () => await (await fetch(`http://127.0.0.1:${port}/api/asset/state`, { headers: { cookie } })).json() as { imported: boolean; assets: number };
      assert.equal((await state()).imported, false);
      const from = join(dir, 'ledger.sqlite');
      writeWorkbenchLedger(from, { now: NOW });
      importLedger({ from, owner: OWNER, dataDir: data, now: () => NOW });
      assert.deepEqual(await state(), { ...(await state()), imported: true, assets: 6 });
    } finally { await run.shutdown(); await run.done; }
  } finally {
    process.removeAllListeners('SIGINT'); process.removeAllListeners('SIGTERM');
  }
}));
