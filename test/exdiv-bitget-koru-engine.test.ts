import assert from 'node:assert/strict';
import { copyFileSync, existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import fsPromises from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { randomUUID } from 'node:crypto';
import { openCockpit } from '../src/service/cockpit-wiring.ts';
import { KILL_SWITCH_CONFIRM_PHRASE } from '../src/service/kill-switch.ts';
import { createBitgetKoruEngine } from '../src/exdiv-arb/bitget-koru/engine.ts';
import { openBitgetKoruStore } from '../src/exdiv-arb/bitget-koru/store.ts';
import { BITGET_KORU_DB_FILE, BitgetKoruError, EXDIV_BITGET_KORU_ACCOUNTS_FILE, KORU_SYMBOL } from '../src/exdiv-arb/bitget-koru/types.ts';
import { DatabaseSync } from 'node:sqlite';
import { writeFileSync } from 'node:fs';
import { createFakeBitgetKoruHarness as createBaseHarness } from './helpers/fake-bitget-koru.ts';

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

function createFakeBitgetKoruHarness() {
  const harness = createBaseHarness();
  // 引擎与凭据池用例会在同一 Linux runner 并行，真实 UID 锁不按临时数据目录隔离。
  // 同一用例重启复用 harness，继续使用原 UID，保留跨进程锁的生产行为。
  harness.venues.bitget.uid = `engine-bg-${process.pid}`;
  harness.venues.binance.uid = `engine-bn-${process.pid}`;
  harness.venues.okxByApiKey.get('okx-key-1')!.uid = `71${process.pid}01`;
  return harness;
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
    sliceIntervalSec: 0,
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

test('Bitget UTA 专户和交易账户导入均能核仓、按原号开平并阻断只读和跨模式替换', async () => {
  const dir = makeTempDir();
  const h = createFakeBitgetKoruHarness();
  h.venues.bitget.uta = true;
  const bg = { uid: h.venues.bitget.uid, apiKey: 'native-bg-key', apiSecret: 'native-bg-secret', passphrase: 'native-bg-pass', uta: true };
  // 模拟连续的交易所持仓回报，让平仓后空列表严格晚于临发时的实仓。
  const fetch: typeof h.fetch = (url, init) => {
    if (new URL(url).pathname === '/api/v3/position/current-position') h.advance(1);
    return h.fetch(url, init);
  };
  const e = await setupConfiguredEngine(dir, h, { fetch, monotonic: h.now, nativeBitget: { load: () => bg } });
  try {
    assert.equal(JSON.parse(readFileSync(join(dir, EXDIV_BITGET_KORU_ACCOUNTS_FILE), 'utf8')).bitget.uta, true);
    await e.saveConfig({ makerVenue: 'bitget' }, { requestId: 'uta-maker' });
    const opened = await execWithPreview(e, 'open', { targetKoruUsd: 5000 }, { requestId: 'uta-open' });
    assert.equal(opened.job.status, 'completed', opened.job.message ?? '');
    assert.ok(h.placedRequests.some(r => r.body.timeInForce === 'post_only' && r.body.reduceOnly === 'no'));
    h.venues.bitget.uta = false;
    await assert.rejects(e.configureBitgetAccount({ apiKey: 'k', apiSecret: 's', passphrase: 'p' }, { requestId: 'classic-busy' }),
      { code: 'account_has_position_or_unresolved' });
    h.venues.bitget.uta = true;
    const close = await execWithPreview(e, 'close', { fullClose: true }, { requestId: 'uta-close' });
    assert.equal(close.job.status, 'completed', close.job.message ?? '');
    assert.ok(h.placedRequests.some(r => r.body.category === 'USDT-FUTURES' && r.body.reduceOnly === 'yes'));
    const { source, importId } = e.stateView().accounts.trading.find(a => a.venue === 'bitget')!;
    h.venues.bitget.readOnly = true;
    await assert.rejects(e.configureBitgetAccount({ source, importId }, { requestId: 'uta-denied' }), { code: 'read_only_key_rejected' });
    h.venues.bitget.readOnly = false;
    h.venues.bitget.marginMode = 'isolated';
    await assert.rejects(e.configureBitgetAccount({ source, importId }, { requestId: 'uta-isolated' }), /逐仓/);
    assert.equal(e.stateView().accounts.bitget.accountId, 'bitget-dedicated');
    h.venues.bitget.marginMode = 'cross';
    const imported = await e.configureBitgetAccount({ source, importId }, { requestId: 'uta-import' });
    assert.equal(imported.accounts.bitget.accountId, 'bitget-native');
    const count = h.orders.length;
    h.venues.bitget.marginMode = 'isolated';
    await e.refreshMarket({ force: true });
    assert.equal((await e.previewOpen({ targetKoruUsd: 5000 })).ok, false);
    assert.equal(h.orders.length, count);
    h.venues.bitget.marginMode = 'cross';
    await e.refreshMarket({ force: true });
    // 只触发一张 Bitget 原单，确认缺少成交明细时该组不能对冲或自动续发。
    await e.saveConfig({ hynixRatio: 0 }, { requestId: 'uta-single-symbol' });
    h.behavior.fillsEmptyWhenFilled = { bitget: true };
    const missing = await execWithPreview(e, 'open', { targetKoruUsd: 5000 }, { requestId: 'uta-conflict' });
    assert.equal(missing.job.status, 'attention');
    assert.equal(h.orders.length, count + 1);
    bg.uta = false;
    assert.equal(e.stateView().accounts.trading.find(a => a.venue === 'bitget')!.bound, false);
    assert.equal(e.stateView().accounts.bitget.status, 'unavailable');
    bg.uta = true;
    h.behavior.fillsEmptyWhenFilled = {};
    h.behavior.queryMode = () => 'not_found';
    const absent = await e.reconcile({}, { requestId: 'uta-absent' });
    assert.equal(absent.job.status, 'attention');
    h.behavior.queryMode = () => 'normal';
    await e.reconcile({}, { requestId: 'uta-recover' });
    assert.equal(h.orders.length, count + 1);
    assert.ok(Number(e.stateView().exposure.koruBitgetLongShares) > 0);
  } finally {
    e.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Bitget UTA 预览与每批核实真实杠杆、V3 分档，逐仓和挂单不能越过全仓保护', async () => {
  const dir = makeTempDir(), h = createFakeBitgetKoruHarness(), bg = h.venues.bitget;
  bg.uta = true;
  const e = await setupConfiguredEngine(dir, h);
  const params = { targetKoruUsd: 5000 };
  const preview = async () => { await e.refreshMarket({ force: true }); return e.previewOpen(params); };
  try {
    h.behavior.bitgetBalanceOverride = { imr: '24000' };
    bg.utaLeverage = '10';
    assert.match((await preview()).blockers.join(), /保证金不足/);
    bg.utaLeverage = '50';
    bg.utaNoConfigs = true;
    assert.match((await preview()).blockers.join(), /杠杆或分档/);
    bg.utaNoConfigs = false;
    h.behavior.tiersUnavailable = { bitget: true };
    assert.match((await preview()).blockers.join(), /杠杆或分档/);
    h.behavior.tiersUnavailable = {};
    bg.utaTierMax = '1000';
    assert.match((await preview()).blockers.join(), /超出统一账户已核实档位/);
    delete bg.utaTierMax;
    for (const isAlgo of [false, true]) {
      bg.pendingOrders = [{ symbol: KORU_SYMBOL, side: 'buy', ordId: '555', clOrdId: 'manual-1', price: '95', qty: '1', reduceOnly: false, isAlgo }];
      assert.match((await preview()).blockers.join(), /冲突委托/);
    }
    bg.pendingOrders = [];
    const pre = await preview();
    assert.equal(pre.ok, true, pre.blockers.join());
    bg.utaTierLeverage = '5';
    const result = await e.executeOpen({ ...params, previewId: pre.previewId, requestDigest: pre.requestDigest,
      expectedTermsRevision: pre.expectedTermsRevision, expectedTermsHash: pre.requiresTermsHash }, { requestId: 'uta-tight-tier' });
    assert.match(result.job.message ?? '', /超出统一账户已核实档位/);
    assert.equal(h.orders.length, 0);
  } finally { e.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('Bitget UTA 挂单同号异主时不自动撤余，不签发后续委托', async () => {
  const dir = makeTempDir(), h = createFakeBitgetKoruHarness();
  h.venues.bitget.uta = true;
  h.behavior.placeMode = () => ({ fillQty: '0', stayLive: true });
  h.behavior.queryMismatchClOrdId = { bitget: true };
  let e = await setupConfiguredEngine(dir, h);
  try {
    await e.saveConfig({ makerVenue: 'bitget', hynixRatio: 0 }, { requestId: 'uta-other-role' });
    const result = await execWithPreview(e, 'open', { targetKoruUsd: 5000 }, { requestId: 'uta-other' });
    assert.equal(result.job.status, 'attention');
    assert.equal(h.orders.length, 1);
    assert.equal(h.orders[0]!.status, 'live');
    h.behavior.queryMode = () => 'not_found';
    await e.reconcile({}, { requestId: 'uta-other-again' });
    assert.equal(h.orders[0]!.status, 'live');
    e.close();
    e = createBitgetKoruEngine({ dataDir: dir, fetch: h.fetch, now: h.now });
    await e.refreshMarket({ force: true });
    h.advance(130_000);
    for (const mode of ['error_500', 'not_found'] as const) {
      h.behavior.queryMode = () => mode;
      const check = await e.reconcile({}, { requestId: 'uta-restart-' + mode });
      assert.equal(check.job.status, 'attention');
      assert.equal(h.orders[0]!.status, 'live');
    }
    h.behavior.queryMode = () => 'normal';
    h.behavior.queryMismatchClOrdId = {};
    await e.reconcile({}, { requestId: 'uta-owner-confirmed' });
    assert.equal(h.orders[0]!.status, 'canceled');
    assert.equal(h.orders.length, 1);
  } finally { e.close(); rmSync(dir, { recursive: true, force: true }); }
});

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
    await engine.saveConfig({ makerVenue: 'bitget' }, { requestId: 'maker-partial' });
    // Bitget KORU fills 20 of ~49.95, Binance KORU must be clipped to 20!
    harness.behavior.placeMode = (venue, body) => {
      if (venue === 'bitget' && body.symbol === KORU_SYMBOL) return { fillQty: '20', stayLive: false };
      return 'fill';
    };
    const res = await execWithPreview(engine, 'open', { targetKoruUsd: 5_000 }, { requestId: 'req-partial-clip' });
    assert.equal(res.job.status, 'attention', res.job.message ?? '');
    assert.match(res.job.message!, /部分成交/);
    assert.equal(res.state.exposure.koruBitgetLongShares, '20');
    assert.equal(res.state.exposure.koruCounterShortShares, '20');
    assert.equal(res.state.exposure.balanced, true);

    await engine.reconcile({}, { requestId: 'partial-clear' });
    // Zero fill on Bitget SKHYNIX skips Binance SKHYNIX leg
    harness.behavior.placeMode = (venue, body) => {
      if (venue === 'bitget' && body.symbol === 'SKHYNIXUSDT') return { fillQty: '0', stayLive: false };
      return 'fill';
    };
    const zeroRes = await execWithPreview(engine, 'open', { targetKoruUsd: 5_000 }, { requestId: 'req-zero-skip' });
    assert.equal(zeroRes.job.status, 'attention', zeroRes.job.message ?? '');
    assert.equal(zeroRes.state.exposure.skhynixNetShares, '0');

    await engine.reconcile({}, { requestId: 'req-zero-reconcile' });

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
    await engine.saveConfig({ makerVenue: 'bitget', hynixRatio: 0 }, { requestId: 'l234-role' });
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
  let blocked = true;
  const engine = await setupConfiguredEngine(dir, harness, {
    checkL205Conflict: ({ venue, symbols }: { venue: string; symbols: string[] }) =>
      blocked && venue === 'binance' && symbols.includes(KORU_SYMBOL)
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
      () => engine.handoff({ mode: 'sync_remote', accountId: 'binance-dedicated', confirmed: true }, { requestId: 'req-ho-rev' }),
      (err: unknown) => err instanceof BitgetKoruError && err.code === 'positions_changed_during_handoff',
    );

    harness.venues.binance.positions = [{ symbol: KORU_SYMBOL, signedQty: '-50', markPx: '100' }];
    await engine.handoff({ mode: 'sync_remote', accountId: 'binance-dedicated', confirmed: true }, { requestId: 'req-ho-sync' });
    assert.equal(engine.stateView().accounts.binance.ownedQtyBySymbol.KORUUSDT, '0');
    assert.equal((await engine.previewClose({ fullClose: true })).ok, false);
    blocked = false;
    const seed = await execWithPreview(engine, 'open', { targetKoruUsd: 10_005, sliceUsd: 12_000 }, { requestId: 'req-seed' });
    assert.equal(seed.job.status, 'completed', seed.job.message ?? '');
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

for (const makerVenue of ['binance', 'bitget'] as const) {
  for (const first of ['not_found', 'error_500', 'always_missing'] as const) {
    test(`重启仅落盘 intent，${makerVenue} 首查 ${first} 仍按客户号撤余复查，不续发`, async t => {
      const dir = makeTempDir();
      const file = join(dir, BITGET_KORU_DB_FILE);
      const snapshot = join(dir, 'before-ack.sqlite');
      const keep = setInterval(() => {}, 1000);
      t.after(() => { clearInterval(keep); rmSync(dir, { recursive: true, force: true }); });
      const h = createFakeBitgetKoruHarness();
      const fetch = h.fetch;
      h.behavior.placeMode = () => ({ fillQty: '0', stayLive: true });
      let crashed = false;
      h.fetch = async (url, init) => {
        if (crashed) throw new Error('模拟进程已退出');
        const response = await fetch(url, init);
        // 交易所已收到 Maker，进程尚未见 ACK。完整快照保留当时的任务、持仓与全部原号证据。
        if (h.orders.length) {
          const db = new DatabaseSync(file);
          try { db.prepare('VACUUM INTO ?').run(snapshot); } finally { db.close(); }
          crashed = true;
          throw new Error('挂单已到交易所，回执前中断');
        }
        return response;
      };
      const original = await setupConfiguredEngine(dir, h, { maxChaseAttempts: 1 });
      try {
        await original.saveConfig({ makerVenue, hynixRatio: 0 }, { requestId: 'intent-config' });
        await execWithPreview(original, 'open', { targetKoruUsd: 1001 }, { requestId: 'intent-open' });
      } finally { original.close(); }
      assert.equal(crashed, true);
      assert.equal(h.orders.length, 1);
      const maker = h.orders[0];
      assert.equal(maker.venue, makerVenue);
      assert.equal(maker.status, 'live');
      copyFileSync(snapshot, file);
      const store = openBitgetKoruStore(dir, h.now);
      const calls: { op: string; id: string | null }[] = [];
      let canceled = false;
      h.behavior.queryMode = () => first === 'always_missing' ? 'not_found' : canceled ? 'normal' : first;
      h.fetch = async (url, init) => {
        const { pathname, searchParams } = new URL(url);
        const bn = pathname === '/fapi/v1/order';
        const cancel = (bn && init.method === 'DELETE') || pathname.endsWith('/mix/order/cancel-order');
        const query = (bn && init.method === 'GET') || pathname.endsWith('/mix/order/detail');
        if (cancel || query) {
          const body = !bn && cancel ? JSON.parse(String(init.body)) : null;
          const id = body ? body.clientOid ?? body.orderId : searchParams.get('origClientOrderId')
            ?? searchParams.get('clientOid') ?? searchParams.get('orderId');
          calls.push({ op: cancel ? 'cancel' : 'query', id });
          if (cancel && !canceled) {
            if (first !== 'always_missing') h.appendFill(maker, '3', maker.price);
            canceled = true;
          }
        }
        return fetch(url, init);
      };
      const engine = createBitgetKoruEngine({ dataDir: dir, store, fetch: h.fetch, now: h.now, handoffMinGapMs: 5 });
      try {
        const intent = store.getOrder(maker.clOrdId)!;
        assert.equal(intent.status, 'intent');
        assert.equal(intent.remoteOrdId, null);
        assert.equal(intent.acceptedAt, undefined);
        assert.ok(intent.lastPossibleSendAt);
        await engine.tickAuto();
        assert.deepEqual(calls.slice(0, 2), [{ op: 'query', id: maker.clOrdId }, { op: 'cancel', id: maker.clOrdId }]);
        assert.equal(calls[2]?.op, 'query');
        assert.ok(calls[2].id === maker.clOrdId || calls[2].id === maker.ordId);
        assert.equal(maker.status, 'canceled');
        assert.equal(store.getJob(intent.jobId)?.status, 'attention');
        if (first === 'always_missing') {
          // 撤单成功本身不是未成交证明。即使随后连续查无、真实仓位为零，也须保留受理证据。
          h.advance(130_000);
          for (let n = 0; n < 3; n++) {
            const rec = await engine.reconcile({}, { requestId: 'intent-missing-' + n });
            assert.equal(rec.job.status, 'attention');
            assert.deepEqual(store.listUnresolvedOrders().map(o => o.clOrdId), [maker.clOrdId]);
            assert.ok(engine.l205Claims().some(c => c.venue === makerVenue && c.attention && c.inFlight));
          }
        } else {
          assert.equal(store.getOrder(maker.clOrdId)?.bookedFilledQty, '3');
          assert.equal(store.listUnresolvedOrders().length, 0);
          assert.equal(store.getAccountPosition(makerVenue, h.venues[makerVenue].uid)?.ownedQtyBySymbol[KORU_SYMBOL], '3');
        }
        await engine.tickAuto();
        assert.equal(h.placedRequests.length, 1);
      } finally {
        engine.close();
        store.close();
      }
    });
  }
}

test('restart recovery marks unresolved orders AND running jobs with 0 unresolved orders attention, L233 handoff works', async () => {
  const dir = makeTempDir();
  const harness = createFakeBitgetKoruHarness();
  const engine1 = await setupConfiguredEngine(dir, harness);
  await engine1.saveConfig({ makerVenue: 'bitget' }, { requestId: 'original-role' });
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
    JSON.stringify({ id: 'bgj-crash-mid', requestId: 'req-crash-mid', action: 'open', status: 'running', schedule: { intervalSec: 30, total: 3, completed: 1, nextAt: tNow + 30000 }, message: null, targetKoruUsd: 5000, targetKoruShares: '50', counterVenue: 'binance', l084Exempt: false, stopRequested: false, orders: [], createdAt: tNow, updatedAt: tNow }),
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
    assert.equal(crashedJob?.schedule?.nextAt, null);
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

    const res = await execWithPreview(engine, 'open', { targetKoruUsd: 5_000, intervalSec: 0 }, { requestId: 'req-io-fail' });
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
    await engine.saveConfig({ makerVenue: 'bitget' }, { requestId: 'guard-role' });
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
    assert.equal((await engine.previewRebalance({})).ok, false);
    const reb = await execWithPreview(engine, 'open', { targetKoruUsd: 5_000 }, { requestId: 'r-reb-quota' });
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
    await execWithPreview(engine, 'repair', { mode: 'reduce_residual' }, { requestId: 'r-trim' });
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
    await eng2.saveConfig({ makerVenue: 'bitget', hynixRatio: 0 }, { requestId: 'r2-role' });
    h2.behavior.placeMode = v => v === 'binance' ? 'custom_reject' : 'fill';
    const seed = await execWithPreview(eng2, 'open', { targetKoruUsd: 10_005, sliceUsd: 12_000 }, { requestId: 'r2-seed' });
    assert.equal(seed.job.status, 'attention');
    h2.behavior.placeMode = undefined;
    await eng2.reconcile({}, { requestId: 'r2-reconcile' });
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
    assert.equal(c1.job.status, 'completed', c1.job.message ?? '');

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

async function withEngine(
  run: (engine: Awaited<ReturnType<typeof setupConfiguredEngine>>, h: ReturnType<typeof createFakeBitgetKoruHarness>, dir: string) => Promise<void>,
  opts: Record<string, unknown> = {},
) {
  const dir = makeTempDir();
  const h = createFakeBitgetKoruHarness();
  const engine = await setupConfiguredEngine(dir, h, opts);
  try { await run(engine, h, dir); } finally {
    engine.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

test('L039 实成后丢回执，重启和三次查无不能把自己的成交变为外仓或释放占用', async () => {
  const dir = makeTempDir();
  const h = createFakeBitgetKoruHarness();
  const fetch = h.fetch;
  h.fetch = async (url, init) => {
    const response = await fetch(url, init);
    if (String(url).includes('/order/place-order')) throw new Error('lost response after fill');
    return response;
  };
  h.behavior.queryMode = () => 'not_found';
  let e = await setupConfiguredEngine(dir, h);
  try {
    await e.saveConfig({ makerVenue: 'bitget', hynixRatio: 0 }, { requestId: 'lost-role' });
    const lost = await execWithPreview(e, 'open', { targetKoruUsd: 20_000, sliceUsd: 25_000 }, { requestId: 'lost' });
    assert.equal(lost.job.status, 'attention', lost.job.message ?? '');
    assert.equal(h.orders[0]?.filledQty, '199.9');
    assert.equal((await e.previewOpen({ targetKoruUsd: 5000 })).ok, false);
    await assert.rejects(() => execWithPreview(e, 'open', { targetKoruUsd: 5000 }, { requestId: 'different' }));
    h.advance(130_000);
    await e.refreshMarket({ force: true });
    e.close();
    e = createBitgetKoruEngine({ dataDir: dir, fetch: h.fetch, now: h.now, handoffMinGapMs: 5 });
    await e.refreshMarket({ force: true });
    for (let i = 0; i < 3; i++) {
      const rec = await e.reconcile({}, { requestId: 'lost-' + i });
      assert.equal(rec.job.status, 'attention');
      assert.ok(e.l205Claims().some(c => c.venue === 'bitget' && c.inFlight && c.attention && c.symbols.includes(KORU_SYMBOL)));
    }
    assert.equal(h.orders.length, 1);
    assert.equal((await e.previewRebalance({})).ok, false);
    await assert.rejects(() => e.handoff({ mode: 'sync_remote', accountId: 'bitget-dedicated', confirmed: true }, { requestId: 'no-adopt' }));
    h.behavior.queryMode = undefined;
    for (let i = 0; i < 2; i++) {
      const rec = await e.reconcile({}, { requestId: 'found-' + i });
      assert.equal(rec.state.exposure.koruBitgetLongShares, '199.9');
      assert.equal((await e.previewOpen({ targetKoruUsd: 5000 })).ok, false);
    }
    assert.equal(h.orders.length, 1);
  } finally {
    e.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('开平按单边限额分批，Maker 只减不跨价，调仓不能从空仓或平衡仓开新单', async () => {
  await withEngine(async (e, h) => {
    await e.saveConfig({ makerVenue: 'bitget', maxDeviationUsd: 25_000 }, { requestId: 'sliced-role' });
    await assert.rejects(() => execWithPreview(e, 'rebalance', {}, { requestId: 'no-open' }));
    const params = { targetKoruUsd: 20_000, sliceUsd: 5000 };
    const pre = await e.previewOpen(params);
    // 25 bp 两腿上沿预留也不能超过单批上限，199.9 股须拆 5 批。
    assert.equal(pre.sliceCount, 5);
    assert.ok(pre.legs.filter(l => l.symbol === KORU_SYMBOL).every(l => Number(l.budgetPrice) * 39.98 <= 5000));
    assert.equal(pre.totalHynixUsd, Math.round(pre.legs.filter(l => l.symbol !== KORU_SYMBOL).reduce((n, l) => n + l.notionalUsd, 0) * 100) / 100);
    assert.ok(pre.totalHynixUsd > 59_000);
    const opened = await execWithPreview(e, 'open', params, { requestId: 'sliced' });
    assert.equal(opened.job.status, 'completed', opened.job.message ?? '');
    assert.equal(opened.state.exposure.koruBitgetLongShares, '199.9');
    assert.equal(h.orders.length, 30);
    assert.equal((await e.previewRebalance({})).ok, false);
    await assert.rejects(() => execWithPreview(e, 'rebalance', { targetKoruUsd: 20_000 }, { requestId: 'no-add' }));
    const half = await e.previewClose({ closeKoruUsd: 10_000 });
    assert.equal(half.totalKoruShares, '99.95');
    const paramsClose = { fullClose: true, sliceUsd: 5000 };
    const close = await e.previewClose(paramsClose);
    assert.equal(close.sliceCount, 5);
    const closed = await execWithPreview(e, 'close', paramsClose, { requestId: 'close-sliced' });
    assert.equal(closed.job.status, 'completed', closed.job.message ?? '');
    assert.equal(closed.state.exposure.koruBitgetLongShares, '0');
    assert.equal(closed.state.exposure.koruCounterShortShares, '0');
    assert.equal(h.orders.length, 60);
    assert.equal(new Set(h.orders.map(o => o.clOrdId)).size, 60);
    for (const o of h.orders.filter(o => o.symbol === KORU_SYMBOL)) {
      if (o.venue === 'bitget') assert.ok(Number(o.qty) * Number(o.price) <= 5000);
      if (o.reduceOnly) {
        assert.equal(Number(o.price), o.venue === 'bitget' ? 100.1 : 0);
        assert.equal(o.orderType, o.venue === 'bitget' ? 'post_only' : 'market');
      }
    }
  });
});

test('两组同步在挂时零成交不发市价，KORU 部成按实成对冲，海力士不套用首腿比例', async () => {
  await withEngine(async (e, h) => {
    const params = { targetKoruUsd: 20_000, sliceUsd: 5000 };
    h.behavior.placeMode = () => ({ fillQty: '0' });
    const zero = await execWithPreview(e, 'open', params, { requestId: 'zero' });
    assert.equal(zero.job.status, 'stopped');
    assert.deepEqual(h.orders.map(o => o.orderType), ['post_only', 'post_only']);
    h.behavior.placeMode = (v, b) => v === 'binance' && b.symbol === KORU_SYMBOL ? { fillQty: '20' } : 'fill';
    const partial = await execWithPreview(e, 'open', params, { requestId: 'clip' });
    assert.equal(partial.job.status, 'attention');
    assert.equal(partial.state.exposure.koruCounterShortShares, '20');
    assert.equal(partial.state.exposure.koruBitgetLongShares, '20');
    const shield = h.orders.slice(2).find(o => o.venue === 'binance' && o.symbol !== KORU_SYMBOL)!;
    assert.ok(Number(shield.qty) * Number(shield.price) > 2900);
    assert.ok(h.orders.slice(2).filter(o => o.venue === 'bitget').every(o => o.orderType === 'market'));
    assert.equal(partial.state.exposure.balanced, true);
  });
});

test('平仓对手腿零成交保留待核，禁止续批与新开仓', async () => {
  await withEngine(async (e, h) => {
    await execWithPreview(e, 'open', { targetKoruUsd: 10_000 }, { requestId: 'seed' });
    h.behavior.placeMode = v => v === 'bitget' ? { fillQty: '0' } : 'fill';
    const before = h.orders.length;
    const close = await execWithPreview(e, 'close', { fullClose: true, sliceUsd: 5000 }, { requestId: 'broken' });
    assert.equal(close.job.status, 'attention');
    assert.equal(close.state.exposure.balanced, false);
    assert.equal((await e.previewOpen({ targetKoruUsd: 5000 })).ok, false);
    assert.equal(h.orders.length, before + 4);
  });
});

test('缺口缩小后拒绝旧补腿预览，调仓仅按剩余差额只减', async () => {
  await withEngine(async (e, h) => {
    await e.saveConfig({ makerVenue: 'bitget', hynixRatio: 0 }, { requestId: 'repair-role' });
    h.behavior.placeMode = v => v === 'binance' ? 'custom_reject' : 'fill';
    await execWithPreview(e, 'open', { targetKoruUsd: 20_000, sliceUsd: 25_000 }, { requestId: 'seed' });
    h.behavior.placeMode = undefined;
    await e.reconcile({}, { requestId: 'clear' });
    const mode = 'hedge_missing';
    const pre = await e.previewRepair({ mode });
    assert.equal(pre.ok, true, pre.blockers.join(' '));
    assert.equal(pre.totalKoruShares, '199.9');
    assert.equal((await e.previewRepair({ mode, accountId: 'bitget-dedicated' })).ok, false);
    const reduced = await execWithPreview(e, 'close', { closeKoruUsd: 10_005, sliceUsd: 15_000 }, { requestId: 'shrink' });
    assert.equal(reduced.state.exposure.koruBitgetLongShares, '99.9');
    await e.reconcile({}, { requestId: 'clear-shrink' });
    await assert.rejects(() => e.executeRepair({
      mode, previewId: pre.previewId, requestDigest: pre.requestDigest,
      expectedTermsRevision: pre.expectedTermsRevision, expectedTermsHash: pre.requiresTermsHash,
    }, { requestId: 'old-repair' }), (err: unknown) => err instanceof BitgetKoruError && err.code === 'preview_stale');
    const trim = await execWithPreview(e, 'rebalance', {}, { requestId: 'trim' });
    assert.equal(trim.job.status, 'completed', trim.job.message ?? '');
    assert.equal(trim.state.exposure.koruBitgetLongShares, '0');
    assert.ok(h.orders.slice(1).every(o => o.reduceOnly && o.venue === 'bitget'));
  });
});

test('全仓已有 MM 叠加预计增量，可用额为零和单向反向外仓均禁止首单', async () => {
  await withEngine(async (e, h) => {
    const params = { targetKoruUsd: 20_000 };
    h.venues.bitget.equityUsd = 2400;
    h.venues.bitget.availableUsd = 1000;
    h.behavior.balanceMmOverride = { bitget: '800' };
    await e.refreshMarket({ force: true });
    const pre = await e.previewOpen(params);
    assert.equal(pre.ok, false);
    assert.equal(pre.projectedRisk.lagGuardStatus, 'blocked');
    assert.ok(pre.projectedRisk.bitgetMmUsd > 1130);
    assert.ok(Math.abs(pre.projectedRisk.preShockBufferPct! - 6.34) < 0.05);
    h.venues.bitget.equityUsd = h.venues.bitget.availableUsd = 25_000;
    h.venues.binance.availableUsd = 0;
    await e.refreshMarket({ force: true });
    const blocked = await e.previewOpen(params);
    assert.match(blocked.blockers.join(' '), /binance.*可用保证金不足/);
    await assert.rejects(() => execWithPreview(e, 'open', params, { requestId: 'no-margin' }));
    h.venues.binance.availableUsd = 25_000;
    h.venues.binance.positions = [{ symbol: KORU_SYMBOL, signedQty: '50' }];
    await e.refreshMarket({ force: true });
    assert.match((await e.previewOpen(params)).blockers.join(' '), /反向外仓/);
    assert.equal(h.orders.length, 0);
  });
});

test('未使用护盾合约陈旧不阻断，实发价格超滑点拒绝，过期快照失效', async () => {
  await withEngine(async (e, h) => {
    await e.saveConfig({ hynixSplitMode: 'skhynix_only' }, { requestId: 'one-shield' });
    h.behavior.legBookTsOffsetMs = { 'binance:SKHYUSDT': -20_000 };
    await e.refreshMarket({ force: true });
    const params = { targetKoruUsd: 5000 };
    const pre = await e.previewOpen(params);
    assert.equal(pre.ok, true, pre.blockers.join(' '));
    assert.equal(pre.legs.length, 4);
    h.behavior.bookPrices = { KORUUSDT: { bid: '80', ask: '80.05', mark: '80.02', index: '80.02' } };
    const moved = await e.executeOpen({
      ...params, previewId: pre.previewId, requestDigest: pre.requestDigest,
      expectedTermsRevision: pre.expectedTermsRevision, expectedTermsHash: pre.requiresTermsHash,
    }, { requestId: 'moved' });
    assert.equal(moved.job.status, 'failed');
    assert.match(moved.job.message ?? '', /滑点/);
    assert.equal(h.orders.length, 0);
    h.behavior.bookPrices = undefined;
    h.setNow(Date.parse('2027-01-05T00:00:00Z'));
    await e.refreshMarket({ force: true });
    const expired = await e.previewOpen(params);
    assert.equal(expired.ok, false);
    assert.match(expired.blockers.join(' '), /快照/);
    await assert.rejects(() => e.saveConfig({ dividendTerms: { confirmed: true } }, { requestId: 'late-confirm' }), /快照已过期/);
  });
});

test('首笔成交后时间前进 90 秒，不用旧盘口续发', async () => {
  await withEngine(async (e, h) => {
    h.behavior.onPlaceHook = () => h.advance(90_000);
    const result = await execWithPreview(e, 'open', { targetKoruUsd: 5000 }, { requestId: 'stale' });
    assert.equal(result.job.status, 'attention');
    assert.equal(h.orders.length, 1);
    assert.match(result.job.message ?? '', /过期/);
  });
});

test('急停在途 Maker 仍撤余，无后续新单或活动挂单', async () => {
  await withEngine(async (e, h) => {
    let stopping: ReturnType<typeof e.stopJob> | undefined;
    h.behavior.placeMode = () => ({ fillQty: '0', stayLive: true });
    h.behavior.onPlaceHook = () => {
      if (h.placedRequests.length === 2) setTimeout(() => { stopping = e.stopJob({}, { requestId: 'stop-live' }); }, 1);
    };
    const result = await execWithPreview(e, 'open', { targetKoruUsd: 10_000 }, { requestId: 'live' });
    assert.ok(stopping);
    const stop = await stopping;
    assert.equal(stop.job?.id, result.job.id);
    assert.equal(h.orders.length, 2);
    assert.ok(h.orders.every(o => o.status === 'canceled' && o.orderType === 'post_only'));
    assert.notEqual(result.job.status, 'completed');
  }, { chaseWaitMs: 250 });
});

test('占用配额期间停止，锁内不得受理任务或发送订单', async () => {
  let release!: () => void;
  let entered!: () => void;
  const started = new Promise<void>(r => { entered = r; });
  const wait = new Promise<void>(r => { release = r; });
  await withEngine(async (e, h) => {
    const opening = execWithPreview(e, 'open', { targetKoruUsd: 5000 }, { requestId: 'waiting' });
    await started;
    await assert.rejects(() => e.handoff({ mode: 'flat_confirm' }, { requestId: 'busy', sessionId: 'session' }), /正在处理/);
    assert.equal((await e.tradeRequest('bg-handoff', 'busy', 'session'))?.state, 'rejected');
    await e.stopJob({}, { requestId: 'stop-before' });
    release();
    await assert.rejects(opening, /受理前已停止/);
    assert.equal(h.orders.length, 0);
  }, { reserveL205Quota: async () => { entered(); await wait; return { blocked: false }; } });
});

test('交易账户导入按两所来源绑定，单号清除原专户，不复制密钥，不发单，按原号重放', async () => {
  const bg = { uid: `engine-bg-${process.pid}`, apiKey: 'native-bg-key', apiSecret: 'native-bg-secret', passphrase: 'native-bg-pass' };
  const bn = { uid: `engine-bn-${process.pid}`, apiKey: 'oil-bn-key', apiSecret: 'oil-bn-secret', accountType: 'standard' };
  let available = true;
  const loaders = {
    nativeBitget: { load: () => available ? bg : null },
    oilBinance: { load: () => bn },
  };
  await withEngine(async (e, h, dir) => {
    const { trading } = e.stateView().accounts;
    assert.deepEqual(trading.map(a => [a.venue, a.source, a.accountMode, a.bound]), [
      ['bitget', 'native', 'cross', false], ['binance', 'oil', 'standard', false],
    ]);
    const request = (index: number) => ({ source: trading[index].source, importId: trading[index].importId });
    const first = await e.configureBitgetAccount(request(0), { requestId: 'bg-import' });
    assert.equal(first.accounts.bitget.accountId, 'bitget-native');
    assert.equal(first.accounts.bitget.configured, true);
    assert.deepEqual(await e.configureBitgetAccount(request(0), { requestId: 'bg-import' }), first);
    const second = await e.configureBinanceAccount({ ...request(1), accountMode: 'portfolio-margin' }, { requestId: 'bn-import' });
    assert.equal(second.accounts.binance.accountMode, 'standard');
    assert.equal(second.accounts.binance.source, 'oil');
    assert.equal(second.accounts.binance.configured, true);
    assert.ok(second.accounts.trading.every(a => a.bound));
    const file = readFileSync(join(dir, EXDIV_BITGET_KORU_ACCOUNTS_FILE), 'utf8');
    assert.equal(JSON.parse(file).bitget, null);
    assert.equal(JSON.parse(file).binance, null);
    for (const a of [bg, bn]) {
      for (const value of [a.apiKey, a.apiSecret, a.uid]) assert.ok(!(JSON.stringify(second) + file).includes(value));
    }
    available = false;
    assert.equal(e.stateView().accounts.bitget.status, 'unavailable');
    assert.equal(e.stateView().accounts.trading.some(a => a.venue === 'bitget'), false);
    assert.equal(h.orders.length, 0);
  }, loaders);
});

test('导入前或核验中换密钥、远端 UID 失配、只读及来源撤销均不替换原专户', async () => {
  const bg = { uid: `engine-bg-${process.pid}`, apiKey: 'bg-trading-key', apiSecret: 'bg-secret', passphrase: 'bg-pass' };
  let readOnly = false;
  await withEngine(async (e, h, dir) => {
    const file = join(dir, EXDIV_BITGET_KORU_ACCOUNTS_FILE);
    const original = readFileSync(file, 'utf8');
    const selection = () => ({ source: 'native', importId: e.stateView().accounts.trading[0].importId });
    const stale = selection();
    bg.apiSecret = 'new-secret';
    await assert.rejects(e.configureBitgetAccount(stale, { requestId: 'stale' }), { code: 'trading_account_changed' });
    const running = e.configureBitgetAccount(selection(), { requestId: 'changed' });
    bg.passphrase = 'new-pass';
    await assert.rejects(running, { code: 'trading_account_changed' });
    h.venues.bitget.uid = 'another-uid';
    await assert.rejects(e.configureBitgetAccount(selection(), { requestId: 'uid' }), { code: 'trading_account_changed' });
    h.venues.bitget.uid = bg.uid;
    h.venues.bitget.readOnly = true;
    await assert.rejects(e.configureBitgetAccount(selection(), { requestId: 'readonly' }), { code: 'read_only_key_rejected' });
    const previous = selection();
    readOnly = true;
    assert.deepEqual(e.stateView().accounts.trading, []);
    await assert.rejects(e.configureBitgetAccount(previous, { requestId: 'revoked' }), { code: 'platform_account_missing' });
    assert.equal(e.stateView().accounts.bitget.accountId, 'bitget-dedicated');
    assert.equal(readFileSync(file, 'utf8'), original);
    assert.equal(h.orders.length, 0);
  }, { nativeBitget: { load: () => bg }, readAssetReadOnlyKeys: () => ({ bitgetApiKeys: readOnly ? [bg.apiKey] : [] }) });
});

test('托管 Binance 统一账户按来源核验，模式更改后不复用原绑定', async () => {
  const dir = makeTempDir();
  const h = createFakeBitgetKoruHarness();
  let accountType: 'portfolio-margin' | 'standard' = 'portfolio-margin';
  const paths: string[] = [];
  const engine = createBitgetKoruEngine({
    dataDir: dir, now: h.now,
    oilBinance: { load: () => ({ uid: h.venues.binance.uid, apiKey: 'oil-key', apiSecret: 'oil-secret', accountType }) },
    fetch: async (url, init) => {
      const path = new URL(url).pathname;
      paths.push(path);
      const response = await h.fetch(url, init);
      if (path !== '/sapi/v1/account/apiRestrictions') return response;
      const permissions = await response.json() as Record<string, unknown>;
      return Response.json({ ...permissions, enableFutures: false, enablePortfolioMarginTrading: true });
    },
  });
  try {
    const { importId, source } = engine.stateView().accounts.trading[0];
    const result = await engine.configureBinanceAccount({ importId, source }, { requestId: 'pm-import' });
    assert.equal(result.accounts.binance.accountMode, 'portfolio-margin');
    assert.equal(result.accounts.binance.configured, true);
    assert.ok(paths.includes('/papi/v1/um/accountConfig'));
    accountType = 'standard';
    assert.equal(engine.stateView().accounts.binance.status, 'unavailable');
    assert.equal(engine.stateView().accounts.trading[0].bound, false);
  } finally {
    engine.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('导入写入新绑定失败时原专户记录和凭据一并保留', async () => {
  await withEngine(async (e, h, dir) => {
    const db = new DatabaseSync(join(dir, 'exdiv-bitget-koru.sqlite'));
    try {
      db.exec(`CREATE TRIGGER reject_import BEFORE INSERT ON pool_accounts WHEN new.kind = 'native'
        BEGIN SELECT RAISE(ABORT, 'reject import'); END;`);
      const { importId, source } = e.stateView().accounts.trading[0];
      await assert.rejects(e.configureBitgetAccount({ source, importId }, { requestId: 'db-failure' }), /reject import/);
      assert.equal(e.stateView().accounts.bitget.accountId, 'bitget-dedicated');
      assert.equal(e.stateView().accounts.bitget.configured, true);
      assert.equal(h.orders.length, 0);
    } finally {
      db.close();
    }
  }, { nativeBitget: { load: () => ({ uid: `engine-bg-${process.pid}`, apiKey: 'native-key', apiSecret: 'native-secret', passphrase: 'native-pass' }) } });
});

function nativeLoader(uid: string) {
  return { load: () => ({ uid, apiKey: 'native-key', apiSecret: 'native-secret', passphrase: 'native-pass' }) };
}

test('账本锁停时禁止导入其他 UID，保留空仓专户的 L205 待核占用', async () => {
  const dir = makeTempDir();
  const h = createFakeBitgetKoruHarness();
  const store = openBitgetKoruStore(dir, h.now);
  const seed = await setupConfiguredEngine(dir, h, { store });
  seed.close();
  store.saveLedgerState({ ...store.getLedgerState(), ledgerBlocked: true, ledgerBlockedReason: '收尾写盘失败' });
  const e = createBitgetKoruEngine({ dataDir: dir, store, fetch: h.fetch, now: h.now, nativeBitget: nativeLoader('bg-uid-20002') });
  try {
    const original = readFileSync(join(dir, EXDIV_BITGET_KORU_ACCOUNTS_FILE), 'utf8');
    const claims = e.l205Claims();
    assert.ok(claims.some(c => c.uid === h.venues.bitget.uid && !c.owning && c.attention));
    h.venues.bitget.uid = 'bg-uid-20002';
    const { importId, source } = e.stateView().accounts.trading[0];
    await assert.rejects(e.configureBitgetAccount({ source, importId }, { requestId: 'blocked' }), { code: 'ledger_blocked' });
    assert.deepEqual(e.l205Claims(), claims);
    assert.equal(e.stateView().accounts.bitget.accountId, 'bitget-dedicated');
    assert.equal(readFileSync(join(dir, EXDIV_BITGET_KORU_ACCOUNTS_FILE), 'utf8'), original);
  } finally {
    e.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('导入回执插入失败时整笔回滚，补写快照失败仍按原号回读已受理绑定', async () => {
  await withEngine(async (e, h, dir) => {
    const db = new DatabaseSync(join(dir, 'exdiv-bitget-koru.sqlite'));
    const ctx = { requestId: 'atomic-import', sessionId: 'session' };
    const { importId, source } = e.stateView().accounts.trading[0];
    const run = () => e.configureBitgetAccount({ importId, source }, ctx);
    try {
      db.exec(`CREATE TRIGGER fail_receipt BEFORE INSERT ON trade_requests WHEN new.state = 'accepted'
        BEGIN SELECT RAISE(ABORT, 'reject receipt'); END;`);
      await assert.rejects(run(), /reject receipt/);
      assert.equal(e.stateView().accounts.bitget.accountId, 'bitget-dedicated');
      assert.equal(e.stateView().accounts.bitget.configured, true);
      assert.equal(await e.tradeRequest('bg-account-bitget', ctx.requestId, ctx.sessionId), null);
      db.exec(`DROP TRIGGER fail_receipt;
        CREATE TRIGGER fail_snapshot BEFORE UPDATE ON trade_requests BEGIN SELECT RAISE(ABORT, 'reject snapshot'); END;`);
      await assert.rejects(run(), /reject snapshot/);
      assert.equal((await e.tradeRequest('bg-account-bitget', ctx.requestId, ctx.sessionId))?.state, 'accepted');
      assert.equal((await run()).accounts.bitget.accountId, 'bitget-native');
      assert.equal(h.orders.length, 0);
    } finally { db.close(); }
  }, { nativeBitget: nativeLoader(`engine-bg-${process.pid}`) });
});

test('同 UID 完整开平后导入，保留费用和历史，再开仓展示新账户来源', async () => {
  const dir = makeTempDir();
  const h = createFakeBitgetKoruHarness();
  const store = openBitgetKoruStore(dir, h.now);
  const uid = h.venues.bitget.uid;
  const e = await setupConfiguredEngine(dir, h, { store, nativeBitget: nativeLoader(uid) });
  try {
    await execWithPreview(e, 'open', { targetKoruUsd: 5000 }, { requestId: 'open-before' });
    const close = await execWithPreview(e, 'close', { fullClose: true }, { requestId: 'close-before' });
    assert.equal(close.job.status, 'completed');
    const before = store.getAccountPosition('bitget', uid)!;
    assert.equal(before.accountId, 'bitget-dedicated');
    const { importId, source } = e.stateView().accounts.trading[0];
    await e.configureBitgetAccount({ importId, source }, { requestId: 'switch-source' });
    const after = store.getAccountPosition('bitget', uid)!;
    assert.deepEqual(after, { ...before, accountId: 'bitget-native', accountSource: 'native',
      revision: before.revision + 1, updatedAt: after.updatedAt });
    await e.refreshMarket({ force: true });
    const reopened = await execWithPreview(e, 'open', { targetKoruUsd: 5000 }, { requestId: 'open-after' });
    assert.equal(reopened.job.status, 'completed');
    const rows = reopened.state.desk!.portfolio.rows.filter(r => r.venue === 'bitget');
    assert.ok(rows.length && rows.every(r => r.account === 'bitget-native'));
    const closed = await execWithPreview(e, 'close', { fullClose: true }, { requestId: 'close-after' });
    assert.equal(closed.job.status, 'completed');
    const flat = store.getAccountPosition('bitget', uid)!;
    await e.configureBitgetAccount({ source: 'dedicated', apiKey: 'bg-key-1', apiSecret: 'bg-secret-1',
      passphrase: 'bg-passphrase-1' }, { requestId: 'back-to-dedicated' });
    const restored = store.getAccountPosition('bitget', uid)!;
    assert.deepEqual(restored, { ...flat, accountId: 'bitget-dedicated', accountSource: 'dedicated',
      revision: flat.revision + 1, updatedAt: restored.updatedAt });
    await e.refreshMarket({ force: true });
    const again = await execWithPreview(e, 'open', { targetKoruUsd: 5000 }, { requestId: 'open-dedicated' });
    assert.equal(again.job.status, 'completed');
    const dedicatedRows = again.state.desk!.portfolio.rows.filter(r => r.venue === 'bitget');
    assert.ok(dedicatedRows.length && dedicatedRows.every(r => r.account === 'bitget-dedicated'));
  } finally {
    e.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('专户清理失败时保留已受理的导入，重启提示并可重新核验清理', async t => {
  const dir = makeTempDir();
  const h = createFakeBitgetKoruHarness();
  const opts = { nativeBitget: nativeLoader(h.venues.bitget.uid) };
  let e = await setupConfiguredEngine(dir, h, opts);
  try {
    const { importId, source } = e.stateView().accounts.trading[0];
    const mock = t.mock.method(fsPromises, 'rename', async () => { throw new Error('模拟改名失败'); });
    syncBuiltinESMExports();
    try {
      const result = await e.configureBitgetAccount({ importId, source }, { requestId: 'cleanup' });
      assert.equal(result.accounts.trading[0].cleanupPending, true);
    } finally { mock.mock.restore(); syncBuiltinESMExports(); }
    e.close();
    e = createBitgetKoruEngine({ dataDir: dir, fetch: h.fetch, now: h.now, ...opts });
    assert.equal(e.stateView().accounts.bitget.accountId, 'bitget-native');
    const option = e.stateView().accounts.trading[0];
    assert.equal(option.cleanupPending, true);
    const cleaned = await e.configureBitgetAccount({ source, importId: option.importId }, { requestId: 'retry-cleanup' });
    assert.equal(cleaned.accounts.trading[0].cleanupPending, false);
    assert.equal(JSON.parse(readFileSync(join(dir, EXDIV_BITGET_KORU_ACCOUNTS_FILE), 'utf8')).bitget, null);
  } finally {
    e.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('首次导入交易账户无需凭据文件，重启仍按来源解析，换 UID 不跟随', async () => {
  const dir = makeTempDir();
  const h = createFakeBitgetKoruHarness();
  const bg = { uid: h.venues.bitget.uid, apiKey: 'native-key', apiSecret: 'native-secret', passphrase: 'native-pass' };
  const options = { dataDir: dir, now: h.now, fetch: h.fetch, nativeBitget: { load: () => bg } };
  let engine = createBitgetKoruEngine(options);
  try {
    const { importId, source } = engine.stateView().accounts.trading[0];
    await engine.configureBitgetAccount({ importId, source }, { requestId: 'first' });
    assert.equal(existsSync(join(dir, EXDIV_BITGET_KORU_ACCOUNTS_FILE)), false);
    engine.close();
    engine = createBitgetKoruEngine(options);
    assert.equal(engine.stateView().accounts.bitget.configured, true);
    bg.uid = 'replacement-uid';
    assert.equal(engine.stateView().accounts.bitget.status, 'unavailable');
    assert.equal(h.orders.length, 0);
  } finally {
    engine.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('有仓时切换为其他 UID 的 native 账户拒绝且保留持仓与占用', async () => {
  await withEngine(async (e, h) => {
    const opened = await execWithPreview(e, 'open', { targetKoruUsd: 5000 }, { requestId: 'seed' });
    const uid = h.venues.bitget.uid;
    h.venues.bitget.uid = 'bg-uid-20002';
    const importId = e.stateView().accounts.trading[0].importId;
    await assert.rejects(() => e.configureBitgetAccount({ source: 'native', importId }, { requestId: 'replace' }),
      (err: unknown) => err instanceof BitgetKoruError && err.code === 'account_has_position_or_unresolved');
    assert.equal(e.stateView().exposure.koruBitgetLongShares, opened.state.exposure.koruBitgetLongShares);
    assert.ok(e.l205Claims().some(c => c.venue === 'bitget' && c.uid === uid));
  }, { nativeBitget: { load: () => ({ uid: 'bg-uid-20002', apiKey: 'bg-k2', apiSecret: 'bg-s2', passphrase: 'bg-p2' }) } });
});

async function addOkx(e: ReturnType<typeof createBitgetKoruEngine>, n: number, accountId = 'okx-account-' + n) {
  return e.addOkxAccount({
    source: 'dedicated', accountId, apiKey: 'okx-key-' + n, apiSecret: 'okx-secret', passphrase: 'okx-pass',
  }, { requestId: 'link-' + accountId });
}

test('多户只减先按两侧共同步长取整，再分配持仓账户，IOC 按 Taker 计费', async () => {
  await withEngine(async (e, h) => {
    h.behavior.okxContractSpec = { 'KORU-USDT-SWAP': { lotSz: '1', minSz: '1' } };
    h.venues.okxByApiKey.set('okx-key-2', { ...h.venues.okxByApiKey.get('okx-key-1')!, uid: `71${process.pid}02`, positions: [] });
    await addOkx(e, 1);
    await addOkx(e, 2);
    await e.saveConfig({ counterVenue: 'okx', hynixRatio: 0 }, { requestId: 'okx-mode' });
    await e.refreshMarket({ force: true });
    for (const n of [1, 2]) {
      const opened = await execWithPreview(e, 'open', { targetKoruUsd: 301, accountId: 'okx-account-' + n }, { requestId: 'open-' + n });
      assert.equal(opened.job.status, 'completed', opened.job.message ?? '');
      if (n === 1) {
        const odd = await e.previewClose({ ratio: 0.5 });
        assert.deepEqual(odd.legs.map(l => l.shares), ['1', '1']);
      }
    }
    const pre = await e.previewClose({ ratio: 0.5, orderType: 'ioc' });
    assert.equal(pre.ok, true, pre.blockers.join(' '));
    assert.equal(pre.totalKoruShares, '3');
    assert.equal(pre.legs.filter(l => l.venue === 'okx').reduce((sum, l) => sum + Number(l.shares), 0), 3);
    assert.ok(pre.legs.every(l => l.orderType === 'ioc' && l.estimatedFeeUsd > 0));
    const done = await execWithPreview(e, 'close', { ratio: 0.5, orderType: 'ioc' }, { requestId: 'multi-trim' });
    assert.equal(done.job.status, 'completed', done.job.message ?? '');
    assert.equal(done.state.exposure.balanced, true);
    assert.equal(done.state.exposure.koruBitgetLongShares, '3');
  });
});

test('追价重读费率、余额和合约规则，任一恶化都不发第二笔', async () => {
  for (const mismatch of ['funding', 'available'] as const) {
    await withEngine(async (e, h) => {
      h.behavior.placeMode = (_v, _b, n) => {
        if (n > 1) return 'fill';
        if (mismatch === 'funding') h.behavior.fundingRateOverride = { 'bitget:KORUUSDT': { rate: 0.01, intervalHours: 8 } };
        else h.venues.binance.availableUsd = 0;
        return 'post_only_reject';
      };
      await e.saveConfig({ hynixRatio: 0 }, { requestId: 'chase-only' });
      const result = await execWithPreview(e, 'open', { targetKoruUsd: 5000 }, { requestId: mismatch });
      assert.equal(result.job.status, 'failed');
      assert.match(result.job.message ?? '', mismatch === 'funding' ? /资金费/ : /可用保证金不足/);
      assert.equal(h.placedRequests.length, 1);
    });
  }
});

test('锁内观察到新增同向仓位时拒绝旧平仓，刷新后 ADL 仍保留新增外仓', async () => {
  await withEngine(async (e, h, dir) => {
    await execWithPreview(e, 'open', { targetKoruUsd: 10_005, sliceUsd: 15_000 }, { requestId: 'open' });
    const params = { fullClose: true, accountId: 'binance-dedicated' };
    const pre = await e.previewClose(params);
    const row = h.venues.binance.positions!.find(p => p.symbol === KORU_SYMBOL)!;
    const count = h.placedRequests.length;
    row.signedQty = '-130';
    await assert.rejects(() => e.executeClose({ ...params, previewId: pre.previewId, requestDigest: pre.requestDigest },
      { requestId: 'stale-reduce' }), /远端实仓/);
    assert.equal(h.placedRequests.length, count);
    const db = new DatabaseSync(join(dir, 'exdiv-bitget-koru.sqlite'), { readOnly: true });
    try {
      const saved = db.prepare("SELECT json FROM account_positions WHERE venue = 'binance'").get();
      assert.equal(JSON.parse(String(saved?.json)).knownPeerOwnedBySymbol[KORU_SYMBOL], '30');
    } finally { db.close(); }
    // 拒单后、任何额外刷新之前发生 ADL。锁内看到的 30 股外仓必须已保存。
    row.signedQty = '-100';
    await e.refreshMarket({ force: true });
    assert.equal((await e.previewClose(params)).totalKoruShares, '70');
    assert.equal((await e.previewClose({ fullClose: true })).ok, false);
  });
});

test('OKX 专户拒绝占用有仓账户或预留平台编号，拒绝与交接成功均可查原号', async () => {
  await withEngine(async (e, h) => {
    await execWithPreview(e, 'open', { targetKoruUsd: 5000 }, { requestId: 'open' });
    for (const id of ['bitget-dedicated', 'binance-dedicated', 'binance-native', 'okx-oil']) {
      await assert.rejects(() => addOkx(e, 1, id), (err: unknown) => err instanceof BitgetKoruError && err.code === 'duplicate_account_id');
    }
    assert.equal(e.stateView().accounts.okx.length, 0);
    assert.equal(Number(e.stateView().exposure.koruBitgetLongShares),
      h.orders.filter(o => o.symbol === KORU_SYMBOL && o.venue === 'bitget').reduce((s, o) => s + Number(o.filledQty), 0));
    const sessionId = 'owner';
    for (const accountId of ['bitget-dedicated', 'missing']) {
      const requestId = 'fail-' + accountId;
      await assert.rejects(() => e.handoff({ mode: 'flat_confirm', accountId }, { requestId, sessionId }));
      assert.equal((await e.tradeRequest('bg-handoff', requestId, sessionId))?.state, 'rejected');
    }
    const requestId = 'confirmed';
    const input = { mode: 'sync_remote', accountId: 'bitget-dedicated', confirmed: true };
    const result = await e.handoff(input, { requestId, sessionId });
    assert.equal((await e.tradeRequest('bg-handoff', requestId, sessionId))?.referenceId, result.job.id);
    assert.equal((await e.handoff(input, { requestId, sessionId })).job.id, result.job.id);
  });
});

test('切换对手所后按实际持仓户只减，旧版 OKX 占用仅禁止新风险', async () => {
  await withEngine(async (e, h) => {
    await addOkx(e, 1);
    const params = { targetKoruUsd: 5000 };
    await e.refreshMarket({ force: true });
    const open = await execWithPreview(e, 'open', params, { requestId: 'open' });
    assert.equal(open.job.status, 'completed');
    await e.saveConfig({ counterVenue: 'okx' }, { requestId: 'switch' });
    await e.refreshMarket({ force: true });
    assert.match((await e.previewOpen(params)).blockers.join(' '), /旧版隔离/);
    const close = await execWithPreview(e, 'close', { fullClose: true, accountId: 'bitget-dedicated' }, { requestId: 'bg-only' });
    assert.equal(close.job.status, 'attention');
    await e.reconcile({}, { requestId: 'verified' });
    const hedge = await e.previewRepair({ mode: 'hedge_missing' });
    assert.match(hedge.blockers.join(' '), /旧版隔离/);
    const reb = await e.previewRebalance({});
    assert.equal(reb.ok, true, reb.blockers.join(' '));
    assert.ok(reb.legs.length && reb.legs.every(l => l.venue === 'binance' && l.reduceOnly));
    const done = await execWithPreview(e, 'rebalance', {}, { requestId: 'real-holder' });
    assert.equal(done.job.status, 'completed', done.job.message ?? '');
    assert.equal(done.state.exposure.balanced, true);
    assert.equal(h.orders.filter(o => o.venue === 'okx').length, 0);
  }, { legacyOkxBlocker: '旧版隔离' });
});

test('首腿部成 20 股按实际量发市价，对手拒绝后保留残腿且不按挂单方式重试', async () => {
  for (const ratio of [0, 1.5]) {
    await withEngine(async (e, h) => {
      await e.saveConfig({ hynixRatio: ratio }, { requestId: 'set-ratio' });
      h.behavior.placeMode = (v, b) => {
        if (b.symbol !== KORU_SYMBOL) return 'fill';
        if (v === 'binance') return { fillQty: '20' };
        return 'post_only_reject';
      };
      const res = await execWithPreview(e, 'open', { targetKoruUsd: 5000 }, { requestId: 'partial-retry' });
      assert.equal(res.job.status, 'attention');
      assert.equal(res.state.exposure.koruCounterShortShares, '20');
      assert.equal(res.state.exposure.balanced, false);
      const hedge = res.job.orders.filter(o => o.symbol === KORU_SYMBOL && o.venue === 'bitget');
      assert.deepEqual(hedge.map(o => [o.qty, o.orderType, o.status]), [['20', 'market', 'rejected']]);
      assert.equal(h.placedRequests.filter(r => r.body.symbol === KORU_SYMBOL).length, 2);
    });
  }
});

test('交接只读核验 503 明确拒绝原号，账户恢复后可以新号交接', async () => {
  const dir = makeTempDir();
  const h = createFakeBitgetKoruHarness();
  const fetch = h.fetch;
  let outage = false;
  h.fetch = (url, init) => outage && String(url).includes('/positionRisk')
    ? Promise.resolve(new Response('unavailable', { status: 503 })) : fetch(url, init);
  const e = await setupConfiguredEngine(dir, h);
  try {
    const sessionId = 'owner';
    const params = { mode: 'flat_confirm', accountId: 'binance-dedicated' };
    outage = true;
    await assert.rejects(() => e.handoff(params, { requestId: 'failed-read', sessionId }), /未变更归属/);
    assert.equal((await e.tradeRequest('bg-handoff', 'failed-read', sessionId))?.state, 'rejected');
    outage = false;
    const accepted = await e.handoff(params, { requestId: 'recovered', sessionId });
    assert.equal(accepted.job.status, 'completed');
    assert.equal((await e.tradeRequest('bg-handoff', 'recovered', sessionId))?.state, 'accepted');
    assert.equal(h.orders.length, 0);
  } finally {
    e.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('追价前锁内见外仓 30 股，首单被拒后即使立即 ADL 也只允许平 70 股', async () => {
  await withEngine(async (e, h) => {
    const params = { targetKoruUsd: 10_005, sliceUsd: 15_000 };
    await execWithPreview(e, 'open', params, { requestId: 'seed' });
    const short = h.venues.binance.positions!.find(p => p.symbol === KORU_SYMBOL)!;
    const count = h.placedRequests.length;
    h.behavior.placeMode = () => {
      short.signedQty = '-130';
      return 'post_only_reject';
    };
    const attempt = await execWithPreview(e, 'open', params, { requestId: 'chase' });
    assert.match(attempt.job.message ?? '', /实仓与归属不一致/);
    assert.equal(h.placedRequests.length, count + 2);
    assert.equal(new Set(h.placedRequests.slice(count).map(r => r.body.symbol)).size, 2);
    short.signedQty = '-100';
    await e.refreshMarket({ force: true });
    const close = await e.previewClose({ fullClose: true, accountId: 'binance-dedicated' });
    assert.equal(close.ok, true, close.blockers.join(' '));
    assert.equal(close.totalKoruShares, '70');
  });
});

test('只减后暂时返回旧仓位须待核，重启双读收敛后不永久误扣外仓', async () => {
  const dir = makeTempDir();
  const h = createFakeBitgetKoruHarness();
  const fetch = h.fetch;
  let injectOld = false;
  h.fetch = async (url, init) => {
    const res = await fetch(url, init);
    if (!injectOld || !String(url).includes('/positionRisk')) return res;
    injectOld = false;
    const rows = await res.json() as Array<Record<string, unknown>>;
    rows.find(p => p.symbol === KORU_SYMBOL)!.positionAmt = '-100';
    return Response.json(rows);
  };
  let e = await setupConfiguredEngine(dir, h);
  try {
    await execWithPreview(e, 'open', { targetKoruUsd: 10_005, sliceUsd: 15_000 }, { requestId: 'seed' });
    h.behavior.onPlaceHook = (v, body) => {
      if (v === 'binance' && body.symbol === KORU_SYMBOL) injectOld = true;
    };
    const attempt = await execWithPreview(e, 'close', { ratio: 0.3, sliceUsd: 5000 }, { requestId: 'partial-close' });
    assert.equal(attempt.job.status, 'attention');
    assert.equal(injectOld, false);
    const params = { fullClose: true, accountId: 'binance-dedicated' };
    assert.match((await e.previewClose(params)).blockers.join(' '), /实仓未收敛/);
    e.close();
    e = createBitgetKoruEngine({ dataDir: dir, fetch: h.fetch, now: h.now, handoffMinGapMs: 5 });
    await e.refreshMarket({ force: true });
    assert.equal((await e.previewClose(params)).ok, false);
    const rec = await e.reconcile({}, { requestId: 'verify' });
    assert.equal(rec.job.status, 'completed', rec.job.message ?? '');
    const close = await e.previewClose(params);
    assert.equal(close.ok, true, close.blockers.join(' '));
    assert.equal(close.totalKoruShares, '70');
  } finally {
    e.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('部成只减后对手拒单，未走到批末验仓也须跨重启保护减仓量', async () => {
  const dir = makeTempDir();
  const h = createFakeBitgetKoruHarness();
  let e = await setupConfiguredEngine(dir, h);
  try {
    await e.saveConfig({ hynixRatio: 0 }, { requestId: 'ratio' });
    await execWithPreview(e, 'open', { targetKoruUsd: 10_005, sliceUsd: 15_000 }, { requestId: 'seed' });
    await e.saveConfig({ makerVenue: 'bitget' }, { requestId: 'close-role' });
    h.behavior.placeMode = v => v === 'bitget' ? { fillQty: '30' } : 'custom_reject';
    const partial = await execWithPreview(e, 'close', { fullClose: true, sliceUsd: 15_000 }, { requestId: 'partial' });
    assert.equal(partial.job.status, 'attention');
    assert.equal(partial.state.exposure.koruBitgetLongShares, '70');
    const params = { fullClose: true, accountId: 'bitget-dedicated' };
    assert.match((await e.previewClose(params)).blockers.join(' '), /实仓未收敛/);
    e.close();
    const row = h.venues.bitget.positions!.find(p => p.symbol === KORU_SYMBOL)!;
    row.signedQty = '100';
    e = createBitgetKoruEngine({ dataDir: dir, fetch: h.fetch, now: h.now, handoffMinGapMs: 5 });
    await e.refreshMarket({ force: true });
    assert.equal((await e.previewClose(params)).ok, false);
    assert.equal((await e.reconcile({}, { requestId: 'still-old' })).job.status, 'attention');
    row.signedQty = '70';
    await e.refreshMarket({ force: true });
    assert.equal((await e.reconcile({}, { requestId: 'now-fresh' })).job.status, 'completed');
    const after = await e.previewClose(params);
    assert.equal(after.ok, true, after.blockers.join(' '));
    assert.equal(after.totalKoruShares, '70');
  } finally {
    e.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('未决只减核清后归属为零，双读不符仍跨重启保留占用，核清后释放', async () => {
  const dir = makeTempDir();
  const h = createFakeBitgetKoruHarness();
  let e = await setupConfiguredEngine(dir, h);
  try {
    await e.saveConfig({ hynixRatio: 0 }, { requestId: 'ratio' });
    await execWithPreview(e, 'open', { targetKoruUsd: 5000 }, { requestId: 'seed' });
    h.behavior.fillsEmptyWhenFilled = { bitget: true };
    const closing = await execWithPreview(e, 'close', { fullClose: true, sliceUsd: 10_000 }, { requestId: 'close' });
    assert.equal(closing.job.status, 'attention');
    h.behavior.fillsEmptyWhenFilled = undefined;
    h.venues.bitget.positions = [{ symbol: KORU_SYMBOL, signedQty: '49.97' }];
    const old = await e.reconcile({}, { requestId: 'late' });
    assert.equal(old.job.status, 'attention');
    assert.equal(old.state.exposure.koruBitgetLongShares, '0');
    e.close();
    e = createBitgetKoruEngine({ dataDir: dir, fetch: h.fetch, now: h.now, handoffMinGapMs: 5 });
    await e.refreshMarket({ force: true });
    assert.ok(e.l205Claims().some(c => c.venue === 'bitget' && c.attention && c.symbols.includes(KORU_SYMBOL)));
    h.venues.bitget.positions = [];
    assert.equal((await e.reconcile({}, { requestId: 'fresh' })).job.status, 'completed');
    const claim = e.l205Claims().find(c => c.venue === 'bitget')!;
    assert.equal(claim.attention || claim.inFlight || claim.owning, false);
  } finally {
    e.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('统一试算保留外仓、联合压力、每股金额与配置身份，不引入写操作', async () => {
  const dir = makeTempDir(), h = createFakeBitgetKoruHarness();
  const e = await setupConfiguredEngine(dir, h);
  try {
    const initial = e.stateView();
    assert.equal(initial.desk?.plan.maximum, null);
    h.behavior.balanceMmOverride = { bitget: '800', binance: '1000' };
    await e.refreshMarket({ force: true });
    const saved = await e.saveConfig({ dividendTerms: { perShareUsd: 10 } }, { requestId: 'per-share' });
    assert.equal(saved.config.dividendTerms.confirmed, false);
    assert.notEqual(saved.config.dividendTerms.termsRevision, initial.config.dividendTerms.termsRevision);
    assert.ok(saved.risk.bitgetLagDropPct > 9.9);
    const a = e.previewPlan!({ targetUsd: 5000 }).plan;
    const b = e.previewPlan!({ targetUsd: 5000, totalCapitalUsd: 60001 }).plan;
    assert.ok(a.quote && b.quote);
    assert.equal(a.quote.net, b.quote.net);
    assert.equal(a.quote.gross, a.quote.shares * 10);
    assert.equal(a.stress.length, 9);
    assert.ok(a.stress[0].bg > a.stress[2].bg);
    assert.ok(a.maximum! > 0);
    assert.equal(e.stateView().config.totalCapitalUsd, 60000);
    h.venues.bitget.availableUsd = 0;
    await e.refreshMarket({ force: true });
    assert.equal(e.previewPlan!({}).plan.maximum, 0);
    h.advance(30000);
    assert.equal(e.previewPlan!({}).plan.maximum, null);
    assert.equal(h.orders.length, 0);
  } finally { e.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('分时计划固化等待，跨快照拒绝，已受理可在 90 秒间隔中急停，不续发或换号重发', async () => {
  const dir = makeTempDir(), h = createFakeBitgetKoruHarness();
  const e = await setupConfiguredEngine(dir, h);
  try {
    await e.saveConfig({ makerVenue: 'bitget', sliceIntervalSec: 90 }, { requestId: 'set-default' });
    const input = { targetKoruUsd: 10000, sliceUsd: 5000 };
    const pre = await e.previewOpen(input);
    assert.equal(pre.intervalSec, 90);
    assert.equal(pre.sliceCount, 3);
    await assert.rejects(e.executeOpen({ ...input, intervalSec: 0, previewId: pre.previewId, requestDigest: pre.requestDigest },
      { requestId: 'bad-gap' }), /参数/);
    const body = { ...input, previewId: pre.previewId, requestDigest: pre.requestDigest,
      expectedTermsRevision: pre.expectedTermsRevision, expectedTermsHash: pre.requiresTermsHash };
    const result = await e.executeOpen(body, { requestId: 'timed' });
    assert.equal(result.job.status, 'running');
    for (let n = 0; n < 100 && !e.stateView().activeJob?.schedule?.nextAt; n++) await new Promise(resolve => setTimeout(resolve, 20));
    assert.equal(e.stateView().activeJob?.schedule?.completed, 1);
    assert.equal(h.orders.length, 6);
    await assert.rejects(e.saveConfig({ totalCapitalUsd: 100 }, { requestId: 'change-running' }), /已有/);
    await assert.rejects(e.stopJob({ jobId: 'old' }, { requestId: 'stop-stale' }), /目标/);
    assert.equal((await e.stopJob({ jobId: result.job.id }, { requestId: 'stop-real' })).job?.status, 'stopped');
    assert.equal((await e.executeOpen(body, { requestId: 'timed' })).job.status, 'stopped');
    assert.equal(h.orders.length, 6);
    h.setNow(Date.parse('2026-12-29T04:59:20+08:00'));
    await e.refreshMarket({ force: true });
    const late = await e.previewOpen(input);
    assert.match(late.blockers.join(' '), /跨越快照/);
  } finally { e.beginStop(); await e.settled(); e.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('分时开平实际按 2 批推进，失租停止，盈亏和共享深度仅计归属', async () => {
  for (const lose of [false, true]) {
    const dir = makeTempDir(), h = createFakeBitgetKoruHarness();
    let valid = true;
    const e = await setupConfiguredEngine(dir, h, {
      reserveL205QuotaGroup: () => ({ blocked: false }), renewL205Quota: () => valid,
    });
    try {
      await e.saveConfig({ maxDeviationUsd: 12_000 }, { requestId: 'two-full-batches' });
      const input = { targetKoruUsd: 10000, sliceUsd: 5100, intervalSec: 0.25 };
      const accepted = await execWithPreview(e, 'open', input, { requestId: 't1' });
      assert.equal(accepted.job.status, 'running');
      for (let n = 0; n < 120 && !e.stateView().activeJob?.schedule?.nextAt; n++) await new Promise(resolve => setTimeout(resolve, 10));
      valid = !lose;
      const keep = setInterval(() => {}, 1000);
      try {
        await e.settled();
        const done = e.stateView();
        assert.equal(done.recentJobs[0].status, lose ? 'attention' : 'completed', done.recentJobs[0].message ?? '');
        assert.equal(h.orders.length, lose ? 6 : 12);
        if (!lose) {
          assert.equal(done.desk?.portfolio.rows.length, 6);
          assert.ok(Number.isFinite(done.desk?.portfolio.exit));
          await e.saveConfig({ sliceIntervalSec: 0.1 }, { requestId: 'set-close-default' });
          const close = await execWithPreview(e, 'close', { fullClose: true, sliceUsd: 5500 }, { requestId: 't2' });
          assert.equal(close.job.status, 'running');
          await e.settled();
          assert.equal(e.stateView().recentJobs.find(j => j.requestId === 't2')?.schedule?.completed, 2);
          assert.equal(e.stateView().desk?.portfolio.rows.length, 0);
        }
      } finally { clearInterval(keep); }
    } finally { e.beginStop(); await e.settled(); e.close(); rmSync(dir, { recursive: true, force: true }); }
  }
});

test('三所事件、快照与到账以独立流水核实，通知失败重试、重启去重，监测从不下单', async () => {
  const dir = makeTempDir(), h = createFakeBitgetKoruHarness();
  const snap = Date.parse('2026-12-29T05:00:00+08:00');
  const notices: string[] = [];
  const fetchImpl = h.fetch;
  h.fetch = async (url, init) => {
    const path = new URL(String(url)).pathname;
    if (path.endsWith('/annoucements')) return Response.json({ code: '00000', data: [{ annTitle: 'KORUUSDT Cash Dividend', annId: '111' }] });
    if (path.endsWith('/corporate-actions')) return Response.json({ code: '0', data: [{ dataStatus: 'SUCCESS', events: [
      { underlying: 'KORU', dividendSize: 'LARGE', actionType: 'CASH_DIVIDEND', status: 'SCHEDULED', instruments: [{ instId: 'KORU-USDT-SWAP', state: 'live' }] },
    ] }] });
    if (path.endsWith('/account/bill')) return Response.json({ code: '00000', data: { bills: h.now() < snap ? [] : [
      { cTime: String(snap), symbol: KORU_SYMBOL, coin: 'USDT', amount: '120', businessType: 'cash_dividend', billId: '22' },
    ] } });
    if (path.endsWith('/income')) return Response.json([]);
    return fetchImpl(url, init);
  };
  let fails = 1, changeFails = 1;
  const notifyOnce = (_key: string, _category: string, text: string) => {
    if (text.includes('距离快照') && fails-- > 0) throw new Error('unavailable');
    if (text.includes('周期变更') && changeFails-- > 0) throw new Error('unavailable');
    notices.push(text);
    return true;
  };
  let e = await setupConfiguredEngine(dir, h, { notifyOnce });
  try {
    h.setNow(snap - 20000);
    await e.tickAuto();
    h.advance(8000);
    await e.tickAuto();
    assert.ok(e.stateView().desk?.events.some(x => x.text.includes('LARGE')));
    assert.equal(notices.filter(m => m.includes('距离快照')).length, 1);
    e.close();
    e = createBitgetKoruEngine({ dataDir: dir, now: h.now, fetch: h.fetch, notifyOnce });
    await e.tickAuto();
    assert.equal(notices.filter(m => m.includes('距离快照')).length, 1);
    h.behavior.fundingRateOverride = { 'bitget:KORUUSDT': { rate: 0.0001, intervalHours: 4 } };
    h.advance(65000);
    await e.tickAuto();
    assert.equal(notices.filter(m => m.includes('周期变更')).length, 0);
    await e.tickAuto();
    assert.equal(notices.filter(m => m.includes('周期变更')).length, 1);
    assert.equal(e.stateView().desk?.statement?.received, 120);
    e.close();
    h.advance(86_400_000);
    e = createBitgetKoruEngine({ dataDir: dir, now: h.now, fetch: h.fetch, notifyOnce });
    await e.tickAuto();
    assert.equal(e.stateView().desk?.statement?.received, 120);
    assert.equal(h.orders.length, 0);
  } finally { e.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('早查 500 或持续查无都按受理原号撤余，急停不盲发，缺证据保留未决', async () => {
  for (const mode of ['recover', 'missing', 'stop']) {
    await withEngine(async (e, h) => {
      let stopping: Promise<unknown> | undefined;
      h.behavior.placeMode = () => ({ fillQty: '0', stayLive: true });
      h.behavior.queryMode = (_venue, _id, count) => {
        if (mode === 'stop' && count === 1 && !stopping) stopping = e.stopJob({}, { requestId: 'early-stop-request' });
        if (mode === 'missing') return 'not_found';
        return count === 1 ? 'error_500' : 'normal';
      };
      const keep = setInterval(() => {}, 1000);
      try {
        const result = await execWithPreview(e, 'open', { targetKoruUsd: 5000 }, { requestId: 'early-' + mode });
        await stopping;
        assert.equal(h.orders.length, 2);
        assert.ok(h.orders.every(o => o.status === 'canceled'));
        if (mode === 'missing') {
          assert.equal(result.job.status, 'attention');
          assert.equal(result.job.orders[0].status, 'uncertain');
        } else assert.equal(result.job.orders[0].status, 'canceled');
      } finally { clearInterval(keep); }
    }, { chaseWaitMs: 40 });
  }
});

test('批间持锁读到外仓后即使回落也停发，重启保留新增外仓下限', async () => {
  const dir = makeTempDir(), h = createFakeBitgetKoruHarness();
  let e = await setupConfiguredEngine(dir, h);
  const keep = setInterval(() => {}, 1000);
  try {
    await execWithPreview(e, 'open', { targetKoruUsd: 10000, sliceUsd: 10000 }, { requestId: 'peer-build' });
    const task = await execWithPreview(e, 'close', { fullClose: true, sliceUsd: 5500, intervalSec: 2 }, { requestId: 'peer-trim' });
    for (let i = 0; i < 250 && !e.stateView().activeJob?.schedule?.nextAt; i++) await new Promise(r => setTimeout(r, 10));
    assert.equal(e.stateView().activeJob?.schedule?.completed, 1);
    const count = h.orders.length;
    const row = h.venues.bitget.positions!.find(r => r.symbol === KORU_SYMBOL)!;
    const prev = row.signedQty;
    row.signedQty = (Number(prev) + 30).toFixed(6);
    h.advance(6000);
    await e.tickAuto();
    row.signedQty = prev;
    await e.settled();
    const done = e.stateView().recentJobs.find(j => j.id === task.job.id)!;
    assert.equal(done.status, 'attention');
    assert.match(done.message!, /批间核仓失败/);
    assert.equal(h.orders.length, count);
    e.close();
    e = createBitgetKoruEngine({ dataDir: dir, now: h.now, fetch: h.fetch });
    await e.refreshMarket({ force: true });
    const db = new DatabaseSync(join(dir, 'exdiv-bitget-koru.sqlite'), { readOnly: true });
    try {
      const saved = db.prepare("SELECT json FROM account_positions WHERE venue = 'bitget'").get();
      assert.equal(JSON.parse(String(saved!.json)).knownPeerOwnedBySymbol.KORUUSDT, '30');
      assert.equal(e.stateView().desk?.portfolio.exit, null);
    } finally { db.close(); }
  } finally { clearInterval(keep); e.beginStop(); await e.settled(); e.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('批间丢失对手交易状态时不发第二批首腿，错所枚举也不放行，只减仍可预览', async () => {
  const dir = makeTempDir(), h = createFakeBitgetKoruHarness();
  const orig = h.fetch;
  let status: string | undefined = 'TRADING';
  h.fetch = async (url, init) => {
    const res = await orig(url, init);
    if (!String(url).includes('/fapi/v1/exchangeInfo')) return res;
    const data = await res.json() as { symbols: { status?: string }[] };
    for (const item of data.symbols) item.status = status;
    return Response.json(data);
  };
  const e = await setupConfiguredEngine(dir, h);
  const keep = setInterval(() => {}, 1000);
  try {
    const open = { targetKoruUsd: 10000, sliceUsd: 5000, intervalSec: 0.4 };
    status = 'live';
    await e.refreshMarket({ force: true });
    assert.match((await e.previewOpen(open)).blockers.join(' '), /状态异常/);
    status = 'TRADING';
    await e.refreshMarket({ force: true });
    await execWithPreview(e, 'open', open, { requestId: 'status' });
    for (let i = 0; i < 250 && !e.stateView().activeJob?.schedule?.nextAt; i++) await new Promise(r => setTimeout(r, 10));
    status = undefined;
    await e.settled();
    assert.equal(h.orders.length, 6);
    assert.match(e.stateView().recentJobs[0].message!, /状态异常/);
    assert.ok((await e.previewClose({ fullClose: true })).l084Exempt);
  } finally { clearInterval(keep); e.beginStop(); await e.settled(); e.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('派息估计需跨快照复读，空实仓与已冻结外仓不得确认为应收，后补单股金额复用同户证据', async () => {
  for (const variant of ['normal', 'empty', 'peer']) {
    await withEngine(async (e, h) => {
      const opened = await execWithPreview(e, 'open', { targetKoruUsd: 5000 }, { requestId: 'snap-' + variant });
      const qty = Number(opened.state.exposure.koruBitgetLongShares);
      const row = h.venues.bitget.positions!.find(r => r.symbol === KORU_SYMBOL)!;
      if (variant === 'peer') {
        row.signedQty = (qty + 30).toFixed(6);
        await e.refreshMarket({ force: true });
        row.signedQty = String(qty);
      }
      if (variant === 'empty') h.venues.bitget.positions = [];
      const snap = Date.parse('2026-12-29T05:00:00+08:00');
      h.setNow(snap - 1000);
      await e.tickAuto();
      h.advance(2000);
      await e.tickAuto();
      assert.equal(e.stateView().desk?.statement?.qty, null);
      h.advance(6000);
      await e.tickAuto();
      assert.equal(e.stateView().desk?.statement?.qty, variant === 'normal' ? qty : null);
      if (variant === 'normal') {
        await e.saveConfig({ dividendTerms: { perShareUsd: 2 } }, { requestId: 'amount-after' });
        await e.tickAuto();
        assert.equal(e.stateView().desk?.statement?.expected, qty * 2);
      }
    });
  }
});

test('分时跨过整分钟持续按 15 秒续租，第五次失租停止并归还配额', async t => {
  let tracking = false, renews = 0, released = 0;
  await withEngine(async (e, h) => {
    await e.saveConfig({ makerVenue: 'bitget' }, { requestId: 'wait-role' });
    t.mock.timers.enable({ apis: ['setTimeout'] });
    try {
      const job = await execWithPreview(e, 'open', { targetKoruUsd: 10000, sliceUsd: 5000, intervalSec: 90 }, { requestId: 'long-gap' });
      for (let i = 0; i < 100 && !e.stateView().activeJob?.schedule?.nextAt; i++) await new Promise(r => setImmediate(r));
      assert.equal(e.stateView().activeJob?.schedule?.completed, 1);
      tracking = true;
      for (let i = 1; i <= 5; i++) {
        h.advance(15000);
        t.mock.timers.tick(15000);
        await new Promise(r => setImmediate(r));
        assert.equal(renews, i);
      }
      await e.settled();
      const final = e.stateView().recentJobs.find(j => j.id === job.job.id)!;
      assert.equal(final.status, 'attention');
      assert.equal(final.schedule?.completed, 1);
      assert.match(final.message!, /预留失效/);
      assert.equal(h.orders.length, 6);
      assert.ok(released > 0);
    } finally { t.mock.timers.reset(); e.beginStop(); await e.settled(); }
  }, { reserveL205QuotaGroup: () => ({ blocked: false }),
    renewL205Quota: () => !tracking || ++renews < 5,
    releaseL205Quota: () => { released++; } });
});

test('停用户仍有归属仓时资金费合计保留待核', async () => {
  const dir = makeTempDir(), h = createFakeBitgetKoruHarness();
  const orig = h.fetch;
  h.fetch = async (url, init) => {
    if (String(url).includes('/account/bill')) return Response.json({ code: '00000', data: { bills: [] } });
    return orig(url, init);
  };
  const e = await setupConfiguredEngine(dir, h);
  try {
    await addOkx(e, 1);
    await e.saveConfig({ counterVenue: 'okx', hynixRatio: 0 }, { requestId: 'choose' });
    await e.refreshMarket({ force: true });
    const opened = await execWithPreview(e, 'open', { targetKoruUsd: 301, accountId: 'okx-account-1' }, { requestId: 'open' });
    assert.equal(opened.job.status, 'completed');
    await e.updateOkxAccount({ accountId: 'okx-account-1', enabled: false }, { requestId: 'disable' });
    h.setNow(Date.parse('2026-12-29T04:59:45+08:00'));
    await e.tickAuto();
    const s = e.stateView().desk?.statement;
    assert.equal(s?.funding, null);
    assert.match(s!.note, /不完整/);
  } finally { e.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('Maker 首查仍在挂单，后续核实满成抢先对冲，部分成交不等撤余即对冲', async () => {
  for (const partial of [false, true]) {
    const dir = makeTempDir(), h = createFakeBitgetKoruHarness(), orig = h.fetch;
    let reads = 0, cancels = 0;
    h.fetch = async (url, init) => {
      const res = await orig(url, init);
      if (String(url).includes('/cancel-order')) cancels++;
      if (!partial && String(url).includes('/mix/order/detail') && reads++ === 0) {
        const data = await res.json() as { data: Record<string, string> };
        Object.assign(data.data, { state: 'live', baseVolume: '0', priceAvg: '0', totalFee: '0' });
        return Response.json(data);
      }
      return res;
    };
    if (partial) h.behavior.placeMode = (v, body) => v === 'bitget' && body.symbol === KORU_SYMBOL ? { fillQty: '20', stayLive: true } : 'fill';
    const e = await setupConfiguredEngine(dir, h, { chaseWaitMs: partial ? 150 : 10000 });
    await e.saveConfig({ makerVenue: 'bitget' }, { requestId: 'late-role' });
    const keep = setInterval(() => {}, 1000);
    try {
      const result = await execWithPreview(e, 'open', { targetKoruUsd: 5000 }, { requestId: 'late-fill' });
      assert.equal(result.job.status, partial ? 'attention' : 'completed', result.job.message ?? '');
      assert.equal(cancels, partial ? 1 : 0);
      assert.equal(result.state.exposure.balanced, true);
      if (partial) assert.equal(result.state.exposure.koruCounterShortShares, '20');
      else {
        // 上沿预留后分两批，每批 3 张挂单各查一次，首单第一次返回 live 再多查一次。
        assert.equal(result.job.schedule?.total, 2);
        assert.equal(reads, 7);
      }
    } finally { clearInterval(keep); e.close(); rmSync(dir, { recursive: true, force: true }); }
  }
});

test('保存角色和偏离限制同时绑定开平预览，非法数字及跨账户指定均拒绝', async () => {
  await withEngine(async (e, h) => {
    const input = { targetKoruUsd: 2700 };
    const saved = e.stateView().config;
    assert.deepEqual([saved.makerVenue, saved.maxDeviationUsd, saved.resumeDeviationUsd], ['binance', 5000, 2000]);
    for (const [i, update] of [{ makerVenue: 'okx' }, { maxDeviationUsd: 2000 }, { resumeDeviationUsd: -1 },
      { maxDeviationUsd: Infinity }, { maxDeviationUsd: '3000' }, { resumeDeviationUsd: NaN }].entries()) {
      await assert.rejects(e.saveConfig(update, { requestId: 'bad-risk-' + i }), (error: unknown) => error instanceof BitgetKoruError && error.code === 'invalid_config');
    }
    assert.equal((await e.previewOpen({ ...input, accountId: 'okx-account-1' })).ok, false);
    const pre = await e.previewOpen(input);
    await e.saveConfig({ makerVenue: 'bitget' }, { requestId: 'reverse' });
    await assert.rejects(e.executeOpen({ ...input, previewId: pre.previewId, requestDigest: pre.requestDigest }, { requestId: 'stale-maker' }), /预览/);
    const reversed = await e.previewOpen(input);
    assert.notEqual(pre.requestDigest, reversed.requestDigest);
    assert.equal(h.placedRequests.length, 0);
    await execWithPreview(e, 'open', input, { requestId: 'risk-open' });
    const close = await e.previewClose({ fullClose: true });
    await e.saveConfig({ maxDeviationUsd: 1350, resumeDeviationUsd: 0 }, { requestId: 'change-limit' });
    const current = await e.previewClose({ fullClose: true });
    assert.notEqual(close.requestDigest, current.requestDigest);
    assert.equal(current.parallel?.resumeDeviationUsd, 0);
    await assert.rejects(e.executeClose({ fullClose: true, previewId: close.previewId, requestDigest: close.requestDigest },
      { requestId: 'stale-limit' }), /预览/);
    assert.equal(h.orders.length, 6);
  });
});

test('偏离小于单批时允许落后组越过中线唤醒另一组，开平按存量反向计量，两个护盾共享额度', async () => {
  const keep = setInterval(() => {}, 1000);
  try {
    await withEngine(async (e, h) => {
      await e.saveConfig({ maxDeviationUsd: 1350, resumeDeviationUsd: 340 }, { requestId: 'small-limit' });
      const input = { targetKoruUsd: 5800, sliceUsd: 3000, intervalSec: 0 };
      const open = await execWithPreview(e, 'open', input, { requestId: 'narrow-open' });
      assert.equal(open.job.status, 'completed', open.job.message ?? '');
      assert.equal(open.job.parallel?.koru.completed, 2);
      assert.equal(open.job.parallel?.hynix.completed, 2);
      assert.ok(h.orders.length > 12);
      const close = await execWithPreview(e, 'close', { ...input, fullClose: true }, { requestId: 'narrow-close' });
      assert.equal(close.job.status, 'completed', close.job.message ?? '');
      assert.equal(close.state.exposure.koruBitgetLongShares, '0');
      const mid = { KORUUSDT: 100.05, SKHYNIXUSDT: 150.05, SKHYUSDT: 50.025 };
      let exposure = 0;
      for (const order of h.orders.filter(o => o.orderType === 'post_only')) {
        exposure += (order.reduceOnly ? -1 : 1) * Number(order.filledQty) * mid[order.symbol] * (order.symbol === KORU_SYMBOL ? 1 : -1 / 1.5);
        assert.ok(Math.abs(exposure) <= 1350.00001, '超偏离上限 ' + exposure);
      }
      assert.ok(Math.abs(exposure) < 0.00001);
      assert.equal(new Set(h.orders.map(o => o.clOrdId)).size, h.orders.length);
    });
  } finally { clearInterval(keep); }
});

test('KORU 零成交先停仅撤余，已受理海力士迟到成交照常对冲，用户急停则禁止新单', async () => {
  for (const stop of [false, true]) {
    const dir = makeTempDir(), h = createFakeBitgetKoruHarness(), fake = h.fetch;
    let stopping: Promise<unknown> | undefined;
    h.behavior.placeMode = (v, b) => v === 'binance' && b.symbol === KORU_SYMBOL ? { fillQty: '0', stayLive: true } : 'fill';
    h.fetch = async (url, init) => {
      const result = await fake(url, init);
      if (String(url).includes('/fapi/v1/order') && init?.method === 'POST' && String(init.body).includes('SKHYNIX')) {
        if (stop) stopping = e.stopJob({}, { requestId: 'manual' });
        await new Promise(resolve => setTimeout(resolve, 380));
      }
      return result;
    };
    const e = await setupConfiguredEngine(dir, h, { chaseWaitMs: 40 });
    try {
      const done = await execWithPreview(e, 'open', { targetKoruUsd: 2750, sliceUsd: 3000, intervalSec: 0 }, { requestId: 'delayed' });
      await stopping;
      assert.equal(done.job.status, 'attention', done.job.message ?? '');
      assert.equal(h.orders.filter(o => o.orderType === 'post_only').length, 2);
      assert.equal(h.orders.find(o => o.symbol === KORU_SYMBOL)?.status, 'canceled');
      assert.equal(h.orders.filter(o => o.orderType === 'market').length, stop ? 0 : 1);
      assert.equal(done.state.exposure.balanced, !stop);
      if (!stop) {
        const [maker, hedge] = h.orders.filter(o => o.symbol === 'SKHYNIXUSDT');
        assert.equal(hedge.qty, maker.filledQty);
        assert.equal(hedge.venue, 'bitget');
      }
    } finally { e.beginStop(); await e.settled(); e.close(); rmSync(dir, { recursive: true, force: true }); }
  }
});

test('L039 持仓先失败，迟到的 UTA 第二页出现邻单异主时须收齐才核下一笔，重启后只入账一次', async () => {
  const dir = makeTempDir(), h = createFakeBitgetKoruHarness();
  const store = openBitgetKoruStore(dir, h.now);
  h.venues.bitget.uta = true;
  h.behavior.placeMode = (_venue, body) => body.symbol === KORU_SYMBOL ? 'timeout_5xx' : 'fill';
  h.behavior.fillsEmptyWhenFilled = { bitget: true };
  const transport = h.fetch;
  const cancels: string[] = [];
  const events: string[] = [];
  let inWindow = false;
  let markPending!: () => void, resumePage!: () => void;
  const pending = new Promise<void>(resolve => { markPending = resolve; });
  const release = new Promise<void>(resolve => { resumePage = resolve; });
  h.fetch = async (url, init) => {
    const { pathname, searchParams } = new URL(url);
    if (pathname.endsWith('/cancel-order')) {
      const ref = JSON.parse(String(init.body));
      cancels.push(ref.clientOid ?? ref.orderId);
    }
    if (inWindow) {
      if (pathname.endsWith('/current-position')) {
        events.push('position-error');
        return Response.json({ code: '50000' }, { status: 500 });
      }
      if (pathname.endsWith('/unfilled-orders')) {
        const b = h.orders[0];
        const common = { category: 'USDT-FUTURES', symbol: b.symbol, side: b.side, qty: b.qty, price: b.price,
          orderType: 'limit', timeInForce: 'post_only', holdMode: 'one_way_mode', marginMode: 'crossed',
          orderStatus: 'live', reduceOnly: 'no', cumExecQty: '0' };
        if (!searchParams.has('cursor')) return Response.json({ code: '00000', data: {
          list: [{ ...common, clientOid: 'unrelated', orderId: '98765' }], cursor: '98765',
        } });
        events.push('second-page-start');
        markPending();
        await release;
        events.push('second-page-end');
        return Response.json({ code: '00000', data: {
          list: [{ ...common, clientOid: 'other-owner', orderId: b.ordId, holdMode: 'unknown' }],
        } });
      }
      if (pathname.endsWith('/order-info') && searchParams.get('orderId') === h.orders[0]?.ordId) events.push('query-B');
    }
    return transport(url, init);
  };
  let e = await setupConfiguredEngine(dir, h, { store, maxChaseAttempts: 1 });
  try {
    await e.saveConfig({ makerVenue: 'bitget' }, { requestId: 'miss-uta' });
    const initial = await execWithPreview(e, 'open', { targetKoruUsd: 1001 }, { requestId: 'miss-open' });
    assert.equal(initial.job.status, 'attention', initial.job.message ?? '');
    const [a, b] = store.listUnresolvedOrders();
    assert.equal(a.symbol, KORU_SYMBOL);
    assert.equal(a.remoteOrdId, null);
    assert.equal(b.remoteOrdId, h.orders[0].ordId);
    assert.equal(b.bookedFilledQty, '0');
    for (let i = 1; i <= 2; ++i) {
      await e.reconcile({}, { requestId: 'miss-' + i });
      assert.equal(store.getOrder(a.clOrdId)?.consecutiveMisses, i);
    }
    h.advance(121_000);
    h.behavior.fillsEmptyWhenFilled = {};
    inWindow = true;
    let returned = false;
    const third = e.reconcile({}, { requestId: 'miss-3' }).finally(() => { returned = true; });
    await Promise.race([pending, third]);
    await new Promise(resolve => setImmediate(resolve));
    const premature = returned || events.includes('query-B');
    resumePage();
    const result = await third;
    inWindow = false;
    assert.equal(premature, false, events.join(','));
    assert.deepEqual(events, ['position-error', 'second-page-start', 'second-page-end']);
    assert.equal(result.job.status, 'attention');
    assert.equal(store.getOrder(a.clOrdId)?.consecutiveMisses, 0);
    assert.equal(store.getOrder(a.clOrdId)?.status, 'uncertain');
    assert.equal(store.getOrder(b.clOrdId)?.ownerConflict, true);
    assert.equal(store.getOrder(b.clOrdId)?.bookedFilledQty, '0');
    assert.deepEqual(cancels, Array(4).fill(a.clOrdId));
    const checkBookedOnce = (expectedChecks: number) => {
      const settled = store.getOrder(b.clOrdId)!;
      assert.equal(settled.status, 'filled');
      assert.equal(settled.bookedFilledQty, b.qty);
      assert.equal(Object.keys(settled.fillsByTradeId).length, 1);
      assert.equal(store.getAccountPosition('bitget', h.venues.bitget.uid)?.ownedQtyBySymbol[b.symbol], b.qty);
      assert.equal(h.placedRequests.length, 2);
      // 每次核查仅对查无的 A 按原客户号查撤一次，不得对 B 追加撤单。
      assert.deepEqual(cancels, Array(expectedChecks).fill(a.clOrdId));
    };
    await e.reconcile({}, { requestId: 'miss-owner-check' });
    checkBookedOnce(5);
    e.close();
    e = createBitgetKoruEngine({ dataDir: dir, now: h.now, store, fetch: h.fetch });
    await e.tickAuto();
    await e.reconcile({}, { requestId: 'miss-post-restart' });
    checkBookedOnce(7);
  } finally {
    resumePage();
    e.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('全局急停覆盖四腿受理等待，主除息故障不影响停止，重放不重复请求', async () => {
  let release!: () => void;
  let enter!: () => void;
  const waiting = new Promise<void>(resolve => { release = resolve; });
  const entered = new Promise<void>(resolve => { enter = resolve; });
  await withEngine(async (e, h, dir) => {
    let stops = 0;
    const cockpit = openCockpit({
      dir, log() {}, exdivArb: { degradedReason: () => 'unavailable' },
      fourLeg: { degraded: () => false, engine: {
        overview: e.overview, stopJob: async (...args) => { stops++; return e.stopJob(...args); },
      } },
    });
    try {
      const opening = execWithPreview(e, 'open', { targetKoruUsd: 5000 }, { requestId: 'wait-all' });
      await entered;
      const summary = await cockpit.views.overview(new AbortController().signal);
      assert.equal(summary.strategies.find(s => s.key === 'exdiv-bitget-koru')?.pendingCount, 1);
      const request = { confirmPhrase: KILL_SWITCH_CONFIRM_PHRASE, requestId: randomUUID() };
      const first = cockpit.views.killSwitch(request, 'offline');
      await new Promise(resolve => setImmediate(resolve));
      assert.equal(stops, 1);
      release();
      await assert.rejects(opening, /受理前已停止/);
      const event = await first;
      assert.equal(event.allConfirmedStopped, false);
      assert.equal(event.modules.find(m => m.module === 'exdiv-bitget-koru')?.status, 'idle');
      assert.equal((await cockpit.views.killSwitch(request, 'offline')).replayed, true);
      assert.equal(stops, 1);
      assert.equal(h.orders.length, 0);
    } finally { release(); cockpit.close(); }
  }, { reserveL205Quota: async () => { enter(); await waiting; return { blocked: false }; } });
});

test('只有四腿运行时总览显示在途，全局急停查撤 Maker，未决、待核、降级或超时不报成功', async () => {
  await withEngine(async (e, h, dir) => {
    let mode = 'normal';
    const cockpit = openCockpit({
      dir, log() {}, moduleTimeoutMs: 1500,
      fourLeg: { degraded: () => mode === 'degraded', engine: {
        stopJob: e.stopJob,
        overview: () => {
          const state = e.overview();
          if (mode === 'unresolved') state.pendingOrders++;
          if (mode === 'attention') state.attention++;
          if (mode === 'blocked') state.blocked = true;
          if (mode === 'timeout') state.busy = true;
          return state;
        },
      } },
    });
    const stop = () => cockpit.views.killSwitch({ confirmPhrase: KILL_SWITCH_CONFIRM_PHRASE, requestId: randomUUID() }, 'offline');
    try {
      h.behavior.placeMode = () => ({ fillQty: '0', stayLive: true });
      let stopping: ReturnType<typeof stop> | undefined;
      h.behavior.onPlaceHook = () => {
        if (h.placedRequests.length === 2) setTimeout(() => { stopping = stop(); }, 1);
      };
      const result = await execWithPreview(e, 'open', { targetKoruUsd: 10000 }, { requestId: 'active-four' });
      assert.ok(stopping);
      const event = await stopping;
      assert.notEqual(result.job.status, 'completed');
      assert.equal(h.orders.length, 2);
      assert.ok(h.orders.every(o => o.status === 'canceled'));
      assert.equal(event.allConfirmedStopped, true, JSON.stringify(event.modules));
      assert.equal(event.modules.find(m => m.module === 'exdiv-bitget-koru')?.status, 'paused');
      for (mode of ['unresolved', 'attention', 'blocked', 'degraded', 'timeout']) {
        const failed = await stop();
        assert.equal(failed.allConfirmedStopped, false, mode);
        assert.equal(failed.modules.find(m => m.module === 'exdiv-bitget-koru')?.status, 'unknown', mode);
      }
    } finally { cockpit.close(); }
  }, { chaseWaitMs: 250 });
});
