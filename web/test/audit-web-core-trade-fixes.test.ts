import { quoteExpiryDelay } from '../src/chain-arb/chain-arb-form.ts';
// Shard 7 (web-core-trade) comprehensive bug-fix & failure-path regression suite.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import type { ApyxHistoryView } from '../../src/apyx/model.ts';
import type { Market } from '../../src/crossex/market.ts';
import type { AdaptiveSnapshot, ArbHistoryPoint } from '../../src/varlighter/arb-adaptive.ts';
import { api, ApiError, writeTradeRequest } from '../src/api.ts';
import {
  buildMorphoPlotData,
  buildPricePlotData,
  buildRatioPlotData,
  fmtCompactUsd,
  fmtSignedFractionPct,
  fmtSignedPct,
} from '../src/apyx-form.ts';
import { num as cxNum } from '../src/crossex/crossex-form.ts';
import { classifyStepUpFailure } from '../src/crossex/crossex-write.ts';
import { displayBook, newestChange, validBook } from '../src/crossex/use-crossex-books.ts';
import { topSpread } from '../src/crossex/spread-series.ts';
import { parsePendingTradeRequests, pendingTradeRequests, submitDomainTrade } from '../src/domain-trade-requests.ts';
import { fixed2 } from '../src/dual-leg/hynix-balance.ts';
import { compareDecimal } from '../src/dual-leg/oil-rules-form.ts';
import {
  discoverBrowserWallets,
  fetchBrowserTxReceiptOnce,
  type DiscoveredBrowserWallet,
  type Eip1193Provider,
} from '../src/eth-browser-wallet.ts';
import { formatBp, formatIntegerShares, formatSignedPct, formatUsd, formatUsd4 } from '../src/exdiv-arb/exdiv-arb-form.ts';
import { compactUsd as mevCompactUsd, usd as mevUsd } from '../src/mev/mev-form.ts';
import {
  formatNativeMoney,
  formatNativePercent,
  formatNativePrice,
  makeNativeTicket,
  type NativeForm,
} from '../src/native-spread/native-spread-form.ts';
import { classifyNativeAccountWriteFailure } from '../src/native-spread/native-venue-account.ts';
import { isPreDispatchAuthRejection } from '../src/shared/pre-dispatch-rejection.ts';
import {
  attachStepUpHost,
  clearStepUpToken,
  createStepUpClient,
  StepUpCancelledError,
  StepUpUnavailableError,
} from '../src/shared/step-up-client.ts';
import { createTradeRequestTracker } from '../src/shared/trade-request-client.ts';
import {
  bandPath,
  clampedBandY,
  createHoverStore,
  dotsPath,
  fixedAxis,
  inPlotDomain,
  linePath,
  nearestTimeIndex,
  niceAxis,
} from '../src/svg-plot-geometry.ts';
import { arbAxisBounds, arbMiniSparkGeometry, resolveArbHudState } from '../src/varlighter/varlighter-arb-viz.ts';
import {
  bps as vlBps,
  formatCurrencyAmount,
  signedCurrencyAmount,
  signedUsd as vlSignedUsd,
  usd as vlUsd,
} from '../src/varlighter/varlighter-form.ts';

const SRC_DIR = join(import.meta.dirname, '../src');

test('#1 Pre-dispatch Step-Up abort / merged-flight factor mismatch / totp_file_invalid never self-lock numbered trade slots', async t => {
  // 1a. Merged Step-Up flight resolving with incompatible factor throws StepUpUnavailableError (pre-dispatch)
  const client = createStepUpClient({ hasDocument: () => true });
  let activeId = 0;
  client.attachStepUpHost(prompt => {
    if (prompt) activeId = prompt.id;
  });
  const pTotp = client.requestStepUp({ label: '开实盘', methods: ['totp'] });
  const pPwdOnly = client.requestStepUp({ label: '改密校验', methods: ['password'] });
  client.completeStepUp({ token: 'tok-1', expiresAt: Date.now() + 60_000, method: 'totp' }, activeId);

  const resolved = await pTotp;
  assert.equal(resolved.token, 'tok-1');
  await assert.rejects(
    pPwdOnly,
    (err: unknown) => err instanceof StepUpUnavailableError
      && isPreDispatchAuthRejection(err)
      && /登录密码/.test(err.message),
  );

  // 1b. 403 totp_file_invalid is classified as pre-dispatch & unrecoverable Step-Up failure
  const totpErr = new ApiError('totp.json 权限过宽', 403, 'totp_file_invalid');
  assert.equal(isPreDispatchAuthRejection(totpErr), true);
  assert.deepEqual(classifyStepUpFailure(totpErr), {
    kind: 'unrecoverable',
    message: 'totp.json 权限过宽',
  });
  const nativeFailure = classifyNativeAccountWriteFailure(totpErr);
  assert.equal(nativeFailure.expired, false);
  if (!nativeFailure.expired) assert.equal(nativeFailure.needsReload, false);

  // 1c. Aborting signal while Step-Up modal is waiting (before replay) throws StepUpCancelledError and releases numbered trade slots
  const values = new Map<string, string>();
  const keys = ['location', 'sessionStorage'] as const;
  const originals = keys.map(k => Object.getOwnPropertyDescriptor(globalThis, k));
  Object.defineProperties(globalThis, {
    location: { configurable: true, value: { pathname: `/stepup-abort-${crypto.randomUUID()}` } },
    sessionStorage: {
      configurable: true,
      value: {
        getItem: (k: string) => values.get(k) ?? null,
        setItem: (k: string, v: string) => { values.set(k, v); },
        removeItem: (k: string) => { values.delete(k); },
      },
    },
  });
  const ctrl = new AbortController();
  const detach = attachStepUpHost(prompt => {
    if (prompt) queueMicrotask(() => ctrl.abort());
  });
  t.after(() => {
    detach();
    clearStepUpToken();
    keys.forEach((k, idx) => {
      if (originals[idx]) Object.defineProperty(globalThis, k, originals[idx]!);
      else Reflect.deleteProperty(globalThis, k);
    });
  });

  let statusLookups = 0;
  t.mock.method(globalThis, 'fetch', async (input: string | URL | Request) => {
    const url = String(input);
    if (url.startsWith('/api/trade-requests/v1/status')) {
      statusLookups++;
      return Response.json({ version: 1, state: 'unknown' });
    }
    return Response.json(
      { code: 'step_up_required', label: '启动实盘', methods: ['totp'], message: '需要二次校验' },
      { status: 403 },
    );
  });

  await assert.rejects(
    submitDomainTrade(
      'mev',
      'live-start',
      requestId => writeTradeRequest('/api/mev/live/start', { requestId }, { signal: ctrl.signal }),
      { accepts: () => true },
    ),
    (err: unknown) => err instanceof StepUpCancelledError && isPreDispatchAuthRejection(err),
  );
  assert.equal(statusLookups, 0, 'pre-replay abort must not poll unknown request status');
  assert.deepEqual(parsePendingTradeRequests(pendingTradeRequests('mev')), [], 'trade slot must be immediately released');

  // Verify trade-request-client tracker also releases slot on totp_file_invalid
  const trackerStore = new Map<string, string>();
  const tracker = createTradeRequestTracker({
    storage: () => ({
      getItem: k => trackerStore.get(k) ?? null,
      setItem: (k, v) => { trackerStore.set(k, v); },
      removeItem: k => { trackerStore.delete(k); },
    }),
    read: async () => ({ state: 'unknown' }),
  });
  await assert.rejects(
    tracker.submit(
      { slot: 'oil:confirm', label: '原油确认', domain: 'execution', operation: 'confirm' },
      async () => { throw totpErr; },
    ),
    (caught: unknown) => caught === totpErr,
  );
  assert.equal(tracker.has('oil:confirm'), false);
  // Ensure api export remains callable on normal 204
  t.mock.restoreAll();
  await t.test('normal 204 write still resolves empty object', async sub => {
    sub.mock.method(globalThis, 'fetch', async () => new Response(null, { status: 204 }));
    assert.deepEqual(await api('/api/confirm', { body: { previewId: 'p1' } }), {});
  });
});

test('#2 svg-plot-geometry niceAxis & fixedAxis handle overflow spans, subnormal spans, invalid count, and timestamp-offset domains without NaN or duplicate ticks', () => {
  // Overflow span (-1e308 .. 1e308)
  const huge = niceAxis(-1e308, 1e308, 5);
  assert.ok(Number.isFinite(huge.domain[0]) && Number.isFinite(huge.domain[1]));
  assert.ok(huge.domain[1] > huge.domain[0]);
  assert.ok(huge.ticks.every(Number.isFinite));

  // Subnormal span (0 .. 1e-320)
  const tiny = niceAxis(0, 1e-320, 5);
  assert.ok(Number.isFinite(tiny.domain[0]) && Number.isFinite(tiny.domain[1]));
  assert.ok(tiny.domain[1] > tiny.domain[0]);
  assert.ok(tiny.ticks.length >= 2 && tiny.ticks.every(Number.isFinite));

  // High-offset timestamp domain (|min| / step > 1e10) must keep distinct ascending ticks
  const ts = niceAxis(1_700_000_000_000, 1_700_000_000_500, 5);
  assert.ok(ts.domain[1] > ts.domain[0]);
  assert.equal(new Set(ts.ticks).size, ts.ticks.length, 'timestamp ticks must not collapse to duplicates');
  for (let i = 1; i < ts.ticks.length; i++) {
    assert.ok(ts.ticks[i]! > ts.ticks[i - 1]!);
  }

  // Ultra-tight near-ULP offset domain must not emit duplicate keys or zero-width domain
  const ulp = niceAxis(1000, 1000 + 1e-13, 5);
  assert.ok(ulp.domain[1] > ulp.domain[0]);
  assert.equal(new Set(ulp.ticks).size, ulp.ticks.length);

  // Invalid / non-finite count
  const badCount = fixedAxis(0, 100, Number.NaN);
  assert.deepEqual(badCount.domain, [0, 100]);
  assert.ok(badCount.ticks.every(Number.isFinite));
});

test('#3 svg-plot-geometry linePath, bandPath, dotsPath, inPlotDomain & clampedBandY never emit NaN or Infinity into SVG attributes', () => {
  const dirtyRows = [
    { time: 0, hi: 10, lo: 2 },
    { time: Number.NaN, hi: 12, lo: 3 },
    { time: 1, hi: 15, lo: 5 },
    { time: 2, hi: Number.POSITIVE_INFINITY, lo: 4 },
    { time: 3, hi: 20, lo: 6 },
  ];
  const badScaleX = (t: number) => (t === 1 ? Number.NaN : t * 10);
  const scaleY = (v: number) => 100 - v;

  for (const d of [
    linePath(dirtyRows, 'hi', badScaleX, scaleY, false),
    linePath(dirtyRows, 'hi', badScaleX, scaleY, true),
    linePath(dirtyRows, 'hi', badScaleX, scaleY, false, 'monotone'),
    bandPath(dirtyRows, 'hi', 'lo', badScaleX, scaleY, false),
    bandPath(dirtyRows, 'hi', 'lo', badScaleX, scaleY, true),
    bandPath(dirtyRows, 'hi', Number.NaN, t => t * 10, scaleY, false),
    dotsPath(dirtyRows, 'hi', badScaleX, scaleY),
  ]) {
    assert.equal(/NaN|Infinity/.test(d), false, `SVG path must never contain NaN/Infinity: ${d}`);
  }

  assert.equal(inPlotDomain(Number.NaN, [0, 10]), false);
  assert.deepEqual(clampedBandY(Number.NaN, 10, scaleY, 10, 90), { y: 10, height: 0 });
  assert.deepEqual(clampedBandY(2, 8, () => Number.POSITIVE_INFINITY, 90, 10), { y: 10, height: 0 });
});

test('#4 SvgPlot hover store & nearestTimeIndex reject NaN hover lock and invalid Date crashes', () => {
  const store = createHoverStore();
  let notifications = 0;
  store.subscribe(() => { notifications++; });

  store.set(Number.NaN);
  assert.equal(store.get(), null);
  assert.equal(notifications, 0, 'NaN hover input must normalize to null without spurious render loops');

  store.set(1_000);
  assert.equal(store.get(), 1_000);
  assert.equal(notifications, 1);

  store.set(Number.POSITIVE_INFINITY);
  assert.equal(store.get(), null);
  assert.equal(notifications, 2);

  const rows = [{ time: 100 }, { time: 200 }, { time: 300 }];
  assert.equal(nearestTimeIndex(rows, Number.NaN), -1);
  assert.equal(nearestTimeIndex(rows, 210), 1);

  const svgPlotSrc = readFileSync(join(SRC_DIR, 'svg-plot.tsx'), 'utf8');
  assert.match(svgPlotSrc, /Number\.isFinite\(d\.getTime\(\)\)/);
  assert.match(svgPlotSrc, /!\(rect\.width > 0\) \|\| !\(plotWidth > 0\)/);
});

test('#5 eth-browser-wallet discoverBrowserWallets upgrades legacy window.ethereum placeholder when async EIP-6963 arrives & rejects unsafe receipt blockNumber', async t => {
  const listeners = new Map<string, Set<(ev: Event) => void>>();
  const provider: Eip1193Provider = {
    async request({ method }) {
      if (method === 'eth_chainId') return '0x1';
      if (method === 'eth_getTransactionReceipt') {
        return {
          status: '0x1',
          // Exceeds Number.MAX_SAFE_INTEGER -> must not produce unsafe float
          blockNumber: '0x1ffffffffffffff',
          contractAddress: null,
        };
      }
      return null;
    },
  };
  const secondProvider: Eip1193Provider = {
    async request() { return null; },
  };

  const origWin = Object.getOwnPropertyDescriptor(globalThis, 'window');
  Object.defineProperty(globalThis, 'window', {
    configurable: true,
    value: {
      ethereum: provider,
      addEventListener(type: string, fn: (ev: Event) => void) {
        if (!listeners.has(type)) listeners.set(type, new Set());
        listeners.get(type)!.add(fn);
      },
      removeEventListener(type: string, fn: (ev: Event) => void) {
        listeners.get(type)?.delete(fn);
      },
      dispatchEvent() { return true; },
    },
  });
  t.after(() => {
    if (origWin) Object.defineProperty(globalThis, 'window', origWin);
    else Reflect.deleteProperty(globalThis, 'window');
  });

  let latest: DiscoveredBrowserWallet[] = [];
  const stop = discoverBrowserWallets(w => { latest = w; });
  try {
    assert.equal(latest.length, 1);
    assert.equal(latest[0]!.rdns, '');
    assert.match(latest[0]!.id, /^legacy-0-/);

    const selected = latest[0]!.id;
    // Async EIP-6963 announce arrives for the SAME provider reference -> must upgrade in place!
    const announceSet = listeners.get('eip6963:announceProvider') ?? new Set();
    const ev1 = new CustomEvent('eip6963:announceProvider', {
      detail: {
        info: { uuid: 'rabby-uuid', name: 'Rabby Wallet', rdns: 'io.rabby' },
        provider,
      },
    });
    for (const fn of announceSet) fn(ev1);

    assert.equal(latest.length, 1);
    assert.equal(latest[0]!.id, selected);
    assert.equal(latest[0]!.name, 'Rabby Wallet');
    assert.equal(latest[0]!.rdns, 'io.rabby');

    // A colliding ID from a different provider must not overwrite Rabby
    const ev2 = new CustomEvent('eip6963:announceProvider', {
      detail: {
        info: { uuid: selected, name: 'Other Wallet', rdns: 'io.other' },
        provider: secondProvider,
      },
    });
    for (const fn of announceSet) fn(ev2);
    assert.equal(latest.length, 2);
    assert.notEqual(latest[0]!.id, latest[1]!.id);
    stop();
    Object.assign(provider, { providers: [secondProvider, provider] });
    const stopTwo = discoverBrowserWallets(w => { latest = w; });
    try {
      const ids = latest.map(w => w.id);
      assert.equal(ids.length, 2);
      for (const fn of announceSet) fn(ev1);
      assert.deepEqual(latest.map(w => w.id), ids);
      assert.equal(latest.find(w => w.id === ids[1])?.provider, provider);
      assert.equal(latest[1]!.rdns, 'io.rabby');
    } finally { stopTwo(); }
  } finally {
    stop();
  }

  const receipt = await fetchBrowserTxReceiptOnce(provider, `0x${'a'.repeat(64)}`);
  assert.ok(receipt);
  assert.equal(receipt.status, 'confirmed');
  assert.equal(receipt.blockNumber, null, 'non-safe-integer blockNumber must be sanitized to null');
});

test('#6 useFlashLoopConsole invalidates independent RPC snapshot on effectiveOffline toggle and guards busy lock release', () => {
  const src = readFileSync(join(SRC_DIR, 'apyx-loop/useFlashLoopConsole.ts'), 'utf8');
  assert.match(
    src,
    /indepCtrl\.invalidate\('应急恢复模式已切换，独立节点快照已作废',\s*\{\s*onlyIfActive:\s*true\s*\}\)/,
  );
  assert.match(src, /bindingFingerprintRef\.current !== startBindingFp/);
  assert.match(src, /if \(busyRef\.current === 'ro-rpc'\)/);
  assert.match(src, /if \(busyRef\.current === busyKey\)/);
});

test('#7 apyx-form handles 35,000+ history samples without call-stack overflow, sorts out-of-order samples, and avoids signed-zero labels', () => {
  assert.equal(fmtSignedPct(-0.001, 2), '0.00%');
  assert.equal(fmtSignedPct(0.001, 2), '0.00%');
  assert.equal(fmtSignedFractionPct(-0.00001, 2), '0.00%');
  assert.equal(fmtSignedFractionPct(0.00001, 2), '0.00%');
  assert.equal(fmtCompactUsd(-0.001), '$0.00');
  assert.equal(fmtCompactUsd(-12.5), '-$12.50');

  const baseSample = (at: number, idx: number) => ({
    at,
    cappedCr: 0.99,
    apxUsd: 0.985 + (idx % 11) * 0.0005,
    strcUsd: 98.5,
    apxToCr: 0.995,
    apyToVault: 0.998,
    apyToNav: 0.994,
    morphoUsdcUtil: 0.72,
    morphoApxUtil: 0.51,
    morphoUsdcBorrowApy: 0.08,
    morphoApxBorrowApy: 0.05,
    curveApxUsdcShare: 0.5,
    apyVaultRate: 1.04,
    apxTotalSupply: 1_000_000,
  });

  // 35,000 samples (140,000 values across 4 Morpho series -> previously threw RangeError: Maximum call stack size exceeded)
  const samples = Array.from({ length: 35_000 }, (_, i) => baseSample(1_700_000_000_000 + i * 1_000, i));
  // Swap two items to verify out-of-order input sorting
  const tmp = samples[10]!;
  samples[10] = samples[2]!;
  samples[2] = tmp;

  const history: ApyxHistoryView = {
    range: 'all',
    from: 1_700_000_000_000,
    to: 1_700_035_000_000,
    generatedAt: 1_700_035_000_000,
    reference: { peg: 1, median128d: 0.9865, dipTrigger: 0.94, extremeDip: 0.92 },
    storage: { degraded: false, error: null, oracleRounds: 1, sampleCount: samples.length, backfillState: 'done' },
    oracleRounds: [{ roundId: '1', at: 1_700_000_000_000, cr: 0.99 }],
    samples,
  };

  for (const built of [buildRatioPlotData(history), buildPricePlotData(history), buildMorphoPlotData(history)]) {
    assert.equal(built.hasData, true);
    assert.ok(built.yDomain[1] > built.yDomain[0]);
    for (let i = 1; i < built.hoverRows.length; i++) {
      assert.ok(built.hoverRows[i]!.time >= built.hoverRows[i - 1]!.time, 'hoverRows must be sorted ascending for binary search');
    }
  }
});

test('#8 varlighter-arb-viz & parts handle 80,000+ values without RangeError stack overflow and reject NaN hoverTime', () => {
  const largeValues = Array.from({ length: 85_000 }, (_, i) => (i % 7 === 0 ? null : Math.sin(i * 0.01) * 25));
  const bounds = arbAxisBounds(largeValues, { includeZero: true });
  assert.ok(bounds);
  assert.ok(bounds.domain[1] > bounds.domain[0]);

  const spark = Array.from({ length: 40_000 }, (_, i) => ({
    t: 1_000 + i * 100,
    entryBpsRich: 12 + (i % 9),
    entryBpsCheap: 10 + (i % 7),
  }));
  const mini = arbMiniSparkGeometry(spark);
  assert.ok(mini && mini.max > mini.min);

  const liveSnap: AdaptiveSnapshot = {
    at: 2_000,
    regime: 'rth',
    ready: true,
    fallback: false,
    samples: 120,
    blockedReason: null,
    entryBpsRich: 15.5,
    entryBpsCheap: 14.2,
    exitBpsRich: 2,
    exitBpsCheap: 2,
    stopBps: 25,
    maxHoldMinutesRich: 30,
    maxHoldMinutesCheap: 30,
    iocSlippageBps: 5,
    clipUsd: 500,
    breakdown: {
      costFloorBps: 12,
      bookCostBps: 2,
      feeRoundTripBps: 2,
      statTargetBps: 10,
      telemetryAdjBps: 0,
      effSlippageBps: 0.5,
      hourlyCarryRichBps: 0,
      fundingTiltRichBps: 0,
      fundingTiltCheapBps: 0,
      impact1kBps: 1,
    },
    reasons: [],
  };
  const historyPts: ArbHistoryPoint[] = [{
    t: 1_000,
    regime: 'rth',
    ready: true,
    devRichBps: 8,
    devCheapBps: 4,
    entryBpsRich: 99,
    entryBpsCheap: 88,
    baselineBps: 0,
    costFloorBps: 10,
    bookCostBps: 2,
    feeRoundTripBps: 2,
    statTargetBps: 8,
    telemetryAdjBps: 0,
    effSlippageBps: 0.5,
    hourlyCarryRichBps: 0,
    fundingTiltRichBps: 0,
    fundingTiltCheapBps: 0,
    impact1kBps: 1,
  }];
  const hud = resolveArbHudState(liveSnap, historyPts, Number.NaN);
  assert.equal(hud.mode, 'live', 'NaN hoverTime must fall back to live snapshot instead of snapping to index 0');
  assert.equal(hud.entryBpsRich, 15.5);

  const partsSrc = readFileSync(join(SRC_DIR, 'varlighter/parts.tsx'), 'utf8');
  assert.doesNotMatch(partsSrc, /Math\.(?:min|max)\([^)]*\.\.\.values/);
});

test('#9 ChainArbPage & ChainArbScan expiry timers re-arm on sub-millisecond early timer wakeups (L049)', () => {
  assert.equal(quoteExpiryDelay(1000, 999.9 < 1000, 1000.1), 1);
  assert.equal(quoteExpiryDelay(1000, true, 999.9), 1);
  assert.equal(quoteExpiryDelay(1000, false, 1001), null);
  const scanSrc = readFileSync(join(SRC_DIR, 'chain-arb/ChainArbScan.tsx'), 'utf8');
  assert.match(scanSrc, /\[nextDeadline,\s*bandTick\]/);
  assert.match(scanSrc, /Math\.max\(1,\s*Math\.ceil\(remaining\)\)/);
});

test('#10 CrossEx displayBook rejects malformed/zero REST fallback levels & useCrossExBooks preserves healthy open SSE streams', () => {
  const now = 50_000;
  const zeroPriceRest: Market['gate'] = {
    venue: 'GATE',
    symbol: 'GATE_FUTURE_KORU_USDT',
    at: now - 500,
    bid: '0',
    ask: '10',
    mark: '10',
    markAt: now - 500,
    funding: '0',
    nextFunding: null,
    bids: [['0', '15']],
    asks: [['10', '15']],
    ruleAt: now - 500,
    capacity: null,
    capacityAt: 0,
    error: null,
    capacityError: null,
    rule: null,
  };
  assert.equal(validBook(zeroPriceRest), false);
  const res = displayBook(null, zeroPriceRest, now);
  assert.equal(res.book, null, 'malformed/zero REST book must never pass displayBook fallback');

  // Fast uint decimal change comparison preserves 20-digit ordering without BigInt
  const c1 = { id: '00999999999999999998', at: now - 100 };
  const c2 = { id: '999999999999999999', at: now - 90 };
  assert.equal(newestChange(now, c1, c2)?.id, '999999999999999999');

  const booksSrc = readFileSync(join(SRC_DIR, 'crossex/use-crossex-books.ts'), 'utf8');
  assert.match(booksSrc, /if \(!source\) connect\(true\);/);
  assert.match(booksSrc, /function clearFrame\(\) \{\s*receivedRef\.current = null;\s*setReceived\(null\);\s*\}/);
  assert.match(booksSrc, /function connect\(resume = false\) \{\s*close\(\);\s*if \(!resume\) clearFrame\(\);/);
  assert.match(booksSrc, /if \(!enabled \|\| !navigator\.onLine\) clearFrame\(\);/);
  const spreadSrc = readFileSync(join(SRC_DIR, 'crossex/spread-series.ts'), 'utf8');
  assert.match(spreadSrc, /if \(!s\.isFinite\(\) \|\| !b\.isFinite\(\) \|\| b\.lte\(0\) \|\| s\.lte\(0\)\) return undefined;/);
  for (const bad of ['0', '-1', 'Infinity', 'NaN', 'bad']) {
    assert.equal(topSpread(bad, '10'), undefined);
    assert.equal(topSpread('10', bad), undefined);
  }
  assert.equal(topSpread('10.01', '10'), '10.00000000');
});

test('#11 & #12 CrossExKorea & CrossExCustomPairPanel guard invalid index/step/missing KORU key, reset stale state, and canonicalize custom ratios', () => {
  const koreaSrc = readFileSync(join(SRC_DIR, 'crossex/CrossExKorea.tsx'), 'utf8');
  assert.match(koreaSrc, /if \(!Number\.isFinite\(na\) \|\| na <= 0 \|\| !Number\.isFinite\(nb\) \|\| nb <= 0\) return;/);
  assert.match(koreaSrc, /owned\[KORU\] \?\? '0'/);
  // 比例计算已由两端共用的 closeQuickAmounts 校验，异常输入在 crossex-form.test.mjs 直接覆盖。
  assert.match(koreaSrc, /closeQuickAmounts\(state, activePair, now\)/);
  assert.match(koreaSrc, /if \(!qty\) return;/);

  const customSrc = readFileSync(join(SRC_DIR, 'crossex/CrossExCustomPairPanel.tsx'), 'utf8');
  assert.match(customSrc, /setStale\(false\)/);
  assert.match(customSrc, /const canonicalRatio = normFrac \? `\$\{normWhole\}\.\$\{normFrac\}` : normWhole;/);
});

test('#13 dual-leg compareDecimal orders >18 fractional digit decimals & leading + signs accurately', () => {
  assert.equal(compareDecimal('1.0000000000000000001', '2'), -1);
  assert.equal(compareDecimal('2', '1.0000000000000000001'), 1);
  assert.equal(compareDecimal('1.0000000000000000001', '1.0000000000000000002'), -1);
  assert.equal(compareDecimal('+1.50', '1.5'), 0);
  assert.equal(compareDecimal('-0.0000000000000000000', '+0'), 0);
});

test('#14 dual-leg hynix-balance fixed2 formats scientific-notation numbers instead of returning missing em-dash', () => {
  assert.equal(fixed2(1e-7), '0.00');
  assert.equal(fixed2(-5e-8), '0.00');
  assert.equal(fixed2(1e21), '1000000000000000000000.00');
  assert.equal(fixed2(Number.NaN), '—');
  // Non-plain decimal strings remain rejected per contract
  assert.equal(fixed2('1e2'), '—');
});

test('#15 native-spread makeNativeTicket rejects blank/whitespace slippage and rounds instead of coercing to 0', () => {
  const baseForm: NativeForm = {
    symbol: 'ARBUSDT',
    longVenue: 'binance',
    shortVenue: 'bybit',
    mode: 'open',
    quantity: '10',
    slippage: '',
    open: '0.5',
    close: '0.1',
    budget: '100',
    rounds: '1',
    openStrategy: 'immediate',
    sizingMode: 'fixed',
  };
  assert.throws(() => makeNativeTicket(baseForm));
  assert.throws(() => makeNativeTicket({ ...baseForm, slippage: '   ' }));
  assert.throws(() => makeNativeTicket({ ...baseForm, slippage: '0x10' }));
  assert.throws(() => makeNativeTicket({ ...baseForm, slippage: '1e2' }));
  assert.throws(() => makeNativeTicket({ ...baseForm, slippage: '10', mode: 'auto', rounds: '' }));
  assert.throws(() => makeNativeTicket({ ...baseForm, slippage: '10', mode: 'auto', rounds: '   ' }));
  assert.throws(() => makeNativeTicket({ ...baseForm, slippage: '10', mode: 'auto', rounds: '0x2' }));
  assert.equal(makeNativeTicket({ ...baseForm, slippage: '10' }).slippageBps, 10);
});

test('#16 financial formatters eliminate signed-zero artifacts ("-0.00", "+0.00", "-$0.00") and whitespace-to-zero coercion', () => {
  assert.equal(cxNum('   ', 2), '—');
  assert.equal(cxNum(-1e-9, 2), '0');
  assert.equal(cxNum(1234.567, 2), '1,234.57');

  assert.equal(formatNativeMoney('0.00001', true), '0.00');
  assert.equal(formatNativeMoney('-0.00001', false), '0.00');
  assert.equal(formatNativeMoney('0.0012', true), '+0.0012');
  assert.equal(formatNativePercent('0.00001', true), '0.00%');
  assert.equal(formatNativePercent('-0.00001', false), '0.00%');
  assert.equal(formatNativePrice('-0'), '0');

  assert.equal(mevUsd(-0.001, 2), '$0.00');
  assert.equal(mevCompactUsd(-0.1), '$0');
  assert.equal(mevCompactUsd(-50), '-$50');

  assert.equal(vlUsd(-0.001, 2), '$0.00');
  assert.equal(vlSignedUsd(0.001, 2), '$0.00');
  assert.equal(vlSignedUsd(-0.001, 2), '$0.00');
  assert.equal(vlBps(-0.01, 1), '0.0');
  assert.equal(vlBps(0.01, 1), '0.0');
  assert.equal(formatCurrencyAmount(-0.001, 'USDC', 2), '0.00 USDC');
  assert.equal(signedCurrencyAmount(0.001, 'USDC', 2), '0.00 USDC');

  assert.equal(formatUsd(-0.001), '$0.00');
  assert.equal(formatUsd(0.001), '$0.00');
  assert.equal(formatUsd4(-0.00001), '$0.0000');
  assert.equal(formatBp(-0.01), '0.0 bp');
  assert.equal(formatBp(0.01), '0.0 bp');
  assert.equal(formatSignedPct(-0.001), '0.00%');
  assert.equal(formatIntegerShares(-0.2), '0');
});

test('#17, #18 & #19 paged-history 401 expiry callback, TerminalShell ticker reset & drawer coordination, and CommandPalette rAF focus cancellation', () => {
  const pagedSrc = readFileSync(join(SRC_DIR, 'shared/paged-history.ts'), 'utf8');
  assert.match(pagedSrc, /if \(failure instanceof ApiError && failure\.status === 401\) \{\s*setView\(\{ path, history: emptyHistory\(\) \}\);\s*onExpiredRef\.current\(\);/);

  const shellSrc = readFileSync(join(SRC_DIR, 'TerminalShell.tsx'), 'utf8');
  assert.match(shellSrc, /useEffect\(\(\) => \{\s*setTickerUnavailable\(false\);\s*\}, \[tickerSupported\]\)/);
  assert.match(shellSrc, /if \(paletteOpen && menuRef\.current\)/);

  const paletteSrc = readFileSync(join(SRC_DIR, 'CommandPalette.tsx'), 'utf8');
  assert.match(paletteSrc, /cancelAnimationFrame\(focusRafRef\.current\)/);
  assert.match(paletteSrc, /if \(!openRef\.current\) target\.focus/);
});
