import assert from 'node:assert/strict';
import test from 'node:test';
import {
  VenueClientError,
  createBinanceClient,
  createBitgetClient,
  createOkxClient,
  redactSecrets,
} from '../src/exdiv-arb/bitget-koru/clients.ts';
import { BitgetKoruError, KORU_SYMBOL, SKHYNIX_SYMBOL, SKHY_SYMBOL } from '../src/exdiv-arb/bitget-koru/types.ts';
import { createFakeBitgetKoruHarness } from './helpers/fake-bitget-koru.ts';

test('Bitget client supports KORU/SKHYNIX/SKHY Post-Only/IOC, rejects read-only key and short KORU', async () => {
  const harness = createFakeBitgetKoruHarness();
  const client = createBitgetClient({ fetchImpl: harness.fetch, now: harness.now });
  const creds = { apiKey: 'bg-key-secret-1234', apiSecret: 'bg-secret-value-5678', passphrase: 'bg-pass-value-9999' };

  const verified = await client.verifyCredentials(creds, AbortSignal.timeout(5000));
  assert.equal(verified.uid, harness.venues.bitget.uid);
  assert.equal(verified.posMode, 'one-way');

  // Whitelist includes SKHYNIXUSDT and SKHYUSDT (not filtered by bitgetSymbolOf)
  const res = await client.placeOrder(creds, {
    symbol: SKHYNIX_SYMBOL,
    clOrdId: 'bk1000000000001bs000100',
    side: 'sell',
    orderType: 'post_only',
    price: '150.00',
    qty: '10',
    reduceOnly: false,
    posMode: 'one-way',
  }, { signal: AbortSignal.timeout(5000) });
  assert.equal(res.kind, 'accepted');
  assert.equal(harness.placedRequests[0]!.body.force, 'post_only');
  assert.equal(harness.placedRequests[0]!.body.reduceOnly, 'NO');

  // Direction guard at client layer blocks shorting KORU on Bitget
  const bad = await client.placeOrder(creds, {
    symbol: KORU_SYMBOL,
    clOrdId: 'bk1000000000001bk000200',
    side: 'sell',
    orderType: 'ioc',
    price: '100.00',
    qty: '1',
    reduceOnly: false,
    posMode: 'one-way',
  }, { signal: AbortSignal.timeout(5000) });
  assert.equal(bad.kind, 'not-sent');

  // Read-only key rejected
  harness.venues.bitget.readOnly = true;
  await assert.rejects(
    () => client.verifyCredentials(creds, AbortSignal.timeout(5000)),
    (err: unknown) => err instanceof BitgetKoruError && err.code === 'read_only_key_rejected',
  );

  // Fallback tiers when venue endpoint fails
  harness.behavior.tiersUnavailable = { bitget: true };
  const tierRes = await client.readTiers(creds, SKHY_SYMBOL, AbortSignal.timeout(5000));
  assert.equal(tierRes.source, 'fallback');
  assert.equal(tierRes.tiers[0]!.maxLeverage, 75);
});

test('Bitget client classifies timeout/5xx as uncertain and Post-Only rejection cleanly', async () => {
  const harness = createFakeBitgetKoruHarness();
  const client = createBitgetClient({ fetchImpl: harness.fetch, now: harness.now });
  const creds = { apiKey: 'bg-key-1', apiSecret: 'bg-sec-1', passphrase: 'bg-pass-1' };

  harness.behavior.placeMode = () => 'post_only_reject';
  const rej = await client.placeOrder(creds, {
    symbol: KORU_SYMBOL,
    clOrdId: 'bk1000000000001bk000100',
    side: 'buy',
    orderType: 'post_only',
    price: '100.00',
    qty: '1',
    reduceOnly: false,
    posMode: 'one-way',
  }, { signal: AbortSignal.timeout(5000) });
  assert.equal(rej.kind, 'rejected');
  if (rej.kind === 'rejected') assert.equal(rej.postOnlyRejected, true);

  harness.behavior.placeMode = () => 'timeout_5xx';
  const unc = await client.placeOrder(creds, {
    symbol: KORU_SYMBOL,
    clOrdId: 'bk1000000000001bk000101',
    side: 'buy',
    orderType: 'post_only',
    price: '100.00',
    qty: '1',
    reduceOnly: false,
    posMode: 'one-way',
  }, { signal: AbortSignal.timeout(5000) });
  assert.equal(unc.kind, 'uncertain');
});

test('Binance client supports standard/PM, GTX Post-Only, read-only rejection, and L093 userTrades cursor check', async () => {
  const harness = createFakeBitgetKoruHarness();
  const client = createBinanceClient({ fetchImpl: harness.fetch, now: harness.now });
  const creds = { apiKey: 'bn-key-secret-1234', apiSecret: 'bn-secret-value-5678' };

  const verified = await client.verifyCredentials(creds, AbortSignal.timeout(5000), 'standard');
  assert.equal(verified.uid, harness.venues.binance.uid);

  const placed = await client.placeOrder(creds, {
    symbol: KORU_SYMBOL,
    clOrdId: 'bk1000000000001ok000100',
    side: 'sell',
    orderType: 'post_only',
    price: '100.00',
    qty: '5',
    reduceOnly: false,
    posMode: 'one-way',
  }, { signal: AbortSignal.timeout(5000), mode: 'portfolio-margin' });
  assert.equal(placed.kind, 'accepted');
  assert.equal(harness.placedRequests[0]!.body.timeInForce, 'GTX');

  // L093: non-advancing full page fails read-failed
  harness.behavior.fillsPageBreak = true;
  if (placed.kind === 'accepted') {
    await assert.rejects(
      () => client.readOrderFills(creds, { symbol: KORU_SYMBOL, ordId: placed.ordId }, AbortSignal.timeout(5000)),
      (err: unknown) => err instanceof VenueClientError && err.kind === 'read-failed',
    );
  }

  harness.venues.binance.readOnly = true;
  await assert.rejects(
    () => client.verifyCredentials(creds, AbortSignal.timeout(5000), 'standard'),
    (err: unknown) => err instanceof BitgetKoruError && err.code === 'read_only_key_rejected',
  );
});

test('OKX client validates billId pagination (L093), rejects read-only key, and falls back tiers', async () => {
  const harness = createFakeBitgetKoruHarness();
  const client = createOkxClient({ fetchImpl: harness.fetch, now: harness.now });
  const creds = { apiKey: 'okx-key-1', apiSecret: 'okx-secret-1', passphrase: 'okx-passphrase-1' };

  const placed = await client.placeOrder(creds, {
    symbol: SKHY_SYMBOL,
    clOrdId: 'bk1000000000001oa000100',
    side: 'buy',
    orderType: 'post_only',
    price: '50.00',
    qty: '20',
    reduceOnly: false,
    posMode: 'one-way',
  }, { signal: AbortSignal.timeout(5000) });
  assert.equal(placed.kind, 'accepted');

  // L093 duplicate billId must throw read-failed
  harness.behavior.fillsDuplicateBillId = true;
  if (placed.kind === 'accepted') {
    await assert.rejects(
      () => client.readOrderFills(creds, { symbol: SKHY_SYMBOL, ordId: placed.ordId }, AbortSignal.timeout(5000)),
      (err: unknown) => err instanceof VenueClientError && err.kind === 'read-failed',
    );
  }

  // Fallback tiers
  harness.behavior.tiersUnavailable = { okx: true };
  const tierRes = await client.readTiers(creds, KORU_SYMBOL, AbortSignal.timeout(5000));
  assert.equal(tierRes.source, 'fallback');
  assert.equal(tierRes.tiers[0]!.maxShares, 50_000);

  // Secret redaction
  const clean = redactSecrets(`failed apiKey=${creds.apiKey} secret=${creds.apiSecret} pass=${creds.passphrase}`, creds);
  assert.ok(!clean.includes(creds.apiSecret));
  assert.ok(!clean.includes(creds.passphrase));
  assert.ok(!clean.includes(creds.apiKey));

  harness.venues.okxByApiKey.get('okx-key-1')!.readOnly = true;
  await assert.rejects(
    () => client.verifyCredentials(creds, AbortSignal.timeout(5000)),
    (err: unknown) => err instanceof BitgetKoruError && err.code === 'read_only_key_rejected',
  );
});
