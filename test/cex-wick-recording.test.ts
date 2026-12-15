import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { Worker } from 'node:worker_threads';
import { cexWickHttp } from '../src/cex-wick/http.ts';
import { createDirectRecordingSink, WickShadowRecorder } from '../src/cex-wick/recorder.ts';
import { WickRecordingReader } from '../src/cex-wick/recording-reader.ts';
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
import { DEFAULT_WICK_CONFIG, venueSymbolKey, type UniverseSnapshot, type WickRecordingSummary } from '../src/cex-wick/types.ts';
import { isWickWorkerRequest } from '../src/cex-wick/worker-protocol.ts';
import { ContractError } from '../src/contracts.ts';
import { openCexWick } from '../src/service/cex-wick.ts';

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

test('录制统计在五分钟块内按真实键截取两端，旧表和同块其他腿各计一次', () => {
  const dir = tempDir();
  const dbFile = recordingDbPath(dir);
  const store = openWickRecordingStore(dbFile);
  const from = 3_600_100;
  const to = from + 3_600_000;
  try {
    const writer = createWickRecordingWriter(store, { now: () => to, minFreeBytes: 0 });
    const times = [from - 1, from + 5, from + 5, from + 310_000, to, to + 1];
    const book = (recvMs: number, symbol = 'ABC') => ({
      venue: 1 as const, symbol, recvMs, srcMs: null, bid: '1', ask: '2', bidQty: '3', askQty: '4',
    });
    assert.equal(writer.writeBatch({
      batchId: 1, events: [], scans: [], sessions: [],
      books: [...times.map(ms => book(ms)), book(from + 15, 'OTHER'), book(from - 5, 'STALE')],
      trades: times.map(recvMs => ({
        venue: 2, symbol: 'ABC', recvMs, tradeMs: null, aggTradeId: null, price: '1', qty: '2', isBuyerMaker: true,
      })),
    }).ok, true);
    const db = store.db;
    db.prepare("INSERT INTO rec_books(venue,sym_id,k) VALUES(0, (SELECT id FROM rec_symbols WHERE symbol='ABC'), ?)")
      .run((from + 10) * 1000);
    db.prepare("INSERT INTO rec_agg_trades(venue,sym_id,k) VALUES(1, (SELECT id FROM rec_symbols WHERE symbol='ABC'), ?)")
      .run((to + 1) * 1000);
    db.prepare("INSERT INTO rec_events(at,session_id,venue,symbol,kind) VALUES(?,'s','gate','FUTURE','wick_spike')").run(to + 1);
    for (const seal of [false, true]) {
      if (seal) assert.equal(writer.maintain(to + 600_000).error, null);
      const summary = queryWickRecordingSummary(dbFile, 1, to);
      assert.deepEqual(summary.counts, { sessions: 0, books: 6, trades: 4, scans: 0, events: 0 });
      assert.equal(summary.symbolsCount, 2);
      assert.equal(summary.earliestAt, from + 5);
      assert.equal(summary.latestAt, to);
      assert.deepEqual(summary.topSymbols, []);
    }
  } finally {
    store.close();
    cleanDir(dir);
  }
});

test('最新盘口和逐笔按 k 倒序取满 50 条，旧表与分块混读时正序游标仍连续', () => {
  const dir = tempDir();
  const file = recordingDbPath(dir);
  const store = openWickRecordingStore(file);
  try {
    const writer = createWickRecordingWriter(store, { minFreeBytes: 0 });
    store.db.exec(`
      INSERT INTO rec_symbols(id, symbol) VALUES(1, 'ABC');
      INSERT INTO rec_books(venue, sym_id, k) VALUES(1, 1, 1000);
      INSERT INTO rec_agg_trades(venue, sym_id, k) VALUES(1, 1, 1000);
    `);
    const keys = [1000];
    for (let n = 1; n <= 3; n++) {
      const recvMs = n * 300_000;
      const rows = Array.from({ length: 20 }, (_, i) => {
        keys.push(recvMs * 1000 + i);
        return { venue: 1 as const, symbol: 'ABC', recvMs };
      });
      assert.equal(writer.writeBatch({
        batchId: n, sessions: [], scans: [], events: [],
        books: rows.map(row => ({ ...row, srcMs: null, bid: '1', ask: '2', bidQty: '1', askQty: '2' })),
        trades: rows.map(row => ({ ...row, tradeMs: null, price: '2', qty: '2', aggTradeId: null, isBuyerMaker: false })),
      }).ok, true);
    }
    // A rollback can leave newer rows in the legacy tables. The latest chunk
    // alone fills an exact page, but its max key must not cap these rows.
    const newer = keys[keys.length - 1]! + 1;
    keys.push(newer);
    store.db.prepare('INSERT INTO rec_books(venue, sym_id, k) VALUES(1, 1, ?)').run(newer);
    store.db.prepare('INSERT INTO rec_agg_trades(venue, sym_id, k) VALUES(1, 1, ?)').run(newer);
    for (const table of ['books', 'trades'] as const) {
      const query = { table, venue: 'gate' as const, symbol: 'ABC' };
      const latest = queryWickRecordingExport(file, { ...query, latest: true });
      assert.equal(latest.latest, true);
      const extract = (rows: unknown[]) => rows.map(r => (r as { k: number }).k);
      assert.deepEqual(extract(latest.items), keys.slice(-50).reverse());
      assert.equal(latest.nextAfter, null);
      assert.deepEqual(extract(queryWickRecordingExport(file, { ...query, latest: true, to: 300_000 }).items), keys.slice(0, 21).reverse());
      const exact = queryWickRecordingExport(file, { ...query, latest: true, limit: 20 }, 1);
      assert.equal(extract(exact.items)[0], newer);
      assert.deepEqual(extract(exact.items), keys.slice(-20).reverse());
      assert.equal(exact.hasMore, true);
      const all: number[] = [];
      let after: string | null = null;
      do {
        const result = queryWickRecordingExport(file, { ...query, after, limit: 13 }, 1);
        all.push(...extract(result.items));
        assert.equal(result.hasMore, result.nextAfter !== null);
        if (result.hasMore) assert.ok(Number(result.nextAfter) > Number(after));
        after = result.nextAfter;
      } while (after);
      assert.deepEqual(all, keys);
      assert.throws(() => queryWickRecordingExport(file, { ...query, latest: true }, 1), { status: 413 });
    }
    store.db.exec('DELETE FROM rec_chunks WHERE id = 1');
    assert.throws(() => queryWickRecordingExport(file, { table: 'books', venue: 'gate', symbol: 'ABC' }), /录制分块缺失/);
    assert.throws(() => queryWickRecordingSummary(file, 1, 900_001), /录制分块缺失/);
  } finally {
    store.close();
    cleanDir(dir);
  }
});

test('事件和扫描按时间取最新、同毫秒按 id 倒序，筛选先于分页且不能跨明细匹配', () => {
  const dir = tempDir();
  const file = recordingDbPath(dir);
  const store = openWickRecordingStore(file);
  const query = (params: string) => queryWickRecordingExport(file, parseWickRecordingExportQuery(new URLSearchParams(params)));
  try {
    const { db } = store;
    db.exec(`
      INSERT INTO rec_universe_scans(session_id,scanned_at,active_count,excluded_count,l205_count)
        VALUES ('a', 3, 2,0,0), ('b', 2, 1,1,1), ('c', 2, 2,0,0), ('d', 1, 1,0,0);
      INSERT INTO rec_universe_items(scan_id,venue,symbol,status,exclude_category) VALUES
        (1,'bitget','ABC','active',NULL), (1,'gate','OTHER','active',NULL),
        (2,'gate','ABC','excluded','l205'), (2,'bitget','ABC','active',NULL),
        (3,'gate','ABC','active',NULL), (3,'gate','OTHER','active',NULL), (4,'gate','ABC','active',NULL);
      INSERT INTO rec_events(at,session_id,venue,symbol,kind) VALUES
        (3,'a','bitget','ABC','wick_spike'), (2,'b','gate','ABC','wick_spike'),
        (2,'c','gate','ABC','wick_spike'), (1,'d','gate','ABC','wick_spike'), (5,'e','gate','OTHER','wick_spike');
    `);
    for (const table of ['events', 'scans']) {
      const filters = `table=${table}&venue=gate&symbol=abc`;
      const first = query(`${filters}&limit=1`);
      assert.ok(!('latest' in first));
      assert.equal(query(`${filters}&latest=1`).latest, true);
      assert.equal(first.nextAfter, '2');
      const ids = (params: string) => query(params).items.map(x => (x as { id: number }).id);
      assert.deepEqual(ids(`${filters}&after=2`), [3, 4]);
      assert.deepEqual(ids(`${filters}&latest=1`), [3, 2, 4]);
      assert.deepEqual(ids(`${filters}&latest=1&from=2&to=2`), [3, 2]);
    }
    const filtered = query('table=scans&venue=gate&symbol=ABC&limit=1').items[0] as {
      items: { venue: string; symbol: string }[]; activeCount: number; excludedCount: number; l205Count: number;
    };
    assert.deepEqual(filtered.items.map(r => [r.venue, r.symbol]), [['gate', 'ABC']]);
    assert.deepEqual([filtered.activeCount, filtered.excludedCount, filtered.l205Count], [0, 1, 1]);
    const sample = query('table=scans&venue=gate&latest=1&limit=1').items[0] as { items?: unknown; activeCount: number };
    assert.equal(sample.items, undefined);
    assert.equal(sample.activeCount, 1);
    for (const params of [
      'table=scans&venue=binance', 'table=events&venue=binance', 'table=trades&venue=gate', 'table=trades&symbol=ABC',
      'table=trades&venue=binance&symbol=ABC', 'table=books&symbol=ABC', 'table=books&venue=gate',
      'table=events&latest=1&after=2', 'table=scans&latest=1&limit=51', 'table=books&venue=gate&symbol=A_B',
      'table=scans&kind=wick_spike', 'table=events&latest=bad',
    ]) assert.throws(() => query(params), { status: 400 }, params);
  } finally {
    store.close();
    cleanDir(dir);
  }
});

test('合成 30 万事件统计不占用交易 worker，HTTP 撤单替身先返回，读令牌仍拒绝', async t => {
  const dir = tempDir();
  const file = recordingDbPath(dir);
  const store = openWickRecordingStore(file);
  const now = 1_750_000_000_000;
  const executorDb = new DatabaseSync(':memory:');
  const mgr = openCexWick({ executorDb }, dir, {
    now: () => now,
    spawnEngineWorker: data => new Worker(new URL('./fixtures/cex-wick-worker-fixture.ts', import.meta.url), {
      workerData: { ...data, fake: { observeOnly: true } }, env: {}, execArgv: [],
    }),
  }, { log: () => undefined, notify: () => undefined });
  const loop = mgr.loop({ stopped: () => false, notReady: () => null, pause: ms => delay(ms, undefined, { ref: false }) });
  try {
    store.db.exec(`
      WITH RECURSIVE seq(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM seq WHERE n < 300000)
      INSERT INTO rec_events(at,session_id,venue,symbol,kind)
      SELECT ${now} - 300000 + n,'s','gate','S' || (n % 100),'wick_spike' FROM seq;
      INSERT INTO rec_sessions(session_id, started_at, start_reason, config_revision, config_json)
      VALUES ('s',${now - 300000},'test',1,'{}');
    `);
    const deadline = Date.now() + 5000;
    while (mgr.views.state().setup.stage !== 'ready') {
      assert.ok(Date.now() < deadline, '替身线程应就绪');
      await delay(10);
    }
    const { routes } = cexWickHttp(mgr.views);
    const get = (path: string, token = false) => {
      const url = new URL('/api/cex-wick/recording/' + path, 'http://offline.invalid');
      const route = routes.find(r => r.path === url.pathname)!;
      return Promise.resolve(route.handle({
        url, method: 'GET', params: [], signal: new AbortController().signal,
        ...(token ? { access: 'read-token' as const } : { access: 'session' as const, sessionId: 'test' }),
        readJson: async () => null, guardReply() {},
      })).then(reply => {
        if (reply.kind !== undefined && reply.kind !== 'json') throw new Error('unexpected reply');
        return reply.body;
      });
    };
    for (const op of ['recordingSummary', 'recordingSessions', 'recordingExport']) {
      assert.equal(isWickWorkerRequest({ type: 'call', op, id: 1, args: [] }), false);
    }
    for (const path of ['summary', 'sessions', 'export?table=events']) {
      await assert.rejects(get(path, true), { status: 403 });
    }
    await assert.rejects(get('export?table=trades&venue=gate'), { status: 400, code: 'missing_filter' });
    const started = performance.now();
    let summaryAt = 0;
    const stats = get('summary?hours=24').then(body => {
      summaryAt = performance.now() - started;
      return body as WickRecordingSummary;
    });
    const same = get('summary?hours=24');
    const sessions = get('sessions?limit=15');
    const sample = get('export?table=events&latest=1&limit=50');
    const cancel = mgr.views.emergencyCancel({ requestId: 'recording-cancel' }, 'test').then(result => ({
      status: (result as { status: string }).status, ms: performance.now() - started,
    }));
    const [summary, duplicate, list, latest, cancelled] = await Promise.all([stats, same, sessions, sample, cancel]);
    assert.equal(cancelled.status, 'halted');
    assert.ok(cancelled.ms < summaryAt, '撤单无需等待统计');
    t.diagnostic(`300000 synthetic events: cancel ${cancelled.ms.toFixed(1)}ms, summary ${summaryAt.toFixed(1)}ms`);
    assert.equal(summary.counts.events, 300_000);
    assert.equal(summary.eventKinds.wick_spike, 300_000);
    assert.equal(summary.topSymbols[0]!.spikes, 3000);
    assert.equal(duplicate, summary);
    assert.deepEqual((list as { sessionId: string }[]).map(s => s.sessionId), ['s']);
    const rows = (latest as { items: { id: number }[] }).items;
    assert.deepEqual(rows.map(r => r.id), Array.from({ length: 50 }, (_, i) => 300_000 - i));
    const pending = get('summary?hours=48');
    mgr.beginStop();
    await assert.rejects(pending, { status: 503 });
    await assert.rejects(get('summary'), { status: 503 });
  } finally {
    await mgr.drain();
    await loop;
    executorDb.close();
    store.close();
    cleanDir(dir);
  }
});

test('只读线程不建库，合并等待者可独立取消，过载、超时、关闭和坏库均明确失败', async () => {
  const dir = tempDir();
  const file = recordingDbPath(dir);
  const reader = new WickRecordingReader(file);
  const slow = new WickRecordingReader(file, Date.now, 1);
  try {
    const abort = new AbortController();
    const abandoned = reader.recordingSummary(24, abort.signal);
    const kept = reader.recordingSummary(24);
    const queued = new AbortController();
    const cancelled = reader.recordingSessions(15, queued.signal);
    const other = [1, 2].map(h => reader.recordingSummary(h));
    const overflow = reader.recordingSummary(3);
    queued.abort();
    abort.abort();
    await Promise.all([
      assert.rejects(abandoned, { status: 503 }), assert.rejects(cancelled, { status: 503 }),
      assert.rejects(overflow, { code: 'recording_busy' }),
    ]);
    const missing = await kept;
    assert.equal(missing.exists, false);
    assert.equal(await reader.recordingSummary(24), missing, '短时间同窗统计合并');
    await Promise.all(other);
    assert.deepEqual(await reader.recordingSessions(15), []);
    assert.equal((await reader.recordingExport({ table: 'events', latest: true })).latest, true);
    assert.deepEqual(readdirSync(dir), []);
    await assert.rejects(slow.recordingSummary(1), { code: 'recording_timeout' });
    slow.close();
    writeFileSync(file, 'not a database');
    await assert.rejects(reader.recordingExport({ table: 'events' }), error =>
      error instanceof ContractError && error.status === 503 && !error.message.includes(dir));
    const inflight = Array.from({ length: 8 }, () => reader.recordingSessions(10));
    const full = reader.recordingSessions(10);
    const failures = inflight.map(p => assert.rejects(p, { status: 503 }));
    reader.close();
    await assert.rejects(full, { code: 'recording_busy' });
    await Promise.all(failures);
    await assert.rejects(reader.recordingSummary(1), { status: 503 });
  } finally {
    slow.close();
    reader.close();
    cleanDir(dir);
  }
});

test('大扫描按整次续页，单次超预算拒绝而最近样本只取摘要，过大事件详情不会返回', async () => {
  const dir = tempDir();
  const file = recordingDbPath(dir);
  const store = openWickRecordingStore(file);
  const reader = new WickRecordingReader(file);
  try {
    store.db.exec(`
      INSERT INTO rec_universe_scans(session_id,scanned_at,active_count,excluded_count,l205_count)
        VALUES ('a',1,2100,0,0), ('b',2,2100,0,0), ('c',3,4200,0,0);
      WITH RECURSIVE seq(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM seq WHERE n < 4200)
      INSERT INTO rec_universe_items(scan_id,venue,symbol,status)
      SELECT id, 'gate','S' || n,'active' FROM seq JOIN rec_universe_scans ON n <= active_count;
      INSERT INTO rec_events(at,session_id,venue,symbol,kind,detail_json)
      VALUES (1,'a','gate','S1','wick_spike','{}'), (2,'b','gate','S2','wick_spike',hex(zeroblob(1100000)));
    `);
    const first = await reader.recordingExport({ table: 'scans' });
    assert.equal(first.nextAfter, '1');
    assert.equal((first.items[0] as { items: unknown[] }).items.length, 2100);
    const second = await reader.recordingExport({ table: 'scans', after: first.nextAfter });
    assert.equal(second.nextAfter, '2');
    await assert.rejects(reader.recordingExport({ table: 'scans', after: second.nextAfter }), { status: 413 });
    const latest = await reader.recordingExport({ table: 'scans', latest: true });
    assert.equal(latest.items.length, 3);
    assert.equal((latest.items[0] as { activeCount: number }).activeCount, 4200);
    const events = await reader.recordingExport({ table: 'events' });
    assert.equal(events.nextAfter, '1');
    await assert.rejects(reader.recordingExport({ table: 'events', after: events.nextAfter }), { status: 413 });
  } finally {
    reader.close();
    store.close();
    cleanDir(dir);
  }
});
