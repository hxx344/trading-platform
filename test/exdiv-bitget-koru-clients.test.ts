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
import { createBitgetKoruMarket, normalizeUtaTiers } from '../src/exdiv-arb/bitget-koru/market.ts';
import { detectFundingTrap } from '../src/exdiv-arb/bitget-koru/pricing.ts';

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

test('Bitget UTA 拒绝档号或分档边界不连续的限额', () => {
  const first = { tier: '1', leverage: '75', mmr: '0.005', minTierValue: '0', maxTierValue: '200000' };
  const second = { tier: '2', leverage: '50', mmr: '0.01', minTierValue: '200000', maxTierValue: '1000000' };
  assert.equal(normalizeUtaTiers([first, second]).length, 2);
  assert.deepEqual(normalizeUtaTiers([first, { ...second, tier: '3' }]), []);
  assert.deepEqual(normalizeUtaTiers([first, { ...second, minTierValue: '300000' }]), []);
});

test('Bitget UTA 即使设置未列出目标合约，逐仓实仓也禁止记为全仓可减量', async () => {
  const h = createFakeBitgetKoruHarness();
  h.venues.bitget.uta = true;
  h.venues.bitget.utaNoConfigs = true;
  h.venues.bitget.positions = [{ symbol: KORU_SYMBOL, signedQty: '10', marginMode: 'isolated' }];
  const client = createBitgetClient({ fetchImpl: h.fetch, now: h.now });
  const creds = { apiKey: 'test-key', apiSecret: 'test-secret', passphrase: 'test-pass', bitgetUtaUid: h.venues.bitget.uid };
  await client.readPendingOrders(creds, AbortSignal.timeout(5000));
  await assert.rejects(client.readPositions(creds, 'one-way', AbortSignal.timeout(5000)), /逐仓/);
});

test('Bitget UTA 核对全仓保证金、逐笔费用符号、原号、流水方向与游标，拒绝冲突或未读全', async () => {
  const creds = { apiKey: 'test-key', apiSecret: 'test-secret', passphrase: 'test-pass', bitgetUtaUid: '123' };
  const signal = AbortSignal.timeout(5000);
  const responses: unknown[] = [];
  const calls: URL[] = [];
  const client = createBitgetClient({ now: () => 1800000000000, fetchImpl: async url => {
    calls.push(new URL(url));
    return Response.json({ code: '00000', data: responses.shift() });
  } });
  responses.push({ effEquity: '500', accountEquity: '1200', imr: '200', mmr: '10' });
  assert.deepEqual(await client.readBalance(creds, signal), { equityUsd: 500, availableUsd: 300, imUsd: 200, mmUsd: 10, fetchedAt: 1800000000000 });
  responses.push({ effEquity: '500', imr: '200' });
  await assert.rejects(client.readBalance(creds, signal), /维持保证金/);
  const pair = { category: 'USDT-FUTURES', symbol: KORU_SYMBOL };
  const ref = { symbol: KORU_SYMBOL, ordId: '999', clOrdId: 'bk123' };
  const fill = { ...pair, orderId: '999', clientOid: 'bk123', side: 'buy', execId: '100', execQty: '1', execPrice: '95',
    feeDetail: [{ feeCoin: 'USDT', fee: '0.01' }] };
  responses.push({ list: [fill] }, { list: [{ ...fill, clientOid: 'other' }] });
  assert.equal((await client.readOrderFills(creds, ref, signal))[0]!.fee, '-0.01');
  await assert.rejects(client.readOrderFills(creds, ref, signal), /委托号/);
  const bill = { ...pair, coin: 'USDT', ts: '1800000000000', amount: '12', type: 'RWA_CONTRACT_MAIN_SETTLE_FEE_USER_IN', id: '1' };
  responses.push({ list: [bill], cursor: 'next' }, { list: [{ ...bill, type: 'CONTRACT_MAIN_SETTLE_FEE_USER_OUT', id: '2' }] });
  const cash = () => client.readCash!(creds, 1799999999000, 1800000000001, signal);
  assert.deepEqual((await cash()).map(b => [b.kind, b.amount]), [['dividend', 12], ['funding', -12]]);
  assert.equal(calls.at(-1)?.search, '?category=USDT-FUTURES&coin=USDT&cursor=next&endTime=1800000000001&limit=100&startTime=1799999999000');
  responses.push({ list: [bill], cursor: 'same' }, { list: [bill], cursor: 'same' });
  await assert.rejects(cash(), /重复/);
  assert.ok(calls.every(call => call.pathname.startsWith('/api/v3/')));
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

test('R3 fixes: OKX ctVal*ctMult conversion & fail-closed parsing, market books scaling', async () => {
  const harness = createFakeBitgetKoruHarness();
  harness.behavior.okxContractSpec = {
    'KORU-USDT-SWAP': { ctVal: '10', ctMult: '1', lotSz: '1', minSz: '1' },
  };
  const creds = { apiKey: 'okx-key-1', apiSecret: 'okx-secret-1', passphrase: 'okx-passphrase-1' };
  const client = createOkxClient({ fetchImpl: harness.fetch, now: harness.now });

  // 20 股精确折成 2 张，不允许向下取整后静默少发。
  const placed = await client.placeOrder(creds, {
    symbol: KORU_SYMBOL,
    clOrdId: 'bk1000000000001ok000900',
    side: 'sell',
    orderType: 'post_only',
    price: '100.00',
    qty: '20',
    reduceOnly: false,
    posMode: 'one-way',
  }, { signal: AbortSignal.timeout(5000) });
  assert.equal(placed.kind, 'accepted');
  assert.equal(harness.placedRequests[0]!.body.sz, '2');

  // Position, queryOrder, fills convert 2 contracts back to 20 shares
  const positions = await client.readPositions(creds, 'one-way', AbortSignal.timeout(5000));
  assert.equal(positions[0]!.qty, '20');
  if (placed.kind === 'accepted') {
    const det = await client.queryOrder(creds, { symbol: KORU_SYMBOL, ordId: placed.ordId, clOrdId: placed.clOrdId }, AbortSignal.timeout(5000));
    assert.equal(det?.filledQty, '20');
    const fills = await client.readOrderFills(creds, { symbol: KORU_SYMBOL, ordId: placed.ordId }, AbortSignal.timeout(5000));
    assert.equal(fills[0]!.qty, '20');
  }

  // Market books scaled by ctVal*ctMult=10 (500 contracts -> 5000 shares)
  const market = createBitgetKoruMarket({ fetchImpl: harness.fetch, now: harness.now });
  const leg = await market.fetchLeg('okx', KORU_SYMBOL, AbortSignal.timeout(5000));
  assert.equal(leg.spec?.contractMultiplier, '10');
  assert.equal(leg.bids[0]!.size, '5000');

  // Missing ctVal fails closed (no silent fallback to 1)
  const hMissing = createFakeBitgetKoruHarness();
  hMissing.behavior.okxContractSpec = { 'KORU-USDT-SWAP': { ctVal: null, ctMult: '1' } };
  const cMissing = createOkxClient({ fetchImpl: hMissing.fetch, now: hMissing.now });
  const resMissing = await cMissing.placeOrder(creds, {
    symbol: KORU_SYMBOL,
    clOrdId: 'bk1000000000001ok000901',
    side: 'sell',
    orderType: 'post_only',
    price: '100.00',
    qty: '10',
    reduceOnly: false,
    posMode: 'one-way',
  }, { signal: AbortSignal.timeout(5000) });
  assert.equal(resMissing.kind, 'not-sent');
});

test('R3 fixes: Binance openAlgoOrders/accountConfig fail-closed, hedge mode, rebate sign, -2011 check, balance/query/pagination guards', async () => {
  const harness = createFakeBitgetKoruHarness();
  const bn = createBinanceClient({ fetchImpl: harness.fetch, now: harness.now });
  const bg = createBitgetClient({ fetchImpl: harness.fetch, now: harness.now });
  const okx = createOkxClient({ fetchImpl: harness.fetch, now: harness.now });
  const bnCreds = { apiKey: 'bn-key-1', apiSecret: 'bn-sec-1' };
  const bgCreds = { apiKey: 'bg-key-1', apiSecret: 'bg-sec-1', passphrase: 'bg-p' };
  const okxCreds = { apiKey: 'okx-key-1', apiSecret: 'okx-sec-1', passphrase: 'okx-p' };

  // Binance openAlgoOrders error throws read-failed
  harness.behavior.binanceOpenAlgoError = true;
  await assert.rejects(() => bn.readPendingOrders(bnCreds, AbortSignal.timeout(5000)), VenueClientError);
  harness.behavior.binanceOpenAlgoError = false;

  // Binance accountConfig error fails verifyCredentials
  harness.behavior.binanceAccountConfigError = true;
  await assert.rejects(() => bn.verifyCredentials(bnCreds, AbortSignal.timeout(5000), 'standard'), BitgetKoruError);
  harness.behavior.binanceAccountConfigError = false;

  // Binance hedge mode sets positionSide
  harness.venues.binance.posMode = 'hedge';
  const hedgePlaced = await bn.placeOrder(bnCreds, {
    symbol: KORU_SYMBOL,
    clOrdId: 'bk1000000000001ok000200',
    side: 'sell',
    orderType: 'ioc',
    price: '100.00',
    qty: '1',
    reduceOnly: false,
    posMode: 'hedge',
  }, { signal: AbortSignal.timeout(5000), mode: 'portfolio-margin' });
  assert.equal(hedgePlaced.kind, 'accepted');
  assert.equal(harness.placedRequests.at(-1)!.body.positionSide, 'SHORT');

  // Negative commission (rebate) flips sign to positive fee credit
  harness.behavior.binanceCommissionOverride = '-0.25';
  if (hedgePlaced.kind === 'accepted') {
    const fills = await bn.readOrderFills(bnCreds, { symbol: KORU_SYMBOL, ordId: hedgePlaced.ordId }, AbortSignal.timeout(5000));
    assert.equal(fills[0]!.fee, '0.25');
  }

  // Malformed -2011 cancel is treated as uncertain (not already_closed)
  harness.behavior.binanceCancelMalformed2011 = true;
  const cancelRes = await bn.cancelOrder(bnCreds, { symbol: KORU_SYMBOL, ordId: '9999' }, { signal: AbortSignal.timeout(5000) });
  assert.equal(cancelRes.kind, 'uncertain');
  harness.behavior.binanceCancelMalformed2011 = false;

  // Bitget mmUsd preserved even with crossedRiskRate, multi feeDetail summed, non-USDT rejected
  harness.behavior.bitgetCrossedRiskRateWithMm = '1234.5';
  const bgBal = await bg.readBalance(bgCreds, AbortSignal.timeout(5000));
  assert.equal(bgBal.mmUsd, 1234.5);

  const bgPlaced = await bg.placeOrder(bgCreds, {
    symbol: KORU_SYMBOL,
    clOrdId: 'bk1000000000001bk000300',
    side: 'buy',
    orderType: 'post_only',
    price: '100.00',
    qty: '2',
    reduceOnly: false,
    posMode: 'one-way',
  }, { signal: AbortSignal.timeout(5000) });
  assert.equal(bgPlaced.kind, 'accepted');
  if (bgPlaced.kind === 'accepted') {
    harness.behavior.bitgetFeeDetailOverride = [
      { feeCoin: 'USDT', totalFee: '-0.1' },
      { feeCoin: 'USDT', totalFee: '-0.05' },
    ];
    const fills = await bg.readOrderFills(bgCreds, { symbol: KORU_SYMBOL, ordId: bgPlaced.ordId }, AbortSignal.timeout(5000));
    assert.equal(fills[0]!.fee, '-0.15');
    harness.behavior.bitgetFeeDetailOverride = [{ feeCoin: 'BGB', totalFee: '-0.1' }];
    await assert.rejects(() => bg.readOrderFills(bgCreds, { symbol: KORU_SYMBOL, ordId: bgPlaced.ordId }, AbortSignal.timeout(5000)), VenueClientError);
    harness.behavior.bitgetFeeDetailOverride = undefined;
  }

  // Missing equity/available throws read-failed on all 3 venues
  harness.behavior.missingBalanceEquity = { bitget: true, binance: true, okx: true };
  await assert.rejects(() => bg.readBalance(bgCreds, AbortSignal.timeout(5000)), VenueClientError);
  await assert.rejects(() => bn.readBalance(bnCreds, AbortSignal.timeout(5000)), VenueClientError);
  await assert.rejects(() => okx.readBalance(okxCreds, AbortSignal.timeout(5000)), VenueClientError);
  harness.behavior.missingBalanceEquity = undefined;

  // queryOrder symbol & clOrdId mismatch throw read-failed
  if (bgPlaced.kind === 'accepted') {
    harness.behavior.queryMismatchSymbol = { bitget: true };
    await assert.rejects(() => bg.queryOrder(bgCreds, { symbol: KORU_SYMBOL, ordId: bgPlaced.ordId, clOrdId: bgPlaced.clOrdId }, AbortSignal.timeout(5000)), VenueClientError);
    harness.behavior.queryMismatchSymbol = undefined;
    harness.behavior.queryMismatchClOrdId = { bitget: true };
    await assert.rejects(() => bg.queryOrder(bgCreds, { symbol: KORU_SYMBOL, ordId: bgPlaced.ordId, clOrdId: bgPlaced.clOrdId }, AbortSignal.timeout(5000)), VenueClientError);
    harness.behavior.queryMismatchClOrdId = undefined;
  }
  if (hedgePlaced.kind === 'accepted') {
    harness.behavior.queryMismatchSymbol = { binance: true };
    await assert.rejects(() => bn.queryOrder(bnCreds, { symbol: KORU_SYMBOL, ordId: hedgePlaced.ordId, clOrdId: hedgePlaced.clOrdId }, AbortSignal.timeout(5000)), VenueClientError);
    harness.behavior.queryMismatchSymbol = undefined;
  }

  // Pagination MAX_PAGES / missing cursor throws read-failed (Bitget & OKX pending + plan/algo)
  harness.behavior.bitgetOrdersPendingFullPage = true;
  await assert.rejects(() => bg.readPendingOrders(bgCreds, AbortSignal.timeout(5000)), VenueClientError);
  harness.behavior.bitgetOrdersPendingFullPage = false;
  harness.behavior.bitgetPlanPendingFullPage = true;
  await assert.rejects(() => bg.readPendingOrders(bgCreds, AbortSignal.timeout(5000)), VenueClientError);
  harness.behavior.bitgetPlanPendingFullPage = false;
  harness.behavior.okxOrdersPendingFullPage = true;
  await assert.rejects(() => okx.readPendingOrders(okxCreds, AbortSignal.timeout(5000)), VenueClientError);
  harness.behavior.okxOrdersPendingFullPage = false;
  harness.behavior.okxAlgoPendingFullPage = true;
  await assert.rejects(() => okx.readPendingOrders(okxCreds, AbortSignal.timeout(5000)), VenueClientError);
});

test('Bitget MM uses cross equity excluding isolated margin and PnL, union uses aggregate fields only', async () => {
  const h = createFakeBitgetKoruHarness();
  const bg = createBitgetClient({ fetchImpl: h.fetch, now: h.now });
  const creds = { apiKey: 'bg-key-1', apiSecret: 'bg-sec-1', passphrase: 'bg-p' };
  const read = () => bg.readBalance(creds, AbortSignal.timeout(5000));
  h.behavior.bitgetBalanceOverride = {
    accountEquity: '11000', crossedRiskRate: '0.3', isolatedMargin: '900', isolatedUnrealizedPL: '100',
  };
  const single = await read();
  assert.equal(single.equityUsd, 10_000);
  assert.equal(single.mmUsd, 3_000);
  h.behavior.bitgetBalanceOverride = { crossedRiskRate: '' };
  assert.equal((await read()).mmUsd, null);
  h.behavior.bitgetBalanceOverride = { isolatedMargin: '20', isolatedUnrealizedPL: null };
  assert.equal((await read()).mmUsd, null);
  h.behavior.bitgetBalanceOverride = {
    assetMode: 'union', unionTotalMargin: '10000', unionAvailable: '4000', unionMm: '3000',
    accountEquity: '99999', crossedMaxAvailable: '90000', maintenanceMargin: '123',
  };
  const union = await read();
  assert.deepEqual([union.equityUsd, union.availableUsd, union.mmUsd], [10000, 4000, 3000]);
  h.behavior.bitgetBalanceOverride.unionMm = undefined;
  assert.equal((await read()).mmUsd, null);
  h.behavior.bitgetBalanceOverride.unionAvailable = undefined;
  await assert.rejects(read, VenueClientError);
});

test('OKX matches instFamily for SWAP tiers and assigns fundingRate to this settlement', async () => {
  const h = createFakeBitgetKoruHarness();
  const settle = Date.parse('2026-12-29T00:00:00Z');
  h.setNow(settle - 60_000);
  h.behavior.fundingRateOverride = { 'okx:KORUUSDT': { rate: -0.0015, intervalHours: 8, nextFundingTime: settle } };
  h.behavior.okxContractSpec = { 'KORU-USDT-SWAP': { ctVal: '2' } };
  const opts = { fetchImpl: h.fetch, now: h.now };
  const leg = await createBitgetKoruMarket(opts).fetchLeg('okx', KORU_SYMBOL, AbortSignal.timeout(5000));
  assert.equal(leg.error, null);
  assert.equal(leg.tierSource, 'venue');
  assert.equal(leg.tiers[0]?.maxShares, 100_000);
  const privateTiers = await createOkxClient(opts).readTiers(null, KORU_SYMBOL, AbortSignal.timeout(5000));
  assert.deepEqual(privateTiers, { source: 'venue', tiers: leg.tiers });
  assert.equal(leg.nextFundingTime, settle);
  assert.equal(leg.fundingIntervalHours, 8);
  assert.equal(detectFundingTrap([leg], 'okx', 1.5, 'split_50_50', 25, h.now()).severity, 'critical');
  const wrong = createBitgetKoruMarket({
    now: h.now,
    fetchImpl: (url, init) => h.fetch(url.replace('instFamily=KORU-USDT', 'instFamily=SKHY-USDT'), init),
  });
  assert.equal((await wrong.fetchLeg('okx', KORU_SYMBOL, AbortSignal.timeout(5000))).tierSource, 'fallback');
});

test('Binance PM uses adjusted equity and filters multi-order account trades by the original ID', async () => {
  const h = createFakeBitgetKoruHarness();
  const bn = createBinanceClient({
    now: h.now,
    fetchImpl: async (url, init) => {
      if (new URL(url).pathname === '/papi/v1/account') {
        return Response.json({ actualEquity: '12345', accountEquity: '5000', totalAvailableBalance: '900', accountMaintMargin: '125' });
      }
      return h.fetch(url, init);
    },
  });
  const creds = { apiKey: 'bn-key-1', apiSecret: 'bn-sec-1' };
  const signal = AbortSignal.timeout(5000);
  const mode = 'portfolio-margin';
  assert.equal((await bn.readBalance(creds, signal, mode)).equityUsd, 5000);
  for (const qty of ['1', '2']) {
    const res = await bn.placeOrder(creds, {
      symbol: KORU_SYMBOL, clOrdId: `bk1000000000001ok00010${qty}`, side: 'sell',
      orderType: 'ioc', price: '100', qty, reduceOnly: false, posMode: 'one-way',
    }, { signal, mode });
    assert.equal(res.kind, 'accepted');
  }
  const fills = await bn.readOrderFills(creds, { symbol: KORU_SYMBOL, ordId: h.orders[1]!.ordId }, signal, mode);
  assert.deepEqual(fills.map(f => [f.ordId, f.qty]), [[h.orders[1]!.ordId, '2']]);
});

test('OKX 乘数暖缓存切换后按最新规格发单，拒绝余股与显式规格冲突', async () => {
  const h = createFakeBitgetKoruHarness();
  const creds = { apiKey: 'okx-key-1', apiSecret: 'okx-secret-1', passphrase: 'okx-passphrase-1' };
  let mult = '1';
  const client = createOkxClient({ fetchImpl: h.fetch, now: h.now, currentSpec: () => ({ contractMultiplier: mult, quantityStep: mult }) });
  const place = (id: string, qty = '10') => client.placeOrder(creds, {
    symbol: KORU_SYMBOL, clOrdId: id, side: 'sell', orderType: 'post_only',
    price: '100', qty, reduceOnly: false, posMode: 'one-way',
  }, { signal: AbortSignal.timeout(5000) });
  const set = (ctVal: string) => { h.behavior.okxContractSpec = { 'KORU-USDT-SWAP': { ctVal, lotSz: '1', minSz: '1' } }; };
  set('1');
  assert.equal((await place('initial')).kind, 'accepted');
  assert.equal(h.placedRequests[0]!.body.sz, '10');
  set('2');
  assert.equal((await place('mismatch')).kind, 'not-sent');
  mult = '2';
  assert.equal((await place('aligned')).kind, 'accepted');
  assert.equal(h.placedRequests[1]!.body.sz, '5');
  assert.equal((await place('odd', '11')).kind, 'not-sent');
  assert.equal(h.placedRequests.length, 2);
});

test('行情身份或价格异常不展示错价，JSON null 标记价保留中价回退', async () => {
  const h = createFakeBitgetKoruHarness();
  for (const venue of ['bitget', 'binance'] as const) {
    for (const mode of ['foreign', 'negative', 'absent']) {
      const reader = createBitgetKoruMarket({ now: h.now, fetchImpl: async (url, init) => {
        const raw = await h.fetch(url, init);
        if (!String(url).includes(venue === 'bitget' ? '/market/ticker?' : '/premiumIndex?')) return raw;
        const data = await raw.json() as { data?: Record<string, string>[] };
        const item = data.data?.[0] ?? data;
        Object.assign(item, { symbol: mode === 'foreign' ? 'ETHUSDT' : KORU_SYMBOL, markPrice: mode === 'absent' ? null : mode === 'negative' ? '-100' : '100' });
        return Response.json(data);
      } });
      const q = await reader.fetchLeg(venue, KORU_SYMBOL, AbortSignal.timeout(5000));
      assert.equal(q.markPrice, null);
      if (mode === 'absent') { assert.equal(q.error, null); assert.ok(q.mid); }
      else { assert.ok(q.error); if (mode === 'foreign') assert.match(q.error, /标的不符/); assert.equal(q.indexPrice, null); }
    }
  }
});
