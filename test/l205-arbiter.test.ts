// 平台级 L205 账户/标的占用锁与跨策略名义配额仲裁 R3 测试套件：
// 1. 归一化键 (venue, accountKey, symbol) 与跨模式/跨格式对齐；
// 2. 全部 7 大执行域互相冲突拦截、不自阻断、不同账户物理隔离；
// 3. 提供方异常/降级/未知态与损坏配额库严格 fail-closed + 敏感信息脱敏；
// 4. CrossEx / Options / FundingBook / Apyx / ExDiv / Oil / Native-Spread 真实接线跨模块冲突；
// 5. 并发配额预留防超扣、三档配额上限、TTL 过期自动释放、重启持久化与 WAL/journal_size_limit 校验；
// 6. 受控 HTTP 接口 GET /api/risk/l205 与 POST /api/risk/l205/quotas 鉴权、CSRF、参数校验、只读令牌 403 与零明文脱敏。
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { APYX_HEDGE_SYMBOL } from '../src/apyx/contracts.ts';
import { createApyxL205Coordinator } from '../src/apyx/l205-coordinator.ts';
import { accountKey, ContractError, type AccountBinding } from '../src/contracts.ts';
import { openCrossEx } from '../src/crossex/service.ts';
import type { Account as CrossExAccount, CrossExClient } from '../src/crossex/types.ts';
import { createExecutor } from '../src/executor.ts';
import { createFundingBookEngine, FundingBookError, type MarketSource, type SourceQuote } from '../src/fundingbook/engine.ts';
import { openFundingBookStore } from '../src/fundingbook/store.ts';
import { createExecutorServer } from '../src/http.ts';
import { createOptionsClient } from '../src/options/client.ts';
import { createOptionsEngine } from '../src/options/engine.ts';
import { createOptionMarket } from '../src/options/market.ts';
import { openOptionsStore } from '../src/options/store.ts';
import { DEFAULT_ESTIMATES } from '../src/options/strategy.ts';
import { createReadTokens } from '../src/read-token.ts';
import { readLocalBinanceL205, readLocalVenueL205 } from '../src/service/local-l205.ts';
import { createSimulatedVenues, SIM_BINDINGS } from '../src/simulation.ts';
import {
  accountRefOf,
  buildL205Key,
  createL205Arbiter,
  L205_ARBITER_DB_FILE,
  L205_DOMAIN_KEYS,
  maskL205AccountKey,
  normalizeL205AccountKey,
  normalizeL205Symbol,
  sanitizeL205Reason,
  type L205Claim,
  type L205DomainKey,
  type L205ModuleKey,
  type L205SnapshotView,
} from '../src/service/l205-arbiter.ts';
import { wireL205Arbiter } from '../src/service/l205-wiring.ts';
import { openStore } from '../src/store.ts';
import { bindAccounts, openIntent, SESSION, START } from './harness.ts';
import { closeServer, listenServer, loginCookie } from './helpers/http-server.ts';
import { withTempDir as withManagedTempDir } from './helpers/temp-dir.ts';
import { FakeOptions, FRIDAY, UID as OPTIONS_UID } from './options-fake.ts';

function withTempDir<T>(fn: (dir: string) => T | Promise<T>): Promise<T> {
  return Promise.resolve(withManagedTempDir('tp-l205-', fn));
}

function makeExecutorDb(): DatabaseSync {
  const db = new DatabaseSync(':memory:');
  db.exec(`
    CREATE TABLE accounts (account_key TEXT PRIMARY KEY, venue TEXT NOT NULL, environment TEXT NOT NULL, account_id TEXT NOT NULL);
    CREATE TABLE locks (resource TEXT PRIMARY KEY, job_id TEXT NOT NULL);
    CREATE TABLE jobs (id TEXT PRIMARY KEY, status TEXT NOT NULL, final INTEGER NOT NULL DEFAULT 0, json TEXT NOT NULL);
    CREATE TABLE native_spread_rules (id TEXT PRIMARY KEY, json TEXT NOT NULL, ended INTEGER NOT NULL DEFAULT 0);
  `);
  return db;
}

function openQuotaExecutor(dir: string, now: () => number, { binance, bybit }: ReturnType<typeof createSimulatedVenues>) {
  const store = openStore(join(dir, 'executor.sqlite'));
  const wired = wireL205Arbiter({
    executorDb: () => store.db,
    oil: () => undefined, oilRules: () => undefined, oilBinanceBinding: () => SIM_BINDINGS[0],
    apyx: () => undefined, exdivArb: () => undefined, crossEx: () => undefined, options: () => undefined, fundingbook: () => undefined,
  }, { dir, now });
  const ex = createExecutor({
    store, connectors: [binance, bybit], now, budgets: { previewTtlMs: 120_000 },
    checkExternalConflict: wired.checkExternalExecutorConflict,
  });
  assert.equal(ex.acquire(), true);
  bindAccounts(ex);
  return {
    ex, wired, arbiter: wired.arbiter, db: store.db,
    close() { ex.close(); wired.close(); store.close(); },
  };
}

const confirmBody = (previewId: string) => ({ previewId, requestId: randomUUID(), confirmLive: true });
const quotaExceeded = (err: unknown) => err instanceof ContractError && err.code === 'l205_quota_exceeded' && err.status === 409;

test('#246 CL 限价挂单跨 59999 / 60000 / 60001ms，BZ 预览和确认均受限，撤清后释放', async () => {
  await withTempDir(async dir => {
    let clock = START;
    const now = () => clock;
    const venues = createSimulatedVenues(now);
    const run = openQuotaExecutor(dir, now, venues);
    const { ex, arbiter, db } = run;
    const bn = accountKey(SIM_BINDINGS[0]);
    const bz = { ...openIntent(), symbol: 'BZUSDT' };
    try {
      arbiter.setQuota({ module: 'oil', maxNotionalUsd: 100 });
      arbiter.setQuota({ accountKey: bn, maxNotionalUsd: 100 });
      arbiter.setQuota({ module: 'oil', accountKey: bn, maxNotionalUsd: 100 });
      const second = await ex.preview(bz, SESSION);
      const first = await ex.preview(openIntent({ orderType: 'limit', limitPrice: '68', timeoutMs: 180_000 }), SESSION);
      const held = ex.confirm(confirmBody(first.id), SESSION).job;
      await ex.tick();
      assert.equal(ex.jobView(held.id).legs[0].operation?.state, 'open');
      const inspect = new DatabaseSync(join(dir, L205_ARBITER_DB_FILE), { readOnly: true });
      try {
        assert.equal(inspect.prepare('SELECT count(*) AS n FROM l205_reservations').get()!.n, 0, '执行器任务不依赖可过期或续租的记录');
      } finally { inspect.close(); }
      // 写者心跳独立于额度。无需续租，短租约失效或清理均不得释放持锁任务。
      clock = START + 30_000;
      assert.equal(ex.acquire(), true);
      for (const elapsed of [59_999, 60_000, 60_001]) {
        clock = START + elapsed;
        assert.equal(ex.acquire(), true);
        assert.equal(arbiter.extendQuota(held.id), false);
        arbiter.pruneExpiredReservations();
        const snap = arbiter.snapshot();
        assert.equal(snap.activeReservationCount, 1);
        assert.equal(snap.quotas.length, 3);
        for (const q of snap.quotas) {
          assert.equal(q.usedNotionalUsd, Number(first.notional), q.scopeId);
          assert.equal(q.activeReservations, 1);
        }
        await assert.rejects(ex.preview(bz, SESSION), quotaExceeded);
        assert.throws(() => ex.confirm(confirmBody(second.id), SESSION), quotaExceeded);
        assert.equal(db.prepare('SELECT COUNT(*) AS n FROM jobs').get()!.n, 1);
      }
      assert.equal(venues.binance.calls.place, 1);
      assert.equal(venues.bybit.calls.place, 0);
      const peer = { module: 'exdiv-arb' as const, venue: 'binance', accountKey: bn, symbol: 'KORUUSDT', notionalUsd: 35 };
      assert.equal(arbiter.reserveQuota(peer).ok, false, '账户额度跨策略共享');
      assert.equal(arbiter.checkQuotasBatch([{ ...peer, notionalUsd: 15 }, { ...peer, notionalUsd: 15 }]).ok, false);
      assert.equal(arbiter.checkQuotaAvailable({ ...peer, accountKey: 'binance:simulated:other' }).ok, true);
      const short = arbiter.reserveQuota({ ...peer, notionalUsd: 20 });
      assert.ok(short.ok);
      assert.equal(arbiter.snapshot().activeReservationCount, 2);
      assert.equal(arbiter.getQuotas().find(q => q.scopeKind === 'account')?.usedNotionalUsd, Number(first.notional) + 20);
      arbiter.releaseQuota(short.reservationId);
      ex.requestStop(held.id, randomUUID(), SESSION);
      for (let i = 0; i < 5 && ex.jobView(held.id).locked; i++) await ex.tick();
      assert.equal(ex.jobView(held.id).status, 'stopped');
      assert.equal(arbiter.snapshot().activeReservationCount, 0);
      assert.equal(ex.confirm(confirmBody(second.id), SESSION).accepted, true);
    } finally { run.close(); }
  });
});

test('#246 重启保留 attention 开仓占额，兼容旧预留且人工解锁回滚不能释放额度', async () => {
  await withTempDir(async dir => {
    let clock = START;
    const now = () => clock;
    const venues = createSimulatedVenues(now);
    const before = openQuotaExecutor(dir, now, venues);
    let jobId: string, usd: number;
    try {
      before.arbiter.setQuota({ module: 'oil', maxNotionalUsd: 100 });
      venues.bybit.inject({ operation: 'place', mode: 'reject' });
      const preview = await before.ex.preview(openIntent(), SESSION);
      usd = Number(preview.notional);
      jobId = before.ex.confirm(confirmBody(preview.id), SESSION).job.id;
      for (let i = 0; i < 8 && before.ex.jobView(jobId).status !== 'attention'; i++) await before.ex.tick();
      assert.equal(before.ex.jobView(jobId).status, 'attention');
      assert.equal(before.ex.jobView(jobId).locked, true);
      before.ex.close();
      assert.equal(before.arbiter.snapshot().activeReservationCount, 1, '交还写租约不释放持锁任务');
    } finally { before.close(); }
    const legacy = createL205Arbiter({ dir, now });
    try {
      assert.ok(legacy.reserveQuota({
        module: 'oil', venue: 'binance', accountKey: accountKey(SIM_BINDINGS[0]),
        symbol: 'CLUSDT', notionalUsd: usd, reason: 'oil confirm',
      }).ok);
    } finally { legacy.close(); }
    const after = openQuotaExecutor(dir, now, venues);
    const { ex, db, arbiter } = after;
    const bz = { ...openIntent(), symbol: 'BZUSDT' };
    try {
      assert.equal(arbiter.snapshot().activeReservationCount, 1, '旧短租约与持锁任务不双扣');
      assert.equal(arbiter.getQuotas()[0]?.usedNotionalUsd, usd);
      const extra = arbiter.reserveQuota({
        module: 'oil', venue: 'binance', accountKey: accountKey(SIM_BINDINGS[0]),
        symbol: 'BZUSDT', notionalUsd: 10, reason: 'oil confirm',
      });
      assert.ok(extra.ok);
      assert.equal(arbiter.snapshot().activeReservationCount, 2, '本次新预留即使备注相同也正常计入');
      arbiter.releaseQuota(extra.reservationId);
      clock += 30_000;
      assert.ok(ex.acquire());
      clock += 30_001;
      assert.ok(ex.acquire());
      await assert.rejects(ex.preview(bz, SESSION), quotaExceeded);
      db.exec("CREATE TRIGGER fail_release AFTER DELETE ON locks BEGIN SELECT RAISE(ABORT, 'release failed'); END");
      assert.throws(() => ex.acknowledge(jobId, randomUUID(), SESSION), /release failed/);
      assert.equal(arbiter.snapshot().activeReservationCount, 1);
      assert.equal(ex.jobView(jobId).locked, true);
      db.exec('DROP TRIGGER fail_release');
      assert.equal(ex.acknowledge(jobId, randomUUID(), SESSION).locked, false);
      assert.equal(arbiter.snapshot().activeReservationCount, 0);
      await ex.preview(bz, SESSION);
    } finally { after.close(); }
  });
});

test('#246 持久额度读取失败拒绝新增，真实平仓确认与原单撤单仍可用', async () => {
  await withTempDir(async dir => {
    const now = () => START;
    const venues = createSimulatedVenues(now);
    const run = openQuotaExecutor(dir, now, venues);
    const { ex, db, arbiter } = run;
    try {
      arbiter.setQuota({ module: 'oil', maxNotionalUsd: 1_000 });
      const held = ex.confirm(confirmBody((await ex.preview(openIntent({ orderType: 'limit', limitPrice: '68' }), SESSION)).id), SESSION).job;
      await ex.tick();
      const bz = { ...openIntent(), symbol: 'BZUSDT' };
      const pending = await ex.preview(bz, SESSION);
      const row = db.prepare('SELECT json FROM jobs WHERE id = ?').get(held.id)!;
      db.prepare("UPDATE jobs SET json = json_set(json, '$.legs[1]', json_extract(json, '$.legs[0]')) WHERE id = ?").run(held.id);
      assert.equal(arbiter.snapshot().failClosed, true, '重复腿不能代替另一个账户的锁');
      for (const [field, value] of [
        ['quantity', '0'], ['instrument.contractSize', '0'],
        ['accountKey', accountKey({ ...SIM_BINDINGS[0], environment: 'mainnet' })],
      ] as const) {
        db.prepare('UPDATE jobs SET json = json_set(?, ?, ?) WHERE id = ?').run(row.json!, '$.legs[0].' + field, value, held.id);
        assert.equal(arbiter.checkStoreHealth().ok, false, field);
      }
      db.prepare("UPDATE jobs SET json = json_set(?, '$.legs[0].instrument.contractSize', 'PRIVATE-ACCOUNT-ID') WHERE id = ?").run(row.json!, held.id);
      const unavailable = (err: unknown) => err instanceof ContractError && err.code === 'l205_store_unavailable' && err.status === 503;
      assert.throws(() => ex.confirm(confirmBody(pending.id), SESSION), unavailable);
      await assert.rejects(ex.preview(bz, SESSION), unavailable);
      const snap = arbiter.snapshot();
      assert.equal(snap.failClosed, true);
      assert.equal(snap.storeAvailable, false);
      assert.doesNotMatch(JSON.stringify(snap), /PRIVATE-ACCOUNT-ID/);
      assert.equal(arbiter.checkStoreHealth().ok, false);
      const peer = { module: 'exdiv-arb' as const, venue: 'binance', accountKey: accountKey(SIM_BINDINGS[0]), symbol: 'KORUUSDT', notionalUsd: 1 };
      assert.equal(arbiter.reserveQuota(peer).ok, false);
      assert.equal(arbiter.checkQuotasBatch([peer]).ok, false);
      venues.binance.setPosition(SIM_BINDINGS[0].accountId, 'BZUSDT', 'long', '1');
      venues.bybit.setPosition(SIM_BINDINGS[1].accountId, 'BZUSDT', 'short', '1');
      const close = await ex.preview({ ...bz, action: 'close' }, SESSION);
      const closing = ex.confirm(confirmBody(close.id), SESSION).job;
      assert.equal(closing.action, 'close');
      db.prepare('UPDATE jobs SET json = ? WHERE id = ?').run(row.json!, held.id);
      assert.equal(arbiter.snapshot().activeReservationCount, 1, '恢复读取后只计开仓，不计平仓');
      db.prepare("UPDATE jobs SET json = json_set(json, '$.market', 'invalid') WHERE id = ?").run(held.id);
      assert.equal(arbiter.checkStoreHealth().ok, false);
      ex.requestStop(held.id, randomUUID(), SESSION);
      for (let i = 0; i < 8 && (ex.jobView(held.id).locked || ex.jobView(closing.id).locked); i++) await ex.tick();
      assert.equal(ex.jobView(held.id).status, 'stopped');
      assert.equal(ex.jobView(closing.id).status, 'completed');
      assert.equal(arbiter.snapshot().activeReservationCount, 0);
    } finally { run.close(); }
  });
});

test('#246 未写 market 的旧金油与海力士任务按两腿识别，每账户仅占用一次', async () => {
  await withTempDir(async dir => {
    const now = () => START;
    const run = openQuotaExecutor(dir, now, createSimulatedVenues(now));
    const { ex, arbiter } = run;
    try {
      const bn = accountKey(SIM_BINDINGS[0]);
      for (const market of ['goldoil', 'hynix'] as const) {
        const [short, long] = market === 'goldoil' ? ['CLUSDT', 'XAUUSDT'] : ['SKHYUSDT', 'SKHYNIXUSDT'];
        const plan = await ex.preview({
          market, preset: 'same-exchange', action: 'open', timeoutMs: 60_000,
          legs: [
            { venue: 'binance', symbol: short, side: 'short', orderType: 'market', notional: '1000' },
            { venue: 'binance', symbol: long, side: 'long', orderType: 'market', notional: '1000' },
          ],
        }, SESSION);
        ex.confirm(confirmBody(plan.id), SESSION);
        const cap = arbiter.setQuota({ module: market, accountKey: bn, maxNotionalUsd: 1500 }).quota!;
        assert.equal(cap.activeReservations, 1);
        assert.equal(cap.usedNotionalUsd, Math.round(Number(plan.notional) * 100) / 100);
      }
      assert.equal(arbiter.setQuota({ module: 'oil', maxNotionalUsd: 1000 }).quota?.usedNotionalUsd, 0);
      assert.equal(arbiter.setQuota({ accountKey: bn, maxNotionalUsd: 3000 }).quota?.activeReservations, 2);
    } finally { run.close(); }
  });
});

test('归一化键 (venue, accountKey, symbol)：统一跨模块格式且不合并不同账户与期权合约', () => {
  // Apyx 4 段 hedgeAccountKey 与 3 段 accountKey 与裸 UID 精确对齐
  assert.equal(normalizeL205AccountKey('binance', 'binance:mainnet:10008899:portfolio-margin'), 'binance:mainnet:10008899');
  assert.equal(normalizeL205AccountKey('binance', 'binance:mainnet:10008899:standard'), 'binance:mainnet:10008899');
  assert.equal(normalizeL205AccountKey('binance', 'binance:mainnet:10008899'), 'binance:mainnet:10008899');
  assert.equal(normalizeL205AccountKey('binance', '10008899'), 'binance:mainnet:10008899');
  assert.notEqual(
    normalizeL205AccountKey('binance', '10008899'),
    normalizeL205AccountKey('binance', '20009999'),
  );
  // EVM 地址统一小写
  assert.equal(
    normalizeL205AccountKey('hyperliquid', 'hyperliquid:mainnet:0xAbCdEF1234567890AbCdEF1234567890AbCdEF12'),
    'hyperliquid:mainnet:0xabcdef1234567890abcdef1234567890abcdef12',
  );

  // 合约标的归一化
  assert.equal(normalizeL205Symbol('BTC'), 'BTCUSDT');
  assert.equal(normalizeL205Symbol('btc_usdt', 'gate'), 'BTCUSDT');
  assert.equal(normalizeL205Symbol('BTC-USDT-SWAP', 'okx'), 'BTCUSDT');
  assert.equal(normalizeL205Symbol('BTC-PERP', 'hyperliquid'), 'BTCUSDT');
  assert.equal(normalizeL205Symbol('BTC-USDC', 'lighter'), 'BTCUSDT');
  assert.equal(normalizeL205Symbol('BTCUSDC', 'binance'), 'BTCUSDC');
  assert.equal(normalizeL205Symbol('GATE_FUTURE_KORU_USDT', 'gate'), 'KORUUSDT');
  assert.equal(normalizeL205Symbol('KORU_USDT', 'gate'), 'KORUUSDT');
  assert.equal(normalizeL205Symbol('xyz:NVDA', 'hl-xyz'), 'XYZ:NVDA');
  // 期权合约绝不与永续 BTCUSDT 合并
  assert.equal(normalizeL205Symbol('BTC-25DEC26-100000-C', 'bybit'), 'BTC-25DEC26-100000-C');
  assert.notEqual(
    buildL205Key('bybit', '555666', 'BTC-25DEC26-100000-C').key,
    buildL205Key('bybit', '555666', 'BTCUSDT').key,
  );
});

test('7 大执行域互相冲突拦截：任一域占用 (venue, accountKey, symbol) 拦截其余 6 域且不自阻断、不同账户隔离', () => {
  const arbiter = createL205Arbiter({ dbPath: ':memory:' });
  try {
    const activeByDomain = new Map<L205DomainKey, L205Claim[]>();
    for (const domain of L205_DOMAIN_KEYS) {
      activeByDomain.set(domain, []);
      arbiter.registerProvider({
        module: domain,
        ...(domain === 'oil' ? { coversModules: ['oil', 'hynix', 'goldoil'] } : {}),
        read: () => ({ status: 'ok', claims: activeByDomain.get(domain)! }),
      });
    }

    // 逐域注入同一 (binance, binance:mainnet:10008899, BTCUSDT) 占用，校验对其余 6 域 100% 拦截、对自身放行
    for (const holder of L205_DOMAIN_KEYS) {
      for (const d of L205_DOMAIN_KEYS) activeByDomain.set(d, []);
      activeByDomain.set(holder, [{
        venue: 'binance',
        accountKey: 'binance:mainnet:10008899',
        symbol: 'BTC_USDT',
        kind: 'position',
        reason: `${holder} 正在占用 BTCUSDT`,
      }]);

      // 自身不自阻断（oil 覆盖 hynix/goldoil）
      assert.equal(arbiter.checkSymbolConflict(holder, 'binance', 'binance:mainnet:10008899', 'BTCUSDT').ok, true, `${holder} 不应自阻断`);
      if (holder === 'oil') {
        assert.equal(arbiter.checkSymbolConflict('hynix', 'binance', 'binance:mainnet:10008899', 'BTCUSDT').ok, true);
        assert.equal(arbiter.checkSymbolConflict('goldoil', 'binance', 'binance:mainnet:10008899', 'BTCUSDT').ok, true);
      }

      // 其余 6 个域必须全部拦截，且不同账户/不同标的不误伤
      for (const peer of L205_DOMAIN_KEYS) {
        if (peer === holder) continue;
        const blocked = arbiter.checkSymbolConflict(peer, 'binance', 'binance:mainnet:10008899:portfolio-margin', 'BTC');
        assert.equal(blocked.ok, false, `${holder} 必须拦截 ${peer}`);
        assert.equal(blocked.blocked, true);
        assert.equal(blocked.blockerModule, holder);

        const busy = arbiter.listBusySymbols(peer, 'binance', 'binance:mainnet:10008899');
        assert.equal(busy.failClosed, false);
        assert.equal(busy.symbols.has('BTCUSDT'), true);

        // 不同账户 UID 物理隔离
        const otherAcc = arbiter.checkSymbolConflict(peer, 'binance', 'binance:mainnet:99998888', 'BTCUSDT');
        assert.equal(otherAcc.ok, true, `${holder} 不应阻断不同账户的 ${peer}`);

        // 不同标的不误伤
        const otherSym = arbiter.checkSymbolConflict(peer, 'binance', 'binance:mainnet:10008899', 'ETHUSDT');
        assert.equal(otherSym.ok, true, `${holder} 不应阻断不同标的的 ${peer}`);
      }
    }

    // 两个域重叠占用同一标的时 snapshot.conflicts 产出脱敏 overlap 冲突
    for (const d of L205_DOMAIN_KEYS) activeByDomain.set(d, []);
    activeByDomain.set('exdiv-arb', [{ venue: 'binance', accountKey: 'binance:mainnet:10008899', symbol: 'SOLUSDT', kind: 'order', reason: '除息挂单' }]);
    activeByDomain.set('native-spread', [{ venue: 'binance', accountKey: 'binance:mainnet:10008899', symbol: 'SOL', kind: 'rule', reason: '原生规则' }]);
    const snap = arbiter.snapshot();
    assert.equal(snap.failClosed, false);
    assert.equal(snap.conflicts.length, 1);
    assert.equal(snap.conflicts[0]!.kind, 'overlap');
    assert.deepEqual(snap.conflicts[0]!.modules, ['exdiv-arb', 'native-spread']);
    assert.equal(snap.conflicts[0]!.accountMasked, 'binance:mainnet:***8899');
  } finally {
    arbiter.close();
  }
});

test('Provider 异常、未知/降级态与损坏配额库均严格 fail-closed，且错误信息脱敏零泄露', () => {
  const secretPrivKey = '0x' + 'ab'.repeat(32);
  const rawUid = '7788996655';
  const arbiter = createL205Arbiter({ dbPath: ':memory:' });
  try {
    let mode: 'ok' | 'throw' | 'degraded_scoped' | 'unknown_global' | 'malformed_claim' = 'throw';
    arbiter.registerProvider({
      module: 'exdiv-arb',
      read() {
        if (mode === 'throw') {
          throw new Error(`sqlite failed for binance:mainnet:${rawUid} privateKey=${secretPrivKey} Bearer tpr_secret123`);
        }
        if (mode === 'degraded_scoped') {
          return {
            status: 'degraded',
            error: `账户 binance:mainnet:${rawUid} 尚未核实`,
            affectedAccounts: [{ venue: 'binance', accountKey: `binance:mainnet:${rawUid}` }],
            claims: [],
          };
        }
        if (mode === 'unknown_global') {
          return { status: 'unknown', error: '全局状态未知', claims: [] };
        }
        if (mode === 'malformed_claim') {
          return {
            status: 'ok',
            claims: [{ venue: 'gate', accountKey: 'gate:mainnet:123456', symbol: '   ', kind: 'order', reason: 'bad' }],
          };
        }
        return { status: 'ok', claims: [] };
      },
    });

    // 1. 抛错 -> 全局 fail-closed 且错误信息彻底脱敏
    const errRes = arbiter.checkSymbolConflict('native-spread', 'okx', 'okx:mainnet:55551111', 'ETHUSDT');
    assert.equal(errRes.ok, false);
    assert.equal(errRes.failClosed, true);
    assert.equal(errRes.blockerModule, 'exdiv-arb');
    assert.equal(errRes.blockerKind, 'error');
    assert.ok(!errRes.reason!.includes(secretPrivKey), '私钥不可出现在冲突原因中');
    assert.ok(!errRes.reason!.includes(rawUid), '完整 UID 不可出现在冲突原因中');
    assert.ok(!errRes.reason!.includes('tpr_secret123'), 'Bearer 令牌不可出现在冲突原因中');

    const busyErr = arbiter.listBusySymbols('apyx', 'binance', `binance:mainnet:${rawUid}`);
    assert.equal(busyErr.failClosed, true);
    assert.equal(busyErr.blockerModule, 'exdiv-arb');

    const snapErr = arbiter.snapshot();
    assert.equal(snapErr.failClosed, true);
    assert.equal(snapErr.providers[0]!.status, 'error');
    const serialized = JSON.stringify(snapErr);
    assert.ok(!serialized.includes(secretPrivKey));
    assert.ok(!serialized.includes(rawUid));
    assert.ok(!serialized.includes('tpr_secret123'));

    // 2. 限域 degraded -> 仅阻断受影响账户，放行无关场所
    mode = 'degraded_scoped';
    const hitScoped = arbiter.checkSymbolConflict('oil', 'binance', `binance:mainnet:${rawUid}`, 'CLUSDT');
    assert.equal(hitScoped.ok, false);
    assert.equal(hitScoped.failClosed, true);
    const missScoped = arbiter.checkSymbolConflict('oil', 'okx', 'okx:mainnet:55551111', 'CLUSDT');
    assert.equal(missScoped.ok, true);

    // 3. 无 affectedAccounts 的 unknown -> 全局 fail-closed
    mode = 'unknown_global';
    const hitGlobal = arbiter.checkSymbolConflict('options', 'bybit', 'bybit:mainnet:88887777', 'BTCUSDT');
    assert.equal(hitGlobal.ok, false);
    assert.equal(hitGlobal.failClosed, true);

    // 4. 畸形空标的 -> 同账户通配 fail-closed
    mode = 'malformed_claim';
    const hitMalformed = arbiter.checkSymbolConflict('crossex', 'gate', 'gate:mainnet:123456', 'KORUUSDT');
    assert.equal(hitMalformed.ok, false);
    assert.equal(hitMalformed.failClosed, true);
  } finally {
    arbiter.close();
  }

  // 5. 不可写 SQLite 路径 -> 配额库降级 fail-closed，不崩主进程
  return withTempDir(dir => {
    const blockedPath = join(dir, 'occupied-file');
    writeFileSync(blockedPath, 'not-a-directory');
    const degradedArbiter = createL205Arbiter({ dbPath: join(blockedPath, 'l205-arbiter.sqlite') });
    try {
      const snap = degradedArbiter.snapshot();
      assert.equal(snap.storeAvailable, false);
      assert.equal(snap.failClosed, true);
      const r = degradedArbiter.reserveQuota({
        module: 'exdiv-arb',
        venue: 'binance',
        accountKey: 'binance:mainnet:10008899',
        symbol: 'BTCUSDT',
        notionalUsd: 500,
      });
      assert.equal(r.ok, false);
      if (!r.ok) assert.equal(r.code, 'l205_store_unavailable');
      assert.throws(
        () => degradedArbiter.setQuota({ module: 'exdiv-arb', maxNotionalUsd: 1000 }),
        (err: unknown) => err instanceof ContractError && err.status === 503 && err.code === 'l205_store_unavailable',
      );
    } finally {
      degradedArbiter.close();
    }
  });
});

test('CrossEx / Options / FundingBook / Apyx / ExDiv / Oil / Native-Spread 真实接线跨模块冲突', async () => {
  await withTempDir(async dir => {
    const execDb = makeExecutorDb();
    const oilBinance: AccountBinding = {
      venue: 'binance',
      environment: 'mainnet',
      accountId: '10008899',
      accountMode: 'portfolio-margin',
      credentialVersion: 1,
    };
    const bybitUid = OPTIONS_UID;
    const gateUid = '99001122';
    const bitgetUid = '33445566';

    execDb.prepare('INSERT INTO accounts (account_key, venue, environment, account_id) VALUES (?, ?, ?, ?)').run(accountKey(oilBinance), 'binance', 'mainnet', oilBinance.accountId);
    execDb.prepare('INSERT INTO accounts (account_key, venue, environment, account_id) VALUES (?, ?, ?, ?)').run(`bybit:mainnet:${bybitUid}`, 'bybit', 'mainnet', bybitUid);
    execDb.prepare('INSERT INTO accounts (account_key, venue, environment, account_id) VALUES (?, ?, ?, ?)').run(`gate:mainnet:${gateUid}`, 'gate', 'mainnet', gateUid);
    execDb.prepare('INSERT INTO accounts (account_key, venue, environment, account_id) VALUES (?, ?, ?, ?)').run(`bitget:mainnet:${bitgetUid}`, 'bitget', 'mainnet', bitgetUid);

    let crossExRef: ReturnType<typeof openCrossEx> | undefined;
    let optionsEngineRef: ReturnType<typeof createOptionsEngine> | undefined;
    let optionsRunning = true;
    let fbEngineRef: ReturnType<typeof createFundingBookEngine> | undefined;
    let apyxBusy = new Set<string>();
    let exdivBusy = new Set<string>();

    const wired = wireL205Arbiter({
      executorDb: () => execDb,
      oil: () => undefined,
      oilRules: () => undefined,
      oilBinanceBinding: () => oilBinance,
      platformBitgetAccountKey: () => `bitget:mainnet:${bitgetUid}`,
      platformGateAccountKey: () => `gate:mainnet:${gateUid}`,
      apyx: () => ({
        views: {} as never,
        busy: () => [],
        busySymbols: () => apyxBusy,
        l205Status: () => ({ degradedReason: null, accountKeys: [accountKey(oilBinance)], busySymbols: apyxBusy }),
        walletAddress: () => null,
        tradingAddress: () => null,
        walletAddresses: () => [],
        loop: async () => {},
        shutdown: () => {},
        drain: async () => {},
        close: () => {},
      }),
      exdivArb: () => ({
        engine: undefined,
        degradedReason: null,
        loop: async () => {},
        beginStop: () => {},
        drain: async () => {},
        usesOilBinance: () => true,
        busySymbols: () => exdivBusy,
        oilSwitchBlockers: () => [],
        hlSignerAddresses: () => [],
      }),
      crossEx: () => crossExRef,
      options: () => ({
        accountId: bybitUid,
        start: async () => {},
        running: () => (optionsRunning && optionsEngineRef ? { runtime: {} as never, engine: optionsEngineRef } : undefined),
        problem: () => null,
        views: {} as never,
        loop: async () => {},
        abort: () => {},
        stop: async () => {},
      }),
      fundingbook: () => ({
        views: {} as never,
        l205Claims: () => fbEngineRef!.l205Claims(),
        loop: async () => {},
        shutdown: () => {},
        close: () => {},
      }),
      resolveFundingBookAccountKey: (accountId, venue) => {
        if (accountId === 'binance-1' && venue === 'binance') return accountKey(oilBinance);
        if (accountId === 'bybit-1' && venue === 'bybit') return `bybit:mainnet:${bybitUid}`;
        return undefined;
      },
    }, { dir });

    let nowMs = FRIDAY;
    const crossAccount = (ownedGate = '0'): CrossExAccount => ({
      uid: gateUid,
      at: nowMs,
      equity: '50000',
      initialMargin: '1000',
      available: '49000',
      leverage: { GATE: '3', BINANCE: '3', OKX: '3' },
      positions: { GATE: ownedGate, BINANCE: ownedGate === '0' ? '0' : `-${ownedGate}`, OKX: '0' },
      positionVersion: 'v1',
      openOrders: [],
      risks: {
        GATE: [{ min: '0', max: '1000000', leverage: '10', maintenance: '0.01', deduction: '0' }],
        BINANCE: [{ min: '0', max: '1000000', leverage: '10', maintenance: '0.01', deduction: '0' }],
      },
      openBlocked: null,
    });
    const fakeCrossClient: CrossExClient = {
      async account() { return crossAccount(); },
      async history() { return { orders: [], trades: [] }; },
      async place() { return 'ord-1'; },
      async lookup() { return null; },
      async proveMissing() {},
      async setLeverage() {},
    };
    const makeCrossQuote = (venue: 'GATE' | 'BINANCE') => {
      const bid = venue === 'GATE' ? '9.99' : '10.05';
      const ask = venue === 'GATE' ? '10' : '10.06';
      return {
        venue,
        at: nowMs,
        bid,
        ask,
        bids: [[bid, '10000'] as [string, string]],
        asks: [[ask, '10000'] as [string, string]],
        mark: '10',
        markAt: nowMs,
        capacity: null,
        capacityAt: nowMs,
        capacityError: null,
        funding: '0',
        nextFunding: nowMs + 90_000,
        ruleAt: nowMs,
        error: null,
        rule: {
          min: '0.1',
          minNotional: '5',
          step: '0.1',
          maxLimit: '50000',
          maxMarket: '1000',
          tick: '0.001',
          defaultLeverage: '5',
          tiers: [{ min: '0', max: '999999', leverage: '25', maintenance: '0.01', deduction: '0' }],
          supportRpi: true,
        },
      };
    };
    const fakeCrossMarket = {
      async read() {
        return { gate: makeCrossQuote('GATE'), short: makeCrossQuote('BINANCE') };
      },
    };
    const crossDir = join(dir, 'crossex');
    mkdirSync(crossDir, { recursive: true });
    const crossEx = openCrossEx({
      dir: crossDir,
      assertWriter: () => {},
      now: () => nowMs,
      market: fakeCrossMarket as never,
      clientFactory: () => fakeCrossClient,
      holdLocks: async () => ({ release: () => {} }),
      checkL205: wired.crossExCheck,
    });
    crossExRef = crossEx;

    // 真实 Options 引擎（带 M50 永续对冲能力与真实 checkL205Order 守卫）
    const fakeOpt = new FakeOptions(() => nowMs);
    fakeOpt.permissions = { ContractTrade: ['Order', 'Position'], Derivatives: [], Wallet: [], Spot: [], Options: ['OptionsTrade'] };
    fakeOpt.dailyClose = 90_000;
    const optClient = createOptionsClient({
      credentials: { apiKey: 'opt-test-key', apiSecret: 'opt-test-secret' },
      fetchImpl: async (url, init) => fakeOpt.fetch(url, init),
    });
    const optMarket = createOptionMarket(optClient, { now: () => nowMs });
    const optStore = openOptionsStore(join(dir, 'options.sqlite'));
    const optionsEngine = createOptionsEngine({
      client: optClient,
      market: optMarket,
      store: optStore,
      uid: bybitUid,
      now: () => nowMs,
      sleep: () => new Promise(resolve => setTimeout(resolve, 2)),
      pollMs: 20,
      sampleMs: 40,
      checkL205Order: wired.optionsCheck,
      settings: {
        maxRiskUsd: 50_000,
        maxMarginUsd: 50_000,
        legQty: '1',
        strategyMode: 'trend_m50',
        orderTimeoutMs: 600,
        estimates: DEFAULT_ESTIMATES,
      },
    });
    await optMarket.refresh();
    await optionsEngine.trendTick();
    optionsEngineRef = optionsEngine;

    // 真实 FundingBook 引擎
    const fbStore = openFundingBookStore(join(dir, 'fundingbook.sqlite'));
    const fbQuotes: SourceQuote[] = [
      { exchange: 'binance', symbol: 'ETHUSDT', base: 'ETH', quoteCurrency: 'USDT', bid: 3000, ask: 3001, mark: 3000, last: 3000, fundingRate: 0.0001, fundingIntervalHours: 8 },
      { exchange: 'bybit', symbol: 'ETHUSDT', base: 'ETH', quoteCurrency: 'USDT', bid: 3000, ask: 3001, mark: 3000, last: 3000, fundingRate: -0.0001, fundingIntervalHours: 8 },
    ];
    const fbSource: MarketSource = {
      running: () => true,
      quotes: () => fbQuotes,
      funding: async () => [],
      price: async () => [],
    };
    const fbEngine = createFundingBookEngine({
      store: fbStore,
      source: () => fbSource,
      now: () => nowMs,
      checkL205Order: wired.fundingBookCheck,
    });
    fbEngineRef = fbEngine;

    try {
      // 核验全部 7 域已注册
      assert.deepEqual(wired.arbiter.registeredModules().sort(), [...L205_DOMAIN_KEYS].sort());

      // === A. CrossEx 跨模块双向冲突 ===
      const initState = await crossEx.state('BINANCE', 'sess-1');
      await crossEx.command('setup', {
        requestId: '11111111-1111-4111-8111-111111111111',
        confirm: true,
        bindingVersion: initState.bindingVersion,
        credentials: { key: 'k'.repeat(24), secret: 's'.repeat(40) },
      }, 'sess-1');

      const previewView = await crossEx.preview({
        action: 'open',
        short: 'BINANCE',
        qty: '10',
        slice: '10',
        intervalSec: 5,
        spreadBps: '10',
        slippageBps: '20',
        capital: '1000',
        gateLeverage: '3',
        shortLeverage: '3',
        feeBps: '5',
        dividend: '0',
      }, 'sess-1');

      // 1) 当 native-spread 占用同 Gate UID 的 KORUUSDT 时，CrossEx 开仓 start 被 L205 阻断
      execDb.prepare('INSERT INTO native_spread_rules (id, json, ended) VALUES (?, ?, 0)')
        .run('rule-koru', JSON.stringify({ ticket: { symbol: 'KORUUSDT', longVenue: 'gate', shortVenue: 'binance' } }));
      await assert.rejects(
        () => crossEx.command('start', {
          requestId: '22222222-2222-4222-8222-222222222222',
          confirm: true,
          previewId: previewView.previewId,
        }, 'sess-1'),
        (err: unknown) => err instanceof ContractError && err.status === 409 && /原生跨所|L205/.test(err.message),
      );

      // 2) 释放 native-spread 占用后，CrossEx 成功受理 start -> 立即反过来拦截 native-spread 对该 Gate UID 的 KORUUSDT
      execDb.prepare('DELETE FROM native_spread_rules WHERE id = ?').run('rule-koru');
      const started = await crossEx.command('start', {
        requestId: '33333333-3333-4333-8333-333333333333',
        confirm: true,
        previewId: previewView.previewId,
      }, 'sess-1');
      assert.ok(started.jobId);
      assert.equal(crossEx.l205Claims().busy, true);

      // native-spread 在同一 Gate UID 上开 KORUUSDT 被 CrossEx 拦截
      assert.throws(
        () => wired.checkExternalNativeConflict('KORUUSDT', ['gate', 'binance']),
        (err: unknown) => err instanceof ContractError && err.status === 409 && err.code === 'l205_conflict' && /CrossEx/.test(err.message),
      );

      // 停止 CrossEx 任务以便后续测试不受干扰
      await crossEx.command('control', {
        requestId: '44444444-4444-4444-8444-444444444444',
        confirm: true,
        jobId: started.jobId,
        action: 'stop',
      }, 'sess-1');

      // === B. Options 跨模块双向冲突 ===
      // 1) 当 options supervisor 已配置但尚未启动完成（running() === undefined），Bybit 同 UID 严格 fail-closed
      optionsRunning = false;
      assert.throws(
        () => wired.checkExternalNativeConflict('BTCUSDT', ['bybit', 'binance']),
        (err: unknown) => err instanceof ContractError && err.status === 409 && err.code === 'l205_conflict' && /期权/.test(err.message),
      );
      // 无关场所（okx + binance）不受影响
      wired.checkExternalNativeConflict('BTCUSDT', ['okx', 'binance']);
      optionsRunning = true;

      // 2) 当 native-spread 规则占用同 Bybit UID 的 BTCUSDT 时，options 真实 startTask(带永续对冲) 被 L205 阻断
      execDb.prepare('INSERT INTO native_spread_rules (id, json, ended) VALUES (?, ?, 0)')
        .run('rule-btc', JSON.stringify({ ticket: { symbol: 'BTCUSDT', longVenue: 'bybit', shortVenue: 'okx' } }));
      const optPlan = await optionsEngine.createPlan({ operation: 'open', mode: 'trend_m50', hedgeRatioPct: 50 });
      await assert.rejects(
        () => optionsEngine.startTask({ planId: optPlan.planId, requestId: 'opt-l205-req-1', confirmLive: true }),
        (err: unknown) => err instanceof ContractError && err.status === 409 && err.code === 'l205_conflict',
      );
      assert.equal(Object.keys(optionsEngine.state().tasks).length, 0, '被 L205 拦截的任务绝不可写入 state.tasks');
      execDb.prepare('DELETE FROM native_spread_rules WHERE id = ?').run('rule-btc');

      // 3) 当 options 内部存在活跃 BTCUSDT 永续对冲任务时，反过来拦截 oil & native-spread 在同 Bybit UID 上的 BTCUSDT
      const rawOptState = optionsEngine.state();
      rawOptState.tasks['task-opt-1'] = {
        id: 'task-opt-1',
        type: 'open',
        status: 'completed',
        planId: 'plan-1',
        requestId: 'req-opt-1',
        fingerprint: 'fp',
        acceptedAt: nowMs,
        startedAt: nowMs,
        finishedAt: nowMs,
        stopRequested: false,
        stopRequestedAt: null,
        mode: 'trend_m50',
        legs: {},
        links: [],
        netLegs: {},
        feeContext: { index: 100_000, feeRate: 0.0003, feeCapPct: 0.07 },
        minNetIncomeUsd: null,
        maxNetCostUsd: null,
        netBlocked: false,
        reserved: null,
        risk: null,
        riskBlocked: false,
        openingGroup: null,
        strategyStatus: 'open',
        closedAt: null,
        closeReason: null,
        closureEvidence: {},
        error: null,
        notified: [],
        hedge: {
          ratioPct: 50,
          symbol: 'BTCUSDT',
          side: 'Sell',
          link: 'tph-task-opt-1',
          status: 'filled',
          optionQty: '0.1',
          targetQty: '0.05',
          heldQty: '0',
          orderQty: '0.05',
          price: '90000',
          orderId: 'bybit-ord-1',
          filledQty: '0.05',
          avgPrice: '90000',
          message: null,
          createdAt: nowMs,
          lastPossibleSendAt: nowMs,
          updatedAt: nowMs,
        },
      };
      assert.equal(optionsEngine.l205Claims().claims.some(c => c.symbol === 'BTCUSDT'), true);
      assert.throws(
        () => wired.checkExternalExecutorConflict({
          market: 'oil',
          action: 'open',
          stage: 'preview',
          legs: [{ venue: 'bybit', accountKey: `bybit:mainnet:${bybitUid}`, symbol: 'BTCUSDT' }],
          notionalUsd: null,
        }),
        (err: unknown) => err instanceof ContractError && err.status === 409 && err.code === 'l205_conflict',
      );
      delete rawOptState.tasks['task-opt-1'];

      // === C. FundingBook 跨模块双向冲突 ===
      // 1) 向 fundingbook 写入真实活跃持仓 ETHUSDT（映射至 oil Binance 账户）
      fbStore.commitRound(
        {
          startedAt: nowMs,
          initialCapital: 10000,
          accounts: {
            'binance-1': {
              cash: 5000,
              funding: 0,
              fees: 0,
              realized: 0,
              positions: { ETH: { symbol: 'ETHUSDT', qty: 1.5, entry: 3000, fundingAt: nowMs } },
            },
            'bybit-1': {
              cash: 5000,
              funding: 0,
              fees: 0,
              realized: 0,
              positions: { ETH: { symbol: 'ETHUSDT', qty: -1.5, entry: 3000, fundingAt: nowMs } },
            },
          },
        },
        nowMs,
        { capital: 10000, gross: 9000, stepCount: 2, expectedApr: 0.1, optimisticApr: 0.12 },
        {
          id: 0,
          at: nowMs,
          capital: 10000,
          gross: 9000,
          stepCount: 2,
          expectedApr: 0.1,
          optimisticApr: 0.12,
          horizonDays: 90,
          safetySigma: 5,
          income: 100,
          cost: 10,
          required: 1000,
          lambda: 0,
          applied: true,
          accounts: [
            { id: 'binance-1', venue: 'binance', equityBefore: 5000, equity: 5000, gross: 4500, sigma: 100, mm: 45, required: 500, distance: 40, positions: [] },
            { id: 'bybit-1', venue: 'bybit', equityBefore: 5000, equity: 5000, gross: 4500, sigma: 100, mm: 45, required: 500, distance: 40, positions: [] },
          ],
          bases: [],
          steps: [],
        },
      );
      fbStore.saveSettings({
        enabled: true,
        capital: 10000,
        accounts: [
          { id: 'binance-1', venue: 'binance', mmrPct: 1, maxLeverage: 10, takerBps: 5 },
          { id: 'bybit-1', venue: 'bybit', mmrPct: 1, maxLeverage: 10, takerBps: 5.5 },
        ],
        bases: ['ETH'],
        shortDays: 9,
        longDays: 30,
        shortWeight: 0.5,
        volDays: 30,
        safetySigma: 5,
        horizonDays: 90,
        slippageBps: 2,
        reservePct: 5,
        maxGrossLeverage: 12,
        minLegUsd: 50,
        roundMinutes: 60,
        paperAuto: true,
      }, nowMs);
      // 重建 engine 以载入持久化仓位
      fbEngineRef = createFundingBookEngine({
        store: fbStore,
        source: () => fbSource,
        now: () => nowMs,
        checkL205Order: wired.fundingBookCheck,
      });
      assert.equal(fbEngineRef.l205Claims().claims.length, 2);

      // native-spread / exdiv-arb 尝试在同一 Binance 账户开 ETHUSDT 被 fundingbook 阻断
      assert.throws(
        () => wired.checkExternalNativeConflict('ETHUSDT', ['binance', 'okx']),
        (err: unknown) => err instanceof ContractError && err.status === 409 && err.code === 'l205_conflict' && /资金费组合/.test(err.message),
      );
      const exdivHit = wired.exdivExternalOilConflicts(['ETHUSDT']);
      assert.equal(exdivHit.length, 1);

      // 反向：当 oil 持有 Binance SOLUSDT 锁时，fundingbook 发单前钩子阻断
      execDb.prepare('INSERT INTO locks (resource, job_id) VALUES (?, ?)').run(`${accountKey(oilBinance)}:SOLUSDT`, 'job-oil-1');
      assert.throws(
        () => wired.fundingBookCheck([{ accountId: 'binance-1', venue: 'binance', symbol: 'SOLUSDT', action: 'open', notionalUsd: 1000 }]),
        (err: unknown) => err instanceof ContractError && err.status === 409 && err.code === 'l205_conflict',
      );

      // === D. ApyxL205Coordinator 接入统一平台仲裁（含 4 段 hedgeAccountKey 归一化）+ 原生错误码回归兼容 ===
      const apyxCoord = createApyxL205Coordinator({
        platformConflictCheck: wired.apyxPlatformConflictCheck,
      });
      execDb.prepare('INSERT INTO locks (resource, job_id) VALUES (?, ?)').run(`${accountKey(oilBinance)}:${APYX_HEDGE_SYMBOL}`, 'job-strc');
      const act = apyxCoord.beginActivation('cow', `${accountKey(oilBinance)}:portfolio-margin`);
      assert.equal(act.ok, false);
      if (!act.ok) assert.match(act.reason, /合约锁/);
      execDb.prepare('DELETE FROM locks WHERE job_id = ?').run('job-strc');

      // 原生跨所专属错误码回归保持 100% 兼容
      apyxBusy = new Set([APYX_HEDGE_SYMBOL]);
      assert.throws(
        () => wired.checkExternalNativeConflict(APYX_HEDGE_SYMBOL, ['binance', 'okx']),
        (err: unknown) => err instanceof ContractError && err.status === 409 && err.code === 'apyx_busy',
      );
      apyxBusy = new Set();
      exdivBusy = new Set(['EWYUSDT']);
      assert.throws(
        () => wired.checkExternalNativeConflict('EWYUSDT', ['binance', 'okx']),
        (err: unknown) => err instanceof ContractError && err.status === 409 && err.code === 'exdiv_arb_busy',
      );
      // 确认 FundingBookError 类导出保持可用
      assert.equal(new FundingBookError(409, 'l205_conflict', 'x').status, 409);
    } finally {
      crossEx.close();
      await optionsEngine.close();
      optStore.close();
      fbStore.close();
      wired.close();
      execDb.close();
    }
  });
});

test('跨策略名义配额仲裁：默认不拦截、并发预留防超扣、TTL 过期自动释放与 SQLite WAL 持久化', async () => {
  await withTempDir(async dir => {
    let clock = 1_766_100_000_000;
    const arbiter = createL205Arbiter({ dir, now: () => clock });

    try {
      // 1. SQLite WAL 持久化模式与表结构检查（journal_size_limit=4194304 在仲裁器连接上配置，WAL 落盘于库头）
      const inspectDb = new DatabaseSync(join(dir, L205_ARBITER_DB_FILE));
      try {
        const jm = inspectDb.prepare('PRAGMA journal_mode').get() as { journal_mode: string };
        const tables = inspectDb.prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name").all() as { name: string }[];
        assert.equal(jm.journal_mode.toLowerCase(), 'wal');
        assert.deepEqual(tables.map(t => t.name), ['l205_quotas', 'l205_reservations']);
      } finally {
        inspectDb.close();
      }

      // 2. 默认未配置任何配额上限时不拦截已有策略
      const unCapped = arbiter.reserveQuota({
        module: 'exdiv-arb',
        venue: 'binance',
        accountKey: 'binance:mainnet:10008899',
        symbol: 'BTCUSDT',
        notionalUsd: 500_000,
        ttlMs: 10_000,
      });
      assert.equal(unCapped.ok, true);
      if (unCapped.ok) {
        assert.equal(unCapped.remainingNotionalUsd, null);
        assert.equal(arbiter.releaseQuota(unCapped.reservationId), true);
        assert.equal(arbiter.releaseQuota(unCapped.reservationId), false, '重复释放应幂等返回 false');
      }

      // 3. 设置跨策略账户级上限 $10,000 -> 20 路并发各申请 $1,500，严格只允许 6 笔成功（$9,000），绝不超扣
      arbiter.setQuota({ venue: 'binance', accountKey: 'binance:mainnet:10008899', maxNotionalUsd: 10_000 });
      const modules: L205ModuleKey[] = ['crossex', 'native-spread', 'apyx', 'exdiv-arb', 'oil'];
      const results = await Promise.all(
        Array.from({ length: 20 }, (_, i) => Promise.resolve().then(() => arbiter.reserveQuota({
          module: modules[i % modules.length]!,
          venue: 'binance',
          accountKey: 'binance:mainnet:10008899',
          symbol: `SYM${i}USDT`,
          notionalUsd: 1_500,
          ttlMs: 5_000,
        }))),
      );
      const okList = results.filter(r => r.ok);
      const failList = results.filter(r => !r.ok);
      assert.equal(okList.length, 6, '10000 / 1500 = 6 笔放行');
      assert.equal(failList.length, 14, '其余 14 笔并发拒绝防超扣');
      for (const fail of failList) {
        assert.equal(fail.ok, false);
        if (!fail.ok) {
          assert.equal(fail.code, 'l205_quota_exceeded');
          assert.equal(fail.remainingNotionalUsd, 1_000);
          assert.match(fail.reason, /剩余 \$1,000/);
        }
      }

      // 4. TTL 过期前依然拒单，过期后自动清理孤儿锁恢复额度
      clock += 4_999;
      const stillBlocked = arbiter.reserveQuota({
        module: 'oil',
        venue: 'binance',
        accountKey: 'binance:mainnet:10008899',
        symbol: 'CLUSDT',
        notionalUsd: 2_000,
        ttlMs: 5_000,
      });
      assert.equal(stillBlocked.ok, false);

      clock += 2; // 跨越 5000ms TTL
      const afterTtl = arbiter.reserveQuota({
        module: 'oil',
        venue: 'binance',
        accountKey: 'binance:mainnet:10008899',
        symbol: 'CLUSDT',
        notionalUsd: 8_000,
        ttlMs: 30_000,
      });
      assert.equal(afterTtl.ok, true);
      if (afterTtl.ok) {
        assert.equal(afterTtl.remainingNotionalUsd, 2_000);
        arbiter.releaseQuota(afterTtl.reservationId);
      }

      // 5. 策略级 + 账户级叠加取最紧上限 & 多腿批量预览一致性
      arbiter.setQuota({ module: 'oil', maxNotionalUsd: 6_000 });
      const batchOver = arbiter.checkQuotasBatch([
        { module: 'oil', venue: 'binance', accountKey: 'binance:mainnet:10008899', notionalUsd: 4_000 },
        { module: 'oil', venue: 'bybit', accountKey: 'bybit:mainnet:555666', notionalUsd: 4_000 },
      ]);
      assert.equal(batchOver.ok, false);
      if (!batchOver.ok) {
        assert.equal(batchOver.code, 'l205_quota_exceeded');
        assert.equal(batchOver.remainingNotionalUsd, 2_000);
      }
    } finally {
      arbiter.close();
    }

    // 6. 重开 SQLite 验证配额持久化不丢失
    const reopened = createL205Arbiter({ dir, now: () => clock });
    try {
      const quotas = reopened.getQuotas();
      assert.equal(quotas.length, 2);
      assert.equal(quotas.some(q => q.scopeId === 'module:oil' && q.maxNotionalUsd === 6_000), true);
      const accRef = accountRefOf('binance:mainnet:10008899');
      assert.equal(quotas.some(q => q.scopeId === `account:${accRef}` && q.maxNotionalUsd === 10_000), true);
    } finally {
      reopened.close();
    }
  });
});

test('受控 HTTP 接口 GET /api/risk/l205 与 POST /api/risk/l205/quotas：登录鉴权、CSRF、只读令牌 403、参数校验与全脱敏', async () => {
  await withTempDir(async dir => {
    const rawUid = '9876543210';
    const rawEvm = '0x11223344556677889900aabbccddeeff11223344';
    const fakeSecret = '0x' + 'cd'.repeat(32);

    const store = openStore(join(dir, 'executor.sqlite'));
    const executor = createExecutor({ store, connectors: [], environment: 'simulated' });
    assert.equal(executor.acquire(), true);

    const arbiter = createL205Arbiter({ dir });
    arbiter.registerProvider({
      module: 'crossex',
      read: () => ({
        status: 'ok',
        claims: [{
          venue: 'gate',
          accountKey: `gate:mainnet:${rawUid}`,
          symbol: 'KORUUSDT',
          kind: 'position',
          reason: `持有仓位 gate:mainnet:${rawUid} wallet=${rawEvm} key=${fakeSecret}`,
        }],
      }),
    });

    const readTokens = createReadTokens({ dir });
    const generated = readTokens.generate({ name: 'readonly-audit', scopes: ['public', 'portfolio', 'system'] });
    const session = 'sess-l205-http-test-token';

    const server = createExecutorServer({
      executor,
      accessToken: 'access-token-l205-test',
      session,
      readTokens,
      views: {
        l205: {
          snapshot: () => arbiter.snapshot(),
          updateQuota: body => arbiter.updateQuotaFromHttp(body),
        },
      },
      log: () => {},
    });

    const { base } = await listenServer(server);
    try {
      const cookie = await loginCookie(base, 'access-token-l205-test', true);
      assert.ok(cookie, '登录须签发会话 cookie');
      // 1. 未登录 401
      const unauthGet = await fetch(`${base}/api/risk/l205`);
      assert.equal(unauthGet.status, 401);
      await unauthGet.text();
      const unauthPost = await fetch(`${base}/api/risk/l205/quotas`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-pa-executor': '1' },
        body: JSON.stringify({ module: 'exdiv-arb', maxNotionalUsd: 10000 }),
      });
      assert.equal(unauthPost.status, 401);
      await unauthPost.text();

      // 2. 只读令牌（即使拥有全部范围）访问 GET 与 POST 一律 403 read_only
      const tokGet = await fetch(`${base}/api/risk/l205`, {
        headers: { authorization: `Bearer ${generated.token}` },
      });
      assert.equal(tokGet.status, 403);
      assert.equal((await tokGet.json() as { code: string }).code, 'read_only');

      const tokPost = await fetch(`${base}/api/risk/l205/quotas`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${generated.token}`,
          'content-type': 'application/json',
          'x-pa-executor': '1',
        },
        body: JSON.stringify({ module: 'exdiv-arb', maxNotionalUsd: 10000 }),
      });
      assert.equal(tokPost.status, 403);
      assert.equal((await tokPost.json() as { code: string }).code, 'read_only');

      // 3. 登录会话但缺少 x-pa-executor: 1 -> 403 csrf
      const noCsrf = await fetch(`${base}/api/risk/l205/quotas`, {
        method: 'POST',
        headers: { cookie, 'content-type': 'application/json' },
        body: JSON.stringify({ module: 'exdiv-arb', maxNotionalUsd: 10000 }),
      });
      assert.equal(noCsrf.status, 403);
      assert.equal((await noCsrf.json() as { code: string }).code, 'csrf');

      // 4. GET 带非法查询参数 -> 400 invalid_query
      const badQuery = await fetch(`${base}/api/risk/l205?foo=bar`, { headers: { cookie } });
      assert.equal(badQuery.status, 400);
      await badQuery.text();

      // 5. POST 非法模块键（含已下线的 cex-wick）、非正数/非法数值、未知字段 -> 400
      for (const badBody of [
        { module: 'not-a-module', maxNotionalUsd: 5000 },
        { module: 'cex-wick', maxNotionalUsd: 5000 },
        { module: 'exdiv-arb', maxNotionalUsd: 0 },
        { module: 'exdiv-arb', maxNotionalUsd: -100 },
        { module: 'exdiv-arb', maxNotionalUsd: '5000' },
        { module: 'exdiv-arb', maxNotionalUsd: 5000, extra: true },
        { venue: 'binance', accountKey: 'okx:mainnet:123456', maxNotionalUsd: 5000 },
      ]) {
        const res = await fetch(`${base}/api/risk/l205/quotas`, {
          method: 'POST',
          headers: { cookie, 'content-type': 'application/json', 'x-pa-executor': '1' },
          body: JSON.stringify(badBody),
        });
        assert.equal(res.status, 400, `应拒绝非法载荷 ${JSON.stringify(badBody)}`);
        await res.text();
      }

      // 6. 合法设置策略级与账户级配额 -> 200，且响应与 GET 全量脱敏
      const setMod = await fetch(`${base}/api/risk/l205/quotas`, {
        method: 'POST',
        headers: { cookie, 'content-type': 'application/json', 'x-pa-executor': '1' },
        body: JSON.stringify({ module: 'exdiv-arb', maxNotionalUsd: 25_000 }),
      });
      assert.equal(setMod.status, 200);
      await setMod.text();

      const setAcc = await fetch(`${base}/api/risk/l205/quotas`, {
        method: 'POST',
        headers: { cookie, 'content-type': 'application/json', 'x-pa-executor': '1' },
        body: JSON.stringify({ venue: 'binance', accountKey: `binance:mainnet:${rawUid}`, maxNotionalUsd: 80_000 }),
      });
      assert.equal(setAcc.status, 200);
      const setAccText = await setAcc.text();
      assert.ok(!setAccText.includes(rawUid), 'POST 响应绝不可包含明文 UID');
      const setAccJson = JSON.parse(setAccText) as { quota: { scopeId: string; accountMasked: string } };
      assert.equal(setAccJson.quota.accountMasked, maskL205AccountKey(`binance:mainnet:${rawUid}`));

      // 7. GET /api/risk/l205 校验契约结构与脱敏边界
      const getOk = await fetch(`${base}/api/risk/l205`, { headers: { cookie } });
      assert.equal(getOk.status, 200);
      const getText = await getOk.text();
      assert.ok(!getText.includes(rawUid), 'GET 响应绝不可包含完整 UID');
      assert.ok(!getText.includes(rawEvm), 'GET 响应绝不可包含完整 EVM 地址');
      assert.ok(!getText.includes(fakeSecret), 'GET 响应绝不可包含私钥');

      const snap = JSON.parse(getText) as L205SnapshotView;
      assert.equal(typeof snap.updatedAt, 'number');
      assert.equal(snap.storeAvailable, true);
      assert.equal(snap.failClosed, false);
      assert.equal(snap.providers.length, 1);
      assert.equal(snap.claims.length, 1);
      assert.equal(snap.claims[0]!.accountMasked, 'gate:mainnet:***3210');
      assert.equal(snap.quotas.length, 2);

      // 8. 经由不透明 scopeId 清除账户级配额（无需传回明文 UID）
      const clearAcc = await fetch(`${base}/api/risk/l205/quotas`, {
        method: 'POST',
        headers: { cookie, 'content-type': 'application/json', 'x-pa-executor': '1' },
        body: JSON.stringify({ scopeId: setAccJson.quota.scopeId, maxNotionalUsd: null }),
      });
      assert.equal(clearAcc.status, 200);
      const clearJson = await clearAcc.json() as { cleared: boolean; quotas: unknown[] };
      assert.equal(clearJson.cleared, true);
      assert.equal(clearJson.quotas.length, 1);
    } finally {
      server.closeAllConnections();
      await closeServer(server);
      readTokens.flush();
      arbiter.close();
      executor.close();
      store.close();
    }
  });
});

test('发单前钩子深度验证：CrossEx executeBatch 冲突暂停零发单、Options 配额拦截、FundingBook/Oil 多腿回滚与 L084 平仓豁免', async () => {
  await withTempDir(async dir => {
    const execDb = makeExecutorDb();
    const oilBinance: AccountBinding = {
      venue: 'binance',
      environment: 'mainnet',
      accountId: '10008899',
      accountMode: 'portfolio-margin',
      credentialVersion: 1,
    };
    const gateUid = '99001122';
    const bybitUid = OPTIONS_UID;
    let nowMs = FRIDAY;
    let placeCalls = 0;

    execDb.prepare('INSERT INTO accounts (account_key, venue, environment, account_id) VALUES (?, ?, ?, ?)')
      .run(`gate:mainnet:${gateUid}`, 'gate', 'mainnet', gateUid);

    const wired = wireL205Arbiter({
      executorDb: () => execDb,
      oil: () => undefined,
      oilRules: () => undefined,
      oilBinanceBinding: () => oilBinance,
      platformGateAccountKey: () => `gate:mainnet:${gateUid}`,
      apyx: () => undefined,
      exdivArb: () => undefined,
      crossEx: () => undefined,
      options: () => undefined,
      fundingbook: () => undefined,
    }, { dir, now: () => nowMs });

    const crossDir = join(dir, 'crossex-batch');
    mkdirSync(crossDir, { recursive: true });
    const crossAccount = (): CrossExAccount => ({
      uid: gateUid,
      at: nowMs,
      equity: '50000',
      initialMargin: '1000',
      available: '49000',
      leverage: { GATE: '3', BINANCE: '3', OKX: '3' },
      positions: { GATE: '0', BINANCE: '0', OKX: '0' },
      positionVersion: 'v1',
      openOrders: [],
      risks: {
        GATE: [{ min: '0', max: '1000000', leverage: '10', maintenance: '0.01', deduction: '0' }],
        BINANCE: [{ min: '0', max: '1000000', leverage: '10', maintenance: '0.01', deduction: '0' }],
      },
      openBlocked: null,
    });
    const makeQuote = (venue: 'GATE' | 'BINANCE') => {
      const bid = venue === 'GATE' ? '9.99' : '10.05';
      const ask = venue === 'GATE' ? '10' : '10.06';
      return {
        venue, at: nowMs, bid, ask, bids: [[bid, '10000'] as [string, string]], asks: [[ask, '10000'] as [string, string]],
        mark: '10', markAt: nowMs, capacity: null, capacityAt: nowMs, capacityError: null,
        funding: '0', nextFunding: nowMs + 90_000, ruleAt: nowMs, error: null,
        rule: {
          min: '0.1', minNotional: '5', step: '0.1', maxLimit: '50000', maxMarket: '1000', tick: '0.001',
          defaultLeverage: '5', tiers: [{ min: '0', max: '999999', leverage: '25', maintenance: '0.01', deduction: '0' }],
          supportRpi: true,
        },
      };
    };
    const crossEx = openCrossEx({
      dir: crossDir,
      assertWriter: () => {},
      now: () => nowMs,
      market: { async read() { return { gate: makeQuote('GATE'), short: makeQuote('BINANCE') }; } } as never,
      clientFactory: () => ({
        async account() { return crossAccount(); },
        async history() { return { orders: [], trades: [] }; },
        async place() { placeCalls += 1; return 'ord-should-not-fire'; },
        async lookup() { return null; },
        async proveMissing() {},
        async setLeverage() {},
      }),
      holdLocks: async () => ({ release: () => {} }),
      checkL205: wired.crossExCheck,
    });

    const fakeOpt = new FakeOptions(() => nowMs);
    fakeOpt.permissions = { ContractTrade: ['Order', 'Position'], Derivatives: [], Wallet: [], Spot: [], Options: ['OptionsTrade'] };
    fakeOpt.dailyClose = 90_000;
    const optClient = createOptionsClient({
      credentials: { apiKey: 'opt-k', apiSecret: 'opt-s' },
      fetchImpl: async (url, init) => fakeOpt.fetch(url, init),
    });
    const optMarket = createOptionMarket(optClient, { now: () => nowMs });
    const optStore = openOptionsStore(join(dir, 'opt-quota.sqlite'));
    const optEngine = createOptionsEngine({
      client: optClient,
      market: optMarket,
      store: optStore,
      uid: bybitUid,
      now: () => nowMs,
      sleep: () => new Promise(resolve => setTimeout(resolve, 2)),
      pollMs: 20,
      sampleMs: 40,
      checkL205Order: wired.optionsCheck,
      settings: {
        maxRiskUsd: 50_000,
        maxMarginUsd: 50_000,
        legQty: '1',
        strategyMode: 'trend_m50',
        orderTimeoutMs: 600,
        estimates: DEFAULT_ESTIMATES,
      },
    });
    await optMarket.refresh();
    await optEngine.trendTick();

    try {
      // 1. CrossEx start 成功后、首批 executeBatch 前出现同 Gate UID 冲突 -> 优雅暂停、0 发单、不进入 inBatch/review
      const s0 = await crossEx.state('BINANCE', 's1');
      await crossEx.command('setup', {
        requestId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
        confirm: true,
        bindingVersion: s0.bindingVersion,
        credentials: { key: 'k'.repeat(24), secret: 's'.repeat(40) },
      }, 's1');
      const pv = await crossEx.preview({
        action: 'open', short: 'BINANCE', qty: '10', slice: '10', intervalSec: 5,
        spreadBps: '10', slippageBps: '20', capital: '1000', gateLeverage: '3', shortLeverage: '3', feeBps: '5', dividend: '0',
      }, 's1');
      await crossEx.command('start', {
        requestId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
        confirm: true,
        previewId: pv.previewId,
      }, 's1');

      execDb.prepare('INSERT INTO native_spread_rules (id, json, ended) VALUES (?, ?, 0)')
        .run('rule-koru-batch', JSON.stringify({ ticket: { symbol: 'KORUUSDT', longVenue: 'gate', shortVenue: 'binance' } }));
      await crossEx.tick();
      const snap = crossEx.readonlyState();
      assert.equal(placeCalls, 0, 'L205 冲突时 CrossEx 绝不能下任何订单');
      assert.equal(snap.inBatch, false, '开仓前置阻断不得进入 inBatch/review');
      assert.equal(snap.job?.status, 'paused', '应优雅暂停等待人工核对');
      execDb.prepare('DELETE FROM native_spread_rules WHERE id = ?').run('rule-koru-batch');

      // 2. Options 策略级配额拦截：$500 配额拦截 $50,000 BTC 永续对冲开仓
      wired.arbiter.setQuota({ module: 'options', maxNotionalUsd: 500 });
      const optPlan = await optEngine.createPlan({ operation: 'open', mode: 'trend_m50', hedgeRatioPct: 50 });
      await assert.rejects(
        () => optEngine.startTask({ planId: optPlan.planId, requestId: 'opt-quota-req-1', confirmLive: true }),
        (err: unknown) => err instanceof ContractError && err.status === 409 && err.code === 'l205_quota_exceeded',
      );
      assert.equal(Object.keys(optEngine.state().tasks).length, 0);

      // 3. FundingBook 多腿配额回滚（第 2 腿超限时必须回滚第 1 腿预留，不留孤儿占用）+ L084 平仓豁免
      wired.arbiter.setQuota({ module: 'fundingbook', maxNotionalUsd: 1_500 });
      assert.throws(
        () => wired.fundingBookCheck([
          { accountId: 'binance-1', venue: 'binance', symbol: 'BTCUSDT', action: 'open', notionalUsd: 1_000 },
          { accountId: 'bybit-1', venue: 'bybit', symbol: 'BTCUSDT', action: 'open', notionalUsd: 1_000 },
        ]),
        (err: unknown) => err instanceof ContractError && err.status === 409 && err.code === 'l205_quota_exceeded',
      );
      assert.equal(wired.arbiter.snapshot().activeReservationCount, 0, '第 2 腿失败后第 1 腿预留必须回滚清零');
      // L084 减险平仓不受开仓配额阻断
      wired.fundingBookCheck([
        { accountId: 'binance-1', venue: 'binance', symbol: 'BTCUSDT', action: 'close', notionalUsd: 50_000 },
      ]);

      // 4. Oil 双腿执行器 L084 平仓豁免 + 多腿配额校验
      wired.arbiter.setQuota({ module: 'oil', maxNotionalUsd: 1_000 });
      wired.checkExternalExecutorConflict({
        market: 'oil',
        action: 'close',
        stage: 'confirm',
        legs: [{ venue: 'binance', accountKey: accountKey(oilBinance), symbol: 'CLUSDT' }],
        notionalUsd: 50_000,
      });
      assert.throws(
        () => wired.checkExternalExecutorConflict({
          market: 'oil',
          action: 'open',
          stage: 'confirm',
          legs: [{ venue: 'binance', accountKey: accountKey(oilBinance), symbol: 'CLUSDT' }],
          notionalUsd: 2_000,
        }),
        (err: unknown) => err instanceof ContractError && err.status === 409 && err.code === 'l205_quota_exceeded',
      );
    } finally {
      crossEx.close();
      await optEngine.close();
      optStore.close();
      wired.close();
      execDb.close();
    }
  });
});

test('sanitizeL205Reason：剥离私钥、URL、Bearer、密钥字段（含 JSON 引号键）与明文 UID', () => {
  const sanitized = sanitizeL205Reason(
    `https://secret.example/x?a=1 apiKey=abc12345 uid=99887766 binance:mainnet:10008899 0x${'ef'.repeat(32)} {"apiKey":"jsonSec99","uid":"77665544","secretBase32":"JBSWY3DPEHPK3PXP","totpSecret":"TOTP9988"}`,
  );
  assert.ok(!sanitized.includes('secret.example'));
  assert.ok(!sanitized.includes('abc12345'));
  assert.ok(!sanitized.includes('99887766'));
  assert.ok(!sanitized.includes('10008899'));
  assert.ok(!sanitized.includes('jsonSec99'));
  assert.ok(!sanitized.includes('77665544'));
  assert.ok(!sanitized.includes('JBSWY3DPEHPK3PXP'));
  assert.ok(!sanitized.includes('TOTP9988'));
  assert.ok(!sanitized.includes('ef'.repeat(32)));
  assert.match(sanitized, /binance:mainnet:\*\*\*8899/);
  assert.match(sanitized, /\[REDACTED_KEY\]/);
});

test('P0-1 & P2-2：hl-xyz 含冒号 HIP-3 锁精准解析与畸形锁 fail-closed + simulated 账户解析与损坏配额行 fail-closed', async () => {
  await withTempDir(dir => {
    const execDb = makeExecutorDb();
    const hlAddr = '0x111122223333444455556666777788889999aaaa';
    const hlOther = '0xaaaa22223333444455556666777788889999bbbb';
    execDb.prepare('INSERT INTO accounts(account_key, venue, environment, account_id) VALUES (?, ?, ?, ?)').run(`hl-xyz:simulated:${hlAddr}`, 'hl-xyz', 'simulated', hlAddr);
    execDb.prepare('INSERT INTO jobs(id, status, json) VALUES (?, ?, ?)').run('job-hl-1', 'running', JSON.stringify({ id: 'job-hl-1', market: 'native', action: 'close' }));
    execDb.prepare('INSERT INTO locks(resource, job_id) VALUES (?, ?)').run(`hl-xyz:mainnet:${hlAddr}:XYZ:NVDA`, 'job-hl-1');

    const wired = wireL205Arbiter({
      executorDb: () => execDb,
      oil: () => undefined,
      oilRules: () => undefined,
      oilBinanceBinding: () => undefined,
      apyx: () => undefined,
      exdivArb: () => undefined,
      crossEx: () => undefined,
      options: () => undefined,
      fundingbook: () => undefined,
    }, { dir });

    try {
      // 1) 精确命中含冒号标的 XYZ:NVDA 与同账户（绝不被错切为 NVDAUSDT / 畸形账户键）
      const hit = wired.arbiter.checkSymbolConflict('fundingbook', 'hl-xyz', `hl-xyz:mainnet:${hlAddr}`, 'XYZ:NVDA');
      assert.equal(hit.ok, false);
      assert.equal(hit.blockerModule, 'native-spread');

      // 同账户不同 HIP-3 标的放行；不同账户同标的放行
      assert.equal(wired.arbiter.checkSymbolConflict('fundingbook', 'hl-xyz', `hl-xyz:mainnet:${hlAddr}`, 'XYZ:TSLA').ok, true);
      assert.equal(wired.arbiter.checkSymbolConflict('fundingbook', 'hl-xyz', `hl-xyz:mainnet:${hlOther}`, 'XYZ:NVDA').ok, true);

      // P2-2: simulated 环境账户也能被解析用于 native 冲突检查（不回退为通配）
      const simClaim = wired.arbiter.snapshot().claims.find(c => c.venue === 'hl-xyz' && c.symbol === 'XYZ:NVDA');
      assert.ok(simClaim, '快照应保留原始 HIP-3 标的 XYZ:NVDA');
      assert.match(simClaim.accountMasked, /hl-xyz:mainnet:0x1111\.\.\.aaaa/);

      // 2) 畸形 locks 行不得静默跳过，必须 fail-closed 拦截开仓
      execDb.prepare('INSERT INTO locks(resource, job_id) VALUES (?, ?)').run('malformed-lock-no-colons', 'orphan-job-id');
      const malformedHit = wired.arbiter.checkSymbolConflict('fundingbook', 'binance', 'binance:mainnet:1001', 'BTCUSDT');
      assert.equal(malformedHit.ok, false);
      assert.equal(malformedHit.failClosed, true);
      assert.equal(malformedHit.blockerModule, 'oil');

      // 3) P2-2: 损坏的配额行（非法 module_key）必须 fail-closed，不得静默回退 'oil'
      const rawDb = new DatabaseSync(join(dir, L205_ARBITER_DB_FILE));
      try {
        rawDb.prepare(`
          INSERT INTO l205_quotas (scope_key, scope_id, scope_kind, module_key, venue, account_key, max_notional_usd, updated_at)
          VALUES ('module:oil', 'module:oil', 'module', 'bogus_corrupt_mod', '*', '*', 5000, 1)
        `).run();
      } finally {
        rawDb.close();
      }
      const corruptQuotaCheck = wired.arbiter.checkQuotaAvailable({
        module: 'oil',
        venue: 'binance',
        accountKey: 'binance:mainnet:1001',
        notionalUsd: 100,
      });
      assert.equal(corruptQuotaCheck.ok, false);
      assert.equal(corruptQuotaCheck.code, 'l205_store_unavailable');
      const snap = wired.arbiter.snapshot();
      assert.equal(snap.storeAvailable, false);
      assert.equal(snap.failClosed, true);
    } finally {
      wired.close();
      execDb.close();
    }
  });
});

test('P0-2 & P1-2：双腿配额不 2x 双扣、预览配额校验、四腿第 2 组失败回滚预留、终态释放与无关故障不阻断平仓', async () => {
  await withTempDir(async dir => {
    const execFile = join(dir, 'executor.sqlite');
    const store = openStore(execFile);
    let clockMs = Date.UTC(2026, 10, 12, 1, 0, 0);
    const now = () => clockMs;
    const { binance, bybit } = createSimulatedVenues(now);
    const binanceBinding = SIM_BINDINGS.find(b => b.venue === 'binance')!;
    const bybitBinding = SIM_BINDINGS.find(b => b.venue === 'bybit')!;
    const bnAcc = accountKey(binanceBinding);
    const byAcc = accountKey(bybitBinding);

    let throwFundingBook = false;
    const wired = wireL205Arbiter({
      executorDb: () => store.db,
      oil: () => undefined,
      oilRules: () => undefined,
      oilBinanceBinding: () => binanceBinding,
      apyx: () => undefined,
      exdivArb: () => undefined,
      crossEx: () => undefined,
      options: () => undefined,
      fundingbook: () => ({
        l205Claims() {
          if (throwFundingBook) throw new Error('fundingbook unexpected fault');
          return { degraded: false, degradedReason: null, accounts: [{ id: 'fb-okx', venue: 'okx' }], claims: [] };
        },
      } as never),
    }, { dir, now });

    const ex = createExecutor({
      store,
      connectors: [binance, bybit],
      now,
      budgets: { callTimeoutMs: 50 },
      checkExternalConflict: wired.checkExternalExecutorConflict,
    });

    try {
      ex.acquire();
      for (const binding of SIM_BINDINGS) ex.registerAccount(binding);
      // 1) P0-2(a): 跨所双腿 $6,000 单边名义在策略上限 $8,000、每账户上限 $6,000 下必须放行且只计 $6,000（不 2× 为 $12,000）
      wired.arbiter.setQuota({ module: 'oil', maxNotionalUsd: 8_000 });
      wired.arbiter.setQuota({ venue: 'binance', accountKey: bnAcc, maxNotionalUsd: 6_000 });
      wired.arbiter.setQuota({ venue: 'bybit', accountKey: byAcc, maxNotionalUsd: 6_000 });
      const releaseCross = wired.checkExternalExecutorConflict({
        market: 'oil',
        action: 'open',
        stage: 'confirm',
        legs: [
          { venue: 'binance', accountKey: bnAcc, symbol: 'CLUSDT' },
          { venue: 'bybit', accountKey: byAcc, symbol: 'CLUSDT' },
        ],
        notionalUsd: 6_000,
      });
      assert.equal(typeof releaseCross, 'function');
      const snapAfterCross = wired.arbiter.snapshot();
      const oilCap = snapAfterCross.quotas.find(q => q.scopeId === 'module:oil');
      assert.equal(oilCap?.usedNotionalUsd, 6_000, '策略级 module:oil 须按单边计一次 $6,000 而非 $12,000');
      assert.equal(snapAfterCross.activeReservationCount, 1);
      releaseCross!();
      assert.equal(wired.arbiter.snapshot().activeReservationCount, 0);

      // 2) P1-2: 真实执行器预览阶段即拦截超配额开仓（不等到 confirm）
      wired.arbiter.setQuota({ module: 'oil', maxNotionalUsd: 10 });
      const pairOpenIntent = {
        market: 'oil' as const,
        preset: 'cross-exchange' as const,
        symbol: 'CLUSDT' as const,
        action: 'open' as const,
        timeoutMs: 60_000,
        legs: [
          { venue: 'binance' as const, side: 'long' as const, quantity: '1', orderType: 'market' as const },
          { venue: 'bybit' as const, side: 'short' as const, quantity: '1', orderType: 'market' as const },
        ],
      };
      await assert.rejects(
        () => ex.preview(pairOpenIntent, 'test-session-0001'),
        (err: unknown) => err instanceof ContractError && err.status === 409 && err.code === 'l205_quota_exceeded',
      );

      // 3) P0-2(b): 四腿确认第 2 组失败时，第 1 组配额预留必须立即回滚清零
      wired.arbiter.setQuota({ module: 'oil', maxNotionalUsd: 50_000 });
      wired.arbiter.setQuota({ venue: 'binance', accountKey: bnAcc, maxNotionalUsd: 50_000 });
      wired.arbiter.setQuota({ venue: 'bybit', accountKey: byAcc, maxNotionalUsd: 50_000 });
      const fourIntent = {
        market: 'oil' as const,
        preset: 'four-leg' as const,
        action: 'open' as const,
        timeoutMs: 60_000,
        legs: [
          { venue: 'binance' as const, symbol: 'BZUSDT', side: 'short' as const, barrels: '1', orderType: 'market' as const },
          { venue: 'binance' as const, symbol: 'CLUSDT', side: 'long' as const, barrels: '1', orderType: 'market' as const },
          { venue: 'bybit' as const, symbol: 'BZUSDT', side: 'long' as const, barrels: '1', orderType: 'market' as const },
          { venue: 'bybit' as const, symbol: 'CLUSDT', side: 'short' as const, barrels: '1', orderType: 'market' as const },
        ],
      };
      const fourPreview = await ex.previewFourLeg(fourIntent, 'test-session-0001');
      // 同一事务内第一组插入后，第二组必须读取它的额度，拒绝合计超限且整体回滚。
      wired.arbiter.setQuota({ module: 'oil', maxNotionalUsd: 100 });
      assert.ok(fourPreview.parts.every(part => Number(part.notional) < 100));
      assert.ok(Number(fourPreview.notional) > 100);
      assert.throws(() => ex.confirmFourLeg(confirmBody(fourPreview.id), SESSION), quotaExceeded);
      assert.equal(store.db.prepare('SELECT COUNT(*) AS n FROM jobs').get()!.n, 0);
      assert.equal(store.db.prepare('SELECT COUNT(*) AS n FROM locks').get()!.n, 0);
      assert.equal(wired.arbiter.snapshot().activeReservationCount, 0);
      wired.arbiter.setQuota({ module: 'oil', maxNotionalUsd: 50_000 });
      // 模拟确认前第 2 组（Bybit）合约已被锁定 -> confirmFourLeg 第 1 组已预留、第 2 组抛 symbol_locked -> 整笔回滚
      store.db.prepare('INSERT INTO jobs(id, status, final, version, created_at, updated_at, json) VALUES (?, ?, 0, 1, ?, ?, ?)').run(
        'blocking-job-bybit', 'running', clockMs, clockMs, JSON.stringify({ id: 'blocking-job-bybit', market: 'oil', action: 'close' }),
      );
      store.db.prepare('INSERT INTO locks(resource, job_id) VALUES (?, ?)').run(`${byAcc}:BZUSDT`, 'blocking-job-bybit');
      assert.throws(
        () => ex.confirmFourLeg({ previewId: fourPreview.id, requestId: randomUUID(), confirmLive: true }, 'test-session-0001'),
        (err: unknown) => err instanceof ContractError && err.code === 'symbol_locked',
      );
      assert.equal(wired.arbiter.snapshot().activeReservationCount, 0, '四腿第 2 组失败后第 1 组配额预留必须立即回滚');
      store.db.prepare('DELETE FROM locks WHERE job_id = ?').run('blocking-job-bybit');
      store.db.prepare('DELETE FROM jobs WHERE id = ?').run('blocking-job-bybit');

      // 4) P0-2(b): 正常双腿确认后预留计数为 1，任务终态后自动释放清零
      const pairPreview = await ex.preview(pairOpenIntent, 'test-session-0001');
      const confirmed = ex.confirm({ previewId: pairPreview.id, requestId: randomUUID(), confirmLive: true }, 'test-session-0001');
      assert.equal(wired.arbiter.snapshot().activeReservationCount, 1, '确认成功后应持有 1 笔在途预留');
      for (let i = 0; i < 20 && !['completed', 'failed', 'stopped', 'attention'].includes(ex.jobView(confirmed.job.id).status); i++) {
        await ex.tick();
        clockMs += 1_000;
        ex.acquire();
      }
      assert.equal(ex.jobView(confirmed.job.id).status, 'completed');
      assert.equal(wired.arbiter.snapshot().activeReservationCount, 0, '任务终态完成后应主动释放预留');

      // 5) P0-2(c): 无关 provider（fundingbook）抛错 -> 阻断 open，但绝不阻断 oil / native-spread 平仓（L084）
      throwFundingBook = true;
      assert.throws(
        () => wired.checkExternalExecutorConflict({
          market: 'oil',
          action: 'open',
          stage: 'preview',
          legs: [{ venue: 'binance', accountKey: bnAcc, symbol: 'CLUSDT' }],
          notionalUsd: 100,
        }),
        (err: unknown) => err instanceof ContractError && err.code === 'l205_conflict',
      );
      assert.doesNotThrow(() => wired.checkExternalExecutorConflict({
        market: 'oil',
        action: 'close',
        stage: 'confirm',
        legs: [{ venue: 'binance', accountKey: bnAcc, symbol: 'CLUSDT' }],
        notionalUsd: 50_000,
      }));
      assert.throws(
        () => wired.checkExternalNativeConflict('BTCUSDT', ['binance', 'bybit'], 'open'),
        (err: unknown) => err instanceof ContractError && err.code === 'l205_conflict',
      );
      assert.doesNotThrow(() => wired.checkExternalNativeConflict('BTCUSDT', ['binance', 'bybit'], 'close'));
      throwFundingBook = false;
    } finally {
      ex.close();
      wired.close();
      store.close();
    }
  });
});

test('P0-3：oil / apyx / exdiv-arb 三大实盘域完整接入名义配额仲裁与配额库 fail-closed', async () => {
  await withTempDir(dir => {
    const execDb = makeExecutorDb();
    const oilBinance: AccountBinding = {
      venue: 'binance',
      environment: 'mainnet',
      accountId: '10008899',
      accountMode: 'portfolio-margin',
      credentialVersion: 1,
    };
    const bnAcc = accountKey(oilBinance);
    const wired = wireL205Arbiter({
      executorDb: () => execDb,
      oil: () => undefined,
      oilRules: () => undefined,
      oilBinanceBinding: () => oilBinance,
      apyx: () => undefined,
      exdivArb: () => undefined,
      crossEx: () => undefined,
      options: () => undefined,
      fundingbook: () => undefined,
    }, { dir });

    try {
      // 共享 Binance 账户上限 $10,000，供 apyx / exdiv-arb / oil 联合约束
      wired.arbiter.setQuota({ venue: 'binance', accountKey: bnAcc, maxNotionalUsd: 10_000 });
      wired.arbiter.setQuota({ module: 'exdiv-arb', maxNotionalUsd: 4_000 });
      wired.arbiter.setQuota({ module: 'apyx', maxNotionalUsd: 5_000 });
      wired.arbiter.setQuota({ module: 'oil', maxNotionalUsd: 6_000 });

      // 1) exdiv-arb：超限拒单（preview & confirm），合限预留并计入共享 Binance 额度，平仓豁免
      assert.throws(
        () => wired.exdivQuotaCheck({
          action: 'open',
          stage: 'preview',
          moduleNotionalUsd: 5_000,
          legs: [{ venue: 'binance', accountKey: bnAcc, symbol: 'KORUUSDT', notionalUsd: 5_000 }],
        }),
        (err: unknown) => err instanceof ContractError && err.status === 409 && err.code === 'l205_quota_exceeded',
      );
      const releaseExdiv = wired.exdivQuotaCheck({
        action: 'open',
        stage: 'confirm',
        moduleNotionalUsd: 3_000,
        legs: [{ venue: 'binance', accountKey: bnAcc, symbol: 'KORUUSDT', notionalUsd: 3_000 }],
      });
      assert.equal(typeof releaseExdiv, 'function');
      // 平仓不受开仓配额阻断
      assert.doesNotThrow(() => wired.exdivQuotaCheck({
        action: 'close',
        stage: 'confirm',
        moduleNotionalUsd: 50_000,
        legs: [{ venue: 'binance', accountKey: bnAcc, symbol: 'KORUUSDT', notionalUsd: 50_000 }],
      }));

      // 2) apyx：经 ApyxL205Coordinator 激活与开仓预留均受 module:apyx 与共享 Binance 账户上限联合约束
      const apyxCoord = createApyxL205Coordinator({
        platformConflictCheck: wired.apyxPlatformConflictCheck,
        platformQuotaCheck: wired.apyxPlatformQuotaCheck,
      });
      const actFail = apyxCoord.beginActivation('cow', `${bnAcc}:portfolio-margin`, undefined, 6_000);
      assert.equal(actFail.ok, false, '超出 module:apyx=$5,000 时激活必须被拒');
      const actOk = apyxCoord.beginActivation('cow', `${bnAcc}:portfolio-margin`, undefined, 4_000);
      assert.equal(actOk.ok, true);
      if (actOk.ok) apyxCoord.releaseActivation('cow', actOk.token);

      const apyxRes = apyxCoord.reserveOpenQuota({
        accountKey: `${bnAcc}:portfolio-margin`,
        notionalUsd: 4_000,
        reason: 'apyx cow buy',
      });
      assert.equal(apyxRes.ok, true);

      // 此时共享 Binance 已占用 exdiv $3,000 + apyx $4,000 = $7,000，剩余 $3,000
      // 3) oil：新标开仓超限（$4,000 > 剩余 $3,000）必须拒单；$2,500 放行；调低上限后平仓仍豁免（L084）
      assert.throws(
        () => wired.checkExternalExecutorConflict({
          market: 'oil',
          action: 'open',
          stage: 'preview',
          legs: [{ venue: 'binance', accountKey: bnAcc, symbol: 'CLUSDT' }],
          notionalUsd: 4_000,
        }),
        (err: unknown) => err instanceof ContractError && err.status === 409 && err.code === 'l205_quota_exceeded',
      );
      const releaseOil = wired.checkExternalExecutorConflict({
        market: 'oil',
        action: 'open',
        stage: 'confirm',
        legs: [{ venue: 'binance', accountKey: bnAcc, symbol: 'CLUSDT' }],
        notionalUsd: 2_500,
      });
      assert.equal(typeof releaseOil, 'function');
      releaseOil!();
      wired.arbiter.setQuota({ module: 'oil', maxNotionalUsd: 1_000 });
      assert.throws(
        () => wired.checkExternalExecutorConflict({
          market: 'oil',
          action: 'open',
          stage: 'preview',
          legs: [{ venue: 'binance', accountKey: bnAcc, symbol: 'BZUSDT' }],
          notionalUsd: 2_000,
        }),
        (err: unknown) => err instanceof ContractError && err.status === 409 && err.code === 'l205_quota_exceeded',
      );
      assert.doesNotThrow(() => wired.checkExternalExecutorConflict({
        market: 'oil',
        action: 'close',
        stage: 'confirm',
        legs: [{ venue: 'binance', accountKey: bnAcc, symbol: 'CLUSDT' }],
        notionalUsd: 2_500,
      }));

      // 释放 apyx & exdiv 预留后，关闭配额库模拟损坏降级 -> 三域全部 fail-closed
      if (apyxRes.ok) apyxRes.release?.();
      releaseExdiv!();
      wired.arbiter.close();

      assert.throws(
        () => wired.exdivQuotaCheck({
          action: 'open',
          stage: 'preview',
          moduleNotionalUsd: 100,
          legs: [{ venue: 'binance', accountKey: bnAcc, symbol: 'KORUUSDT', notionalUsd: 100 }],
        }),
        (err: unknown) => err instanceof ContractError && err.status === 503 && err.code === 'l205_store_unavailable',
      );
      const apyxBroken = apyxCoord.beginActivation('cow', `${bnAcc}:portfolio-margin`);
      assert.equal(apyxBroken.ok, false, '配额库不可用时 Apyx 激活必须 fail-closed');
      assert.throws(
        () => wired.checkExternalExecutorConflict({
          market: 'oil',
          action: 'open',
          stage: 'preview',
          legs: [{ venue: 'binance', accountKey: bnAcc, symbol: 'CLUSDT' }],
          notionalUsd: 100,
        }),
        (err: unknown) => err instanceof ContractError && err.status === 503 && err.code === 'l205_store_unavailable',
      );
    } finally {
      wired.close();
      execDb.close();
    }
  });
});

test('P1-1：期权 startTask 预留配额、已成交后 runHedge 永续对冲免受开仓配额阻断（L084/L227）且终态释放', async () => {
  await withTempDir(async dir => {
    const execDb = makeExecutorDb();
    const wired = wireL205Arbiter({
      executorDb: () => execDb,
      oil: () => undefined,
      oilRules: () => undefined,
      oilBinanceBinding: () => undefined,
      apyx: () => undefined,
      exdivArb: () => undefined,
      crossEx: () => undefined,
      options: () => undefined,
      fundingbook: () => undefined,
    }, { dir });

    let t = FRIDAY - 60_000;
    const fake = new FakeOptions(() => t);
    fake.permissions = { ContractTrade: ['Order', 'Position'], Derivatives: [], Wallet: [], Spot: [], Options: ['OptionsTrade'] };
    fake.dailyClose = 90_000;
    let perpCreated = 0;
    let loweredOnce = false;
    const wrappedClient = createOptionsClient({
      credentials: { apiKey: 'opt-key', apiSecret: 'opt-sec' },
      fetchImpl: async (url, init) => {
        const u = String(url);
        if (!loweredOnce && u.includes('/v5/order/create') && typeof init?.body === 'string' && init.body.includes('option')) {
          loweredOnce = true;
          // 期权受理后、成交后 runHedge 执行前把开仓配额压低到 $10，模拟价格上涨或他策略占满配额
          wired.arbiter.setQuota({ module: 'options', maxNotionalUsd: 10 });
        }
        if (u.includes('/v5/order/create') && typeof init?.body === 'string' && init.body.includes('linear')) {
          perpCreated++;
        }
        return fake.fetch(url, init);
      },
    });
    const optStore = openOptionsStore(join(dir, 'options-p11.sqlite'));
    const optMarket = createOptionMarket(wrappedClient, { now: () => t });
    const optEngine = createOptionsEngine({
      client: wrappedClient,
      market: optMarket,
      store: optStore,
      uid: OPTIONS_UID,
      now: () => t,
      sleep: () => new Promise(resolve => setTimeout(resolve, 2)),
      pollMs: 15,
      sampleMs: 30,
      checkL205Order: wired.optionsCheck,
      settings: {
        maxRiskUsd: 50_000,
        maxMarginUsd: 50_000,
        legQty: '1',
        strategyMode: 'trend_m50',
        orderTimeoutMs: 5_000,
        estimates: DEFAULT_ESTIMATES,
      },
    });

    try {
      await optMarket.refresh();
      await optEngine.trendTick();
      // 允许受理开仓任务（预估永续对冲约 $50,000）
      wired.arbiter.setQuota({ module: 'options', maxNotionalUsd: 100_000 });
      const plan = await optEngine.createPlan({ operation: 'open', mode: 'trend_m50', hedgeRatioPct: 50 });
      assert.ok(plan.hedge, 'M50 计划应包含 BTCUSDT 永续对冲');
      const started = await optEngine.startTask({ planId: plan.planId, requestId: 'opt-p11-req-1', confirmLive: true });
      assert.equal(wired.arbiter.snapshot().activeReservationCount, 1, 'startTask 受理时必须原子预留配额');

      // 等待期权成交并执行 runHedge 完结
      for (let i = 0; i < 60; i++) {
        const st = optEngine.state().tasks[started.taskId];
        if (st && ['completed', 'partial', 'stopped', 'failed'].includes(st.status)) break;
        await new Promise(resolve => setTimeout(resolve, 15));
      }
      const finalTask = optEngine.state().tasks[started.taskId]!;
      assert.equal(finalTask.status, 'completed');
      assert.equal(loweredOnce, true);
      assert.equal(perpCreated, 1, '已成交期权的 runHedge 永续对冲绝不能被开仓配额阻断');
      assert.notEqual(finalTask.hedge?.status, 'skipped', '永续对冲不得降级为 skipped 留下裸露 Delta');
      assert.equal(wired.arbiter.snapshot().activeReservationCount, 0, '期权任务终态后必须释放 startTask 预留的配额');
    } finally {
      await optEngine.close();
      optStore.close();
      wired.close();
      execDb.close();
    }
  });
});

test('L205 snapshot 纯只读优化：不执行 SQLite 写入（零 data_version 递增）、零活跃预留短路与 accountRefOf 缓存一致', async () => {
  await withTempDir(async dir => {
    let clock = 1_766_200_000_000;
    const arbiter = createL205Arbiter({ dir, now: () => clock });
    const inspectDb = new DatabaseSync(join(dir, L205_ARBITER_DB_FILE));
    try {
      arbiter.setQuota({ venue: 'binance', accountKey: 'binance:mainnet:888999', maxNotionalUsd: 20_000 });
      const res = arbiter.reserveQuota({
        module: 'native-spread',
        venue: 'binance',
        accountKey: 'binance:mainnet:888999',
        symbol: 'ETHUSDT',
        notionalUsd: 5_000,
        ttlMs: 1_000,
      });
      assert.equal(res.ok, true);

      // 推进时钟使预留过期，但不做任何写操作
      clock += 2_000;
      const versionBefore = (inspectDb.prepare('PRAGMA data_version').get() as { data_version: number }).data_version;
      const rowsBefore = (inspectDb.prepare('SELECT COUNT(*) AS cnt FROM l205_reservations').get() as { cnt: number }).cnt;
      assert.equal(rowsBefore, 1, '过期行尚未被清理前仍在表中');

      // 多次调用 snapshot()：必须零写盘，且对外准确呈现 0 活跃预留 / 0 已用名义额度
      for (let i = 0; i < 3; i++) {
        const snap = arbiter.snapshot();
        assert.equal(snap.activeReservationCount, 0);
        assert.equal(snap.quotas.length, 1);
        assert.equal(snap.quotas[0]!.usedNotionalUsd, 0);
        assert.equal(snap.quotas[0]!.remainingNotionalUsd, 20_000);
      }

      const versionAfter = (inspectDb.prepare('PRAGMA data_version').get() as { data_version: number }).data_version;
      const rowsAfter = (inspectDb.prepare('SELECT COUNT(*) AS cnt FROM l205_reservations').get() as { cnt: number }).cnt;
      assert.equal(versionAfter, versionBefore, 'snapshot() 只读路径不得执行 SQLite 写盘');
      assert.equal(rowsAfter, 1, 'snapshot() 不得删除过期行（留待写路径按 TTL 懒清理）');

      // 写路径 reserveQuota() 正常清理过期行并写入新预留
      const next = arbiter.reserveQuota({
        module: 'oil',
        venue: 'binance',
        accountKey: 'binance:mainnet:888999',
        symbol: 'CLUSDT',
        notionalUsd: 3_000,
        ttlMs: 30_000,
      });
      assert.equal(next.ok, true);
      const snapAfterWrite = arbiter.snapshot();
      assert.equal(snapAfterWrite.activeReservationCount, 1);
      assert.equal(snapAfterWrite.quotas[0]!.usedNotionalUsd, 3_000);

      // accountRefOf 缓存命中一致性
      const ref1 = accountRefOf('binance:mainnet:888999');
      const ref2 = accountRefOf('binance:mainnet:888999');
      const refOther = accountRefOf('bybit:mainnet:777666');
      assert.equal(ref1, ref2);
      assert.notEqual(ref1, refOther);
      assert.match(ref1, /^acct-[0-9a-f]{12}$/);
    } finally {
      inspectDb.close();
      arbiter.close();
    }
  });
});

test('local-l205：读取执行器合约锁与活动原生跨所规则，畸形规则严格 fail-closed', () => {
  const execDb = makeExecutorDb();
  try {
    const bnKey = 'binance:mainnet:10008899';
    execDb.prepare('INSERT INTO locks (resource, job_id) VALUES (?, ?)').run(`${bnKey}:SOL`, 'job-1');
    execDb.prepare('INSERT INTO native_spread_rules (id, json, ended) VALUES (?, ?, 0)')
      .run('r1', JSON.stringify({ ticket: { symbol: 'ETH', longVenue: 'binance', shortVenue: 'gate' } }));
    execDb.prepare('INSERT INTO native_spread_rules (id, json, ended) VALUES (?, ?, 1)')
      .run('r-ended', JSON.stringify({ ticket: { symbol: 'XRP', longVenue: 'binance', shortVenue: 'gate' } }));

    const bnBlocked = readLocalBinanceL205(execDb, bnKey);
    assert.equal(bnBlocked.has('SOLUSDT'), true);
    assert.equal(bnBlocked.has('ETHUSDT'), true);
    assert.equal(bnBlocked.has('XRPUSDT'), false);

    const gateBlocked = readLocalVenueL205(execDb, 'gate:mainnet:7788', 'gate');
    assert.equal(gateBlocked.has('ETHUSDT'), true);
    assert.equal(gateBlocked.has('SOLUSDT'), false);

    // 缺少 symbol 的活动规则必须抛错 fail-closed
    execDb.prepare('INSERT INTO native_spread_rules (id, json, ended) VALUES (?, ?, 0)')
      .run('r-bad', JSON.stringify({ ticket: { longVenue: 'binance', shortVenue: 'okx' } }));
    assert.throws(() => readLocalBinanceL205(execDb, bnKey), /fail-closed/);
  } finally {
    execDb.close();
  }
});

test('已下线模块历史配额行兼容：l205_quotas 中残留 cex-wick 行静默跳过不触发 fail-closed 且磁盘原样保留', async () => {
  await withTempDir(dir => {
    const first = createL205Arbiter({ dir });
    first.setQuota({ module: 'oil', maxNotionalUsd: 20_000 });
    first.close();

    const rawDb = new DatabaseSync(join(dir, L205_ARBITER_DB_FILE));
    try {
      rawDb.prepare(`
        INSERT INTO l205_quotas (scope_key, scope_id, scope_kind, module_key, venue, account_key, max_notional_usd, updated_at)
        VALUES ('module:cex-wick', 'module:cex-wick', 'module', 'cex-wick', '*', '*', 5000, 1)
      `).run();
    } finally {
      rawDb.close();
    }

    const reopened = createL205Arbiter({ dir });
    try {
      const snap = reopened.snapshot();
      assert.equal(snap.storeAvailable, true);
      assert.equal(snap.failClosed, false);
      const quotas = reopened.getQuotas();
      assert.equal(quotas.length, 1);
      assert.equal(quotas[0]!.scopeId, 'module:oil');
    } finally {
      reopened.close();
    }

    // 确认旧行在磁盘上原样保留以支持无损回退
    const checkDb = new DatabaseSync(join(dir, L205_ARBITER_DB_FILE));
    try {
      const row = checkDb.prepare("SELECT module_key FROM l205_quotas WHERE scope_key = 'module:cex-wick'").get() as { module_key: string } | undefined;
      assert.equal(row?.module_key, 'cex-wick');
    } finally {
      checkDb.close();
    }
  });
});

test('P0-2 CrossEx crossExCheck 双账户配额校验：同时约束 gate 与 gate-crossex、module:crossex 仅计一次、失败整笔回滚与整笔释放', async () => {
  await withTempDir(async dir => {
    const uid = '884422';
    const nowMs = 1_760_000_000_000;
    const execDb = makeExecutorDb();
    const wired = wireL205Arbiter({
      executorDb: () => execDb,
      oil: () => undefined,
      oilRules: () => undefined,
      oilBinanceBinding: () => undefined,
      platformGateAccountKey: () => `gate:mainnet:${uid}`,
      apyx: () => undefined,
      exdivArb: () => undefined,
      crossEx: () => undefined,
      options: () => undefined,
      fundingbook: () => undefined,
    }, { dir, now: () => nowMs });
    try {
      const gateAcc = `gate:mainnet:${uid}`;
      const crossAcc = `gate-crossex:mainnet:${uid}`;

      // 1. 仅对 account:gate-crossex 设置 $50 上限，对 gate 不设限 -> $100 开仓（只读检查与预留）均须拦截，且零孤儿预留
      wired.arbiter.setQuota({ venue: 'gate-crossex', accountKey: crossAcc, maxNotionalUsd: 50 });
      assert.throws(
        () => wired.crossExCheck({ action: 'open', uid, venues: ['GATE', 'BINANCE'], symbol: 'KORUUSDT', notionalUsd: 100, reserve: false }),
        (err: unknown) => err instanceof ContractError && err.status === 409 && err.code === 'l205_quota_exceeded',
      );
      assert.throws(
        () => wired.crossExCheck({ action: 'open', uid, venues: ['GATE', 'BINANCE'], symbol: 'KORUUSDT', notionalUsd: 100, reserve: true }),
        (err: unknown) => err instanceof ContractError && err.status === 409 && err.code === 'l205_quota_exceeded',
      );
      assert.equal(wired.arbiter.snapshot().activeReservationCount, 0, 'gate-crossex 超限时 gate 腿预留须原子回滚');

      // 2. 提升 account:gate-crossex 到 $500，改设 module_account:crossex:gate-crossex 上限 $80 -> $100 仍拦截
      wired.arbiter.setQuota({ venue: 'gate-crossex', accountKey: crossAcc, maxNotionalUsd: 500 });
      wired.arbiter.setQuota({ module: 'crossex', venue: 'gate-crossex', accountKey: crossAcc, maxNotionalUsd: 80 });
      assert.throws(
        () => wired.crossExCheck({ action: 'open', uid, venues: ['GATE', 'BINANCE'], symbol: 'KORUUSDT', notionalUsd: 100, reserve: true }),
        (err: unknown) => err instanceof ContractError && err.status === 409 && err.code === 'l205_quota_exceeded',
      );
      assert.equal(wired.arbiter.snapshot().activeReservationCount, 0);

      // 3. 设 module:crossex = $100、account:gate = $200、module_account:crossex:gate-crossex = $200：
      //    单笔 $100 必须放行（module:crossex 仅计一次 $100，绝不 2x=$200），并发再预留 $1 须被拦，释放后全部清零
      wired.arbiter.setQuota({ module: 'crossex', maxNotionalUsd: 100 });
      wired.arbiter.setQuota({ venue: 'gate', accountKey: gateAcc, maxNotionalUsd: 200 });
      wired.arbiter.setQuota({ module: 'crossex', venue: 'gate-crossex', accountKey: crossAcc, maxNotionalUsd: 200 });
      wired.crossExCheck({ action: 'open', uid, venues: ['GATE', 'BINANCE'], symbol: 'KORUUSDT', notionalUsd: 100, reserve: false });
      const release = wired.crossExCheck({ action: 'open', uid, venues: ['GATE', 'BINANCE'], symbol: 'KORUUSDT', notionalUsd: 100, reserve: true });
      assert.equal(typeof release, 'function');
      const snapWhileHeld = wired.arbiter.snapshot();
      const modQuota = snapWhileHeld.quotas.find(q => q.scopeKind === 'module' && q.module === 'crossex');
      const gateQuota = snapWhileHeld.quotas.find(q => q.scopeKind === 'account' && q.venue === 'gate');
      const crossQuota = snapWhileHeld.quotas.find(q => q.scopeKind === 'account' && q.venue === 'gate-crossex');
      assert.equal(modQuota?.usedNotionalUsd, 100, 'module:crossex 仅计单边一次');
      assert.equal(gateQuota?.usedNotionalUsd, 100, 'gate 账户计 $100');
      assert.equal(crossQuota?.usedNotionalUsd, 100, 'gate-crossex 账户同步计 $100');
      assert.throws(
        () => wired.crossExCheck({ action: 'open', uid, venues: ['GATE', 'BINANCE'], symbol: 'KORUUSDT', notionalUsd: 1, reserve: true }),
        (err: unknown) => err instanceof ContractError && err.status === 409 && err.code === 'l205_quota_exceeded',
      );
      release!();
      assert.equal(wired.arbiter.snapshot().activeReservationCount, 0, 'release() 须一次性释放双腿预留');

      // 4. 真实 openCrossEx 接线：仅设置 account:gate-crossex = $50 即可阻断 $100 CrossEx 开仓启动（0 发单）
      wired.arbiter.setQuota({ venue: 'gate-crossex', accountKey: crossAcc, maxNotionalUsd: 50 });
      const crossDir = join(dir, 'crossex-p02');
      mkdirSync(crossDir, { recursive: true });
      let placeCalls = 0;
      const mkQ = (venue: 'GATE' | 'BINANCE' | 'OKX') => {
        const bid = venue === 'GATE' ? '9.99' : '10.05';
        const ask = venue === 'GATE' ? '10.00' : '10.06';
        return {
          venue, at: nowMs, bid, ask, bids: [[bid, '10000'] as [string, string]], asks: [[ask, '10000'] as [string, string]],
          mark: '10', markAt: nowMs, capacity: null, capacityAt: nowMs, capacityError: null,
          funding: '0', nextFunding: nowMs + 90_000, ruleAt: nowMs, error: null,
          rule: {
            min: '0.1', minNotional: '5', step: '0.1', maxLimit: '50000', maxMarket: '1000', tick: '0.001',
            defaultLeverage: '5', tiers: [{ min: '0', max: '999999', leverage: '25', maintenance: '0.01', deduction: '0' }],
            supportRpi: true,
          },
        };
      };
      const crossEx = openCrossEx({
        dir: crossDir,
        assertWriter: () => {},
        now: () => nowMs,
        market: { async read() { return { gate: mkQ('GATE'), short: mkQ('BINANCE') }; } } as never,
        clientFactory: () => ({
          async account() {
            return {
              uid, at: nowMs, positions: { GATE: '0', BINANCE: '0', OKX: '0' }, openOrders: [],
              leverage: { GATE: '3', BINANCE: '3', OKX: '3' }, risks: {},
              available: '10000', equity: '10000', initialMargin: '0', maintenanceMargin: '0',
              initialRate: '0', maintenanceRate: '0', openBlocked: null,
            };
          },
          async history() { return { orders: [], trades: [] }; },
          async place() { placeCalls += 1; return 'ord-blocked'; },
          async lookup() { return null; },
          async proveMissing() {},
          async setLeverage() {},
        }),
        holdLocks: async () => ({ release: () => {} }),
        checkL205: wired.crossExCheck,
      });
      try {
        const s0 = await crossEx.state('BINANCE', 's1');
        await crossEx.command('setup', {
          requestId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1',
          confirm: true,
          bindingVersion: s0.bindingVersion,
          credentials: { key: 'k'.repeat(24), secret: 's'.repeat(40) },
        }, 's1');
        const pv = await crossEx.preview({
          action: 'open', short: 'BINANCE', qty: '10', slice: '10', intervalSec: 5,
          spreadBps: '10', slippageBps: '20', capital: '1000', gateLeverage: '3', shortLeverage: '3', feeBps: '5', dividend: '0',
        }, 's1');
        await assert.rejects(
          () => crossEx.command('start', {
            requestId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb1',
            confirm: true,
            previewId: pv.previewId,
          }, 's1'),
          /配额|上限|超出|受限|L205/,
        );
        assert.equal(placeCalls, 0);
      } finally {
        crossEx.close();
      }
    } finally {
      wired.close();
      execDb.close();
    }
  });
});

test('#48 P2-4: 损坏参数的 oil-rules 实盘规则（含 overviewView 缺 problem 回退 view）按通配 * 保护全场所防跨模块冲突', async () => {
  await withTempDir(async dir => {
    const nowMs = 1_760_100_000_000;
    const execDb = makeExecutorDb();
    let overviewIncludesProblem = true;
    const corruptedRule = {
      id: 'corrupt-rule-1',
      mode: 'live',
      // placeholderConfig hardcodes venue='binance', market='oil' even if the real rule belonged to okx/hynix!
      config: { market: 'oil', venue: 'binance' },
      live: { enabled: false, phase: 'review', held: true, pending: null, job: null },
      problem: '规则配置 JSON 已损坏，无法识别原场所与标的',
    };
    const wired = wireL205Arbiter({
      executorDb: () => execDb,
      oil: () => undefined,
      oilRules: () => ({
        overviewView: () => ({
          available: true,
          rules: [
            overviewIncludesProblem
              ? corruptedRule
              : { id: corruptedRule.id, mode: corruptedRule.mode, config: corruptedRule.config, live: corruptedRule.live },
          ],
        }),
        view: () => ({ available: true, rules: [corruptedRule] }),
      } as never),
      oilBinanceBinding: () => undefined,
      platformGateAccountKey: () => 'gate:mainnet:777888',
      apyx: () => undefined,
      exdivArb: () => undefined,
      crossEx: () => undefined,
      options: () => undefined,
      fundingbook: () => undefined,
    }, { dir, now: () => nowMs });
    try {
      // Case 1: overviewView() includes `problem` -> emits wildcard `*` claim, blocking unrelated venues/symbols (e.g. okx / HYNIX & gate / KORUUSDT).
      const snap1 = wired.arbiter.snapshot();
      const oilProvider1 = snap1.providers.find(p => p.module === 'oil');
      assert.equal(oilProvider1?.claimCount, 1);
      assert.throws(
        () => wired.checkExternalNativeConflict('HYNIX', ['okx'], 'open'),
        (err: unknown) => err instanceof ContractError && err.status === 409,
        '损坏参数的 oil-rules 必须通配阻断 okx/HYNIX，不得仅局限于 placeholderConfig 的 binance/oil',
      );
      assert.throws(
        () => wired.crossExCheck({ action: 'open', uid: '777888', venues: ['GATE', 'BINANCE'], symbol: 'KORUUSDT', notionalUsd: 100, reserve: false }),
        (err: unknown) => err instanceof ContractError && err.status === 409,
      );

      // Case 2: overviewView() omits `problem` -> l205-wiring automatically falls back to view() and STILL emits wildcard `*` protection!
      overviewIncludesProblem = false;
      assert.throws(
        () => wired.checkExternalNativeConflict('HYNIX', ['okx'], 'open'),
        (err: unknown) => err instanceof ContractError && err.status === 409,
        'overviewView 缺少 problem 字段时须回退 view() 并按通配 * 保护',
      );
    } finally {
      wired.close();
      execDb.close();
    }
  });
});
