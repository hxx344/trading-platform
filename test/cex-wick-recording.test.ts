import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createDirectRecordingSink, WickShadowRecorder } from '../src/cex-wick/recorder.ts';
import {
  WICK_REC_SEGMENT_ZSTD_LEVEL,
  WICK_REC_STREAM_BINANCE_BOOK,
  WICK_REC_STREAM_BITGET_BOOK,
  WICK_REC_STREAM_BITGET_TRADE,
  WICK_REC_STREAM_GATE_BOOK,
  WICK_REC_STREAM_GATE_TRADE,
  decodeWickRecChunk,
  encodeWickRecChunk,
  type WickRecLeg,
} from '../src/cex-wick/recording-codec.ts';
import {
  createWickRecordingWriter,
  openWickRecordingStore,
  parseWickRecordingExportQuery,
  queryWickRecordingExport,
  queryWickRecordingSessions,
  queryWickRecordingSummary,
  recordingDbPath,
} from '../src/cex-wick/recording-store.ts';
import { DEFAULT_WICK_CONFIG, venueSymbolKey, type UniverseSnapshot } from '../src/cex-wick/types.ts';

const tempDir = () => mkdtempSync(join(tmpdir(), 'tp-cex-wick-rec-'));
const cleanDir = (dir: string) => { try { rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ } };

test('5-stream columnar zstd codec round-trips Binance + Gate + Bitget books and trades cleanly', () => {
  const legs: WickRecLeg[] = [
    {
      stream: WICK_REC_STREAM_BINANCE_BOOK,
      symId: 1,
      rows: [
        { k: 1_000_000, srcMs: 1_000, bid: '100.1', ask: '100.2', bidQty: '12.5', askQty: '8.3' },
        { k: 1_001_000, srcMs: 1_001, bid: null, ask: null, bidQty: null, askQty: null },
      ],
    },
    {
      stream: WICK_REC_STREAM_GATE_BOOK,
      symId: 1,
      rows: [
        { k: 1_000_500, srcMs: 1_000, bid: '99.4', ask: '99.5', bidQty: '5', askQty: '7' },
      ],
    },
    {
      stream: WICK_REC_STREAM_BITGET_BOOK,
      symId: 1,
      rows: [
        { k: 1_000_600, srcMs: 1_000, bid: '99.3', ask: '99.45', bidQty: '9', askQty: '4' },
      ],
    },
    {
      stream: WICK_REC_STREAM_GATE_TRADE,
      symId: 1,
      rows: [
        { k: 1_000_700, tradeMs: 1_000, aggTradeId: 900_001, price: '99.1', qty: '3.25', isBuyerMaker: true },
      ],
    },
    {
      stream: WICK_REC_STREAM_BITGET_TRADE,
      symId: 1,
      rows: [
        { k: 1_000_800, tradeMs: 1_000, aggTradeId: null, price: '99.05', qty: '6.5', isBuyerMaker: false },
      ],
    },
  ];

  const compressed = encodeWickRecChunk(legs, WICK_REC_SEGMENT_ZSTD_LEVEL);
  const decodedAll = decodeWickRecChunk(compressed);
  assert.equal(decodedAll.length, 5);
  assert.deepEqual(decodedAll, legs);

  const onlyBgTrade = decodeWickRecChunk(compressed, { stream: WICK_REC_STREAM_BITGET_TRADE, symId: 1 });
  assert.equal(onlyBgTrade.length, 1);
  assert.equal(onlyBgTrade[0]!.rows.length, 1);
  assert.equal((onlyBgTrade[0]!.rows[0] as { price: string }).price, '99.05');
});

test('WickShadowRecorder persists multi-venue books, trades, universe PK, shadow delay events, and isolated gaps', async () => {
  const dir = tempDir();
  const dbFile = recordingDbPath(dir);
  let clock = 1_700_000_000_000;
  const recorder = new WickShadowRecorder({
    dbFile,
    sinkFactory: retentionMs => createDirectRecordingSink(dbFile, { retentionMs, now: () => clock }),
    now: () => clock,
  });

  try {
    recorder.syncConfigMeta({ shadowRecordingEnabled: true, shadowRecordingRetentionDays: 7 });
    await recorder.startSession({
      sessionId: 'cw-s-1',
      reason: 'test_shadow',
      configRevision: 1,
      config: DEFAULT_WICK_CONFIG,
      at: clock,
    });
    assert.equal(recorder.isActive(), true);

    recorder.syncSymbols([venueSymbolKey('gate', 'WIFUSDT'), venueSymbolKey('bitget', 'WIFUSDT')]);

    // Universe scan with same symbol on both Gate and Bitget
    const scanSnap: UniverseSnapshot = {
      scannedAt: clock,
      active: [
        {
          venue: 'gate',
          venueKey: venueSymbolKey('gate', 'WIFUSDT'),
          symbol: 'WIFUSDT',
          baseAsset: 'WIF',
          tier: 'A',
          score: 90,
          catchVol24hUsd: 5_000_000,
          binanceVol24hUsd: 50_000_000,
          catchDepth50BpsUsd: 50_000,
          binanceDepth50BpsUsd: 200_000,
          binanceSlipBps: 3,
          catchMid: '2.000',
          binanceMid: '2.000',
          liveBasisBps: 0,
          emaBasisBps: 0,
          catchFundingRatePct: 0.01,
          binanceFundingRatePct: 0.01,
          nextFundingTime: clock + 3_600_000,
          basisPaused: false,
          fundingPaused: false,
          momentumCoolingUntil: null,
          rules: {
            venue: 'gate',
            symbol: 'WIFUSDT',
            baseAsset: 'WIF',
            catchTickSize: '0.001',
            catchQtyStep: '1',
            catchMinQty: '1',
            catchMaxQty: '100000',
            catchMinNotional: '5',
            catchPercentUp: null,
            catchPercentDown: null,
            quantoMultiplier: '1',
            binanceTickSize: '0.001',
            binanceQtyStep: '1',
            binanceMinQty: '1',
            binanceMaxQty: '100000',
            binanceMaxMarketQty: '100000',
            binanceMinNotional: '5',
            commonQtyStep: '1',
          },
        },
        {
          venue: 'bitget',
          venueKey: venueSymbolKey('bitget', 'WIFUSDT'),
          symbol: 'WIFUSDT',
          baseAsset: 'WIF',
          tier: 'B',
          score: 80,
          catchVol24hUsd: 4_000_000,
          binanceVol24hUsd: 50_000_000,
          catchDepth50BpsUsd: 20_000,
          binanceDepth50BpsUsd: 200_000,
          binanceSlipBps: 3,
          catchMid: '2.001',
          binanceMid: '2.000',
          liveBasisBps: 5,
          emaBasisBps: 2,
          catchFundingRatePct: 0.01,
          binanceFundingRatePct: 0.01,
          nextFundingTime: clock + 3_600_000,
          basisPaused: false,
          fundingPaused: false,
          momentumCoolingUntil: null,
          rules: {
            venue: 'bitget',
            symbol: 'WIFUSDT',
            baseAsset: 'WIF',
            catchTickSize: '0.001',
            catchQtyStep: '1',
            catchMinQty: '1',
            catchMaxQty: '100000',
            catchMinNotional: '5',
            catchPercentUp: null,
            catchPercentDown: null,
            quantoMultiplier: null,
            binanceTickSize: '0.001',
            binanceQtyStep: '1',
            binanceMinQty: '1',
            binanceMaxQty: '100000',
            binanceMaxMarketQty: '100000',
            binanceMinNotional: '5',
            commonQtyStep: '1',
          },
        },
      ],
      excluded: [],
      l205BlockedSymbols: [],
      error: null,
    };
    recorder.recordUniverseScan(scanSnap);

    clock += 100;
    const binTick = {
      symbol: 'WIFUSDT',
      bid: '2.000',
      bidQty: '100',
      ask: '2.002',
      askQty: '100',
      mid: '2.001',
      spreadBps: 10,
      eventTime: clock,
      receivedAt: clock,
      monoAt: 1000,
    };
    recorder.recordBinanceBook(binTick);
    recorder.recordVenueBook(
      { venue: 'gate', symbol: 'WIFUSDT', bid: '1.999', bidQty: '50', ask: '2.001', askQty: '50', mid: '2.000', eventTime: clock, updateId: 1, receivedAt: clock, monoAt: 1000 },
      binTick,
      0,
    );
    recorder.recordVenueBook(
      { venue: 'bitget', symbol: 'WIFUSDT', bid: '2.000', bidQty: '40', ask: '2.002', askQty: '40', mid: '2.001', eventTime: clock, updateId: 1, receivedAt: clock, monoAt: 1000 },
      binTick,
      0,
    );
    recorder.recordVenueTrade(
      { venue: 'bitget', symbol: 'WIFUSDT', price: '1.985', qty: '25', isBuyerMaker: true, tradeId: '192837465019283746501', tradeSeq: 1, tradeTime: clock, receivedAt: clock, monoAt: 1000 },
      binTick,
      0,
    );
    recorder.recordVenueTrade(
      { venue: 'gate', symbol: 'WIFUSDT', price: '1.986', qty: '20', isBuyerMaker: true, tradeId: '123456', tradeSeq: 1, tradeTime: clock, receivedAt: clock, monoAt: 1000 },
      binTick,
      0,
    );

    // Gate WS outage marks ONLY gate gap; Bitget stays continuous until second point
    clock += 50;
    recorder.markOutage('gate', 'gate_ws_drop', clock);
    clock += 50;
    recorder.recordVenueTrade(
      { venue: 'gate', symbol: 'WIFUSDT', price: '1.990', qty: '10', isBuyerMaker: false, tradeId: '123457', tradeSeq: 2, tradeTime: clock, receivedAt: clock, monoAt: 1050 },
      binTick,
      0,
    );
    recorder.recordVenueTrade(
      { venue: 'bitget', symbol: 'WIFUSDT', price: '1.991', qty: '10', isBuyerMaker: false, tradeId: '192837465019283746502', tradeSeq: 2, tradeTime: clock, receivedAt: clock, monoAt: 1050 },
      binTick,
      0,
    );

    recorder.recordEvent({
      at: clock,
      venue: 'bitget',
      symbol: 'WIFUSDT',
      kind: 'shadow_hedge',
      side: 'sell',
      price: '1.995',
      qty: '25',
      triggerBinMid: '2.001',
      postDelayBinMid: '1.998',
      adverseSelectionBps: 15,
      hedgeDelayMs: 75,
    });

    recorder.flush(clock);
    await recorder.endSession('done', clock + 10);

    const summary = queryWickRecordingSummary(dbFile, 24, clock + 100);
    assert.equal(summary.exists, true);
    assert.equal(summary.counts.scans, 1);
    assert.ok(summary.counts.books >= 3);
    assert.ok(summary.counts.trades >= 4);
    assert.equal(summary.eventKinds.shadow_hedge, 1);
    assert.equal(summary.eventKinds.ws_outage, 1);

    const sessions = queryWickRecordingSessions(dbFile, 10);
    assert.equal(sessions.length, 1);
    assert.equal(sessions[0]!.sessionId, 'cw-s-1');

    const scanExport = queryWickRecordingExport(dbFile, { table: 'scans', limit: 10 });
    assert.equal(scanExport.items.length, 1);
    const firstScan = scanExport.items[0] as { items: { venue: string; symbol: string }[] };
    assert.equal(firstScan.items.length, 2);

    const gateTrades = queryWickRecordingExport(dbFile, parseWickRecordingExportQuery(new URLSearchParams('table=trades&symbol=WIFUSDT&venue=gate')));
    assert.ok(gateTrades.items.some(row => (row as { gap?: boolean }).gap === true));

    const bitgetTrades = queryWickRecordingExport(dbFile, parseWickRecordingExportQuery(new URLSearchParams('table=trades&symbol=WIFUSDT&venue=bitget')));
    // Only initial stream start gap (if any), zero outage gaps after the Gate-only outage!
    const bgItems = bitgetTrades.items as { gap: boolean; price: string | null; aggTradeId: number | null }[];
    assert.equal(bgItems.filter(i => !i.gap).length, 2);

    const evExport = queryWickRecordingExport(dbFile, parseWickRecordingExportQuery(new URLSearchParams('table=events&venue=bitget&kind=shadow_hedge')));
    assert.equal(evExport.items.length, 1);
    const evRow = evExport.items[0] as { triggerBinMid: string; postDelayBinMid: string; adverseSelectionBps: number; hedgeDelayMs: number };
    assert.equal(evRow.triggerBinMid, '2.001');
    assert.equal(evRow.postDelayBinMid, '1.998');
    assert.equal(evRow.adverseSelectionBps, 15);
    assert.equal(evRow.hedgeDelayMs, 75);

    const store = openWickRecordingStore(dbFile);
    const writer = createWickRecordingWriter(store, { now: () => clock });
    writer.setRetentionMs(3 * 86_400_000);
    store.close();
  } finally {
    await recorder.endSession('cleanup').catch(() => undefined);
    cleanDir(dir);
  }
});
