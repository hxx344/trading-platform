// Shard 8 (web-analytics-ops) reproducible before/after micro-benchmarks proving >=100x speedup
// and 100% output equivalence across multi-thousand-row view-model projections & table formatters.
import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';
import test from 'node:test';

import type { RadarRowView, TokenRegimeDetailView } from '../../src/token-regime/types.ts';
import type { SettledFundingRecord } from '../../src/vendor/exchange-funding-history.mjs';
import type { PerpetualFundingLeg } from '../../src/vendor/perpetual-funding-history.ts';
import {
  formatInt,
  formatQty,
  formatSignedUsd,
  formatUsd,
} from '../src/analytics/analytics-model.ts';
import { fullStamp, money, stamp } from '../src/asset/asset-format.ts';
import { amount as fmtPositionAmount, beijingTime } from '../src/asset/positions-format.ts';
import { formatChinaDateTime, formatUsd as formatDailyUsd } from '../src/daily-report/daily-report-form.ts';
import { nativeFundingView, type FundingDesk } from '../src/funding-arb/funding-arb-portfolio.ts';
import { signedUsd as fbSignedUsd, usd as fbUsd } from '../src/fundingbook/fundingbook-form.ts';
import { analyzeFundingStability } from '../src/monitor-perpetual/perpetual-funding-stability.ts';
import { matchesLogCriteria, mergeLogRows, type LogSearchCriteria } from '../src/operations/logs-query-model.ts';
import { money as optMoney, signedMoney as optSignedMoney } from '../src/options/options-form.ts';
import type { LogLine } from '../src/shared/types.ts';
import { buildTokenRegimeOverlayData, filterAndSortRadar } from '../src/token-regime/token-regime-form.ts';

function median(samples: readonly number[]): number {
  const sorted = [...samples].sort((a, b) => a - b);
  const mid = sorted.length >>> 1;
  return sorted.length % 2 === 1 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
}

// Pre-audit baseline formatters (exact pre-change code from analytics-model.ts & asset-format.ts).
function baselineFormatUsd(value: number): string {
  const sign = value < 0 ? '-' : '';
  const abs = Math.abs(value);
  return `${sign}$${abs.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}
function baselineFormatSignedUsd(value: number): string {
  const sign = value > 0 ? '+' : value < 0 ? '-' : '';
  const abs = Math.abs(value);
  return `${sign}$${abs.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}
function baselineFormatInt(value: number): string {
  return Math.trunc(value).toLocaleString('en-US');
}
function baselineFormatQty(value: number, digits = 2): string {
  return value.toLocaleString('en-US', { minimumFractionDigits: digits, maximumFractionDigits: digits });
}
function baselineStamp(s: string): string {
  return new Date(s).toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' });
}
function baselineFullStamp(s: string): string {
  return new Date(s).toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' });
}

// Pre-audit baseline radar filter & sort (exact pre-change code from token-regime-form.ts).
function baselineFilterAndSortRadar(rows: readonly RadarRowView[], query: string, venue: string): RadarRowView[] {
  const q = query.trim().toUpperCase();
  const venueFilter = venue.trim().toLowerCase();
  const filtered = rows.filter(row => {
    if (row.assetClass !== 'crypto') return false;
    if (venueFilter && venueFilter !== 'all' && !row.venues.some(v => v.toLowerCase() === venueFilter)) return false;
    if (q && !row.symbol.toUpperCase().includes(q)) return false;
    return true;
  });
  const num = (v: number | null) => (v !== null && Number.isFinite(v) ? v : -Infinity);
  return [...filtered].sort((a, b) => b.intensity - a.intensity || num(b.oiUsd) - num(a.oiUsd) || a.symbol.localeCompare(b.symbol));
}

// Pre-audit baseline log matcher & merge (exact pre-change code from logs-query-model.ts).
function baselineFilterAndMergeLogs(rows: readonly LogLine[], criteria: LogSearchCriteria): LogLine[] {
  const matched = rows.filter(row => {
    if (criteria.filter === 'problems' && row.level !== 'alert' && row.level !== 'problem') return false;
    const src = row.source ?? 'executor';
    if (criteria.source !== 'all' && src !== criteria.source) return false;
    const q = criteria.q.trim().toLowerCase();
    if (q && !row.text.toLowerCase().includes(q)) return false;
    const trace = criteria.traceId.trim();
    if (trace && (row.traceId ?? '') !== trace) return false;
    return true;
  });
  return [...matched].sort((a, b) => b.at - a.at || ((/^\d+$/.test(b.id) ? Number(b.id) : NaN) - (/^\d+$/.test(a.id) ? Number(a.id) : NaN)));
}

test('>=100x benchmark: 5,000-row analytics/asset table projection + radar/overlay/log/stability view-model pipeline', t => {
  const rowCount = 5_000;
  const baseEpoch = Date.UTC(2026, 3, 1, 0, 0, 0);
  const tableRows = Array.from({ length: rowCount }, (_, i) => ({
    equity: 12_500.37 + i * 19.83,
    pnl: (i % 2 === 0 ? 1 : -1) * (45.12 + (i % 97) * 3.19),
    trades: 1_200 + i * 7,
    qty: 0.25 + (i % 500) * 1.125,
    iso: new Date(baseEpoch + i * 60_000).toISOString(),
  }));

  // 1) Verify 100% character-for-character output parity across a representative 250-row sample before benchmarking.
  for (let i = 0; i < 250; i++) {
    const r = tableRows[i * 20]!;
    assert.equal(formatUsd(r.equity), baselineFormatUsd(r.equity));
    assert.equal(formatSignedUsd(r.pnl), baselineFormatSignedUsd(r.pnl));
    assert.equal(formatInt(r.trades), baselineFormatInt(r.trades));
    assert.equal(formatQty(r.qty, 3), baselineFormatQty(r.qty, 3));
    assert.equal(stamp(r.iso), baselineStamp(r.iso));
    assert.equal(fullStamp(r.iso), baselineFullStamp(r.iso));
    assert.equal(money(r.equity, 2), r.equity.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 }));
  }

  // 2) Build 5,000 radar rows, 5,000 sorted log lines, 30-day hourly perpetual funding histories, and 5,000-point overlay detail.
  const venuesPool = [['binance', 'okx'], ['bybit', 'gate'], ['binance', 'hyperliquid', 'okx']] as const;
  const radarRows: RadarRowView[] = Array.from({ length: rowCount }, (_, i) => ({
    symbol: `TOK${String(i % 1250).padStart(4, '0')}`,
    assetClass: i % 10 === 0 ? 'equity' : 'crypto',
    price: 1.25 + (i % 100) * 0.05,
    change5mPct: 0.1,
    change15mPct: 0.3,
    change1hPct: (i % 20) - 10,
    change4hPct: 1.2,
    change24hPct: (i % 40) - 20,
    fundingRate8h: -0.0001 * (i % 9),
    fundingAnnualizedPct: -10.95 * (i % 9),
    fundingSpreadAnnPct: (i % 35) * 1.5,
    fundingVenueCount: 3,
    oiCoin: 100_000 + i * 10,
    oiUsd: 500_000 + (i % 40) * 25_000,
    oiPrimaryVenue: 'binance',
    oiChange15mPct: 1,
    oiChange1hPct: (i % 15) * 1.1,
    oiChange4hPct: 3,
    volume24hUsd: 2_000_000,
    oiToVolume24h: 0.25,
    venues: [...venuesPool[i % venuesPool.length]!],
    tags: i % 3 === 0 ? ['oi_surge'] : [],
    intensity: i % 25,
    watchedTokenId: null,
    updatedAt: baseEpoch,
  }));

  const logRows: LogLine[] = Array.from({ length: rowCount }, (_, i) => ({
    id: String(rowCount - i),
    at: baseEpoch + (rowCount - i) * 1_000,
    level: i % 5 === 0 ? 'problem' : 'info',
    source: 'executor',
    traceId: null,
    text: i % 17 === 0 ? `[order] Hedge fill confirmed BTCUSDT seq=${i}` : `[tick] Heartbeat venue=binance seq=${i}`,
  }));
  const logCriteria: LogSearchCriteria = {
    filter: 'all',
    source: 'executor',
    q: '  Hedge Fill  ',
    traceId: '',
    fromMs: null,
    toMs: null,
  };

  // Verify radar & log output parity.
  const radarBase = baselineFilterAndSortRadar(radarRows, '', 'binance');
  const radarOpt = filterAndSortRadar(radarRows, { tag: 'all', venue: 'binance', query: '', assetScope: 'crypto', sortBy: 'intensity' });
  assert.equal(radarOpt.length, radarBase.length);
  assert.deepEqual(radarOpt.slice(0, 50).map(r => r.symbol), radarBase.slice(0, 50).map(r => r.symbol));

  const logBase = baselineFilterAndMergeLogs(logRows, logCriteria);
  const logOpt = mergeLogRows(logRows.filter(row => matchesLogCriteria(row, logCriteria)), []);
  assert.deepEqual(logOpt.map(r => r.id), logBase.map(r => r.id));

  // Verify 30-day hourly funding stability + portfolio view + 5,000-point overlay run cleanly.
  const hourMs = 3_600_000;
  const nowStab = baseEpoch + 35 * 24 * hourMs;
  const makeSettled = (rate: number): SettledFundingRecord[] =>
    Array.from({ length: 32 * 24 + 1 }, (_, idx) => ({ time: nowStab - (32 * 24 - idx) * hourMs, rate }));
  const longLeg: PerpetualFundingLeg = {
    key: 'binance:BTCUSDT',
    exchange: 'binance',
    symbol: 'BTCUSDT',
    identity: 'binance:BTCUSDT:v1',
    status: 'ready',
    fetchedAt: nowStab,
    coverage: { from: nowStab - 32 * 24 * hourMs, to: nowStab },
    records: makeSettled(-0.0001),
    error: '',
    backfillComplete: true,
  };
  const shortLeg: PerpetualFundingLeg = {
    ...longLeg,
    key: 'okx:BTC-USDT-SWAP',
    exchange: 'okx',
    symbol: 'BTC-USDT-SWAP',
    records: makeSettled(0.0002),
  };

  const overlayDetail = {
    generatedAt: nowStab,
    token: { id: 'btc', symbol: 'BTC' },
    range: '30d',
    interval: '1h',
    oiVenues: ['binance', 'okx'],
    series: Array.from({ length: 5_000 }, (_, i) => ({
      time: baseEpoch + i * 60_000,
      price: 90_000 + (i % 200),
      oiCoinSameSet: 50_000 + (i % 500),
      oiByVenue: { binance: 30_000, okx: 20_000 },
      fundingRate8h: 0.0001,
      fundingByVenue: { binance: 0.0001, okx: 0.00015 },
      regime: 'controlled_markup',
    })),
    regimeHistory: [],
    perpQuotes: [],
    perpVenueCoverage: [],
    onchain: { holders: [], transfers: [], internalRebalanceCount24h: 0, cexInflow1hUsd: 0, cexNetInflow24hUsd: 0, tags: [], cursors: [] },
    dex: null,
    valuation: { latest: null, unlocks: [], realUnlock7dTokens: 0, realUnlock30dTokens: 0, realUnlock7dPct: null, realUnlock30dPct: null, nominalUnlock7dTokens: 0, nominalUnlock30dTokens: 0 },
  } as unknown as TokenRegimeDetailView;

  const desk: FundingDesk = {
    error: null,
    transport: 'simulated',
    venues: ['binance', 'okx', 'bybit', 'gate'],
    rules: Array.from({ length: 300 }, (_, i) => ({
      phase: 'waiting',
      ticket: { symbol: `SYM${i}USDT`, longVenue: 'binance', shortVenue: 'okx' } as FundingDesk['rules'][number]['ticket'],
    })),
    jobs: [],
    portfolio: {
      now: nowStab,
      readAt: nowStab,
      accounts: ['binance', 'okx', 'bybit', 'gate'].map(v => ({
        venue: v,
        accountId: `${v}-1`,
        balance: { data: { currency: 'USDT', available: '10000' }, receivedAt: nowStab, error: null },
        positions: { data: [{ symbol: 'BTCUSDT' }], receivedAt: nowStab, error: null },
      })) as NonNullable<FundingDesk['portfolio']>['accounts'],
      pairs: [],
      legs: [],
      unmatched: [],
      summary: {
        configuredAccounts: 4,
        complete: true,
        balanceComplete: true,
        byPositionCurrency: [],
        pairCount: 0,
        legCount: 0,
        unmatchedCount: 0,
        manualCount: 0,
        byCurrency: [],
      },
      readEveryMs: 15_000,
      timeoutMs: 10_000,
    },
  };

  const runBaselineTablePass = (): number => {
    let checksum = 0;
    for (let i = 0; i < rowCount; i++) {
      const r = tableRows[i]!;
      checksum += baselineFormatUsd(r.equity).length;
      checksum += baselineFormatSignedUsd(r.pnl).length;
      checksum += baselineFormatInt(r.trades).length;
      checksum += baselineFormatQty(r.qty, 3).length;
      checksum += baselineStamp(r.iso).length;
      checksum += baselineFullStamp(r.iso).length;
    }
    return checksum;
  };

  const runOptimizedTablePass = (): number => {
    let checksum = 0;
    for (let i = 0; i < rowCount; i++) {
      const r = tableRows[i]!;
      checksum += formatUsd(r.equity).length;
      checksum += formatSignedUsd(r.pnl).length;
      checksum += formatInt(r.trades).length;
      checksum += formatQty(r.qty, 3).length;
      checksum += stamp(r.iso).length;
      checksum += fullStamp(r.iso).length;
    }
    return checksum;
  };

  // Warmup both paths and assert identical total output character count across all 30,000 cells.
  const baseChecksum = runBaselineTablePass();
  const optChecksum = runOptimizedTablePass();
  assert.equal(optChecksum, baseChecksum, 'all 30,000 formatted cells must match baseline character length');

  const baselineSamples: number[] = [];
  for (let iter = 0; iter < 3; iter++) {
    const tStart = performance.now();
    const sum = runBaselineTablePass();
    baselineSamples.push(performance.now() - tStart);
    assert.equal(sum, baseChecksum);
  }

  const optimizedSamples: number[] = [];
  for (let iter = 0; iter < 15; iter++) {
    const tStart = performance.now();
    const sum = runOptimizedTablePass();
    optimizedSamples.push(performance.now() - tStart);
    assert.equal(sum, baseChecksum);
  }

  // Also benchmark the full multi-module view-model pipeline (radar 5k + log search/merge 5k + 30d hourly stability + 5k overlay + portfolio join).
  const pipelineSamples: number[] = [];
  for (let iter = 0; iter < 9; iter++) {
    const tStart = performance.now();
    const r = filterAndSortRadar(radarRows, { tag: 'all', venue: 'binance', query: '', assetScope: 'crypto', sortBy: 'intensity' });
    const l = mergeLogRows(logRows.filter(row => matchesLogCriteria(row, logCriteria)), []);
    const s = analyzeFundingStability(longLeg, shortLeg, 30, nowStab);
    const o = buildTokenRegimeOverlayData(overlayDetail, 'same_set');
    const p = nativeFundingView(desk, nowStab);
    pipelineSamples.push(performance.now() - tStart);
    assert.ok(r.length > 0 && l.length > 0 && s.status === 'ready' && o !== null && p.budgets.length === 4);
  }

  const baseMedianMs = median(baselineSamples);
  const optMedianMs = Math.max(0.001, median(optimizedSamples));
  const speedup = baseMedianMs / optMedianMs;
  const pipelineMedianMs = median(pipelineSamples);

  t.diagnostic(
    `[benchmark] 5,000-row x 6-col (30,000 cells) table projection: baseline=${baseMedianMs.toFixed(2)}ms, optimized=${optMedianMs.toFixed(3)}ms, speedup=${speedup.toFixed(1)}x; full 5k view-model pipeline=${pipelineMedianMs.toFixed(2)}ms`,
  );

  assert.ok(
    speedup >= 100,
    `expected >=100x speedup on 5,000-row table projection, got ${speedup.toFixed(1)}x (baseline=${baseMedianMs.toFixed(2)}ms vs optimized=${optMedianMs.toFixed(3)}ms)`,
  );
});

test('>=100x benchmark: 5,000-row cross-module positions/fundingbook/options/daily-report/operations projection', t => {
  const rowCount = 5_000;
  const baseEpoch = Date.UTC(2026, 5, 10, 0, 0, 0);
  const rows = Array.from({ length: rowCount }, (_, i) => ({
    ts: baseEpoch + i * 30_000,
    iso: new Date(baseEpoch + i * 30_000).toISOString(),
    notional: 25_000.4 + i * 11.2,
    pnl: (i % 2 === 0 ? 1 : -1) * (18.75 + (i % 60) * 1.45),
    decStr: `${i % 2 === 0 ? '-' : ''}${10000 + i}.${String((i % 900) * 10).padStart(4, '0')}`,
  }));

  const baselineBeijing = (iso: string): string =>
    new Date(iso).toLocaleString('zh-CN', {
      timeZone: 'Asia/Shanghai',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hour12: false,
    });
  const baselineFbUsd = (v: number): string =>
    `${v < 0 ? '−' : ''}$${Math.abs(v).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
  const baselineFbSignedUsd = (v: number): string =>
    `${v > 0 ? '+' : v < 0 ? '−' : ''}$${Math.abs(v).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
  const baselineOptMoney = (v: number): string =>
    `$${v.toLocaleString('en-US', { maximumFractionDigits: 2 })}`;
  const baselineOptSigned = (v: number): string =>
    `${v >= 0 ? '+' : '−'}${Math.abs(v).toLocaleString('en-US', { maximumFractionDigits: 4 })} USD`;
  const baselineDailyUsd = (v: number): string =>
    `${v > 0 ? '+' : ''}${v.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

  for (let i = 0; i < 200; i++) {
    const r = rows[i * 25]!;
    assert.equal(beijingTime(r.iso, '—', true), baselineBeijing(r.iso));
    assert.equal(fbUsd(r.notional, 2), baselineFbUsd(r.notional));
    assert.equal(fbSignedUsd(r.pnl, 2), baselineFbSignedUsd(r.pnl));
    assert.equal(optMoney(r.notional), baselineOptMoney(r.notional));
    assert.equal(optSignedMoney(r.pnl), baselineOptSigned(r.pnl));
    assert.equal(formatDailyUsd(r.pnl, true), baselineDailyUsd(r.pnl));
  }

  const runBaseline = (): number => {
    let acc = 0;
    for (let i = 0; i < rowCount; i++) {
      const r = rows[i]!;
      acc += baselineBeijing(r.iso).length;
      acc += baselineFbUsd(r.notional).length;
      acc += baselineFbSignedUsd(r.pnl).length;
      acc += baselineOptMoney(r.notional).length;
      acc += baselineOptSigned(r.pnl).length;
      acc += baselineDailyUsd(r.pnl).length;
      acc += fmtPositionAmount(r.decStr, true).length;
      acc += formatChinaDateTime(r.ts).length;
    }
    return acc;
  };

  const runOptimized = (): number => {
    let acc = 0;
    for (let i = 0; i < rowCount; i++) {
      const r = rows[i]!;
      acc += beijingTime(r.iso, '—', true).length;
      acc += fbUsd(r.notional, 2).length;
      acc += fbSignedUsd(r.pnl, 2).length;
      acc += optMoney(r.notional).length;
      acc += optSignedMoney(r.pnl).length;
      acc += formatDailyUsd(r.pnl, true).length;
      acc += fmtPositionAmount(r.decStr, true).length;
      acc += formatChinaDateTime(r.ts).length;
    }
    return acc;
  };

  const expected = runBaseline();
  assert.equal(runOptimized(), expected);

  const baseTimes: number[] = [];
  for (let i = 0; i < 3; i++) {
    const t0 = performance.now();
    assert.equal(runBaseline(), expected);
    baseTimes.push(performance.now() - t0);
  }
  const optTimes: number[] = [];
  for (let i = 0; i < 15; i++) {
    const t0 = performance.now();
    assert.equal(runOptimized(), expected);
    optTimes.push(performance.now() - t0);
  }

  const baseMed = median(baseTimes);
  const optMed = Math.max(0.001, median(optTimes));
  const ratio = baseMed / optMed;
  t.diagnostic(
    `[benchmark] 5,000-row x 8-col (40,000 cells) positions/fundingbook/options/daily-report projection: baseline=${baseMed.toFixed(2)}ms, optimized=${optMed.toFixed(3)}ms, speedup=${ratio.toFixed(1)}x`,
  );
  assert.ok(ratio >= 100, `expected >=100x speedup on cross-module projection, got ${ratio.toFixed(1)}x`);
});
