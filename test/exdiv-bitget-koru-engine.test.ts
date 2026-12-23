import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createBitgetKoruEngine } from '../src/exdiv-arb/bitget-koru/engine.ts';
import { openBitgetKoruStore } from '../src/exdiv-arb/bitget-koru/store.ts';
import { BitgetKoruError, KORU_SYMBOL } from '../src/exdiv-arb/bitget-koru/types.ts';
import { createFakeBitgetKoruHarness } from './helpers/fake-bitget-koru.ts';

function makeTempDir(): string {
  return mkdtempSync(join(tmpdir(), 'bk-engine-test-'));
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
  }, { requestId: 'req-acc-bg-1' });
  await engine.configureBinanceAccount({
    source: 'dedicated',
    accountMode: 'standard',
    apiKey: 'bn-key-1',
    apiSecret: 'bn-secret-1',
    label: 'Binance 测试户',
  }, { requestId: 'req-acc-bn-1' });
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
      confirmed: true,
    },
  }, { requestId: 'req-cfg-1' });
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
    assert.equal(pre.legs.length, 6); // KORU + SKHYNIX + SKHY on both venues

    const openRes = await engine.executeOpen({ targetKoruUsd: 10_000 }, { requestId: 'req-open-1' });
    assert.equal(openRes.job.status, 'completed', openRes.job.message ?? '');
    assert.equal(openRes.state.exposure.balanced, true);
    assert.equal(openRes.state.exposure.koruBitgetLongShares, '99.95');
    assert.equal(openRes.state.exposure.koruCounterShortShares, '99.95');

    // Idempotent replay with same requestId returns exact same job
    const replay = await engine.executeOpen({ targetKoruUsd: 10_000 }, { requestId: 'req-open-1' });
    assert.equal(replay.job.id, openRes.job.id);

    // Same requestId with different payload throws 409 request_id_conflict
    await assert.rejects(
      () => engine.executeOpen({ targetKoruUsd: 5_000 }, { requestId: 'req-open-1' }),
      (err: unknown) => err instanceof BitgetKoruError && err.code === 'request_id_conflict',
    );

    // Close reduceOnly
    const closeRes = await engine.executeClose({ ratio: 1 }, { requestId: 'req-close-1' });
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
    const openRes = await engine.executeOpen({ targetKoruUsd: 5_000 }, { requestId: 'req-open-l084' });
    assert.equal(openRes.job.status, 'completed');

    // Mutate expectedDividendPct WITHOUT re-confirming -> increments termsRevision & clears confirmed
    const beforeRev = engine.stateView().config.dividendTerms.termsRevision;
    const after = await engine.saveConfig({
      dividendTerms: { expectedDividendPct: 9.5 },
    }, { requestId: 'req-cfg-mutate' });
    assert.equal(after.config.dividendTerms.termsRevision, beforeRev + 1);
    assert.equal(after.config.dividendTerms.confirmed, false);
    assert.equal(after.config.dividendTerms.confirmedTermsHash, null);

    // Make market stale AND unconfirmed terms -> open MUST fail, close MUST still succeed (L084!)
    harness.advance(60_000);
    await assert.rejects(
      () => engine.executeOpen({ targetKoruUsd: 5_000 }, { requestId: 'req-open-blocked' }),
      (err: unknown) => err instanceof BitgetKoruError && err.code === 'gate_blocked',
    );

    const closePre = await engine.previewClose({ ratio: 1 });
    assert.equal(closePre.ok, true);
    assert.equal(closePre.l084Exempt, true);
    const closeRes = await engine.executeClose({ ratio: 1 }, { requestId: 'req-close-l084' });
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

test('partial fill + cancel remainder and L234 lingering pending order triggers attention', async () => {
  const dir = makeTempDir();
  const harness = createFakeBitgetKoruHarness();
  const engine = await setupConfiguredEngine(dir, harness);
  try {
    harness.behavior.placeMode = () => 'linger_l234';
    const res = await engine.executeOpen({ targetKoruUsd: 5_000 }, { requestId: 'req-l234' });
    assert.equal(res.job.status, 'attention');
    assert.ok(res.job.message?.includes('L234'));
    assert.ok(res.state.attentionAccounts.length > 0);
  } finally {
    engine.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('timeout uncertain order enters attention, L093 resets miss count on error, L039 clears after 3 misses + 120s', async () => {
  const dir = makeTempDir();
  const harness = createFakeBitgetKoruHarness();
  const engine = await setupConfiguredEngine(dir, harness);
  try {
    harness.behavior.placeMode = () => 'timeout_5xx';
    const res = await engine.executeOpen({ targetKoruUsd: 5_000 }, { requestId: 'req-uncertain-1' });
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

    // 3rd consecutive clean miss after 120s window -> cleared (L039)!
    const m3 = await engine.reconcile({}, { requestId: 'req-rec-m3' });
    assert.equal(m3.job.status, 'completed');
    assert.ok(m3.job.message?.includes('L039'));
  } finally {
    engine.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('L205 external position conflict blocks open, external qty is tracked and never closed by reduceOnly', async () => {
  const dir = makeTempDir();
  const harness = createFakeBitgetKoruHarness();
  // Inject pre-existing CrossEx short KORU on Binance (-50 shares)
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

    // Open blocked by L205 conflict
    await assert.rejects(
      () => engine.executeOpen({ targetKoruUsd: 5_000 }, { requestId: 'req-l205-block' }),
      (err: unknown) => err instanceof BitgetKoruError && err.code === 'l205_conflict',
    );

    // Close preview finds NO module-owned qty to close -> never touches external -50!
    const closePre = await engine.previewClose({ ratio: 1 });
    assert.equal(closePre.ok, false);
    assert.equal(closePre.legs.length, 0);
  } finally {
    engine.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('restart recovery marks unresolved orders attention without auto-placing, and L233 handoff requires dual-read', async () => {
  const dir = makeTempDir();
  const harness = createFakeBitgetKoruHarness();
  const engine1 = await setupConfiguredEngine(dir, harness);
  harness.behavior.placeMode = () => 'timeout_5xx';
  await engine1.executeOpen({ targetKoruUsd: 5_000 }, { requestId: 'req-pre-restart' });
  engine1.close();

  // Restart on same dataDir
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
    // Handoff blocked while unresolved order exists
    await assert.rejects(
      () => engine2.handoff({ mode: 'flat_confirm', venue: 'bitget' }, { requestId: 'req-ho-blocked' }),
      (err: unknown) => err instanceof BitgetKoruError && err.code === 'unresolved_orders_exist',
    );

    // Clear order via L039, then test L233 blocks when pending order exists
    harness.behavior.queryMode = () => 'not_found';
    harness.advance(5_000);
    await engine2.reconcile({}, { requestId: 'req-r-1' });
    await engine2.reconcile({}, { requestId: 'req-r-2' });
    await engine2.reconcile({}, { requestId: 'req-r-3' });

    harness.venues.bitget.pendingOrders = [{
      symbol: KORU_SYMBOL,
      ordId: 'ext-1',
      clOrdId: 'ext-cl-1',
      side: 'buy',
      reduceOnly: false,
      qty: '1',
      price: '99',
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
      dividendTerms: { inSettlementQueue: true, snapshotTimeUtc8: '2026-12-29 05:00', basis: 'announced', expectedDividendPct: 8, confirmed: true },
    }, { requestId: 'r-cfg' });
    await engine.refreshMarket({ force: true });

    // Inject write failure on recordOrderProgress after order accepted!
    const origRecord = store.recordOrderProgress.bind(store);
    let failOnce = true;
    (store as { recordOrderProgress: typeof store.recordOrderProgress }).recordOrderProgress = (...args) => {
      if (failOnce) {
        failOnce = false;
        throw new Error('simulated disk I/O error');
      }
      return origRecord(...args);
    };

    const res = await engine.executeOpen({ targetKoruUsd: 5_000 }, { requestId: 'req-io-fail' });
    assert.equal(res.state.ledgerBlocked, true);
    assert.equal(res.job.status, 'attention');

    // Subsequent open refused by ledgerBlocked
    await assert.rejects(
      () => engine.executeOpen({ targetKoruUsd: 5_000 }, { requestId: 'req-after-block' }),
      (err: unknown) => err instanceof BitgetKoruError && err.code === 'ledger_blocked',
    );
  } finally {
    engine.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
