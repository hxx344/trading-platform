// Comprehensive tests for unified recording format (tp-rec-v1), bounded recorder,
// deterministic replay engine, dual-leg & native-spread strategies, sandboxed datasets,
// SQLite store, session-only HTTP routes, CSV export safety, CLI, and web model.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import { test } from 'node:test';
import { createExecutorServer } from '../src/http.ts';
import { registerModuleHttp } from '../src/module-routes.ts';
import { createReadTokens } from '../src/read-token.ts';
import { getBuiltinDataset } from '../src/replay/builtins.ts';
import { listReplayDatasets, loadReplayDataset, recordingsDirOf } from '../src/replay/datasets.ts';
import { runReplaySimulation } from '../src/replay/engine.ts';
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
} from '../web/src/replay-model.ts';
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

  // Lossless adapters for legacy DEX sample rows and tick array rows
  const dexSampleText = [
    JSON.stringify({
      format: 2,
      symbol: 'var:AAPL|rh:AAPL',
      t: baseTs,
      a: { bid: '220.1', ask: '220.2', mark: '220.15', at: baseTs + 10 },
      b: { bid: '220.0', ask: '220.1', mark: '220.05', at: baseTs + 12 },
    }),
  ].join('\n');
  const parsedDexSample = parseRecordingText(dexSampleText);
  assert.equal(parsedDexSample.sourceFormat, 'dex-sample');
  assert.equal(parsedDexSample.events.length, 4, '应拆出两腿各 1 条 quote + 1 条 mark');

  const dexTickText = [
    JSON.stringify([baseTs + 10, '96000.1', '96000.5', '1.2', '0.8', baseTs]),
    JSON.stringify([baseTs + 20, '96001.0', '96001.5', '1.0', '1.1', baseTs + 15]),
  ].join('\n');
  const parsedDexTick = parseRecordingText(dexTickText, { fallbackLeg: { venue: 'binance', symbol: 'BTCUSDT' } });
  assert.equal(parsedDexTick.sourceFormat, 'dex-tick');
  assert.equal(parsedDexTick.events.length, 2);
  assert.equal(parsedDexTick.events[0]!.sourceTs, baseTs);
  assert.equal(parsedDexTick.events[0]!.recvTs, baseTs + 10);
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
  const dataset = { meta, events, malformedLines: 0, duplicateDropped: 0, outOfOrderDropped: 0, sourceFormat: 'tp-rec-v1' as const };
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
  assert.equal(report.stats.tradeCount, 0);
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
