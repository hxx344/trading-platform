// 平台级 L205 账户/标的占用锁与跨策略名义配额仲裁 R3 测试套件：
// 1. 归一化键 (venue, accountKey, symbol) 与跨模式/跨格式对齐；
// 2. 全部 8 大执行域互相冲突拦截、不自阻断、不同账户物理隔离；
// 3. 提供方异常/降级/未知态与损坏配额库严格 fail-closed + 敏感信息脱敏；
// 4. CrossEx / Options / FundingBook / CexWick / Apyx / ExDiv / Oil / Native-Spread 真实接线跨模块冲突；
// 5. 并发配额预留防超扣、三档配额上限、TTL 过期自动释放、重启持久化与 WAL/journal_size_limit 校验；
// 6. 受控 HTTP 接口 GET /api/risk/l205 与 POST /api/risk/l205/quotas 鉴权、CSRF、参数校验、只读令牌 403 与零明文脱敏。
import assert from 'node:assert/strict';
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
import { WickClaimArbiter } from '../src/service/cex-wick-claims.ts';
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
    CREATE TABLE jobs (id TEXT PRIMARY KEY, status TEXT NOT NULL, json TEXT NOT NULL);
    CREATE TABLE native_spread_rules (id TEXT PRIMARY KEY, json TEXT NOT NULL, ended INTEGER NOT NULL DEFAULT 0);
  `);
  return db;
}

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

test('8 大执行域互相冲突拦截：任一域占用 (venue, accountKey, symbol) 拦截其余 7 域且不自阻断、不同账户隔离', () => {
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

    // 逐域注入同一 (binance, binance:mainnet:10008899, BTCUSDT) 占用，校验对其余 7 域 100% 拦截、对自身放行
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

      // 其余 7 个域必须全部拦截，且不同账户/不同标的不误伤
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
    activeByDomain.set('cex-wick', [{ venue: 'binance', accountKey: 'binance:mainnet:10008899', symbol: 'SOLUSDT', kind: 'order', reason: '接针挂单' }]);
    activeByDomain.set('native-spread', [{ venue: 'binance', accountKey: 'binance:mainnet:10008899', symbol: 'SOL', kind: 'rule', reason: '原生规则' }]);
    const snap = arbiter.snapshot();
    assert.equal(snap.failClosed, false);
    assert.equal(snap.conflicts.length, 1);
    assert.equal(snap.conflicts[0]!.kind, 'overlap');
    assert.deepEqual(snap.conflicts[0]!.modules, ['cex-wick', 'native-spread']);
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
      module: 'cex-wick',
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
    assert.equal(errRes.blockerModule, 'cex-wick');
    assert.equal(errRes.blockerKind, 'error');
    assert.ok(!errRes.reason!.includes(secretPrivKey), '私钥不可出现在冲突原因中');
    assert.ok(!errRes.reason!.includes(rawUid), '完整 UID 不可出现在冲突原因中');
    assert.ok(!errRes.reason!.includes('tpr_secret123'), 'Bearer 令牌不可出现在冲突原因中');

    const busyErr = arbiter.listBusySymbols('apyx', 'binance', `binance:mainnet:${rawUid}`);
    assert.equal(busyErr.failClosed, true);
    assert.equal(busyErr.blockerModule, 'cex-wick');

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
        module: 'cex-wick',
        venue: 'binance',
        accountKey: 'binance:mainnet:10008899',
        symbol: 'BTCUSDT',
        notionalUsd: 500,
      });
      assert.equal(r.ok, false);
      if (!r.ok) assert.equal(r.code, 'l205_store_unavailable');
      assert.throws(
        () => degradedArbiter.setQuota({ module: 'cex-wick', maxNotionalUsd: 1000 }),
        (err: unknown) => err instanceof ContractError && err.status === 503 && err.code === 'l205_store_unavailable',
      );
    } finally {
      degradedArbiter.close();
    }
  });
});

test('CrossEx / Options / FundingBook / Apyx / CexWick / Oil / Native-Spread 真实接线跨模块冲突', async () => {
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
    let wickBusy = { binance: new Set<string>(), gate: new Set<string>(), bitget: new Set<string>() };
    let wickStarting = false;
    let apyxBusy = new Set<string>();
    let exdivBusy = new Set<string>();

    const wired = wireL205Arbiter({
      executorDb: () => execDb,
      oil: () => undefined,
      oilRules: () => undefined,
      oilBinanceBinding: () => oilBinance,
      platformBitgetAccountKey: () => `bitget:mainnet:${bitgetUid}`,
      platformGateAccountKey: () => `gate:mainnet:${gateUid}`,
      cexWick: () => ({
        views: {} as never,
        loop: async () => {},
        beginStop: () => {},
        drain: async () => {},
        engine: () => null,
        busy: () => [],
        busySymbols: () => wickBusy,
        usesOilBinance: () => true,
        usesPlatformBitget: () => true,
        usesPlatformGate: () => true,
        isStarting: () => wickStarting,
        isStartingOrDegraded: () => wickStarting,
        isStartingOrUnverified: () => wickStarting,
        oilSwitchBlockers: () => [],
        platformBitgetChangeBlockers: () => [],
        notifyPlatformBitgetChanged: () => {},
        gateIdentities: () => [],
        accountKeys: () => ({
          binance: accountKey(oilBinance),
          gate: `gate:mainnet:${gateUid}`,
          bitget: `bitget:mainnet:${bitgetUid}`,
        }),
      }),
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
      // 核验全部 8 域已注册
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

      // 1) 当 cex-wick 占用同 Gate UID 的 KORUUSDT 时，CrossEx 开仓 start 被 L205 阻断
      wickBusy = { binance: new Set(), gate: new Set(['KORUUSDT']), bitget: new Set() };
      await assert.rejects(
        () => crossEx.command('start', {
          requestId: '22222222-2222-4222-8222-222222222222',
          confirm: true,
          previewId: previewView.previewId,
        }, 'sess-1'),
        (err: unknown) => err instanceof ContractError && err.status === 409 && /CEX 接针|L205/.test(err.message),
      );

      // 2) 释放 cex-wick 占用后，CrossEx 成功受理 start -> 立即反过来拦截 native-spread 与 cex-wick 对该 Gate UID 的 KORUUSDT
      wickBusy = { binance: new Set(), gate: new Set(), bitget: new Set() };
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
      // cex-wick 通过 WickClaimArbiter 申请 gate:KORUUSDT 也被 CrossEx 拦截
      const wickArbiter = new WickClaimArbiter({
        readLocal: () => ({ binance: new Map(), gate: new Map(), bitget: new Map() }),
        scope: () => ({ oilBinance: true, platformGate: true, platformBitget: true }),
        platformArbiter: wired.arbiter,
        accountKeys: () => ({ binance: accountKey(oilBinance), gate: `gate:mainnet:${gateUid}`, bitget: `bitget:mainnet:${bitgetUid}` }),
        log: () => {},
        alert: () => {},
      });
      const wickDec = wickArbiter.decide(['gate:KORUUSDT', 'gate:XRPUSDT'], 'start');
      assert.deepEqual(wickDec.granted, ['gate:XRPUSDT']);
      assert.equal(wickDec.denied.length, 1);
      assert.equal(wickDec.denied[0]!.key, 'gate:KORUUSDT');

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
      wickStarting = true;
      assert.throws(
        () => wired.checkExternalNativeConflict('DOGEUSDT', ['binance', 'okx']),
        (err: unknown) => err instanceof ContractError && err.status === 409 && err.code === 'cex_wick_starting',
      );
      wickStarting = false;
      wickBusy = { binance: new Set(['DOGEUSDT']), gate: new Set(), bitget: new Set() };
      assert.throws(
        () => wired.checkExternalNativeConflict('DOGEUSDT', ['binance', 'okx']),
        (err: unknown) => err instanceof ContractError && err.status === 409 && err.code === 'cex_wick_busy',
      );
      wickBusy = { binance: new Set(), gate: new Set(), bitget: new Set() };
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
        module: 'cex-wick',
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
      const modules: L205ModuleKey[] = ['cex-wick', 'native-spread', 'apyx', 'exdiv-arb', 'oil'];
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
        body: JSON.stringify({ module: 'cex-wick', maxNotionalUsd: 10000 }),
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
        body: JSON.stringify({ module: 'cex-wick', maxNotionalUsd: 10000 }),
      });
      assert.equal(tokPost.status, 403);
      assert.equal((await tokPost.json() as { code: string }).code, 'read_only');

      // 3. 登录会话但缺少 x-pa-executor: 1 -> 403 csrf
      const noCsrf = await fetch(`${base}/api/risk/l205/quotas`, {
        method: 'POST',
        headers: { cookie, 'content-type': 'application/json' },
        body: JSON.stringify({ module: 'cex-wick', maxNotionalUsd: 10000 }),
      });
      assert.equal(noCsrf.status, 403);
      assert.equal((await noCsrf.json() as { code: string }).code, 'csrf');

      // 4. GET 带非法查询参数 -> 400 invalid_query
      const badQuery = await fetch(`${base}/api/risk/l205?foo=bar`, { headers: { cookie } });
      assert.equal(badQuery.status, 400);
      await badQuery.text();

      // 5. POST 非法模块键、非正数/非法数值、未知字段 -> 400
      for (const badBody of [
        { module: 'not-a-module', maxNotionalUsd: 5000 },
        { module: 'cex-wick', maxNotionalUsd: 0 },
        { module: 'cex-wick', maxNotionalUsd: -100 },
        { module: 'cex-wick', maxNotionalUsd: '5000' },
        { module: 'cex-wick', maxNotionalUsd: 5000, extra: true },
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
        body: JSON.stringify({ module: 'cex-wick', maxNotionalUsd: 25_000 }),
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

    let externalGateBusy = false;
    const wired = wireL205Arbiter({
      executorDb: () => execDb,
      oil: () => undefined,
      oilRules: () => undefined,
      oilBinanceBinding: () => oilBinance,
      platformGateAccountKey: () => `gate:mainnet:${gateUid}`,
      cexWick: () => ({
        views: {} as never,
        loop: async () => {},
        beginStop: () => {},
        drain: async () => {},
        engine: () => null,
        busy: () => [],
        busySymbols: () => ({ binance: new Set(), gate: externalGateBusy ? new Set(['KORUUSDT']) : new Set(), bitget: new Set() }),
        usesOilBinance: () => false,
        usesPlatformBitget: () => false,
        usesPlatformGate: () => true,
        isStarting: () => false,
        isStartingOrDegraded: () => false,
        isStartingOrUnverified: () => false,
        oilSwitchBlockers: () => [],
        platformBitgetChangeBlockers: () => [],
        notifyPlatformBitgetChanged: () => {},
        gateIdentities: () => [],
        accountKeys: () => ({ gate: `gate:mainnet:${gateUid}` }),
      }),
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

      externalGateBusy = true;
      await crossEx.tick();
      const snap = crossEx.readonlyState();
      assert.equal(placeCalls, 0, 'L205 冲突时 CrossEx 绝不能下任何订单');
      assert.equal(snap.inBatch, false, '开仓前置阻断不得进入 inBatch/review');
      assert.equal(snap.job?.status, 'paused', '应优雅暂停等待人工核对');
      externalGateBusy = false;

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

test('sanitizeL205Reason：剥离私钥、URL、Bearer、密钥字段与明文 UID', () => {
  const sanitized = sanitizeL205Reason(
    `https://secret.example/x?a=1 apiKey=abc12345 uid=99887766 binance:mainnet:10008899 0x${'ef'.repeat(32)}`,
  );
  assert.ok(!sanitized.includes('secret.example'));
  assert.ok(!sanitized.includes('abc12345'));
  assert.ok(!sanitized.includes('99887766'));
  assert.ok(!sanitized.includes('10008899'));
  assert.ok(!sanitized.includes('ef'.repeat(32)));
  assert.match(sanitized, /binance:mainnet:\*\*\*8899/);
  assert.match(sanitized, /\[REDACTED_KEY\]/);
});
