import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createBitgetKoruEngine } from '../src/exdiv-arb/bitget-koru/engine.ts';
import {
  computeSharedMainUidGroups,
  orderReduceBeforeAdd,
  selectNextOkxPoolCandidate,
} from '../src/exdiv-arb/bitget-koru/order-runner.ts';
import { defaultAccountPositionRecord } from '../src/exdiv-arb/bitget-koru/store.ts';
import { BitgetKoruError, EXDIV_BITGET_KORU_ACCOUNTS_FILE, KORU_SYMBOL } from '../src/exdiv-arb/bitget-koru/types.ts';
import { createFakeBitgetKoruHarness } from './helpers/fake-bitget-koru.ts';

function makeTempDir(): string {
  return mkdtempSync(join(tmpdir(), 'bk-pool-test-'));
}

test('OKX pool deduplicates by verified real UID and groups shared mainUid for SMP warning', async () => {
  const dir = makeTempDir();
  const harness = createFakeBitgetKoruHarness();
  harness.venues.okxByApiKey.set('okx-key-2', {
    uid: '100002',
    mainUid: '900000',
    equityUsd: 20_000,
    availableUsd: 20_000,
    posMode: 'one-way',
    marginMode: 'cross',
    ipRestricted: true,
    positions: [],
    pendingOrders: [],
  });
  harness.venues.okxByApiKey.set('okx-key-dup', {
    uid: '100001', // same UID as okx-key-1!
    mainUid: '900000',
    equityUsd: 20_000,
    availableUsd: 20_000,
    posMode: 'one-way',
    marginMode: 'cross',
    ipRestricted: true,
    positions: [],
    pendingOrders: [],
  });

  const engine = createBitgetKoruEngine({
    dataDir: dir,
    now: harness.now,
    fetch: harness.fetch,
    chaseWaitMs: 5,
    readAssetReadOnlyKeys: () => ({ okxApiKeys: ['asset-ro-okx-key'] }),
  });
  try {
    await engine.addOkxAccount({
      source: 'dedicated',
      apiKey: 'okx-key-1',
      apiSecret: 'okx-sec-1',
      passphrase: 'okx-passphrase-1',
      label: 'OKX 子号 A',
    }, { requestId: 'req-okx-1' });

    // Duplicate real UID must be rejected
    await assert.rejects(
      () => engine.addOkxAccount({
        source: 'dedicated',
        apiKey: 'okx-key-dup',
        apiSecret: 'okx-sec-dup',
        passphrase: 'okx-passphrase-dup',
        label: 'OKX 重复 UID',
      }, { requestId: 'req-okx-dup' }),
      (err: unknown) => err instanceof BitgetKoruError && err.code === 'duplicate_uid',
    );

    // Asset read-only key must be rejected
    await assert.rejects(
      () => engine.addOkxAccount({
        source: 'dedicated',
        apiKey: 'asset-ro-okx-key',
        apiSecret: 'okx-sec-ro',
        passphrase: 'okx-passphrase-ro',
        label: '只读误录',
      }, { requestId: 'req-okx-ro' }),
      (err: unknown) => err instanceof BitgetKoruError && err.code === 'read_only_key_rejected',
    );

    // Add second sub-account sharing same mainUid
    const st = await engine.addOkxAccount({
      source: 'dedicated',
      apiKey: 'okx-key-2',
      apiSecret: 'okx-sec-2',
      passphrase: 'okx-passphrase-2',
      label: 'OKX 子号 B',
    }, { requestId: 'req-okx-2' });
    assert.equal(st.accounts.okx.length, 2);
    assert.ok(st.accounts.okx[0]!.sharedMainUidGroup?.includes('同主号'));
    assert.equal(st.accounts.okx[0]!.sharedMainUidGroup, st.accounts.okx[1]!.sharedMainUidGroup);

    const groups = computeSharedMainUidGroups([
      { accountId: 'a', uid: '1', mainUid: '900' },
      { accountId: 'b', uid: '2', mainUid: '900' },
      { accountId: 'c', uid: '3', mainUid: '901' },
    ]);
    assert.ok(groups.has('a'));
    assert.ok(groups.has('b'));
    assert.ok(!groups.has('c'));
  } finally {
    engine.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('single-token round-robin selects lowest fill ratio and skips capped/attention accounts', () => {
  const mkRec = (id: string, uid: string, enabled = true) => ({
    accountId: id,
    venue: 'okx' as const,
    kind: 'dedicated' as const,
    uid,
    mainUid: '900',
    label: id,
    enabled,
    accountMode: 'cross' as const,
    posMode: 'one-way' as const,
    maxKoruSharesOverride: null,
    maxHynixUsdOverride: null,
    warnings: [],
    createdAt: 1,
    updatedAt: 1,
  });

  const posA = defaultAccountPositionRecord('okx', '1', 'a', 'dedicated', 1);
  posA.ownedQtyBySymbol[KORU_SYMBOL] = '100';
  const posB = defaultAccountPositionRecord('okx', '2', 'b', 'dedicated', 1);
  posB.ownedQtyBySymbol[KORU_SYMBOL] = '20';
  const posC = defaultAccountPositionRecord('okx', '3', 'c', 'dedicated', 1);
  posC.status = 'attention';
  const posD = defaultAccountPositionRecord('okx', '4', 'd', 'dedicated', 1);
  posD.ownedQtyBySymbol[KORU_SYMBOL] = '0';

  const picked = selectNextOkxPoolCandidate([
    { record: mkRec('a', '1'), position: posA, externalKoruShares: '0', maxKoruShares: 100, blocked: false }, // capped
    { record: mkRec('b', '2'), position: posB, externalKoruShares: '0', maxKoruShares: 100, blocked: false }, // 20%
    { record: mkRec('c', '3'), position: posC, externalKoruShares: '0', maxKoruShares: 100, blocked: false }, // attention
    { record: mkRec('d', '4'), position: posD, externalKoruShares: '90', maxKoruShares: 100, blocked: false }, // 90% (external!)
  ]);
  assert.equal(picked?.record.accountId, 'b');

  // SMP: reduce-before-add
  const ordered = orderReduceBeforeAdd([
    { id: 'add-1', reduceOnly: false },
    { id: 'red-1', reduceOnly: true },
    { id: 'add-2', reduceOnly: false },
    { id: 'red-2', reduceOnly: true },
  ]);
  assert.deepEqual(ordered.map(x => x.id), ['red-1', 'red-2', 'add-1', 'add-2']);
});

test('poolFaultPolicy pause_all vs isolate_faulty (never marks completed on naked timeout) and real 2-account preview rotation', async () => {
  const runCase = async (policy: 'pause_all' | 'isolate_faulty') => {
    const dir = makeTempDir();
    const harness = createFakeBitgetKoruHarness();
    const engine = createBitgetKoruEngine({
      dataDir: dir,
      now: harness.now,
      fetch: harness.fetch,
      chaseWaitMs: 5,
      maxChaseAttempts: 1,
      handoffMinGapMs: 10,
    });
    try {
      harness.venues.okxByApiKey.set('okx-key-2', {
        uid: '100002',
        mainUid: '900000',
        equityUsd: 20_000,
        availableUsd: 20_000,
        posMode: 'one-way',
        marginMode: 'cross',
        ipRestricted: true,
        positions: [],
        pendingOrders: [],
      });
      await engine.configureBitgetAccount({ source: 'dedicated', apiKey: 'bg-k', apiSecret: 'bg-s', passphrase: 'bg-p' }, { requestId: 'r-bg' });
      await engine.addOkxAccount({ accountId: 'okx-a', source: 'dedicated', apiKey: 'okx-key-1', apiSecret: 'okx-sec-1', passphrase: 'okx-passphrase-1' }, { requestId: 'r-okx-1' });
      await engine.addOkxAccount({ accountId: 'okx-b', source: 'dedicated', apiKey: 'okx-key-2', apiSecret: 'okx-sec-2', passphrase: 'okx-passphrase-2' }, { requestId: 'r-okx-2' });
      await engine.saveConfig({
        counterVenue: 'okx',
        poolFaultPolicy: policy,
        dividendTerms: { inSettlementQueue: true, snapshotTimeUtc8: '2026-12-29 05:00', basis: 'announced', expectedDividendPct: 8, confirmed: false },
      }, { requestId: 'r-cfg-a' });
      await engine.saveConfig({ dividendTerms: { confirmed: true } }, { requestId: 'r-cfg-b' });
      await engine.refreshMarket({ force: true });

      // Timeout ONLY on OKX KORU leg -> isolate_faulty MUST halt job in attention (NOT completed!)
      harness.behavior.placeMode = (venue) => (venue === 'okx' ? 'timeout_5xx' : 'fill');
      const pre1 = await engine.previewOpen({ targetKoruUsd: 5_000 });
      assert.equal(pre1.ok, true, pre1.blockers.join('; '));
      const picked1 = pre1.legs.find(l => l.venue === 'okx')!.accountId;
      assert.equal(picked1, 'okx-a');

      const res = await engine.executeOpen({
        targetKoruUsd: 5_000,
        previewId: pre1.previewId,
        requestDigest: pre1.requestDigest,
        expectedTermsRevision: pre1.expectedTermsRevision,
        expectedTermsHash: pre1.requiresTermsHash,
      }, { requestId: 'r-open' });

      // On isolate_faulty, next preview MUST rotate to healthy okx-b (solidified at preview time!)
      let rotatedAccount: string | null = null;
      if (policy === 'isolate_faulty') {
        const pre2 = await engine.previewOpen({ targetKoruUsd: 5_000 });
        rotatedAccount = pre2.legs.find(l => l.venue === 'okx')?.accountId ?? null;
      }
      return { res, rotatedAccount };
    } finally {
      engine.close();
      rmSync(dir, { recursive: true, force: true });
    }
  };

  const pauseOut = await runCase('pause_all');
  assert.equal(pauseOut.res.job.status, 'attention');

  const isolateOut = await runCase('isolate_faulty');
  assert.equal(isolateOut.res.job.status, 'attention');
  assert.equal(isolateOut.res.state.accounts.okx.find(a => a.accountId === 'okx-a')!.status, 'attention');
  assert.equal(isolateOut.rotatedAccount, 'okx-b');
});

test('L207 credential file tampering wipes in-memory keys immediately while keeping L205 claims', async () => {
  const dir = makeTempDir();
  const harness = createFakeBitgetKoruHarness();
  const engine = createBitgetKoruEngine({
    dataDir: dir,
    now: harness.now,
    fetch: harness.fetch,
    chaseWaitMs: 5,
  });
  try {
    await engine.configureBitgetAccount({ source: 'dedicated', apiKey: 'bg-k', apiSecret: 'bg-s', passphrase: 'bg-p' }, { requestId: 'r-bg' });
    await engine.addOkxAccount({ source: 'dedicated', apiKey: 'okx-key-1', apiSecret: 'okx-sec-1', passphrase: 'okx-passphrase-1' }, { requestId: 'r-okx' });
    await engine.saveConfig({
      counterVenue: 'okx',
      dividendTerms: { inSettlementQueue: true, snapshotTimeUtc8: '2026-12-29 05:00', basis: 'announced', expectedDividendPct: 8, confirmed: false },
    }, { requestId: 'r-cfg-a' });
    await engine.saveConfig({ dividendTerms: { confirmed: true } }, { requestId: 'r-cfg-b' });
    await engine.refreshMarket({ force: true });
    const pre = await engine.previewOpen({ targetKoruUsd: 5_000 });
    const open = await engine.executeOpen({
      targetKoruUsd: 5_000,
      previewId: pre.previewId,
      requestDigest: pre.requestDigest,
      expectedTermsRevision: pre.expectedTermsRevision,
      expectedTermsHash: pre.requiresTermsHash,
    }, { requestId: 'r-open' });
    assert.equal(open.job.status, 'completed');

    // Tamper credential file!
    writeFileSync(join(dir, EXDIV_BITGET_KORU_ACCOUNTS_FILE), '{not-valid-json', 'utf8');

    const view = engine.stateView();
    assert.equal(view.accounts.bitget.configured, false);
    assert.equal(view.accounts.okx[0]!.configured, false);

    // L205 claims MUST still be retained for owning accounts with environment='mainnet'!
    const claims = engine.l205Claims();
    assert.ok(claims.some(c => c.venue === 'bitget' && c.owning === true && c.environment === 'mainnet'));
    assert.ok(claims.some(c => c.venue === 'okx' && c.owning === true && c.environment === 'mainnet'));
  } finally {
    engine.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
