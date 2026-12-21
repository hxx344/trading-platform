// Comprehensive audit regression & failure-path unit tests for Shard 5 (18 verified defects across
// AI runner, Replay recorder/engine, Monitor Binance funding guard, Funding-Arb settled/types/store/feed,
// Token-Regime alerts/types/feed, News EQN/feed, Asset daily-changes/Zerion/store, Daily-Report, and FundingBook).
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { createAgyCliRunner, createAiExecutionGate, withAiExecutionGate } from '../src/ai/agy-runner.ts';
import { calculateDailyChanges, readDailyChanges, readLatestDailyChange } from '../src/asset/daily-changes.ts';
import { openAssetDb } from '../src/asset/db.ts';
import type { HubPositions } from '../src/asset/positions-types.ts';
import {
  ZERION_MAX_POSITIONS,
  ZerionError,
  parseZerionPositions,
  readZerionPositions,
} from '../src/asset/sources/zerion.ts';
import { createAssetStore } from '../src/asset/store.ts';
import { ContractError } from '../src/contracts.ts';
import { collectDailyReportContext } from '../src/daily-report/collector.ts';
import { extractMetricsSnapshot } from '../src/daily-report/delta.ts';
import { DEFAULT_DAILY_REPORT_SETTINGS } from '../src/daily-report/schema.ts';
import { createDailyReportService } from '../src/daily-report/service.ts';
import { openDailyReportStore } from '../src/daily-report/store.ts';
import { createFundingArbFeed, type FundingArbPerpetualReader } from '../src/funding-arb/feed.ts';
import { createSettledHistory } from '../src/funding-arb/settled.ts';
import { openFundingArbStore } from '../src/funding-arb/store.ts';
import {
  DEFAULT_FUNDING_ARB_ECONOMICS,
  buildOpportunityRow,
  queryStateOpportunities,
  type FundingArbMarketSnapshot,
  type FundingArbStateQuery,
  type FundingArbVenueLeg,
} from '../src/funding-arb/types.ts';
import { compareHoldings } from '../src/fundingbook/holdings.ts';
import { DEFAULT_SETTINGS as DEFAULT_FUNDINGBOOK_SETTINGS, VENUE_SPECS as FUNDINGBOOK_VENUE_SPECS } from '../src/fundingbook/model.ts';
import type { StateView as FundingBookStateView } from '../src/fundingbook/views.ts';
import { createBinanceFundingGuard } from '../src/monitor/binance-funding-guard.ts';
import { numberFromUrl } from '../src/news/eqn.ts';
import { createNewsFeed, type NewsSocket } from '../src/news/feed.ts';
import { runReplaySimulation, type ReplayStrategyInstance } from '../src/replay/engine.ts';
import { parseRecordingBuffer } from '../src/replay/format.ts';
import { createBoundedRecorder } from '../src/replay/recorder.ts';
import { DEFAULT_EXECUTION_PARAMS, REPLAY_FORMAT_VERSION, type ReplayParsedDataset } from '../src/replay/types.ts';
import { createTokenRegimeAlertEngine } from '../src/token-regime/alerts.ts';
import { createTokenRegimeFeed } from '../src/token-regime/feed.ts';
import { createTokenRegimeStore } from '../src/token-regime/store.ts';
import {
  applyRegimeDebounce,
  evaluateTokenRegime,
  type RegimeEvaluationInput,
} from '../src/token-regime/types.ts';
import type { PerpetualFundingLeg } from '../src/vendor/perpetual-funding-history.ts';

function withTempDir<T>(prefix: string, fn: (dir: string) => Promise<T> | T): Promise<T> {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  return Promise.resolve()
    .then(() => fn(dir))
    .finally(() => {
      try { rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
    });
}

// -----------------------------------------------------------------------------
// Fix 01: src/ai/agy-runner.ts
// -----------------------------------------------------------------------------
test('Fix 01: agy-runner normalizes NaN timeoutMs, isolates concurrent 32-char prefix schema files, and never deadlocks AiExecutionGate on hung grandchild stdio', async () => {
  await withTempDir('tp-audit-agy-', async dir => {
    const stubScript = `
      const fs = require('node:fs');
      const args = process.argv.slice(1);
      const schemaIdx = args.indexOf('--json-schema');
      const timeoutIdx = args.indexOf('--print-timeout');
      const schema = JSON.parse(fs.readFileSync(args[schemaIdx + 1], 'utf8'));
      process.stdin.resume();
      process.stdin.on('end', () => {
        const out = {
          event: 'result',
          result: {
            status: 'SUCCESS',
            structured_output: { tag: schema.tag, printTimeout: args[timeoutIdx + 1], schemaFile: args[schemaIdx + 1] },
          },
        };
        process.stdout.write(JSON.stringify(out) + '\\n');
      });
    `;
    const gate = createAiExecutionGate();
    const rawRunner = createAgyCliRunner({
      bin: process.execPath,
      baseArgs: ['-e', stubScript, '--'],
      workDir: dir,
    });
    const gated = withAiExecutionGate(rawRunner, gate);

    // 1a) NaN timeoutMs falls back to 120s instead of passing "NaNs" or disabling anySignal
    const nanRes = await gated.run({
      runId: 'nan-timeout-check',
      prompt: 'hello',
      schema: { tag: 'nan-ok' },
      timeoutMs: Number.NaN,
      signal: new AbortController().signal,
    });
    assert.equal(nanRes.ok, true);
    if (nanRes.ok) {
      assert.deepEqual((nanRes.output as { tag: string; printTimeout: string }).printTimeout, '120s');
    }

    // 1b) Concurrent runs sharing identical 36-char runId prefix never collide on schema temp file
    const sharedPrefix = 'run_0123456789abcdef0123456789abcdef';
    const [r1, r2] = await Promise.all([
      rawRunner.run({
        runId: `${sharedPrefix}_first`,
        prompt: 'first',
        schema: { tag: 'schema-A' },
        timeoutMs: 10_000,
        signal: new AbortController().signal,
      }),
      rawRunner.run({
        runId: `${sharedPrefix}_second`,
        prompt: 'second',
        schema: { tag: 'schema-B' },
        timeoutMs: 10_000,
        signal: new AbortController().signal,
      }),
    ]);
    assert.equal(r1.ok, true);
    assert.equal(r2.ok, true);
    if (r1.ok && r2.ok) {
      const o1 = r1.output as { tag: string; schemaFile: string };
      const o2 = r2.output as { tag: string; schemaFile: string };
      assert.equal(o1.tag, 'schema-A');
      assert.equal(o2.tag, 'schema-B');
      assert.notEqual(o1.schemaFile, o2.schemaFile);
    }

    // 1c) Failure path: child ignores SIGTERM and spawns a grandchild holding stdout pipe open; abort must force-settle and release gate
    const stubbornScript = `
      const { spawn } = require('node:child_process');
      process.on('SIGTERM', () => {});
      const grand = spawn(process.execPath, ['-e', 'setTimeout(() => process.exit(0), 7000)'], {
        stdio: 'inherit',
        windowsHide: true,
      });
      grand.unref();
      setInterval(() => {}, 1000);
    `;
    const stubbornRunner = withAiExecutionGate(
      createAgyCliRunner({
        bin: process.execPath,
        baseArgs: ['-e', stubbornScript, '--'],
        workDir: dir,
      }),
      gate,
    );
    const abortCtrl = new AbortController();
    setTimeout(() => abortCtrl.abort(), 80);
    const aborted = await stubbornRunner.run({
      runId: 'stubborn-cancel',
      prompt: 'hang',
      schema: { type: 'object' },
      timeoutMs: 30_000,
      signal: abortCtrl.signal,
    });
    assert.equal(aborted.ok, false);
    if (!aborted.ok) assert.equal(aborted.kind, 'cancelled');
    assert.equal(gate.busy, false, 'AiExecutionGate must be released after force-terminating stubborn child tree');
  });
});

// -----------------------------------------------------------------------------
// Fix 02: src/replay/recorder.ts
// -----------------------------------------------------------------------------
test('Fix 02: BoundedRecorder isolates malformed single events, commits maximal fitting gzip prefix on quota overflow, and prevents L214 restart_resume watermark regression', async () => {
  await withTempDir('tp-audit-rec-', async dir => {
    const recDir = join(dir, 'recordings');
    const baseTs = 1_765_000_000_000;
    const instruments = [
      { venue: 'binance', symbol: 'BTCUSDT', priceStep: '0.01', qtyStep: '0.001', minQty: '0.001', minNotional: '5' },
    ];

    // 2a) Single malformed / non-serializable events are isolated without losing buffered valid events
    const rec = createBoundedRecorder({
      dir: recDir,
      fileName: 'isolated.jsonl',
      meta: { datasetId: 'iso', title: 'Iso', createdAt: baseTs, instruments },
      now: () => baseTs + 50,
    });
    assert.equal(rec.record({ type: 'quote', venue: 'binance', symbol: 'BTCUSDT', sourceTs: baseTs, recvTs: baseTs + 1, bid: '100', ask: '101' }), true);
    // Malformed timestamp (NaN) + unserializable BigInt payload
    assert.equal(rec.record({ type: 'quote', venue: 'binance', symbol: 'BTCUSDT', sourceTs: Number.NaN, recvTs: baseTs + 2, bid: '100', ask: '101' }), false);
    const badBigInt = Object.assign(
      { type: 'quote' as const, venue: 'binance', symbol: 'BTCUSDT', sourceTs: baseTs + 5, recvTs: baseTs + 6, bid: '100', ask: '101' },
      { extra: 123n },
    );
    assert.equal(rec.record(badBigInt), false);
    assert.equal(rec.record({ type: 'quote', venue: 'binance', symbol: 'BTCUSDT', sourceTs: baseTs + 10, recvTs: baseTs + 11, bid: '100.5', ask: '101.5' }), true);
    assert.equal(rec.stats().degradedReason, null);
    assert.equal(rec.close(), true);
    assert.equal(rec.stats().writtenEvents, 2);
    assert.equal(rec.stats().droppedEvents, 2);
    const parsedIso = parseRecordingBuffer(readFileSync(join(recDir, 'isolated.jsonl')));
    assert.equal(parsedIso.events.length, 2);

    // 2b) L214 restart_resume watermark non-regression on new stream + wall-clock rollback
    const resumed = createBoundedRecorder({
      dir: recDir,
      fileName: 'isolated.jsonl',
      meta: { datasetId: 'iso', title: 'Iso', createdAt: baseTs, instruments },
      now: () => baseTs - 9_000, // wall-clock rolled back below lastSourceTs (baseTs + 10)
    });
    assert.equal(resumed.record({ type: 'mark', venue: 'binance', symbol: 'BTCUSDT', sourceTs: baseTs + 20, recvTs: baseTs + 21, markPrice: '101.0' }), true);
    assert.equal(resumed.close(), true);
    const parsedResumed = parseRecordingBuffer(readFileSync(join(recDir, 'isolated.jsonl')));
    const gapEv = parsedResumed.events.find(e => e.type === 'gap');
    assert.ok(gapEv && gapEv.type === 'gap');
    assert.ok(gapEv.sourceTs >= baseTs + 10, `Expected gap.sourceTs >= ${baseTs + 10}, got ${gapEv.sourceTs}`);

    // 2c) Gzip batch quota overflow commits maximal fitting prefix and rolls back stats().writtenEvents honestly
    const gzRec = createBoundedRecorder({
      dir: recDir,
      fileName: 'overflow.jsonl.gz',
      meta: { datasetId: 'ovf', title: 'Ovf', createdAt: baseTs, instruments },
      maxFileBytes: 1_200,
      maxTotalBytes: 10_000,
    });
    // High-entropy valid decimals fit 8 * 1200 plain bytes in record() but exceed 1200 compressed bytes
    let acceptedInMem = 0;
    for (let i = 0; i < 65; i++) {
      const p1 = String(Math.abs(Math.trunc(Math.sin(i * 12.9898 + 1) * 1e15))).padStart(15, '1');
      const p2 = String(Math.abs(Math.trunc(Math.cos(i * 78.233 + 2) * 1e15))).padStart(15, '2');
      const ok = gzRec.record({
        type: 'quote',
        venue: 'binance',
        symbol: 'BTCUSDT',
        sourceTs: baseTs + i * 10,
        recvTs: baseTs + i * 10 + 1,
        bid: `100.${p1.slice(0, 12)}`,
        ask: `101.${p2.slice(0, 12)}`,
        bidQty: `${p1}.${p2}`,
        askQty: `${p2}.${p1}`,
      });
      if (ok) acceptedInMem++;
    }
    assert.ok(acceptedInMem > 5);
    assert.equal(gzRec.close(), false);
    const st = gzRec.stats();
    assert.ok(st.degradedReason?.includes('超过配额上限'));
    assert.ok(existsSync(join(recDir, 'overflow.jsonl.gz')), 'Fitting gzip prefix must be persisted before degrading');
    const persistedGz = parseRecordingBuffer(readFileSync(join(recDir, 'overflow.jsonl.gz')));
    assert.ok(persistedGz.events.length > 0 && persistedGz.events.length < acceptedInMem);
    assert.equal(st.writtenEvents, persistedGz.events.length, 'writtenEvents must reflect durable committed events');
  });
});

// -----------------------------------------------------------------------------
// Fix 03: src/replay/engine.ts
// -----------------------------------------------------------------------------
test('Fix 03: Replay engine preserves exact sub-cent open prices (zero phantom PnL) and rejects crossed books on close intents', async () => {
  const t0 = 1_765_000_000_000;
  const dataset: ReplayParsedDataset = {
    meta: {
      type: 'meta',
      format: REPLAY_FORMAT_VERSION,
      datasetId: 'subcent',
      title: 'Sub-cent & crossed close',
      createdAt: t0,
      instruments: [
        { venue: 'binance', symbol: 'PEPEUSDT', priceStep: '0.000000001', qtyStep: '1000', minQty: '1000', minNotional: '1' },
        { venue: 'bybit', symbol: 'PEPEUSDT', priceStep: '0.000000001', qtyStep: '1000', minQty: '1000', minNotional: '1' },
      ],
    },
    events: [
      // Tick 1: identical sub-cent quotes on both venues -> open
      { type: 'quote', venue: 'binance', symbol: 'PEPEUSDT', sourceTs: t0, recvTs: t0, seq: 1, bid: '0.000008124', ask: '0.000008125' },
      { type: 'quote', venue: 'bybit', symbol: 'PEPEUSDT', sourceTs: t0, recvTs: t0, seq: 1, bid: '0.000008124', ask: '0.000008125' },
      // Tick 2: crossed book on bybit -> strategy tries to close -> must be rejected with crossed_book
      { type: 'quote', venue: 'bybit', symbol: 'PEPEUSDT', sourceTs: t0 + 100, recvTs: t0 + 100, seq: 2, bid: '0.000008200', ask: '0.000008100' },
      // Tick 3: valid book where close price equals exact open fill price (buy ask=8125 -> sell bid=8125; sell bid=8124 -> buy ask=8124)
      { type: 'quote', venue: 'binance', symbol: 'PEPEUSDT', sourceTs: t0 + 200, recvTs: t0 + 200, seq: 2, bid: '0.000008125', ask: '0.000008126' },
      { type: 'quote', venue: 'bybit', symbol: 'PEPEUSDT', sourceTs: t0 + 200, recvTs: t0 + 200, seq: 3, bid: '0.000008123', ask: '0.000008124' },
    ],
    sourceFormat: 'tp-rec-v1',
    malformedLines: 0,
    duplicateDropped: 0,
    outOfOrderDropped: 0,
    truncated: false,
  };

  let step = 0;
  const strategy: ReplayStrategyInstance = {
    id: 'native-spread',
    onEvent(_ev, ctx) {
      step++;
      if (step === 2 && ctx.positions.length === 0) {
        return {
          kind: 'open',
          direction: 'short-spread',
          legA: { venue: 'binance', symbol: 'PEPEUSDT', side: 'buy', delayMs: 0, maker: true },
          legB: { venue: 'bybit', symbol: 'PEPEUSDT', side: 'sell', delayMs: 0, maker: true },
          orderNotionalUsd: 1_000,
          equalQty: true,
          batches: 1,
          entrySpread: 0,
        };
      }
      if (ctx.positions.length > 0 && !ctx.pendingCloseIds.has(ctx.positions[0]!.id)) {
        return {
          kind: 'close',
          positionId: ctx.positions[0]!.id,
          legADelayMs: 0,
          legBDelayMs: 0,
          legAMaker: true,
          legBMaker: true,
          exitSpread: 0,
          exitReason: 'regression',
        };
      }
      return null;
    },
  };

  const report = await runReplaySimulation({
    dataset,
    strategy,
    execution: { ...DEFAULT_EXECUTION_PARAMS, latencyMs: 0, makerFeeBps: 0, takerFeeBps: 0, slippageBps: 0 },
    strategyParams: {
      symbol: 'PEPEUSDT',
      longVenue: 'binance',
      shortVenue: 'bybit',
      openSpreadBps: 10,
      closeSpreadBps: 0,
      stopLossBps: 0,
      orderNotionalUsd: 1_000,
      maxPositionNotionalUsd: 2_000,
      hedgeDelayMs: 0,
      minHoldMs: 0,
      cooldownMs: 0,
      sustainedMs: 0,
      maxBatches: 1,
    },
  });

  assert.equal(report.stats.rejectionsByReason.crossed_book, 2, 'Close intents while peer leg book is crossed must record crossed_book rejections');
  assert.equal(report.trades.length, 1);
  assert.equal(report.trades[0]!.grossPnlUsd, 0, 'Zero-move sub-cent round trip must produce 0.0000 gross PnL');
  assert.equal(report.stats.netPnlUsd, 0);
});

// -----------------------------------------------------------------------------
// Fix 04: src/monitor/binance-funding-guard.ts
// -----------------------------------------------------------------------------
test('Fix 04: Binance funding guard fails closed when limit > safeLimit lacks startTime on full page or when continuation rows overlap cursor', async () => {
  const clock = Date.UTC(2026, 11, 20, 0, 0, 0);
  const guard = createBinanceFundingGuard({ now: () => clock, safeLimit: 5 });

  // 4a) Missing startTime with full safeLimit page must fail closed (L093) rather than silently returning 5 truncated rows for limit=20
  const fullNoStart = guard.wrapFetch(async () => Response.json(
    Array.from({ length: 5 }, (_, i) => ({ symbol: 'BTCUSDT', fundingTime: 1000 + i * 100, fundingRate: '0.0001' })),
  ));
  await assert.rejects(
    fullNoStart('https://fapi.binance.com/fapi/v1/fundingRate?symbol=BTCUSDT&limit=20', {}),
    /requires startTime/,
  );

  // Under-full page (< safeLimit) without startTime is complete and succeeds
  const shortNoStart = guard.wrapFetch(async () => Response.json(
    Array.from({ length: 3 }, (_, i) => ({ symbol: 'BTCUSDT', fundingTime: 1000 + i * 100, fundingRate: '0.0001' })),
  ));
  const okRes = await shortNoStart('https://fapi.binance.com/fapi/v1/fundingRate?symbol=BTCUSDT&limit=20', {});
  assert.equal(okRes.status, 200);
  assert.equal(((await okRes.json()) as unknown[]).length, 3);

  // 4b) Continuation page returning overlapping duplicate row < cursor (even if last row >= cursor) must reject
  let pageCalls = 0;
  const overlapFetch = guard.wrapFetch(async () => {
    pageCalls++;
    if (pageCalls === 1) {
      return Response.json(Array.from({ length: 5 }, (_, i) => ({ symbol: 'BTCUSDT', fundingTime: 1000 + i * 100, fundingRate: '0.0001' })));
    }
    // cursor is 1401; row[0] overlaps at 1400 (< 1401), row[1] is 1500 (>= 1401)
    return Response.json([
      { symbol: 'BTCUSDT', fundingTime: 1400, fundingRate: '0.0001' },
      { symbol: 'BTCUSDT', fundingTime: 1500, fundingRate: '0.0001' },
    ]);
  });
  await assert.rejects(
    overlapFetch('https://fapi.binance.com/fapi/v1/fundingRate?symbol=BTCUSDT&startTime=1000&limit=10', {}),
    /did not advance/,
  );
});

// -----------------------------------------------------------------------------
// Fix 05: src/funding-arb/settled.ts
// -----------------------------------------------------------------------------
test('Fix 05: computeSettledPairStability rejects multi-day archival blackouts on schedule-less legs instead of interpolating fake settled stability', () => {
  const HOUR = 3_600_000;
  const DAY = 86_400_000;
  const now = Date.UTC(2026, 11, 20, 0, 0, 0);

  const makeVenueLeg = (venue: 'binance' | 'bybit'): FundingArbVenueLeg => ({
    assetKey: 'crypto:BTC',
    symbol: 'BTC',
    category: 'crypto',
    venue,
    contractSymbol: 'BTCUSDT',
    quoteCurrency: 'USDT',
    monitorBase: 'BTC',
    historyIdentity: `${venue}:BTCUSDT`,
    listedAt: now - 60 * DAY,
    rate: 0.0001,
    intervalHours: 8,
    annualized: 0.1095,
    nextFundingAt: now + 8 * HOUR,
    bid: 100_000,
    ask: 100_010,
    mark: 100_005,
    spreadBps: 1,
    spread1kBps: null,
    spread100kBps: null,
    takerFeeBps: 4,
    fundingAt: now - 1_000,
    bidAskAt: now - 1_000,
    marketStatus: 'open',
    volume24hUsd: 1_000_000,
    openInterestUsd: 5_000_000,
    scaled: false,
    varQuotes: null,
  });

  const longLeg = makeVenueLeg('binance');
  const shortLeg = makeVenueLeg('bybit');

  // Schedule-less archive leg with a 3-day internal blackout inside the 7d window
  const recordsWithBlackout: Array<{ time: number; rate: number }> = [];
  for (let h = -180; h <= 0; h += 8) {
    const t = now + h * HOUR;
    if (h > -120 && h < -40) continue; // 80-hour (> 24h) blackout!
    recordsWithBlackout.push({ time: t, rate: h < 0 ? 0.0001 : 0.0001 });
  }
  const cleanRecords: Array<{ time: number; rate: number }> = [];
  for (let h = -180; h <= 0; h += 8) {
    cleanRecords.push({ time: now + h * HOUR, rate: 0.0005 });
  }

  const archive = new Map<string, PerpetualFundingLeg>([
    ['binance:BTCUSDT', {
      key: 'binance:BTCUSDT',
      exchange: 'binance',
      symbol: 'BTCUSDT',
      identity: 'binance:BTCUSDT',
      listedAt: now - 60 * DAY,
      coverage: { from: now - 8 * DAY, to: now },
      records: recordsWithBlackout,
      schedule: null,
      status: 'ready',
      error: '',
      fetchedAt: now,
      freshUntil: now + 600_000,
    }],
    ['bybit:BTCUSDT', {
      key: 'bybit:BTCUSDT',
      exchange: 'bybit',
      symbol: 'BTCUSDT',
      identity: 'bybit:BTCUSDT',
      listedAt: now - 60 * DAY,
      coverage: { from: now - 8 * DAY, to: now },
      records: cleanRecords,
      schedule: null,
      status: 'ready',
      error: '',
      fetchedAt: now,
      freshUntil: now + 600_000,
    }],
  ]);

  const reader: FundingArbPerpetualReader = {
    running: () => true,
    liveQuotes: () => [],
    fundingArchive: key => archive.get(key),
  };
  const stop = new AbortController();
  const settled = createSettledHistory(() => reader, () => now, stop.signal);
  const snap: FundingArbMarketSnapshot = {
    capturedAt: now,
    monitorSource: 'monitor',
    varSource: 'none',
    venues: [],
    byAsset: new Map([['crypto:BTC', [longLeg, shortLeg]]]),
  };
  settled.sync(snap, []);

  const res7d = settled.lookup(now)(longLeg, shortLeg, '7d');
  assert.equal(res7d?.stability ?? null, null, 'Multi-day blackout must not produce interpolated settled stability');
  stop.abort();
});

// -----------------------------------------------------------------------------
// Fix 06: src/funding-arb/types.ts
// -----------------------------------------------------------------------------
test('Fix 06: queryStateOpportunities respects isLegFundingFresh identically to buildOpportunityRow when alreadyAged has stale funding legs', () => {
  const now = Date.UTC(2026, 11, 20, 12, 0, 0);
  const HOUR = 3_600_000;
  const staleLong: FundingArbVenueLeg = {
    assetKey: 'crypto:ETH',
    symbol: 'ETH',
    category: 'crypto',
    venue: 'binance',
    contractSymbol: 'ETHUSDT',
    quoteCurrency: 'USDT',
    monitorBase: 'ETH',
    historyIdentity: 'binance:ETHUSDT',
    listedAt: now - 30 * 86_400_000,
    rate: -0.0002,
    intervalHours: 8,
    annualized: -0.219,
    nextFundingAt: now + 4 * HOUR,
    bid: 3_500,
    ask: 3_500.5,
    mark: 3_500.25,
    spreadBps: 1.4,
    spread1kBps: null,
    spread100kBps: null,
    takerFeeBps: 4,
    fundingAt: now - 10 * 60_000, // 10 minutes old (> 5m legFundingStaleMs!)
    bidAskAt: now - 1_000,
    marketStatus: 'open',
    volume24hUsd: 1_000_000,
    openInterestUsd: 5_000_000,
    scaled: false,
    varQuotes: null,
  };
  const freshShort: FundingArbVenueLeg = {
    ...staleLong,
    venue: 'bybit',
    historyIdentity: 'bybit:ETHUSDT',
    rate: 0.0004,
    annualized: 0.438,
    fundingAt: now - 5_000,
  };

  const snapshot: FundingArbMarketSnapshot = {
    capturedAt: now,
    monitorSource: 'monitor',
    varSource: 'none',
    venues: [],
    byAsset: new Map([['crypto:ETH', [staleLong, freshShort]]]),
  };
  const query: FundingArbStateQuery = {
    ...DEFAULT_FUNDING_ARB_ECONOMICS,
    window: '24h',
    execMode: 'taker',
    varTier: 'base',
    paybackBasis: 'current',
    category: 'all',
    venue: 'all',
    stability: 'all',
    minGapAnnPct: null,
    maxPaybackDays: 5, // must exclude pair because stale funding makes current paybackDays === null!
    search: '',
    viewMode: 'allPairs',
    sort: 'paybackAsc',
    page: 1,
    pageSize: 50,
  };

  const directRow = buildOpportunityRow(staleLong, freshShort, 2, {
    ...DEFAULT_FUNDING_ARB_ECONOMICS,
    now,
    window: '24h',
    execMode: 'taker',
    varTier: 'base',
    paybackBasis: 'current',
  });
  assert.equal(directRow.cost.paybackDays, null);
  assert.equal(directRow.economics.status, 'observe');

  const scanned = queryStateOpportunities(snapshot, query, {
    ...DEFAULT_FUNDING_ARB_ECONOMICS,
    now,
    alreadyAged: true,
  });
  assert.equal(scanned.totalFiltered, 0, 'Phase-1 scanner must drop stale-funding pair when maxPaybackDays is set');
});

// -----------------------------------------------------------------------------
// Fix 07: src/funding-arb/store.ts
// -----------------------------------------------------------------------------
test('Fix 07: FundingArbStore invalidates stabilityCache on bindWatchlist contract rollover and mid-bucket identity swaps', () => {
  const now = Date.UTC(2026, 11, 20, 12, 0, 0);
  const STEP = 15 * 60_000;
  const store = openFundingArbStore({ now: () => now });

  for (let i = 96; i >= 0; i--) {
    const t = now - i * STEP;
    store.recordBuckets([
      { assetKey: 'crypto:SOL', venue: 'binance', identity: 'bn-sol-v1', annRate: 0.05, rate: 0.00005, intervalH: 8, spreadBps: 1, spread1kBps: null, spread100kBps: null, takerFeeBps: 4 },
      { assetKey: 'crypto:SOL', venue: 'bybit', identity: 'by-sol-v1', annRate: 0.25, rate: 0.00025, intervalH: 8, spreadBps: 1, spread1kBps: null, spread100kBps: null, takerFeeBps: 4 },
    ], t + 1_000);
  }

  // Warm cache
  assert.notEqual(store.pairStability('crypto:SOL', 'binance', 'bybit', '24h', now), null);

  // Mid-bucket identity swap on binance (same 15m bucket -> pending.length === 0)
  const inserted = store.recordBuckets([
    { assetKey: 'crypto:SOL', venue: 'binance', identity: 'bn-sol-v2', annRate: 0.05, rate: 0.00005, intervalH: 8, spreadBps: 1, spread1kBps: null, spread100kBps: null, takerFeeBps: 4 },
  ], now + 2_000);
  assert.equal(inserted, 0);
  assert.equal(
    store.pairStability('crypto:SOL', 'binance', 'bybit', '24h', now),
    null,
    'Mid-bucket contract identity change must immediately invalidate cached pairStability',
  );
  store.close();
});

// -----------------------------------------------------------------------------
// Fix 08: src/funding-arb/feed.ts
// -----------------------------------------------------------------------------
test('Fix 08: FundingArbFeed testAlert rolls back 60s cooldown on webhook failure and locks cooldown only after success', async () => {
  let clock = Date.UTC(2026, 11, 20, 12, 0, 0);
  let shouldFail = true;
  const feed = createFundingArbFeed({
    now: () => clock,
    enableExternalFallback: false,
    alertRobotName: 'quant-bot',
    alertSendTest: async () => {
      if (shouldFail) throw new Error('feishu webhook 502');
    },
  });
  try {
    await assert.rejects(feed.testAlert(), /502/);
    // Immediate retry 1s later must succeed instead of throwing 429 cooldown
    clock += 1_000;
    shouldFail = false;
    const ok = await feed.testAlert();
    assert.equal(ok.ok, true);
    // Subsequent call within 60s after success MUST enforce 429 cooldown
    clock += 2_000;
    await assert.rejects(
      feed.testAlert(),
      (err: unknown) => err instanceof ContractError && err.status === 429,
    );
  } finally {
    feed.close();
  }
});

// -----------------------------------------------------------------------------
// Fix 09: src/token-regime/alerts.ts
// -----------------------------------------------------------------------------
test('Fix 09: Token-Regime alert engine does not burn whale tx dedup keys or lock rule cooldowns when Feishu delivery fails', async () => {
  await withTempDir('tp-audit-tr-alert-', async dir => {
    let clock = Date.UTC(2026, 11, 20, 12, 0, 0);
    let deliverOk = false;
    const store = createTokenRegimeStore({ dir });
    const engine = createTokenRegimeAlertEngine({
      store,
      robotName: 'monitor-bot',
      notify: () => deliverOk,
      now: () => clock,
    });
    engine.saveConfig({
      expectedRevision: 0,
      config: {
        enabled: true,
        regimeSwitchEnabled: true,
        watchRegimes: ['distribution_warning'],
        cexInflowSingleMinUsd: 100_000,
        cexInflow1hNetMinUsd: 200_000,
        oiDrop1hPct: 15,
        oiDrop4hPct: null,
        fundingCollapseEnabled: true,
        fundingCollapseHigh8hPct: 0.05,
        fundingCollapseDrop8hPct: 0.04,
        cooldownMinutes: 60,
      },
    });

    const evalPayload = () => ({
      tokenId: 'arb',
      symbol: 'ARB',
      now: clock,
      price: 1.25,
      regimeSwitch: {
        from: 'controlled_markup' as const,
        to: 'distribution_warning' as const,
        prevDurationMs: 7_200_000,
        evidences: [],
      },
      recentTransfers: [{
        tokenId: 'arb',
        chainId: 1 as const,
        tokenAddress: '0x912ce59144191c1204e64559fe8253a0e49e6548',
        txHash: '0x' + 'a'.repeat(64),
        logIndex: 0,
        blockNumber: 100,
        timestamp: clock - 30_000,
        fromAddress: '0x' + '1'.repeat(40),
        toAddress: '0x' + '2'.repeat(40),
        amountTokens: 200_000,
        usdValue: 250_000,
        flowType: 'cex_inflow' as const,
        fromTagType: 'whale' as const,
        toTagType: 'cex_hot' as const,
        fromLabel: 'Whale A',
        toLabel: 'Binance Hot',
        exchangeName: 'Binance',
      }],
      flowAsOf: clock,
      cexInflow1hNetUsd: 250_000,
      oiNowByVenue: { binance: 800_000, bybit: 800_000 },
      oi1hAgoByVenue: { binance: 1_000_000, bybit: 1_000_000 }, // -20% drop
      oi4hAgoByVenue: {},
      venueFunding: [
        { exchange: 'binance', current8h: 0.00001, prev4hAvg8h: 0.0008 },
        { exchange: 'bybit', current8h: 0.00002, prev4hAvg8h: 0.0007 },
      ],
    });

    // First attempt: notify returns false -> all 5 alerts record 'failed'
    const first = engine.evaluateToken(evalPayload());
    assert.equal(first.length, 5);
    assert.ok(first.every(r => r.delivered === 'failed'));

    // Retry 1 minute later (inside 60m cooldown) with notify=true -> ALL 5 alerts must retry and deliver 'sent'!
    clock += 60_000;
    deliverOk = true;
    const second = engine.evaluateToken(evalPayload());
    assert.equal(second.length, 5, 'Failed deliveries must not lock cooldown or burn whale tx dedup key');
    assert.ok(second.every(r => r.delivered === 'sent'));

    // Third evaluation 1 minute after success MUST be suppressed by cooldown / tx dedup
    clock += 60_000;
    const third = engine.evaluateToken(evalPayload());
    assert.equal(third.length, 0);
    store.close();
  });
});

// -----------------------------------------------------------------------------
// Fix 10: src/token-regime/types.ts
// -----------------------------------------------------------------------------
test('Fix 10: evaluateTokenRegime counts simultaneous Perp fundingCollapse + DEX dexSellHeavy as 2 distribution hits, and applyRegimeDebounce guards NaN rounds', () => {
  const now = Date.UTC(2026, 11, 20, 12, 0, 0);
  const input: RegimeEvaluationInput = {
    symbol: 'OP',
    now,
    price: 2.8,
    pricePercentile14d: 88, // high zone >= 78
    priceSpanDays: 14,
    drawdownFromHighPct: 3,
    gainFromLowPct: 45,
    change1hPct: -0.5,
    change24hPct: 2.5,
    change7dPct: 25,
    aboveShortMa: true,
    historyBarsCount: 80,
    oiSharedVenues: ['binance', 'bybit'],
    oiChange1hPct: -1,
    oiChange4hPct: -2,
    oiChange24hPct: 4, // no OI sharp drop
    fundingRate8h: 0.00002,
    fundingPrev4hAvg8h: 0.0008, // collapsed from +0.08%/8h to +0.002%/8h!
    comparableFunding8h: 0.00002,
    fundingSpreadAnnPct: 2,
    fundingVenueCount: 2,
    hasOnchainBinding: false,
    flowCoverage: { from: null, through: null, complete1h: false, complete24h: false, detail: 'none' },
    cexInflow24hUsd: null,
    cexNetInflow24hUsd: null,
    cexInflow1hUsd: null,
    mmOrTreasuryInflow24hUsd: null,
    internalCexRebalanceCount24h: null,
    top10HolderPct: null,
    dexSellShareH1: 0.68, // heavy DEX sell pressure + liquidity drop!
    dexLiquidityChange24hPct: -12,
    tvlFdvRatio: null,
    realUnlock7dTokens: 0,
    realUnlock7dPct: null,
    nominalUnlock7dTokens: 0,
    realUnlockRecipientOutflowUsd: null,
  };

  const res = evaluateTokenRegime(input);
  assert.equal(res.candidate, 'distribution_warning');
  assert.ok(res.evidences.some(e => e.dimension === 'perp'));
  assert.ok(res.evidences.some(e => e.dimension === 'dex'));

  // applyRegimeDebounce with NaN debounceRounds defaults to 2 rounds instead of never switching
  const s0 = { confirmed: 'controlled_markup' as const, confirmedSince: now - 3_600_000, pendingCandidate: null, pendingCount: 0 };
  const r1 = applyRegimeDebounce(s0, { ...res, urgentDistribution: false }, now, Number.NaN);
  assert.equal(r1.switched, false);
  const r2 = applyRegimeDebounce(r1.next, { ...res, urgentDistribution: false }, now + 60_000, Number.NaN);
  assert.equal(r2.switched, true);
  assert.equal(r2.toRegime, 'distribution_warning');
});

// -----------------------------------------------------------------------------
// Fix 11: src/token-regime/feed.ts
// -----------------------------------------------------------------------------
test('Fix 11: Token-Regime 14d price window deduplicates overlapping 1h/4h bucketTs and discounts multi-day blackout gaps in priceSpanDays', async () => {
  await withTempDir('tp-audit-tr-feed-', async dir => {
    const HOUR = 3_600_000;
    const DAY = 86_400_000;
    const at = Date.UTC(2026, 11, 20, 8, 0, 0); // exact 4h + 1h boundary
    const store = createTokenRegimeStore({ dir });
    const saved = store.saveWatchedToken({ symbol: 'SUI', displayName: 'Sui', chains: [] }, at);

    // Insert only 2 distinct historical timestamps (at - 4h, at), duplicated across BOTH '1h' and '4h'
    for (const ts of [at - 4 * HOUR, at]) {
      store.upsertPerpBars([
        { tokenId: saved.id, exchange: 'binance', interval: '1h', bucketTs: ts, closePrice: 3.1, volumeUsd: 1e6, oiCoin: 1e6, oiUsd: 3.1e6, fundingRate8h: 0.0001, fundingAt: ts },
        { tokenId: saved.id, exchange: 'binance', interval: '4h', bucketTs: ts, closePrice: 3.1, volumeUsd: 4e6, oiCoin: 1e6, oiUsd: 3.1e6, fundingRate8h: 0.0001, fundingAt: ts },
      ], { allowHistoricalBackfill: true });
    }

    const feed = createTokenRegimeFeed({ store, now: () => at });
    try {
      const detailCold = feed.detailView(saved.id, '7d', '1h');
      assert.equal(
        detailCold.token.candidateRegime,
        'insufficient_data',
        '2 distinct timestamps duplicated across 1h & 4h must not bypass the >=4 distinct points cold-start minimum',
      );
      assert.ok(detailCold.token.primaryEvidence.includes('历史 K 线位置'));

      // Now insert 3 old 4h bars 13 days ago (creating a >12-day sampling blackout before `at - 4h`)
      for (const ts of [at - 13 * DAY, at - 13 * DAY + 4 * HOUR, at - 13 * DAY + 8 * HOUR]) {
        store.upsertPerpBars([
          { tokenId: saved.id, exchange: 'binance', interval: '4h', bucketTs: ts, closePrice: 2.5, volumeUsd: 4e6, oiCoin: 1e6, oiUsd: 2.5e6, fundingRate8h: 0.0001, fundingAt: ts },
        ], { allowHistoricalBackfill: true });
      }
      // Also add 2 more recent 1h bars so historyBarsCount >= 4 is met
      for (const ts of [at - 2 * HOUR, at - HOUR]) {
        store.upsertPerpBars([
          { tokenId: saved.id, exchange: 'binance', interval: '1h', bucketTs: ts, closePrice: 3.05, volumeUsd: 1e6, oiCoin: 1e6, oiUsd: 3.05e6, fundingRate8h: 0.0001, fundingAt: ts },
        ], { allowHistoricalBackfill: true });
      }
      const detailBlackout = feed.detailView(saved.id, '7d', '1h');
      assert.notEqual(detailBlackout.token.candidateRegime, 'insufficient_data');
      // Primary evidence must NOT label a 12.5-day blackout as a full "14d" span!
      assert.equal(
        detailBlackout.token.primaryEvidence.includes('14d 分位'),
        false,
        `12.5-day blackout must not claim 14d coverage: ${detailBlackout.token.primaryEvidence}`,
      );
    } finally {
      feed.close();
      store.close();
    }
  });
});

// -----------------------------------------------------------------------------
// Fix 12: src/news/eqn.ts & src/news/feed.ts
// -----------------------------------------------------------------------------
test('Fix 12: numberFromUrl rejects malformed/zero URLs without throwing, and NewsFeed suppresses duplicate late unnumbered WS pushes', async () => {
  assert.equal(numberFromUrl(null), null);
  assert.equal(numberFromUrl('not-a-valid-url'), null);
  assert.equal(numberFromUrl('/main/16010'), null);
  assert.equal(numberFromUrl('https://eqn.news/main/0'), null);
  assert.equal(numberFromUrl('https://eqn.news/main/16010'), 16010);

  let clock = Date.UTC(2026, 11, 20, 12, 0, 0);
  const openListeners: Array<() => void> = [];
  const msgListeners: Array<(event: { data: unknown }) => void> = [];
  const fakeSocket: NewsSocket = {
    addEventListener(type: 'open' | 'close' | 'error' | 'message', handler: unknown) {
      if (type === 'open') openListeners.push(handler as () => void);
      if (type === 'message') msgListeners.push(handler as (event: { data: unknown }) => void);
    },
    send() {},
    close() {},
  };

  const feed = createNewsFeed({
    now: () => clock,
    connect: () => fakeSocket,
    log: () => {},
    fetchImpl: async () => Response.json({
      items: [{
        no: 16010,
        time: new Date(clock).toISOString(),
        channels: ['important'],
        source: 'EQN',
        zh: '美联储维持利率不变',
        en: 'Fed holds rates steady',
        coins: ['BTC'],
        url: 'https://eqn.news/main/16010',
      }],
    }),
  });

  try {
    // Open WS -> triggers initial REST refresh loading verified item no=16010
    for (const fn of openListeners) fn();
    await new Promise(resolve => setTimeout(resolve, 30));
    assert.equal(feed.flash().items.length, 1);
    assert.equal(feed.flash().items[0]!.no, 16010);

    // Late WS push arrives WITHOUT an EQN url/number for the exact same headline 5 seconds later
    clock += 5_000;
    const latePush = JSON.stringify({
      source_name: 'EQN',
      news_title: '美联储维持利率不变',
      url: 'https://federalreserve.gov/press/2026', // non-eqn URL -> no === null
      timestamp: Math.floor(clock / 1_000),
    });
    for (const fn of msgListeners) fn({ data: latePush });

    assert.equal(feed.flash().items.length, 1, 'Late unnumbered WS push must not duplicate verified REST item');
    assert.equal(feed.flash().items[0]!.pushed, false);
  } finally {
    feed.close();
  }
});

// -----------------------------------------------------------------------------
// Fix 13: src/asset/daily-changes.ts
// -----------------------------------------------------------------------------
test('Fix 13: readDailyChanges & readLatestDailyChange skip corrupt null-total pre-window rows and guard against NaN withdrawn', async () => {
  const db = openAssetDb(':memory:');
  try {
    const now = Date.parse('2026-10-23T04:00:00Z');
    const insert = (key: string, payload: unknown) =>
      db.prepare('INSERT OR REPLACE INTO snapshots VALUES(?,?)').bind(key, JSON.stringify(payload)).run();

    // Valid pre-window baseline on 2026-07-15, shadowed by a broken null-total row on 2026-07-20
    insert('2026-07-15', {
      id: 'daily-2026-07-15',
      date: '2026-07-15',
      total: 1_000,
      withdrawn: 0,
      assets: [{ id: 'r1', project: 'bybit', kind: '资产', value: 1_000 }],
    });
    insert('2026-07-20', {
      id: 'daily-2026-07-20',
      date: '2026-07-20',
      total: null,
      assets: [],
    });
    insert('2026-10-23', {
      id: 'daily-2026-10-23',
      date: '2026-10-23',
      total: 1_250,
      withdrawn: 0,
      assets: [{ id: 'r1', project: 'bybit', kind: '资产', value: 1_250 }],
    });

    const full = await readDailyChanges(db, now);
    const latest = await readLatestDailyChange(db, now);
    assert.equal(full.days.length, 1);
    assert.equal(full.days[0]!.previousDate, '2026-07-15');
    assert.equal(full.days[0]!.change, 250);
    assert.equal(latest.days.length, 1);
    assert.equal(latest.days[0]!.previousDate, '2026-07-15');
    assert.equal(latest.days[0]!.change, 250);

    // NaN withdrawn must fall back to embeddedWithdrawals(rows) rather than poisoning adjusted to NaN
    const nanReport = calculateDailyChanges({
      withdrawals: [],
      baselineDate: '2026-01-01',
      today: '2026-10-23',
      snapshots: [
        { id: 'daily-2026-10-22', date: '2026-10-22', total: 500, withdrawn: Number.NaN, rows: [{ id: 'r1', project: 'okx', kind: '资产', value: 500 }] },
        { id: 'daily-2026-10-23', date: '2026-10-23', total: 560, withdrawn: Number.NaN, rows: [{ id: 'r1', project: 'okx', kind: '资产', value: 560 }] },
      ],
    });
    assert.equal(Number.isFinite(nanReport.days[0]!.change), true);
    assert.equal(nanReport.days[0]!.change, 60);
  } finally {
    db.close();
  }
});

// -----------------------------------------------------------------------------
// Fix 14: src/asset/sources/zerion.ts
// -----------------------------------------------------------------------------
test('Fix 14: Zerion follows valid multi-page links.next, stamps read-start time (L049), rejects SSRF/loop links, and avoids Infinity dust price', async () => {
  const addr = '0x' + 'a'.repeat(40);
  const makeItem = (symbol: string, value: number, quantity: number, price: number | null) => ({
    type: 'positions', id: symbol,
    attributes: {
      position_type: 'wallet',
      quantity: { float: quantity },
      price,
      value,
      fungible_info: { symbol, name: symbol },
      flags: { displayable: true, is_trash: false },
    },
    relationships: { chain: { data: { id: 'ethereum' } } },
  });

  // 14a) Dust quantity with null price must not produce Infinity price
  const dust = parseZerionPositions({ data: [makeItem('DUST', 1, 1e-320, null)] }, 1_700_000_000_000);
  assert.equal(Number.isFinite(dust.details[0]!.price), true);
  assert.equal(dust.details[0]!.price, 0);

  // 14b) Multi-page pagination + L049 read-start timestamp
  let clock = 1_700_000_000_000;
  const page2Url = `https://api.zerion.io/v1/wallets/${addr}/positions/?page[after]=cursor2`;
  const multi = await readZerionPositions(
    'zk_test',
    addr,
    (async (input: string | URL | Request) => {
      const href = String(input);
      clock += 5_000; // network latency advances clock
      if (href === page2Url) {
        return Response.json({ data: [makeItem('USDC', 300, 300, 1)], links: { next: null } });
      }
      return Response.json({ data: [makeItem('ETH', 700, 0.2, 3500)], links: { next: page2Url } });
    }) as typeof fetch,
    undefined,
    () => clock,
  );
  assert.equal(multi.total, 1_000);
  assert.equal(multi.details.length, 2);
  assert.equal(multi.updatedAt, new Date(1_700_000_000_000).toISOString(), 'updatedAt must use read-start timestamp (L049)');

  // 14c) Failure path: cross-origin links.next must fail closed with ZerionError('invalid') without leaking API key
  let evilCalled = false;
  await assert.rejects(
    readZerionPositions('zk_secret', addr, (async (input: string | URL | Request) => {
      if (String(input).startsWith('https://evil.example')) {
        evilCalled = true;
      }
      return Response.json({ data: [makeItem('ETH', 100, 0.05, 2000)], links: { next: 'https://evil.example/v1/steal' } });
    }) as typeof fetch),
    (err: unknown) => err instanceof ZerionError && err.kind === 'invalid',
  );
  assert.equal(evilCalled, false);

  // 14d) Failure path: cumulative positions exceeding ZERION_MAX_POSITIONS across pages rejects with 'invalid'
  await assert.rejects(
    readZerionPositions('zk_secret', addr, (async (input: string | URL | Request) => {
      const batch = Array.from({ length: 3_000 }, () => makeItem('USDC', 1, 1, 1));
      const isSecond = String(input) === page2Url;
      return Response.json({ data: batch, links: { next: isSecond ? null : page2Url } });
    }) as typeof fetch),
    (err: unknown) => err instanceof ZerionError && err.kind === 'invalid' && ZERION_MAX_POSITIONS === 5_000,
  );
});

// -----------------------------------------------------------------------------
// Fix 15: src/asset/store.ts
// -----------------------------------------------------------------------------
test('Fix 15: AssetStore savedConnection fails closed with sanitized KEY_MISSING (zero host path leak) when connections exist and asset-credential.key is missing', async () => {
  await withTempDir('tp-audit-asset-key-', async dir => {
    const dbFile = join(dir, 'asset.sqlite');
    const importMeta = JSON.stringify({
      importedAt: '2026-10-01T00:00:00.000Z',
      file: 'ledger.sqlite',
      owner: 'audit',
      assets: 0,
      snapshots: 0,
      settings: [],
    });
    const rawDb = openAssetDb(dbFile);
    rawDb.prepare('INSERT INTO settings VALUES(?,?)').bind('import-info', importMeta).run();
    rawDb.close();

    // 15a) Unbound ledger with missing asset-credential.key cleanly resolves binance=null without touching lstatSync
    const unboundStore = createAssetStore(dbFile);
    try {
      const extEmpty = await unboundStore.readExternalArbSources!();
      assert.equal(extEmpty.binance, null);
    } finally {
      unboundStore.close();
    }

    // 15b) Bound connections with missing/revoked asset-credential.key must fail closed in readExternalArbSources
    //      WITHOUT leaking the host directory path (while readGateCredentialForReuse cleanly returns null)
    const boundDb = openAssetDb(dbFile);
    boundDb.prepare('INSERT INTO connections VALUES(?,?,?)').bind('binance', 'v1:deadbeef', '2026-10-01T00:00:00.000Z').run();
    boundDb.prepare('INSERT INTO connections VALUES(?,?,?)').bind('gate', 'v1:deadbeef', '2026-10-01T00:00:00.000Z').run();
    boundDb.close();

    const store = createAssetStore(dbFile);
    try {
      assert.equal(store.readGateCredentialForReuse!(), null, 'readGateCredentialForReuse catches missing key and returns null');
      await assert.rejects(
        () => store.readExternalArbSources!(),
        (err: unknown) => {
          assert.ok(err instanceof Error);
          assert.match(err.message, /decrypt failed/);
          assert.equal(err.message.includes(dir), false, `Must not leak host directory path in error: ${err.message}`);
          return true;
        },
      );
    } finally {
      store.close();
    }
  });
});

// -----------------------------------------------------------------------------
// Fix 16: src/daily-report/collector.ts & src/daily-report/delta.ts
// -----------------------------------------------------------------------------
test('Fix 16: DailyReport collector strictly bounds truncated JSON <= maxBytes and never fabricates 0 for null oil PnL components', async () => {
  const now = Date.UTC(2026, 11, 20, 4, 0, 0);
  const hugeArray = Array.from({ length: 200 }, (_, i) => ({
    idx: i,
    note: `item-${i}-${'x'.repeat(80)}`,
  }));

  const collected = await collectDailyReportContext({
    dualLeg: () => ({
      pnl: {
        available: true,
        range: '7d',
        currency: 'USDT',
        totals: {
          net: null,
          realized: 150.25,
          funding: null, // missing component!
          fee: -4.25,
        },
      },
    }),
    fundingbook: () => ({
      alpha: 'a'.repeat(5_988),
      items: hugeArray,
    }),
  }, {
    includeNews: false,
    includeOpportunities: false,
    now,
    signal: new AbortController().signal,
  });

  // 16a) boundJson output must be strictly <= 6000 UTF-8 bytes including _truncated and *Total
  const fbSnap = collected.payload.strategies.fundingbook;
  assert.ok(fbSnap);
  assert.equal(fbSnap._truncated, true);
  assert.ok(
    Buffer.byteLength(JSON.stringify(fbSnap), 'utf8') <= 6_000,
    `Expected boundJson <= 6000 bytes, got ${Buffer.byteLength(JSON.stringify(fbSnap), 'utf8')}`,
  );

  // 16b) Missing funding=null must keep oil netUsd === null in both facts.pnlAttribution and delta metrics snapshot
  const oilAttr = collected.facts.pnlAttribution?.find(r => r.module === 'oil');
  assert.ok(oilAttr);
  assert.equal(oilAttr.realizedUsd, 150.25);
  assert.equal(oilAttr.fundingUsd, null);
  assert.equal(oilAttr.netUsd, null, 'Must not fabricate netUsd=146 by treating funding=null as 0');

  const snap = extractMetricsSnapshot(collected);
  assert.equal(snap.dualLeg?.oilPnlNetUsd ?? null, null);
});

// -----------------------------------------------------------------------------
// Fix 17: src/daily-report/store.ts & src/daily-report/service.ts
// -----------------------------------------------------------------------------
test('Fix 17: DailyReportStore guards NaN limits and non-object JSON rows, and DailyReportService initializes a gated default runner', async () => {
  await withTempDir('tp-audit-dr-store-', async dir => {
    const dbFile = join(dir, 'daily-report.sqlite');
    const store = openDailyReportStore(dbFile);
    try {
      assert.deepEqual(store.listReports(Number.NaN), []);
      assert.deepEqual(store.listRuns(Number.NaN), []);
    } finally {
      store.close();
    }

    // Inject corrupt non-object JSON ("[1,2]" and "null") directly into SQLite tables
    const raw = new DatabaseSync(dbFile);
    raw.prepare('INSERT OR REPLACE INTO dr_config (id, revision, json, updated_at) VALUES (1, 3, ?, 100)').run('[1,2]');
    raw.prepare('INSERT OR REPLACE INTO dr_memory (id, json, updated_at) VALUES (1, ?, 100)').run('null');
    raw.prepare('INSERT OR REPLACE INTO dr_meta (key, json) VALUES (?, ?)').run('auth', '"corrupt"');
    raw.prepare('INSERT OR REPLACE INTO dr_reports (id, report_date, created_at, status, delivery_status, json) VALUES (?, ?, ?, ?, ?, ?)').run(
      'bad-row', '2026-12-20', 100, 'normal', 'skipped', '42',
    );
    raw.close();

    const reopened = openDailyReportStore(dbFile);
    const service = createDailyReportService({
      store: reopened,
      dir,
      collectors: {},
      now: () => Date.UTC(2026, 11, 20, 4, 0, 0),
    });
    try {
      const loaded = reopened.loadSettings();
      assert.equal(loaded.revision, 3);
      assert.deepEqual(loaded.settings, DEFAULT_DAILY_REPORT_SETTINGS);
      assert.equal(Object.hasOwn(loaded.settings, '0'), false);
      assert.equal(reopened.listReports(10).length, 0, 'Primitive JSON report rows must be filtered out');
      assert.equal(reopened.loadAuthStatus().ok, true);
      assert.equal(service.view().provider, 'agy-headless');
    } finally {
      await service.close();
      reopened.close();
    }
  });
});

// -----------------------------------------------------------------------------
// Fix 18: src/fundingbook/holdings.ts
// -----------------------------------------------------------------------------
test('Fix 18: FundingBook compareHoldings escapes regex metacharacters + quote boundaries in baseHint and rejects future-skewed fetchedAt', () => {
  const now = Date.UTC(2026, 11, 20, 12, 0, 0);
  const state: FundingBookStateView = {
    running: true,
    settings: {
      ...DEFAULT_FUNDINGBOOK_SETTINGS,
      bases: ['B.T', 'ETH'],
      accounts: [{ id: 'bn-main', venue: 'binance', mmrPct: 1, maxLeverage: 10, takerBps: 5 }],
    },
    venues: FUNDINGBOOK_VENUE_SPECS,
    collect: { done: 0, total: 0, errors: [] },
    roundError: null,
    recovery: { settings: null, book: null },
    solving: false,
    lastRoundAt: null,
    nextRoundAt: null,
    legs: [],
    risk: null,
    round: null,
    rounds: [],
    book: null,
    checkedAt: now,
  };

  const hub: HubPositions = {
    schemaVersion: 1,
    generatedAt: new Date(now).toISOString(),
    exchanges: [{
      id: 'binance',
      name: 'Binance',
      accounts: [{
        id: 'acc1',
        name: 'Main',
        configured: true,
        revision: 'rev1',
        scopes: [{
          id: 'um',
          label: 'U本位合约',
          status: 'live',
          refreshing: false,
          // Future-skewed by +60s (> 5s tolerance!) -> must be marked stale!
          fetchedAt: new Date(now + 60_000).toISOString(),
          error: null,
          positions: [
            {
              id: 'p1',
              symbol: 'BATUSDT', // must NOT match 'B.T' via unescaped '.'!
              instrumentId: 'BATUSDT',
              side: 'long',
              quantity: '10',
              quantityUnit: 'BAT',
              contractSize: null,
              notional: '100',
              unrealizedPnl: '0',
              entryPrice: '10',
              markPrice: '10',
              leverage: null,
              liquidationPrice: null,
              priceCurrency: 'USDT',
              notionalCurrency: 'USDT',
              pnlCurrency: 'USDT',
              marginMode: 'cross',
              sourceUpdatedAt: null,
            },
            {
              id: 'p2',
              symbol: 'ETHUSD1', // must NOT match 'ETH' + 'USD' prefix of 'USD1'!
              instrumentId: 'ETHUSD1',
              side: 'long',
              quantity: '1',
              quantityUnit: 'ETH',
              contractSize: null,
              notional: '3500',
              unrealizedPnl: '0',
              entryPrice: '3500',
              markPrice: '3500',
              leverage: null,
              liquidationPrice: null,
              priceCurrency: 'USD1',
              notionalCurrency: 'USD1',
              pnlCurrency: 'USD1',
              marginMode: 'cross',
              sourceUpdatedAt: null,
            },
          ],
        }],
      }],
    }],
  };

  const view = compareHoldings(state, { data: hub }, now);
  assert.equal(view.real.accounts[0]!.completeness, 'stale', 'Future-skewed fetchedAt > now + 5s must be marked stale');
  assert.equal(view.unmatched.find(p => p.symbol === 'BATUSDT')?.base, null, 'B.T must not regex-wildcard match BATUSDT');
  assert.equal(view.unmatched.find(p => p.symbol === 'ETHUSD1')?.base, null, 'ETH must not prefix-match ETHUSD1 as USD');
});
