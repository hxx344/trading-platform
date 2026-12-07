// Comprehensive R3 unit & integration tests for aster-wick page-based credential setup (方案 B).
import test from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { AsterClient, RequestBudget, type AsterCredentials } from '../src/aster/client.ts';
import { addressOf } from '../src/aster/eip712.ts';
import type {
  AsterAccountBalance,
  AsterContractSummary,
  AsterDepth,
  AsterPremiumIndex,
  AsterTicker24h,
  LimitMarketRule,
  LimitOrderReport,
} from '../src/aster/trading.ts';
import type { EngineAsterApi } from '../src/aster-wick/engine.ts';
import { asterWickHttp, asterWickTradeRequests } from '../src/aster-wick/http.ts';
import {
  CREDENTIALS_FILE,
  LAST_ACCOUNT_FILE,
  cleanCredentialsTemps,
  credentialsFilePresent,
  inspectUnsettledWickDb,
  parseAsterWickSetup,
  readCredentials,
  removeCredentials,
  writeCredentials,
  writeLastAccount,
  type AsterWickSetupConflicts,
  type AsterWickSetupView,
  type AsterWickStoredCredentials,
} from '../src/aster-wick/setup.ts';
import { openWickStore } from '../src/aster-wick/store.ts';
import { ContractError, type AccountBinding } from '../src/contracts.ts';
import type { ModuleJsonReply } from '../src/module-routes.ts';
import { registerModuleHttp } from '../src/module-routes.ts';
import type { RunContext } from '../src/executor-module.ts';
import { createExecutor } from '../src/executor.ts';
import { createExecutorServer } from '../src/http.ts';
import { APYX_HEDGE_SYMBOL } from '../src/apyx/contracts.ts';
import { openAsterWick } from '../src/service/aster-wick.ts';
import { ASTER_ACCOUNT_FILE, createAsterAccount } from '../src/live/aster-account.ts';
import { openMev } from '../src/service/mev.ts';
import { createSimulatedVenues } from '../src/simulation.ts';
import { openStore } from '../src/store.ts';
import {
  asterWickSetupRequest,
  emptySetupForm,
  insecurePage,
  isEngineReadyState,
  reconfigureConfirmText,
  removeCredentialsConfirmText,
} from '../web/src/aster-wick-form.ts';

const tempDir = () => mkdtempSync(join(tmpdir(), 'tp-wick-setup-'));
const cleanDir = (dir: string) => { try { rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ } };

// Deterministic test keys (never used on any real network)
const KEY_A = '0x0000000000000000000000000000000000000000000000000000000000000011';
const SIGNER_A = addressOf(KEY_A);
const USER_A = '0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';

const KEY_B = '0x0000000000000000000000000000000000000000000000000000000000000022';
const SIGNER_B = addressOf(KEY_B);
const USER_B = '0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';

const KEY_OTHER = '0x0000000000000000000000000000000000000000000000000000000000000033';
const SIGNER_OTHER = addressOf(KEY_OTHER);
const USER_OTHER = '0xcccccccccccccccccccccccccccccccccccccccc';

const OIL_BINDING: AccountBinding = {
  venue: 'binance',
  environment: 'mainnet',
  accountId: '10008899',
  accountMode: 'portfolio-margin',
  credentialVersion: 1,
};

const OIL_API_KEY = 'oilBinanceKeySecretValue1234567890abcdef';
const OIL_API_SECRET = 'oilBinanceSecretValue9876543210fedcba';
const DED_API_KEY = 'dedBinanceKeySecretValueABCDEF1234567890';
const DED_API_SECRET = 'dedBinanceSecretValueFEDCBA0987654321';

function createStubAster(): EngineAsterApi {
  return {
    async allLimitRules(): Promise<AsterContractSummary[]> { return []; },
    async limitRule(symbol: string): Promise<LimitMarketRule> {
      return {
        symbol, tickSize: '0.0001', minPrice: '0.0001', maxPrice: '100000',
        quantityStep: '1', minQuantity: '1', maxQuantity: '1000000', minNotional: '5',
        quoteAsset: 'USDT', tradable: true, supportsGtx: true, supportsHidden: false,
      };
    },
    async tickers24h(): Promise<AsterTicker24h[]> { return []; },
    async premiumIndex(): Promise<AsterPremiumIndex[]> { return []; },
    async depth(symbol: string): Promise<AsterDepth> {
      return { symbol, bids: [['1', '100']], asks: [['1.001', '100']], lastUpdateId: 1, venueTime: Date.now(), receivedAt: Date.now() };
    },
    async placeLimit(_acc, req): Promise<LimitOrderReport> {
      return {
        clientOrderId: req.clientOrderId, orderId: '1', symbol: req.symbol, side: req.side, positionSide: req.positionSide,
        price: req.price, quantity: req.quantity, filledQuantity: '0', averagePrice: null, status: 'new', updateTime: Date.now(),
      };
    },
    async placeMarket(_acc, req): Promise<LimitOrderReport> {
      return {
        clientOrderId: req.clientOrderId, orderId: '2', symbol: req.symbol, side: req.side, positionSide: req.positionSide,
        price: '1', quantity: req.quantity, filledQuantity: req.quantity, averagePrice: '1', status: 'filled', updateTime: Date.now(),
      };
    },
    async cancelOrder() { return { missing: true as const }; },
    async queryOrder() { return null; },
    async allOpenOrdersDetailed() { return []; },
    async positions() { return { accountId: USER_A, receivedAt: Date.now(), positions: [] }; },
    async accountBalance(accountId): Promise<AsterAccountBalance> {
      return { accountId, canTrade: true, availableBalance: '10000', totalWalletBalance: '10000', totalMarginBalance: '10000', receivedAt: Date.now() };
    },
    async getPositionMode() { return 'one-way'; },
    async setLeverage(_acc, symbol, leverage) { return { symbol, leverage }; },
    subscribePrefixedOrders() { return () => undefined; },
  };
}

function makeFakeRunContext() {
  let stopped = false;
  const waiters = new Set<() => void>();
  const ctx: RunContext = {
    stopped: () => stopped,
    notReady: () => null,
    pause: ms => new Promise<void>(resolve => {
      if (stopped) { resolve(); return; }
      const done = () => { waiters.delete(done); clearTimeout(t); resolve(); };
      const t = setTimeout(done, ms);
      t.unref?.();
      waiters.add(done);
    }),
  };
  return {
    ctx,
    stop: () => {
      stopped = true;
      for (const fn of [...waiters]) fn();
    },
  };
}

async function waitFor(pred: () => boolean, timeoutMs = 3_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (pred()) return;
    await new Promise(resolve => setTimeout(resolve, 15));
  }
  throw new Error('waitFor timed out');
}

// ---- 1. File persistence, atomicity, permissions, symlink & zero secret leak -----------------------

test('凭据文件安全：原子 600 落盘、清理 .tmp、拒绝损坏/超大/符号链接与宽权限，报错不回显私钥', () => {
  const dir = tempDir();
  try {
    assert.equal(readCredentials(dir), null);
    assert.equal(credentialsFilePresent(dir), false);

    // Orphan temp files cleaned up
    writeFileSync(join(dir, `${CREDENTIALS_FILE}.deadbeef.tmp`), KEY_A);
    cleanCredentialsTemps(dir);
    assert.equal(readdirSync(dir).some(f => f.endsWith('.tmp')), false);

    const sample: AsterWickStoredCredentials = {
      version: 1,
      asterAccountName: 'wick-main',
      aster: { user: USER_A, signer: SIGNER_A, privateKey: KEY_A },
      binanceSource: 'dedicated',
      binance: { accountId: '20009999', accountMode: 'standard', apiKey: DED_API_KEY, apiSecret: DED_API_SECRET },
      updatedAt: 1_700_000_000_000,
    };
    writeCredentials(dir, sample);
    assert.equal(credentialsFilePresent(dir), true);
    assert.equal(readdirSync(dir).some(f => f.endsWith('.tmp')), false, '写入后不应残留 .tmp');
    assert.deepEqual(readCredentials(dir), sample);

    // Oversized file rejected without echoing content
    writeFileSync(join(dir, CREDENTIALS_FILE), JSON.stringify({ junk: DED_API_SECRET.repeat(800) }));
    assert.throws(
      () => readCredentials(dir),
      (err: unknown) => err instanceof Error && /文件过大/.test(err.message) && !err.message.includes(DED_API_SECRET),
    );

    // Corrupt JSON containing secret never echoes secret
    writeFileSync(join(dir, CREDENTIALS_FILE), `{"aster":"${KEY_A}`);
    assert.throws(
      () => readCredentials(dir),
      (err: unknown) => err instanceof Error && /不是有效的 JSON/.test(err.message) && !err.message.includes(KEY_A.slice(2)),
    );

    // Unknown field rejected
    writeFileSync(join(dir, CREDENTIALS_FILE), JSON.stringify({ ...sample, secretLeakField: DED_API_SECRET }));
    assert.throws(
      () => readCredentials(dir),
      (err: unknown) => err instanceof Error && /不支持的字段/.test(err.message) && !err.message.includes(DED_API_SECRET),
    );

    // Directory at CREDENTIALS_FILE rejected
    removeCredentials(dir);
    mkdirSync(join(dir, CREDENTIALS_FILE));
    assert.equal(credentialsFilePresent(dir), false);
    assert.throws(() => readCredentials(dir), /普通文件/);
    rmSync(join(dir, CREDENTIALS_FILE), { recursive: true, force: true });

    // POSIX permission check & symlink check (skipped on Windows where chmod/symlink semantics differ)
    if (process.platform !== 'win32') {
      writeCredentials(dir, sample);
      chmodSync(join(dir, CREDENTIALS_FILE), 0o644);
      assert.equal(credentialsFilePresent(dir), false);
      assert.throws(() => readCredentials(dir), /权限过于宽泛/);

      removeCredentials(dir);
      const target = join(dir, 'other.json');
      writeFileSync(target, JSON.stringify(sample), { mode: 0o600 });
      symlinkSync(target, join(dir, CREDENTIALS_FILE));
      assert.equal(credentialsFilePresent(dir), false);
      assert.throws(() => readCredentials(dir), /符号链接/);
    }

    removeCredentials(dir);
    assert.equal(existsSync(join(dir, CREDENTIALS_FILE)), false);
  } finally {
    cleanDir(dir);
  }
});

// ---- 2. Setup parser & conflict matrix -------------------------------------------------------------

test('表单解析与冲突矩阵：自动推导 signer、拒绝共用钱包/signer/oil UID/oil API Key，报错绝不泄密', () => {
  const conflicts: AsterWickSetupConflicts = {
    otherAddresses: [USER_OTHER, SIGNER_OTHER],
    oilBinanceBinding: OIL_BINDING,
    oilBinanceApiKey: OIL_API_KEY,
  };

  // Valid oil reuse (signer omitted -> auto-derived)
  const okOil = parseAsterWickSetup(
    { asterUser: USER_A, asterPrivateKey: KEY_A.slice(2), binanceSource: 'oil' },
    conflicts,
    { now: () => 1234 },
  );
  assert.equal(okOil.aster.signer, SIGNER_A);
  assert.equal(okOil.aster.privateKey, KEY_A);
  assert.equal(okOil.asterAccountName, 'wick');
  assert.equal(okOil.binanceSource, 'oil');

  // Optional signer mismatch rejected
  assert.throws(
    () => parseAsterWickSetup({ asterUser: USER_A, asterSigner: SIGNER_B, asterPrivateKey: KEY_A, binanceSource: 'oil' }, conflicts),
    (err: unknown) => err instanceof ContractError && err.status === 400 && err.code === 'signer_mismatch' && !err.message.includes(KEY_A.slice(2)),
  );

  // signer === user rejected
  assert.throws(
    () => parseAsterWickSetup({ asterUser: SIGNER_A, asterPrivateKey: KEY_A, binanceSource: 'oil' }, conflicts),
    (err: unknown) => err instanceof ContractError && err.status === 400 && !err.message.includes(KEY_A.slice(2)),
  );

  // Shared user or shared signer with transferPairs / MEV rejected
  assert.throws(
    () => parseAsterWickSetup({ asterUser: USER_OTHER, asterPrivateKey: KEY_A, binanceSource: 'oil' }, conflicts),
    (err: unknown) => err instanceof ContractError && err.code === 'shared_wallet' && /其他账户或模块在用的地址/.test(err.message) && /子账号自己的地址/.test(err.message),
  );
  assert.throws(
    () => parseAsterWickSetup({ asterUser: USER_A, asterPrivateKey: KEY_OTHER, binanceSource: 'oil' }, conflicts),
    (err: unknown) => err instanceof ContractError && err.code === 'shared_signer',
  );
  // The rejection names the colliding owner when the service can tell: the hook gets the lower-cased address,
  // is not asked when nothing collides, and the message never echoes the key.
  const asked: string[] = [];
  const named: AsterWickSetupConflicts = {
    ...conflicts,
    describeAddress: address => {
      asked.push(address);
      return address === USER_OTHER.toLowerCase() ? ' ASTER 账户「main」的账户地址' : ' ASTER 账户「main」的 API 钱包';
    },
  };
  assert.throws(
    () => parseAsterWickSetup({ asterUser: `0x${USER_OTHER.slice(2).toUpperCase()}`, asterPrivateKey: KEY_A, binanceSource: 'oil' }, named),
    (err: unknown) => err instanceof ContractError && err.code === 'shared_wallet' && err.message.includes('ASTER 账户「main」的账户地址') && !err.message.includes(KEY_A.slice(2)),
  );
  assert.throws(
    () => parseAsterWickSetup({ asterUser: USER_A, asterPrivateKey: KEY_OTHER, binanceSource: 'oil' }, named),
    (err: unknown) => err instanceof ContractError && err.code === 'shared_signer' && err.message.includes('ASTER 账户「main」的 API 钱包') && !err.message.includes(KEY_OTHER.slice(2)),
  );
  assert.deepEqual(asked, [USER_OTHER.toLowerCase(), SIGNER_OTHER.toLowerCase()]);
  asked.length = 0;
  parseAsterWickSetup({ asterUser: USER_A, asterPrivateKey: KEY_A, binanceSource: 'oil' }, named);
  assert.deepEqual(asked, [], '没有冲突时不询问归属');

  // Oil unavailable rejected with 409
  assert.throws(
    () => parseAsterWickSetup({ asterUser: USER_A, asterPrivateKey: KEY_A, binanceSource: 'oil' }, { otherAddresses: [] }),
    (err: unknown) => err instanceof ContractError && err.status === 409 && err.code === 'oil_binance_unavailable',
  );

  // Dedicated colliding with oil accountId OR oil apiKey rejected (never leaks apiKey)
  assert.throws(
    () => parseAsterWickSetup({
      asterUser: USER_A, asterPrivateKey: KEY_A, binanceSource: 'dedicated',
      binanceAccountId: OIL_BINDING.accountId, binanceAccountMode: 'portfolio-margin',
      binanceApiKey: DED_API_KEY, binanceApiSecret: DED_API_SECRET,
    }, conflicts),
    (err: unknown) => err instanceof ContractError && err.code === 'shared_binance_account',
  );
  assert.throws(
    () => parseAsterWickSetup({
      asterUser: USER_A, asterPrivateKey: KEY_A, binanceSource: 'dedicated',
      binanceAccountId: '20009999', binanceAccountMode: 'standard',
      binanceApiKey: OIL_API_KEY, binanceApiSecret: DED_API_SECRET,
    }, conflicts),
    (err: unknown) => err instanceof ContractError && err.code === 'shared_binance_key' && !err.message.includes(OIL_API_KEY),
  );

  // Reconfigure requires confirm === existingAsterUser
  assert.throws(
    () => parseAsterWickSetup({ asterUser: USER_B, asterPrivateKey: KEY_B, binanceSource: 'oil' }, conflicts, { existingAsterUser: USER_A }),
    (err: unknown) => err instanceof ContractError && err.status === 409 && err.code === 'exists',
  );
  const replaced = parseAsterWickSetup(
    { asterUser: USER_B, asterPrivateKey: KEY_B, binanceSource: 'oil', confirm: USER_A },
    conflicts,
    { existingAsterUser: USER_A },
  );
  assert.equal(replaced.aster.user, USER_B);
});

// ---- 3. Full manager hot lifecycle + locks + dynamic oilSwitchBlockers + TradeRequest + zero leak --

test('常驻管理器完整热启停周期：未配置 -> 页面激活 -> 运行中拒改/拒删 -> 停止热换绑 -> 移除，并验证动态油开关拦截与零泄密', async () => {
  const dir = tempDir();
  const store = openStore(join(dir, 'exec.sqlite'));
  const { binance } = createSimulatedVenues(Date.now);
  const logs: string[] = [];
  const alerts: { cat: string; text: string }[] = [];
  const activeLocks = new Set<string>();
  const fakeLocks = async (items: readonly { venue: string; accountId: string }[]) => {
    const keys = items.map(i => `${i.venue}:${i.accountId.toLowerCase()}`);
    for (const k of keys) if (activeLocks.has(k)) throw new Error(`账户锁冲突 ${k}`);
    for (const k of keys) activeLocks.add(k);
    return { release: () => { for (const k of keys) activeLocks.delete(k); } };
  };

  const client = new AsterClient({ budget: new RequestBudget({ limitPerMinute: 1200, adlReserve: 200 }) });
  const mgr = openAsterWick({
    oilBinanceBinding: OIL_BINDING,
    oilBinanceCredentials: { apiKey: OIL_API_KEY, apiSecret: OIL_API_SECRET },
    otherAddresses: () => [USER_OTHER, SIGNER_OTHER],
    asterClient: client,
    executorDb: store.db,
  }, dir, {
    locks: fakeLocks as never,
    createAster: () => createStubAster(),
    createBinance: () => binance,
    fetchImpl: (async () => new Response('[]', { status: 200 })) as typeof fetch,
  }, {
    log: line => logs.push(line),
    notify: (cat, text) => alerts.push({ cat, text }),
  });

  const { ctx, stop } = makeFakeRunContext();
  const loopPromise = mgr.loop(ctx);

  try {
    // Initially unconfigured: no sqlite, no locks, no oil blocker
    const initState = mgr.views.state() as { setup: AsterWickSetupView };
    assert.equal(initState.setup.stage, 'none');
    assert.equal(initState.setup.managed, false);
    assert.equal(initState.setup.oilBinanceAvailable, true);
    assert.equal(mgr.usesOilBinance(), false);
    assert.deepEqual(mgr.oilSwitchBlockers(), []);
    assert.equal(activeLocks.size, 0);
    assert.equal(existsSync(join(dir, 'aster-wick.sqlite')), false);
    assert.throws(() => mgr.views.universe(), (err: unknown) => err instanceof ContractError && err.status === 503);

    // Hot setup via page (oil reuse)
    await mgr.views.setup({
      asterAccountName: 'wick-1',
      asterUser: USER_A,
      asterPrivateKey: KEY_A,
      binanceSource: 'oil',
    });
    await waitFor(() => mgr.engine() !== null && (mgr.views.state() as { setup: AsterWickSetupView }).setup.stage === 'ready');

    assert.equal(mgr.usesOilBinance(), true);
    assert.ok(mgr.oilSwitchBlockers().length > 0, '激活 oil 复用后应立即阻塞关闭 oil');
    assert.ok(activeLocks.has(`aster:${USER_A}`), '激活后应持有 Aster 账户锁');

    // Start shadow session -> busy blocks setup & reset
    const reqStart = '11111111-1111-4111-8111-111111111111';
    const started = await mgr.views.start({ requestId: reqStart, mode: 'shadow' }, 'sess-1') as { sessionId: string; status: string };
    assert.equal(started.status, 'shadow');

    // Dynamic TradeRequestStatusReader works immediately after page setup
    const reader = asterWickTradeRequests(mgr.views);
    const res = await reader.read({ domain: 'aster-wick', operation: 'start', requestId: reqStart }, { subject: 'sess-1', signal: new AbortController().signal });
    assert.equal(res.state, 'accepted');

    // While running shadow, reconfigure and reset MUST be refused (409 busy)
    await assert.rejects(
      () => mgr.views.reset({ confirm: USER_A }),
      (err: unknown) => err instanceof ContractError && err.status === 409 && err.code === 'busy',
    );
    await assert.rejects(
      () => mgr.views.setup({ asterUser: USER_B, asterPrivateKey: KEY_B, binanceSource: 'oil', confirm: USER_A }),
      (err: unknown) => err instanceof ContractError && err.status === 409 && err.code === 'busy',
    );

    // Stop shadow session -> can hot-reconfigure to dedicated Binance
    await mgr.views.stop({ requestId: '22222222-2222-4222-8222-222222222222', expectedSessionId: started.sessionId }, 'sess-1');

    // If target account is already locked by another process, setup fails with 409 account_locked and restores Account A
    activeLocks.add(`aster:${USER_B}`);
    await assert.rejects(
      () => mgr.views.setup({
        asterUser: USER_B, asterPrivateKey: KEY_B, binanceSource: 'dedicated',
        binanceAccountId: '20009999', binanceAccountMode: 'standard',
        binanceApiKey: DED_API_KEY, binanceApiSecret: DED_API_SECRET,
        confirm: USER_A,
      }),
      (err: unknown) => err instanceof ContractError && err.status === 409 && err.code === 'account_locked',
    );
    activeLocks.delete(`aster:${USER_B}`);
    await waitFor(() => mgr.engine() !== null && (mgr.views.state() as { setup: AsterWickSetupView }).setup.asterUser === USER_A);

    // Now succeed hot-reconfiguring to Account B (dedicated Binance)
    await mgr.views.setup({
      asterAccountName: 'wick-2',
      asterUser: USER_B,
      asterPrivateKey: KEY_B,
      binanceSource: 'dedicated',
      binanceAccountId: '20009999',
      binanceAccountMode: 'standard',
      binanceApiKey: DED_API_KEY,
      binanceApiSecret: DED_API_SECRET,
      confirm: USER_A,
    });
    await waitFor(() => mgr.engine() !== null && (mgr.views.state() as { setup: AsterWickSetupView }).setup.asterUser === USER_B);

    assert.equal(mgr.usesOilBinance(), false);
    assert.deepEqual(mgr.oilSwitchBlockers(), []);
    assert.equal(activeLocks.has(`aster:${USER_A}`), false, '旧 Aster 锁已释放');
    assert.equal(activeLocks.has(`aster:${USER_B}`), true, '新 Aster 锁已持有');
    assert.equal(activeLocks.has('binance:20009999'), true, '独立 Binance 锁已持有');

    // Verify ZERO secret leakage across stateView, logs, notifications, and SQLite wick_commands
    const stateJson = JSON.stringify(mgr.views.state());
    const allLogs = logs.join('\n') + '\n' + alerts.map(a => a.text).join('\n');
    for (const secret of [KEY_A.slice(2), KEY_B.slice(2), OIL_API_KEY, OIL_API_SECRET, DED_API_KEY, DED_API_SECRET]) {
      assert.equal(stateJson.includes(secret), false, 'state 不得泄露密钥');
      assert.equal(allLogs.includes(secret), false, '日志与飞书告警不得泄露密钥');
    }
    const dbCheck = new DatabaseSync(join(dir, 'aster-wick.sqlite'), { readOnly: true });
    try {
      const cmds = dbCheck.prepare('SELECT response_json FROM wick_commands').all() as { response_json: string }[];
      const cmdBlob = cmds.map(c => c.response_json).join('\n');
      for (const secret of [KEY_A.slice(2), KEY_B.slice(2), DED_API_KEY, DED_API_SECRET]) {
        assert.equal(cmdBlob.includes(secret), false, 'wick_commands 不得存密钥');
      }
    } finally {
      dbCheck.close();
    }

    // Wrong confirm rejected on reset, right confirm deletes file & releases locks
    await assert.rejects(
      () => mgr.views.reset({ confirm: USER_A }),
      (err: unknown) => err instanceof ContractError && err.status === 400 && err.code === 'confirm_required',
    );
    await mgr.views.reset({ confirm: USER_B });
    const afterReset = mgr.views.state() as { setup: AsterWickSetupView };
    assert.equal(afterReset.setup.stage, 'none');
    assert.equal(existsSync(join(dir, CREDENTIALS_FILE)), false);
    assert.equal(activeLocks.size, 0);
  } finally {
    stop();
    await mgr.drain();
    await loopPromise;
    store.close();
    cleanDir(dir);
  }
});

// ---- 4. Managed precedence + startup conflict degradation ------------------------------------------

test('config.json 托管优先且页面只读；启动期磁盘凭据冲突降级为未生效且可一键清除', async () => {
  const dir = tempDir();
  const store = openStore(join(dir, 'exec.sqlite'));
  const { binance } = createSimulatedVenues(Date.now);
  const client = new AsterClient({ budget: new RequestBudget({ limitPerMinute: 1200, adlReserve: 200 }) });

  try {
    // Write a page file on disk first
    writeCredentials(dir, {
      version: 1,
      asterAccountName: 'page-wick',
      aster: { user: USER_B, signer: SIGNER_B, privateKey: KEY_B },
      binanceSource: 'oil',
      updatedAt: 1000,
    });

    // 4a. Managed mode ignores disk file and returns 409 managed on setup/reset
    const managedMgr = openAsterWick({
      config: { asterAccount: 'cfg-wick', binanceSource: 'oil' },
      asterCredentials: { user: USER_A, signer: SIGNER_A, privateKey: KEY_A },
      oilBinanceBinding: OIL_BINDING,
      oilBinanceCredentials: { apiKey: OIL_API_KEY, apiSecret: OIL_API_SECRET },
      otherAddresses: () => [],
      asterClient: client,
      executorDb: store.db,
    }, dir, {
      locks: async () => ({ release() {} }),
      createAster: () => createStubAster(),
      createBinance: () => binance,
    }, { log: () => undefined, notify: () => undefined });

    const mState = managedMgr.views.state() as { setup: AsterWickSetupView };
    assert.equal(mState.setup.managed, true);
    assert.equal(mState.setup.asterUser, USER_A, '应采用 config.json 托管账户而非磁盘页面文件');
    assert.equal(mState.setup.canManage, false);
    await assert.rejects(
      () => managedMgr.views.setup({ asterUser: USER_B, asterPrivateKey: KEY_B, binanceSource: 'oil' }),
      (err: unknown) => err instanceof ContractError && err.status === 409 && err.code === 'managed',
    );
    await assert.rejects(
      () => managedMgr.views.reset({ confirm: USER_A }),
      (err: unknown) => err instanceof ContractError && err.status === 409 && err.code === 'managed',
    );
    assert.equal(existsSync(join(dir, CREDENTIALS_FILE)), true, '托管模式不删除原磁盘文件');

    // 4b. Startup conflict (page file's user now conflicts with newly added transferPair account)
    const conflictMgr = openAsterWick({
      oilBinanceBinding: OIL_BINDING,
      oilBinanceCredentials: { apiKey: OIL_API_KEY, apiSecret: OIL_API_SECRET },
      otherAddresses: () => [USER_B],
      asterClient: client,
      executorDb: store.db,
    }, dir, {
      locks: async () => ({ release() {} }),
      createAster: () => createStubAster(),
      createBinance: () => binance,
    }, { log: () => undefined, notify: () => undefined });

    const cState = conflictMgr.views.state() as { setup: AsterWickSetupView };
    assert.equal(cState.setup.stage, 'none');
    assert.equal(cState.setup.storedFileOnDisk, true);
    assert.match(cState.setup.error ?? '', /接针不能与它共用同一个账户/);

    // Clear broken/conflicted file via confirm: 'clear'
    await conflictMgr.views.reset({ confirm: 'clear' });
    const cleared = conflictMgr.views.state() as { setup: AsterWickSetupView };
    assert.equal(cleared.setup.storedFileOnDisk, false);
    assert.equal(cleared.setup.error, null);
    assert.equal(existsSync(join(dir, CREDENTIALS_FILE)), false);
  } finally {
    store.close();
    cleanDir(dir);
  }
});

// ---- 5. Halted exit + cross-account unsettled DB guard + L207 deleted file check -------------------

test('R3 边界：空仓 halted 允许移除防卡死、有 attention 拒绝移除；跨账户未结清库拦截；L207 删文件后拒启新会话', async () => {
  const dir = tempDir();
  const store = openStore(join(dir, 'exec.sqlite'));
  const { binance } = createSimulatedVenues(Date.now);
  binance.openAccount(OIL_BINDING.accountId, { BTCUSDT: 'one-way', ALGOUSDT: 'one-way' });
  const client = new AsterClient({ budget: new RequestBudget({ limitPerMinute: 1200, adlReserve: 200 }) });

  const makeMgr = () => openAsterWick({
    oilBinanceBinding: OIL_BINDING,
    oilBinanceCredentials: { apiKey: OIL_API_KEY, apiSecret: OIL_API_SECRET },
    otherAddresses: () => [],
    asterClient: client,
    executorDb: store.db,
  }, dir, {
    locks: async () => ({ release() {} }),
    createAster: () => createStubAster(),
    createBinance: () => binance,
    fetchImpl: (async () => new Response('[]', { status: 200 })) as typeof fetch,
  }, { log: () => undefined, notify: () => undefined });

  const mgr = makeMgr();
  const { ctx, stop } = makeFakeRunContext();
  const loopPromise = mgr.loop(ctx);

  try {
    await mgr.views.setup({ asterUser: USER_A, asterPrivateKey: KEY_A, binanceSource: 'oil' });
    await waitFor(() => mgr.engine() !== null);

    // L207: remove credentials file on disk directly -> setupView surfaces revoked state, start() refuses without rewriting
    rmSync(join(dir, CREDENTIALS_FILE), { force: true });
    const afterDelView = (mgr.views.state() as { setup: AsterWickSetupView }).setup;
    assert.equal(afterDelView.storedFileOnDisk, false, 'L207：删文件后 setupView 实时反映 storedFileOnDisk=false');
    assert.match(afterDelView.error ?? '', /已被删除|改写|权限异常/);
    await assert.rejects(
      () => mgr.views.start({ requestId: '33333333-3333-4333-8333-333333333333', mode: 'shadow' }, 'sess-1'),
      (err: unknown) => err instanceof ContractError && err.status === 409 && err.code === 'credentials_missing',
    );
    assert.equal(existsSync(join(dir, CREDENTIALS_FILE)), false, 'L207：拒启后不得回写已删除的凭据文件');

    // Re-authenticate cleanly via reset + setup, then test L207 0-byte 600 truncation AND runtime stepOnce halt!
    await mgr.views.reset({ confirm: USER_A });
    await mgr.views.setup({ asterUser: USER_A, asterPrivateKey: KEY_A, binanceSource: 'oil' });
    await waitFor(() => mgr.engine() !== null);

    // 0-byte truncation (still mode 600) must also be caught by fingerprint check
    writeFileSync(join(dir, CREDENTIALS_FILE), '', { mode: 0o600 });
    await assert.rejects(
      () => mgr.views.start({ requestId: '33333333-3333-4333-8333-333333333334', mode: 'shadow' }, 'sess-1'),
      (err: unknown) => err instanceof ContractError && err.status === 409 && err.code === 'credentials_missing',
    );

    // Re-authenticate cleanly, pause with an open live position, then delete file -> stepOnce MUST halt without unwinding,
    // and manual forceUnwindPosition MUST also reject with 409 credentials_missing!
    let unwindOrderCalls = 0;
    let postHaltSignedCalls = 0;
    let countSignedAfterHalt = false;
    const trackingMgr = openAsterWick({
      oilBinanceBinding: OIL_BINDING,
      oilBinanceCredentials: { apiKey: OIL_API_KEY, apiSecret: OIL_API_SECRET },
      otherAddresses: () => [],
      asterClient: client,
      executorDb: store.db,
    }, dir, {
      locks: async () => ({ release() {} }),
      createAster: () => {
        const stub = createStubAster();
        return {
          ...stub,
          async placeLimit(acc, req, opts) { unwindOrderCalls++; return stub.placeLimit(acc, req, opts); },
          async placeMarket(acc, req, opts) { unwindOrderCalls++; return stub.placeMarket(acc, req, opts); },
          async accountBalance(acc, opts) { if (countSignedAfterHalt) postHaltSignedCalls++; return stub.accountBalance(acc, opts); },
          async allOpenOrdersDetailed(acc, opts) { if (countSignedAfterHalt) postHaltSignedCalls++; return stub.allOpenOrdersDetailed(acc, opts); },
        };
      },
      createBinance: () => binance,
      fetchImpl: (async () => new Response('[]', { status: 200 })) as typeof fetch,
    }, { log: () => undefined, notify: () => undefined });
    const pausedLoop = makeFakeRunContext();
    const pausedLoopDone = trackingMgr.loop(pausedLoop.ctx);
    try {
      await mgr.views.reset({ confirm: USER_A });
      await trackingMgr.views.setup({ asterUser: USER_A, asterPrivateKey: KEY_A, binanceSource: 'oil' });
      await waitFor(() => trackingMgr.engine() !== null);
      const liveStart = await trackingMgr.views.start({ requestId: '44444444-4444-4444-8444-444444444445', mode: 'live', confirmLive: true }, 'sess-1') as { sessionId: string };
      await trackingMgr.views.pause({ requestId: '44444444-4444-4444-8444-444444444446', expectedSessionId: liveStart.sessionId }, 'sess-1');
      const posId = '66666666-6666-4666-8666-666666666665';
      // Seed an overdue hedged live position so unwinder.tick() WOULD immediately unwind if L207 were skipped
      trackingMgr.engine()!.store.upsertPosition({
        id: posId, mode: 'live', symbol: 'ALGOUSDT', direction: 'short_aster', status: 'hedged',
        asterQty: '100', asterAvgPrice: '0.2', asterClosedQty: '0', asterCloseAvgPrice: null,
        binanceQty: '100', binanceAvgPrice: '0.198', binanceClosedQty: '0', binanceCloseAvgPrice: null,
        residualQty: '0', entrySpreadBps: 100, exitSpreadBps: null, realizedPnlUsd: null, feesUsd: null, netPnlUsd: null,
        openedAt: Date.now() - 3_600_000, hedgedAt: Date.now() - 3_599_000, unwindingAt: null, closedAt: null, attentionReason: null, updatedAt: Date.now(),
      });
      rmSync(join(dir, CREDENTIALS_FILE), { force: true });
      await waitFor(() => (trackingMgr.views.state() as { setup: AsterWickSetupView }).setup.engineHalted === true);
      assert.equal(unwindOrderCalls, 0, 'paused 态删文件后不得用已吊销凭据发实盘平仓单');
      // Verify Tick 2+ while halted with revoked file makes ZERO signed balance/reconcile calls
      countSignedAfterHalt = true;
      await new Promise(resolve => setTimeout(resolve, 1_250));
      assert.equal(postHaltSignedCalls, 0, 'L207：凭据吊销进入 halted 后，后续节拍不得继续发起签名查询');
      await assert.rejects(
        () => trackingMgr.views.forceUnwindPosition({ requestId: '44444444-4444-4444-8444-444444444447', positionId: posId, expectedSessionId: liveStart.sessionId }, 'sess-1'),
        (err: unknown) => err instanceof ContractError && err.status === 409 && err.code === 'credentials_missing',
      );
      // Close seeded position so subsequent mgr tests start clean
      trackingMgr.engine()!.store.upsertPosition({
        id: posId, mode: 'live', symbol: 'ALGOUSDT', direction: 'short_aster', status: 'closed',
        asterQty: '100', asterAvgPrice: '0.2', asterClosedQty: '100', asterCloseAvgPrice: '0.2',
        binanceQty: '100', binanceAvgPrice: '0.198', binanceClosedQty: '100', binanceCloseAvgPrice: '0.198',
        residualQty: '0', entrySpreadBps: 100, exitSpreadBps: 0, realizedPnlUsd: '0', feesUsd: '0', netPnlUsd: '0',
        openedAt: Date.now() - 3_600_000, hedgedAt: Date.now() - 3_599_000, unwindingAt: null, closedAt: Date.now(), attentionReason: null, updatedAt: Date.now(),
      });
    } finally {
      pausedLoop.stop();
      await trackingMgr.drain();
      await pausedLoopDone;
    }

    // Re-authenticate cleanly, start shadow, then delete file while running -> stepOnce halts engine!
    await mgr.views.setup({ asterUser: USER_A, asterPrivateKey: KEY_A, binanceSource: 'oil' });
    await waitFor(() => mgr.engine() !== null);
    const started = await mgr.views.start({ requestId: '44444444-4444-4444-8444-444444444444', mode: 'shadow' }, 'sess-1') as { sessionId: string };
    rmSync(join(dir, CREDENTIALS_FILE), { force: true });
    await waitFor(() => (mgr.views.state() as { setup: AsterWickSetupView }).setup.engineHalted === true);

    // Insert an attention position -> reset MUST be refused
    mgr.engine()!.store.upsertPosition({
      id: '66666666-6666-4666-8666-666666666666', mode: 'live', symbol: 'ALGOUSDT', direction: 'short_aster', status: 'attention',
      asterQty: '100', asterAvgPrice: '0.2', asterClosedQty: '0', asterCloseAvgPrice: null,
      binanceQty: '0', binanceAvgPrice: '0', binanceClosedQty: '0', binanceCloseAvgPrice: null,
      residualQty: '100', entrySpreadBps: 100, exitSpreadBps: null, realizedPnlUsd: null, feesUsd: null, netPnlUsd: null,
      openedAt: Date.now(), hedgedAt: null, unwindingAt: null, closedAt: null, attentionReason: '对冲超时', updatedAt: Date.now(),
    });
    await assert.rejects(
      () => mgr.views.reset({ confirm: USER_A }),
      (err: unknown) => err instanceof ContractError && err.status === 409 && err.code === 'busy',
    );

    // Dismiss attention position -> now halted with zero exposure -> reset MUST succeed (prevents halt deadlock)
    await mgr.views.dismissPosition({
      requestId: '77777777-7777-4777-8777-777777777777',
      positionId: '66666666-6666-4666-8666-666666666666',
      note: '已手工平仓核实',
    }, 'sess-1');
    await mgr.views.reset({ confirm: USER_A });
    assert.equal((mgr.views.state() as { setup: AsterWickSetupView }).setup.stage, 'none');
    assert.ok(started.sessionId);

    // Cross-account unsettled DB guard (P0-1 Fail-Closed):
    // 1. Seed unsettled live position under Account A, REMOVE aster-wick-account.json -> MUST reject ANY account (Fail-Closed!)
    const wickStore = openWickStore(dir);
    try {
      wickStore.upsertPosition({
        id: '88888888-8888-4888-8888-888888888888', mode: 'live', symbol: 'PENGUUSDT', direction: 'long_aster', status: 'hedged',
        asterQty: '500', asterAvgPrice: '0.01', asterClosedQty: '0', asterCloseAvgPrice: null,
        binanceQty: '500', binanceAvgPrice: '0.0101', binanceClosedQty: '0', binanceCloseAvgPrice: null,
        residualQty: '0', entrySpreadBps: 100, exitSpreadBps: null, realizedPnlUsd: null, feesUsd: null, netPnlUsd: null,
        openedAt: Date.now(), hedgedAt: Date.now(), unwindingAt: null, closedAt: null, attentionReason: null, updatedAt: Date.now(),
      });
    } finally {
      wickStore.close();
    }
    rmSync(join(dir, LAST_ACCOUNT_FILE), { force: true });
    assert.equal(inspectUnsettledWickDb(dir).unsettled, true);
    await assert.rejects(
      () => mgr.views.setup({ asterUser: USER_B, asterPrivateKey: KEY_B, binanceSource: 'oil' }),
      (err: unknown) => err instanceof ContractError && err.status === 409 && err.code === 'unsettled_db_account_mismatch',
      '缺少 aster-wick-account.json 且有未结清库时必须 Fail-Closed 拒绝',
    );

    // 2. With aster-wick-account.json = Account A: Account B blocked, Account A allowed
    writeLastAccount(dir, { asterUser: USER_A, binanceAccountId: OIL_BINDING.accountId });
    assert.equal(existsSync(join(dir, LAST_ACCOUNT_FILE)), true);
    await assert.rejects(
      () => mgr.views.setup({ asterUser: USER_B, asterPrivateKey: KEY_B, binanceSource: 'oil' }),
      (err: unknown) => err instanceof ContractError && err.status === 409 && err.code === 'unsettled_db_account_mismatch',
    );
    // 3. Even if aster-wick.sqlite is unreadable, Account B is blocked while same Account A is NOT locked out
    const dbPath = join(dir, 'aster-wick.sqlite');
    const savedDb = existsSync(dbPath) ? (await import('node:fs')).readFileSync(dbPath) : null;
    writeFileSync(dbPath, 'not-a-valid-sqlite-file');
    assert.equal(inspectUnsettledWickDb(dir).unreadable, true);
    await assert.rejects(
      () => mgr.views.setup({ asterUser: USER_B, asterPrivateKey: KEY_B, binanceSource: 'oil' }),
      (err: unknown) => err instanceof ContractError && err.status === 409 && err.code === 'unsettled_db_account_mismatch',
    );
    if (savedDb) writeFileSync(dbPath, savedDb);
    // Re-entering SAME Account A succeeds to permit recovery
    await mgr.views.setup({ asterUser: USER_A, asterPrivateKey: KEY_A, binanceSource: 'oil' });
    await waitFor(() => mgr.engine() !== null);
  } finally {
    stop();
    await mgr.drain();
    await loopPromise;
    store.close();
    cleanDir(dir);
  }
});

test('独立复核：页面换绑与托管重启都拒绝重放旧账户已终态但未记账的原单', async () => {
  const dir = tempDir();
  const db = openStore(join(dir, 'exec.sqlite'));
  const ledger = openWickStore(dir, Date.now, { asterUser: USER_A, binanceAccountId: OIL_BINDING.accountId, binanceSource: 'oil' });
  ledger.upsertOrder({ clientOrderId: 'wk-c-old-account', exchangeOrderId: '1234', mode: 'live', role: 'catch',
    symbol: 'BTCUSDT', side: 'buy', tier: 1, price: '99', qty: '1', filledQty: '1', avgPrice: '100', accountedQty: '0',
    anchorPrice: '100', targetBps: 50, status: 'filled', positionId: null, createdAt: 10, updatedAt: 20, closedAt: 20 });
  ledger.close();
  writeLastAccount(dir, { asterUser: USER_A, binanceAccountId: OIL_BINDING.accountId, binanceSource: 'oil' });
  const source = { asterClient: new AsterClient({ budget: new RequestBudget({ limitPerMinute: 1200, adlReserve: 200 }) }),
    executorDb: db.db, oilBinanceBinding: OIL_BINDING, oilBinanceCredentials: { apiKey: OIL_API_KEY, apiSecret: OIL_API_SECRET }, otherAddresses: () => [] };
  const { binance } = createSimulatedVenues(Date.now);
  let lookups = 0, subscriptions = 0, sends = 0;
  const place = binance.place.bind(binance);
  binance.place = (...args) => { sends++; return place(...args); };
  const options = { locks: async () => ({ release() {} }), createBinance: () => binance,
    createAster: () => ({ ...createStubAster(), allOpenOrdersDetailed: async () => { lookups++; return []; },
      subscribePrefixedOrders: () => { subscriptions++; return () => {}; } }) };
  const hooks = { log: () => undefined, notify: () => undefined };
  const page = openAsterWick(source, dir, options, hooks);
  const managed = openAsterWick({ ...source, config: { asterAccount: 'managed', binanceSource: 'oil' },
    asterCredentials: { user: USER_B, signer: SIGNER_B, privateKey: KEY_B } }, dir, options, hooks);
  const runner = makeFakeRunContext();
  const loop = managed.loop(runner.ctx);
  try {
    await assert.rejects(() => page.views.setup({ asterUser: USER_B, asterPrivateKey: KEY_B, binanceSource: 'oil' }),
      (err: unknown) => err instanceof ContractError && err.code === 'unsettled_db_account_mismatch' && /待记账/.test(err.message));
    await waitFor(() => (managed.views.state() as { setup: AsterWickSetupView }).setup.stage === 'error');
    assert.equal(managed.engine(), null);
    assert.deepEqual([lookups, subscriptions, sends], [0,0,0]);
    assert.equal(existsSync(join(dir,CREDENTIALS_FILE)), false);
    const original = openWickStore(dir);
    try { assert.equal(original.getOrder('wk-c-old-account')?.accountedQty,'0'); } finally { original.close(); }
  } finally {
    runner.stop(); await managed.drain(); await loop; await page.drain(); db.close(); cleanDir(dir);
  }
});

// ---- 6. HTTP routes & bidirectional MEV collision & frontend form helpers --------------------------

test('HTTP 路由鉴权、双向 MEV 钱包防撞与前端表单纯函数校验', async () => {
  const dir = tempDir();
  const store = openStore(join(dir, 'exec.sqlite'));
  const { binance } = createSimulatedVenues(Date.now);
  const client = new AsterClient({ budget: new RequestBudget({ limitPerMinute: 1200, adlReserve: 200 }) });

  let wickMgr!: ReturnType<typeof openAsterWick>;
  const mevMgr = openMev(
    { others: () => wickMgr.asterWalletAddresses() },
    dir,
    {},
    { log: () => undefined, notify: () => undefined },
  );
  wickMgr = openAsterWick({
    oilBinanceBinding: OIL_BINDING,
    oilBinanceCredentials: { apiKey: OIL_API_KEY, apiSecret: OIL_API_SECRET },
    otherAddresses: () => {
      const op = mevMgr.operatorAddress();
      return op ? [op] : [];
    },
    asterClient: client,
    executorDb: store.db,
  }, dir, {
    locks: async () => ({ release() {} }),
    createAster: () => createStubAster(),
    createBinance: () => binance,
  }, { log: () => undefined, notify: () => undefined });

  try {
    const http = asterWickHttp(wickMgr.views);
    const call = async (method: 'GET' | 'POST', path: string, body?: unknown, access: 'session' | 'read-token' = 'session'): Promise<ModuleJsonReply> => {
      const route = http.routes.find(r => r.method === method && r.path === path);
      assert.ok(route, `route ${method} ${path} must exist`);
      return await route.handle({
        url: new URL(`http://127.0.0.1${path}`),
        method,
        params: [],
        signal: new AbortController().signal,
        readJson: async () => body ?? {},
        guardReply: () => undefined,
        ...(access === 'session' ? { access: 'session' as const, sessionId: 'sess-1' } : { access: 'read-token' as const }),
      }) as ModuleJsonReply;
    };

    // Unconfigured GET /state returns 200 { setup }, read-token gets 403 on setup/reset
    const st = await call('GET', '/api/aster-wick/state');
    assert.equal(st.status, 200);
    assert.equal((st.body as { setup: AsterWickSetupView }).setup.stage, 'none');
    await assert.rejects(() => call('POST', '/api/aster-wick/setup', {}, 'read-token'), (e: unknown) => e instanceof ContractError && e.status === 403);
    await assert.rejects(() => call('POST', '/api/aster-wick/setup/reset', {}, 'read-token'), (e: unknown) => e instanceof ContractError && e.status === 403);

    // Save asterWick via HTTP -> MEV setup with same KEY_A must be rejected as shared_wallet
    const saved = await call('POST', '/api/aster-wick/setup', { asterUser: USER_A, asterPrivateKey: KEY_A, binanceSource: 'oil' });
    assert.equal(saved.status, 200);
    await assert.rejects(
      () => mevMgr.views.setup({ privateKey: KEY_A, owner: USER_OTHER }),
      (e: unknown) => e instanceof Error && /其他账户上使用/.test(e.message),
    );

    // Frontend pure helpers
    assert.equal(insecurePage({ protocol: 'http:', hostname: '127.0.0.1' }), false);
    assert.equal(insecurePage({ protocol: 'http:', hostname: '100.100.10.2' }), false);
    assert.equal(insecurePage({ protocol: 'http:', hostname: '[fd7a:115c:a1e0::1]' }), false);
    assert.equal(insecurePage({ protocol: 'http:', hostname: 'wick.tail1234.ts.net' }), false);
    assert.equal(insecurePage({ protocol: 'http:', hostname: '10.0.0.5' }), true);
    assert.equal(insecurePage({ protocol: 'https:', hostname: '10.0.0.5' }), false);

    const form = emptySetupForm(true);
    assert.equal(form.binanceSource, 'oil');
    const badKey = asterWickSetupRequest({ ...form, asterUser: USER_A, asterPrivateKey: 'not-a-key-secret-value' });
    assert.equal(badKey.ok, false);
    if (!badKey.ok) assert.equal(badKey.message.includes('not-a-key-secret-value'), false, '前端报错绝不回显私钥');

    const goodReq = asterWickSetupRequest({ ...form, asterUser: USER_A, asterPrivateKey: KEY_A.slice(2) });
    assert.equal(goodReq.ok, true);
    if (goodReq.ok) assert.equal(goodReq.body.asterPrivateKey, KEY_A);

    const dedBad = asterWickSetupRequest({
      ...emptySetupForm(false),
      asterUser: USER_A, asterPrivateKey: KEY_A, binanceSource: 'dedicated',
      binanceAccountId: '20009999', binanceAccountMode: 'standard', binanceApiKey: '', binanceApiSecret: DED_API_SECRET,
    });
    assert.equal(dedBad.ok, false);

    const view = (saved.body as { setup: AsterWickSetupView }).setup;
    assert.equal(isEngineReadyState(saved.body as never), false);
    assert.match(removeCredentialsConfirmText({ ...view, engineHalted: true }), /halted/);
    assert.match(reconfigureConfirmText(view, USER_B, 'dedicated'), /独立 Binance/);
  } finally {
    mevMgr.shutdown();
    await wickMgr.drain();
    store.close();
    cleanDir(dir);
  }
});

test('原生 Aster 与接针保存互斥：两个方向的核验/写盘交错都必有一方拒绝，不留下两份凭据', async () => {
  for (const first of ['native', 'wick'] as const) {
    const dir = tempDir(), store = openStore(join(dir, 'exec.sqlite'));
    const { binance } = createSimulatedVenues(Date.now);
    binance.openAccount(OIL_BINDING.accountId, { BTCUSDT: 'one-way' });
    let verifyStarted!: () => void, releaseVerify!: () => void, lockStarted!: () => void, releaseLock!: () => void;
    const verifying = new Promise<void>(resolve => { verifyStarted = resolve; }), verifyGate = new Promise<void>(resolve => { releaseVerify = resolve; });
    const locking = new Promise<void>(resolve => { lockStarted = resolve; }), lockGate = new Promise<void>(resolve => { releaseLock = resolve; });
    let operation: Promise<unknown> | null = null;
    const native = createAsterAccount({
      dir,
      reserved: () => wick.asterWalletAddresses().map(address => ({ user: address, signer: address })),
      verify: async () => { if (first === 'native') { verifyStarted(); await verifyGate; } },
      log: () => undefined,
    });
    const wick = openAsterWick({
      oilBinanceBinding: OIL_BINDING,
      oilBinanceCredentials: { apiKey: OIL_API_KEY, apiSecret: OIL_API_SECRET },
      otherAddresses: () => native.walletAddresses(),
      asterClient: new AsterClient({ budget: new RequestBudget({ limitPerMinute: 1200, adlReserve: 200 }) }),
      executorDb: store.db,
    }, dir, {
      locks: async () => { if (first === 'wick') { lockStarted(); await lockGate; } return { release() {} }; },
      createAster: () => createStubAster(),
      createBinance: () => binance,
      fetchImpl: (async () => new Response('[]', { status: 200 })) as typeof fetch,
    }, { log: () => undefined, notify: () => undefined });
    try {
      if (first === 'native') {
        operation = native.update({ user: USER_A, signer: SIGNER_A, privateKey: KEY_A });
        await verifying;
        assert.deepEqual(new Set(native.walletAddresses()), new Set([USER_A, SIGNER_A]), '核验期间必须公开原生预占地址');
        await assert.rejects(wick.views.setup({ asterUser: USER_B, asterPrivateKey: KEY_A, binanceSource: 'oil' }),
          (error: unknown) => error instanceof ContractError && error.code === 'shared_signer');
        releaseVerify();
        await operation; operation = null;
        assert.equal(existsSync(join(dir, ASTER_ACCOUNT_FILE)), true);
        assert.equal(credentialsFilePresent(dir), false);
      } else {
        operation = wick.views.setup({ asterUser: USER_A, asterPrivateKey: KEY_A, binanceSource: 'oil' });
        await locking;
        assert.ok(wick.asterWalletAddresses().includes(SIGNER_A), '取锁期间必须公开接针预占地址');
        await assert.rejects(native.update({ user: USER_B, signer: SIGNER_A, privateKey: KEY_A }),
          (error: unknown) => error instanceof ContractError && error.status === 409 && error.code === 'aster_account_reserved');
        releaseLock();
        await operation; operation = null;
        assert.equal(credentialsFilePresent(dir), true);
        assert.equal(existsSync(join(dir, ASTER_ACCOUNT_FILE)), false);
      }
    } finally {
      releaseVerify(); releaseLock();
      if (operation) await operation.catch(() => undefined);
      native.stop();
      await wick.drain();
      store.close();
      cleanDir(dir);
    }
  }
});

// ---- 7. TOCTOU race with MEV, write rollback + lock release, L207 non-resurrection, real HTTP -----

test('P1-2/P2-6 并发与宿主 HTTP 边界：MEV 并发同密钥竞态、写盘失败释放锁、L207 失败不复活、真实 HTTP 401/403/413 与畸形 JSON 零泄密', async () => {
  const dir = tempDir();
  const store = openStore(join(dir, 'exec.sqlite'));
  const { binance, aster, asterTrading } = createSimulatedVenues(Date.now);
  const client = new AsterClient({ budget: new RequestBudget({ limitPerMinute: 1200, adlReserve: 200 }) });

  let wickMgr!: ReturnType<typeof openAsterWick>;
  const mevMgr = openMev(
    { others: () => wickMgr.asterWalletAddresses() },
    dir,
    {},
    { log: () => undefined, notify: () => undefined },
  );

  let releaseLockGate: (() => void) | null = null;
  let lockCount = 0;
  let failNextLock = false;
  const controlledLocks = async () => {
    if (releaseLockGate) {
      await new Promise<void>(resolve => {
        const done = releaseLockGate!;
        releaseLockGate = () => { done(); resolve(); };
      });
    }
    if (failNextLock) {
      failNextLock = false;
      throw new Error('simulated lock failure');
    }
    lockCount += 1;
    return { release: () => { lockCount -= 1; } };
  };

  wickMgr = openAsterWick({
    oilBinanceBinding: OIL_BINDING,
    oilBinanceCredentials: { apiKey: OIL_API_KEY, apiSecret: OIL_API_SECRET },
    otherAddresses: () => {
      const op = mevMgr.operatorAddress();
      return op ? [op] : [];
    },
    asterClient: client,
    executorDb: store.db,
  }, dir, {
    locks: controlledLocks as never,
    createAster: () => createStubAster(),
    createBinance: () => binance,
  }, { log: () => undefined, notify: () => undefined });

  const { ctx, stop } = makeFakeRunContext();
  const loopPromise = wickMgr.loop(ctx);

  const executor = createExecutor({ store, connectors: [binance], transfers: aster, adl: asterTrading, positions: asterTrading });
  const server = createExecutorServer({
    executor,
    accessToken: 'wick-http-token-01',
    session: 'wick-http-session-01',
    moduleHttp: registerModuleHttp([asterWickHttp(wickMgr.views)]),
    log: () => undefined,
  });

  try {
    // 7a. P1-2 TOCTOU race: suspend aster-wick setup() inside acquireLocks(), concurrently call mev.setup(KEY_A) -> blocked!
    let gateHit!: () => void;
    const lockPaused = new Promise<void>(resolve => { gateHit = resolve; });
    releaseLockGate = () => { gateHit(); };
    const setupPromise = wickMgr.views.setup({ asterUser: USER_A, asterPrivateKey: KEY_A, binanceSource: 'oil' });
    await new Promise(resolve => setTimeout(resolve, 15));
    assert.ok(wickMgr.oilSwitchBlockers().length > 0, 'mutating 窗口期 oilSwitchBlockers 必须拦截');
    assert.equal(wickMgr.isStarting(), true, 'mutating 窗口期 isStarting 必须返回 true 以触发 L205 fail-closed');
    await assert.rejects(
      () => mevMgr.views.setup({ privateKey: KEY_A, owner: USER_OTHER }),
      (e: unknown) => e instanceof Error && /其他账户上使用/.test(e.message),
      'TOCTOU：pendingAddresses 必须在 await 之前拦截并发 MEV 同密钥录入',
    );
    const resume = releaseLockGate;
    releaseLockGate = null;
    resume();
    await lockPaused;
    await setupPromise;
    await waitFor(() => wickMgr.engine() !== null);

    // 7b. L207 non-resurrection: delete credentials file, attempt hot-replace whose lock fails -> MUST NOT resurrect Account A!
    rmSync(join(dir, CREDENTIALS_FILE), { force: true });
    failNextLock = true;
    await assert.rejects(
      () => wickMgr.views.setup({ asterUser: USER_B, asterPrivateKey: KEY_B, binanceSource: 'oil', confirm: USER_A }),
      (e: unknown) => e instanceof ContractError && e.status === 409 && e.code === 'account_locked',
    );
    assert.equal((wickMgr.views.state() as { setup: AsterWickSetupView }).setup.stage, 'none', '已删文件回滚绝不能复活旧凭据');
    assert.equal(lockCount, 0, '失败回滚后锁必须完全释放');

    // 7c. writeCredentials storage error rolls back and releases newLock cleanly; reset on directory returns sanitized 500 storage
    mkdirSync(join(dir, CREDENTIALS_FILE));
    await assert.rejects(
      () => wickMgr.views.setup({ asterUser: USER_A, asterPrivateKey: KEY_A, binanceSource: 'oil' }),
      (e: unknown) => e instanceof ContractError && e.status === 500 && e.code === 'storage',
    );
    assert.equal(lockCount, 0, '写盘失败必须释放刚拿到的账户锁');
    await assert.rejects(
      () => wickMgr.views.reset({ confirm: 'clear' }),
      (e: unknown) => e instanceof ContractError && e.status === 500 && e.code === 'storage',
      '目录占位时 reset 须返回脱敏 500 storage',
    );
    rmSync(join(dir, CREDENTIALS_FILE), { recursive: true, force: true });

    // 7d. Real createExecutorServer HTTP boundary checks: 401, 403 CSRF, 413 >16KiB, malformed JSON zero echo
    const port = await new Promise<number>(resolve => {
      server.listen(0, '127.0.0.1', () => resolve((server.address() as { port: number }).port));
    });
    const base = `http://127.0.0.1:${port}`;
    const loginRes = await fetch(`${base}/login?token=wick-http-token-01`, { redirect: 'manual' });
    const cookie = loginRes.headers.get('set-cookie')!.split(';')[0]!;

    assert.equal((await fetch(`${base}/api/aster-wick/setup`, {
      method: 'POST', headers: { 'content-type': 'application/json', 'x-pa-executor': '1' }, body: '{}',
    })).status, 401);
    assert.equal((await fetch(`${base}/api/aster-wick/setup`, {
      method: 'POST', headers: { cookie, 'content-type': 'application/json' }, body: '{}',
    })).status, 403);
    assert.equal((await fetch(`${base}/api/aster-wick/setup/reset`, {
      method: 'POST', headers: { cookie, 'content-type': 'application/json' }, body: '{}',
    })).status, 403);
    const huge = await fetch(`${base}/api/aster-wick/setup`, {
      method: 'POST',
      headers: { cookie, 'content-type': 'application/json', 'x-pa-executor': '1' },
      body: JSON.stringify({ pad: 'a'.repeat(20_000) }),
    });
    assert.equal(huge.status, 413);
    const malformed = await fetch(`${base}/api/aster-wick/setup`, {
      method: 'POST',
      headers: { cookie, 'content-type': 'application/json', 'x-pa-executor': '1' },
      body: `{"asterPrivateKey":"${KEY_A}`,
    });
    const malformedText = await malformed.text();
    assert.equal(malformed.status, 400);
    assert.equal(malformedText.includes(KEY_A.slice(2)), false, '畸形 JSON 报错不得回显私钥');
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()));
    executor.close();
    mevMgr.shutdown();
    stop();
    await wickMgr.drain();
    await loopPromise;
    store.close();
    cleanDir(dir);
  }
});

test('R3 重启恢复与凭据管理集成：重启自动恢复影子、setup 重录/换绑与 reset 移除后清空意图绝不自启、L207 删文件拒恢复', async () => {
  const dir = tempDir();
  const store = openStore(join(dir, 'executor.sqlite'));
  const { binance } = createSimulatedVenues(Date.now);
  const client = new AsterClient({ budget: new RequestBudget({ limitPerMinute: 1200, adlReserve: 200 }) });

  const stubWsFactory = () => {
    const listeners = new Map<string, Set<(ev: unknown) => void>>();
    const t = setTimeout(() => { for (const fn of listeners.get('open') ?? []) fn({}); }, 1);
    t.unref?.();
    return {
      readyState: 1,
      addEventListener(type: string, fn: (ev: unknown) => void) {
        let s = listeners.get(type);
        if (!s) { s = new Set(); listeners.set(type, s); }
        s.add(fn);
      },
      removeEventListener(type: string, fn: (ev: unknown) => void) { listeners.get(type)?.delete(fn); },
      close() { clearTimeout(t); },
    };
  };

  const makeManager = () => openAsterWick({
    oilBinanceBinding: OIL_BINDING,
    oilBinanceCredentials: { apiKey: OIL_API_KEY, apiSecret: OIL_API_SECRET },
    otherAddresses: () => [],
    asterClient: client,
    executorDb: store.db,
  }, dir, {
    locks: async () => ({ release() {} }),
    createAster: () => createStubAster(),
    createBinance: () => binance,
    wsFactory: stubWsFactory,
    fetchImpl: (async () => new Response('{"symbols":[]}', { status: 200 })) as typeof fetch,
  }, {
    log: () => undefined,
    notify: () => undefined,
  });

  try {
    // 1. Setup -> start shadow -> drain -> recreate manager (simulate service restart) -> auto-resumes shadow
    const run1 = makeFakeRunContext();
    const mgr1 = makeManager();
    const lp1 = mgr1.loop(run1.ctx);
    await mgr1.views.setup({ asterUser: USER_A, asterPrivateKey: KEY_A, binanceSource: 'oil' });
    await waitFor(() => mgr1.engine() !== null);
    assert.equal(mgr1.engine()!.stateView().status, 'stopped');
    await mgr1.views.start({ requestId: '90000000-0000-4000-8000-000000000001', mode: 'shadow' }, 'sess-1');
    assert.equal(mgr1.engine()!.stateView().status, 'shadow');
    run1.stop();
    await mgr1.drain();
    await lp1;

    const run2 = makeFakeRunContext();
    const mgr2 = makeManager();
    const lp2 = mgr2.loop(run2.ctx);
    await waitFor(() => mgr2.engine() !== null);
    assert.equal(mgr2.engine()!.stateView().status, 'shadow', '服务重启后应自动恢复影子观测');
    assert.equal(mgr2.engine()!.stateView().recoveryNotice?.kind, 'resumed');

    // 2. Stop -> reset() -> re-setup SAME account -> MUST stay stopped (clearWickRuntimeState cleared intent)
    const curSid = mgr2.engine()!.stateView().sessionId;
    await mgr2.views.stop({ requestId: '90000000-0000-4000-8000-000000000002', expectedSessionId: curSid }, 'sess-2');
    // Manually plant a stale shadow intent right before reset to prove reset() explicitly clears it
    mgr2.engine()!.store.saveRuntimeState({
      desiredStatus: 'shadow', desiredMode: 'shadow',
      asterAccountId: USER_A.toLowerCase(), binanceSource: 'oil', binanceAccountId: OIL_BINDING.accountId,
      pauseReason: null, haltReason: null, lossCooldownUntil: null, updatedAt: Date.now(),
    });
    await mgr2.views.reset({ confirm: USER_A });
    await mgr2.views.setup({ asterUser: USER_A, asterPrivateKey: KEY_A, binanceSource: 'oil' });
    await waitFor(() => mgr2.engine() !== null);
    assert.equal(mgr2.engine()!.stateView().status, 'stopped', 'reset 后重新录入同账户绝不能自动启动');

    // 3. Re-enter credentials via setup() directly while stopped with stale DB intent -> setup() clears intent
    mgr2.engine()!.store.saveRuntimeState({
      desiredStatus: 'running', desiredMode: 'live',
      asterAccountId: USER_A.toLowerCase(), binanceSource: 'oil', binanceAccountId: OIL_BINDING.accountId,
      pauseReason: null, haltReason: null, lossCooldownUntil: null, updatedAt: Date.now(),
    });
    await mgr2.views.setup({ asterUser: USER_B, asterPrivateKey: KEY_B, binanceSource: 'oil', confirm: USER_A });
    await waitFor(() => mgr2.engine()?.stateView().asterAccountId.toLowerCase() === USER_B.toLowerCase());
    assert.equal(mgr2.engine()!.stateView().status, 'stopped', '更换账户后必须保持 stopped');

    // 4. L207: start shadow -> remove credentials file on disk -> running tick halts -> restart with restored creds stays halted
    await mgr2.views.start({ requestId: '90000000-0000-4000-8000-000000000003', mode: 'shadow' }, 'sess-3');
    removeCredentials(dir);
    await waitFor(() => mgr2.engine()!.stateView().status === 'halted');
    run2.stop();
    await mgr2.drain();
    await lp2;

    // Even if credentials file is later put back on disk outside UI, persisted halted blocks auto-resume
    writeCredentials(dir, {
      version: 1,
      asterAccountName: 'wick',
      aster: { user: USER_B, signer: SIGNER_B, privateKey: KEY_B },
      binanceSource: 'oil',
      updatedAt: Date.now(),
    });
    const run3 = makeFakeRunContext();
    const mgr3 = makeManager();
    const lp3 = mgr3.loop(run3.ctx);
    await waitFor(() => mgr3.engine() !== null);
    assert.equal(mgr3.engine()!.stateView().status, 'halted', 'L207 凭据失效停机后重启必须保持 halted');
    run3.stop();
    await mgr3.drain();
    await lp3;

    // 5. setup() failing during acquireLocks rolls back cleanly AND preserves original account's persisted runtime intent
    const stKeep = openWickStore(dir);
    stKeep.saveRuntimeState({
      desiredStatus: 'shadow', desiredMode: 'shadow',
      asterAccountId: USER_B.toLowerCase(), binanceSource: 'oil', binanceAccountId: OIL_BINDING.accountId,
      pauseReason: null, haltReason: null, lossCooldownUntil: null, updatedAt: Date.now(),
    });
    stKeep.close();

    let rejectNextLock = false;
    const run4 = makeFakeRunContext();
    const mgr4 = openAsterWick({
      oilBinanceBinding: OIL_BINDING,
      oilBinanceCredentials: { apiKey: OIL_API_KEY, apiSecret: OIL_API_SECRET },
      otherAddresses: () => [],
      asterClient: client,
      executorDb: store.db,
    }, dir, {
      locks: async () => {
        if (rejectNextLock) { rejectNextLock = false; throw new Error('simulated lock busy'); }
        return { release() {} };
      },
      createAster: () => createStubAster(),
      createBinance: () => binance,
      wsFactory: stubWsFactory,
      fetchImpl: (async () => new Response('{"symbols":[]}', { status: 200 })) as typeof fetch,
    }, {
      log: () => undefined,
      notify: () => undefined,
    });
    const lp4 = mgr4.loop(run4.ctx);
    await waitFor(() => mgr4.engine() !== null);
    assert.equal(mgr4.engine()!.stateView().status, 'shadow');
    await mgr4.views.stop({ requestId: '90000000-0000-4000-8000-000000000004', expectedSessionId: mgr4.engine()!.stateView().sessionId }, 'sess-4');
    // Plant shadow intent to simulate failure before writeCredentials
    mgr4.engine()!.store.saveRuntimeState({
      desiredStatus: 'shadow', desiredMode: 'shadow',
      asterAccountId: USER_B.toLowerCase(), binanceSource: 'oil', binanceAccountId: OIL_BINDING.accountId,
      pauseReason: null, haltReason: null, lossCooldownUntil: null, updatedAt: Date.now(),
    });
    rejectNextLock = true;
    await assert.rejects(
      () => mgr4.views.setup({ asterUser: USER_A, asterPrivateKey: KEY_A, binanceSource: 'oil', confirm: USER_B }),
      (e: unknown) => e instanceof ContractError && e.status === 409 && e.code === 'account_locked',
    );
    await waitFor(() => mgr4.engine() !== null);
    assert.equal(mgr4.engine()!.stateView().status, 'shadow', 'setup() 在写盘前失败回滚时不得破坏原账户持久化运行态');
    run4.stop();
    await mgr4.drain();
    await lp4;
  } finally {
    store.close();
    cleanDir(dir);
  }
});

test('P1-15 AsterWickManager.isStartingOrDegraded 覆盖 starting / mutating / error 降级态（L205 fail-closed）', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'wick-p1-15-'));
  const store = openStore(join(dir, 'service.sqlite'));
  const client = new AsterClient({ budget: new RequestBudget({ limitPerMinute: 1200, adlReserve: 200 }) });
  const { binance } = createSimulatedVenues(Date.now);
  const stubWsFactory = () => {
    const listeners = new Map<string, Set<(ev: unknown) => void>>();
    const t = setTimeout(() => { for (const fn of listeners.get('open') ?? []) fn({}); }, 1);
    t.unref?.();
    return {
      readyState: 1,
      addEventListener(type: string, fn: (ev: unknown) => void) {
        let s = listeners.get(type);
        if (!s) { s = new Set(); listeners.set(type, s); }
        s.add(fn);
      },
      removeEventListener(type: string, fn: (ev: unknown) => void) { listeners.get(type)?.delete(fn); },
      close() { clearTimeout(t); },
    };
  };

  let failBinanceCreate = true;
  let releaseLock!: () => void;
  let holdLock = false;
  const mgr = openAsterWick({
    oilBinanceBinding: OIL_BINDING,
    oilBinanceCredentials: { apiKey: OIL_API_KEY, apiSecret: OIL_API_SECRET },
    otherAddresses: () => [],
    asterClient: client,
    executorDb: store.db,
  }, dir, {
    locks: async () => {
      if (holdLock) {
        holdLock = false;
        await new Promise<void>(resolve => { releaseLock = resolve; });
      }
      return { release() {} };
    },
    createAster: () => createStubAster(),
    createBinance: () => {
      if (failBinanceCreate) throw new Error('simulated binance init failure');
      return binance;
    },
    wsFactory: stubWsFactory,
    fetchImpl: (async () => new Response('{"symbols":[]}', { status: 200 })) as typeof fetch,
  }, { log: () => undefined, notify: () => undefined });

  const { ctx, stop } = makeFakeRunContext();
  const lp = mgr.loop(ctx);
  const peerBusyForApyx = (): ReadonlySet<string> => {
    if (!mgr.usesOilBinance()) return new Set();
    if (mgr.isStartingOrDegraded()) {
      const busy = new Set(mgr.busySymbols());
      busy.add(APYX_HEDGE_SYMBOL);
      return busy;
    }
    return mgr.busySymbols();
  };

  try {
    // 1) 未配置时 isStartingOrDegraded 为 false，不误阻断 Apyx
    assert.equal(mgr.isStartingOrDegraded(), false);
    assert.equal(peerBusyForApyx().has(APYX_HEDGE_SYMBOL), false);

    // 2) mutating 窗口期（setup 卡在 acquireLocks）：isStartingOrDegraded 为 true 且 peerBusy 含 STRCUSDT
    holdLock = true;
    const setupP = mgr.views.setup({ asterUser: USER_A, asterPrivateKey: KEY_A, binanceSource: 'oil' });
    await new Promise(resolve => setTimeout(resolve, 15));
    assert.equal(mgr.usesOilBinance(), true);
    assert.equal(mgr.isStartingOrDegraded(), true);
    assert.equal(peerBusyForApyx().has(APYX_HEDGE_SYMBOL), true);
    releaseLock();
    await setupP;

    // 3) 引擎初始化失败落入 stage === 'error'：isStarting() 已为 false，但 isStartingOrDegraded() 仍为 true（fail-closed）
    await waitFor(() => (mgr.views.state() as { setup: AsterWickSetupView }).setup.stage === 'error');
    assert.equal(mgr.isStarting(), false);
    assert.equal(mgr.isStartingOrDegraded(), true, 'stage === error 时 isStartingOrDegraded 必须保持 true');
    assert.equal(peerBusyForApyx().has(APYX_HEDGE_SYMBOL), true, 'error 降级态下复用 oil Binance 必须 fail-closed 阻断 STRCUSDT');

    // 4) 恢复正常创建引擎并进入 ready 后，isStartingOrDegraded 回到 false
    failBinanceCreate = false;
    await mgr.views.setup({ asterUser: USER_A, asterPrivateKey: KEY_A, binanceSource: 'oil', confirm: USER_A });
    await waitFor(() => mgr.engine() !== null && (mgr.views.state() as { setup: AsterWickSetupView }).setup.stage === 'ready');
    assert.equal(mgr.isStartingOrDegraded(), false);
    assert.equal(peerBusyForApyx().has(APYX_HEDGE_SYMBOL), false);
  } finally {
    stop();
    await mgr.drain();
    await lp;
    store.close();
    cleanDir(dir);
  }
});
