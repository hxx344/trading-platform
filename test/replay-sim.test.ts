// Comprehensive tests for unified recording format (tp-rec-v1), bounded recorder,
// deterministic replay engine, dual-leg & native-spread strategies, sandboxed datasets,
// SQLite store, session-only HTTP routes, CSV export safety, CLI, and web model.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { gzipSync } from 'node:zlib';
import { test } from 'node:test';
import { createExecutorServer } from '../src/http.ts';
import { registerModuleHttp } from '../src/module-routes.ts';
import { createReadTokens } from '../src/read-token.ts';
import { getBuiltinDataset } from '../src/replay/builtins.ts';
import { listReplayDatasets, loadReplayDataset, recordingsDirOf } from '../src/replay/datasets.ts';
import { MAX_REPORT_TRADES, runReplaySimulation } from '../src/replay/engine.ts';
import {
  extractWatermarks,
  parseRecordingBuffer,
  parseRecordingText,
  serializeRecording,
} from '../src/replay/format.ts';
import { csvCell, formatReplayReportCsv } from '../src/replay/http.ts';
import { createBoundedRecorder } from '../src/replay/recorder.ts';
import { openReplayStore, REPLAY_DB_FILE } from '../src/replay/store.ts';
import { createReplayStrategy, validateExecutionParams, validateStrategyParams } from '../src/replay/strategies.ts';
import {
  DEFAULT_EXECUTION_PARAMS,
  REPLAY_FORMAT_VERSION,
  type DualLegStrategyParams,
  type NativeSpreadStrategyParams,
  type ReplayEvent,
  type ReplayMeta,
} from '../src/replay/types.ts';
import { openReplaySim } from '../src/replay/wiring.ts';
import {
  buildComparisonRows,
  buildEquityPlotModel,
  buildRunRequest,
  createDraftFromDataset,
  formatReplayPrice,
} from '../web/src/research/replay-model.ts';
import { createHarness } from './harness.ts';
import { closeServer, listenServer, loginCookie } from './helpers/http-server.ts';
import { makeTempDir, removeTempDir } from './helpers/temp-dir.ts';

const ACCESS_TOKEN = 'replay-sim-test-token-0001';

function sampleMeta(datasetId = 'sample-rec'): ReplayMeta {
  return {
    type: 'meta',
    format: REPLAY_FORMAT_VERSION,
    datasetId,
    title: 'Sample Recording',
    createdAt: 1_765_000_000_000,
    instruments: [
      { venue: 'binance', symbol: 'BZUSDT', priceStep: '0.01', qtyStep: '0.01', minQty: '0.01', minNotional: '5' },
      { venue: 'binance', symbol: 'CLUSDT', priceStep: '0.01', qtyStep: '0.01', minQty: '0.01', minNotional: '5' },
    ],
  };
}

test('tp-rec-v1 格式序列化/反序列化（.jsonl 与 .jsonl.gz）、坏行容错与 L214 去重乱序保护', () => {
  const meta = sampleMeta();
  const baseTs = 1_765_000_000_000;
  const events: ReplayEvent[] = [
    { type: 'quote', venue: 'binance', symbol: 'BZUSDT', sourceTs: baseTs, recvTs: baseTs + 5, seq: 1, bid: '74.10', ask: '74.12', bidQty: '10', askQty: '12' },
    { type: 'depth', venue: 'binance', symbol: 'BZUSDT', sourceTs: baseTs + 10, recvTs: baseTs + 15, seq: 2, bids: [{ price: '74.10', qty: '10' }], asks: [{ price: '74.12', qty: '12' }] },
    { type: 'mark', venue: 'binance', symbol: 'BZUSDT', sourceTs: baseTs + 20, recvTs: baseTs + 25, seq: 3, markPrice: '74.11', indexPrice: '74.10' },
    { type: 'funding', venue: 'binance', symbol: 'BZUSDT', sourceTs: baseTs + 30, recvTs: baseTs + 35, seq: 4, rate: '0.0001', intervalHours: 8 },
  ];

  // Round-trip plain JSONL and gzipped JSONL
  const plainBuf = serializeRecording(meta, events, false);
  const gzBuf = serializeRecording(meta, events, true);
  assert.ok(gzBuf[0] === 0x1f && gzBuf[1] === 0x8b, 'gzip 魔数正确');
  const parsedPlain = parseRecordingBuffer(plainBuf);
  const parsedGz = parseRecordingBuffer(gzBuf);
  assert.deepEqual(parsedPlain.events, parsedGz.events);
  assert.equal(parsedGz.meta.format, REPLAY_FORMAT_VERSION);
  assert.equal(parsedGz.malformedLines, 0);

  // Inject malformed line, duplicate seq, and regressed sourceTs (L214)
  const mixedText = [
    JSON.stringify(meta),
    JSON.stringify(events[0]),
    '{bad json line',
    JSON.stringify({ type: 'quote', venue: 'binance', symbol: 'BZUSDT', sourceTs: baseTs, recvTs: baseTs + 6, seq: 1, bid: '74.10', ask: '74.12' }), // duplicate seq
    JSON.stringify({ type: 'quote', venue: 'binance', symbol: 'BZUSDT', sourceTs: baseTs - 100, recvTs: baseTs + 20, seq: 5, bid: '74.10', ask: '74.12' }), // backward sourceTs
    JSON.stringify({ type: 'quote', venue: 'binance', symbol: 'BZUSDT', sourceTs: baseTs + 50, recvTs: baseTs + 55, seq: 6, bid: '74.20', ask: '74.22' }),
  ].join('\n');
  const parsedMixed = parseRecordingText(mixedText);
  assert.equal(parsedMixed.malformedLines, 1);
  assert.equal(parsedMixed.duplicateDropped, 1);
  assert.equal(parsedMixed.outOfOrderDropped, 1);
  assert.equal(parsedMixed.events.length, 2);

  // Lossless adapters for real flat DEX Sample rows (src/varlighter/model.ts) and tick array rows (src/varlighter/views.ts)
  const dexSampleText = [
    JSON.stringify({
      symbol: 'var:AAPL|rh:AAPL',
      t: baseTs,
      receivedAt: baseTs + 120,
      regime: 'rth',
      ratio: 1,
      aAt: baseTs - 30,
      aBid0: 220.1,
      aAsk0: 220.2,
      aBid1k: 220.08,
      aAsk1k: 220.22,
      aMark: 220.15,
      aIndex: 220.14,
      aFunding: 0.000012,
      bAt: baseTs + 10,
      bBid0: null,
      bAsk0: null,
      bBid1k: 220.0,
      bAsk1k: 220.1,
      bMark: 220.05,
      bIndex: null,
      bFunding: -0.000008,
    }),
  ].join('\n');
  const parsedDexSample = parseRecordingText(dexSampleText);
  assert.equal(parsedDexSample.sourceFormat, 'dex-sample');
  assert.equal(parsedDexSample.malformedLines, 0);
  assert.equal(parsedDexSample.events.length, 6, '应拆出两腿各 quote + mark + funding 共 6 条事件');
  const rhQuote = parsedDexSample.events.find(e => e.type === 'quote' && e.venue === 'rh');
  assert.ok(rhQuote && rhQuote.type === 'quote');
  assert.equal(rhQuote.bid, '220', 'bBid0 为 null 时应回退到 bBid1k');
  assert.equal(rhQuote.ask, '220.1', 'bAsk0 为 null 时应回退到 bAsk1k');
  assert.equal(rhQuote.sourceTs, baseTs + 10);
  assert.equal(rhQuote.recvTs, baseTs + 120);
  const varMark = parsedDexSample.events.find(e => e.type === 'mark' && e.venue === 'var');
  assert.ok(varMark && varMark.type === 'mark' && varMark.indexPrice === '220.14');
  const varFunding = parsedDexSample.events.find(e => e.type === 'funding' && e.venue === 'var');
  assert.ok(varFunding && varFunding.type === 'funding' && varFunding.intervalHours === 1);

  const dexTickText = [
    JSON.stringify([baseTs + 10, '96000.1', '96000.5', '1.2', '0.8', baseTs]),
    JSON.stringify([baseTs + 15, null, null]),
    JSON.stringify([baseTs + 18, null, null, null, null, baseTs + 17]),
    JSON.stringify([baseTs + 20, '96001.0', '96001.5', '1.0', '1.1', baseTs + 19]),
  ].join('\n');
  const parsedDexTick = parseRecordingText(dexTickText, { fallbackLeg: { venue: 'binance', symbol: 'BTCUSDT' } });
  assert.equal(parsedDexTick.sourceFormat, 'dex-tick');
  assert.equal(parsedDexTick.malformedLines, 0, '[t, null, null] 断点行不得记为坏行');
  assert.equal(parsedDexTick.events.length, 4);
  assert.equal(parsedDexTick.events[0]!.sourceTs, baseTs);
  assert.equal(parsedDexTick.events[0]!.recvTs, baseTs + 10);
  assert.equal(parsedDexTick.events[1]!.type, 'gap');
  assert.equal(parsedDexTick.events[1]!.type === 'gap' ? parsedDexTick.events[1]!.reason : '', 'book_unavailable');
  assert.equal(parsedDexTick.events[2]!.type, 'gap');
  assert.equal(parsedDexTick.events[2]!.sourceTs, baseTs + 17);
});

test('有界录制器：原子写入、L214 重启续写断点、配额限制与异常静默降级不抛错', () => {
  const dir = makeTempDir('tp-replay-rec-');
  try {
    const recDir = join(dir, 'recordings');
    const baseTs = 1_765_000_000_000;
    const rec1 = createBoundedRecorder({
      dir: recDir,
      fileName: 'session.jsonl.gz',
      meta: { datasetId: 'session', title: 'Session 1', createdAt: baseTs, instruments: sampleMeta().instruments },
      maxFileBytes: 128 * 1024,
      maxTotalBytes: 256 * 1024,
    });
    assert.equal(rec1.record({ type: 'quote', venue: 'binance', symbol: 'BZUSDT', sourceTs: baseTs, recvTs: baseTs + 5, bid: '74.10', ask: '74.12' }), true);
    assert.equal(rec1.record({ type: 'quote', venue: 'binance', symbol: 'BZUSDT', sourceTs: baseTs + 1000, recvTs: baseTs + 1005, bid: '74.15', ask: '74.17' }), true);
    assert.equal(rec1.close(), true);
    assert.ok(existsSync(join(recDir, 'session.jsonl.gz')));

    // Restart continuation on same file: must recover L214 watermark, reject older sourceTs, and insert a gap before resumed event.
    const rec2 = createBoundedRecorder({
      dir: recDir,
      fileName: 'session.jsonl.gz',
      meta: { datasetId: 'session', title: 'Session 1', createdAt: baseTs, instruments: sampleMeta().instruments },
      now: () => baseTs + 1500,
    });
    assert.equal(rec2.record({ type: 'quote', venue: 'binance', symbol: 'BZUSDT', sourceTs: baseTs + 500, recvTs: baseTs + 2000, bid: '74.00', ask: '74.02' }), false, '重启后更早的 sourceTs 必须拒绝');
    assert.equal(rec2.record({ type: 'quote', venue: 'binance', symbol: 'BZUSDT', sourceTs: baseTs + 2000, recvTs: baseTs + 2010, bid: '74.20', ask: '74.22' }), true);
    assert.equal(rec2.close(), true);
    assert.equal(rec2.stats().droppedOutOfOrder, 1);

    const parsed = parseRecordingBuffer(readFileSync(join(recDir, 'session.jsonl.gz')));
    assert.equal(parsed.events.some(e => e.type === 'gap'), true, '重启续写须插入 gap 断点标记');
    const wm = extractWatermarks(serializeRecording(parsed.meta, parsed.events).toString('utf8'));
    assert.equal(wm.get('binance:BZUSDT')?.lastSourceTs, baseTs + 2000);

    // Quota ceiling degrades gracefully without throwing
    const tiny = createBoundedRecorder({
      dir: recDir,
      fileName: 'tiny.jsonl',
      meta: { datasetId: 'tiny', title: 'Tiny', createdAt: baseTs, instruments: sampleMeta().instruments },
      maxFileBytes: 1024,
      maxTotalBytes: 1024,
    });
    let dropped = 0;
    for (let i = 0; i < 40; i++) {
      const ok = tiny.record({ type: 'quote', venue: 'binance', symbol: 'BZUSDT', sourceTs: baseTs + i * 100, recvTs: baseTs + i * 100, bid: '74.10', ask: '74.12' });
      if (!ok) dropped++;
    }
    assert.ok(dropped > 0, '超出单文件配额须限流丢弃且不抛错');
    tiny.close();

    // Unsafe path degrades instead of throwing into caller hot loop
    const bad = createBoundedRecorder({
      dir: recDir,
      fileName: '../escape.jsonl',
      meta: { datasetId: 'bad', title: 'Bad', createdAt: baseTs, instruments: [] },
    });
    assert.equal(bad.record({ type: 'quote', venue: 'binance', symbol: 'BZUSDT', sourceTs: baseTs, recvTs: baseTs, bid: '74.10', ask: '74.12' }), false);
    assert.ok(bad.stats().degradedReason);
  } finally {
    removeTempDir(dir);
  }
});

test('双腿价差与跨所价差策略：100% 确定性复现、滑点/手续费敏感性与止损覆盖', async () => {
  const oil = getBuiltinDataset('builtin:oil-bz-cl-reversion')!;
  const oilParams = oil.info.defaultParams as DualLegStrategyParams;
  const runOil1 = await runReplaySimulation({
    dataset: oil.parsed,
    strategy: createReplayStrategy('dual-leg', oilParams),
    execution: oil.info.defaultExecution,
    strategyParams: oilParams,
    runId: 'fixed-oil',
    createdAt: 1_765_000_000_000,
  });
  const runOil2 = await runReplaySimulation({
    dataset: oil.parsed,
    strategy: createReplayStrategy('dual-leg', oilParams),
    execution: oil.info.defaultExecution,
    strategyParams: oilParams,
    runId: 'fixed-oil',
    createdAt: 1_765_000_000_000,
  });
  assert.equal(runOil1.inputHash, runOil2.inputHash);
  assert.deepEqual(runOil1.stats, runOil2.stats);
  assert.deepEqual(runOil1.trades, runOil2.trades);
  assert.deepEqual(runOil1.equityCurve, runOil2.equityCurve);
  assert.ok(runOil1.stats.tradeCount >= 3, `原油基准应产生至少 3 笔成交，实测 ${runOil1.stats.tradeCount}`);
  assert.ok((runOil1.stats.rejectionsByReason.stale_quote ?? 0) >= 1, '应捕获注入的陈旧盘口');
  assert.ok(runOil1.stats.feeUsd > 0);

  // Higher taker fee must strictly reduce net PnL with identical trade count or worse net
  const highFeeOil = await runReplaySimulation({
    dataset: oil.parsed,
    strategy: createReplayStrategy('dual-leg', oilParams),
    execution: { ...oil.info.defaultExecution, takerFeeBps: 25 },
    strategyParams: oilParams,
  });
  assert.ok(highFeeOil.stats.netPnlUsd < runOil1.stats.netPnlUsd, '更高手续费须降低净收益');

  // Native-spread cross-exchange benchmark
  const btc = getBuiltinDataset('builtin:btc-cross-exchange')!;
  const btcParams = btc.info.defaultParams as NativeSpreadStrategyParams;
  const runBtc1 = await runReplaySimulation({
    dataset: btc.parsed,
    strategy: createReplayStrategy('native-spread', btcParams),
    execution: btc.info.defaultExecution,
    strategyParams: btcParams,
    runId: 'fixed-btc',
    createdAt: 1_765_000_000_000,
  });
  const runBtc2 = await runReplaySimulation({
    dataset: btc.parsed,
    strategy: createReplayStrategy('native-spread', btcParams),
    execution: btc.info.defaultExecution,
    strategyParams: btcParams,
    runId: 'fixed-btc',
    createdAt: 1_765_000_000_000,
  });
  assert.equal(runBtc1.inputHash, runBtc2.inputHash);
  assert.deepEqual(runBtc1.stats, runBtc2.stats);
  assert.ok(runBtc1.stats.tradeCount >= 2, `BTC 跨所基准应产生至少 2 笔成交，实测 ${runBtc1.stats.tradeCount}`);
  assert.ok((runBtc1.stats.rejectionsByReason.window_skew ?? 0) >= 1, '应捕获 2.4s 跨窗偏移拒单');
  assert.ok(runBtc1.trades.some(t => t.exitReason === 'stop-loss'), '应触发止损退出场景');
  // Every filled BTC trade must respect common step LCM(0.001, 0.005) = 0.005
  for (const t of runBtc1.trades) {
    assert.equal(t.legA.qty, t.legB.qty);
    const scaled = Math.round(Number(t.legA.qty) * 1000);
    assert.equal(scaled % 5, 0, `成交量 ${t.legA.qty} 必须是共同步长 0.005 的整数倍`);
  }
});

test('L100/L208/L227 拒单边界（过期、跨窗、步长、深度不足、分批余单）与事件上限优雅中止', async () => {
  const baseTs = 1_765_000_000_000;
  const meta: ReplayMeta = {
    type: 'meta',
    format: REPLAY_FORMAT_VERSION,
    datasetId: 'guard-checks',
    title: 'Guard Checks',
    createdAt: baseTs,
    instruments: [
      { venue: 'binance', symbol: 'ETHUSDT', priceStep: '0.1', qtyStep: '0.1', minQty: '0.5', minNotional: '50' },
      { venue: 'okx', symbol: 'ETHUSDT', priceStep: '0.1', qtyStep: '0.1', minQty: '0.5', minNotional: '50' },
    ],
  };

  // 1. Stale quote, window skew, crossed book, insufficient depth
  const events: ReplayEvent[] = [
    // Stale quote (sourceTs lags 10s > 5s)
    { type: 'quote', venue: 'binance', symbol: 'ETHUSDT', sourceTs: baseTs - 10_000, recvTs: baseTs, seq: 1, bid: '2000.0', ask: '2000.5' },
    { type: 'quote', venue: 'okx', symbol: 'ETHUSDT', sourceTs: baseTs, recvTs: baseTs, seq: 1, bid: '2010.0', ask: '2010.5' },
    // Crossed book (bid >= ask)
    { type: 'quote', venue: 'binance', symbol: 'ETHUSDT', sourceTs: baseTs + 5_000, recvTs: baseTs + 5_000, seq: 2, bid: '2002.0', ask: '2001.0' },
    { type: 'quote', venue: 'okx', symbol: 'ETHUSDT', sourceTs: baseTs + 5_000, recvTs: baseTs + 5_000, seq: 2, bid: '2012.0', ask: '2012.5' },
    // Window skew (okx sourceTs 3s behind binance)
    { type: 'quote', venue: 'binance', symbol: 'ETHUSDT', sourceTs: baseTs + 10_000, recvTs: baseTs + 10_000, seq: 3, bid: '2000.0', ask: '2000.5' },
    { type: 'quote', venue: 'okx', symbol: 'ETHUSDT', sourceTs: baseTs + 7_000, recvTs: baseTs + 10_000, seq: 3, bid: '2010.0', ask: '2010.5' },
    // Valid window, but depth only 0.4999 < 0.5 required (L208)
    { type: 'quote', venue: 'binance', symbol: 'ETHUSDT', sourceTs: baseTs + 15_000, recvTs: baseTs + 15_000, seq: 4, bid: '2000.0', ask: '2000.5', askQty: '0.4999' },
    { type: 'quote', venue: 'okx', symbol: 'ETHUSDT', sourceTs: baseTs + 15_000, recvTs: baseTs + 15_000, seq: 4, bid: '2010.0', ask: '2010.5', bidQty: '10' },
  ];
  const dataset = { meta, events, malformedLines: 0, duplicateDropped: 0, outOfOrderDropped: 0, sourceFormat: 'tp-rec-v1' as const, truncated: false };
  const params: NativeSpreadStrategyParams = {
    symbol: 'ETHUSDT',
    longVenue: 'binance',
    shortVenue: 'okx',
    openSpreadBps: 10,
    closeSpreadBps: 2,
    stopLossBps: 100,
    orderNotionalUsd: 1_200, // qty = 0.5 ETH
    maxPositionNotionalUsd: 2_400,
    hedgeDelayMs: 0,
    minHoldMs: 0,
    cooldownMs: 0,
    sustainedMs: 0,
    maxBatches: 1,
  };
  const report = await runReplaySimulation({
    dataset,
    strategy: createReplayStrategy('native-spread', params),
    execution: { ...DEFAULT_EXECUTION_PARAMS, latencyMs: 0 },
    strategyParams: params,
  });
  assert.equal(report.stats.tradeCount, 1, '同刻 A 深度不足，B 已成交须独立结清');
  assert.equal(report.trades[0]?.partialFill?.filledLeg, 'legB');
  assert.equal(report.trades[0]?.legA.qty, '0');
  assert.equal(report.trades[0]?.legB.qty, '0.5');
  assert.ok(report.stats.feeUsd > 0);
  assert.ok((report.stats.rejectionsByReason.stale_quote ?? 0) >= 1, '过期盘口须拒单');
  assert.ok((report.stats.rejectionsByReason.crossed_book ?? 0) >= 1, '倒挂盘口须拒单');
  assert.ok((report.stats.rejectionsByReason.window_skew ?? 0) >= 1, '跨窗盘口须拒单');
  assert.ok((report.stats.rejectionsByReason.insufficient_depth ?? 0) >= 1, '差最小单位深度不足须拒单 (L208)');

  // 2. L227 batch remainder refusal: total qty 0.7 split into 2 batches when minQty = 0.5 -> cannot give >=0.5 per batch!
  const l227Events: ReplayEvent[] = [
    { type: 'quote', venue: 'binance', symbol: 'ETHUSDT', sourceTs: baseTs, recvTs: baseTs, seq: 1, bid: '2000.0', ask: '2000.5', askQty: '5' },
    { type: 'quote', venue: 'okx', symbol: 'ETHUSDT', sourceTs: baseTs, recvTs: baseTs, seq: 1, bid: '2010.0', ask: '2010.5', bidQty: '5' },
  ];
  const l227Report = await runReplaySimulation({
    dataset: { ...dataset, events: l227Events },
    strategy: createReplayStrategy('native-spread', { ...params, orderNotionalUsd: 1_500, maxBatches: 2 }),
    execution: { ...DEFAULT_EXECUTION_PARAMS, latencyMs: 0 },
    strategyParams: { ...params, orderNotionalUsd: 1_500, maxBatches: 2 },
  });
  assert.equal(l227Report.stats.tradeCount, 0);
  assert.ok((l227Report.stats.rejectionsByReason.batch_remainder ?? 0) >= 1, '分批余单不足最小量须拒单 (L227)');

  // 3. Hard event limit aborts gracefully
  const oil = getBuiltinDataset('builtin:oil-bz-cl-reversion')!;
  const limited = await runReplaySimulation({
    dataset: oil.parsed,
    strategy: createReplayStrategy('dual-leg', oil.info.defaultParams),
    execution: oil.info.defaultExecution,
    strategyParams: oil.info.defaultParams,
    limits: { maxEvents: 25, yieldEvery: 10 },
  });
  assert.equal(limited.status, 'aborted_limit');
  assert.equal(limited.stats.processedEvents, 25);
  assert.match(limited.abortReason ?? '', /事件上限/);
});

test('数据集沙箱：路径穿越、符号链接逃逸与超大文件拒绝，且绝不泄露绝对路径', () => {
  const dir = makeTempDir('tp-replay-sandbox-');
  try {
    const recDir = recordingsDirOf(dir);
    mkdirSync(recDir, { recursive: true });
    const outsideFile = join(dir, 'secret.jsonl');
    writeFileSync(outsideFile, `${JSON.stringify(sampleMeta('secret'))}\n`, 'utf8');

    // Valid local recording file
    const oil = getBuiltinDataset('builtin:oil-bz-cl-reversion')!;
    const gz = serializeRecording(oil.parsed.meta, oil.parsed.events.slice(0, 20), true);
    writeFileSync(join(recDir, 'valid-sample.jsonl.gz'), gz);

    // Attempt symlink inside recordings pointing outside (skip only if OS denies symlink creation without privilege)
    let symlinkCreated = false;
    try {
      symlinkSync(outsideFile, join(recDir, 'link-escape.jsonl'));
      symlinkCreated = true;
    } catch {
      // Windows without Developer Mode may disallow symlink creation; traversal checks still run.
    }

    const listed = listReplayDatasets(dir);
    assert.ok(listed.datasets.some(d => d.id === 'valid-sample.jsonl.gz'));
    assert.equal(listed.datasets.some(d => d.id === 'link-escape.jsonl'), false, '符号链接不得出现在数据集列表');
    assert.equal(JSON.stringify(listed).includes(dir), false, '列表应答绝不能泄露绝对路径');

    // Path traversal attempts must throw 400 without leaking absolute path
    for (const badId of ['../secret.jsonl', '..\\secret.jsonl', 'sub/file.jsonl', 'bad\0.jsonl', 'not-jsonl.txt']) {
      assert.throws(() => loadReplayDataset(dir, badId), err => {
        const msg = err instanceof Error ? err.message : String(err);
        assert.equal(msg.includes(dir), false);
        return true;
      }, badId);
    }

    if (symlinkCreated) {
      assert.throws(() => loadReplayDataset(dir, 'link-escape.jsonl'), /符号链接|越界/);
    }

    // Directory symlink/junction escape check (works on Windows without admin via 'junction')
    const linkedDataDir = makeTempDir('tp-replay-linkdir-');
    try {
      const outsideRecDir = makeTempDir('tp-replay-outside-');
      try {
        writeFileSync(join(outsideRecDir, 'escaped.jsonl'), `${JSON.stringify(sampleMeta('escaped'))}\n`, 'utf8');
        symlinkSync(outsideRecDir, recordingsDirOf(linkedDataDir), process.platform === 'win32' ? 'junction' : 'dir');
        const linkList = listReplayDatasets(linkedDataDir);
        assert.ok(linkList.recordingsError, 'recordings 为符号链接/目录联接时须降级提示并跳过扫描');
        assert.equal(linkList.datasets.some(d => d.id === 'escaped.jsonl'), false);
        assert.throws(() => loadReplayDataset(linkedDataDir, 'escaped.jsonl'), /符号链接/);
      } finally {
        removeTempDir(outsideRecDir);
      }
    } finally {
      removeTempDir(linkedDataDir);
    }

    // Valid file loads cleanly
    const loaded = loadReplayDataset(dir, 'valid-sample.jsonl.gz');
    assert.equal(loaded.parsed.events.length, 20);
  } finally {
    removeTempDir(dir);
  }
});

test('SQLite 持久化、条数裁剪、坏库优雅降级与 CSV 公式中和', async () => {
  const dir = makeTempDir('tp-replay-store-');
  try {
    const store = openReplayStore(dir, { maxRuns: 10 });
    const oil = getBuiltinDataset('builtin:oil-bz-cl-reversion')!;
    const baseReport = await runReplaySimulation({
      dataset: oil.parsed,
      strategy: createReplayStrategy('dual-leg', oil.info.defaultParams),
      execution: oil.info.defaultExecution,
      strategyParams: oil.info.defaultParams,
    });
    for (let i = 0; i < 14; i++) {
      store.save({ ...baseReport, id: `run-${String(i).padStart(4, '0')}`, createdAt: 1_765_000_000_000 + i * 1000 });
    }
    const list = store.list(50);
    assert.equal(list.length, 10, '超过 maxRuns 须自动裁剪保留最新 10 条');
    assert.equal(list[0]!.id, 'run-0013');
    assert.equal(store.get('run-0000'), null);
    assert.equal(store.get('run-0013')?.id, 'run-0013');
    store.close();

    // Corrupt SQLite file must degrade gracefully instead of crashing
    const corruptDir = makeTempDir('tp-replay-corrupt-');
    try {
      writeFileSync(join(corruptDir, REPLAY_DB_FILE), Buffer.from('NOT_A_VALID_SQLITE_HEADER_1234567890'));
      const degraded = openReplayStore(corruptDir);
      assert.ok(degraded.error(), '损坏库须报告降级原因');
      degraded.save({ ...baseReport, id: 'mem-0001' });
      assert.equal(degraded.get('mem-0001')?.id, 'mem-0001', '降级内存缓存仍可读回');
      degraded.close();
    } finally {
      removeTempDir(corruptDir);
    }

    // CSV formula neutralization
    assert.equal(csvCell('=cmd|"/C calc"!A0'), "'=cmd|\"\"/C calc\"\"!A0".includes('"') ? `"'=cmd|""/C calc""!A0"` : "'=cmd");
    assert.equal(csvCell('+SUM(A1:A2)'), "'+SUM(A1:A2)");
    assert.equal(csvCell('-1+2'), "'-1+2");
    assert.equal(csvCell('@HYPERLINK("http://x")'), `"'@HYPERLINK(""http://x"")"`);
    assert.equal(csvCell(' =1+1'), "' =1+1");
    const csv = formatReplayReportCsv({ ...baseReport, datasetId: '=EVIL()' });
    assert.ok(csv.includes("'=EVIL()"), 'CSV 导出须中和潜在公式注入');
  } finally {
    removeTempDir(dir);
  }
});

test('HTTP 接口全链路：401 未登录、403 只读令牌、403 缺 CSRF 头、运行/读取/导出与并发上限 429', async () => {
  const harness = createHarness();
  const dir = makeTempDir('tp-replay-http-');
  const tokens = createReadTokens({ dir, log: () => {} });
  const replay = openReplaySim({ dir, maxConcurrentRuns: 1 });
  const server = createExecutorServer({
    executor: harness.ex,
    accessToken: ACCESS_TOKEN,
    readTokens: tokens,
    moduleHttp: registerModuleHttp([replay.module.http!]),
    log: () => {},
  });
  const { base } = await listenServer(server);
  try {
    // 1. Unauthenticated -> 401
    assert.equal((await fetch(`${base}/api/replay/datasets`)).status, 401);
    assert.equal((await fetch(`${base}/api/replay/runs`)).status, 401);

    // Login as browser session
    const cookie = await loginCookie(base, ACCESS_TOKEN);

    // 2. Read-only token -> 403 read_only on every endpoint
    const genRes = await fetch(`${base}/api/read-token/generate`, {
      method: 'POST',
      headers: { cookie, 'content-type': 'application/json', 'x-pa-executor': '1' },
      body: JSON.stringify({ name: 'replay-check', scopes: ['public', 'system', 'portfolio'] }),
    });
    assert.equal(genRes.status, 200);
    const { token: readToken } = await genRes.json() as { token: string };
    for (const path of ['/api/replay/datasets', '/api/replay/runs', '/api/replay/runs/abc12345', '/api/replay/runs/abc12345/export?format=csv']) {
      const r = await fetch(`${base}${path}`, { headers: { authorization: `Bearer ${readToken}` } });
      assert.equal(r.status, 403, `只读令牌访问 ${path} 必须返回 403`);
      assert.equal((await r.json() as { code: string }).code, 'read_only');
    }

    // 3. POST /api/replay/run without x-pa-executor -> 403 csrf
    const noCsrf = await fetch(`${base}/api/replay/run`, {
      method: 'POST',
      headers: { cookie, 'content-type': 'application/json' },
      body: JSON.stringify({ datasetId: 'builtin:oil-bz-cl-reversion', strategy: 'dual-leg' }),
    });
    assert.equal(noCsrf.status, 403);

    // 4. GET /api/replay/datasets succeeds and exposes no absolute paths
    const dsRes = await fetch(`${base}/api/replay/datasets`, { headers: { cookie } });
    assert.equal(dsRes.status, 200);
    const dsJson = await dsRes.json() as { datasets: { id: string }[] };
    assert.ok(dsJson.datasets.some(d => d.id === 'builtin:oil-bz-cl-reversion'));
    assert.ok(dsJson.datasets.some(d => d.id === 'builtin:btc-cross-exchange'));
    assert.equal(JSON.stringify(dsJson).includes(dir), false);

    // 5. POST /api/replay/run persists and returns full report
    const runRes = await fetch(`${base}/api/replay/run`, {
      method: 'POST',
      headers: { cookie, 'content-type': 'application/json', 'x-pa-executor': '1' },
      body: JSON.stringify({
        datasetId: 'builtin:oil-bz-cl-reversion',
        strategy: 'dual-leg',
        execution: { latencyMs: 40, takerFeeBps: 4 },
      }),
    });
    assert.equal(runRes.status, 200);
    const report = await runRes.json() as { id: string; stats: { tradeCount: number }; trades: unknown[] };
    assert.ok(report.id);
    assert.ok(report.stats.tradeCount >= 3);

    // 6. GET /api/replay/runs & GET /api/replay/runs/:id
    const runsRes = await fetch(`${base}/api/replay/runs?limit=10`, { headers: { cookie } });
    assert.equal(runsRes.status, 200);
    const runsJson = await runsRes.json() as { runs: { id: string }[] };
    assert.equal(runsJson.runs[0]?.id, report.id);

    const detailRes = await fetch(`${base}/api/replay/runs/${report.id}`, { headers: { cookie } });
    assert.equal(detailRes.status, 200);
    assert.equal((await detailRes.json() as { id: string }).id, report.id);

    // 7. Export CSV & JSON
    const csvRes = await fetch(`${base}/api/replay/runs/${report.id}/export?format=csv`, { headers: { cookie } });
    assert.equal(csvRes.status, 200);
    assert.match(csvRes.headers.get('content-type') ?? '', /^text\/csv/i);
    const csvBody = await csvRes.text();
    assert.ok(csvBody.startsWith('run_id,dataset_id,'));
    assert.ok(csvBody.trim().split('\n').length >= 2);

    const jsonRes = await fetch(`${base}/api/replay/runs/${report.id}/export?format=json`, { headers: { cookie } });
    assert.equal(jsonRes.status, 200);
    assert.match(jsonRes.headers.get('content-type') ?? '', /^application\/json/i);
    assert.equal((await jsonRes.json() as { id: string }).id, report.id);

    // 8. Concurrency cap (maxConcurrentRuns = 1): trigger two simultaneous runs with large synthetic file -> second hits 429
    const recDir = recordingsDirOf(dir);
    mkdirSync(recDir, { recursive: true });
    const bigEvents: ReplayEvent[] = [];
    const t0 = 1_765_000_000_000;
    for (let i = 0; i < 6_000; i++) {
      bigEvents.push({ type: 'quote', venue: 'binance', symbol: 'BZUSDT', sourceTs: t0 + i * 1000, recvTs: t0 + i * 1000, seq: i + 1, bid: '74.10', ask: '74.12' });
      bigEvents.push({ type: 'quote', venue: 'binance', symbol: 'CLUSDT', sourceTs: t0 + i * 1000, recvTs: t0 + i * 1000, seq: i + 1, bid: '70.50', ask: '70.52' });
    }
    writeFileSync(join(recDir, 'busy-check.jsonl.gz'), gzipSync(serializeRecording(sampleMeta('busy-check'), bigEvents, false)));
    const postRun = () => fetch(`${base}/api/replay/run`, {
      method: 'POST',
      headers: { cookie, 'content-type': 'application/json', 'x-pa-executor': '1' },
      body: JSON.stringify({ datasetId: 'busy-check.jsonl.gz', strategy: 'dual-leg' }),
    });
    const [r1, r2] = await Promise.all([postRun(), postRun()]);
    const statuses = [r1.status, r2.status].sort((a, b) => a - b);
    assert.deepEqual(statuses, [200, 429], '超过并发上限须返回 429 replay_busy');
  } finally {
    await closeServer(server);
    replay.close();
    harness.dispose();
    removeTempDir(dir);
  }
});

test('离线 CLI scripts/replay-sim.mjs 与前端纯模型 replay-model.ts 验收', async () => {
  const dir = makeTempDir('tp-replay-cli-');
  try {
    const cli = join(import.meta.dirname, '..', 'scripts', 'replay-sim.mjs');
    const helpOut = execFileSync(process.execPath, [cli, '--help'], { encoding: 'utf8' });
    assert.match(helpOut, /--dataset/);
    assert.match(helpOut, /builtin:oil-bz-cl-reversion/);

    const outJson = join(dir, 'report.json');
    const outCsv = join(dir, 'trades.csv');
    const summaryOut = execFileSync(process.execPath, [
      cli,
      '--dataset', 'builtin:oil-bz-cl-reversion',
      '--strategy', 'dual-leg',
      '--params', '{"latencyMs":30,"takerFeeBps":4}',
      '--out', outJson,
    ], { encoding: 'utf8' });
    assert.match(summaryOut, /回放完成 \[completed\]/);
    const written = JSON.parse(readFileSync(outJson, 'utf8')) as { strategy: string; stats: { tradeCount: number } };
    assert.equal(written.strategy, 'dual-leg');
    assert.ok(written.stats.tradeCount >= 3);

    execFileSync(process.execPath, [
      cli,
      '--dataset', 'builtin:btc-cross-exchange',
      '--strategy', 'native-spread',
      '--out', outCsv,
    ], { encoding: 'utf8' });
    assert.ok(readFileSync(outCsv, 'utf8').startsWith('run_id,dataset_id,'));

    // Pure frontend model checks
    const oil = getBuiltinDataset('builtin:oil-bz-cl-reversion')!;
    const draft = createDraftFromDataset(oil.info);
    const built = buildRunRequest(draft);
    assert.equal(built.ok, true);
    if (built.ok) {
      // Ensure frontend payload passes exact backend validators cleanly
      validateExecutionParams(built.payload.execution, oil.info.defaultExecution);
      validateStrategyParams(built.payload.strategy, built.payload.strategyParams, oil.parsed.meta.instruments);
    }
    const invalidBuilt = buildRunRequest({ ...draft, openThreshold: '0.1', closeThreshold: '0.5' });
    assert.equal(invalidBuilt.ok, false);

    const rA = await runReplaySimulation({
      dataset: oil.parsed,
      strategy: createReplayStrategy('dual-leg', oil.info.defaultParams),
      execution: oil.info.defaultExecution,
      strategyParams: oil.info.defaultParams,
      runId: 'cmp-a',
    });
    const rB = await runReplaySimulation({
      dataset: oil.parsed,
      strategy: createReplayStrategy('dual-leg', oil.info.defaultParams),
      execution: { ...oil.info.defaultExecution, takerFeeBps: 15 },
      strategyParams: oil.info.defaultParams,
      runId: 'cmp-b',
    });
    const cmpRows = buildComparisonRows(rA, rB);
    assert.equal(cmpRows.length, 8);
    const plot = buildEquityPlotModel(rA, rB);
    assert.ok(plot && plot.hasBaselineOverlay && plot.rows.length > 2);
  } finally {
    removeTempDir(dir);
  }
});

test('P1-2 列表轻量头扫描、maxEvents 早停截断与大文件不造假事件数', () => {
  const baseTs = 1_765_000_000_000;
  // 1. parseRecordingText must stop immediately at maxEvents and not parse trailing lines
  const lines = [JSON.stringify(sampleMeta('trunc-test'))];
  for (let i = 0; i < 10; i++) {
    lines.push(JSON.stringify({
      type: 'quote',
      venue: 'binance',
      symbol: 'BZUSDT',
      sourceTs: baseTs + i * 1000,
      recvTs: baseTs + i * 1000,
      seq: i + 1,
      bid: '74.10',
      ask: '74.12',
    }));
  }
  lines.push('{corrupt-line-after-limit');
  const partial = parseRecordingText(lines.join('\n'), { maxEvents: 3 });
  assert.equal(partial.events.length, 3);
  assert.equal(partial.truncated, true);
  assert.equal(partial.malformedLines, 0, '达到 maxEvents 后必须立即 break，不再解析后续行');

  // 2. listReplayDatasets on a >10,000-event local .jsonl file must return eventCount=null & endTs=null (never fake 10000)
  const dir = makeTempDir('tp-replay-biglist-');
  try {
    const recDir = recordingsDirOf(dir);
    mkdirSync(recDir, { recursive: true });
    const bigLines = [JSON.stringify(sampleMeta('large-plain'))];
    for (let i = 0; i < 12_000; i++) {
      bigLines.push(JSON.stringify({
        type: 'quote',
        venue: 'binance',
        symbol: 'BZUSDT',
        sourceTs: baseTs + i * 1000,
        recvTs: baseTs + i * 1000,
        seq: i + 1,
        bid: '74.10',
        ask: '74.12',
      }));
    }
    const bigPath = join(recDir, 'large-plain.jsonl');
    writeFileSync(bigPath, `${bigLines.join('\n')}\n`, 'utf8');

    const listed1 = listReplayDatasets(dir);
    const found = listed1.datasets.find(d => d.id === 'large-plain.jsonl');
    assert.ok(found, '大文件必须出现在列表');
    assert.equal(found.title, 'Sample Recording');
    assert.equal(found.eventCount, null, '未扫完全文时 eventCount 必须为 null 而非假截断数');
    assert.equal(found.endTs, null, '未扫完全文时 endTs 必须为 null');
    assert.equal(found.startTs, baseTs);

    // Repeat call hits (mtimeMs, ctimeMs, size) metadata cache cleanly
    const listed2 = listReplayDatasets(dir);
    assert.deepEqual(listed2.datasets.find(d => d.id === 'large-plain.jsonl'), found);

    // Full load still parses all 12,000 events accurately
    const loaded = loadReplayDataset(dir, 'large-plain.jsonl');
    assert.equal(loaded.parsed.truncated, false);
    assert.equal(loaded.parsed.events.length, 12_000);
    assert.equal(loaded.info.eventCount, 12_000);
    assert.equal(loaded.info.endTs, baseTs + 11_999 * 1000);
  } finally {
    removeTempDir(dir);
  }
});

test('P1-3/P1-4 旧深度不得覆盖更新一档报价，且内置基准经序列化往返 100% 等价', async () => {
  const baseTs = 1_765_000_000_000;
  // 1. Stale L2 depth (2s older than newer L1 quote, still within 5s maxQuoteAgeMs) must NOT override fresher L1 quote
  const meta: ReplayMeta = {
    type: 'meta',
    format: REPLAY_FORMAT_VERSION,
    datasetId: 'depth-freshness',
    title: 'Depth Freshness Check',
    createdAt: baseTs,
    instruments: [
      { venue: 'binance', symbol: 'BTCUSDT', priceStep: '0.1', qtyStep: '0.01', minQty: '0.01', minNotional: '5' },
      { venue: 'okx', symbol: 'BTCUSDT', priceStep: '0.1', qtyStep: '0.01', minQty: '0.01', minNotional: '5' },
    ],
  };
  const events: ReplayEvent[] = [
    // t=0: both legs at 1000 (spread 0 bps -> no trade), both have L2 depth at 1000/1001
    { type: 'quote', venue: 'binance', symbol: 'BTCUSDT', sourceTs: baseTs, recvTs: baseTs, seq: 1, bid: '1000.0', ask: '1001.0', bidQty: '10', askQty: '10' },
    { type: 'depth', venue: 'binance', symbol: 'BTCUSDT', sourceTs: baseTs, recvTs: baseTs, seq: 2, bids: [{ price: '1000.0', qty: '10' }], asks: [{ price: '1001.0', qty: '10' }] },
    { type: 'quote', venue: 'okx', symbol: 'BTCUSDT', sourceTs: baseTs, recvTs: baseTs, seq: 1, bid: '1000.0', ask: '1001.0', bidQty: '10', askQty: '10' },
    { type: 'depth', venue: 'okx', symbol: 'BTCUSDT', sourceTs: baseTs, recvTs: baseTs, seq: 2, bids: [{ price: '1000.0', qty: '10' }], asks: [{ price: '1001.0', qty: '10' }] },
    // t=2000 (within 5000ms maxQuoteAgeMs): quotes jump to 1100/1101 & 1110/1111 with NO depth update yet
    { type: 'quote', venue: 'binance', symbol: 'BTCUSDT', sourceTs: baseTs + 2_000, recvTs: baseTs + 2_000, seq: 3, bid: '1100.0', ask: '1101.0', bidQty: '10', askQty: '10' },
    { type: 'quote', venue: 'okx', symbol: 'BTCUSDT', sourceTs: baseTs + 2_000, recvTs: baseTs + 2_000, seq: 3, bid: '1110.0', ask: '1111.0', bidQty: '10', askQty: '10' },
  ];
  const nsParams: NativeSpreadStrategyParams = {
    symbol: 'BTCUSDT',
    longVenue: 'binance',
    shortVenue: 'okx',
    openSpreadBps: 50,
    closeSpreadBps: 5,
    stopLossBps: 0,
    orderNotionalUsd: 1_100,
    maxPositionNotionalUsd: 2_200,
    hedgeDelayMs: 0,
    minHoldMs: 0,
    cooldownMs: 0,
    sustainedMs: 0,
    maxBatches: 1,
  };
  const depthReport = await runReplaySimulation({
    dataset: { meta, events, malformedLines: 0, duplicateDropped: 0, outOfOrderDropped: 0, sourceFormat: 'tp-rec-v1', truncated: false },
    strategy: createReplayStrategy('native-spread', nsParams),
    execution: { ...DEFAULT_EXECUTION_PARAMS, latencyMs: 0, slippageBps: 0 },
    strategyParams: nsParams,
  });
  assert.equal(depthReport.trades.length, 1);
  assert.equal(Number(depthReport.trades[0]!.legA.openPrice), 1101, '买入腿必须按更新的一档 1101 成交，不得回退 2 秒前旧深度 1001');
  assert.equal(Number(depthReport.trades[0]!.legB.openPrice), 1110, '卖出腿必须按更新的一档 1110 成交，不得回退 2 秒前旧深度 1000');

  // 2. Builtin datasets must survive serializeRecording -> parseRecordingBuffer with zero drops and identical inputHash/stats
  for (const builtinId of ['builtin:oil-bz-cl-reversion', 'builtin:btc-cross-exchange']) {
    const bundle = getBuiltinDataset(builtinId)!;
    const raw = serializeRecording(bundle.parsed.meta, bundle.parsed.events, true);
    const roundTripped = parseRecordingBuffer(raw);
    assert.equal(roundTripped.malformedLines, 0, `${builtinId} 往返坏行必须为 0`);
    assert.equal(roundTripped.duplicateDropped, 0, `${builtinId} 往返重复必须为 0`);
    assert.equal(roundTripped.outOfOrderDropped, 0, `${builtinId} 往返乱序必须为 0`);
    assert.equal(roundTripped.truncated, false);
    assert.equal(roundTripped.events.length, bundle.parsed.events.length, `${builtinId} 往返事件数必须完全一致`);

    const directRun = await runReplaySimulation({
      dataset: bundle.parsed,
      strategy: createReplayStrategy(bundle.info.recommendedStrategy, bundle.info.defaultParams),
      execution: bundle.info.defaultExecution,
      strategyParams: bundle.info.defaultParams,
      runId: 'direct',
      createdAt: baseTs,
    });
    const rtRun = await runReplaySimulation({
      dataset: roundTripped,
      strategy: createReplayStrategy(bundle.info.recommendedStrategy, bundle.info.defaultParams),
      execution: bundle.info.defaultExecution,
      strategyParams: bundle.info.defaultParams,
      runId: 'direct',
      createdAt: baseTs,
    });
    assert.equal(rtRun.inputHash, directRun.inputHash, `${builtinId} 落盘往返 inputHash 必须全等`);
    assert.deepEqual(rtRun.stats, directRun.stats, `${builtinId} 落盘往返统计必须全等`);
  }
});

test('P1-5/P2-1 录制器时钟回拨单调钳制、配额拒写保留重启 gap 与悬空符号链接拒绝', () => {
  const dir = makeTempDir('tp-replay-rec-edge-');
  try {
    const recDir = join(dir, 'recordings');
    const baseTs = 1_765_000_000_000;

    // 1. Wall-clock rollback on restart resume: recvTs < prev.lastRecvTs must be clamped so order stays prev -> gap -> resumed
    const r1 = createBoundedRecorder({
      dir: recDir,
      fileName: 'clock.jsonl',
      meta: { datasetId: 'clock', title: 'Clock Rollback', createdAt: baseTs, instruments: sampleMeta().instruments },
    });
    assert.equal(r1.record({ type: 'quote', venue: 'binance', symbol: 'BZUSDT', sourceTs: baseTs + 5_000, recvTs: baseTs + 5_000, bid: '74.10', ask: '74.12' }), true);
    assert.equal(r1.close(), true);

    const r2 = createBoundedRecorder({
      dir: recDir,
      fileName: 'clock.jsonl',
      meta: { datasetId: 'clock', title: 'Clock Rollback', createdAt: baseTs, instruments: sampleMeta().instruments },
      now: () => baseTs + 2_000,
    });
    assert.equal(r2.record({ type: 'quote', venue: 'binance', symbol: 'BZUSDT', sourceTs: baseTs + 6_000, recvTs: baseTs + 2_000, bid: '74.30', ask: '74.32' }), true);
    assert.equal(r2.close(), true);

    const parsedClock = parseRecordingBuffer(readFileSync(join(recDir, 'clock.jsonl')));
    assert.deepEqual(parsedClock.events.map(e => e.type), ['quote', 'gap', 'quote'], '时钟回拨下解析顺序仍须为 旧行情 -> gap -> 新行情');
    assert.ok(parsedClock.events[1]!.recvTs >= parsedClock.events[0]!.recvTs);
    assert.ok(parsedClock.events[2]!.recvTs >= parsedClock.events[1]!.recvTs);
    assert.equal(parsedClock.events[2]!.type === 'quote' ? parsedClock.events[2]!.bid : '', '74.3');

    // 2. Quota rejection on first resumed event must NOT drop resumedLegs before a subsequent fitting event
    const r3 = createBoundedRecorder({
      dir: recDir,
      fileName: 'quota-gap.jsonl',
      meta: { datasetId: 'quota-gap', title: 'Quota Gap', createdAt: baseTs, instruments: sampleMeta().instruments },
      maxFileBytes: 1024,
      maxTotalBytes: 256 * 1024,
    });
    assert.equal(r3.record({ type: 'quote', venue: 'binance', symbol: 'BZUSDT', sourceTs: baseTs, recvTs: baseTs, bid: '74.10', ask: '74.12' }), true);
    assert.equal(r3.close(), true);

    const r4 = createBoundedRecorder({
      dir: recDir,
      fileName: 'quota-gap.jsonl',
      meta: { datasetId: 'quota-gap', title: 'Quota Gap', createdAt: baseTs, instruments: sampleMeta().instruments },
      maxFileBytes: 1024,
      maxTotalBytes: 256 * 1024,
      now: () => baseTs + 1_000,
    });
    // Oversized 20-level depth fails the 1024B file cap
    const hugeLevels = Array.from({ length: 20 }, (_, i) => ({ price: (74 + i * 0.01).toFixed(2), qty: '10.00' }));
    assert.equal(r4.record({ type: 'depth', venue: 'binance', symbol: 'BZUSDT', sourceTs: baseTs + 1_000, recvTs: baseTs + 1_000, bids: hugeLevels, asks: hugeLevels }), false);
    assert.equal(r4.stats().droppedQuota, 1);
    // Subsequent compact quote fits and MUST still carry the restart_resume gap marker
    assert.equal(r4.record({ type: 'quote', venue: 'binance', symbol: 'BZUSDT', sourceTs: baseTs + 2_000, recvTs: baseTs + 2_000, bid: '74.20', ask: '74.22' }), true);
    assert.equal(r4.close(), true);
    const parsedQuotaGap = parseRecordingBuffer(readFileSync(join(recDir, 'quota-gap.jsonl')));
    assert.deepEqual(parsedQuotaGap.events.map(e => e.type), ['quote', 'gap', 'quote'], '配额拒写后重试仍须保留重启 gap 标记');

    // 3. P2-1: Dangling symlink/junction as recordings directory must be rejected (not treated as missing)
    const danglingDataDir = makeTempDir('tp-replay-dangling-');
    const vanishedTarget = makeTempDir('tp-replay-vanished-');
    try {
      const danglingRecDir = recordingsDirOf(danglingDataDir);
      symlinkSync(vanishedTarget, danglingRecDir, process.platform === 'win32' ? 'junction' : 'dir');
      rmSync(vanishedTarget, { recursive: true, force: true });

      const listRes = listReplayDatasets(danglingDataDir);
      assert.ok(listRes.recordingsError, '悬空符号链接目录须返回 recordingsError 告警');
      assert.throws(() => loadReplayDataset(danglingDataDir, 'any.jsonl'), /符号链接/);

      const recDangling = createBoundedRecorder({
        dir: danglingRecDir,
        fileName: 'blocked.jsonl',
        meta: { datasetId: 'blocked', title: 'Blocked', createdAt: baseTs, instruments: [] },
      });
      assert.ok(recDangling.stats().degradedReason?.includes('符号链接'), '悬空符号链接目录须触发录制器安全降级');
      assert.equal(recDangling.record({ type: 'quote', venue: 'binance', symbol: 'BZUSDT', sourceTs: baseTs, recvTs: baseTs, bid: '74.10', ask: '74.12' }), false);
    } finally {
      removeTempDir(danglingDataDir);
      removeTempDir(vanishedTarget);
    }
  } finally {
    removeTempDir(dir);
  }
});

test('P1-6/P2-2/P2-3 合约乘数核算、流末 gap 估值、期末价差口径、超 2000 笔全量统计与低价精度', async () => {
  const baseTs = 1_765_000_000_000;

  // 1. contractMultiplier: 10x multiplier must scale qty (1/10 contracts) while keeping notional, fee, and PnL accurate
  const makeMultRun = async (multA: string, multB: string, stepA = '0.01', stepB = '0.01', minQtyA = '0.01', minQtyB = '0.01') => {
    const meta: ReplayMeta = {
      type: 'meta',
      format: REPLAY_FORMAT_VERSION,
      datasetId: 'mult-test',
      title: 'Multiplier Check',
      createdAt: baseTs,
      instruments: [
        { venue: 'binance', symbol: 'BTCUSDT', priceStep: '0.1', qtyStep: stepA, minQty: minQtyA, minNotional: '5', contractMultiplier: multA },
        { venue: 'okx', symbol: 'BTCUSDT', priceStep: '0.1', qtyStep: stepB, minQty: minQtyB, minNotional: '5', contractMultiplier: multB },
      ],
    };
    const events: ReplayEvent[] = [
      { type: 'quote', venue: 'binance', symbol: 'BTCUSDT', sourceTs: baseTs, recvTs: baseTs, seq: 1, bid: '1000.0', ask: '1000.5' },
      { type: 'quote', venue: 'okx', symbol: 'BTCUSDT', sourceTs: baseTs, recvTs: baseTs, seq: 1, bid: '1010.0', ask: '1010.5' },
      { type: 'quote', venue: 'binance', symbol: 'BTCUSDT', sourceTs: baseTs + 2_000, recvTs: baseTs + 2_000, seq: 2, bid: '1005.0', ask: '1005.5' },
      { type: 'quote', venue: 'okx', symbol: 'BTCUSDT', sourceTs: baseTs + 2_000, recvTs: baseTs + 2_000, seq: 2, bid: '1005.0', ask: '1005.5' },
    ];
    const params: NativeSpreadStrategyParams = {
      symbol: 'BTCUSDT',
      longVenue: 'binance',
      shortVenue: 'okx',
      openSpreadBps: 50,
      closeSpreadBps: 10,
      stopLossBps: 0,
      orderNotionalUsd: 10_000,
      maxPositionNotionalUsd: 20_000,
      hedgeDelayMs: 0,
      minHoldMs: 0,
      cooldownMs: 0,
      sustainedMs: 0,
      maxBatches: 1,
    };
    return runReplaySimulation({
      dataset: { meta, events, malformedLines: 0, duplicateDropped: 0, outOfOrderDropped: 0, sourceFormat: 'tp-rec-v1', truncated: false },
      strategy: createReplayStrategy('native-spread', params),
      execution: { ...DEFAULT_EXECUTION_PARAMS, latencyMs: 0, slippageBps: 0, takerFeeBps: 5 },
      strategyParams: params,
    });
  };
  const runM1 = await makeMultRun('1', '1');
  const runM10 = await makeMultRun('10', '10');
  assert.equal(runM1.trades.length, 1);
  assert.equal(runM10.trades.length, 1);
  assert.ok(Math.abs(Number(runM10.trades[0]!.legA.qty) * 10 - Number(runM1.trades[0]!.legA.qty)) < 0.1, '10x 乘数合约张数应约为 1/10');
  assert.ok(Math.abs(runM10.stats.grossPnlUsd - runM1.stats.grossPnlUsd) < 2, '10x 乘数折算毛利须与 1x 同名义口径一致');
  assert.ok(Math.abs(runM10.stats.feeUsd - runM1.stats.feeUsd) < 0.2, '10x 乘数手续费须按乘数计提');
  // All winning trade without loss -> profitFactor must be null (no magic 999)
  assert.equal(runM1.stats.profitFactor, null, '无亏损交易时 profitFactor 必须为 null，不得输出魔数 999');

  // Asymmetric contractMultiplier (Binance 1 vs OKX 0.01 ct) equal-underlying alignment
  const runAsym = await makeMultRun('1', '0.01', '0.01', '1', '0.01', '1');
  assert.equal(runAsym.trades.length, 1);
  assert.ok(Math.abs(Number(runAsym.trades[0]!.legA.qty) * 1 - Number(runAsym.trades[0]!.legB.qty) * 0.01) < 1e-9, '异乘数跨所两腿底层敞口必须精确相等');

  // 2. Stream ending with `gap` must still mark-to-market close open positions (never drop position/fees) AND use bps exitSpread for native-spread
  const gapEndMeta: ReplayMeta = {
    type: 'meta',
    format: REPLAY_FORMAT_VERSION,
    datasetId: 'gap-end',
    title: 'Gap End',
    createdAt: baseTs,
    instruments: [
      { venue: 'binance', symbol: 'BTCUSDT', priceStep: '0.1', qtyStep: '0.01', minQty: '0.01', minNotional: '5' },
      { venue: 'okx', symbol: 'BTCUSDT', priceStep: '0.1', qtyStep: '0.01', minQty: '0.01', minNotional: '5' },
    ],
  };
  const gapEndEvents: ReplayEvent[] = [
    { type: 'quote', venue: 'binance', symbol: 'BTCUSDT', sourceTs: baseTs, recvTs: baseTs, seq: 1, bid: '1000.0', ask: '1001.0' },
    { type: 'quote', venue: 'okx', symbol: 'BTCUSDT', sourceTs: baseTs, recvTs: baseTs, seq: 1, bid: '1010.0', ask: '1011.0' },
    { type: 'gap', venue: 'binance', symbol: 'BTCUSDT', sourceTs: baseTs + 1_000, recvTs: baseTs + 1_000, seq: 2, reason: 'book_unavailable' },
    { type: 'gap', venue: 'okx', symbol: 'BTCUSDT', sourceTs: baseTs + 1_000, recvTs: baseTs + 1_000, seq: 2, reason: 'book_unavailable' },
  ];
  const gapNsParams: NativeSpreadStrategyParams = {
    symbol: 'BTCUSDT',
    longVenue: 'binance',
    shortVenue: 'okx',
    openSpreadBps: 50,
    closeSpreadBps: 2,
    stopLossBps: 0,
    orderNotionalUsd: 2_000,
    maxPositionNotionalUsd: 4_000,
    hedgeDelayMs: 0,
    minHoldMs: 60_000,
    cooldownMs: 0,
    sustainedMs: 0,
    maxBatches: 1,
  };
  const gapEndReport = await runReplaySimulation({
    dataset: { meta: gapEndMeta, events: gapEndEvents, malformedLines: 0, duplicateDropped: 0, outOfOrderDropped: 0, sourceFormat: 'tp-rec-v1', truncated: false },
    strategy: createReplayStrategy('native-spread', gapNsParams),
    execution: { ...DEFAULT_EXECUTION_PARAMS, latencyMs: 0, slippageBps: 0, takerFeeBps: 5 },
    strategyParams: gapNsParams,
  });
  assert.equal(gapEndReport.stats.tradeCount, 1, '流末含 gap 仍须结清未平仓位，不得静默丢仓');
  assert.ok(gapEndReport.stats.feeUsd > 0, '流末 gap 结清不得丢弃开平仓手续费');
  assert.equal(gapEndReport.trades[0]!.exitReason, 'end-of-stream');
  // closeA = longBid = 1000, closeB = shortAsk = 1011 -> closeSpreadBps = (1011 - 1000)/1000 * 10000 = 110 bps
  assert.ok(Math.abs(gapEndReport.trades[0]!.exitSpread! - 110) < 0.01, `native-spread 期末 exitSpread 须为 bps 口径（实测 ${gapEndReport.trades[0]!.exitSpread}）`);

  // Dual-leg bps mode end-of-stream exitSpread must also be in bps
  const dualBpsParams: DualLegStrategyParams = {
    legA: { venue: 'binance', symbol: 'BTCUSDT' },
    legB: { venue: 'okx', symbol: 'BTCUSDT' },
    spreadMode: 'bps',
    direction: 'long-spread',
    anchorSpread: 0,
    openThreshold: -50,
    closeThreshold: 0,
    orderNotionalUsd: 2_000,
    maxPositionNotionalUsd: 4_000,
    minHoldMs: 60_000,
    cooldownMs: 0,
    stopLossBps: 0,
    useMakerLead: false,
  };
  const dualBpsGapReport = await runReplaySimulation({
    dataset: { meta: gapEndMeta, events: gapEndEvents, malformedLines: 0, duplicateDropped: 0, outOfOrderDropped: 0, sourceFormat: 'tp-rec-v1', truncated: false },
    strategy: createReplayStrategy('dual-leg', dualBpsParams),
    execution: { ...DEFAULT_EXECUTION_PARAMS, latencyMs: 0, slippageBps: 0, takerFeeBps: 5 },
    strategyParams: dualBpsParams,
  });
  assert.equal(dualBpsGapReport.stats.tradeCount, 1);
  // long-spread closes sell A @ 1000, buy B @ 1011 -> (1000 - 1011) / 1011 * 10000 = -108.8032 bps
  assert.ok(Math.abs(dualBpsGapReport.trades[0]!.exitSpread! - (-108.8032)) < 0.01, `dual-leg(bps) 期末 exitSpread 须为 bps 口径（实测 ${dualBpsGapReport.trades[0]!.exitSpread}）`);

  // 3. P2-2: > MAX_REPORT_TRADES (2000) closed trades must accumulate full stats without truncation
  const totalCycles = MAX_REPORT_TRADES + 10;
  const manyEvents: ReplayEvent[] = [];
  let seqA = 0;
  let seqB = 0;
  for (let i = 0; i < totalCycles; i++) {
    const tOpen = baseTs + i * 2_000;
    const tClose = tOpen + 1_000;
    manyEvents.push(
      { type: 'quote', venue: 'binance', symbol: 'BTCUSDT', sourceTs: tOpen, recvTs: tOpen, seq: ++seqA, bid: '1000.0', ask: '1000.1' },
      { type: 'quote', venue: 'okx', symbol: 'BTCUSDT', sourceTs: tOpen, recvTs: tOpen, seq: ++seqB, bid: '1010.0', ask: '1010.1' },
      { type: 'quote', venue: 'binance', symbol: 'BTCUSDT', sourceTs: tClose, recvTs: tClose, seq: ++seqA, bid: '1005.0', ask: '1005.1' },
      { type: 'quote', venue: 'okx', symbol: 'BTCUSDT', sourceTs: tClose, recvTs: tClose, seq: ++seqB, bid: '1005.0', ask: '1005.1' },
    );
  }
  const manyParams: NativeSpreadStrategyParams = {
    symbol: 'BTCUSDT',
    longVenue: 'binance',
    shortVenue: 'okx',
    openSpreadBps: 50,
    closeSpreadBps: 5,
    stopLossBps: 0,
    orderNotionalUsd: 1_000,
    maxPositionNotionalUsd: 2_000,
    hedgeDelayMs: 0,
    minHoldMs: 0,
    cooldownMs: 0,
    sustainedMs: 0,
    maxBatches: 1,
  };
  const manyReport = await runReplaySimulation({
    dataset: { meta: gapEndMeta, events: manyEvents, malformedLines: 0, duplicateDropped: 0, outOfOrderDropped: 0, sourceFormat: 'tp-rec-v1', truncated: false },
    strategy: createReplayStrategy('native-spread', manyParams),
    execution: { ...DEFAULT_EXECUTION_PARAMS, latencyMs: 0, slippageBps: 0, takerFeeBps: 1 },
    strategyParams: manyParams,
  });
  assert.equal(manyReport.trades.length, MAX_REPORT_TRADES, '明细列表截断在 MAX_REPORT_TRADES');
  assert.equal(manyReport.stats.tradeCount, totalCycles, 'tradeCount 必须按全量闭环成交计数');
  assert.equal(manyReport.stats.winCount, totalCycles, 'winCount 必须按全量闭环成交计数');
  assert.equal(manyReport.stats.profitFactor, null, '全胜场景 profitFactor 必须为 null');
  assert.equal(manyReport.stats.avgHoldMs, 1_000);

  // 4. P2-3: formatReplayPrice dynamic precision for micro-cap and standard prices
  assert.equal(formatReplayPrice('0.00045200'), '0.000452');
  assert.equal(formatReplayPrice('0.00001234'), '0.00001234');
  assert.equal(formatReplayPrice('0.12340'), '0.1234');
  assert.equal(formatReplayPrice('73.700000'), '73.70');
  assert.equal(formatReplayPrice('96200.500000'), '96200.50');
});

test('P1-27 sharpeRatio 按时间跨度年化、样本不足/零方差返 null、旧库 NOT NULL 迁移与对比空安全', async () => {
  const baseTs = 1_765_000_000_000;
  const meta: ReplayMeta = {
    type: 'meta',
    format: REPLAY_FORMAT_VERSION,
    datasetId: 'sharpe-test',
    title: 'Sharpe Annualization',
    createdAt: baseTs,
    instruments: [
      { venue: 'binance', symbol: 'BTCUSDT', priceStep: '0.1', qtyStep: '0.01', minQty: '0.01', minNotional: '5' },
      { venue: 'okx', symbol: 'BTCUSDT', priceStep: '0.1', qtyStep: '0.01', minQty: '0.01', minNotional: '5' },
    ],
  };
  const params: NativeSpreadStrategyParams = {
    symbol: 'BTCUSDT',
    longVenue: 'binance',
    shortVenue: 'okx',
    openSpreadBps: 50,
    closeSpreadBps: 5,
    stopLossBps: 0,
    orderNotionalUsd: 1_000,
    maxPositionNotionalUsd: 2_000,
    hedgeDelayMs: 0,
    minHoldMs: 0,
    cooldownMs: 0,
    sustainedMs: 0,
    maxBatches: 1,
  };
  const runEvents = (events: ReplayEvent[]) => runReplaySimulation({
    dataset: { meta, events, malformedLines: 0, duplicateDropped: 0, outOfOrderDropped: 0, sourceFormat: 'tp-rec-v1', truncated: false },
    strategy: createReplayStrategy('native-spread', params),
    execution: { ...DEFAULT_EXECUTION_PARAMS, latencyMs: 0, slippageBps: 0, takerFeeBps: 2 },
    strategyParams: params,
  });

  // 1) 0 笔成交、1 笔成交、零方差（全部相同收益）均必须返回 null
  const zeroReport = await runEvents([
    { type: 'quote', venue: 'binance', symbol: 'BTCUSDT', sourceTs: baseTs, recvTs: baseTs, seq: 1, bid: '1000.0', ask: '1000.1' },
    { type: 'quote', venue: 'okx', symbol: 'BTCUSDT', sourceTs: baseTs, recvTs: baseTs, seq: 1, bid: '1000.0', ask: '1000.1' },
  ]);
  assert.equal(zeroReport.stats.tradeCount, 0);
  assert.equal(zeroReport.stats.sharpeRatio, null);

  const oneReport = await runEvents([
    { type: 'quote', venue: 'binance', symbol: 'BTCUSDT', sourceTs: baseTs, recvTs: baseTs, seq: 1, bid: '1000.0', ask: '1000.1' },
    { type: 'quote', venue: 'okx', symbol: 'BTCUSDT', sourceTs: baseTs, recvTs: baseTs, seq: 1, bid: '1010.0', ask: '1010.1' },
    { type: 'quote', venue: 'binance', symbol: 'BTCUSDT', sourceTs: baseTs + 10_000, recvTs: baseTs + 10_000, seq: 2, bid: '1005.0', ask: '1005.1' },
    { type: 'quote', venue: 'okx', symbol: 'BTCUSDT', sourceTs: baseTs + 10_000, recvTs: baseTs + 10_000, seq: 2, bid: '1005.0', ask: '1005.1' },
  ]);
  assert.equal(oneReport.stats.tradeCount, 1);
  assert.equal(oneReport.stats.sharpeRatio, null);

  const buildPattern = (repeats: number, okxBids: readonly string[]): ReplayEvent[] => {
    const out: ReplayEvent[] = [];
    let seq = 0;
    let idx = 0;
    for (let r = 0; r < repeats; r++) {
      for (const bid of okxBids) {
        const tOpen = baseTs + idx * 60_000;
        const tClose = tOpen + 30_000;
        seq++;
        out.push(
          { type: 'quote', venue: 'binance', symbol: 'BTCUSDT', sourceTs: tOpen, recvTs: tOpen, seq, bid: '1000.0', ask: '1000.1' },
          { type: 'quote', venue: 'okx', symbol: 'BTCUSDT', sourceTs: tOpen, recvTs: tOpen, seq, bid, ask: `${Number(bid) + 0.1}` },
        );
        seq++;
        out.push(
          { type: 'quote', venue: 'binance', symbol: 'BTCUSDT', sourceTs: tClose, recvTs: tClose, seq, bid: '1005.0', ask: '1005.1' },
          { type: 'quote', venue: 'okx', symbol: 'BTCUSDT', sourceTs: tClose, recvTs: tClose, seq, bid: '1005.0', ask: '1005.1' },
        );
        idx++;
      }
    }
    // Anchor end timestamp so span scales cleanly with repeat count
    const tEnd = baseTs + idx * 60_000;
    seq++;
    out.push(
      { type: 'quote', venue: 'binance', symbol: 'BTCUSDT', sourceTs: tEnd, recvTs: tEnd, seq, bid: '1005.0', ask: '1005.1' },
      { type: 'quote', venue: 'okx', symbol: 'BTCUSDT', sourceTs: tEnd, recvTs: tEnd, seq, bid: '1005.0', ask: '1005.1' },
    );
    return out;
  };

  const constReport = await runEvents(buildPattern(1, ['1010.0', '1010.0', '1010.0', '1010.0']));
  assert.equal(constReport.stats.tradeCount, 4);
  assert.equal(constReport.stats.sharpeRatio, null, '零方差收益必须返回 null 而非 0 或 Infinity');

  // 2) 相同收益分布按时间等比例重复 10 倍，年化夏普比率应保持尺度不变（不得被 √10 虚增）
  const pattern = ['1008.0', '1014.0', '1006.0', '1018.0', '1010.0', '1012.0'];
  const r1x = await runEvents(buildPattern(1, pattern));
  const r10x = await runEvents(buildPattern(10, pattern));
  assert.equal(r1x.stats.tradeCount, 6);
  assert.equal(r10x.stats.tradeCount, 60);
  assert.ok(r1x.stats.sharpeRatio !== null && r10x.stats.sharpeRatio !== null);
  const ratio = r10x.stats.sharpeRatio! / r1x.stats.sharpeRatio!;
  assert.ok(ratio > 0.9 && ratio < 1.15, `等频重复 10 倍时间跨度年化夏普须近似不变（实际比值 ${ratio.toFixed(3)}，r1x=${r1x.stats.sharpeRatio}，r10x=${r10x.stats.sharpeRatio}）`);

  // 3) 旧版 SQLite schema（sharpe_ratio REAL NOT NULL）须平滑迁移且允许写入/读回 null，不降级
  const dir = makeTempDir('tp-replay-sharpe-mig-');
  try {
    const dbPath = join(dir, REPLAY_DB_FILE);
    const legacyDb = new DatabaseSync(dbPath);
    legacyDb.exec(`
      PRAGMA user_version = 1;
      CREATE TABLE replay_runs (
        id TEXT PRIMARY KEY,
        created_at INTEGER NOT NULL,
        dataset_id TEXT NOT NULL,
        dataset_title TEXT NOT NULL,
        input_hash TEXT NOT NULL,
        strategy TEXT NOT NULL,
        status TEXT NOT NULL,
        abort_reason TEXT,
        elapsed_ms INTEGER NOT NULL,
        trade_count INTEGER NOT NULL,
        win_rate REAL NOT NULL,
        net_pnl_usd REAL NOT NULL,
        return_pct REAL NOT NULL,
        max_drawdown_pct REAL NOT NULL,
        sharpe_ratio REAL NOT NULL,
        total_rejections INTEGER NOT NULL,
        report_json TEXT NOT NULL
      );
      CREATE INDEX idx_replay_runs_created ON replay_runs(created_at DESC);
    `);
    legacyDb.prepare(`
      INSERT INTO replay_runs(
        id, created_at, dataset_id, dataset_title, input_hash, strategy, status, abort_reason,
        elapsed_ms, trade_count, win_rate, net_pnl_usd, return_pct, max_drawdown_pct, sharpe_ratio, total_rejections, report_json
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run('legacy-1', baseTs - 1000, 'ds', 'Legacy', 'h0', 'dual-leg', 'completed', null, 12, 3, 66.7, 12.5, 0.125, 0.5, 1.42, 0, JSON.stringify(r1x));
    legacyDb.close();

    const store = openReplayStore(dir);
    try {
      assert.equal(store.error(), null, '旧表迁移不得降级');
      store.save(zeroReport);
      const runs = store.list(10);
      assert.equal(runs.length, 2);
      assert.equal(runs.find(r => r.id === zeroReport.id)?.sharpeRatio, null);
      assert.equal(runs.find(r => r.id === 'legacy-1')?.sharpeRatio, 1.42);
    } finally {
      store.close();
    }
  } finally {
    removeTempDir(dir);
  }

  // 4) 前端对比模型遇到 sharpeRatio === null 须输出 — 与 flat，不抛错
  const cmpNull = buildComparisonRows(zeroReport, r1x);
  const sharpeRow = cmpNull.find(row => row.label === '夏普比率')!;
  assert.equal(sharpeRow.primaryText, '—');
  assert.equal(sharpeRow.deltaText, '—');
  assert.equal(sharpeRow.tone, 'flat');
});

test('P1-28 多仓且 latencyMs>0 时在途平仓不饿死后续仓位止损（dual-leg 与 native-spread）', async () => {
  const baseTs = 1_765_000_000_000;
  const meta: ReplayMeta = {
    type: 'meta',
    format: REPLAY_FORMAT_VERSION,
    datasetId: 'pending-close-starvation',
    title: 'Pending Close Multi-Position',
    createdAt: baseTs,
    instruments: [
      { venue: 'binance', symbol: 'BTCUSDT', priceStep: '0.1', qtyStep: '0.01', minQty: '0.01', minNotional: '5' },
      { venue: 'okx', symbol: 'BTCUSDT', priceStep: '0.1', qtyStep: '0.01', minQty: '0.01', minNotional: '5' },
    ],
  };

  // 1) dual-leg: pos #1 enters stop-loss close at t=200 (settles at t=260); while pos #1 is pending,
  //    pos #2 hits stop-loss at t=220 and MUST close at t=280 (at 105.1), NOT be starved until after t=300 (115.1)!
  const dualEvents: ReplayEvent[] = [
    // t=0: open pos #1 (short-spread: sell A @ 101.5, buy B @ 100.0, spread = 1.5 >= 1.0), fills at t=60
    { type: 'quote', venue: 'binance', symbol: 'BTCUSDT', sourceTs: baseTs, recvTs: baseTs, seq: 1, bid: '101.5', ask: '101.6' },
    { type: 'quote', venue: 'okx', symbol: 'BTCUSDT', sourceTs: baseTs, recvTs: baseTs, seq: 1, bid: '99.9', ask: '100.0' },
    // t=100: open pos #2 (sell A @ 103.5, buy B @ 100.0, spread = 3.5 >= 1.0), fills at t=160
    { type: 'quote', venue: 'binance', symbol: 'BTCUSDT', sourceTs: baseTs + 100, recvTs: baseTs + 100, seq: 2, bid: '103.5', ask: '103.6' },
    { type: 'quote', venue: 'okx', symbol: 'BTCUSDT', sourceTs: baseTs + 100, recvTs: baseTs + 100, seq: 2, bid: '99.9', ask: '100.0' },
    // t=160: settle pos #2 (spread still 3.5, no stop-loss)
    { type: 'quote', venue: 'binance', symbol: 'BTCUSDT', sourceTs: baseTs + 160, recvTs: baseTs + 160, seq: 3, bid: '103.5', ask: '103.6' },
    { type: 'quote', venue: 'okx', symbol: 'BTCUSDT', sourceTs: baseTs + 160, recvTs: baseTs + 160, seq: 3, bid: '99.9', ask: '100.0' },
    // t=200: A=102.8/102.9 -> pos #1 (-74 bps <= -50 bps) triggers stop-loss (pending until t=260), pos #2 still profitable
    { type: 'quote', venue: 'binance', symbol: 'BTCUSDT', sourceTs: baseTs + 200, recvTs: baseTs + 200, seq: 4, bid: '102.8', ask: '102.9' },
    { type: 'quote', venue: 'okx', symbol: 'BTCUSDT', sourceTs: baseTs + 200, recvTs: baseTs + 200, seq: 4, bid: '99.9', ask: '100.0' },
    // t=220: while pos #1 close is still pending, A jumps to 105.0/105.1 -> pos #2 (-83 bps <= -50 bps) MUST trigger stop-loss NOW (settles at t=280)
    { type: 'quote', venue: 'binance', symbol: 'BTCUSDT', sourceTs: baseTs + 220, recvTs: baseTs + 220, seq: 5, bid: '105.0', ask: '105.1' },
    { type: 'quote', venue: 'okx', symbol: 'BTCUSDT', sourceTs: baseTs + 220, recvTs: baseTs + 220, seq: 5, bid: '99.9', ask: '100.0' },
    // t=260: pos #1 settles
    { type: 'quote', venue: 'binance', symbol: 'BTCUSDT', sourceTs: baseTs + 260, recvTs: baseTs + 260, seq: 6, bid: '105.0', ask: '105.1' },
    { type: 'quote', venue: 'okx', symbol: 'BTCUSDT', sourceTs: baseTs + 260, recvTs: baseTs + 260, seq: 6, bid: '99.9', ask: '100.0' },
    // t=280: pos #2 MUST settle here at 105.1
    { type: 'quote', venue: 'binance', symbol: 'BTCUSDT', sourceTs: baseTs + 280, recvTs: baseTs + 280, seq: 7, bid: '105.0', ask: '105.1' },
    { type: 'quote', venue: 'okx', symbol: 'BTCUSDT', sourceTs: baseTs + 280, recvTs: baseTs + 280, seq: 7, bid: '99.9', ask: '100.0' },
    // t=300: adverse spike to 115.1 (if pos #2 was starved until t=260, it would fill here at 115.1!)
    { type: 'quote', venue: 'binance', symbol: 'BTCUSDT', sourceTs: baseTs + 300, recvTs: baseTs + 300, seq: 8, bid: '115.0', ask: '115.1' },
    { type: 'quote', venue: 'okx', symbol: 'BTCUSDT', sourceTs: baseTs + 300, recvTs: baseTs + 300, seq: 8, bid: '99.9', ask: '100.0' },
    { type: 'quote', venue: 'binance', symbol: 'BTCUSDT', sourceTs: baseTs + 400, recvTs: baseTs + 400, seq: 9, bid: '115.0', ask: '115.1' },
    { type: 'quote', venue: 'okx', symbol: 'BTCUSDT', sourceTs: baseTs + 400, recvTs: baseTs + 400, seq: 9, bid: '99.9', ask: '100.0' },
  ];
  const dualParams: DualLegStrategyParams = {
    legA: { venue: 'binance', symbol: 'BTCUSDT' },
    legB: { venue: 'okx', symbol: 'BTCUSDT' },
    spreadMode: 'absolute',
    direction: 'short-spread',
    anchorSpread: 0,
    openThreshold: 1.0,
    closeThreshold: 0.2,
    orderNotionalUsd: 1_000,
    maxPositionNotionalUsd: 2_500,
    minHoldMs: 0,
    cooldownMs: 0,
    stopLossBps: 50,
    useMakerLead: false,
  };
  const dualReport = await runReplaySimulation({
    dataset: { meta, events: dualEvents, malformedLines: 0, duplicateDropped: 0, outOfOrderDropped: 0, sourceFormat: 'tp-rec-v1', truncated: false },
    strategy: createReplayStrategy('dual-leg', dualParams),
    execution: { ...DEFAULT_EXECUTION_PARAMS, latencyMs: 60, slippageBps: 0, takerFeeBps: 0 },
    strategyParams: dualParams,
  });
  const dualPos2 = dualReport.trades.find(t => t.id === 2)!;
  assert.ok(dualPos2, '仓位 #2 必须成功开仓并平仓');
  assert.equal(dualPos2.exitReason, 'stop-loss');
  assert.equal(dualPos2.closeTs, baseTs + 280, '仓位 #1 在途平仓期间不得饿死仓位 #2 的止损（须于 t+280 结清）');
  assert.equal(Number(dualPos2.legA.closePrice), 105.1);

  // 2) native-spread: 2 batches open; pos #1 triggers stop-loss at t=200 (pending until t=260),
  //    pos #2 triggers stop-loss at t=220 and MUST close at t=280 without being starved by pos #1.
  const nsEvents: ReplayEvent[] = [
    // t=0: binance ask 100.0, okx bid 101.0 (openSpread = +100 bps >= 50) -> open pos #1 (fills at t=60)
    { type: 'quote', venue: 'binance', symbol: 'BTCUSDT', sourceTs: baseTs, recvTs: baseTs, seq: 1, bid: '99.9', ask: '100.0' },
    { type: 'quote', venue: 'okx', symbol: 'BTCUSDT', sourceTs: baseTs, recvTs: baseTs, seq: 1, bid: '101.0', ask: '101.1' },
    // t=100: binance ask 100.0, okx bid 103.0 (openSpread = +300 bps) -> open pos #2 (fills at t=160)
    { type: 'quote', venue: 'binance', symbol: 'BTCUSDT', sourceTs: baseTs + 100, recvTs: baseTs + 100, seq: 2, bid: '99.9', ask: '100.0' },
    { type: 'quote', venue: 'okx', symbol: 'BTCUSDT', sourceTs: baseTs + 100, recvTs: baseTs + 100, seq: 2, bid: '103.0', ask: '103.1' },
    // t=160: settle pos #2
    { type: 'quote', venue: 'binance', symbol: 'BTCUSDT', sourceTs: baseTs + 160, recvTs: baseTs + 160, seq: 3, bid: '99.9', ask: '100.0' },
    { type: 'quote', venue: 'okx', symbol: 'BTCUSDT', sourceTs: baseTs + 160, recvTs: baseTs + 160, seq: 3, bid: '103.0', ask: '103.1' },
    // t=200: okx jumps to 102.4/102.5 -> pos #1 (short okx @ 101.0, buy back @ 102.5 -> -79 bps <= -50 bps) hits stop-loss (pending until t=260), pos #2 still profitable
    { type: 'quote', venue: 'binance', symbol: 'BTCUSDT', sourceTs: baseTs + 200, recvTs: baseTs + 200, seq: 4, bid: '99.9', ask: '100.0' },
    { type: 'quote', venue: 'okx', symbol: 'BTCUSDT', sourceTs: baseTs + 200, recvTs: baseTs + 200, seq: 4, bid: '102.4', ask: '102.5' },
    // t=220: okx jumps to 104.5/104.6 -> pos #2 (short okx @ 103.0, buy back @ 104.6 -> -84 bps <= -50 bps) hits stop-loss (MUST settle at t=280)
    { type: 'quote', venue: 'binance', symbol: 'BTCUSDT', sourceTs: baseTs + 220, recvTs: baseTs + 220, seq: 5, bid: '99.9', ask: '100.0' },
    { type: 'quote', venue: 'okx', symbol: 'BTCUSDT', sourceTs: baseTs + 220, recvTs: baseTs + 220, seq: 5, bid: '104.5', ask: '104.6' },
    // t=260 & t=280: settle both pending closes before spike
    { type: 'quote', venue: 'binance', symbol: 'BTCUSDT', sourceTs: baseTs + 260, recvTs: baseTs + 260, seq: 6, bid: '99.9', ask: '100.0' },
    { type: 'quote', venue: 'okx', symbol: 'BTCUSDT', sourceTs: baseTs + 260, recvTs: baseTs + 260, seq: 6, bid: '104.5', ask: '104.6' },
    { type: 'quote', venue: 'binance', symbol: 'BTCUSDT', sourceTs: baseTs + 280, recvTs: baseTs + 280, seq: 7, bid: '99.9', ask: '100.0' },
    { type: 'quote', venue: 'okx', symbol: 'BTCUSDT', sourceTs: baseTs + 280, recvTs: baseTs + 280, seq: 7, bid: '104.5', ask: '104.6' },
    // t=300: adverse spike
    { type: 'quote', venue: 'binance', symbol: 'BTCUSDT', sourceTs: baseTs + 300, recvTs: baseTs + 300, seq: 8, bid: '99.9', ask: '100.0' },
    { type: 'quote', venue: 'okx', symbol: 'BTCUSDT', sourceTs: baseTs + 300, recvTs: baseTs + 300, seq: 8, bid: '115.0', ask: '115.1' },
    { type: 'quote', venue: 'binance', symbol: 'BTCUSDT', sourceTs: baseTs + 400, recvTs: baseTs + 400, seq: 9, bid: '99.9', ask: '100.0' },
    { type: 'quote', venue: 'okx', symbol: 'BTCUSDT', sourceTs: baseTs + 400, recvTs: baseTs + 400, seq: 9, bid: '115.0', ask: '115.1' },
  ];
  const nsParams: NativeSpreadStrategyParams = {
    symbol: 'BTCUSDT',
    longVenue: 'binance',
    shortVenue: 'okx',
    openSpreadBps: 50,
    closeSpreadBps: 5,
    stopLossBps: 50,
    orderNotionalUsd: 1_000,
    maxPositionNotionalUsd: 2_500,
    hedgeDelayMs: 0,
    minHoldMs: 0,
    cooldownMs: 0,
    sustainedMs: 0,
    maxBatches: 2,
  };
  const nsReport = await runReplaySimulation({
    dataset: { meta, events: nsEvents, malformedLines: 0, duplicateDropped: 0, outOfOrderDropped: 0, sourceFormat: 'tp-rec-v1', truncated: false },
    strategy: createReplayStrategy('native-spread', nsParams),
    execution: { ...DEFAULT_EXECUTION_PARAMS, latencyMs: 60, slippageBps: 0, takerFeeBps: 0 },
    strategyParams: nsParams,
  });
  const nsPos2 = nsReport.trades.find(t => t.id === 2)!;
  assert.ok(nsPos2, 'native-spread 仓位 #2 必须开平仓');
  assert.equal(nsPos2.exitReason, 'stop-loss');
  assert.equal(nsPos2.closeTs, baseTs + 280, 'native-spread 仓位 #2 止损须于 t+280 结清而非被仓位 #1 饿死');
  assert.equal(Number(nsPos2.legB.closePrice), 104.6);
});

test('P1-29/P1-30 带外部 seq 多次重启续录不丢帧，且按 (venue,symbol,streamType) 独立水位', () => {
  const dir = makeTempDir('tp-replay-seq-stream-');
  try {
    const recDir = join(dir, 'recordings');
    const baseTs = 1_765_000_000_000;

    // P1-29: 外部 seq=10 -> 重启 -> 连续 seq=11,12(重复12拒收),13 -> 第二次重启 -> seq=14
    const r1 = createBoundedRecorder({
      dir: recDir,
      fileName: 'ext-seq.jsonl',
      meta: { datasetId: 'ext-seq', title: 'External Seq Resume', createdAt: baseTs, instruments: sampleMeta().instruments },
      now: () => baseTs,
    });
    assert.equal(r1.record({ type: 'quote', venue: 'binance', symbol: 'BZUSDT', sourceTs: baseTs, recvTs: baseTs, seq: 10, bid: '74.10', ask: '74.12' }), true);
    assert.equal(r1.close(), true);

    const r2 = createBoundedRecorder({
      dir: recDir,
      fileName: 'ext-seq.jsonl',
      meta: { datasetId: 'ext-seq', title: 'External Seq Resume', createdAt: baseTs, instruments: sampleMeta().instruments },
      now: () => baseTs + 1_000,
    });
    assert.equal(r2.record({ type: 'quote', venue: 'binance', symbol: 'BZUSDT', sourceTs: baseTs + 1_000, recvTs: baseTs + 1_000, seq: 11, bid: '74.11', ask: '74.13' }), true, '重启后连续外部 seq=11 不得被 gap 吞掉');
    assert.equal(r2.record({ type: 'quote', venue: 'binance', symbol: 'BZUSDT', sourceTs: baseTs + 2_000, recvTs: baseTs + 2_000, seq: 12, bid: '74.12', ask: '74.14' }), true, '重启后连续外部 seq=12 不得丢帧');
    assert.equal(r2.record({ type: 'quote', venue: 'binance', symbol: 'BZUSDT', sourceTs: baseTs + 2_100, recvTs: baseTs + 2_100, seq: 12, bid: '74.12', ask: '74.14' }), false, '重复外部 seq=12 仍须拒收');
    assert.equal(r2.record({ type: 'quote', venue: 'binance', symbol: 'BZUSDT', sourceTs: baseTs + 3_000, recvTs: baseTs + 3_000, seq: 13, bid: '74.13', ask: '74.15' }), true);
    assert.equal(r2.close(), true);

    const r3 = createBoundedRecorder({
      dir: recDir,
      fileName: 'ext-seq.jsonl',
      meta: { datasetId: 'ext-seq', title: 'External Seq Resume', createdAt: baseTs, instruments: sampleMeta().instruments },
      now: () => baseTs + 4_000,
    });
    assert.equal(r3.record({ type: 'quote', venue: 'binance', symbol: 'BZUSDT', sourceTs: baseTs + 4_000, recvTs: baseTs + 4_000, seq: 14, bid: '74.14', ask: '74.16' }), true, '二次重启后连续外部 seq=14 仍不得丢帧');
    assert.equal(r3.close(), true);

    const parsedSeq = parseRecordingBuffer(readFileSync(join(recDir, 'ext-seq.jsonl')));
    assert.equal(parsedSeq.malformedLines, 0);
    assert.equal(parsedSeq.duplicateDropped, 0);
    assert.equal(parsedSeq.outOfOrderDropped, 0);
    const quotes = parsedSeq.events.filter(e => e.type === 'quote');
    const gaps = parsedSeq.events.filter(e => e.type === 'gap');
    assert.equal(gaps.length, 2, '两次重启须保留两条 restart_resume gap');
    assert.deepEqual(quotes.map(q => q.bid), ['74.1', '74.11', '74.12', '74.13', '74.14']);

    // P1-30: 录制器与解析器按 (venue,symbol,streamType) 独立维护水位，mark/funding 不得误杀稍晚抵达的 quote/depth
    const rStream = createBoundedRecorder({
      dir: recDir,
      fileName: 'multi-stream.jsonl',
      meta: { datasetId: 'multi-stream', title: 'Multi Stream Watermarks', createdAt: baseTs, instruments: sampleMeta().instruments },
      now: () => baseTs + 500,
    });
    assert.equal(rStream.record({ type: 'mark', venue: 'binance', symbol: 'BZUSDT', sourceTs: baseTs + 100, recvTs: baseTs + 110, seq: 1, markPrice: '74.11' }), true);
    assert.equal(rStream.record({ type: 'funding', venue: 'binance', symbol: 'BZUSDT', sourceTs: baseTs + 200, recvTs: baseTs + 210, seq: 1, rate: '0.0001', intervalHours: 8 }), true);
    assert.equal(rStream.record({ type: 'quote', venue: 'binance', symbol: 'BZUSDT', sourceTs: baseTs + 80, recvTs: baseTs + 220, seq: 10, bid: '74.10', ask: '74.12' }), true, 'mark/funding 之后到来的 quote（sourceTs 更小）不得被误丢');
    assert.equal(rStream.record({ type: 'depth', venue: 'binance', symbol: 'BZUSDT', sourceTs: baseTs + 85, recvTs: baseTs + 230, seq: 11, bids: [{ price: '74.10', qty: '5' }], asks: [{ price: '74.12', qty: '5' }] }), true);
    assert.equal(rStream.record({ type: 'quote', venue: 'binance', symbol: 'BZUSDT', sourceTs: baseTs + 70, recvTs: baseTs + 240, seq: 12, bid: '74.09', ask: '74.11' }), false, '同 book 流内 sourceTs 回退仍须拦截');
    assert.equal(rStream.record({ type: 'mark', venue: 'binance', symbol: 'BZUSDT', sourceTs: baseTs + 90, recvTs: baseTs + 250, seq: 2, markPrice: '74.10' }), false, '同 mark 流内 sourceTs 回退仍须拦截');
    assert.equal(rStream.close(), true);
    assert.equal(rStream.stats().droppedOutOfOrder, 2);

    const parsedStream = parseRecordingBuffer(readFileSync(join(recDir, 'multi-stream.jsonl')));
    assert.equal(parsedStream.malformedLines, 0);
    assert.equal(parsedStream.duplicateDropped, 0);
    assert.equal(parsedStream.outOfOrderDropped, 0);
    assert.deepEqual(parsedStream.events.map(e => e.type), ['mark', 'funding', 'quote', 'depth']);

    // 直接测试 parseRecordingText 独立水位（含跨流不丢帧 + 同流回退拒收）
    const directText = [
      JSON.stringify(sampleMeta('direct-stream')),
      JSON.stringify({ type: 'mark', venue: 'binance', symbol: 'BZUSDT', sourceTs: baseTs + 100, recvTs: baseTs + 105, seq: 1, markPrice: '74.11' }),
      JSON.stringify({ type: 'funding', venue: 'binance', symbol: 'BZUSDT', sourceTs: baseTs + 150, recvTs: baseTs + 155, seq: 2, rate: '0.0001', intervalHours: 8 }),
      JSON.stringify({ type: 'quote', venue: 'binance', symbol: 'BZUSDT', sourceTs: baseTs + 85, recvTs: baseTs + 160, seq: 3, bid: '74.10', ask: '74.12' }),
      JSON.stringify({ type: 'depth', venue: 'binance', symbol: 'BZUSDT', sourceTs: baseTs + 90, recvTs: baseTs + 165, seq: 4, bids: [{ price: '74.10', qty: '5' }], asks: [{ price: '74.12', qty: '5' }] }),
      JSON.stringify({ type: 'quote', venue: 'binance', symbol: 'BZUSDT', sourceTs: baseTs + 80, recvTs: baseTs + 170, seq: 5, bid: '74.09', ask: '74.11' }), // 同流回退 -> 拒收
    ].join('\n');
    const parsedDirect = parseRecordingText(directText);
    assert.equal(parsedDirect.outOfOrderDropped, 1);
    assert.equal(parsedDirect.duplicateDropped, 0);
    assert.equal(parsedDirect.events.length, 4);
  } finally {
    removeTempDir(dir);
  }
});

test('有界录制器异步 gzip 背压合并、非阻塞落盘与停服 closeAsync 安全排空', async () => {
  const dir = makeTempDir('tp-replay-async-gzip-');
  try {
    const recDir = join(dir, 'recordings');
    const baseTs = 1_766_000_000_000;
    const rec = createBoundedRecorder({
      dir: recDir,
      fileName: 'async-session.jsonl.gz',
      meta: { datasetId: 'async', title: 'Async Gzip', createdAt: baseTs, instruments: sampleMeta().instruments },
      maxFileBytes: 16 * 1024 * 1024,
      maxTotalBytes: 32 * 1024 * 1024,
    });
    for (let i = 0; i < 6_000; i++) {
      assert.equal(rec.record({
        type: 'quote',
        venue: 'binance',
        symbol: 'BZUSDT',
        sourceTs: baseTs + i,
        recvTs: baseTs + i + 1,
        bid: (74 + (i % 50) * 0.01).toFixed(2),
        ask: (74.02 + (i % 50) * 0.01).toFixed(2),
      }), true);
    }
    // 连续触发 flush 应合并到单槽背压队列且立即返回，期间追加的事件也会被合并落盘
    assert.equal(rec.flush(), true);
    assert.equal(rec.flush(), true);
    assert.equal(rec.record({
      type: 'quote',
      venue: 'binance',
      symbol: 'BZUSDT',
      sourceTs: baseTs + 6_000,
      recvTs: baseTs + 6_001,
      bid: '75.00',
      ask: '75.02',
    }), true);
    assert.equal(rec.flush(), true);
    assert.equal(await rec.closeAsync(), true);
    // 关闭后拒绝新写入
    assert.equal(rec.record({
      type: 'quote',
      venue: 'binance',
      symbol: 'BZUSDT',
      sourceTs: baseTs + 6_001,
      recvTs: baseTs + 6_002,
      bid: '75.10',
      ask: '75.12',
    }), false);
    const parsed = parseRecordingBuffer(readFileSync(join(recDir, 'async-session.jsonl.gz')));
    assert.equal(parsed.malformedLines, 0);
    assert.equal(parsed.events.length, 6_001, '背压合并与 closeAsync 停服排空不得丢弃任何已录制事件');
    const lastEv = parsed.events[parsed.events.length - 1]!;
    assert.equal(lastEv.type === 'quote' ? lastEv.bid : null, '75');
  } finally {
    removeTempDir(dir);
  }
});

test('#90 P1-9：同步 close() 与在途异步 gzip 落盘竞态不丢尾部事件，且配额降级后在途异步写入绝不落盘', async () => {
  const dir = makeTempDir('tp-replay-p19-race-');
  try {
    const recDir = join(dir, 'recordings');
    const baseTs = 1_766_100_000_000;

    // 1) 多轮交错时序（立即 close / setImmediate 延迟 1..4 拍后 close）：在途异步 gzip 落盘绝不覆写同步 close() 终版
    for (let delayTicks = 0; delayTicks <= 4; delayTicks++) {
      const fileName = `race-close-${delayTicks}.jsonl.gz`;
      const rec = createBoundedRecorder({
        dir: recDir,
        fileName,
        meta: { datasetId: `race-${delayTicks}`, title: 'Sync Close Race', createdAt: baseTs, instruments: sampleMeta().instruments },
        maxFileBytes: 16 * 1024 * 1024,
        maxTotalBytes: 64 * 1024 * 1024,
      });
      for (let i = 0; i < 1_500; i++) {
        assert.equal(rec.record({
          type: 'quote',
          venue: 'binance',
          symbol: 'BZUSDT',
          sourceTs: baseTs + i,
          recvTs: baseTs + i,
          bid: (74 + (i % 40) * 0.01).toFixed(2),
          ask: (74.02 + (i % 40) * 0.01).toFixed(2),
        }), true);
      }
      assert.equal(rec.flush(), true); // 启动在途异步 gzip 落盘（targetCount = 1501 含 meta）
      for (let t = 0; t < delayTicks; t++) {
        await new Promise(resolve => setImmediate(resolve));
      }
      // 主线程同步追加 5 条尾部事件并立刻同步 close()
      for (let k = 0; k < 5; k++) {
        assert.equal(rec.record({
          type: 'quote',
          venue: 'binance',
          symbol: 'BZUSDT',
          sourceTs: baseTs + 2_000 + k,
          recvTs: baseTs + 2_000 + k,
          bid: (88 + k * 0.01).toFixed(2),
          ask: (88.02 + k * 0.01).toFixed(2),
        }), true);
      }
      assert.equal(rec.close(), true);
      assert.equal(await rec.drain(), true);

      const parsed = parseRecordingBuffer(readFileSync(join(recDir, fileName)));
      assert.equal(parsed.malformedLines, 0);
      assert.equal(parsed.events.length, 1_505, `delayTicks=${delayTicks}: 同步 close() 终版不得被在途旧 flush 覆写丢数据`);
      const last = parsed.events[parsed.events.length - 1]!;
      assert.equal(last.type === 'quote' ? last.bid : null, '88.04');
    }

    // 2) 配额降级后在途异步写入绝不落盘或篡改 fileBytes：
    //    先录 2 条小事件启动异步 flush（此时未超 1024B，committedLineCount=0），再写大文件超过 maxTotalBytes 触发同步 close() 降级
    const degradeDir = makeTempDir('tp-replay-p19-degrade-');
    try {
      const degRecDir = join(degradeDir, 'recordings');
      const recDeg = createBoundedRecorder({
        dir: degRecDir,
        fileName: 'race-degrade.jsonl',
        meta: { datasetId: 'deg', title: 'Degrade Race', createdAt: baseTs, instruments: [] },
        maxFileBytes: 1_024,
        maxTotalBytes: 1_024,
      });
      assert.equal(recDeg.record({ type: 'quote', venue: 'binance', symbol: 'BZUSDT', sourceTs: baseTs + 1, recvTs: baseTs + 1, bid: '74.10', ask: '74.12' }), true);
      assert.equal(recDeg.record({ type: 'quote', venue: 'binance', symbol: 'BZUSDT', sourceTs: baseTs + 2, recvTs: baseTs + 2, bid: '74.20', ask: '74.22' }), true);
      assert.equal(recDeg.flush(), true); // 启动在途异步写（targetCount = 3，未超 1024B）
      // 模拟目录中瞬间出现另一个已占满总配额的旧录制文件，随后同步 close() -> flushSync() 命中目录配额降级（committedLineCount 保持 0）
      writeFileSync(join(degRecDir, 'existing.jsonl'), Buffer.alloc(1_024, 0x61));
      assert.equal(recDeg.close(), false, '总配额超限时同步 close() 应降级返回 false');
      assert.ok(recDeg.stats().degradedReason !== null);
      // 删掉占位文件后让在途异步 flush 恢复运行：因 degradedReason !== null，绝不可把先前 2 条落盘或改写 fileBytes
      rmSync(join(degRecDir, 'existing.jsonl'), { force: true });
      await recDeg.drain();
      assert.ok(recDeg.stats().degradedReason !== null);
      assert.equal(recDeg.stats().fileBytes, 0, '降级后在途异步 flush 不得篡改 fileBytes');
      assert.equal(existsSync(join(degRecDir, 'race-degrade.jsonl')), false, '降级后在途异步 flush 不得把部分录制文件落盘');
    } finally {
      removeTempDir(degradeDir);
    }
  } finally {
    removeTempDir(dir);
  }
});

const replayStart = 1_765_000_000_000;
function replayQuote(venue: string, ms: number, bid = '99', ask = '100', qty = '10'): ReplayEvent {
  return { type: 'quote', venue, symbol: 'BTCUSDT', seq: ms + 1, sourceTs: replayStart + ms, recvTs: replayStart + ms, bid, ask, bidQty: qty, askQty: qty };
}
function delayedReplay(aMs: number, bMs: number, tail: ReplayEvent[], close = false, maxEvents?: number) {
  const params: NativeSpreadStrategyParams = {
    symbol: 'BTCUSDT', longVenue: 'binance', shortVenue: 'okx', openSpreadBps: 50, closeSpreadBps: 10,
    stopLossBps: 0, orderNotionalUsd: 100, maxPositionNotionalUsd: 200, hedgeDelayMs: 0,
    minHoldMs: 0, cooldownMs: 0, sustainedMs: 0, maxBatches: 1,
  };
  const meta = sampleMeta();
  meta.instruments = ['binance', 'okx'].map(venue => ({ ...meta.instruments[0]!, venue, symbol: 'BTCUSDT' }));
  const events = [replayQuote('binance', 0), replayQuote('okx', 0, '100', '101'), ...tail];
  return runReplaySimulation({
    dataset: { meta, events, malformedLines: 0, duplicateDropped: 0, outOfOrderDropped: 0, sourceFormat: 'tp-rec-v1', truncated: false },
    execution: { ...DEFAULT_EXECUTION_PARAMS, initialCapitalUsd: 1000, maxQuoteAgeMs: 500, takerFeeBps: 10, makerFeeBps: 2, slippageBps: 0 },
    limits: { maxEvents }, strategyParams: params,
    strategy: {
      id: 'native-spread',
      onEvent(event, ctx) {
        if (event === events[1]) return {
          kind: 'open', direction: 'long-spread',
          legA: { venue: 'binance', symbol: params.symbol, side: 'buy', maker: false, delayMs: close ? 0 : aMs },
          legB: { venue: 'okx', symbol: params.symbol, side: 'sell', maker: false, delayMs: close ? 0 : bMs },
          entrySpread: 0, orderNotionalUsd: 100, equalQty: true, batches: 1,
        };
        if (close && ctx.positions[0]) return {
          kind: 'close', positionId: ctx.positions[0].id, legADelayMs: aMs, legBDelayMs: bMs,
          legAMaker: true, legBMaker: true, exitSpread: 0, exitReason: 'regression',
        };
        return null;
      },
    },
  });
}

test('#254 开仓 A/B 任一腿已成交，另一腿缺价、过期、深度不足或流末取消时逐腿计费', async () => {
  for (const firstA of [true, false]) for (const reason of ['missing_quote', 'stale_quote', 'insufficient_depth', 'end_of_stream']) {
    const early = firstA ? 'binance' : 'okx';
    const late = firstA ? 'okx' : 'binance';
    const delay = reason === 'stale_quote' ? 501 : 500;
    const tail: ReplayEvent[] = [];
    if (reason === 'missing_quote') tail.push({ type: 'gap', venue: late, symbol: 'BTCUSDT', seq: 201, sourceTs: replayStart + 200, recvTs: replayStart + 200, reason: 'book_unavailable' });
    if (reason === 'insufficient_depth') tail.push(replayQuote(late, 200, '99', '100', '0.1'));
    if (reason !== 'end_of_stream') tail.push(replayQuote(early, 600, '102', '103'));
    const report = await delayedReplay(firstA ? 0 : delay, firstA ? delay : 0, tail);
    assert.equal(report.stats.rejectionsByReason[reason], 1, reason);
    assert.equal(report.stats.tradeCount, 1);
    const [trade] = report.trades;
    assert.deepEqual(trade!.partialFill, { phase: 'open', filledLeg: firstA ? 'legA' : 'legB', filledAt: replayStart });
    assert.equal(trade![firstA ? 'legA' : 'legB'].qty, '1');
    assert.equal(trade![firstA ? 'legB' : 'legA'].qty, '0');
    assert.deepEqual(trade![firstA ? 'legB' : 'legA'], {
      venue: late, symbol: 'BTCUSDT', side: firstA ? 'sell' : 'buy', qty: '0', openPrice: '', closePrice: '',
    });
    assert.equal(trade!.exitSpread, null);
    assert.equal(trade!.notionalUsd, 100);
    const price = reason === 'end_of_stream' ? (firstA ? 99 : 101) : (firstA ? 102 : 103);
    assert.equal(report.stats.feeUsd, (100 + price) / 1000);
    assert.equal(trade!.grossPnlUsd, firstA ? price - 100 : 100 - price);
    assert.ok(report.equityCurve.some(p => p.ts === replayStart && p.equityUsd === 998.9 && p.realizedPnlUsd === -0.1));
    assert.equal(report.equityCurve.at(-1)?.equityUsd, 1000 + trade!.netPnlUsd);
    assert.match(formatReplayReportCsv(report), /end-of-stream,open,leg[AB],1765000000000/);
  }
});

test('#254 部分平仓锁定已平腿价格和 Maker 费，后续重复意向及期末仅处理残腿', async () => {
  for (const firstA of [true, false]) {
    const late = firstA ? 'okx' : 'binance';
    const report = await delayedReplay(firstA ? 0 : 300, firstA ? 300 : 0, [
      replayQuote('binance', 50, '102', '103'),
      { type: 'gap', venue: late, symbol: 'BTCUSDT', seq: 101, sourceTs: replayStart + 100, recvTs: replayStart + 100, reason: 'book_unavailable' },
      replayQuote('binance', 400, '89', '90'), replayQuote('okx', 410, '110', '111'),
    ], true);
    assert.equal(report.stats.tradeCount, 1);
    const trade = report.trades[0]!;
    assert.deepEqual(trade.partialFill, { phase: 'close', filledLeg: firstA ? 'legA' : 'legB', filledAt: replayStart + 50 });
    assert.equal(Number(trade.legA.closePrice), firstA ? 102 : 89);
    assert.equal(Number(trade.legB.closePrice), firstA ? 111 : 101);
    assert.equal(report.stats.grossPnlUsd, firstA ? -9 : -12);
    assert.equal(report.stats.feeUsd, firstA ? 0.3314 : 0.3092);
    assert.equal(report.equityCurve.at(-1)?.unrealizedPnlUsd, 0);
    assert.equal(report.equityCurve.at(-1)?.equityUsd, 1000 + trade.netPnlUsd);
  }
});

test('#255 终帧、截断、报价年龄边界和尾部 gap 均不允许区间外成交或权益逆序', async () => {
  const gap: ReplayEvent = { type: 'gap', venue: 'okx', symbol: 'BTCUSDT', seq: 501, sourceTs: replayStart + 500, recvTs: replayStart + 500, reason: 'book_unavailable' };
  for (const report of [await delayedReplay(1, 1, []), await delayedReplay(10, 20, []), await delayedReplay(5, 500, [gap], false, 2)]) {
    assert.equal(report.stats.tradeCount, 0);
    assert.equal(report.stats.feeUsd, 0);
    assert.equal(report.stats.endTs, replayStart);
    assert.equal(report.stats.rejectionsByReason.end_of_stream, 1);
    assert.ok(report.equityCurve.every(p => p.ts === replayStart));
  }
  for (const tail of [[gap], [replayQuote('binance', 500)]]) {
    const report = await delayedReplay(50, 500, tail);
    const trade = report.trades[0]!;
    assert.equal(trade.openTs, replayStart + (tail[0] === gap ? 50 : 500));
    assert.equal(trade.closeTs, report.stats.endTs);
    assert.equal(trade.holdMs, trade.closeTs - trade.openTs);
    assert.ok(report.equityCurve.every((p, i, arr) => p.ts <= report.stats.endTs! && (!i || arr[i - 1]!.ts <= p.ts)));
  }
});

test('#254 倒挂的末帧不能替代最近有效盘口或更改已平腿的价格', async () => {
  const crossed = replayQuote('binance', 100, '1000', '90');
  for (const close of [true, false]) {
    const report = close
      ? await delayedReplay(500, 0, [replayQuote('okx', 10, '97', '98'), crossed], true)
      : await delayedReplay(0, 500, [crossed]);
    const trade = report.trades[0]!;
    assert.equal(Number(trade.legA.closePrice), 99);
    assert.equal(trade.legB.closePrice, close ? '98.000000' : '');
    assert.equal(trade.grossPnlUsd, close ? 1 : -1);
    assert.equal(trade.feeUsd, close ? 0.3186 : 0.199);
    assert.equal(report.equityCurve.at(-1)?.equityUsd, 1000 + trade.netPnlUsd);
    assert.ok(report.equityCurve.every(p => p.equityUsd < 1001));
  }
});
