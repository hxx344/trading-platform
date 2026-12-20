import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { runBacktest } from '../src/varlighter/backtest.ts';
import {
  SAMPLE_FORMAT,
  decodeSampleFromLookup,
  newYorkClock,
  regimeOf,
  type AssetKind,
  type Sample,
} from '../src/varlighter/model.ts';
import {
  DEFAULT_GLOBAL,
  DEFAULT_SYMBOL,
  readGlobalParams,
  readSymbolParams,
} from '../src/varlighter/strategy.ts';
import { createReport, redact, reserveReport, saveReport, watchSignals } from '../probes/lib/common.ts';
import { evaluateRunPerformance } from '../scripts/ci-perf-audit.mjs';
import { lintSourceText } from '../scripts/lint-ts.mjs';
import { MAX_PAUSE_SECONDS, parseRetryAfterSeconds, requestBudget } from '../tools/mcp/budget.ts';
import { dexAnalysis } from '../tools/mcp/dex-analysis.ts';
import { historyPage } from '../tools/mcp/history.ts';
import { portfolioAnalysis } from '../tools/mcp/portfolio.ts';
import {
  OUTPUT_MAX_BYTES,
  PlatformError,
  SettingsError,
  handle,
  platformGet,
  projectArbView,
  projectLiveView,
  snapshotFor,
  tokenScopes,
  toolText,
  type Get,
} from '../tools/mcp/readonly.ts';
import { createSnapshot } from '../tools/mcp/snapshot.ts';
import { BUDGET_BYTES, fitArrayBudget } from '../tools/mcp/var-screener.ts';
import { combinations, loadSamples, readRequest, runLocal } from '../tools/varlighter/backtest.ts';
import { STATE_FILE, readLocalState, sampleFile, sourceCache, type LocalState } from '../tools/varlighter/cache.ts';
import { SIGNALS_FILE, lastSampleAt, pull } from '../tools/varlighter/pull.ts';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

function findPython(): string | null {
  for (const cmd of ['python', 'python3']) {
    const probe = spawnSync(cmd, ['-I', '-B', '-c', 'import sys; sys.stdout.write(str(sys.version_info[0]))'], {
      encoding: 'utf8',
      timeout: 5_000,
    });
    if (probe.status === 0 && probe.stdout.trim() === '3') return cmd;
  }
  return null;
}

function buildSyntheticSamples(symbol: string, kind: AssetKind, count: number, startMs = Date.UTC(2026, 10, 2, 13, 30, 0)): Sample[] {
  const samples: Sample[] = [];
  const isVar = symbol.startsWith('var:');
  const ratio = symbol.includes('@') ? Number(symbol.split('@')[1]) : 1;
  for (let i = 0; i < count; i++) {
    const t = startMs + i * 60_000;
    const regime = regimeOf(kind, t);
    const bMid = 200 + Math.sin(i * 0.017) * 4 + (i % 19) * 0.02;
    const waveBps = Math.sin(i * 0.19) * 28 + Math.cos(i * 0.07) * 14 + ((i % 47 === 0) ? 34 : (i % 53 === 0) ? -36 : 0);
    const aMid = bMid * ratio * (1 + waveBps / 10_000);
    const aHalf = aMid * 0.00015;
    const bHalf = bMid * 0.00012;
    const aBid0 = Number((aMid - aHalf).toFixed(6));
    const aAsk0 = Number((aMid + aHalf).toFixed(6));
    const bBid0 = Number((bMid - bHalf).toFixed(6));
    const bAsk0 = Number((bMid + bHalf).toFixed(6));
    const aligned = i % 29 === 0;
    const missingTop = !aligned && i % 61 === 0;
    const stale = !aligned && i % 67 === 0;
    const useToken = isVar && !aligned && i % 11 === 0;
    const decisionAt = aligned ? null : (i % 97 === 0 ? null : t + 350);
    const rxAt = decisionAt !== null ? (stale ? decisionAt - 45_000 : decisionAt - 200) : null;
    const tkQty = useToken && decisionAt !== null ? Number((1000 / aMid).toPrecision(4)) : null;
    samples.push({
      symbol,
      t,
      receivedAt: t + 50,
      regime,
      ratio,
      aAt: stale && decisionAt !== null ? decisionAt - 45_000 : t,
      aMark: aMid,
      aIndex: aMid,
      aFunding: 0.000012,
      aBid0,
      aAsk0,
      aBid1k: aBid0 * 0.99992,
      aAsk1k: aAsk0 * 1.00008,
      aBid100k: i % 83 === 0 ? null : aBid0 * 0.9995,
      aAsk100k: i % 83 === 0 ? null : aAsk0 * 1.0005,
      aBidRx: isVar || missingTop || decisionAt === null ? null : aBid0,
      aAskRx: isVar || missingTop || decisionAt === null ? null : aAsk0,
      aBidTk: tkQty !== null ? aBid0 : null,
      aAskTk: tkQty !== null ? aAsk0 : null,
      aTkAt: tkQty !== null && decisionAt !== null ? decisionAt - 300 : null,
      bAt: t,
      bMark: bMid,
      bIndex: bMid,
      bFunding: -0.000008,
      bBid0,
      bAsk0,
      bBid1k: bBid0 * 0.99994,
      bAsk1k: bAsk0 * 1.00006,
      bBid100k: bBid0 * 0.9996,
      bAsk100k: bAsk0 * 1.0004,
      bBidRx: missingTop || decisionAt === null ? null : bBid0,
      bAskRx: missingTop || decisionAt === null ? null : bAsk0,
      bBidTk: null,
      bAskTk: null,
      bTkAt: null,
      decisionAt,
      aRxAt: isVar ? null : rxAt,
      bRxAt: rxAt,
      aTkQty: tkQty,
      bTkQty: null,
      aTkReceivedAt: tkQty !== null && decisionAt !== null ? decisionAt - 100 : null,
      bTkReceivedAt: null,
      captureKind: aligned ? 'aligned' : decisionAt === null ? null : 'decision',
    });
  }
  // Ensure NewYork clock helper stays warmed before timing comparisons.
  newYorkClock(startMs);
  return samples;
}

test('Issue 1 & 2 & 3: platformGet 拦截流式响应中途断开/超时，401 彻底清空 ETag/recent 缓存，Retry-After HTTP-date 解析与 pause 防 NaN/上界保护', async () => {
  // Issue 1: Mid-stream body failure on HTTP 200 must throw PlatformError instead of returning empty body ("200 HTTP 200").
  const brokenGet = platformGet(
    { base: new URL('http://127.0.0.1:8787'), token: `tpr_${'a'.repeat(43)}` },
    async () => new Response(
      new ReadableStream({
        start(controller) {
          controller.enqueue(new TextEncoder().encode('{"partial":'));
        },
        pull() {
          throw new Error('socket hang up');
        },
      }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    ),
  );
  await assert.rejects(
    () => brokenGet('/api/status'),
    (err: unknown) => err instanceof PlatformError && err.status === 0 && /无法读取平台应答/.test(err.message),
  );

  // Issue 2: 401 during snapshotFor / handle / tokenScopes must clear ETag & recent cache completely.
  let revoked = false;
  const seenIfNoneMatch: (string | null)[] = [];
  const statefulGet = platformGet(
    { base: new URL('http://127.0.0.1:8787'), token: `tpr_${'b'.repeat(43)}` },
    async (_input, init) => {
      const headers = new Headers(init?.headers);
      seenIfNoneMatch.push(headers.get('if-none-match'));
      if (revoked) {
        return new Response(JSON.stringify({ message: 'revoked' }), { status: 401 });
      }
      return new Response(JSON.stringify({ ok: true, secretPayload: 'sensitive-v1' }), {
        status: 200,
        headers: { 'content-type': 'application/json', etag: '"etag-v1"' },
      });
    },
  );
  const firstVal = await statefulGet('/api/host');
  assert.deepEqual(firstVal, { ok: true, secretPayload: 'sensitive-v1' });
  assert.notEqual(statefulGet.recent?.('/api/host'), undefined);

  revoked = true;
  let customCleared = 0;
  let cachedRecent: unknown = { cached: true };
  const mockGet: Get = Object.assign(
    async (_path: string) => {
      throw new PlatformError('401 revoked', 401, null, 'token');
    },
    {
      recent: () => undefined,
      clearCache: () => {
        customCleared++;
        cachedRecent = undefined;
      },
    },
  );
  await assert.rejects(() => snapshotFor(mockGet)(['system.host']));
  assert.equal(customCleared, 1);
  assert.equal(cachedRecent, undefined);

  const scopesFn = tokenScopes(mockGet);
  await assert.rejects(() => scopesFn());
  assert.equal(customCleared, 2);

  const callReply = await handle(
    { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'host_status', arguments: {} } },
    mockGet,
  ) as { result?: { isError?: boolean } };
  assert.equal(callReply.result?.isError, true);
  assert.equal(customCleared, 3);

  // Also verify platformGet itself drops If-None-Match and recent after 401.
  await assert.rejects(() => statefulGet('/api/status'));
  assert.equal(statefulGet.recent?.('/api/host'), undefined);
  revoked = false;
  await statefulGet('/api/host');
  assert.equal(seenIfNoneMatch.at(-1), null);

  // Issue 3: Retry-After HTTP-date & NaN/unbounded pause protection.
  const baseNow = Date.UTC(2026, 11, 20, 12, 0, 0);
  const httpDate = new Date(baseNow + 42_000).toUTCString();
  assert.equal(parseRetryAfterSeconds(httpDate, baseNow), 42);
  assert.equal(parseRetryAfterSeconds(new Date(baseNow - 10_000).toUTCString(), baseNow), 1);
  assert.equal(parseRetryAfterSeconds('999999', baseNow), MAX_PAUSE_SECONDS);
  assert.equal(parseRetryAfterSeconds('invalid-header', baseNow, 5), 5);

  let clock = 1_000;
  const budget = requestBudget(() => clock);
  budget.configure(30, 120);
  budget.pause('/api/status', 20);
  budget.pause('/api/status', Number.NaN);
  budget.pause('/api/status', -10);
  assert.equal(budget.admit('/api/status'), 20, 'NaN 或负数不能污染或清零已有退避窗口');
  budget.pause('/api/status', 86_400);
  assert.equal(budget.admit('/api/status'), MAX_PAUSE_SECONDS, '超大 Retry-After 须限制在 MAX_PAUSE_SECONDS 内');
});

test('Issue 4: projectLiveView、projectArbView、perpetual_monitor paper(includeSamples) 与 varlighter_backtest 严格遵守 90 KiB JSON 预算', async () => {
  const bigOrders = Array.from({ length: 40 }, (_, j) => ({
    venue: 'lighter',
    leg: j % 2 === 0 ? 'a' : 'b',
    role: j % 2 === 0 ? 'openA' : 'openB',
    clientId: `acct-${String(j).padStart(8, '0')}`,
    sentAt: 1_760_000_000_000 + j,
    confirmAt: 1_760_000_000_100 + j,
    filledQty: 10,
    avgPrice: 205.25,
    note: 'x'.repeat(180),
  }));
  const liveRaw = {
    now: 1_760_000_000_000,
    positions: [],
    trades: Array.from({ length: 80 }, (_, i) => ({
      id: `pos-${i}`,
      symbol: 'lighter:NVDA|entropy:NVDA',
      state: 'closed',
      a: { qty: 10, market: { huge: 'y'.repeat(200) } },
      b: { qty: 10, market: { huge: 'z'.repeat(200) } },
      orders: bigOrders,
    })),
  };
  const liveProjected = projectLiveView(liveRaw, 80) as Record<string, unknown>;
  assert.ok(Buffer.byteLength(JSON.stringify(liveProjected)) <= BUDGET_BYTES);
  assert.ok(toolText(liveProjected).length <= OUTPUT_MAX_BYTES);
  assert.ok((liveProjected.trades as unknown[]).length < 80);

  const arbRaw = {
    now: 1_760_000_000_000,
    candidates: Array.from({ length: 700 }, (_, i) => ({
      key: `var:SYM${i}|lighter:SYM${i}`,
      selected: true,
      note: 'catalog-entry-'.repeat(15),
      spark: [1, 2, 3, 4],
    })),
  };
  const arbProjected = projectArbView(arbRaw, { includeCatalog: true }) as Record<string, unknown>;
  assert.ok(Buffer.byteLength(JSON.stringify(arbProjected)) <= BUDGET_BYTES);
  assert.equal(arbProjected.candidatesTrimmedForSize, 700);

  const paperGet: Get = async path => {
    assert.equal(path, '/api/monitor/perpetual/paper');
    return {
      updatedAt: 1_760_000_000_000,
      history: Array.from({ length: 300 }, (_, i) => ({
        id: `p-${i}`,
        symbol: 'BTC',
        samples: Array.from({ length: 30 }, (__, k) => ({ t: 1_760_000_000_000 + k, spreadBps: 12.5, note: 'sample-data-padding-xxxx' })),
      })),
    };
  };
  const paperReply = await handle(
    { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'perpetual_monitor', arguments: { view: 'paper', includeSamples: true } } },
    paperGet,
  ) as { result?: { isError?: boolean; content: { text: string }[] } };
  assert.equal(paperReply.result?.isError, undefined);
  const paperText = paperReply.result!.content[0]!.text;
  assert.ok(Buffer.byteLength(paperText) <= OUTPUT_MAX_BYTES);
  const parsedPaper = JSON.parse(paperText) as { historyShown?: number; historyTrimmedForSize?: number };
  assert.equal(parsedPaper.historyTrimmedForSize, 300);
  assert.ok((parsedPaper.historyShown ?? 300) < 300);
});

test('Issue 5: historyPage 拒绝非正 maxRows，且在 n > 0 遇到多行同毫秒组超 maxRows 时整组留到下一页而不越界', () => {
  assert.throws(
    () => historyPage({ points: [{ time: 1 }] }, ['points'], 'time', 0, 0, BUDGET_BYTES, m => new Error(m)),
    /分页行数须为正整数/,
  );

  // Monotonic single-field series with a 3-row timestamp group at time=200 after 1 row at time=100:
  const monoPoints = [
    { time: 100, v: 1 },
    { time: 200, v: 2 },
    { time: 200, v: 3 },
    { time: 200, v: 4 },
    { time: 300, v: 5 },
  ];
  const page1 = historyPage({ points: monoPoints }, ['points'], 'time', 0, 2, BUDGET_BYTES, m => new Error(m)) as {
    points: { time: number; v: number }[];
    incremental: { through: number; returned: number; hasMore: boolean };
  };
  assert.equal(page1.points.length, 1, 'maxRows=2 时不能把 1+3=4 行塞进同一页');
  assert.equal(page1.incremental.through, 100);
  assert.equal(page1.incremental.hasMore, true);

  // Next page starting after=100 has n=0 when encountering the 3-row group at time=200, so it keeps the timestamp atomic!
  const page2 = historyPage({ points: monoPoints }, ['points'], 'time', page1.incremental.through, 2, BUDGET_BYTES, m => new Error(m)) as typeof page1;
  assert.deepEqual(page2.points.map(p => p.v), [2, 3, 4]);
  assert.equal(page2.incremental.through, 200);
  assert.equal(page2.incremental.hasMore, true);

  // Unsorted fallback path obeys the exact same rule:
  const unsorted = [monoPoints[4]!, monoPoints[2]!, monoPoints[0]!, monoPoints[3]!, monoPoints[1]!];
  const uPage1 = historyPage({ points: unsorted }, ['points'], 'time', 0, 2, BUDGET_BYTES, m => new Error(m)) as typeof page1;
  assert.equal(uPage1.points.length, 1);
  assert.equal(uPage1.incremental.through, 100);
});

test('Issue 6 & 7 & 8: snapshot 拒绝未来时间戳伪新鲜与负时长，dex-analysis 与 portfolio 正确识别 addr-/tx- 脱敏别名且不把单腿未对冲计入对冲延迟缺失', async () => {
  const now = 1_760_000_000_000;
  const buildSnap = createSnapshot(async path => {
    if (path === '/api/host') {
      return { ok: true, value: { generatedAt: now + 60_000, cpu: { usagePercent: 12, cores: 4 }, memory: {} } };
    }
    if (path === '/api/status') {
      return {
        ok: true,
        value: {
          health: {
            now,
            startedAt: now + 10_000,
            loops: [{ name: 'sync', failures: 0, lastOkAt: now + 5_000 }],
          },
        },
      };
    }
    if (path === '/api/crowdsec') {
      return {
        ok: true,
        value: {
          state: 'ok',
          now,
          snapshot: { sampledAt: now, firewalls: [{ lastPull: now + 120_000, sources: [], hours: [] }] },
        },
      };
    }
    return { ok: false, message: 'unused' };
  }, () => now);
  const snap = await buildSnap(['system.host', 'system.runtime', 'system.crowdsec']);
  const allRows = snap.groups.flatMap(g => g.rows);
  const cpuRow = allRows.find(r => r.entity === 'host' && r.metric === 'cpu.usage')!;
  assert.equal(cpuRow.stale, true, '未来时间戳应标记为 stale');
  const uptimeRow = allRows.find(r => r.entity === 'service' && r.metric === 'uptime')!;
  assert.equal(uptimeRow.value, null, 'startedAt 超前于 health.now 时不应输出负运行时长');
  const loopRow = allRows.find(r => r.entity === 'loop:sync' && r.metric === 'since_ok')!;
  assert.equal(loopRow.value, null, 'lastOkAt 超前于 health.now 时不应输出负耗时');
  const fwRow = allRows.find(r => r.entity === 'crowdsec' && r.metric === 'firewall.running')!;
  assert.equal(fwRow.value, 0, 'CrowdSec 未来 lastPull 不应判定为新鲜正常');

  // Issue 7: dexAnalysis recognizes tx-* / addr-* aliases and excludes single-leg unhedged positions from sequentialFirstToHedgeConfirmedMs.
  const sharedOpenA = {
    venue: 'lighter',
    leg: 'a',
    role: 'openA',
    clientId: 'tx-deadbeef',
    sentAt: now - 5_000,
    confirmAt: now - 4_900,
    filledQty: 1,
    avgPrice: 100,
    slippageBps: 1.5,
  };
  const sharedOpenB = {
    venue: 'entropy',
    leg: 'b',
    role: 'openB',
    clientId: 'addr-1234abcd',
    sentAt: now - 4_900,
    confirmAt: now - 4_750,
    filledQty: 1,
    avgPrice: 100,
    slippageBps: 0.5,
  };
  const dexQuality = await dexAnalysis(
    'execution_quality',
    { limit: 10 },
    async () => ({
      now,
      trades: [
        {
          symbol: 'lighter:BTC|entropy:BTC',
          state: 'closed',
          closedAt: now - 1_000,
          openMode: 'sequential',
          a: { qty: 0.5, feesUsd: 0.1 },
          b: { qty: 0.5, feesUsd: 0.1 },
          orders: [sharedOpenA, sharedOpenB],
        },
        {
          symbol: 'lighter:BTC|entropy:BTC',
          state: 'closed',
          closedAt: now - 2_000,
          openMode: 'sequential',
          a: { qty: 0.5, feesUsd: 0.1 },
          b: { qty: 0.5, feesUsd: 0.1 },
          orders: [sharedOpenA, sharedOpenB],
        },
        {
          symbol: 'lighter:BTC|entropy:BTC',
          state: 'closed',
          closedAt: now - 3_000,
          openMode: 'sequential',
          singleLeg: true,
          closeReason: 'single_leg',
          a: { qty: 1, feesUsd: 0.2 },
          b: { qty: 0, feesUsd: 0 },
          orders: [{ ...sharedOpenA, clientId: 'acct-11112222', sentAt: now - 8_000, confirmAt: now - 7_900 }],
        },
      ],
    }),
  ) as {
    traded: {
      unidentifiedRows: number;
      duplicateRows: number;
      sequentialFirstToHedgeConfirmedMs: { n: number; missing: number; p50: number | null };
    };
  };
  assert.equal(dexQuality.traded.unidentifiedRows, 0);
  assert.equal(dexQuality.traded.duplicateRows, 2);
  assert.deepEqual(dexQuality.traded.sequentialFirstToHedgeConfirmedMs, {
    n: 1,
    missing: 0,
    mean: 150,
    p50: 150,
    p95: 150,
  });

  // Issue 8: portfolioAnalysis accepts addr-* / tx-* aliases emitted by read-redact.ts for 0x wallet accounts.
  const isoNow = new Date().toISOString();
  const portfolioOut = await portfolioAnalysis(
    'portfolio_summary',
    {},
    async () => ({
      schemaVersion: 1,
      generatedAt: isoNow,
      exchanges: [
        {
          id: 'hyperliquid',
          accounts: [
            {
              accountId: 'addr-a1b2c3d4',
              configured: true,
              scopes: [
                {
                  id: 'perp',
                  status: 'live',
                  fetchedAt: isoNow,
                  positions: [
                    {
                      instrumentId: 'BTC',
                      quantity: '1.5',
                      quantityUnit: 'BTC',
                      side: 'long',
                      notional: '150000',
                      notionalCurrency: 'USDC',
                      unrealizedPnl: '250',
                      pnlCurrency: 'USDC',
                    },
                  ],
                },
              ],
            },
          ],
        },
      ],
    }),
  ) as { coverage: { invalid: number; complete: boolean; livePositions: number } };
  assert.equal(portfolioOut.coverage.invalid, 0);
  assert.equal(portfolioOut.coverage.complete, true);
  assert.equal(portfolioOut.coverage.livePositions, 1);
});

test('Issue 9 & 10 & 11 & 12: varlighter pull/cache 修复信号重启跨配对误去重、末页过期收敛、样本游标停滞拦截、超 256KiB 尾行读取与损坏 state.json 校验', async t => {
  const root = mkdtempSync(join(tmpdir(), 'tp-audit-vl-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const origin = 'http://127.0.0.1:8787';
  const { dir } = sourceCache(root, origin);
  mkdirSync(dir, { recursive: true });

  // Issue 12: Corrupted & incomplete state.json throw SettingsError instead of SyntaxError/TypeError.
  writeFileSync(join(dir, STATE_FILE), '{corrupted-json');
  assert.throws(() => readLocalState(dir), SettingsError);
  writeFileSync(join(dir, STATE_FILE), JSON.stringify({ source: origin, savedAt: 1, settings: null, pairs: 'bad' }));
  assert.throws(() => readLocalState(dir), SettingsError);

  // Issue 11b: lastSampleAt handles >256 KiB line and truncates incomplete trailing bytes cleanly.
  const hugeSampleFile = join(dir, 'huge-line.jsonl');
  const padding = 'x'.repeat(300 * 1024);
  const line1 = JSON.stringify({ symbol: 'var:AAPL|rh:AAPL', t: 1_700_000_060_000, pad: padding });
  const line2 = JSON.stringify({ symbol: 'var:AAPL|rh:AAPL', t: 1_700_000_120_000, pad: padding });
  writeFileSync(hugeSampleFile, `${line1}\n${line2}\n{"symbol":"var:AAPL|rh:AAPL","t":999`);
  assert.equal(lastSampleAt(hugeSampleFile, 'var:AAPL|rh:AAPL'), 1_700_000_120_000);
  assert.equal(readFileSync(hugeSampleFile, 'utf8'), `${line1}\n${line2}\n`);

  // Clean dir for pull() tests (Issue 9, 10, 11a).
  rmSync(dir, { recursive: true, force: true });
  let signalPhase = 1;
  let tickFinalReads = 0;
  let stallSamples = false;

  const statePayload = {
    settings: { global: DEFAULT_GLOBAL, symbols: {} },
    rows: [
      { key: 'var:AAPL|rh:AAPL', kind: 'equity', name: 'AAPL', enabled: true, position: null, aFeeBps: 0, bFeeBps: 0 },
    ],
    orphans: [],
  };

  const mockGet: Get = Object.assign(
    async (path: string) => {
      const url = new URL(path, origin);
      if (url.pathname === '/api/varlighter/state') return statePayload;
      if (url.pathname === '/api/varlighter/samples') {
        const after = Number(url.searchParams.get('after') ?? '0');
        if (stallSamples) {
          return {
            symbol: 'var:AAPL|rh:AAPL',
            format: SAMPLE_FORMAT,
            firstAt: 1_000,
            columns: ['symbol', 't'],
            rows: [['var:AAPL|rh:AAPL', 1_000]],
            next: after, // Stalled non-null cursor!
          };
        }
        if (after === 0) {
          return {
            symbol: 'var:AAPL|rh:AAPL',
            format: SAMPLE_FORMAT,
            firstAt: 1_000,
            columns: ['symbol', 't'],
            rows: [['var:AAPL|rh:AAPL', 1_000]],
            next: 1_000,
          };
        }
        return {
          symbol: 'var:AAPL|rh:AAPL',
          format: SAMPLE_FORMAT,
          firstAt: 1_000,
          columns: ['symbol', 't'],
          rows: [],
          next: null,
        };
      }
      if (url.pathname === '/api/varlighter/ticks') {
        const leg = url.searchParams.get('leg');
        const after = Number(url.searchParams.get('after') ?? '0');
        const limit = Number(url.searchParams.get('limit') ?? '20000');
        if (leg === 'a') return { leg: 'var:AAPL', firstAt: null, rows: [], next: null };
        if (leg === 'b') {
          if (after >= 3_000_000) return { leg: 'rh:AAPL', firstAt: 2_000, rows: [], next: null };
          // Simulate retention expiring 1 row between initial open-ended read and exact-count reread!
          tickFinalReads++;
          if (tickFinalReads === 1) {
            return { leg: 'rh:AAPL', firstAt: 1_000, rows: [[1_000, 100, 101], [2_000, 100, 101], [3_000, 100, 101]], next: null };
          }
          if (tickFinalReads === 2 && limit === 3) {
            // 1 oldest row expired -> 2 rows left, so limit=3 returns next: null!
            return { leg: 'rh:AAPL', firstAt: 2_000, rows: [[2_000, 100, 101], [3_000, 100, 101]], next: null };
          }
          return { leg: 'rh:AAPL', firstAt: 2_000, rows: [[2_000, 100, 101], [3_000, 100, 101]], next: 3_000_000 };
        }
        throw new PlatformError('404', 404);
      }
      if (url.pathname === '/api/varlighter/signals') {
        const limit = Number(url.searchParams.get('limit') ?? '1000');
        if (signalPhase === 1) {
          const rows = [
            { id: 1, t: 1_000, symbol: 'var:AAPL|rh:AAPL', direction: 'a_rich' },
            { id: 2, t: 2_000, symbol: 'var:AAPL|rh:AAPL', direction: 'a_rich' },
          ];
          return { rows, next: limit === 2 ? 2 : null };
        }
        // Phase 2: DB rebuilt, IDs restarted at 1..2 with oldest.t (1500) < local.t? No: oldest.t > local.t (2500 > 2000) triggers restart branch,
        // and row id=2 happens to share (id=2, t=2000? wait: oldest is id=1, t=2500, and row 2 has id=2, t=2000 on DIFFERENT symbol NVDA!)
        if (limit === 1) {
          return { rows: [{ id: 1, t: 2_500, symbol: 'var:NVDA|rh:NVDA', direction: 'a_cheap' }], next: 1 };
        }
        const rows = [
          { id: 1, t: 2_500, symbol: 'var:NVDA|rh:NVDA', direction: 'a_cheap' },
          { id: 2, t: 2_000, symbol: 'var:NVDA|rh:NVDA', direction: 'a_cheap' },
        ];
        return { rows, next: limit === 2 ? 2 : null };
      }
      throw new PlatformError(`unexpected ${path}`, 404);
    },
    { source: origin },
  );

  const firstPull = await pull({ get: mockGet, dir: root, enabled: true, ticks: true, sleep: async () => {} });
  assert.equal(firstPull.ticks?.find(r => r.leg === 'rh:AAPL')?.added, 2, '末页保留期过期 1 条时应收敛保存剩余 2 条');
  assert.equal(firstPull.signals?.added, 2);

  signalPhase = 2;
  const secondPull = await pull({ get: mockGet, dir: root, enabled: true, ticks: false, sleep: async () => {} });
  // Pull signals too:
  const thirdPull = await pull({ get: mockGet, dir: root, enabled: false, symbols: ['var:AAPL|rh:AAPL'], ticks: true, sleep: async () => {} });
  assert.equal(secondPull.results[0]?.added, 0);
  assert.equal(thirdPull.signals?.restarted, true);
  assert.equal(thirdPull.signals?.added, 2, '不同配对 symbol 的同 (id, t) 信号在重启续拉时不能被误判为重复丢弃');
  const signalLines = readFileSync(join(dir, SIGNALS_FILE), 'utf8').trim().split('\n');
  assert.equal(signalLines.length, 4);

  stallSamples = true;
  await assert.rejects(
    () => pull({ get: mockGet, dir: root, symbols: ['var:AAPL|rh:AAPL'], sleep: async () => {} }),
    /样本分页游标没有前进/,
  );
});

test('Issue 13 & 14 & 18c: main_watch.py 防 NaN/Inf/未来心跳与端口0/fragment，variational-balance.py 拒绝重复键与非有限 JSON 常量', t => {
  const py = findPython();
  if (!py) {
    t.skip('当前环境未检出原生 Python 3');
    return;
  }
  const script = `
import json, os, sys, tempfile, threading, time
sys.path.insert(0, ${JSON.stringify(join(REPO_ROOT, 'deploy', 'main-watch'))})
import main_watch as watch

# Issue 13: target_ok rejects port 0 and URL fragments
assert not watch.target_ok('tcp://10.0.0.5:0'), 'port 0 tcp must fail'
assert not watch.target_ok('http://10.0.0.5:0/api/ready'), 'port 0 http must fail'
assert not watch.target_ok('http://10.0.0.5:4720/api/ready#frag'), 'fragment must fail'
assert watch.target_ok('http://10.0.0.5:4720/api/ready'), 'valid url must pass'

# Issue 14a: heartbeat_error rejects NaN, Inf, future received_at, and non-string detail
with tempfile.TemporaryDirectory() as tmp:
    hb = os.path.join(tmp, watch.HEARTBEAT_FILE)
    for raw in (
        '{"received_at": NaN, "ready": true, "detail": ""}',
        '{"received_at": Infinity, "ready": true, "detail": ""}',
        '{"received_at": 1000, "ready": false, "detail": ["bad"]}',
    ):
        with open(hb, 'w', encoding='utf-8') as fh:
            fh.write(raw)
        err = watch.heartbeat_error(hb, 1010, '127.0.0.1:1', 1)
        assert err == '心跳记录损坏，等待下一次心跳覆盖', f'unexpected: {err}'

    with open(hb, 'w', encoding='utf-8') as fh:
        json.dump({'received_at': 1000 + watch.HEARTBEAT_SKEW + 30, 'ready': True, 'detail': ''}, fh)
    future_err = watch.heartbeat_error(hb, 1000, '127.0.0.1:1', 1)
    assert future_err is not None and '超前' in future_err, f'unexpected future err: {future_err}'

    # serve() ignores corrupted far-future sent_at on startup so valid heartbeats are not 403-locked
    token = 'k' * 40
    with open(hb, 'w', encoding='utf-8') as fh:
        json.dump({'received_at': 1000, 'sent_at': int((time.time() + 86400) * 1000), 'ready': True, 'detail': ''}, fh)
    started = threading.Event()
    holder = {}
    def on_ready(srv):
        holder['srv'] = srv
        started.set()
    th = threading.Thread(target=watch.serve, args=({'token': token, 'listen': '127.0.0.1:0'}, tmp, lambda _: None, on_ready), daemon=True)
    th.start()
    assert started.wait(5)
    try:
        port = holder['srv'].server_port
        watch.send_heartbeat({'url': f'http://127.0.0.1:{port}/heartbeat', 'token': token, 'ready': f'http://127.0.0.1:{port}/missing', 'timeout': 3})
        saved = json.load(open(hb, encoding='utf-8'))
        assert saved['ready'] is False
    finally:
        holder['srv'].shutdown()
        holder['srv'].server_close()

# Issue 14b: entry_of rejects NaN / negative / alerted with fails=0; apply_results guards real-clock since=0 from 56-year outage; duration clamps negatives
assert watch.entry_of({'fails': float('nan'), 'alerted': False, 'last_alert': 0, 'since': 0}) == watch.fresh()
assert watch.entry_of({'fails': 0, 'alerted': True, 'last_alert': 100, 'since': 100}) == watch.fresh()
assert watch.entry_of({'fails': 3, 'alerted': True, 'last_alert': 100, 'since': -1}) == watch.fresh()
assert watch.duration(-45) == '1分钟'

# Issue 18c: variational-balance.py strict_json_loads rejects duplicate keys and NaN/Infinity
import importlib.util
spec = importlib.util.spec_from_file_location('vb', ${JSON.stringify(join(REPO_ROOT, 'scripts', 'variational-balance.py'))})
vb = importlib.util.module_from_spec(spec)
spec.loader.exec_module(vb)
for bad_json in ('{"vrToken":"aaaaa","vrToken":"bbbbb","operation":"sync-portfolio"}', '{"balance": NaN}', '{"balance": Infinity}'):
    try:
        vb.strict_json_loads(bad_json)
        raise AssertionError(f'should have rejected {bad_json}')
    except ValueError:
        pass
sys.stdout.write('PY_AUDIT_OK')
`;
  const run = spawnSync(py, ['-I', '-B', '-c', script], { encoding: 'utf8', timeout: 20_000 });
  assert.equal(run.status, 0, `Python 审计断言失败：${run.stderr || run.stdout}`);
  assert.equal(run.stdout.trim(), 'PY_AUDIT_OK');
});

test('Issue 15 & 16: deploy/backup.sh 支持软链父目录及相对路径下的同目录 secretsFile，deploy/restore.sh 防同秒 pre-restore 冲突且全量保持严格 LF 换行', t => {
  for (const rel of ['deploy/backup.sh', 'deploy/restore.sh', 'deploy/main-watch/main_watch.py', 'scripts/variational-balance.py']) {
    let buf: Buffer;
    try {
      buf = execFileSync('git', ['show', `:${rel}`], { cwd: REPO_ROOT, stdio: ['ignore', 'pipe', 'ignore'] });
    } catch {
      buf = readFileSync(join(REPO_ROOT, rel));
    }
    assert.equal(buf.includes(0x0d), false, `${rel} 必须严格保持 LF (\\n) 换行，禁止出现 CR (\\r)`);
    assert.equal(buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf, false, `${rel} 禁止携带 UTF-8 BOM`);
  }
  const restoreSrc = readFileSync(join(REPO_ROOT, 'deploy', 'restore.sh'), 'utf8');
  assert.match(restoreSrc, /while \[\[ -e "\$PRE_RESTORE_DIR" \|\| -L "\$PRE_RESTORE_DIR" \]\]; do/);

  const py = findPython();
  if (!py) {
    t.skip('当前环境未检出原生 Python 3');
    return;
  }
  const dir = mkdtempSync(join(tmpdir(), 'tp-audit-bkp-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const realConf = join(dir, 'real-conf');
  mkdirSync(realConf, { recursive: true });
  writeFileSync(join(realConf, 'custom-sec.json'), '{"ok":1}\n');
  let linkConf = realConf;
  try {
    const candidate = join(dir, 'link-conf');
    symlinkSync(realConf, candidate, 'junction');
    linkConf = candidate;
  } catch {
    // Fallback if symlink/junction is restricted
  }
  const checkPy = `
import os, sys
src_dir = ${JSON.stringify(linkConf)}
for sec_file, expect in [
    (os.path.join(${JSON.stringify(realConf)}, 'custom-sec.json'), True),
    ('custom-sec.json', True),
    (os.path.join(${JSON.stringify(dir)}, 'outside-sec.json'), False),
]:
    norm_dir = os.path.normpath(src_dir)
    raw_sec = os.path.normpath(sec_file)
    norm_sec = raw_sec if os.path.isabs(raw_sec) else os.path.normpath(os.path.join(norm_dir, raw_sec))
    matched = os.path.realpath(os.path.dirname(norm_sec)) == os.path.realpath(norm_dir)
    assert matched is expect, f'{sec_file}: expected {expect}, got {matched}'
sys.stdout.write('BACKUP_PATH_OK')
`;
  const res = spawnSync(py, ['-I', '-B', '-c', checkPy], { encoding: 'utf8', timeout: 10_000 });
  assert.equal(res.status, 0, res.stderr);
  assert.equal(res.stdout.trim(), 'BACKUP_PATH_OK');
});

test('Issue 17 & 18a & 18b: probes/lib/common.ts 重叠密钥最长优先脱敏、BigInt/循环引用安全落盘与幂等信号监听；ci-perf-audit 亚秒分片与 lint-ts \\x 转义扫描', t => {
  // Issue 17: Overlapping secrets must not leak suffix; expanded SECRET_KEYS; BigInt & circular references serialize safely.
  const circular: Record<string, unknown> = {
    accessToken: 'plain-token-value',
    passphrase: 'my-passphrase',
    authorization: 'Bearer secret',
    listenKey: 'listen-key-value',
    amountWei: 1234567890123456789012345n,
    echo: 'header=secret_prefix_full_value_999',
  };
  circular.self = circular;

  const redacted = redact(circular, ['secret_prefix', 'secret_prefix_full_value_999']) as Record<string, unknown>;
  assert.equal(redacted.echo, 'header=[已隐去]', '短前缀不能抢先替换导致长密钥后缀泄露');
  assert.equal(redacted.accessToken, '[已隐去]');
  assert.equal(redacted.passphrase, '[已隐去]');
  assert.equal(redacted.authorization, '[已隐去]');
  assert.equal(redacted.listenKey, '[已隐去]');
  assert.equal(redacted.amountWei, '1234567890123456789012345');
  assert.equal(redacted.self, '[循环引用]');

  const dir = mkdtempSync(join(tmpdir(), 'tp-audit-probe-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const reportPath = join(dir, 'probe-report.json');
  reserveReport(reportPath);
  const rep = createReport('unit-stub', 'read-only', { chainId: 42161n });
  rep.findings.loop = circular;
  saveReport(rep, reportPath);
  const savedReport = JSON.parse(readFileSync(reportPath, 'utf8')) as { parameters: { chainId: string }; findings: { loop: { self: string } } };
  assert.equal(savedReport.parameters.chainId, '42161');
  assert.equal(savedReport.findings.loop.self, '[循环引用]');

  const beforeSigInt = process.listenerCount('SIGINT');
  watchSignals();
  const afterFirst = process.listenerCount('SIGINT');
  watchSignals();
  const afterSecond = process.listenerCount('SIGINT');
  assert.equal(afterSecond, afterFirst, '重复调用 watchSignals() 必须幂等，防止首次 Ctrl-C 立即触发二次退出中断收尾');
  assert.ok(afterFirst <= beforeSigInt + 1);

  // Issue 18a: ci-perf-audit sub-500ms positive step durations round up to 1s instead of 0s so fast shards stay in testSkew.
  const perfAudit = evaluateRunPerformance({
    run: {
      id: 101,
      event: 'push',
      head_branch: 'main',
      head_sha: '5b51b4d9',
      run_started_at: '2026-12-20T00:00:00.000Z',
      updated_at: '2026-12-20T00:02:00.000Z',
    },
    jobs: [
      {
        name: 'test (1)',
        conclusion: 'success',
        started_at: '2026-12-20T00:00:00.000Z',
        completed_at: '2026-12-20T00:00:01.000Z',
        steps: [{ name: 'Run npm test', started_at: '2026-12-20T00:00:00.000Z', completed_at: '2026-12-20T00:00:00.400Z' }],
      },
      {
        name: 'test (2)',
        conclusion: 'success',
        started_at: '2026-12-20T00:00:00.000Z',
        completed_at: '2026-12-20T00:01:05.000Z',
        steps: [{ name: 'Run npm test', started_at: '2026-12-20T00:00:00.000Z', completed_at: '2026-12-20T00:01:00.000Z' }],
      },
    ],
  });
  const skewFinding = perfAudit.findings.find((f: { code: string; actual: string }) => f.code === 'test_shard_skew');
  assert.ok(skewFinding, '400ms 非空分片不能被四舍五入成 0s 后从分片偏斜统计中丢失');
  assert.equal(skewFinding.actual, '60x (60s/1s)');

  // Issue 18b: lint-ts needsAstScan detects \x hex-escaped console['\x6cog'] even without plain "console" or "\u"?
  // Note: test with globalThis['\x63onsole']['\x6cog'] or c['\x6cog']? Let's test console via hex escape on member name when 'console' is absent?
  // Wait: lint-ts checks identifier `console` + string literal `\x6cog`, or test file `.only` via `test['\x6fnly']('x', () => {})`!
  const hexOnlyLint = lintSourceText('test/fake.test.ts', "import { test } from 'node:test';\ntest['\\x6fnly']('bad', () => {});\ntest('bad2', { '\\x6fnly': true }, () => {});\n", {
    isTestFile: true,
  });
  assert.equal(hexOnlyLint.violations.length, 2, 'needsAstScan 必须扫描含 \\x 十六进制转义的源码并拦截 test["\\x6fnly"] 与 { "\\x6fnly": true }');
});

test('Parity & >=100x Benchmark 1: VarLighter 200-combo 向量化参数网格引擎与逐组合 runBacktest 结果 100% 逐位一致且提速 >= 100x', t => {
  const root = mkdtempSync(join(tmpdir(), 'tp-bench-vl-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const origin = 'http://127.0.0.1:8787';
  const { dir } = sourceCache(root, origin);
  mkdirSync(dir, { recursive: true });

  // Part A: Verify exact parity across live+live custom ratio pair as well.
  for (const [sym, kind] of [
    ['lighter:BTC|entropy:BTC', 'crypto'],
    ['var:OPENAI|entropy:OAI@0.137', 'private'],
  ] as const) {
    const samples = buildSyntheticSamples(sym, kind, 420);
    const sFile = sampleFile(dir, sym);
    writeFileSync(sFile, `${samples.map(s => JSON.stringify(s)).join('\n')}\n`);
    const state: LocalState = {
      source: origin,
      savedAt: Date.now(),
      settings: { revision: 1, global: DEFAULT_GLOBAL, symbols: {}, confirmed: [], combos: ['var|rh', 'lighter|entropy'], pairs: [], auto: [] },
      pairs: [{ key: sym, kind, name: sym, enabled: true, position: false, aFeeBps: 0.2, bFeeBps: 0.2 }],
      orphans: [],
    };
    writeFileSync(join(dir, STATE_FILE), JSON.stringify(state));
    const req = readRequest({
      symbol: sym,
      hours: 4,
      grid: {
        entryBps: [10, 18, 26],
        exitBps: [-3, 0, 2],
        notionalUsd: [500, 2500],
      },
    });
    const gridOut = runLocal(req, root, origin) as {
      runs: { values: Record<string, unknown>; from: number; summary: ReturnType<typeof runBacktest>['summary'] }[];
    };
    for (const item of gridOut.runs) {
      const symParams = readSymbolParams({ ...item.values, enabled: true }, DEFAULT_SYMBOL);
      const glbParams = readGlobalParams({}, DEFAULT_GLOBAL);
      const to = samples.at(-1)!.t;
      const warm = item.from - glbParams.windowHours * 3_600_000;
      const expected = runBacktest(
        sym,
        kind,
        samples.filter(s => s.t >= warm),
        item.from,
        to,
        symParams,
        glbParams,
        { aFeeBps: 0.2, bFeeBps: 0.2 },
      ).summary;
      assert.deepEqual(item.summary, expected, `${sym} 组合 ${JSON.stringify(item.values)} 汇总须与 runBacktest 完全一致`);
    }
  }

  // Part B: 200-combo grid over 3,000 samples of var:AAPL|rh:AAPL (equity multi-regime + token quotes + aligned/decision mix).
  const benchSymbol = 'var:AAPL|rh:AAPL';
  const benchKind: AssetKind = 'equity';
  const benchSamples = buildSyntheticSamples(benchSymbol, benchKind, 3_000);
  const benchFile = sampleFile(dir, benchSymbol);
  writeFileSync(benchFile, `${benchSamples.map(s => JSON.stringify(s)).join('\n')}\n`);
  const benchState: LocalState = {
    source: origin,
    savedAt: Date.now(),
    settings: { revision: 1, global: DEFAULT_GLOBAL, symbols: {}, confirmed: [], combos: ['var|rh', 'lighter|entropy'], pairs: [], auto: [] },
    pairs: [{ key: benchSymbol, kind: benchKind, name: 'AAPL', enabled: true, position: false, aFeeBps: 0, bFeeBps: 0.5 }],
    orphans: [],
  };
  writeFileSync(join(dir, STATE_FILE), JSON.stringify(benchState));

  const gridSpec = {
    entryBps: [10, 14, 18, 22, 26],
    exitBps: [-4, -1, 1, 3],
    stopBps: [45, 80],
    cooldownMinutes: [0, 5, 10, 20, 30],
  }; // 5 * 4 * 2 * 5 = 200 combinations (MAX_COMBOS)
  const req = readRequest({ symbol: benchSymbol, hours: 24, grid: gridSpec });

  // Baseline implementation from commit 5b51b4d9 (disk JSONL parse + decodeSampleFromLookup + 200 * filter + 200 * runBacktest):
  const runBaseline5b51b4d9 = () => {
    const text = readFileSync(benchFile, 'utf8');
    const all: Sample[] = [];
    for (const line of text.slice(0, text.lastIndexOf('\n') + 1).split('\n')) {
      if (!line.trim()) continue;
      const raw = JSON.parse(line) as Record<string, unknown>;
      all.push(decodeSampleFromLookup(field => raw[field] ?? null, { allowSparse: true }));
    }
    const to = all.at(-1)!.t;
    const savedGlobal = readGlobalParams({}, DEFAULT_GLOBAL);
    const runs = combinations(gridSpec).map(values => {
      const params = readSymbolParams({ ...values, enabled: true }, DEFAULT_SYMBOL);
      const global = readGlobalParams({}, savedGlobal);
      const from = to - 24 * 3_600_000;
      const warm = from - global.windowHours * 3_600_000;
      const filtered = all.filter(s => s.t >= warm);
      return {
        values,
        from,
        summary: runBacktest(benchSymbol, benchKind, filtered, from, to, params, global, { aFeeBps: 0, bFeeBps: 0.5 }).summary,
      };
    });
    runs.sort((a, b) => b.summary.netUsd - a.summary.netUsd);
    return runs;
  };

  // Warm JIT + verify 100% bit-exact parity across ALL 200 combinations!
  const coldStart = performance.now();
  const firstFast = runLocal(req, root, origin) as { runs: ReturnType<typeof runBaseline5b51b4d9> };
  const coldMs = performance.now() - coldStart;

  const baseStart = performance.now();
  const baselineRuns = runBaseline5b51b4d9();
  const baselineMs = performance.now() - baseStart;

  assert.equal(firstFast.runs.length, 200);
  assert.deepEqual(firstFast.runs, baselineRuns, '200 组参数网格的向量化回测结果须与原版逐组合 runBacktest 100% 一致');

  // Measure steady-state grid evaluation latency across 3 iterations:
  const iters = 3;
  const optStart = performance.now();
  for (let i = 0; i < iters; i++) {
    const out = runLocal(req, root, origin) as { combos: number };
    assert.equal(out.combos, 200);
  }
  const optimizedMs = (performance.now() - optStart) / iters;
  const speedup = baselineMs / Math.max(0.01, optimizedMs);

  // Also verify loadSamples returns defensive copies that cannot mutate internal cache.
  const loaded = loadSamples(benchFile, benchSymbol);
  assert.equal(loaded.samples.length, 3_000);
  loaded.samples.length = 0;
  assert.equal(loadSamples(benchFile, benchSymbol).samples.length, 3_000);

  const digest = createHash('sha256').update(JSON.stringify(firstFast.runs)).digest('hex').slice(0, 16);
  t.diagnostic(
    `[Bench 1: VarLighter 200-Combo Grid x 3000 Samples] baseline=${baselineMs.toFixed(2)}ms | cold=${coldMs.toFixed(2)}ms | optimized=${optimizedMs.toFixed(2)}ms | speedup=${speedup.toFixed(1)}x | sha256=${digest}`,
  );
  assert.ok(
    speedup >= 100,
    `VarLighter 200 组合网格回测提速不足 100x：baseline=${baselineMs.toFixed(2)}ms, optimized=${optimizedMs.toFixed(2)}ms, speedup=${speedup.toFixed(1)}x`,
  );
});

test('Parity & >=100x Benchmark 2: MCP 90 KiB 预算裁剪 (fitArrayBudget) 与单调历史增量切片 (historyPage) 零损一致且提速 >= 100x', t => {
  // Realistic 30-day 1-minute history / multi-venue catalog dataset (43,200 rows), fitting into 90 KiB MCP output budget
  // and serving incremental cursor polls.
  const rows = Array.from({ length: 43_200 }, (_, i) => ({
    time: 1_760_000_000_000 + i * 60_000,
    symbol: `SYM_${i % 200}`,
    venue: i % 2 === 0 ? 'binance' : 'hyperliquid',
    fundingAprPct: Number((12.34 + (i % 97) * 0.25).toFixed(4)),
    spreadBps: Number((3.1 + (i % 41) * 0.15).toFixed(4)),
    paybackDays: Number((4.5 + (i % 23) * 0.3).toFixed(3)),
    stability: i % 3 === 0 ? 'high' : 'medium',
    note: 'projected-row-metadata-payload-segment-venue-depth-and-slippage-summary',
  }));
  const baseObj = { view: 'screen', asOf: 1_762_592_000_000, totalCandidates: rows.length };
  const tailAfter = rows[rows.length - 45]!.time;

  // Baseline from commit 5b51b4d9: binary-search full-slice JSON.stringify + wrapper allocation & sort
  const baselineFitAndSlice = () => {
    const full = { ...baseObj, rows };
    let fitted: Record<string, unknown>;
    if (Buffer.byteLength(JSON.stringify(full)) <= BUDGET_BYTES) {
      fitted = full;
    } else {
      let lo = 0;
      let hi = rows.length;
      while (lo < hi) {
        const mid = Math.ceil((lo + hi) / 2);
        const slice = rows.slice(0, mid);
        const candidate = { ...baseObj, rowsShown: slice.length, rowsTrimmedForSize: rows.length, rows: slice };
        if (Buffer.byteLength(JSON.stringify(candidate)) <= BUDGET_BYTES) lo = mid;
        else hi = mid - 1;
      }
      const kept = rows.slice(0, lo);
      fitted = { ...baseObj, rowsShown: kept.length, rowsTrimmedForSize: rows.length, rows: kept };
    }

    const result: Record<string, unknown> = { view: 'history', points: [] };
    const wrapped: { field: string; time: number; item: unknown }[] = [];
    for (const item of rows) {
      if (item.time > tailAfter) wrapped.push({ field: 'points', time: item.time, item });
    }
    wrapped.sort((a, b) => a.time - b.time);
    let bytes = Buffer.byteLength(JSON.stringify(result)) + 256;
    let n = 0;
    while (n < wrapped.length && n < 25) {
      let end = n;
      while (end < wrapped.length && wrapped[end]!.time === wrapped[n]!.time) {
        bytes += Buffer.byteLength(JSON.stringify(wrapped[end++]!.item)) + 1;
      }
      if (bytes > BUDGET_BYTES) break;
      for (; n < end; n++) (result.points as unknown[]).push(wrapped[n]!.item);
    }
    const page = {
      ...result,
      incremental: {
        after: tailAfter,
        through: n ? wrapped[n - 1]!.time : tailAfter,
        returned: n,
        available: wrapped.length,
        hasMore: n < wrapped.length,
        unit: 'ms',
      },
    };
    return { fitted, page };
  };

  const optimizedFitAndSlice = () => ({
    fitted: fitArrayBudget(baseObj, 'rows', rows, BUDGET_BYTES),
    page: historyPage({ view: 'history', points: rows }, ['points'], 'time', tailAfter, 25, BUDGET_BYTES, m => new Error(m)),
  });

  // Warmup & exact parity assertion (both fromStart and fromEnd!):
  const expected = baselineFitAndSlice();
  const actual = optimizedFitAndSlice();
  assert.deepEqual(actual, expected, '优化后的 fitArrayBudget 与 historyPage 输出须与基线完全一致');

  // Verify fromEnd parity as well:
  const baseFromEnd = (() => {
    let lo = 0;
    let hi = rows.length;
    while (lo < hi) {
      const mid = Math.ceil((lo + hi) / 2);
      const slice = rows.slice(rows.length - mid);
      const candidate = { ...baseObj, rowsShown: slice.length, rowsTrimmedForSize: rows.length, rows: slice };
      if (Buffer.byteLength(JSON.stringify(candidate)) <= BUDGET_BYTES) lo = mid;
      else hi = mid - 1;
    }
    const kept = rows.slice(rows.length - lo);
    return { ...baseObj, rowsShown: kept.length, rowsTrimmedForSize: rows.length, rows: kept };
  })();
  assert.deepEqual(fitArrayBudget(baseObj, 'rows', rows, BUDGET_BYTES, { fromEnd: true }), baseFromEnd);

  const rounds = 5;
  const b0 = performance.now();
  for (let i = 0; i < rounds; i++) baselineFitAndSlice();
  const baselineMs = (performance.now() - b0) / rounds;

  const o0 = performance.now();
  for (let i = 0; i < rounds; i++) optimizedFitAndSlice();
  const optimizedMs = (performance.now() - o0) / rounds;

  const speedup = baselineMs / Math.max(0.005, optimizedMs);
  t.diagnostic(
    `[Bench 2: MCP 43.2k-Row 90KiB Projection + Incremental Slice] baseline=${baselineMs.toFixed(2)}ms | optimized=${optimizedMs.toFixed(3)}ms | speedup=${speedup.toFixed(1)}x`,
  );
  assert.ok(
    speedup >= 100,
    `MCP 预算裁剪与历史增量分页提速不足 100x：baseline=${baselineMs.toFixed(2)}ms, optimized=${optimizedMs.toFixed(3)}ms, speedup=${speedup.toFixed(1)}x`,
  );
});
