// Bitget KORU 四腿：熔断只挡新开仓，成交后留下的缺腿仍可补齐，平仓不经过额度检查。
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { createBitgetKoruEngine } from '../src/exdiv-arb/bitget-koru/engine.ts';
import { BitgetKoruError } from '../src/exdiv-arb/bitget-koru/types.ts';
import { wireL205Arbiter } from '../src/service/l205-wiring.ts';
import type { OpenGate } from '../src/service/loss-breaker.ts';
import { createFakeBitgetKoruHarness } from './helpers/fake-bitget-koru.ts';
import { withTempDir } from './helpers/temp-dir.ts';

const OPEN = { code: 'loss_breaker_open', message: '当日亏损熔断已触发，已暂停新开仓' } as const;

function executorDb(): DatabaseSync {
  const db = new DatabaseSync(':memory:');
  db.exec(`
    CREATE TABLE jobs (id TEXT PRIMARY KEY, final INTEGER NOT NULL DEFAULT 0, json TEXT NOT NULL);
    CREATE TABLE locks (resource TEXT PRIMARY KEY, job_id TEXT NOT NULL);
  `);
  return db;
}

test('KORU：首腿成交后触发熔断，缺腿补齐与平仓照常，新开仓在发单前拒绝', () => withTempDir('tp-breaker-koru-', async dir => {
  const h = createFakeBitgetKoruHarness();
  h.venues.bitget.uid = `gate-bg-${process.pid}`;
  h.venues.binance.uid = `gate-bn-${process.pid}`;
  let block: ReturnType<OpenGate> = null;
  const purposes: (string | undefined)[] = [];
  const db = executorDb();
  const l205 = wireL205Arbiter({
    executorDb: () => db, oil: () => undefined, oilRules: () => undefined, oilBinanceBinding: () => undefined, apyx: () => undefined,
    exdivArb: () => undefined, crossEx: () => undefined, options: () => undefined, fundingbook: () => undefined,
  }, { dir, now: h.now, log() {}, openGate: () => block });
  const engine = createBitgetKoruEngine({
    dataDir: dir, now: h.now, fetch: h.fetch, handoffMinGapMs: 20, l039MissWindowMs: 120_000, l234WindowMs: 10_000, chaseWaitMs: 5, maxChaseAttempts: 2,
    openGate: () => block,
    reserveL205QuotaGroup: params => { purposes.push(params.purpose); return l205.exdivBitgetKoruReserveQuotaGroup(params); },
    renewL205Quota: l205.exdivBitgetKoruRenewQuota,
    releaseL205Quota: l205.exdivBitgetKoruReleaseQuota,
  });
  const ids = (requestId: string) => ({ requestId, sessionId: 'sess-1' });
  const signed = (preview: Awaited<ReturnType<typeof engine.previewOpen>>) => ({
    previewId: preview.previewId, requestDigest: preview.requestDigest,
    expectedTermsRevision: preview.expectedTermsRevision, expectedTermsHash: preview.requiresTermsHash ?? undefined,
  });
  try {
    await engine.configureBitgetAccount({ source: 'dedicated', apiKey: 'bg-key-1', apiSecret: 'bg-secret-1', passphrase: 'bg-passphrase-1', label: 'Bitget 测试户' }, ids('acc-bg'));
    await engine.configureBinanceAccount({ source: 'dedicated', accountMode: 'standard', apiKey: 'bn-key-1', apiSecret: 'bn-secret-1', label: 'Binance 测试户' }, ids('acc-bn'));
    await engine.saveConfig({
      counterVenue: 'binance', makerVenue: 'bitget', hynixRatio: 0, hynixSplitMode: 'split_50_50', totalCapitalUsd: 60_000, sliceIntervalSec: 0,
      dividendTerms: { inSettlementQueue: true, snapshotTimeUtc8: '2026-12-29 05:00', basis: 'announced', expectedDividendPct: 8, confirmed: false },
    }, ids('cfg-1'));
    await engine.saveConfig({ dividendTerms: { confirmed: true } }, ids('cfg-2'));
    await engine.refreshMarket({ force: true });

    const params = { targetKoruUsd: 5_000, sliceUsd: 6_000 };
    h.behavior.placeMode = venue => {
      if (venue === 'binance') return 'custom_reject';
      block = OPEN;
      return 'fill';
    };
    const seed = await engine.executeOpen({ ...params, ...signed(await engine.previewOpen(params)) }, ids('open'));
    assert.equal(seed.job.status, 'attention', '首腿成交后对冲被拒，留下残腿');
    assert.equal(seed.state.exposure.balanced, false);
    h.behavior.placeMode = undefined;
    await engine.reconcile({}, ids('clear'));

    const mode = 'hedge_missing' as const;
    const fixed = await engine.executeRepair({ mode, ...signed(await engine.previewRepair({ mode })) }, ids('repair'));
    assert.equal(fixed.job.status, 'completed', fixed.job.message ?? '');
    assert.equal(fixed.state.exposure.balanced, true);
    assert.deepEqual(purposes, ['new-risk', 'hedge']);

    const sent = h.orders.length;
    const next = await engine.previewOpen(params);
    await assert.rejects(async () => engine.executeOpen({ ...params, ...signed(next) }, ids('blocked')),
      (error: unknown) => error instanceof BitgetKoruError && error.status === 409 && error.message.includes(OPEN.message));
    assert.equal(h.orders.length, sent);

    const close = { fullClose: true };
    const closed = await engine.executeClose({ ...close, ...signed(await engine.previewClose(close)) }, ids('close'));
    assert.equal(closed.job.status, 'completed', closed.job.message ?? '');
    assert.ok(h.orders.slice(sent).every(order => order.reduceOnly));
    assert.equal(purposes.length, 3, '平仓不经过额度检查');
  } finally { engine.close(); l205.close(); db.close(); }
}));
test('KORU：配额检查后账户刷新期间触发熔断，不受理、不发单并释放配额', () => withTempDir('tp-breaker-koru-admission-', async dir => {
  const h = createFakeBitgetKoruHarness();
  h.venues.bitget.uid = `gate-bg-admit-${process.pid}`;
  h.venues.binance.uid = `gate-bn-admit-${process.pid}`;
  let block: ReturnType<OpenGate> = null;
  let reserved = false;
  const released: string[] = [];
  const db = executorDb();
  const l205 = wireL205Arbiter({
    executorDb: () => db, oil: () => undefined, oilRules: () => undefined, oilBinanceBinding: () => undefined, apyx: () => undefined,
    exdivArb: () => undefined, crossEx: () => undefined, options: () => undefined, fundingbook: () => undefined,
  }, { dir, now: h.now, log() {}, openGate: () => block });
  const engine = createBitgetKoruEngine({
    dataDir: dir, now: h.now, handoffMinGapMs: 20, l039MissWindowMs: 120_000, l234WindowMs: 10_000, chaseWaitMs: 5, maxChaseAttempts: 2,
    fetch: async (url, init) => {
      if (reserved && !block) block = OPEN;
      return h.fetch(url, init);
    },
    openGate: () => block,
    reserveL205QuotaGroup: params => {
      const result = l205.exdivBitgetKoruReserveQuotaGroup(params);
      if (!result.blocked) reserved = true;
      return result;
    },
    renewL205Quota: l205.exdivBitgetKoruRenewQuota,
    releaseL205Quota: params => { released.push(params.key); return l205.exdivBitgetKoruReleaseQuota(params); },
  });
  const ids = (requestId: string) => ({ requestId, sessionId: 'sess-admission' });
  try {
    await engine.configureBitgetAccount({ source: 'dedicated', apiKey: 'bg-key-1', apiSecret: 'bg-secret-1', passphrase: 'bg-passphrase-1', label: 'Bitget 测试户' }, ids('acc-bg'));
    await engine.configureBinanceAccount({ source: 'dedicated', accountMode: 'standard', apiKey: 'bn-key-1', apiSecret: 'bn-secret-1', label: 'Binance 测试户' }, ids('acc-bn'));
    await engine.saveConfig({
      counterVenue: 'binance', makerVenue: 'bitget', hynixRatio: 0, hynixSplitMode: 'split_50_50', totalCapitalUsd: 60_000, sliceIntervalSec: 0,
      dividendTerms: { inSettlementQueue: true, snapshotTimeUtc8: '2026-12-29 05:00', basis: 'announced', expectedDividendPct: 8, confirmed: false },
    }, ids('cfg-1'));
    await engine.saveConfig({ dividendTerms: { confirmed: true } }, ids('cfg-2'));
    await engine.refreshMarket({ force: true });
    const params = { targetKoruUsd: 5_000, sliceUsd: 6_000 };
    const preview = await engine.previewOpen(params);
    await assert.rejects(async () => engine.executeOpen({
      ...params, previewId: preview.previewId, requestDigest: preview.requestDigest,
      expectedTermsRevision: preview.expectedTermsRevision, expectedTermsHash: preview.requiresTermsHash ?? undefined,
    }, ids('blocked-admission')), (error: unknown) =>
      error instanceof BitgetKoruError && error.status === 409 && error.message === OPEN.message);
    assert.equal(reserved, true, '确实先通过了配额预留，覆盖其后的受理空窗');
    assert.equal(h.orders.length, 0);
    const state = engine.stateView();
    assert.equal(state.activeJob, null);
    assert.ok(state.recentJobs.every(job => job.requestId !== 'blocked-admission'));
    assert.equal(released.length, 1, 'UID 锁和配额预留必须走既有释放路径');
    assert.match(released[0]!, /^bk:bgj-/);
  } finally { engine.close(); l205.close(); db.close(); }
}));
