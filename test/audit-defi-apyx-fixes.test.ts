import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { computeConservativeAnchor } from '../src/apyx/exec-types.ts';
import { createApyxFeed } from '../src/apyx/feed.ts';
import { planDeLeverageToTargetLtv, verifyDeLoopPostLtvInvariant } from '../src/apyx/flash-loop-math.ts';
import type { FlashLoopEngineHost } from '../src/apyx/flash-loop/context.ts';
import { sampleStrcPrice } from '../src/apyx/flash-loop/pricing-gates.ts';
import type { ApyxSnapshotView } from '../src/apyx/model.ts';
import { createApyxStore } from '../src/apyx/store.ts';
import { createApyxStrcClient } from '../src/apyx/strc.ts';
import { createCapYtAlertEngine, DEFAULT_CAP_YT_ALERT_CONFIG } from '../src/cap-yt/alerts.ts';
import { createCapYtClients } from '../src/cap-yt/clients.ts';
import { CAP_YT_CAMPAIGN, CAP_YT_MORPHO_CORE_MARKET } from '../src/cap-yt/contracts.ts';
import { createCapYtFeed } from '../src/cap-yt/feed.ts';
import {
  buildCapYtSnapshot,
  CAP_YT_POSITIONS_MAX_AGE_MS,
  computeYtExpectedCashYieldUsd,
} from '../src/cap-yt/model.ts';
import { createCapYtStore } from '../src/cap-yt/store.ts';
import type { AccountBinding } from '../src/contracts.ts';
import { createExDivAccounts } from '../src/exdiv-arb/accounts.ts';
import { buildSeedEvents } from '../src/exdiv-arb/calendar.ts';
import { createExDivReplay as createExDivEngine, type ExDivBinanceAdapter, type LegFillOutcome } from '../src/exdiv-arb/executor.ts';
import type { HlXyzClient } from '../src/exdiv-arb/hl-xyz-client.ts';
import { computeKoruMonitorView, createKoruHoldingsFetcher, KORU_BASELINE_SHARES } from '../src/exdiv-arb/koru-monitor.ts';
import { createExDivMarketFeed, type ExDivMarketFeed } from '../src/exdiv-arb/market-feed.ts';
import { computeEventPricing } from '../src/exdiv-arb/pricing.ts';
import { openExDivStore } from '../src/exdiv-arb/store.ts';
import type { ExDivEvent, ExDivEventQuote, ExDivLegQuote } from '../src/exdiv-arb/types.ts';
import { computeRealizedVol } from '../src/options/ai-context.ts';
import {
  black76Greeks,
  black76Price,
  buildCurrencyMetrics,
  computeWindowStats,
  findReferenceClose,
  solveBlack76ImpliedVol,
  solveOptionChainIvGreeksBatch,
  type IvBookRow,
  type IvDvolCandle,
  type IvInstrumentMeta,
} from '../src/options/iv-math.ts';
import { createOptionsIvMonitor, type DeribitIvSource } from '../src/options/iv-monitor.ts';
import { DEFAULT_IV_ALERT_CONFIG, openIvStore, OPTIONS_IV_DATABASE } from '../src/options/iv-store.ts';
import { createOptionMarket, parseChain } from '../src/options/market.ts';
import { filledOrders, type RfqRecord } from '../src/options/rfq.ts';
import { openOptionsStore } from '../src/options/store.ts';

const DAY_MS = 86_400_000;
const HOUR_MS = 3_600_000;

// -----------------------------------------------------------------------------
// #1 [P1] src/apyx/flash-loop-math.ts — planDeLeverageToTargetLtv share quantization
// -----------------------------------------------------------------------------
test('Defect #1 [P1]: planDeLeverageToTargetLtv enforces Morpho borrowShares quantization & strictlyReducedLtv invariant', () => {
  // Trigger A: previously returned withdrawCollateralRaw=9995n, repaySharesRaw=999n (999*10000 <= 1000*9995 -> revert TotalLtvExceeded & 175% LTV!)
  const planA = planDeLeverageToTargetLtv({
    collateralRaw: 10_000n,
    debtRaw: 7_000n,
    borrowSharesRaw: 1_000n,
    morphoOraclePrice: 10n ** 36n,
    cappedCr: 1.0,
    projectionAnchorCr: 0.90,
    targetLtvBps: 7_500,
    estimatedSellPrice1e8: 70_010_000n,
    loanDecimals: 18,
    maxSlippageBps: 0,
    interestBufferBps: 0,
  });
  assert.equal(planA.alreadySafe, false);
  assert.ok(planA.expectedPostProjectedLtvBps <= 7_500);
  if (!planA.closeAll) {
    assert.ok(planA.withdrawCollateralRaw < 10_000n);
    if (planA.repaySharesRaw < 1_000n) {
      const check = verifyDeLoopPostLtvInvariant({
        beforeCollateralRaw: 10_000n,
        beforeDebtRaw: 7_000n,
        beforeBorrowSharesRaw: 1_000n,
        withdrawCollateralRaw: planA.withdrawCollateralRaw,
        repaySharesRaw: planA.repaySharesRaw,
      });
      assert.equal(check.ok, true, `partial de-loop must satisfy strictlyReducedLtv: ${check.reason}`);
    } else {
      assert.equal(planA.repaySharesRaw, 1_000n);
      assert.equal(planA.expectedPostProjectedLtvBps, 0);
    }
  }

  // Trigger B (failure escalation): coarse borrowSharesRaw=100n where full debt requires 100% collateral & 99 shares still > 7500 bps -> must closeAll
  const planB = planDeLeverageToTargetLtv({
    collateralRaw: 10_000n,
    debtRaw: 7_000n,
    borrowSharesRaw: 100n,
    morphoOraclePrice: 10n ** 36n,
    cappedCr: 1.0,
    projectionAnchorCr: 0.90,
    targetLtvBps: 7_500,
    estimatedSellPrice1e8: 70_005_000n,
    loanDecimals: 18,
    maxSlippageBps: 0,
    interestBufferBps: 0,
  });
  assert.equal(planB.closeAll, true);
  assert.equal(planB.withdrawCollateralRaw, 10_000n);
  assert.equal(planB.repaySharesRaw, 100n);

  // Sweep across varying share granularities & prices: every partial plan must pass verifyDeLoopPostLtvInvariant
  for (const shares of [5n, 37n, 250n, 10_000n]) {
    for (const px of [72_000_000n, 78_500_000n, 88_000_000n, 95_000_000n]) {
      const p = planDeLeverageToTargetLtv({
        collateralRaw: 100_000n,
        debtRaw: 70_000n,
        borrowSharesRaw: shares,
        morphoOraclePrice: 10n ** 36n,
        cappedCr: 1.0,
        projectionAnchorCr: 0.92,
        targetLtvBps: 7_200,
        estimatedSellPrice1e8: px,
        loanDecimals: 18,
        maxSlippageBps: 20,
        interestBufferBps: 10,
      });
      if (!p.alreadySafe && !p.closeAll && p.repaySharesRaw < shares) {
        const inv = verifyDeLoopPostLtvInvariant({
          beforeCollateralRaw: 100_000n,
          beforeDebtRaw: 70_000n,
          beforeBorrowSharesRaw: shares,
          withdrawCollateralRaw: p.withdrawCollateralRaw,
          repaySharesRaw: p.repaySharesRaw,
        });
        assert.equal(inv.ok, true);
        assert.ok(p.expectedPostProjectedLtvBps <= 7_200);
      }
    }
  }
});

// -----------------------------------------------------------------------------
// #2 [P1] src/apyx/exec-types.ts — computeConservativeAnchor peg clamp & future clock guard
// -----------------------------------------------------------------------------
test('Defect #2 [P1]: computeConservativeAnchor rejects corrupted cappedCr > 1.05, clamps active-hours anchor <= $1 peg, and rejects future timestamps', () => {
  const nowMs = Date.UTC(2026, 11, 20, 16, 0, 0);

  // Corrupted oracle > 1.05 fails closed
  const overMax = computeConservativeAnchor({
    cappedCr: 1.12,
    cappedCrOffHours: false,
    strcRefUsd: null,
    strcLiveUsd: null,
    minCappedCr: 0.85,
    cappedCrUpdatedAt: nowMs - 60_000,
    nowMs,
  });
  assert.equal(overMax.ok, false);
  assert.equal(overMax.anchorCr, null);

  // Active hours without STRC pair and slightly >1.00 cappedCr (1.03) clamps anchorCr to 1.00 peg
  const clampedPeg = computeConservativeAnchor({
    cappedCr: 1.03,
    cappedCrOffHours: false,
    strcRefUsd: null,
    strcLiveUsd: null,
    minCappedCr: 0.85,
    cappedCrUpdatedAt: nowMs - 60_000,
    nowMs,
  });
  assert.equal(clampedPeg.ok, true);
  assert.equal(clampedPeg.anchorCr, 1.0);

  // Future cappedCrUpdatedAt (clock rollback > 5 min) fails closed instead of bypassing staleness & oracle skew
  const futureCr = computeConservativeAnchor({
    cappedCr: 0.99,
    cappedCrOffHours: false,
    strcRefUsd: 98,
    strcLiveUsd: 98,
    minCappedCr: 0.85,
    cappedCrUpdatedAt: nowMs + 10 * 60_000,
    strcOracleUpdatedAt: nowMs + 2 * 3_600_000,
    nowMs,
  });
  assert.equal(futureCr.ok, false);
});

// -----------------------------------------------------------------------------
// #3 [P1] src/apyx/flash-loop/pricing-gates.ts — sampleStrcPrice future & invalid price rejection
// -----------------------------------------------------------------------------
test('Defect #3 [P1]: sampleStrcPrice rejects future-stamped and non-positive/NaN STRC prices', async () => {
  const nowMs = Date.UTC(2026, 11, 20, 16, 0, 0);
  const samples: { at: number; price: number; venue: string }[] = [];
  const eng = {
    now: () => nowMs,
    mode: 'observe',
    strcSamples: samples,
    hedger: { configured: () => false },
  } as unknown as FlashLoopEngineHost;

  const makeSnap = (markPrice: number | null, at: number | null): ApyxSnapshotView => ({
    strc: { markPrice, primaryVenue: 'binance', source: 'monitor' },
    sources: { strc: { ok: true, at, error: null, detail: null } },
  } as unknown as ApyxSnapshotView);

  // Future timestamp > now + 10_000 rejected
  const fut = await sampleStrcPrice(eng, makeSnap(99.2, nowMs + 60_000), new AbortController().signal, 'observe', false);
  assert.equal(fut.fresh, false);
  assert.equal(fut.price, null);
  assert.equal(samples.length, 0);

  // Zero / negative / NaN prices rejected
  for (const badPrice of [0, -5, Number.NaN]) {
    const bad = await sampleStrcPrice(eng, makeSnap(badPrice, nowMs - 1_000), new AbortController().signal, 'observe', false);
    assert.equal(bad.fresh, false);
    assert.equal(bad.price, null);
    assert.equal(samples.length, 0);
  }

  // Fresh positive price accepted
  const ok = await sampleStrcPrice(eng, makeSnap(99.2, nowMs - 2_000), new AbortController().signal, 'observe', false);
  assert.equal(ok.fresh, true);
  assert.equal(ok.price, 99.2);
  assert.equal(samples.length, 1);
});

// -----------------------------------------------------------------------------
// #4 [P1] src/apyx/feed.ts — refreshNow bypassEmptyCache chaining & clock-rollback recovery
// -----------------------------------------------------------------------------
test('Defect #4 [P1]: Apyx feed.refreshNow chains bypassEmptyCache=true onto in-flight background poll and recovers from clock rollback', async () => {
  let clock = Date.UTC(2026, 11, 20, 12, 0, 0);
  const bypassFlags: boolean[] = [];
  let releaseFirstPoll!: () => void;
  const firstPollGate = new Promise<void>(resolve => { releaseFirstPoll = resolve; });
  const store = createApyxStore({ now: () => clock });
  const feed = createApyxFeed({
    store,
    now: () => clock,
    enableBackfill: false,
    refreshCooldownMs: 30_000,
    rpc: {
      async fetchOnchainSnapshot() {
        return {
          endpointLabel: 'mock',
          blockNumber: 100,
          blockTimestamp: clock,
          cappedCr: 0.99,
          cappedCrRoundId: String((1n << 64n) + 1n),
          cappedCrUpdatedAt: clock,
          apxTotalSupply: 1_000_000,
          apyTotalSupply: 800_000,
          apyTotalAssetsInApx: 820_000,
          apyVaultRate: 1.025,
          stakedSharePct: 80,
          strcOracleUsd: 98,
          strcOracleUpdatedAt: clock,
          flashLoanCaps: { apyUsd: null, apxUsd: null, usdc: null },
          curves: feed.view({ touch: false }).curves,
          morphoCoreMarkets: new Map(),
        };
      },
      async fetchOracleRoundsBatch() { return []; },
    },
    morpho: {
      async fetchMarkets(_core, _spots, _sig, _details, opts) {
        const bypass = Boolean(opts?.bypassEmptyCache);
        bypassFlags.push(bypass);
        if (bypassFlags.length === 1) await firstPollGate;
        return { ok: true, markets: [], error: null, detail: bypass ? 'bypassed' : 'cached' };
      },
    },
    strc: {
      async fetchComparison() {
        return { ok: true, comparison: feed.view({ touch: false }).strc, error: null, detail: 'mock' };
      },
    },
  });

  try {
    const bg = feed.pollOnce();
    await Promise.resolve();
    const manualPromise = feed.refreshNow();
    releaseFirstPoll();
    const [_, manualRes] = await Promise.all([bg, manualPromise]);
    assert.equal(manualRes.refreshed, true);
    assert.deepEqual(bypassFlags, [false, true], 'refreshNow must follow up with bypassEmptyCache=true');

    // Normal cooldown blocks immediate repeat
    clock += 5_000;
    const cooled = await feed.refreshNow();
    assert.equal(cooled.refreshed, false);

    // Clock rollback must NOT lock out manual refresh for hours
    clock -= 600_000;
    const afterRollback = await feed.refreshNow();
    assert.equal(afterRollback.refreshed, true);
  } finally {
    feed.shutdown();
    feed.close();
    store.close();
  }
});

// -----------------------------------------------------------------------------
// #5 [P1] src/apyx/strc.ts — crossed bid/ask rejection & fundingInfoCache clock-rollback guard
// -----------------------------------------------------------------------------
test('Defect #5 [P1]: Apyx STRC client rejects crossed bid/ask monitor quotes and refreshes future-stamped fundingInfoCache', async () => {
  let clock = Date.UTC(2026, 11, 20, 12, 0, 0);
  let fundingInfoCalls = 0;
  const client = createApyxStrcClient({
    now: () => clock,
    perpetualQuotes: () => [
      // Crossed bid > ask with null mark & null last -> must be rejected!
      {
        exchange: 'bybit',
        symbol: 'STRCUSDT',
        base: 'STRC',
        bid: 102,
        ask: 98,
        mark: null,
        last: null,
        fundingRate: 0.0001,
        fundingIntervalHours: 8,
        receivedAt: clock,
      },
    ],
    fetchImpl: async (url) => {
      const u = String(url);
      if (u.includes('/fapi/v1/fundingInfo')) {
        fundingInfoCalls += 1;
        return new Response(JSON.stringify([{ symbol: 'STRCUSDT', fundingIntervalHours: 4 }]), { status: 200 });
      }
      if (u.includes('/fapi/v1/premiumIndex')) {
        return new Response(JSON.stringify({ symbol: 'STRCUSDT', markPrice: '99.5', lastFundingRate: '0.0001', time: clock }), { status: 200 });
      }
      if (u.includes('/fapi/v1/ticker/bookTicker')) {
        return new Response(JSON.stringify({ symbol: 'STRCUSDT', bidPrice: '99.4', askPrice: '99.6', time: clock }), { status: 200 });
      }
      return new Response('not found', { status: 404 });
    },
  });

  const first = await client.fetchComparison(99.0);
  assert.equal(first.ok, true);
  assert.equal(first.comparison.venues.some(v => v.venue === 'bybit'), false, 'crossed bybit quote must not be admitted');
  assert.equal(fundingInfoCalls, 1);

  // Roll clock backward by 2 hours: future-stamped fundingInfoCache must not bypass TTL
  clock -= 2 * HOUR_MS;
  await client.fetchComparison(99.0);
  assert.equal(fundingInfoCalls, 2);
});

// -----------------------------------------------------------------------------
// #6 [P1] src/cap-yt/feed.ts & model.ts — snapshotStaticValidUntil positions 89_999ms alignment
// -----------------------------------------------------------------------------
test('Defect #6 [P1]: Cap-YT snapshotStaticValidUntil bounds positions freshness at 89_999ms instead of stale 59_999ms', async () => {
  assert.equal(CAP_YT_POSITIONS_MAX_AGE_MS, 89_999);
  let clock = CAP_YT_CAMPAIGN.maturityMs + 10_000; // post-maturity so static cache window is active
  const posAt = clock;
  const store = createCapYtStore();
  const feed = createCapYtFeed({
    store,
    now: () => clock,
    readEvmWallets: async () => ({ imported: true, wallets: [] }),
    readAssetPositions: async () => ({
      generatedAt: new Date(posAt).toISOString(),
      exchanges: [{
        id: 'binance',
        name: 'Binance',
        accounts: [{
          id: 'acc1',
          name: 'Main',
          configured: true,
          scopes: [{
            id: 'um',
            label: 'USDT-M',
            status: 'live',
            error: null,
            fetchedAt: new Date(posAt).toISOString(),
            positions: [],
          }],
        }],
      }],
    } as any),
    clients: {
      async fetchOnchainYt() { return { endpointLabel: 'mock', blockNumber: 100, blockTimestamp: clock, totalSupply: 1_000_000, balances: new Map(), morphoCore: null }; },
      async fetchCapCampaign() { return { asOf: new Date(clock).toISOString(), startMs: CAP_YT_CAMPAIGN.startMs, maturityMs: CAP_YT_CAMPAIGN.maturityMs, capTotal: 15_000_000, ytTotal: 10_000_000, holders: 10, cumulativeCapAllocated: 15_000_000 }; },
      async fetchCapAccount() { return { asOf: null, ytBalance: 0, ytTotal: 0, allocatedShare: 0, cumulativeCapAllocated: 0 }; },
      async fetchCapTimeseries() { return []; },
      async fetchPendleMarket() { return { ytPriceUsd: 0.01, ptPriceUsd: 0.99, syPriceUsd: 1, impliedApy: 0.1, underlyingApy: 0.05, liquidityUsd: 100_000, volume24hUsd: 10_000, totalTvlUsd: 1_000_000 }; },
      async fetchCapPriceAndFunding() { return { capPriceUsd: 0.1, capPriceSource: 'Binance', capPriceAt: clock, funding: [], errors: [] }; },
    },
  });

  try {
    await feed.pollOnce();
    // Rebuild at age = 65_000ms (still fresh <= 89_999ms)
    clock = posAt + 65_000;
    assert.equal(feed.view({ touch: false }).sources.positions.ok, true);
    // Advance to age = 90_500ms (> 89_999ms): must immediately transition to ok=false instead of serving stale ok=true until 180_000ms!
    clock = posAt + 90_500;
    assert.equal(feed.view({ touch: false }).sources.positions.ok, false);
  } finally {
    feed.shutdown();
    store.close();
  }
});

// -----------------------------------------------------------------------------
// #7 & #8 [P1] src/cap-yt/feed.ts & alerts.ts — Morpho CreateMarket head guard, truncated block gap, forceMorpho chaining & clock rollback
// -----------------------------------------------------------------------------
test('Defect #7 & #8 [P1]: Cap-YT gates Morpho CreateMarket scan on valid chain head, flags truncated block gaps, chains forceMorpho, and handles clock rollback', async () => {
  let clock = Date.UTC(2026, 11, 10, 12, 0, 0);
  let blockTimestamp = clock - 600_000; // initially stale (> 180s) -> badBlock!
  let mcCalls = 0;
  let morphoCalls = 0;
  let currentBlockNum = 22_000_500;
  let releaseFirstPoll!: () => void;
  let blockFirstPoll = false;
  const firstPollGate = new Promise<void>(resolve => { releaseFirstPoll = resolve; });
  let sentTests = 0;

  const store = createCapYtStore();
  const feed = createCapYtFeed({
    store,
    now: () => clock,
    morphoMinIntervalMs: 300_000,
    refreshCooldownMs: 30_000,
    alertRobotName: '监控机器人',
    alertSendTest: async () => { sentTests += 1; },
    clients: {
      async fetchOnchainYt() {
        if (blockFirstPoll) await firstPollGate;
        return { endpointLabel: 'mock', blockNumber: currentBlockNum, blockTimestamp, totalSupply: 1_000_000, balances: new Map(), morphoCore: null };
      },
      async fetchCapCampaign() { return { asOf: new Date(clock - 60_000).toISOString(), startMs: CAP_YT_CAMPAIGN.startMs, maturityMs: CAP_YT_CAMPAIGN.maturityMs, capTotal: 15_000_000, ytTotal: 10_000_000, holders: 10, cumulativeCapAllocated: 1_000_000 }; },
      async fetchCapAccount() { return { asOf: null, ytBalance: 0, ytTotal: 0, allocatedShare: 0, cumulativeCapAllocated: 0 }; },
      async fetchCapTimeseries() { return []; },
      async fetchPendleMarket() { return { ytPriceUsd: 0.02, ptPriceUsd: 0.98, syPriceUsd: 1, impliedApy: 0.1, underlyingApy: 0.05, liquidityUsd: 100_000, volume24hUsd: 10_000, totalTvlUsd: 1_000_000 }; },
      async fetchCapPriceAndFunding() { return { capPriceUsd: 0.1, capPriceSource: 'Binance', capPriceAt: clock, funding: [], errors: [] }; },
      async fetchMorphoMarkets() {
        morphoCalls += 1;
        return { ok: true, discoveryComplete: false, markets: [], error: 'morpho rest down', detail: 'degraded' };
      },
      async fetchMorphoCreateMarkets(fromBlock, toBlock) {
        mcCalls += 1;
        return { events: [], scannedFromBlock: fromBlock, scannedToBlock: toBlock, truncated: true, droppedBlocks: 250, endpointLabel: 'mock' };
      },
    },
  });

  try {
    feed.saveAlerts({ expectedRevision: 0, config: { ...DEFAULT_CAP_YT_ALERT_CONFIG, enabled: true, morphoNewMarketEnabled: true, ptBuyTxMinPt: null, ptBuy5mMinPt: null } });

    // 1) Stale RPC block head suppresses CreateMarket scan and records scan failure
    await feed.pollOnce();
    assert.equal(mcCalls, 0);
    assert.equal(feed.alertsView().scan.morphoCreateOk, false);
    assert.equal(morphoCalls, 1);

    // 2) First healthy RPC poll anchors baseline block without scanning historical old blocks; next block advance runs CreateMarket scan!
    clock += 10_000;
    blockTimestamp = clock;
    await feed.pollOnce();
    assert.equal(mcCalls, 0);
    assert.equal(feed.alertsView().scan.morphoCreateOk, true);
    assert.equal(feed.alertsView().scan.morphoCreateLastScannedBlock, 22_000_500);

    clock += 10_000;
    blockTimestamp = clock;
    currentBlockNum = 22_000_900;
    await feed.pollOnce();
    assert.equal(mcCalls, 1);
    assert.equal(feed.alertsView().scan.morphoCreateOk, false);
    assert.match(feed.alertsView().scan.morphoCreateError ?? '', /跳过 250 个历史区块/);

    // 3) Reconcile via direct alert engine with morphoDiscoveryComplete=true clears the truncated gap warning
    const alertEng = createCapYtAlertEngine({ store, now: () => clock, robotName: 'r', sendTest: async () => {} });
    alertEng.recordMorphoCreateResult({ events: [], scannedFromBlock: 100, scannedToBlock: 200, truncated: true, droppedBlocks: 50, endpointLabel: 'rpc' }, feed.view({ touch: false }), clock);
    assert.equal(alertEng.view().scan.morphoCreateOk, false);
    const healthySnap = buildCapYtSnapshot({
      now: clock,
      staleAfterMs: 180_000,
      assetEnabled: false,
      assetImported: false,
      positionsStatus: 'unconfigured',
      positionsError: null,
      campaign: { asOf: new Date(clock).toISOString(), startMs: CAP_YT_CAMPAIGN.startMs, maturityMs: CAP_YT_CAMPAIGN.maturityMs, capTotal: 15_000_000, ytTotal: 10_000_000, holders: 10, cumulativeCapAllocated: 1_000_000 },
      onchainTotalSupply: 10_000_000,
      market: { ytPriceUsd: 0.02, ptPriceUsd: 0.98, syPriceUsd: 1, impliedApy: 0.1, underlyingApy: 0.05, liquidityUsd: 100_000, volume24hUsd: 10_000, totalTvlUsd: 1_000_000, capPriceUsd: 0.1, capPriceSource: 'Binance' },
      wallets: [],
      autoHedges: [],
      manualHedges: [],
      funding: [],
      morphoMarkets: [{
        marketId: CAP_YT_MORPHO_CORE_MARKET.marketId, label: 'PT/USDC', isCore: true, listed: true, source: 'rest',
        collateralSymbol: 'PT-stcUSD', loanSymbol: 'USDC', lltv: 0.915, supplyAssets: 100, borrowAssets: 50, liquidityAssets: 50,
        supplyUsd: 100, borrowUsd: 50, liquidityUsd: 50, utilization: 0.5, borrowApy: 0.05, supplyApy: 0.02, oracle: null,
      }],
      sources: {
        rpc: { ok: true, at: clock, error: null },
        cap: { ok: true, at: clock, error: null },
        pendle: { ok: true, at: clock, error: null },
        price: { ok: true, at: clock, error: null },
        asset: { ok: true, at: clock, error: null },
        morpho: { ok: true, at: clock, error: null },
      },
      storage: { degraded: false, error: null },
    });
    alertEng.evaluateSnapshot(healthySnap, [], true, clock);
    assert.equal(alertEng.view().scan.morphoCreateOk, true);

    // 4) ForceMorpho chaining when joining an in-flight non-Morpho background poll + clock rollback on refreshNow & testAlert
    const morphoBefore = morphoCalls;
    await feed.refreshNow(); // sets lastManualRefreshAt & runs forceMorpho
    assert.equal(morphoCalls, morphoBefore + 1);
    await feed.testAlert();
    assert.equal(sentTests, 1);

    // Roll clock backward by 10 minutes: both refreshNow and testAlert must recover instead of locking out!
    clock -= 600_000;
    blockTimestamp = clock;
    blockFirstPoll = true;
    const bgPoll = feed.pollOnce(); // non-forced background poll
    await Promise.resolve();
    const forcedRefresh = feed.refreshNow();
    blockFirstPoll = false;
    releaseFirstPoll();
    const [_, refRes] = await Promise.all([bgPoll, forcedRefresh]);
    assert.equal(refRes.refreshed, true);
    await feed.testAlert();
    assert.equal(sentTests, 2);
  } finally {
    feed.shutdown();
    store.close();
  }
});

// -----------------------------------------------------------------------------
// #9 [P1] src/cap-yt/clients.ts & model.ts — crossed CAP mid, inverted maturityMs <= startMs & invalid yieldFee
// -----------------------------------------------------------------------------
test('Defect #9 [P1]: Cap-YT rejects crossed platform bid/ask, inverted campaign maturityMs <= startMs, and invalid yieldFee', async () => {
  const nowMs = Date.UTC(2026, 11, 10, 12, 0, 0);

  // Invalid yieldFee returns null instead of NaN or negative-fee inflation
  assert.equal(computeYtExpectedCashYieldUsd(10_000, 0.12, 45, Number.NaN), null);
  assert.equal(computeYtExpectedCashYieldUsd(10_000, 0.12, 45, -0.2), null);
  assert.equal(computeYtExpectedCashYieldUsd(10_000, 0.12, 45, 1.5), null);
  assert.ok((computeYtExpectedCashYieldUsd(10_000, 0.12, 45, 0.05) ?? 0) > 0);

  // Inverted maturityMs <= startMs falls back to CAP_YT_CAMPAIGN instead of 15M/ms emission explosion
  const snap = buildCapYtSnapshot({
    now: nowMs,
    staleAfterMs: 180_000,
    assetEnabled: false,
    assetImported: false,
    positionsStatus: 'unconfigured',
    positionsError: null,
    campaign: {
      asOf: new Date(nowMs - 1_000).toISOString(),
      startMs: nowMs,
      maturityMs: nowMs - 86_400_000, // inverted!
      capTotal: 15_000_000,
      ytTotal: 20_000_000,
      holders: 50,
      cumulativeCapAllocated: 1_000_000,
    },
    onchainTotalSupply: 20_000_000,
    market: { ytPriceUsd: 0.02, ptPriceUsd: 0.98, syPriceUsd: 1, impliedApy: 0.1, underlyingApy: 0.05, liquidityUsd: 100_000, volume24hUsd: 10_000, totalTvlUsd: 1_000_000, capPriceUsd: 0.1, capPriceSource: 'Binance' },
    wallets: [],
    autoHedges: [],
    manualHedges: [],
    funding: [],
    sources: {
      rpc: { ok: true, at: nowMs, error: null },
      cap: { ok: true, at: nowMs, error: null },
      pendle: { ok: true, at: nowMs, error: null },
      price: { ok: true, at: nowMs, error: null },
      asset: { ok: true, at: nowMs, error: null },
    },
    storage: { degraded: false, error: null },
  });
  assert.equal(snap.campaign.startAt, CAP_YT_CAMPAIGN.startMs);
  assert.equal(snap.campaign.maturityAt, CAP_YT_CAMPAIGN.maturityMs);
  assert.ok((snap.campaign.cumulativeCapAllocated ?? 0) < 1_010_000, '1 second accrual must not explode to 15M');

  // Crossed platform quote rejected as CAP price
  const clients = createCapYtClients({
    now: () => nowMs,
    fetchImpl: async (url) => {
      const u = String(url);
      if (u === CAP_YT_CAMPAIGN.startMs.toString()) return new Response('{}', { status: 404 });
      if (u.includes('cap.app')) {
        return new Response(JSON.stringify({
          asOf: new Date(nowMs).toISOString(),
          dateGte: '2027-01-30T00:00:00Z',
          dateLt: '2026-11-01T00:00:00Z', // inverted!
          ytTotal: 15_000_000,
          cumulativeCapAllocated: 1_200_000,
        }), { status: 200 });
      }
      return new Response('unavailable', { status: 503 });
    },
  });
  const camp = await clients.fetchCapCampaign();
  assert.equal(camp.startMs, CAP_YT_CAMPAIGN.startMs);
  assert.equal(camp.maturityMs, CAP_YT_CAMPAIGN.maturityMs);

  const pf = await clients.fetchCapPriceAndFunding([{
    exchange: 'binance',
    symbol: 'CAPUSDT',
    base: 'CAP',
    bid: 0.15,
    ask: 0.12, // crossed!
    bidAskAt: nowMs,
    mark: null,
    markAt: null,
    last: null,
    lastAt: null,
    fundingRate: 0.0001,
    fundingIntervalHours: 8,
    fundingAt: nowMs,
    receivedAt: nowMs,
  }]);
  assert.equal(pf.capPriceUsd, null);
});

// -----------------------------------------------------------------------------
// #10 [P1] src/exdiv-arb/market-feed.ts — szDecimals bounds, L2 sorting & crossed book rejection
// -----------------------------------------------------------------------------
test('Defect #10 [P1]: ExDiv market-feed rejects out-of-range HL szDecimals, sorts L2 depth levels, and rejects crossed L2 books', async () => {
  const nowMs = Date.UTC(2026, 11, 14, 18, 0, 0);
  let crossedHl = false;
  let szDecimals: number | undefined = 2;
  const feed = createExDivMarketFeed({
    now: () => nowMs,
    fetchImpl: async (url, init) => {
      const u = String(url);
      if (u.includes('/fapi/v1/exchangeInfo')) {
        return new Response(JSON.stringify({
          symbols: [{
            symbol: 'EWYUSDT',
            filters: [
              { filterType: 'LOT_SIZE', stepSize: '0.01', minQty: '0.01' },
              { filterType: 'PRICE_FILTER', tickSize: '0.01' },
              { filterType: 'MIN_NOTIONAL', notional: '5' },
            ],
          }],
        }), { status: 200 });
      }
      if (u.includes('/fapi/v1/fundingInfo')) {
        return new Response(JSON.stringify([{ symbol: 'EWYUSDT', fundingIntervalHours: 8 }]), { status: 200 });
      }
      if (u.includes('/fapi/v1/depth')) {
        // Unsorted bids & asks
        return new Response(JSON.stringify({
          E: nowMs,
          bids: [['59.80', '10'], ['59.95', '20']],
          asks: [['60.20', '15'], ['60.05', '25']],
        }), { status: 200 });
      }
      if (u.includes('/fapi/v1/premiumIndex')) {
        return new Response(JSON.stringify({ markPrice: '60.00', indexPrice: '60.00', lastFundingRate: '0.0001', time: nowMs }), { status: 200 });
      }
      if (u.includes('/fapi/v1/ticker/24hr')) {
        return new Response(JSON.stringify({ quoteVolume: '10000000' }), { status: 200 });
      }
      if (u.includes('hyperliquid')) {
        const body = JSON.parse(String(init?.body ?? '{}')) as { type?: string };
        if (body.type === 'perpDexs') {
          return new Response(JSON.stringify([null, { name: 'xyz' }]), { status: 200 });
        }
        if (body.type === 'metaAndAssetCtxs') {
          // Negative szDecimals (-3) previously crashed with RangeError in '0'.repeat(szDecimals - 1)!
          return new Response(JSON.stringify([
            { universe: [{ name: 'xyz:EWY', szDecimals }] },
            [{ markPx: '60.0', midPx: '60.0', funding: '0.00001', dayNtlVlm: '5000000', openInterest: '10000' }],
          ]), { status: 200 });
        }
        if (body.type === 'l2Book') {
          const levels = crossedHl
            ? [[{ px: '60.50', sz: '10' }], [{ px: '60.10', sz: '10' }]]
            : [[{ px: '59.70', sz: '5' }, { px: '59.90', sz: '15' }], [{ px: '60.30', sz: '5' }, { px: '60.10', sz: '15' }]];
          return new Response(JSON.stringify({ time: nowMs, levels }), { status: 200 });
        }
      }
      return new Response('not found', { status: 404 });
    },
  });

  const ewyEvent = buildSeedEvents(nowMs).find(e => e.id === 'seed-c-ewy-2026-12-15')!;
  const okQuote = await feed.fetchEventQuote(ewyEvent, new AbortController().signal);
  assert.equal(okQuote.error, null);
  assert.equal(okQuote.leg1?.szDecimals, 2);
  assert.equal(okQuote.leg1?.stepSize, '0.01');
  assert.equal(okQuote.leg1?.bid, 59.90);
  assert.equal(okQuote.leg1?.ask, 60.10);
  assert.equal(okQuote.leg2?.bid, 59.95);
  assert.equal(okQuote.leg2?.ask, 60.05);

  for (szDecimals of [-3, 9, 2.5, undefined]) {
    const invalid = await feed.fetchEventQuote(ewyEvent, new AbortController().signal);
    assert.equal(invalid.leg1, null);
    assert.match(invalid.error ?? '', /数量精度/);
    await assert.rejects(feed.resolveHlXyzAsset('xyz:EWY', new AbortController().signal), /数量精度/);
  }
  szDecimals = 2;
  // Failure path: crossed HL L2 book rejected cleanly
  crossedHl = true;
  const badQuote = await feed.fetchEventQuote(ewyEvent, new AbortController().signal);
  assert.equal(badQuote.leg1, null);
  assert.match(badQuote.error ?? '', /倒挂/);
});

// -----------------------------------------------------------------------------
// #11 [P1] src/exdiv-arb/pricing.ts — empty L2 depth warning & crossed quote blockReason
// -----------------------------------------------------------------------------
test('Defect #11 [P1]: computeEventPricing flags empty L2 depth as low_liquidity and blocks crossed/non-positive quotes', () => {
  const seeds = buildSeedEvents(1_000_000);
  const soxs = seeds.find(e => e.id === 'seed-b-soxs-soxl-2026-12-29')!;
  const nowMs = soxs.cutoffUtcMs - 2 * HOUR_MS;
  const mkLeg = (symbol: string, bid: number, ask: number, emptyDepth = false): ExDivLegQuote => ({
    venue: 'binance',
    symbol,
    bid,
    ask,
    mid: (bid + ask) / 2,
    markPrice: (bid + ask) / 2,
    fundingRate: 0,
    fundingIntervalHours: 8,
    nextFundingTimeMs: null,
    volume24hUsd: 50_000_000,
    openInterestUsd: null,
    bids: emptyDepth ? [] : [{ price: bid, size: 10_000 }],
    asks: emptyDepth ? [] : [{ price: ask, size: 10_000 }],
    stepSize: '0.01',
    tickSize: '0.01',
    minQty: '0.01',
    minNotional: 5,
    szDecimals: null,
    hlAssetId: null,
    receivedAt: nowMs,
  });

  // Empty L2 depth must trigger low_liquidity warning even when 24h volume is high
  const emptyBookRes = computeEventPricing(soxs, {
    eventId: soxs.id,
    leg1: mkLeg('SOXSUSDT', 50, 50.05, true),
    leg2: mkLeg('SOXLUSDT', 30, 30.05, false),
    fetchedAt: nowMs,
    stale: false,
    error: null,
  }, {
    nowMs,
    notionalLeg1Usd: 1_000,
    binanceTakerFeeBp: 4,
    hlTakerFeeBp: 4.5,
    maxQuoteAgeMs: 25_000,
    exitHoldMinutes: 15,
  });
  assert.ok(emptyBookRes.warnings.includes('low_liquidity'));

  // Crossed bid > ask must set executable=false and record blockReason
  const crossedRes = computeEventPricing(soxs, {
    eventId: soxs.id,
    leg1: mkLeg('SOXSUSDT', 50.20, 50.00, false),
    leg2: mkLeg('SOXLUSDT', 30, 30.05, false),
    fetchedAt: nowMs,
    stale: false,
    error: null,
  }, {
    nowMs,
    notionalLeg1Usd: 1_000,
    binanceTakerFeeBp: 4,
    hlTakerFeeBp: 4.5,
    maxQuoteAgeMs: 25_000,
    exitHoldMinutes: 15,
  });
  assert.equal(crossedRes.executable, false);
  assert.ok(crossedRes.blockReasons.some(r => r.includes('倒挂')));
});

// -----------------------------------------------------------------------------
// #12 [P1] src/exdiv-arb/koru-monitor.ts — future-timestamp clock-rollback staleness guard
// -----------------------------------------------------------------------------
test('Defect #12 [P1]: Koru monitor marks future-stamped CSV snapshots and future leg quotes stale after clock rollback', () => {
  const nowMs = Date.UTC(2026, 11, 14, 15, 0, 0);
  const fetcher = createKoruHoldingsFetcher({
    now: () => nowMs,
    initialSnapshot: {
      tradeDate: '2026-12-14',
      sharesOutstanding: KORU_BASELINE_SHARES,
      physicalEwyShares: 1_000_000,
      physicalEwyMarketValueUsd: 60_000_000,
      physicalEwyWeightPct: 80,
      fetchedAt: nowMs + 3_600_000, // 1h in the future after clock rollback!
    },
  });
  assert.equal(fetcher.state().isStale(nowMs), true);

  const mkQuote = (symbol: string, mid: number, receivedAt: number): ExDivLegQuote => ({
    venue: 'binance',
    symbol,
    bid: mid * 0.999,
    ask: mid * 1.001,
    mid,
    markPrice: mid,
    indexPrice: mid,
    fundingRate: 0,
    fundingIntervalHours: 8,
    nextFundingTimeMs: null,
    volume24hUsd: 20_000_000,
    openInterestUsd: null,
    bids: [{ price: mid * 0.999, size: 1000 }],
    asks: [{ price: mid * 1.001, size: 1000 }],
    stepSize: '0.01',
    tickSize: '0.01',
    minQty: '0.01',
    minNotional: 5,
    szDecimals: null,
    hlAssetId: null,
    receivedAt,
  });

  const view = computeKoruMonitorView({
    holdings: fetcher.state().snapshot,
    holdingsStale: fetcher.state().isStale(nowMs),
    lastAttemptAt: nowMs,
    lastError: null,
    koruQuote: mkQuote('KORUUSDT', 40, nowMs + 60_000), // future quote > +5s tolerance
    ewyQuote: mkQuote('EWYUSDT', 60, nowMs),
    positions: [],
    maxQuoteAgeMs: 25_000,
    nowMs,
  });
  assert.equal(view.market.quoteFresh, false);
});

// -----------------------------------------------------------------------------
// #13 [P1] src/exdiv-arb/executor.ts — proportional estimatedPnlUsd on partial Leg 1 open fills
// -----------------------------------------------------------------------------
test('Defect #13 [P1]: ExDiv executor scales estimatedPnlUsd proportionally on partial Leg 1 open fills & attention positions', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'tp-audit-exdiv-partial-'));
  const nowMs = Date.UTC(2026, 11, 22, 22, 0, 0);
  const store = openExDivStore(dir, () => nowMs);
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });

  const oilBinding: AccountBinding = {
    venue: 'binance',
    environment: 'mainnet',
    accountId: 'oil-bn-audit',
    accountMode: 'standard',
    credentialVersion: 1,
  };
  const legQuote = (symbol: string, mid: number): ExDivLegQuote => ({
    venue: 'binance',
    symbol,
    bid: mid * 0.9998,
    ask: mid * 1.0002,
    mid,
    markPrice: mid,
    fundingRate: 0,
    fundingIntervalHours: 8,
    nextFundingTimeMs: null,
    volume24hUsd: 80_000_000,
    openInterestUsd: 10_000_000,
    bids: [{ price: mid * 0.9998, size: 100_000 }],
    asks: [{ price: mid * 1.0002, size: 100_000 }],
    stepSize: '0.01',
    tickSize: '0.01',
    minQty: '0.01',
    minNotional: 5,
    szDecimals: null,
    hlAssetId: null,
    receivedAt: nowMs,
  });
  const quotes = new Map<string, ExDivEventQuote>();
  const feed: ExDivMarketFeed = {
    async refreshEvents(events) {
      for (const e of events) quotes.set(e.id, await this.fetchEventQuote(e, new AbortController().signal));
      return quotes;
    },
    async fetchEventQuote(event: ExDivEvent) {
      const q: ExDivEventQuote = {
        eventId: event.id,
        leg1: legQuote(event.leg1.symbol, 10),
        leg2: legQuote(event.leg2.symbol, 20),
        fetchedAt: nowMs,
        stale: false,
        error: null,
      };
      quotes.set(event.id, q);
      return q;
    },
    getCachedQuote: id => quotes.get(id) ?? null,
    async resolveHlXyzAsset() { return { assetId: 110_001, szDecimals: 2 }; },
    async resolveBinanceRule() { return { stepSize: '0.01', tickSize: '0.01', minQty: '0.01', minNotional: 5 }; },
  };
  const hlClient = {
    async info() { return {}; },
    async placeIocOrder() { throw new Error('unused'); },
    async reconcileOrder() { throw new Error('unused'); },
    async cancelByCloid() { return true; },
    async readClearinghouse() { return { accountValueUsd: 0, withdrawableUsd: 0, positions: [] }; },
  } as unknown as HlXyzClient;
  const accounts = createExDivAccounts({
    dataDir: dir,
    oilBinanceBinding: oilBinding,
    oilBinanceCredentials: { apiKey: 'oil-key-12345678901234', apiSecret: 'oil-sec-12345678901234' },
    hlClient,
  });

  let fillRatio = 0.25;
  let rejectLeg2 = false;
  const binanceAdapter: ExDivBinanceAdapter = {
    async placeIoc(params): Promise<LegFillOutcome> {
      if (params.symbol === 'SOXSUSDT' || params.symbol === 'SQQQUSDT') {
        const partial = (Number(params.quantity) * fillRatio).toFixed(2);
        return { status: 'partial', filledQty: partial, avgPrice: '10', remoteOrderId: 'bn-1', error: null };
      }
      if (rejectLeg2) {
        return { status: 'rejected', filledQty: '0', avgPrice: null, remoteOrderId: null, error: 'margin' };
      }
      return { status: 'filled', filledQty: params.quantity, avgPrice: '20', remoteOrderId: 'bn-2', error: null };
    },
    async queryOrder() {
      return { status: 'uncertain', filledQty: '0', avgPrice: null, remoteOrderId: null, error: 'timeout' };
    },
  };

  const engine = createExDivEngine({ store, feed, accounts, hlClient, binanceAdapter, now: () => nowMs });
  engine.saveSettings({ expectedRevision: 1, settings: { mode: 'live' } }, 'req-live', 'sess-1');

  // Slice 1: 25% partial fill
  const prv1 = await engine.previewOpen({ eventId: 'seed-b-soxs-soxl-2026-12-29', notionalLeg1Usd: 1_000, mode: 'live' }, new AbortController().signal);
  const fullExpectedPnl = prv1.pricing.expectedPnlUsd;
  assert.ok(fullExpectedPnl > 10);
  const r1 = await engine.executeOpen({ requestId: 'req-s1', previewId: prv1.previewId }, 'req-s1', 'sess-1', new AbortController().signal) as any;
  assert.ok(Math.abs(r1.position.estimatedPnlUsd - fullExpectedPnl * 0.25) < 0.05);

  // Slice 2: another 25% partial fill merged into primary -> merged estimatedPnlUsd must be ~50% of fullExpectedPnl (NOT 200%!)
  const prv2 = await engine.previewOpen({ eventId: 'seed-b-soxs-soxl-2026-12-29', notionalLeg1Usd: 1_000, mode: 'live' }, new AbortController().signal);
  const r2 = await engine.executeOpen({ requestId: 'req-s2', previewId: prv2.previewId }, 'req-s2', 'sess-1', new AbortController().signal) as any;
  assert.equal(r2.position.mergedSlices, 2);
  assert.ok(Math.abs(r2.position.estimatedPnlUsd - fullExpectedPnl * 0.50) < 0.1);

  // Failure path: partial Leg 1 (20%) + rejected Leg 2 -> attentionPosition records actual 20% notional & 20% estimatedPnlUsd
  fillRatio = 0.20;
  rejectLeg2 = true;
  const prv3 = await engine.previewOpen({ eventId: 'seed-b-sqqq-tqqq-2026-12-23', notionalLeg1Usd: 1_000, mode: 'live' }, new AbortController().signal);
  const r3 = await engine.executeOpen({ requestId: 'req-s3', previewId: prv3.previewId }, 'req-s3', 'sess-1', new AbortController().signal) as any;
  assert.equal(r3.position.status, 'attention');
  assert.ok(Math.abs(r3.position.notionalLeg1Usd - 200) < 1);
  assert.ok(Math.abs(r3.position.estimatedPnlUsd - prv3.pricing.expectedPnlUsd * 0.20) < 0.1);
});

// -----------------------------------------------------------------------------
// #14 & #15 [P1] src/options/market.ts — poisoned 1h instruments cache, forceInstruments & strict optionsType
// -----------------------------------------------------------------------------
test('Defect #14 & #15 [P1]: OptionMarket refuses to cache empty/invalid instruments, honors forceInstruments, and rejects malformed optionsType', async () => {
  const nowMs = Date.UTC(2026, 11, 10, 8, 0, 0);
  const exp = nowMs + 7 * DAY_MS;

  // Defect #15: parseChain strict optionType resolution
  const parsed = parseChain([
    { symbol: 'BTC-17DEC26-100000-C', deliveryTime: String(exp), strikePrice: '100000' }, // omitted optionsType -> inferred 'Call' from -C
    { symbol: 'BTC-17DEC26-100000-C', deliveryTime: String(exp), strikePrice: '100000', optionsType: 'Put' }, // conflicts with -C -> rejected!
    { symbol: 'BTC-17DEC26-100000-X', deliveryTime: String(exp), strikePrice: '100000', optionsType: 'Perp' }, // unrecognized -> rejected!
    { symbol: 'BTC-17DEC26-95000-P', deliveryTime: String(exp), strikePrice: '95000', optionsType: 'Put' },
  ], [
    { symbol: 'BTC-17DEC26-100000-C', delta: '0.5', markPrice: '2000', bid1Price: '1990', ask1Price: '2010', markIv: '0.5' },
    { symbol: 'BTC-17DEC26-95000-P', delta: '-0.3', markPrice: '1200', bid1Price: '1190', ask1Price: '1210', markIv: '0.52' },
  ], nowMs);
  assert.equal(parsed.rows.length, 2);
  assert.equal(parsed.rows[0]!.optionType, 'Call');
  assert.equal(parsed.rows[1]!.optionType, 'Put');

  // Defect #14: transient empty instruments response must NOT poison the 1-hour cache
  let clock = nowMs;
  let instrumentCalls = 0;
  let returnEmpty = true;
  const market = createOptionMarket({
    async instruments() {
      instrumentCalls += 1;
      if (returnEmpty) return [];
      return [
        { symbol: 'BTC-17DEC26-100000-C', deliveryTime: String(exp), strikePrice: '100000', optionsType: 'Call' },
        { symbol: 'BTC-17DEC26-95000-P', deliveryTime: String(exp), strikePrice: '95000', optionsType: 'Put' },
      ];
    },
    async tickers() {
      return [
        { symbol: 'BTC-17DEC26-100000-C', delta: '0.5', markPrice: '2000', bid1Price: '1990', ask1Price: '2010', markIv: '0.5' },
        { symbol: 'BTC-17DEC26-95000-P', delta: '-0.3', markPrice: '1200', bid1Price: '1190', ask1Price: '1210', markIv: '0.52' },
      ];
    },
    async underlying() { return { indexPrice: '100000' }; },
  } as any, { now: () => clock, log: () => undefined });

  assert.equal(await market.refresh(), null);
  assert.equal(instrumentCalls, 1);

  // 10s later (well within 1h INSTRUMENT_REFRESH_MS), venue recovers -> must re-fetch instruments instead of reusing empty cache!
  clock += 10_000;
  returnEmpty = false;
  const recovered = await market.refresh();
  assert.ok(recovered !== null);
  assert.equal(instrumentCalls, 2);

  // forceInstruments=true bypasses fresherThanMs cache window
  clock += 1_000;
  await market.refresh({ fresherThanMs: 60_000, forceInstruments: true });
  assert.equal(instrumentCalls, 3);
});

// -----------------------------------------------------------------------------
// #16 & #17 [P1] src/options/iv-monitor.ts — stale RV isolation, failed notify retry & clock-rollback testAlert
// -----------------------------------------------------------------------------
test('Defect #16 & #17 [P1]: Options IV monitor purges stale RV from live metrics/regime, keeps alert armed when notify throws, and recovers testAlert on clock rollback', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tp-audit-iv-mon-'));
  let clock = Date.UTC(2026, 11, 5, 12, 0, 0);
  let failRv = false;
  let throwNotify = true;
  const sent: string[] = [];
  let testSent = 0;

  const store = openIvStore(join(dir, OPTIONS_IV_DATABASE));
  try {
    const source: DeribitIvSource = {
      async dvol({ resolution }) {
        const dayFloor = Math.floor(clock / DAY_MS) * DAY_MS;
        if (resolution === '1D') {
          const candles = Array.from({ length: 365 }, (_, i) => {
            const val = i === 364 ? 42 : 45 + (i % 40);
            return { time: dayFloor - (364 - i) * DAY_MS, open: val, high: val + 2, low: val - 2, close: val };
          });
          return { candles, complete: true, sourceAt: clock, receivedAt: clock };
        }
        return {
          candles: [
            { time: clock - DAY_MS, open: 43, high: 44, low: 42, close: 43 },
            { time: clock - HOUR_MS, open: 42, high: 43, low: 41, close: 42 },
          ],
          complete: true,
          sourceAt: clock,
          receivedAt: clock,
        };
      },
      async rv() {
        if (failRv) throw new Error('deribit rv timeout');
        // High RV=55 vs DVOL=42 -> ivMinusRv = -13 ('iv_discount' when percentile isn't low, or visible in rv/ivMinusRv)
        return { points: [{ time: clock - HOUR_MS, value: 55 }], sourceAt: clock, receivedAt: clock };
      },
      async instruments() {
        return {
          rows: [
            { instrumentName: 'BTC-15DEC26-100000-C', strike: 100_000, optionType: 'call', expirationTimestamp: clock + 10 * DAY_MS, isActive: true, tickSize: 0.0005, minTradeAmount: 0.1 },
            { instrumentName: 'BTC-4APR27-100000-C', strike: 100_000, optionType: 'call', expirationTimestamp: clock + 120 * DAY_MS, isActive: true, tickSize: 0.0005, minTradeAmount: 0.1 },
          ],
          sourceAt: clock,
          receivedAt: clock,
        };
      },
      async bookSummary() {
        return {
          rows: [
            { instrumentName: 'BTC-15DEC26-100000-C', markIv: 43, bidPrice: 0.02, askPrice: 0.021, midPrice: 0.0205, markPrice: 0.0205, underlyingPrice: 100_000, underlyingIndex: 'SYN.BTC', openInterest: 100, volume: 10, volumeUsd: 10_000, creationTimestamp: clock },
            { instrumentName: 'BTC-4APR27-100000-C', markIv: 46, bidPrice: 0.08, askPrice: 0.082, midPrice: 0.081, markPrice: 0.081, underlyingPrice: 100_000, underlyingIndex: 'SYN.BTC', openInterest: 200, volume: 15, volumeUsd: 20_000, creationTimestamp: clock },
          ],
          sourceAt: clock,
          receivedAt: clock,
        };
      },
    };

    const monitor = createOptionsIvMonitor({
      source,
      store,
      now: () => clock,
      staleMs: 180_000,
      robotName: '告警机器人',
      notify: (msg) => {
        if (throwNotify) throw new Error('sqlite outbox busy');
        sent.push(msg);
        return true;
      },
      sendTest: async () => { testSent += 1; },
      log: () => undefined,
    });

    monitor.saveAlerts({
      expectedRevision: 0,
      config: { ...DEFAULT_IV_ALERT_CONFIG, enabled: true, currencies: ['BTC'], lowPercentile365d: 20, cooldownMinutes: 60 },
    });

    // Poll 1: notify throws -> delivered='failed', rule MUST remain armed so Poll 2 retries!
    await monitor.refreshOnce();
    assert.equal(sent.length, 0);
    assert.equal(monitor.alertsView().history[0]?.delivered, 'failed');
    assert.equal(monitor.view('BTC', '90d').detail.rv, 55);

    // Poll 2 (60s later, still in same low-vol regime, within 60m cooldown): notify recovers -> alert MUST fire!
    throwNotify = false;
    clock += 60_000;
    await monitor.refreshOnce();
    assert.equal(sent.length, 1);

    // Defect #16: RV endpoint stalls > staleMs while hourly DVOL & option book keep refreshing -> stale RV purged from live metrics!
    failRv = true;
    clock += 240_000;
    await monitor.refreshOnce();
    const afterRvStale = monitor.view('BTC', '90d');
    assert.equal(afterRvStale.detail.stale, false, 'core DVOL + book are still fresh');
    assert.equal(afterRvStale.detail.rv, null, 'stale RV > staleMs must not be served as live RV');
    assert.equal(afterRvStale.detail.ivMinusRv, null);
    assert.equal(afterRvStale.overview.BTC.rv, null);

    // Defect #17b: testAlert recovers after clock rollback
    await monitor.testAlert();
    assert.equal(testSent, 1);
    clock -= 300_000;
    await monitor.testAlert();
    assert.equal(testSent, 2);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

// -----------------------------------------------------------------------------
// #18 [P1] src/options/iv-math.ts — NaN/Infinity resistance + analytical Black-76 pricing/Greeks/IV solver
// -----------------------------------------------------------------------------
test('Defect #18 [P1] & Analytical Black-76 Solver: NaN-safe DVOL/RV/OI metrics and exact Put-Call parity / IV inversion / T<=0 safety', () => {
  const nowMs = Date.UTC(2026, 11, 5, 12, 0, 0);
  const candles: IvDvolCandle[] = [
    { time: nowMs - 2 * DAY_MS, open: 50, high: Number.NaN, low: Number.NaN, close: 50 },
    { time: nowMs - DAY_MS, open: 48, high: 52, low: 46, close: 48 },
    { time: nowMs, open: 45, high: 49, low: 44, close: Number.NaN }, // corrupt latest close skipped cleanly
  ];
  const w = computeWindowStats(candles, 49, nowMs, 30, true);
  assert.equal(w.sampleDays, 2);
  assert.equal(w.low, 46);
  assert.equal(w.high, 52);
  assert.ok(Number.isFinite(w.ivRank));
  assert.equal(findReferenceClose(candles, nowMs, 2 * HOUR_MS, HOUR_MS), null);

  const instruments = new Map<string, IvInstrumentMeta>([
    ['BTC-4APR27-100000-C', { instrumentName: 'BTC-4APR27-100000-C', strike: 100_000, optionType: 'call', expirationTimestamp: nowMs + 100 * DAY_MS, isActive: true, tickSize: 0.0005, minTradeAmount: 0.1 }],
  ]);
  const bookRows: IvBookRow[] = [{
    instrumentName: 'BTC-4APR27-100000-C',
    markIv: 50,
    bidPrice: 0.08,
    askPrice: 0.085,
    midPrice: 0.0825,
    markPrice: 0.0825,
    underlyingPrice: 100_000,
    underlyingIndex: 'SYN.BTC',
    openInterest: Number.NaN,
    volume: 10,
    volumeUsd: Number.POSITIVE_INFINITY,
    creationTimestamp: nowMs,
  }];
  const metrics = buildCurrencyMetrics({
    currency: 'BTC',
    nowMs,
    dailyDvol: candles,
    hourlyDvol: candles,
    rvPoints: [{ time: nowMs - HOUR_MS, value: 44 }, { time: nowMs, value: Number.NaN }],
    bookRows,
    instruments,
  });
  assert.equal(metrics.dvol, 48);
  assert.equal(metrics.rv, 44);
  assert.equal(metrics.termStructure[0]?.openInterest, null);
  assert.equal(metrics.termStructure[0]?.volumeUsd, null);

  // Analytical Black-76 pricing, Greeks, and IV round-trip across ATM, ITM, deep OTM, near-expiry, high/low vol
  for (const F of [3_000, 100_000]) {
    for (const moneyness of [0.45, 0.75, 0.95, 1.0, 1.05, 1.35, 2.2]) {
      const K = F * moneyness;
      for (const T of [1 / 365, 14 / 365, 90 / 365, 1.5]) {
        for (const sigma of [0.08, 0.55, 1.85]) {
          for (const type of ['call', 'put'] as const) {
            const p = black76Price(F, K, T, sigma, type, 0.02)!;
            const g = black76Greeks(F, K, T, sigma, type, 0.02)!;
            assert.ok(Math.abs(p - g.price) <= 1e-10 * F);
            assert.ok(Number.isFinite(g.delta) && Number.isFinite(g.gamma) && Number.isFinite(g.vega) && Number.isFinite(g.thetaPerDay));
            const intrinsic = Math.exp(-0.02 * T) * (type === 'call' ? Math.max(0, F - K) : Math.max(0, K - F));
            if (p - intrinsic > 1e-7 * F) {
              const solved = solveBlack76ImpliedVol(p, F, K, T, type, 0.02);
              assert.ok(solved !== null && Math.abs(solved - sigma) < 1e-5, `F=${F} K=${K} T=${T} sigma=${sigma} type=${type} solved=${solved}`);
            }
          }
          // Put-Call parity: C - P = e^(-rT) * (F - K)
          const c = black76Greeks(F, K, T, sigma, 'call', 0.03)!;
          const p = black76Greeks(F, K, T, sigma, 'put', 0.03)!;
          const disc = Math.exp(-0.03 * T);
          assert.ok(Math.abs((c.price - p.price) - disc * (F - K)) < 1e-7 * F);
          assert.ok(Math.abs((c.delta - p.delta) - disc) < 1e-7);
        }
      }
    }
  }

  // Boundary & failure-path assertions: T <= 0, sigma = 0, arbitrage violations, NaN/negative inputs
  const expiredItmCall = black76Greeks(105_000, 100_000, 0, 0.6, 'call')!;
  assert.equal(expiredItmCall.price, 5_000);
  assert.equal(expiredItmCall.delta, 1);
  assert.equal(expiredItmCall.gamma, 0);
  assert.equal(expiredItmCall.vega, 0);
  assert.equal(black76Price(-1, 100, 0.5, 0.5, 'call'), null);
  assert.equal(solveBlack76ImpliedVol(4_000, 105_000, 100_000, 0.25, 'call'), null, 'below intrinsic must return null');
  assert.equal(solveBlack76ImpliedVol(5_000, 105_000, 100_000, 0.25, 'call'), 0, 'exact intrinsic returns 0');
  assert.equal(solveBlack76ImpliedVol(106_000, 105_000, 100_000, 0.25, 'call'), null, 'above forward upper bound returns null');

  const batch = solveOptionChainIvGreeksBatch({
    count: 3,
    prices: [black76Price(100_000, 110_000, 0.25, 0.6, 'call')!, -5, 1_000],
    forwards: [100_000, 100_000, 105_000],
    strikes: [110_000, 100_000, 100_000],
    tYears: [0.25, 0.25, 0.25],
    isCall: [1, 1, 1],
  });
  assert.equal(batch.valid[0], 1);
  assert.ok(Math.abs(batch.impliedVols[0]! - 0.6) < 1e-6);
  assert.equal(batch.valid[1], 0);
  assert.equal(batch.valid[2], 0); // 1000 < intrinsic 5000 -> invalid arbitrage price
});

// -----------------------------------------------------------------------------
// #19 [P1] src/options/rfq.ts — filledOrders positive finite trade price validation
// -----------------------------------------------------------------------------
test('Defect #19 [P1]: RFQ filledOrders rejects missing, zero, negative, or NaN execution prices', () => {
  const rfq = {
    rfqId: 'rfq-audit-1',
    legs: [{ symbol: 'BTC-25DEC26-100000-C', side: 'Buy', qty: '1', expiry: 0, strike: 100_000, optionType: 'Call', referencePrice: 1200 }],
  } as unknown as RfqRecord;

  for (const badPrice of [undefined, '', '0', '-50', 'NaN']) {
    assert.throws(
      () => filledOrders(rfq, [{
        rfqId: 'rfq-audit-1',
        status: 'Filled',
        legs: [{ symbol: 'BTC-25DEC26-100000-C', qty: '1', price: badPrice, orderId: 'ord-1', resultCode: 0 }],
      }]),
      /询价成交价格无效/,
    );
  }
});

// -----------------------------------------------------------------------------
// #20 [P1/P2] src/options/ai-context.ts & src/options/store.ts — gapped kline RV/returns & safe SQLite rollback
// -----------------------------------------------------------------------------
test('Defect #20 [P1/P2]: computeRealizedVol normalizes gapped klines & calendar-anchors 7d/30d returns; OptionsStore guards db.isTransaction on ROLLBACK', () => {
  const nowMs = Date.UTC(2026, 11, 20, 0, 0, 0);
  // Build 15 klines where days 1..9 before nowMs are MISSING (a 10-day gap right before the latest candle!)
  const gappedRows: string[][] = [];
  for (let i = 0; i < 15; i++) {
    const daysBack = i === 0 ? 0 : i + 9; // 0, 10, 11, 12, ...
    const start = nowMs - daysBack * DAY_MS;
    const close = i === 0 ? 110_000 : 100_000 * (1 + 0.005 * (i % 2 === 0 ? 1 : -1));
    gappedRows.push([String(start), String(close), String(close * 1.01), String(close * 0.99), String(close)]);
  }
  const rv = computeRealizedVol(gappedRows)!;
  assert.ok(rv !== null);
  // Because day -7 is inside the 10-day outage gap, ret7dPct MUST be null rather than misreporting day -16 as a 7-day return!
  assert.equal(rv.ret7dPct, null);

  // SQLite store rollback guard when SQLite auto-aborts transaction
  const dir = mkdtempSync(join(tmpdir(), 'tp-audit-opt-store-'));
  try {
    const dbFile = join(dir, 'options.sqlite');
    const store = openOptionsStore(dbFile);
    try {
      // Trigger an explicit SQLite ROLLBACK scenario via trigger that raises ABORT/ROLLBACK on invalid execTime
      const rawDb = new DatabaseSync(dbFile);
      rawDb.exec(`
        CREATE TRIGGER abort_bad_exec BEFORE INSERT ON executions
        WHEN NEW.exec_time < 0
        BEGIN
          SELECT RAISE(ROLLBACK, 'simulated_disk_full_auto_rollback');
        END;
      `);
      rawDb.close();

      assert.throws(
        () => store.saveExecutions([{ execId: 'e-bad', execTime: -1, symbol: 'BTC-25DEC26-100000-C', side: 'Buy', qty: '1', price: 100, fee: 0, orderId: 'o1', orderLinkId: 'l1' } as any]),
        /simulated_disk_full_auto_rollback/,
      );
    } finally {
      store.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
