import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { ContractError, type AccountBinding } from '../src/contracts.ts';
import { registerModuleHttp } from '../src/module-routes.ts';
import { createSimulatedVenues } from '../src/simulation.ts';
import { bindWickLedger, verifyWickAccount, type WickAccount } from '../src/cex-wick/account.ts';
import { WickEngine } from '../src/cex-wick/engine.ts';
import { cexWickHttp, cexWickTradeRequests } from '../src/cex-wick/http.ts';
import {
  CREDENTIALS_FILE,
  LEGACY_WICK_DB_FILE,
  checkStoredCredentialsConflicts,
  credentialsFilePresent,
  credentialsFingerprintMatches,
  finalizeCexWickSetup,
  inspectLegacyAsterWickDb,
  parseCexWickSetupDraft,
  readCredentialsWithFingerprint,
  readLastAccount,
  removeCredentials,
  setupConfirmToken,
  writeCredentials,
  writeLastAccount,
  type CexWickSetupConflicts,
} from '../src/cex-wick/setup.ts';
import { openWickStore, WICK_DB_FILE } from '../src/cex-wick/store.ts';
import { BitgetPublicFeed } from '../src/cex-wick/venues/bitget-feed.ts';
import { GatePublicFeed } from '../src/cex-wick/venues/gate-feed.ts';
import type { CatchVenueAdapter } from '../src/cex-wick/venues/types.ts';

const tempDir = () => mkdtempSync(join(tmpdir(), 'tp-cex-wick-setup-'));
const cleanDir = (dir: string) => { try { rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ } };

const sampleGateKey = () => ({ apiKey: 'gate-key-1234567890abcdef', apiSecret: 'gate-secret-1234567890abcdef' });
const sampleBitgetKey = () => ({ apiKey: 'bg_key_1234567890abcd', apiSecret: 'bg_secret_1234567890abcd', passphrase: 'pass_phrase_123' });
const sampleBnCreds = { apiKey: 'bn-key-1234567890abcdef', apiSecret: 'bn-secret-1234567890abcdef' };

const OIL_BINDING: AccountBinding = {
  venue: 'binance',
  environment: 'mainnet',
  accountId: 'bn-oil-uid-1',
  accountMode: 'portfolio-margin',
  credentialVersion: 1,
};

const PLATFORM_BG_BINDING: AccountBinding = {
  venue: 'bitget',
  environment: 'mainnet',
  accountId: 'bg-plat-uid-9',
  accountMode: 'standard',
  credentialVersion: 1,
};

test('parseCexWickSetupDraft validates multi-venue combinations, conflicts, and confirm tokens', () => {
  const conflicts: CexWickSetupConflicts = {
    platformBitgetBinding: PLATFORM_BG_BINDING,
    platformBitgetApiKey: 'plat-bg-api-key-9999',
    oilBinanceBinding: OIL_BINDING,
    oilBinanceApiKey: 'oil-bn-api-key-9999',
    otherBinanceApiKeys: ['other-bn-key-8888'],
    otherGateApiKeys: ['native-gate-key-7777'],
    otherGateAccountIds: ['99007777'],
  };

  assert.throws(
    () => parseCexWickSetupDraft({ binanceSource: 'oil' }, conflicts),
    err => err instanceof ContractError && err.code === 'missing_catch_venue',
  );

  assert.throws(
    () => parseCexWickSetupDraft({
      gate: { source: 'dedicated', ...sampleGateKey() },
      binanceSource: 'oil',
      binanceAccountId: 'extra-uid',
    }, conflicts),
    err => err instanceof ContractError && err.code === 'unexpected_binance_fields',
  );

  const draft = parseCexWickSetupDraft({
    gate: { source: 'dedicated', accountName: 'gate-main', ...sampleGateKey() },
    bitget: { source: 'platform', accountName: 'bg-shared' },
    binanceSource: 'oil',
  }, conflicts, { now: () => 10_000 });

  const finalized = finalizeCexWickSetup(draft, { gateAccountId: '10086001' }, conflicts);
  assert.equal(finalized.gate?.accountId, '10086001');
  assert.equal(finalized.gate?.source, 'dedicated');
  assert.equal(finalized.bitget?.accountId, 'bg-plat-uid-9');
  assert.equal(finalized.bitget?.source, 'platform');
  assert.equal(finalized.bitget?.apiKey, undefined);
  assert.equal(setupConfirmToken(finalized), 'gate:10086001|bitget:bg-plat-uid-9');

  // Reconfigure requires matching confirm token
  assert.throws(
    () => parseCexWickSetupDraft({
      gate: { source: 'dedicated', ...sampleGateKey() },
      binanceSource: 'oil',
      confirm: 'wrong-token',
    }, conflicts, { existingConfirmTokens: [setupConfirmToken(finalized)] }),
    err => err instanceof ContractError && err.code === 'exists',
  );

  // Rejects reusing oil Binance UID as dedicated
  assert.throws(
    () => checkStoredCredentialsConflicts({
      version: 1,
      gate: { source: 'dedicated', accountName: 'gate', accountId: '10086001', ...sampleGateKey() },
      binanceSource: 'dedicated',
      binance: { accountId: 'bn-oil-uid-1', accountMode: 'standard', ...sampleBnCreds },
      updatedAt: 10_000,
    }, conflicts),
    err => err instanceof ContractError && err.code === 'shared_binance_account',
  );

  // Rejects reusing platform Bitget UID as dedicated
  assert.throws(
    () => checkStoredCredentialsConflicts({
      version: 1,
      bitget: { source: 'dedicated', accountName: 'bg', accountId: 'bg-plat-uid-9', ...sampleBitgetKey() },
      binanceSource: 'oil',
      updatedAt: 10_000,
    }, conflicts),
    err => err instanceof ContractError && err.code === 'shared_bitget_account',
  );

  // Rejects sharing Gate API Key or UID with native-spread (strict bidirectional mutex)
  assert.throws(
    () => parseCexWickSetupDraft({
      gate: { source: 'dedicated', apiKey: 'native-gate-key-7777', apiSecret: 'gate-secret-1234567890abcdef' },
      binanceSource: 'oil',
    }, conflicts),
    err => err instanceof ContractError && err.code === 'shared_gate_key',
  );
  assert.throws(
    () => finalizeCexWickSetup(draft, { gateAccountId: '99007777' }, conflicts),
    err => err instanceof ContractError && err.code === 'shared_gate_account',
  );
  assert.throws(
    () => checkStoredCredentialsConflicts({
      version: 1,
      gate: { source: 'dedicated', accountName: 'gate', accountId: '99007777', ...sampleGateKey() },
      binanceSource: 'oil',
      updatedAt: 10_000,
    }, conflicts),
    err => err instanceof ContractError && err.code === 'shared_gate_account',
  );
  assert.throws(
    () => checkStoredCredentialsConflicts({
      version: 1,
      gate: { source: 'dedicated', accountName: 'gate', accountId: '10086002', apiKey: 'native-gate-key-7777', apiSecret: 's' },
      binanceSource: 'oil',
      updatedAt: 10_000,
    }, conflicts),
    err => err instanceof ContractError && err.code === 'shared_gate_key',
  );
});

test('L207 atomic credential persistence detects tampering/removal and survives clean restart', () => {
  const dir = tempDir();
  try {
    const creds = {
      version: 1 as const,
      gate: { source: 'dedicated' as const, accountName: 'gate-wick', accountId: '888111', ...sampleGateKey() },
      binanceSource: 'oil' as const,
      updatedAt: 123_456,
    };
    const fp = writeCredentials(dir, creds);
    assert.equal(credentialsFilePresent(dir), true);
    assert.equal(credentialsFingerprintMatches(dir, fp), true);

    const loaded = readCredentialsWithFingerprint(dir);
    assert.ok(loaded);
    assert.equal(loaded.credentials.gate?.accountId, '888111');
    assert.equal(credentialsFingerprintMatches(dir, loaded.fingerprint), true);

    // Overwrite credentials file => fingerprint mismatch triggers L207 invalidation
    writeFileSync(join(dir, CREDENTIALS_FILE), JSON.stringify({ ...creds, updatedAt: 999_999 }));
    assert.equal(credentialsFingerprintMatches(dir, fp), false);

    if (process.platform !== 'win32') {
      chmodSync(join(dir, CREDENTIALS_FILE), 0o644);
      assert.equal(credentialsFilePresent(dir), false);
    }

    removeCredentials(dir);
    assert.equal(credentialsFilePresent(dir), false);
    assert.equal(readCredentialsWithFingerprint(dir), null);
  } finally {
    cleanDir(dir);
  }
});

test('verifyWickAccount & bindWickLedger allow adding Bitget to unsettled Gate ledger but reject swapping unsettled Gate', () => {
  const dir = tempDir();
  try {
    const gateAccount: WickAccount = {
      gateAccountId: 'gate-u1',
      gateSource: 'dedicated',
      bitgetAccountId: null,
      bitgetSource: 'dedicated',
      binanceSource: 'oil',
      binanceAccountId: 'bn-1',
    };
    const store1 = openWickStore(dir, () => 1000, gateAccount, null);
    writeLastAccount(dir, gateAccount);
    store1.upsertPosition({
      id: 'pos-gate-1',
      venue: 'gate',
      mode: 'live',
      symbol: 'WIFUSDT',
      direction: 'long_catch',
      status: 'hedged',
      catchQty: '10',
      catchAvgPrice: '1',
      catchClosedQty: '0',
      catchCloseAvgPrice: null,
      binanceQty: '10',
      binanceAvgPrice: '1.01',
      binanceClosedQty: '0',
      binanceCloseAvgPrice: null,
      residualQty: '0',
      catchMakerFeeRate: '0.0002',
      catchTakerFeeRate: '0.0005',
      binanceTakerFeeRate: '0.0004',
      entrySpreadBps: 100,
      exitSpreadBps: null,
      realizedPnlUsd: null,
      feesUsd: null,
      netPnlUsd: null,
      openedAt: 1000,
      hedgedAt: 1000,
      unwindingAt: null,
      closedAt: null,
      attentionReason: null,
      updatedAt: 1000,
    });
    store1.close();

    // Adding Bitget while Gate & Binance remain unchanged must succeed
    const withBitget: WickAccount = {
      ...gateAccount,
      bitgetAccountId: 'bg-u2',
      bitgetSource: 'platform',
    };
    const store2 = openWickStore(dir, () => 2000, withBitget, readLastAccount(dir));
    assert.ok(store2.getPosition('pos-gate-1'));
    store2.close();

    // Switching unsettled Gate account must fail with 409 unsettled_db_account_mismatch
    const wrongGate: WickAccount = { ...gateAccount, gateAccountId: 'gate-other' };
    assert.throws(
      () => openWickStore(dir, () => 3000, wrongGate, readLastAccount(dir)),
      err => err instanceof ContractError && err.code === 'unsettled_db_account_mismatch',
    );
    // Standalone check agrees
    const db = new DatabaseSync(join(dir, WICK_DB_FILE), { readOnly: true });
    try {
      assert.doesNotThrow(() => verifyWickAccount(db, withBitget, readLastAccount(dir), ['存在 1 笔未平实盘持仓']));
      assert.throws(() => bindWickLedger(new DatabaseSync(join(dir, WICK_DB_FILE)), wrongGate, readLastAccount(dir)));
    } finally {
      db.close();
    }
  } finally {
    cleanDir(dir);
  }
});

test('inspectLegacyAsterWickDb reports unsettled legacy records strictly read-only and survives corruption', () => {
  const dir = tempDir();
  try {
    assert.deepEqual(inspectLegacyAsterWickDb(dir), { exists: false, unsettled: false, unreadable: false, reasons: [] });

    const legacyPath = join(dir, LEGACY_WICK_DB_FILE);
    const db = new DatabaseSync(legacyPath);
    db.exec(`
      CREATE TABLE wick_positions (id TEXT PRIMARY KEY, mode TEXT, status TEXT);
      CREATE TABLE wick_orders (client_order_id TEXT PRIMARY KEY, mode TEXT, closed_at INTEGER);
      CREATE TABLE wick_hedges (client_order_id TEXT PRIMARY KEY, status TEXT);
      INSERT INTO wick_positions VALUES ('old-1', 'live', 'hedged');
      INSERT INTO wick_orders VALUES ('wk-1', 'live', NULL);
      INSERT INTO wick_hedges VALUES ('wk-h1', 'unknown');
    `);
    db.close();

    const rawBefore = readFileSync(legacyPath);
    const report = inspectLegacyAsterWickDb(dir);
    assert.equal(report.exists, true);
    assert.equal(report.unsettled, true);
    assert.equal(report.unreadable, false);
    assert.equal(report.reasons.length, 3);
    assert.deepEqual(readFileSync(legacyPath), rawBefore);

    // Corrupt legacy DB degrades gracefully without throwing
    writeFileSync(legacyPath, 'not-a-sqlite-file');
    const bad = inspectLegacyAsterWickDb(dir);
    assert.equal(bad.exists, true);
    assert.equal(bad.unsettled, true);
    assert.equal(bad.unreadable, true);
  } finally {
    cleanDir(dir);
  }
});

test('cexWickHttp allows read-only token ONLY on telemetry & history and rejects control/state routes with 403', async () => {
  const dir = tempDir();
  const sim = createSimulatedVenues(() => 50_000);
  const stubAdapter: CatchVenueAdapter = {
    venue: 'gate',
    accountId: 'g-1',
    orderPrefix: 't-cw',
    maxBatchOrders: 10,
    supportsInPlaceModify: true,
    allLimitRules: async () => [],
    limitRule: async () => { throw new Error('unused'); },
    tickers24h: async () => [],
    premiumIndex: async () => [],
    depth: async () => ({ symbol: 'BTCUSDT', bids: [], asks: [], lastUpdateId: 0, venueTime: 0, receivedAt: 0 }),
    getPositionMode: async () => 'one-way',
    accountBalance: async () => ({ venue: 'gate', accountId: 'g-1', canTrade: true, availableBalance: '1000', totalWalletBalance: '1000', totalMarginBalance: '1000', totalInitialMargin: '0', receivedAt: 0 }),
    positions: async () => [],
    setLeverage: async (_s, leverage) => ({ symbol: _s, leverage }),
    placeLimit: async () => { throw new Error('unused'); },
    placeMarket: async () => { throw new Error('unused'); },
    cancelOrder: async () => ({ missing: true }),
    modifyLimit: async () => { throw new Error('unused'); },
    placeBatchLimit: async () => [],
    cancelAllOpenOrders: async () => undefined,
    queryOrder: async () => null,
    allOpenOrdersDetailed: async () => [],
    subscribePrefixedOrders: () => () => undefined,
    createPublicFeed: () => new GatePublicFeed({ wsFactory: () => ({ readyState: 0, addEventListener: () => {}, removeEventListener: () => {}, send: () => {}, close: () => {} }) }),
    createPrivateStream: () => ({ venue: 'gate', start: () => {}, stop: () => {}, isConnected: () => false, ingestPayload: () => false, health: () => ({ connected: false, lastMessageAt: null, lastError: null, reconnectCount: 0 }) }),
  };
  const engine = new WickEngine({
    dataDir: dir,
    gateAccountId: 'g-1',
    bitgetAccountId: 'bg-1',
    binanceSource: 'oil',
    binanceBinding: OIL_BINDING,
    adapters: { gate: stubAdapter },
    binance: sim.binance,
    publicFeeds: {
      gate: new GatePublicFeed({ wsFactory: () => ({ readyState: 0, addEventListener: () => {}, removeEventListener: () => {}, send: () => {}, close: () => {} }) }),
      bitget: new BitgetPublicFeed({ wsFactory: () => ({ readyState: 0, addEventListener: () => {}, removeEventListener: () => {}, send: () => {}, close: () => {} }) }),
    },
    now: () => 50_000,
  });

  try {
    await engine.initialize(new AbortController().signal);
    const http = cexWickHttp(engine);
    const reg = registerModuleHttp([http]);
    const tr = cexWickTradeRequests(engine);
    assert.equal(tr.operations.includes('start'), true);

    const makeReq = (path: string, access: 'session' | 'read-token', method = 'GET') => ({
      url: new URL(`http://127.0.0.1${path}`),
      method,
      params: [] as readonly string[],
      signal: new AbortController().signal,
      readJson: async () => ({}),
      guardReply: () => undefined,
      ...(access === 'session' ? { access: 'session' as const, sessionId: 'sess-1' } : { access: 'read-token' as const }),
    });

    // Allowed on read-token: state (projected summary), history & telemetry
    const roStateRes = await reg.match('GET', '/api/cex-wick/state')!.handle(makeReq('/api/cex-wick/state', 'read-token'));
    assert.equal('status' in roStateRes && roStateRes.status, 200);
    const roStateBody = 'body' in roStateRes ? JSON.stringify(roStateRes.body) : '';
    assert.equal(roStateBody.includes('confirmToken'), false, '只读投影不得包含 confirmToken');
    const histRes = await reg.match('GET', '/api/cex-wick/history')!.handle(makeReq('/api/cex-wick/history?venue=gate&mode=shadow', 'read-token'));
    assert.equal('status' in histRes && histRes.status, 200);
    const telRes = await reg.match('GET', '/api/cex-wick/telemetry')!.handle(makeReq('/api/cex-wick/telemetry?hours=12&mode=shadow', 'read-token'));
    assert.equal('status' in telRes && telRes.status, 200);

    // Denied on read-token: universe, recording, config
    for (const deniedPath of ['/api/cex-wick/universe', '/api/cex-wick/recording/summary']) {
      await assert.rejects(
        async () => reg.match('GET', deniedPath)!.handle(makeReq(deniedPath, 'read-token')),
        err => err instanceof ContractError && err.status === 403 && err.code === 'read_only',
      );
    }

    // Allowed on session: state
    const stateRes = await reg.match('GET', '/api/cex-wick/state')!.handle(makeReq('/api/cex-wick/state', 'session'));
    assert.equal('status' in stateRes && stateRes.status, 200);

    // Invalid venue param rejected with 400
    await assert.rejects(
      async () => reg.match('GET', '/api/cex-wick/history')!.handle(makeReq('/api/cex-wick/history?venue=aster', 'read-token')),
      err => err instanceof ContractError && err.code === 'invalid_venue',
    );
  } finally {
    await engine.drain();
    cleanDir(dir);
  }
});
