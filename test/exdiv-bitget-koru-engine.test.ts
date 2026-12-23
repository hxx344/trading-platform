import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createBitgetKoruEngine } from '../src/exdiv-arb/bitget-koru/engine.ts';
import { openBitgetKoruStore } from '../src/exdiv-arb/bitget-koru/store.ts';
import { BitgetKoruError, EXDIV_BITGET_KORU_ACCOUNTS_FILE, KORU_SYMBOL } from '../src/exdiv-arb/bitget-koru/types.ts';
import { DatabaseSync } from 'node:sqlite';
import { writeFileSync } from 'node:fs';
import { createFakeBitgetKoruHarness } from './helpers/fake-bitget-koru.ts';

function makeTempDir(): string {
  return mkdtempSync(join(tmpdir(), 'bk-engine-test-'));
}

async function execWithPreview(
  engine: ReturnType<typeof createBitgetKoruEngine>,
  action: 'open' | 'close' | 'rebalance' | 'repair',
  params: Record<string, unknown>,
  context: { requestId: string; sessionId?: string },
) {
  const pre = action === 'open'
    ? await engine.previewOpen(params)
    : action === 'close'
      ? await engine.previewClose(params)
      : action === 'rebalance'
        ? await engine.previewRebalance(params)
        : await engine.previewRepair(params);
  const payload = {
    ...params,
    previewId: pre.previewId,
    requestDigest: pre.requestDigest,
    expectedTermsRevision: pre.expectedTermsRevision,
    expectedTermsHash: pre.requiresTermsHash ?? undefined,
  };
  if (action === 'open') return engine.executeOpen(payload, context);
  if (action === 'close') return engine.executeClose(payload, context);
  if (action === 'rebalance') return engine.executeRebalance(payload, context);
  return engine.executeRepair(payload, context);
}

async function setupConfiguredEngine(dir: string, harness: ReturnType<typeof createFakeBitgetKoruHarness>, extraOpts: Record<string, unknown> = {}) {
  const engine = createBitgetKoruEngine({
    dataDir: dir,
    now: harness.now,
    fetch: harness.fetch,
    handoffMinGapMs: 20,
    l039MissWindowMs: 120_000,
    l234WindowMs: 10_000,
    chaseWaitMs: 5,
    maxChaseAttempts: 2,
    ...extraOpts,
  });
  await engine.configureBitgetAccount({
    source: 'dedicated',
    apiKey: 'bg-key-1',
    apiSecret: 'bg-secret-1',
    passphrase: 'bg-passphrase-1',
    label: 'Bitget 测试户',
  }, { requestId: 'req-acc-bg-1', sessionId: 'sess-1' });
  await engine.configureBinanceAccount({
    source: 'dedicated',
    accountMode: 'standard',
    apiKey: 'bn-key-1',
    apiSecret: 'bn-secret-1',
    label: 'Binance 测试户',
  }, { requestId: 'req-acc-bn-1', sessionId: 'sess-1' });
  // 两步保存 + 二次显式确认派息条款
  await engine.saveConfig({
    counterVenue: 'binance',
    hynixRatio: 1.5,
    hynixSplitMode: 'split_50_50',
    totalCapitalUsd: 60_000,
    dividendTerms: {
      inSettlementQueue: true,
      snapshotTimeUtc8: '2026-12-29 05:00',
      basis: 'announced',
      expectedDividendPct: 8,
      confirmed: false,
    },
  }, { requestId: 'req-cfg-1a', sessionId: 'sess-1' });
  await engine.saveConfig({
    dividendTerms: { confirmed: true },
  }, { requestId: 'req-cfg-1b', sessionId: 'sess-1' });
  await engine.refreshMarket({ force: true });
  return engine;
}

test('normal 4-leg Maker open & reduceOnly close settle cleanly and stay idempotent', async () => {
  const dir = makeTempDir();
  const harness = createFakeBitgetKoruHarness();
  const engine = await setupConfiguredEngine(dir, harness);
  try {
    const pre = await engine.previewOpen({ targetKoruUsd: 10_000 });
    assert.equal(pre.ok, true, pre.blockers.join('; '));
    assert.equal(pre.legs.length, 6);
    assert.ok(pre.previewId.startsWith('bgp-'));
    assert.ok(pre.expiresAt > pre.generatedAt);

    const openPayload = {
      targetKoruUsd: 10_000,
      previewId: pre.previewId,
      requestDigest: pre.requestDigest,
      expectedTermsRevision: pre.expectedTermsRevision,
      expectedTermsHash: pre.requiresTermsHash,
    };
    const openRes = await engine.executeOpen(openPayload, { requestId: 'req-open-1', sessionId: 'sess-1' });
    assert.equal(openRes.job.status, 'completed', openRes.job.message ?? '');
    assert.equal(openRes.state.exposure.balanced, true);
    assert.equal(openRes.state.exposure.koruBitgetLongShares, '99.95');
    assert.equal(openRes.state.exposure.koruCounterShortShares, '99.95');

    // Idempotent replay with same requestId & subject returns exact same job
    const replay = await engine.executeOpen(openPayload, { requestId: 'req-open-1', sessionId: 'sess-1' });
    assert.equal(replay.job.id, openRes.job.id);

    // Same requestId with different subject returns null from tradeRequest and 409 on write
    assert.equal(await engine.tradeRequest('bg-open', 'req-open-1', 'sess-other'), null);
    assert.equal(await engine.tradeRequest('bg-open', 'req-open-1', ''), null);
    assert.ok(await engine.tradeRequest('bg-open', 'req-open-1', 'sess-1'));
    await assert.rejects(
      () => engine.executeOpen(openPayload, { requestId: 'req-open-1', sessionId: 'sess-other' }),
      (err: unknown) => err instanceof BitgetKoruError && err.code === 'request_id_conflict',
    );

    // Same requestId with different payload throws 409 request_id_conflict
    await assert.rejects(
      () => engine.executeOpen({ ...openPayload, targetKoruUsd: 5_000 }, { requestId: 'req-open-1', sessionId: 'sess-1' }),
      (err: unknown) => err instanceof BitgetKoruError && err.code === 'request_id_conflict',
    );

    // Close reduceOnly (requires explicit ratio/fullClose/closeKoruUsd)
    await assert.rejects(
      () => engine.previewClose({}),
      (err: unknown) => err instanceof BitgetKoruError && err.code === 'invalid_close_params',
    );
    const closeRes = await execWithPreview(engine, 'close', { fullClose: true }, { requestId: 'req-close-1', sessionId: 'sess-1' });
    assert.equal(closeRes.job.status, 'completed', closeRes.job.message ?? '');
    assert.equal(closeRes.state.exposure.koruBitgetLongShares, '0');
    assert.equal(closeRes.state.exposure.balanced, true);
  } finally {
    engine.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('dividend terms gate blocks unconfirmed/changed terms, and L084 exempts reduceOnly close', async () => {
  const dir = makeTempDir();
  const harness = createFakeBitgetKoruHarness();
  const engine = await setupConfiguredEngine(dir, harness);
  try {
    // Open a position first
    const openRes = await execWithPreview(engine, 'open', { targetKoruUsd: 5_000 }, { requestId: 'req-open-l084', sessionId: 'sess-1' });
    assert.equal(openRes.job.status, 'completed');

    // Editing terms + confirmed:true in SAME request must be rejected
    await assert.rejects(
      () => engine.saveConfig({ dividendTerms: { expectedDividendPct: 9.5, confirmed: true } }, { requestId: 'req-cfg-same-confirm', sessionId: 'sess-1' }),
      (err: unknown) => err instanceof BitgetKoruError && err.code === 'dividend_terms_incomplete',
    );

    // Mutate expectedDividendPct WITHOUT re-confirming -> increments termsRevision & clears confirmed
    const beforeRev = engine.stateView().config.dividendTerms.termsRevision;
    const after = await engine.saveConfig({
      dividendTerms: { expectedDividendPct: 9.5 },
    }, { requestId: 'req-cfg-mutate', sessionId: 'sess-1' });
    assert.equal(after.config.dividendTerms.termsRevision, beforeRev + 1);
    assert.equal(after.config.dividendTerms.confirmed, false);
    assert.equal(after.config.dividendTerms.confirmedTermsHash, null);

    // Make market stale AND unconfirmed terms -> open MUST fail, close MUST still succeed (L084!)
    harness.advance(60_000);
    await assert.rejects(
      () => execWithPreview(engine, 'open', { targetKoruUsd: 5_000 }, { requestId: 'req-open-blocked', sessionId: 'sess-1' }),
      (err: unknown) => err instanceof BitgetKoruError && err.code === 'gate_blocked',
    );

    // Deterministic 409 rejection is persisted as state='rejected'
    const rejRec = await engine.tradeRequest('bg-open', 'req-open-blocked', 'sess-1');
    assert.equal(rejRec?.state, 'rejected');

    const closePre = await engine.previewClose({ ratio: 1 });
    assert.equal(closePre.ok, true);
    assert.equal(closePre.l084Exempt, true);
    const closeRes = await engine.executeClose({
      ratio: 1,
      previewId: closePre.previewId,
      requestDigest: closePre.requestDigest,
    }, { requestId: 'req-close-l084', sessionId: 'sess-1' });
    assert.equal(closeRes.job.status, 'completed');
  } finally {
    engine.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('forbids Bitget short KORU and blocks low -5% lag buffer', async () => {
  const dir = makeTempDir();
  const harness = createFakeBitgetKoruHarness();
  const engine = await setupConfiguredEngine(dir, harness);
  try {
    await assert.rejects(
      () => engine.previewOpen({ bitgetKoruSide: 'sell', targetKoruUsd: 5_000 }),
      (err: unknown) => err instanceof BitgetKoruError && err.code === 'bitget_short_koru_forbidden',
    );

    // Floor checks on config
    await assert.rejects(
      () => engine.saveConfig({ lagDropPct: 4.5 }, { requestId: 'req-bad-lag' }),
      (err: unknown) => err instanceof BitgetKoruError && err.code === 'invalid_lag_drop_pct',
    );
    await assert.rejects(
      () => engine.saveConfig({ minBitgetLagBufferPct: 5.5 }, { requestId: 'req-bad-buf' }),
      (err: unknown) => err instanceof BitgetKoruError && err.code === 'invalid_lag_buffer_pct',
    );

    // expectedRevision conflict
    await assert.rejects(
      () => engine.saveConfig({ expectedRevision: 999, totalCapitalUsd: 70_000 }, { requestId: 'req-rev-conflict' }),
      (err: unknown) => err instanceof BitgetKoruError && err.code === 'config_revision_conflict',
    );

    // Illegal reduce-only window rejected
    await assert.rejects(
      () => engine.saveConfig({ dividendTerms: { reduceOnlyWindowStartUtc8: '2026-02-31 05:00' } }, { requestId: 'req-bad-win-1' }),
      (err: unknown) => err instanceof BitgetKoruError && err.code === 'invalid_config',
    );
    await assert.rejects(
      () => engine.saveConfig({
        dividendTerms: { reduceOnlyWindowStartUtc8: '2026-12-30 05:00', reduceOnlyWindowEndUtc8: '2026-12-29 05:00' },
      }, { requestId: 'req-bad-win-2' }),
      (err: unknown) => err instanceof BitgetKoruError && err.code === 'invalid_config',
    );

    // Negative maker rebates in [-10, 50] accepted; out-of-range rejected
    const negFee = await engine.saveConfig({ fees: { binanceMakerBps: -2 } }, { requestId: 'req-neg-maker' });
    assert.equal(negFee.config.fees.binanceMakerBps, -2);
    await assert.rejects(
      () => engine.saveConfig({ fees: { binanceMakerBps: -15 } }, { requestId: 'req-bad-maker' }),
      (err: unknown) => err instanceof BitgetKoruError && err.code === 'invalid_config',
    );

    // Drop Bitget equity so (equity - MM) / Q_KORU < 7.5%
    harness.venues.bitget.equityUsd = 500;
    await engine.refreshMarket({ force: true });
    const pre = await engine.previewOpen({ targetKoruUsd: 10_000 });
    assert.equal(pre.ok, false);
    assert.equal(pre.projectedRisk.lagGuardStatus, 'blocked');
  } finally {
    engine.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('partial fill + cancel remainder clips hedge leg, zero fill skips hedge leg, and leg-2 failure turns attention', async () => {
  const dir = makeTempDir();
  const harness = createFakeBitgetKoruHarness();
  const engine = await setupConfiguredEngine(dir, harness);
  try {
    // Bitget KORU fills 20 of ~49.95, Binance KORU must be clipped to 20!
    harness.behavior.placeMode = (venue, body) => {
      if (venue === 'bitget' && body.symbol === KORU_SYMBOL) return { fillQty: '20', stayLive: false };
      return 'fill';
    };
    const res = await execWithPreview(engine, 'open', { targetKoruUsd: 5_000 }, { requestId: 'req-partial-clip' });
    assert.equal(res.job.status, 'completed', res.job.message ?? '');
    assert.equal(res.state.exposure.koruBitgetLongShares, '20');
    assert.equal(res.state.exposure.koruCounterShortShares, '20');
    assert.equal(res.state.exposure.balanced, true);

    // Zero fill on Bitget SKHYNIX skips Binance SKHYNIX leg
    harness.behavior.placeMode = (venue, body) => {
      if (venue === 'bitget' && body.symbol === 'SKHYNIXUSDT') return { fillQty: '0', stayLive: false };
      return 'fill';
    };
    const zeroRes = await execWithPreview(engine, 'open', { targetKoruUsd: 5_000 }, { requestId: 'req-zero-skip' });
    assert.equal(zeroRes.job.status, 'completed', zeroRes.job.message ?? '');
    assert.equal(zeroRes.state.exposure.skhynixNetShares, '0');

    // Leg 1 fills, leg 2 rejects -> MUST enter attention and stop batch (no naked continuation!)
    harness.behavior.placeMode = (venue, body) => {
      if (venue === 'binance' && body.symbol === KORU_SYMBOL) return 'custom_reject';
      return 'fill';
    };
    const failRes = await execWithPreview(engine, 'open', { targetKoruUsd: 5_000 }, { requestId: 'req-leg2-reject' });
    assert.equal(failRes.job.status, 'attention');
    assert.ok(failRes.state.attentionAccounts.length > 0);
  } finally {
    engine.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('L234 lingering pending order triggers attention and reconcile refuses clearing while pending remains', async () => {
  const dir = makeTempDir();
  const harness = createFakeBitgetKoruHarness();
  const engine = await setupConfiguredEngine(dir, harness);
  try {
    harness.behavior.placeMode = () => 'linger_l234';
    const res = await execWithPreview(engine, 'open', { targetKoruUsd: 5_000 }, { requestId: 'req-l234' });
    assert.equal(res.job.status, 'attention');
    assert.ok(res.job.message?.includes('L234'));
    assert.ok(res.state.attentionAccounts.length > 0);

    // Even with 0 unresolved orders, if a foreign pending order exists, reconcile MUST NOT clear attention!
    harness.venues.bitget.pendingOrders = [{
      symbol: KORU_SYMBOL, ordId: 'f-1', clOrdId: 'f-cl-1', side: 'buy', reduceOnly: false, qty: '1', price: '99',
    }];
    const recBlocked = await engine.reconcile({}, { requestId: 'req-rec-l233-block' });
    assert.equal(recBlocked.job.status, 'attention');
    assert.ok(recBlocked.state.attentionAccounts.length > 0);

    harness.clearPending('bitget');
    const recOk = await engine.reconcile({}, { requestId: 'req-rec-l233-ok' });
    assert.equal(recOk.job.status, 'completed');
    assert.equal(recOk.state.attentionAccounts.length, 0);
  } finally {
    engine.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('timeout uncertain order enters attention, L093 resets miss count on error, L039 clears after 3 misses + 120s + clean evidence', async () => {
  const dir = makeTempDir();
  const harness = createFakeBitgetKoruHarness();
  const engine = await setupConfiguredEngine(dir, harness);
  try {
    harness.behavior.placeMode = () => 'timeout_5xx';
    const res = await execWithPreview(engine, 'open', { targetKoruUsd: 5_000 }, { requestId: 'req-uncertain-1' });
    assert.equal(res.job.status, 'attention');

    // First miss (1/3)
    harness.behavior.queryMode = () => 'not_found';
    const r1 = await engine.reconcile({}, { requestId: 'req-rec-1' });
    assert.equal(r1.job.status, 'attention');

    // L093: query error MUST reset consecutiveMisses back to 0!
    harness.behavior.queryMode = () => 'error_500';
    await engine.reconcile({}, { requestId: 'req-rec-err' });

    // Clean misses 1, 2 -> still not cleared
    harness.behavior.queryMode = () => 'not_found';
    harness.advance(130_000);
    const m1 = await engine.reconcile({}, { requestId: 'req-rec-m1' });
    assert.equal(m1.job.status, 'attention');
    const m2 = await engine.reconcile({}, { requestId: 'req-rec-m2' });
    assert.equal(m2.job.status, 'attention');

    // 3rd consecutive clean miss after 120s window with clean positions/pending -> cleared (L039)!
    const m3 = await engine.reconcile({}, { requestId: 'req-rec-m3' });
    assert.equal(m3.job.status, 'completed');
    assert.ok(m3.job.message?.includes('L039'));
  } finally {
    engine.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('L205 external position conflict blocks open, ADL caps reduceOnly close leaving peer qty untouched', async () => {
  const dir = makeTempDir();
  const harness = createFakeBitgetKoruHarness();
  harness.venues.binance.positions = [{ symbol: KORU_SYMBOL, signedQty: '-50', markPx: '100' }];
  const engine = await setupConfiguredEngine(dir, harness, {
    checkL205Conflict: ({ venue, symbols }: { venue: string; symbols: string[] }) =>
      venue === 'binance' && symbols.includes(KORU_SYMBOL)
        ? { blocked: true, reason: 'CrossEx 占用 Binance KORUUSDT' }
        : { blocked: false },
  });
  try {
    const view = engine.stateView();
    assert.equal(view.risk.externalPositionsDetected.length, 1);
    assert.equal(view.risk.externalPositionsDetected[0]!.externalQty, '50');
    assert.equal(view.risk.externalPositionsDetected[0]!.moduleOwnedQty, '0');

    await assert.rejects(
      () => execWithPreview(engine, 'open', { targetKoruUsd: 5_000 }, { requestId: 'req-l205-block' }),
      (err: unknown) => err instanceof BitgetKoruError && err.code === 'l205_conflict',
    );

    const closePre = await engine.previewClose({ ratio: 1 });
    assert.equal(closePre.ok, false);
    assert.equal(closePre.legs.length, 0);

    // handoff sync_remote excludes 50 peer qty and refuses reversed side
    harness.venues.binance.positions = [{ symbol: KORU_SYMBOL, signedQty: '100', markPx: '100' }]; // reversed long KORU!
    await assert.rejects(
      () => engine.handoff({ mode: 'sync_remote', venue: 'binance' }, { requestId: 'req-ho-rev' }),
      (err: unknown) => err instanceof BitgetKoruError && err.code === 'positions_changed_during_handoff',
    );

    // Valid short KORU remote = 150, peer = 50 -> owned = 100
    harness.venues.binance.positions = [{ symbol: KORU_SYMBOL, signedQty: '-150', markPx: '100' }];
    await engine.handoff({ mode: 'sync_remote', venue: 'binance', externalQtyBySymbol: { KORUUSDT: '50' } }, { requestId: 'req-ho-sync' });
    assert.equal(engine.stateView().accounts.binance.ownedQtyBySymbol.KORUUSDT, '100');

    // Simulate ADL dropping remote from -150 to -120 -> close MUST cap at min(100, 120-50) = 70!
    harness.venues.binance.positions = [{ symbol: KORU_SYMBOL, signedQty: '-120', markPx: '100' }];
    await engine.refreshMarket({ force: true });
    const adlClosePre = await engine.previewClose({ fullClose: true, accountId: 'binance-dedicated' });
    assert.equal(adlClosePre.ok, true);
    assert.equal(adlClosePre.legs[0]!.shares, '70');
  } finally {
    engine.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('restart recovery marks unresolved orders AND running jobs with 0 unresolved orders attention, L233 handoff works', async () => {
  const dir = makeTempDir();
  const harness = createFakeBitgetKoruHarness();
  const engine1 = await setupConfiguredEngine(dir, harness);
  harness.behavior.placeMode = () => 'timeout_5xx';
  await execWithPreview(engine1, 'open', { targetKoruUsd: 5_000 }, { requestId: 'req-pre-restart' });
  engine1.close();

  // Inject a lingering 'running' job with ZERO unresolved orders (crash between legs)
  const dbPath = join(dir, 'exdiv-bitget-koru.sqlite');
  const db = new DatabaseSync(dbPath);
  const tNow = harness.now();
  db.prepare(`INSERT INTO jobs(id, request_id, action, status, json, created_at, updated_at) VALUES (?, ?, 'open', 'running', ?, ?, ?)`).run(
    'bgj-crash-mid',
    'req-crash-mid',
    JSON.stringify({ id: 'bgj-crash-mid', requestId: 'req-crash-mid', action: 'open', status: 'running', message: null, targetKoruUsd: 5000, targetKoruShares: '50', counterVenue: 'binance', l084Exempt: false, stopRequested: false, orders: [], createdAt: tNow, updatedAt: tNow }),
    tNow,
    tNow,
  );
  db.close();

  const engine2 = createBitgetKoruEngine({
    dataDir: dir,
    now: harness.now,
    fetch: harness.fetch,
    handoffMinGapMs: 20,
    l039MissWindowMs: 1000,
  });
  try {
    const st = engine2.stateView();
    assert.ok(st.attentionAccounts.length > 0);
    const crashedJob = st.recentJobs.find(j => j.id === 'bgj-crash-mid');
    assert.equal(crashedJob?.status, 'attention');

    await assert.rejects(
      () => engine2.handoff({ mode: 'flat_confirm', venue: 'bitget' }, { requestId: 'req-ho-blocked' }),
      (err: unknown) => err instanceof BitgetKoruError && err.code === 'unresolved_orders_exist',
    );

    harness.behavior.queryMode = () => 'not_found';
    harness.advance(5_000);
    await engine2.reconcile({}, { requestId: 'req-r-1' });
    await engine2.reconcile({}, { requestId: 'req-r-2' });
    await engine2.reconcile({}, { requestId: 'req-r-3' });

    harness.venues.bitget.pendingOrders = [{
      symbol: KORU_SYMBOL, ordId: 'ext-1', clOrdId: 'ext-cl-1', side: 'buy', reduceOnly: false, qty: '1', price: '99',
    }];
    await assert.rejects(
      () => engine2.handoff({ mode: 'flat_confirm', venue: 'bitget' }, { requestId: 'req-ho-pending' }),
      (err: unknown) => err instanceof BitgetKoruError && err.code === 'pending_orders_detected',
    );

    harness.clearPending('bitget');
    const hoOk = await engine2.handoff({ mode: 'flat_confirm', venue: 'bitget' }, { requestId: 'req-ho-ok' });
    assert.equal(hoOk.job.status, 'completed');
  } finally {
    engine2.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('SQLite write failure after send latches ledgerBlocked globally', async () => {
  const dir = makeTempDir();
  const harness = createFakeBitgetKoruHarness();
  const store = openBitgetKoruStore(dir, harness.now);
  const engine = createBitgetKoruEngine({
    dataDir: dir,
    store,
    now: harness.now,
    fetch: harness.fetch,
    chaseWaitMs: 5,
  });
  try {
    await engine.configureBitgetAccount({ source: 'dedicated', apiKey: 'bg-k', apiSecret: 'bg-s', passphrase: 'bg-p' }, { requestId: 'r-bg' });
    await engine.configureBinanceAccount({ source: 'dedicated', apiKey: 'bn-k', apiSecret: 'bn-s' }, { requestId: 'r-bn' });
    await engine.saveConfig({
      dividendTerms: { inSettlementQueue: true, snapshotTimeUtc8: '2026-12-29 05:00', basis: 'announced', expectedDividendPct: 8, confirmed: false },
    }, { requestId: 'r-cfg-a' });
    await engine.saveConfig({ dividendTerms: { confirmed: true } }, { requestId: 'r-cfg-b' });
    await engine.refreshMarket({ force: true });

    const origRecord = store.recordOrderProgress.bind(store);
    let failOnce = true;
    (store as { recordOrderProgress: typeof store.recordOrderProgress }).recordOrderProgress = (...args) => {
      if (failOnce) {
        failOnce = false;
        throw new Error('simulated disk I/O error');
      }
      return origRecord(...args);
    };

    const res = await execWithPreview(engine, 'open', { targetKoruUsd: 5_000 }, { requestId: 'req-io-fail' });
    assert.equal(res.state.ledgerBlocked, true);
    assert.equal(res.job.status, 'attention');

    await assert.rejects(
      () => execWithPreview(engine, 'open', { targetKoruUsd: 5_000 }, { requestId: 'req-after-block' }),
      (err: unknown) => err instanceof BitgetKoruError && err.code === 'ledger_blocked',
    );
  } finally {
    engine.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('R3 fixes: preview_stale, dividend_terms_changed, reserve/release L205 quota, stale min(effectiveBookAt), chase L207 revoke, store guards, empty fills & repair/rebalance/stop', async () => {
  const dir = makeTempDir();
  const harness = createFakeBitgetKoruHarness();
  const reserved: string[] = [];
  const released: string[] = [];
  const quotasSeen: { venue: string; notionalUsd: string }[] = [];

  const engine = await setupConfiguredEngine(dir, harness, {
    reserveL205Quota: (p: { venue: string; uid: string; symbol: string; notionalUsd: string; key: string }) => {
      quotasSeen.push({ venue: p.venue, notionalUsd: p.notionalUsd });
      reserved.push(p.key);
      return { blocked: false };
    },
    releaseL205Quota: (p: { key: string }) => {
      released.push(p.key);
    },
  });
  try {
    // 1) Stale preview & dividend_terms_changed
    const pre = await engine.previewOpen({ targetKoruUsd: 5_000 });
    await assert.rejects(
      () => engine.executeOpen({ targetKoruUsd: 5_000, previewId: 'bgp-missing', requestDigest: pre.requestDigest }, { requestId: 'r-pre-miss' }),
      (err: unknown) => err instanceof BitgetKoruError && err.code === 'preview_stale',
    );

    // Mutate terms after preview -> 409 dividend_terms_changed
    await engine.saveConfig({ dividendTerms: { expectedDividendPct: 9 } }, { requestId: 'r-terms-bump' });
    await assert.rejects(
      () => engine.executeOpen({ targetKoruUsd: 5_000, previewId: pre.previewId, requestDigest: pre.requestDigest }, { requestId: 'r-pre-terms' }),
      (err: unknown) => err instanceof BitgetKoruError && err.code === 'dividend_terms_changed',
    );
    await engine.saveConfig({ dividendTerms: { confirmed: true } }, { requestId: 'r-terms-reconfirm' });

    // 2) Quota aggregated per account and released in finally
    const reb = await execWithPreview(engine, 'rebalance', { targetKoruUsd: 5_000 }, { requestId: 'r-reb-quota' });
    assert.equal(reb.job.status, 'completed', reb.job.message ?? '');
    assert.equal(reserved.length, 2); // 1 for bitget (aggregated across 3 legs), 1 for binance
    assert.deepEqual(released.sort(), reserved.sort());
    assert.ok(Number(quotasSeen[0]!.notionalUsd) > 10_000); // KORU + 1.5x Hynix aggregated

    // 3) Repair requires explicit mode; reduce_residual works
    await assert.rejects(
      () => engine.previewRepair({}),
      (err: unknown) => err instanceof BitgetKoruError && err.code === 'invalid_config',
    );

    // 4) market.stale uses min(effectiveBookAt) across legs
    harness.behavior.legBookTsOffsetMs = { 'bitget:SKHYUSDT': -60_000 };
    await engine.refreshMarket({ force: true });
    assert.equal(engine.stateView().market.stale, true);
    harness.behavior.legBookTsOffsetMs = undefined;
    await engine.refreshMarket({ force: true });
    assert.equal(engine.stateView().market.stale, false);

    // 5) detail.filledQty > 0 with empty fills -> uncertain / attention
    harness.behavior.fillsEmptyWhenFilled = { bitget: true };
    const emptyFillRes = await execWithPreview(engine, 'open', { targetKoruUsd: 5_000 }, { requestId: 'r-empty-fills' });
    assert.equal(emptyFillRes.job.status, 'attention');
    harness.behavior.fillsEmptyWhenFilled = undefined;

    // 6) L207 credential revoked mid-chase aborts immediately (and clear attention first via reconcile)
    await engine.reconcile({}, { requestId: 'r-rec-after-empty' });
    let chaseHookCount = 0;
    harness.behavior.placeMode = () => {
      chaseHookCount += 1;
      if (chaseHookCount === 1) {
        writeFileSync(join(dir, EXDIV_BITGET_KORU_ACCOUNTS_FILE), '{corrupt', 'utf8');
        return 'post_only_reject';
      }
      return 'fill';
    };
    const chaseRevokePre = await engine.previewOpen({ targetKoruUsd: 5_000 });
    const chaseRevokeRes = await engine.executeOpen({
      targetKoruUsd: 5_000,
      previewId: chaseRevokePre.previewId,
      requestDigest: chaseRevokePre.requestDigest,
      expectedTermsRevision: chaseRevokePre.expectedTermsRevision,
      expectedTermsHash: chaseRevokePre.requiresTermsHash,
    }, { requestId: 'r-chase-l207' });
    assert.equal(chaseRevokeRes.job.status, 'attention');
    assert.ok(chaseRevokeRes.job.message?.includes('L207'));

    // 7) stopJob when idle returns null job safely
    const stopIdle = await engine.stopJob({}, { requestId: 'r-stop-idle' });
    assert.equal(stopIdle.job, null);
  } finally {
    engine.close();
    rmSync(dir, { recursive: true, force: true });
  }

  // 7b) repair(hedge_missing) enforces projected -5% guard & stale; concurrent same requestId dedups; refresh error keeps old updatedAt
  const dir2 = makeTempDir();
  const h2 = createFakeBitgetKoruHarness();
  const eng2 = await setupConfiguredEngine(dir2, h2);
  try {
    // Inject unhedged exposure (Bitget long 100 KORU, Binance short 0)
    await eng2.handoff({ mode: 'sync_remote', venue: 'bitget' }, { requestId: 'r2-ho-bg' });
    h2.venues.bitget.positions = [{ symbol: KORU_SYMBOL, signedQty: '100', markPx: '100' }];
    await eng2.handoff({ mode: 'sync_remote', venue: 'bitget' }, { requestId: 'r2-ho-bg2' });
    h2.venues.bitget.equityUsd = 500; // too low for projected -5% guard on hedge_missing / stale test
    await eng2.refreshMarket({ force: true });
    const hedgePre = await eng2.previewRepair({ mode: 'hedge_missing' });
    assert.equal(hedgePre.ok, false);
    assert.equal(hedgePre.projectedRisk.lagGuardStatus, 'blocked');

    // Concurrent identical requestId must not double execute
    h2.venues.bitget.equityUsd = 25_000;
    await eng2.refreshMarket({ force: true });
    const preConc = await eng2.previewClose({ fullClose: true, accountId: 'bitget-dedicated' });
    const pConc = {
      fullClose: true,
      accountId: 'bitget-dedicated',
      previewId: preConc.previewId,
      requestDigest: preConc.requestDigest,
    };
    const [c1, c2] = await Promise.all([
      eng2.executeClose(pConc, { requestId: 'r2-conc', sessionId: 'sess-1' }),
      eng2.executeClose(pConc, { requestId: 'r2-conc', sessionId: 'sess-1' }),
    ]);
    assert.equal(c1.job.id, c2.job.id);
    assert.equal(c1.job.status, 'completed');

    // Refresh error must NOT refresh updatedAt and must block opening preview
    const beforeUpd = eng2.stateView().accounts.bitget.updatedAt;
    h2.advance(30_000);
    h2.behavior.missingBalanceEquity = { bitget: true };
    await eng2.refreshMarket({ force: true });
    assert.equal(eng2.stateView().accounts.bitget.updatedAt, beforeUpd);
    const staleAcctPre = await eng2.previewOpen({ targetKoruUsd: 5_000 });
    assert.equal(staleAcctPre.ok, false);
  } finally {
    eng2.close();
    rmSync(dir2, { recursive: true, force: true });
  }

  // 8) store.ts user_version > 1, missing ledger_state row, and assertWriter fail-closed
  const dirBad = makeTempDir();
  try {
    const dbFile = join(dirBad, 'exdiv-bitget-koru.sqlite');
    const bad = new DatabaseSync(dbFile);
    bad.exec('PRAGMA user_version = 99;');
    bad.close();
    assert.throws(() => openBitgetKoruStore(dirBad));
  } finally {
    rmSync(dirBad, { recursive: true, force: true });
  }

  const dirNoLedger = makeTempDir();
  try {
    const s = openBitgetKoruStore(dirNoLedger);
    s.db.exec('DELETE FROM ledger_state WHERE id = 1;');
    s.close();
    assert.throws(() => openBitgetKoruStore(dirNoLedger));
  } finally {
    rmSync(dirNoLedger, { recursive: true, force: true });
  }

  const dirWriter = makeTempDir();
  try {
    let isWriter = true;
    const s = openBitgetKoruStore(dirWriter, Date.now, () => {
      if (!isWriter) throw new Error('writer lost');
    });
    isWriter = false;
    assert.throws(() => s.setMeta('k', 'v'), /writer lost/);
    s.close();
  } finally {
    rmSync(dirWriter, { recursive: true, force: true });
  }
});

test('R3 recheck: configRevision 失效旧预览、reserveL205QuotaGroup 单组计额与 knownPeerOwned 持久化', async () => {
  const dir = makeTempDir();
  const harness = createFakeBitgetKoruHarness();
  const groupCalls: { key: string; moduleNotionalUsd: string; legs: { venue: string; notionalUsd: string }[] }[] = [];
  const releasedGroups: string[] = [];

  const engine = await setupConfiguredEngine(dir, harness, {
    reserveL205QuotaGroup: (p: { key: string; moduleNotionalUsd: string; legs: { venue: string; uid: string; symbol: string; notionalUsd: string }[] }) => {
      groupCalls.push({ key: p.key, moduleNotionalUsd: p.moduleNotionalUsd, legs: p.legs.map(l => ({ venue: l.venue, notionalUsd: l.notionalUsd })) });
      return { blocked: false };
    },
    releaseL205Quota: (p: { key: string }) => { releasedGroups.push(p.key); },
  });
  try {
    // 1) 自动定容预览后变更配置（未改 dividendTerms）须触发 409 preview_stale
    const preAuto = await engine.previewOpen({});
    await engine.saveConfig({ totalCapitalUsd: 20_000 }, { requestId: 'r-cfg-shrink' });
    await assert.rejects(
      () => engine.executeOpen({ previewId: preAuto.previewId, requestDigest: preAuto.requestDigest }, { requestId: 'r-exec-stale-cfg' }),
      (err: unknown) => err instanceof BitgetKoruError && err.code === 'preview_stale',
    );

    // 2) 单组原子预留：moduleNotionalUsd 仅计单边（~2.5Q 而非 5Q）且结束后释放
    const res = await execWithPreview(engine, 'open', { targetKoruUsd: 5_000 }, { requestId: 'r-open-group' });
    assert.equal(res.job.status, 'completed', res.job.message ?? '');
    assert.equal(groupCalls.length, 1);
    assert.equal(groupCalls[0]!.legs.length, 2);
    assert.ok(Number(groupCalls[0]!.moduleNotionalUsd) < 16_000, `Expected single-side notional < $16k, got ${groupCalls[0]!.moduleNotionalUsd}`);
    assert.deepEqual(releasedGroups, [groupCalls[0]!.key]);

    // 3) 写入 knownPeerOwnedBySymbol 并验证重启后 SQLite 持久化不丢失
    const store1 = openBitgetKoruStore(dir);
    const binPos = store1.listAccountPositions('binance')[0];
    assert.ok(binPos);
    binPos.knownPeerOwnedBySymbol = { KORUUSDT: '30', SKHYNIXUSDT: '0', SKHYUSDT: '0' };
    store1.saveAccountPosition(binPos);
    store1.close();
    const store2 = openBitgetKoruStore(dir);
    const reloaded = store2.getAccountPosition('binance', binPos.uid);
    assert.equal(reloaded?.knownPeerOwnedBySymbol?.KORUUSDT, '30');
    store2.close();
  } finally {
    engine.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
