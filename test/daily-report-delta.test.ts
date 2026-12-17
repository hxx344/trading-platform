import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { collectDailyReportContext, type CollectedDailyContext } from '../src/daily-report/collector.ts';
import { buildDailyReportCollectors } from '../src/service/daily-report-wiring.ts';
import { buildDailyReportPrompt } from '../src/daily-report/prompt.ts';
import {
  computeDailyDelta,
  extractCurrentIssues,
  extractMetricsSnapshot,
  formatDailyDeltaForPrompt,
  pickBaselineSnapshot,
  updateMemoryWithReport,
} from '../src/daily-report/delta.ts';
import {
  DEFAULT_DAILY_REPORT_SETTINGS,
  emptyDailyReportMemory,
  type DailyReportMemory,
  type DailyReportRecord,
} from '../src/daily-report/schema.ts';
import {
  DAILY_REPORT_DATABASE,
  MAX_MEMORY_BYTES,
  openDailyReportStore,
} from '../src/daily-report/store.ts';

function makeCollected(reportDate: string, overrides: {
  dailyChangeUsd?: number | null;
  dailyChangePct?: number | null;
  adjustedUsd?: number | null;
  sources?: CollectedDailyContext['facts']['sources'];
  problemLogCount24h?: number;
  dependencyIncidentsOpen?: number;
  system?: Record<string, unknown> | null;
  assetPositions?: Record<string, unknown> | null;
  strategies?: Record<string, Record<string, unknown>>;
  marketOpportunities?: Record<string, unknown> | null;
} = {}): CollectedDailyContext {
  const sources = overrides.sources ?? [
    { id: 'asset', label: '资产账本与净值日变动', status: 'ok', note: null },
    { id: 'system', label: '系统与健康状态', status: 'ok', note: null },
    { id: 'dualLeg', label: '双腿与原生跨所', status: 'ok', note: null },
    { id: 'options', label: '期权与 IV 监控', status: 'ok', note: null },
    { id: 'dex', label: 'DEX 价差', status: 'ok', note: null },
  ];
  const enabled = sources.filter(s => s.status !== 'disabled').length;
  const ok = sources.filter(s => s.status === 'ok').length;
  const degraded = sources.filter(s => s.status === 'degraded').length;
  const unavailable = sources.filter(s => s.status === 'unavailable').length;

  return {
    facts: {
      collectedAt: Date.UTC(2026, 11, 8, 4, 0, 0),
      reportDate,
      netWorth: {
        status: 'ok',
        error: null,
        todayDate: reportDate,
        snapshotDate: reportDate,
        previousDate: '2026-12-07',
        gapDays: 1,
        noSnapshot: false,
        staleSnapshot: false,
        partial: false,
        heldUsd: overrides.adjustedUsd ?? 100_000,
        withdrawnUsd: 0,
        adjustedUsd: overrides.adjustedUsd ?? 100_000,
        liveHeldUsd: overrides.adjustedUsd ?? 100_000,
        liveWithdrawnUsd: 0,
        liveAdjustedUsd: overrides.adjustedUsd ?? 100_000,
        previousAdjustedUsd: 100_000,
        dailyChangeUsd: overrides.dailyChangeUsd === undefined ? 50 : overrides.dailyChangeUsd,
        dailyChangePct: overrides.dailyChangePct === undefined ? 0.05 : overrides.dailyChangePct,
        heldChangeUsd: 50,
        withdrawnChangeUsd: 0,
        knownCashFlowUsd: null,
        cashFlowStatus: 'none',
        knownPositionChangeUsd: 50,
        unexplainedUsd: 0,
        topSources: [],
        recentTrend: [],
      },
      moduleCounts: { enabled, ok, degraded, unavailable },
      problemLogCount24h: overrides.problemLogCount24h ?? 0,
      dependencyIncidentsOpen: overrides.dependencyIncidentsOpen ?? 0,
      sources,
    },
    payload: {
      assetPositions: overrides.assetPositions ?? { totalPositions: 4, crossVenueHedged: [{ base: 'BTC' }], staleOrErrorScopes: 0, unsupportedScopes: 2 },
      system: overrides.system === undefined ? { openDependencyIncidents: 0, failingLoops: [], badConnections: [], feishuOutbox: { retrying: 0 } } : overrides.system,
      problemLogs: [],
      strategies: overrides.strategies ?? {},
      marketOpportunities: overrides.marketOpportunities ?? null,
      newsItems: [],
    },
  };
}

function makeRecord(reportDate: string, collected: CollectedDailyContext, overrides: Partial<DailyReportRecord['output']> = {}): DailyReportRecord {
  return {
    id: `rep-${reportDate}`,
    runId: `run-${reportDate}`,
    reportDate,
    createdAt: Date.UTC(2026, 11, 8, 4, 0, 0),
    trigger: 'scheduled',
    provider: 'agy-stub',
    model: null,
    effort: null,
    deliveryStatus: 'sent',
    deliveredAt: Date.UTC(2026, 11, 8, 4, 0, 5),
    deliveryError: null,
    deliveryAttempts: 1,
    facts: collected.facts,
    output: {
      reportDate,
      formatVersion: 2,
      overallStatus: 'healthy',
      headline: '平稳运行',
      executiveSummary: '',
      netWorthSummary: '',
      yesterdayComparison: '',
      systemHealth: { status: 'healthy', summary: '', highlights: [] },
      strategySections: [],
      marketAndNews: { summary: '', opportunities: [], newsHighlights: [] },
      actionItems: [],
      riskNotes: '',
      ...overrides,
    },
  };
}

test('日报跨日：DEX 急停后断源、降级、缺项均保留最后证据，只在明确解除时结案', async t => {
  const store = openDailyReportStore(':memory:');
  t.after(() => store.close());
  const read = async (day: number, body: unknown) => collectDailyReportContext(buildDailyReportCollectors({
    host: async () => ({ connections: [] }),
    status: () => ({ health: { loops: [] }, dependencies: { incidents: [] } }),
    dexForward: async () => ({ status: body === null ? 503 : 200, body }),
  }), { signal: new AbortController().signal, now: Date.UTC(2026, 11, day, 4), includeNews: false, includeOpportunities: false });
  const save = (col: CollectedDailyContext) => {
    const record = makeRecord(col.facts.reportDate, col);
    store.saveMemory(updateMemoryWithReport(store.loadMemory(), record, col, col.facts.collectedAt), col.facts.collectedAt);
    return store.loadMemory();
  };
  const halted = { live: { positions: [], halt: '风控停机' } };
  const active = save(await read(8, halted));
  const item = active.trackedItems.find(i => i.key === 'dex:live_halt');
  assert.ok(item);
  assert.equal(item.lastMetric, '风控停机');
  const failed = await read(9, null);
  const delta = computeDailyDelta(failed, active);
  assert.deepEqual(delta.newIssues.map(i => i.key), ['src:dex']);
  assert.deepEqual(delta.resolvedIssues, []);
  assert.deepEqual(delta.ongoingStableIssues, []);
  const { prompt } = buildDailyReportPrompt({ collected: failed, memory: active, settings: DEFAULT_DAILY_REPORT_SETTINGS, now: failed.facts.collectedAt });
  assert.match(prompt, /【状态未知.*\n.*dex:live_halt.*上次确认 2026-12-08.*DEX 实盘已急停/);
  assert.doesNotMatch(prompt, /【较上次已消除】/);
  const afterFailure = save(failed);
  assert.deepEqual(afterFailure.trackedItems.find(i => i.key === item.key), item);
  const degraded = await read(10, { live: { positions: [], halt: null, _degraded: true } });
  assert.equal(degraded.facts.sources.find(i => i.id === 'dex')?.status, 'degraded');
  assert.deepEqual(computeDailyDelta(degraded, afterFailure).resolvedIssues, []);
  assert.deepEqual(save(degraded).trackedItems.find(i => i.key === item.key), item);
  const cached = await read(10, {
    live: { available: false, positions: [], halt: '缓存旧原因', todayNetUsd: -500 },
    scalp: { positions: [], halt: '新故障' },
  });
  const cachedDelta = computeDailyDelta(cached, store.loadMemory());
  assert.deepEqual(cachedDelta.newIssues.map(i => i.key), ['dex:scalp_halt']);
  assert.deepEqual(cachedDelta.unconfirmedIssues.map(i => i.key), [item.key]);
  assert.equal(cachedDelta.currentSnapshot.dex?.liveTodayNetUsd, null);
  const saved = updateMemoryWithReport(store.loadMemory(), makeRecord(cached.facts.reportDate, cached), cached, cached.facts.collectedAt);
  assert.deepEqual(saved.trackedItems.find(i => i.key === item.key), item);
  for (const status of ['degraded', 'unavailable', 'disabled', undefined] as const) {
    const col = makeCollected('2026-12-10', {
      sources: status ? [{ id: 'dex', label: 'DEX', status, note: null }] : [],
      strategies: { dex: { live: { halt: null } } },
    });
    const check = computeDailyDelta(col, afterFailure);
    assert.deepEqual(check.resolvedIssues, []);
    assert.ok(check.unconfirmedIssues.some(i => i.key === item.key));
    assert.equal(check.isQuietDayHint, false);
  }
  for (const body of [{ state: { rows: [] } }, { live: { positions: [] } }, { live: { positions: [], halt: false } }]) {
    const partial = await read(10, body);
    const check = computeDailyDelta(partial, store.loadMemory());
    assert.deepEqual(check.unconfirmedIssues.map(i => i.key), [item.key]);
    assert.equal(check.isQuietDayHint, false);
    assert.deepEqual(save(partial).trackedItems, [item]);
  }
  const back = await read(11, halted);
  const resumed = computeDailyDelta(back, store.loadMemory());
  assert.deepEqual(resumed.newIssues, []);
  assert.equal(resumed.ongoingStableIssues[0]?.firstSeenDate, '2026-12-08');
  assert.match(formatDailyDeltaForPrompt(resumed).join('\n'), /今日再次确认/);
  assert.doesNotMatch(formatDailyDeltaForPrompt(resumed).join('\n'), /持续存在/);
  assert.equal(save(back).trackedItems[0]?.remindCount, 2);
  const recovered = await read(12, { live: { positions: [], halt: null } });
  assert.deepEqual(computeDailyDelta(recovered, store.loadMemory()).resolvedIssues.map(i => i.key), [item.key]);
  assert.match(formatDailyDeltaForPrompt(computeDailyDelta(recovered, store.loadMemory())).join('\n'), /曾确认 2 天/);
  assert.deepEqual(save(recovered).trackedItems, []);
  assert.deepEqual(computeDailyDelta(recovered, afterFailure).resolvedIssues.map(i => i.key).sort(), [item.key, 'src:dex']);
});

test('日报逐项复核：场所缺席、持仓预览截断、子模块失败和部分健康指标都不是恢复证据', () => {
  const before = makeCollected('2026-12-08', {
    system: { failingLoops: [{ name: 'abc' }] },
    assetPositions: { staleOrErrorScopes: 1 },
    strategies: {
      dex: { state: { orphanCount: 1 }, live: { positions: [{ singleLeg: true }] }, scalp: { halt: '故障' } },
      dualLeg: { rules: { reviewCount: 2 }, hynix: { balance: { venues: [{ venue: 'Bybit', status: 'unpaired' }] } } },
      options: { bybit: { state: { health: { maintenanceMarginRate: 0.8 } } } },
    },
  });
  const memory = updateMemoryWithReport(emptyDailyReportMemory(), makeRecord(before.facts.reportDate, before), before, 1);
  assert.equal(memory.trackedItems.length, 8);
  const partial = makeCollected('2026-12-09', {
    system: { badConnections: [] },
    assetPositions: { staleOrErrorScopes: 0, loadingScopes: 1 },
    strategies: {
      dex: { live: { positions: Array.from({ length: 10 }, () => ({ singleLeg: false })) } },
      dualLeg: { rules: { available: false }, hynix: { balance: { venues: [
        { venue: 'Bybit', status: 'unavailable' }, { venue: 'OKX', status: 'paired' },
      ] } } },
      options: { bybit: { state: { health: { available: false, maintenanceMarginRate: 0 } } } },
    },
  });
  assert.equal(computeDailyDelta(partial, memory).unconfirmedIssues.length, 8);
  const retained = updateMemoryWithReport(memory, makeRecord(partial.facts.reportDate, partial), partial, 2);
  assert.deepEqual(retained.trackedItems, memory.trackedItems);
  const next = makeCollected('2026-12-10', {
    strategies: {
      dex: { live: { positions: [] }, state: { orphanCount: 0 }, scalp: { halt: null } },
      dualLeg: { rules: { reviewCount: 3 }, hynix: { balance: { venues: [{ venue: 'bybit', status: 'none' }] } } },
      options: { bybit: { state: { health: { available: true, maintenanceMarginRate: 0.5 } } } },
    },
  });
  const check = computeDailyDelta(next, retained);
  assert.equal(check.resolvedIssues.length, 7);
  assert.equal(check.worsenedIssues[0]?.issue.key, 'oil:review_rules');
  assert.match(check.worsenedIssues[0]!.reason, /2 增至 3/);
});

test('日报投影保留第 11 条规则的异常，健康子项缺失或依赖历史未读完时不消除', async () => {
  const read = (day: number, rules: unknown, status: unknown, history: unknown) => collectDailyReportContext(buildDailyReportCollectors({
    host: async () => ({}), status: () => status, dependencyHistory: () => history,
    oilState: () => ({ accounts: [], jobs: [] }), oilRules: () => rules,
  }), { signal: new AbortController().signal, now: Date.UTC(2026, 11, day, 4), includeNews: false, includeOpportunities: false });
  const before = await read(8, { rules: [...Array(10).fill({ mode: 'observe' }), { mode: 'live', live: { phase: 'review' } }] },
    { health: { loops: [{ failures: 1 }] }, dependencies: { incidents: [{}] } }, { items: [] });
  const mem = updateMemoryWithReport(emptyDailyReportMemory(), makeRecord(before.facts.reportDate, before), before, 1);
  assert.deepEqual(mem.trackedItems.map(i => i.key).sort(), ['oil:review_rules', 'sys:dep_incidents', 'sys:failing_loops']);
  const partial = await read(9, {}, { dependencies: { incidents: [] } }, { items: [], next: 'more' });
  assert.equal(computeDailyDelta(partial, mem).unconfirmedIssues.length, 3);
  const clear = await read(10, { rules: [] }, {
    health: { loops: [{ failures: 0, lastOkAt: Date.UTC(2026, 11, 10, 3) }] }, dependencies: { incidents: [] },
  }, { items: [] });
  assert.equal(computeDailyDelta(clear, mem).resolvedIssues.length, 3);
});

test('日报连线从 down 到 unknown，后台任务只有启动零值，均等到实际正常才消除', async () => {
  const read = (day: number, state: string, loop: unknown) => collectDailyReportContext(buildDailyReportCollectors({
    host: async () => ({ connections: [{ id: 'market', state }, { id: 'control', state: 'ok' }] }),
    status: () => ({ health: { loops: [loop] } }),
  }), { signal: new AbortController().signal, now: Date.UTC(2026, 11, day, 4), includeNews: false, includeOpportunities: false });
  const before = await read(8, 'down', { failures: 3 });
  const mem = updateMemoryWithReport(emptyDailyReportMemory(), makeRecord(before.facts.reportDate, before), before, 1);
  assert.deepEqual(mem.trackedItems.map(i => i.key).sort(), ['sys:bad_connections', 'sys:failing_loops']);
  for (const loop of [{ failures: 0, lastOkAt: null }, {}]) {
    const partial = await read(9, 'unknown', loop);
    assert.equal(computeDailyDelta(partial, mem).unconfirmedIssues.length, 2);
    assert.deepEqual(updateMemoryWithReport(mem, makeRecord(partial.facts.reportDate, partial), partial, 2).trackedItems, mem.trackedItems);
  }
  const clear = await read(10, 'ok', { failures: 0, lastOkAt: Date.UTC(2026, 11, 10, 3) });
  assert.equal(computeDailyDelta(clear, mem).resolvedIssues.length, 2);
});

test('日报对账、持仓和资金费求解：初始化、停止和旧成功时间不得抹去更新的错误', async t => {
  const store = openDailyReportStore(':memory:');
  t.after(() => store.close());
  const at = Date.UTC(2026, 11, 8, 4);
  const read = (now: number, success: number | null, error: string | null, running = true) =>
    collectDailyReportContext(buildDailyReportCollectors({
      host: async () => ({}), status: () => ({}),
      options: {
        running: () => true, performance: () => null, ai: () => null,
        state: () => ({
          reconciliation: { error, lastSuccessAt: success },
          positions: success ? { rows: [], at: success } : null, positionsError: error,
        }),
      },
      fundingbook: { state: () => ({ settings: { enabled: true }, running, roundError: error, lastRoundAt: success }) },
    }), { now, signal: new AbortController().signal, includeNews: false, includeOpportunities: false });
  const before = await read(at, at - 1, '失败');
  store.saveMemory(updateMemoryWithReport(emptyDailyReportMemory(), makeRecord(before.facts.reportDate, before), before, at), at);
  const mem = store.loadMemory();
  assert.equal(mem.trackedItems.length, 3);
  assert.ok(mem.trackedItems.every(item => item.lastSeenAt === at));
  const tomorrow = at + 86_400_000;
  for (const success of [null, at - 1, at, tomorrow + 1]) {
    const unknown = await read(tomorrow, success, null);
    assert.equal(computeDailyDelta(unknown, mem).unconfirmedIssues.length, 3);
    assert.deepEqual(updateMemoryWithReport(mem, makeRecord(unknown.facts.reportDate, unknown), unknown, tomorrow).trackedItems, mem.trackedItems);
  }
  const stopped = await read(tomorrow, at + 1, null, false);
  assert.deepEqual(computeDailyDelta(stopped, mem).unconfirmedIssues.map(i => i.key), ['fundingbook:round_err']);
  const clear = await read(at + 2, at + 1, null);
  assert.equal(computeDailyDelta(clear, mem).resolvedIssues.length, 3);
  const legacy = { ...mem, trackedItems: mem.trackedItems.map(i => ({ ...i, lastSeenAt: undefined })) };
  assert.equal(computeDailyDelta(clear, legacy).unconfirmedIssues.length, 3);
  assert.equal(computeDailyDelta(await read(tomorrow, tomorrow - 1, null), legacy).resolvedIssues.length, 3);
});

test('指标快照提取：兼容真实与桩结构的期权 Greeks 与原油盈亏，并覆盖全部策略与市场模块', () => {
  // 1) Live Bybit greeks.totals + live oil pnl {realized, funding, fee}
  const liveCollected = makeCollected('2026-12-08', {
    strategies: {
      dualLeg: {
        oil: { positions: { heldCount: 2 } },
        rules: { reviewCount: 1, blockedCount: 0 },
        pnl: { totals: { realized: 150.5, funding: -12.25, fee: -8.25 } },
        hynix: { positions: { heldCount: 1 }, balance: { venues: [{ venue: 'binance', status: 'none', offsetBalanced: true }, { venue: 'bybit', status: 'unpaired', legs: [{ symbol: 'HYNIX' }] }] } },
        goldoil: { positions: { heldCount: 1 } },
        native: { reviewRuleCount: 0, portfolio: { pairCount: 2, unmatchedCount: 0, pairs: [{ unrealizedPnl: '40.5' }, { unrealizedPnl: '-10.25' }] } },
      },
      options: {
        bybit: {
          running: true,
          state: {
            positionCount: 3,
            health: { totalEquityUsd: 18_500.4, maintenanceMarginRate: 0.145 },
            greeks: { status: 'ok', totals: { delta: 0.25, gamma: 0.012, vega: 420.5, theta: -85.1 } },
          },
        },
        deribitIv: {
          btc: { overview: { dvol: 48.2, percentile365d: 12.4 } },
          eth: { current: { dvol: 61.5, percentile365d: 88.2 } },
        },
      },
      cexWick: { mode: 'live', status: 'running', todayStats: { live: { trades: 4, netPnlUsd: 65.4 }, shadow: { trades: 12, netPnlUsd: 180.1 } } },
      dex: {
        state: { orphanCount: 0 },
        live: { positionCount: 2, todayNetUsd: 35.5, totals: { netUsd: 420.2 } },
        scalp: { positionCount: 0, todayNetUsd: -24.1, totals: { netUsd: 110.0 }, stats: { fillRate: 0.85, slippageMeanBps: 1.4 } },
        arb: { activeCount: 1 },
      },
      mev: { mode: 'live', today: { success: 3, reverted: 1, profits: [{ usd: 15.5 }, { usd: 12.25 }], gasSpentEth: 0.00412 } },
      apyx: {
        monitor: { ratios: { apxToCrDiscountPct: -0.65, zone: 'discount' }, protocol: { cappedCr: 1.0, estimatedLiveCr: 0.992 } },
        exec: { summary: { openPositionCount: 1, todayRealizedPnlUsd: 28.4 } },
        flashLoop: { activePositionCount: 1, anchor: { projectedLtvPct: 64.5 } },
      },
      fundingbook: { book: { equity: 10_240, funding: 260, fees: 20, positionCount: 4 }, round: { expectedApr: 0.185 } },
    },
    marketOpportunities: {
      varScreener: { topItems: [{ symbol: 'SOL', maxFundingGapAnnualized: 0.31 }, { symbol: 'ETH', maxFundingGapAnnualized: 0.12 }] },
      chainArb: { top: [{ symbol: 'ARB', netBps: 42.5 }] },
    },
  });

  const snap = extractMetricsSnapshot(liveCollected);
  assert.equal(snap.dualLeg?.oilPnlNetUsd, 130);
  assert.equal(snap.dualLeg?.hynixUnpairedVenues, 1);
  assert.equal(snap.dualLeg?.nativeUnrealizedPnlUsd, 30.25);
  assert.equal(snap.options?.delta, 0.25);
  assert.equal(snap.options?.theta, -85.1);
  assert.equal(snap.options?.btcDvol, 48.2);
  assert.equal(snap.options?.ethIvPct365, 88.2);
  assert.equal(snap.cexWick?.liveNetPnlUsd, 65.4);
  assert.equal(snap.dex?.liveTodayNetUsd, 35.5);
  assert.equal(snap.mev?.todayProfitUsd, 27.75);
  assert.equal(snap.apyx?.apxToCrDiscountPct, -0.65);
  assert.equal(snap.fundingbook?.expectedApr, 0.185);
  assert.equal(snap.market?.varTopSymbol, 'SOL');
  assert.equal(snap.market?.chainArbTopNetBps, 42.5);

  // 2) Stub fallback shape: top-level greeks.delta + oil pnl.totals.net
  const stubCollected = makeCollected('2026-12-08', {
    strategies: {
      dualLeg: { pnl: { totals: { net: 88.8 } } },
      options: { bybit: { state: { greeks: { delta: -0.42 } } } },
    },
  });
  const stubSnap = extractMetricsSnapshot(stubCollected);
  assert.equal(stubSnap.dualLeg?.oilPnlNetUsd, 88.8);
  assert.equal(stubSnap.options?.delta, -0.42);
});

test('活跃故障检测：忽略未配置与跨所对冲等良性状态，准确捕捉各模块真实异常含 system unavailable', () => {
  const benign = makeCollected('2026-12-08', {
    sources: [
      { id: 'asset', label: '资产账本', status: 'ok', note: null },
      { id: 'system', label: '系统', status: 'ok', note: null },
      { id: 'mev', label: 'MEV', status: 'disabled', note: null },
    ],
    strategies: {
      dualLeg: {
        hynix: { balance: { venues: [{ venue: 'binance', status: 'none', offsetBalanced: true }] } },
        rules: { reviewCount: 0, blockedCount: 0 },
      },
      options: { bybit: { running: true, state: { health: { maintenanceMarginRate: 0.25 }, market: { stale: false } } } },
      mev: { consecutiveReverts: 2, lagging: false },
    },
  });
  assert.deepEqual(extractCurrentIssues(benign), []);

  const faulty = makeCollected('2026-12-08', {
    sources: [
      { id: 'system', label: '系统与健康状态', status: 'unavailable', note: '主机探针超时' },
      { id: 'dex', label: 'DEX 价差', status: 'degraded', note: '延迟偏高' },
    ],
    system: null,
    strategies: {
      dualLeg: {
        rules: { reviewCount: 2, blockedCount: 1 },
        hynix: { balance: { venues: [{ venue: 'bybit', status: 'unpaired', reason: '单腿暴露', legs: [{ symbol: 'HYNIX' }] }] } },
        native: { reviewRuleCount: 1, portfolio: { unmatchedCount: 1, accountErrors: ['超时'] } },
      },
      options: { bybit: { running: true, state: { health: { maintenanceMarginRate: 0.78 }, market: { stale: true } } } },
      cexWick: { marginGuarded: true },
      dex: { live: { halt: '风控停机', positions: [{ singleLeg: true }] }, state: { orphanCount: 1 } },
      mev: { consecutiveReverts: 4 },
      apyx: { flashLoop: { anchor: { oracleSkewDetected: true } } },
      fundingbook: { roundError: '求解超时' },
    },
  });
  const keys = new Set(extractCurrentIssues(faulty).map(i => i.key));
  for (const expected of [
    'src:system', 'src:dex', 'oil:review_rules', 'oil:blocked_rules', 'hynix:unpaired:bybit',
    'native:review_rules', 'native:unmatched', 'native:account_errors',
    'options:high_mmr', 'options:market_stale', 'cexWick:margin_guard',
    'dex:live_halt', 'dex:single_leg', 'dex:orphans', 'mev:reverts', 'apyx:oracle_skew', 'fundingbook:round_err',
  ]) {
    assert.ok(keys.has(expected), `missing detected issue ${expected}`);
  }
});

test('多日增量引擎：同日重跑保持跨日基线、无恶化旧项抗隔日震荡、规模恶化重升级与 AI 待办 3 日冷却去重', () => {
  // Day 1 (12-08): new oil:review_rules (1) + AI-authored action item
  const day1Col = makeCollected('2026-12-08', {
    strategies: {
      dualLeg: { rules: { reviewCount: 1 }, pnl: { totals: { net: 100 } } },
      options: { deribitIv: { btc: { overview: { dvol: 42, percentile365d: 50 } } } },
    },
  });
  const d1 = computeDailyDelta(day1Col, emptyDailyReportMemory());
  assert.equal(d1.baselineDate, null);
  assert.equal(d1.newIssues.map(i => i.key).includes('oil:review_rules'), true);
  assert.equal(d1.isQuietDayHint, false);

  const day1Rec = makeRecord('2026-12-08', day1Col, {
    overallStatus: 'warning',
    actionItems: [
      { priority: 'high', title: '核对原油待审规则', detail: '打开双腿页处理。', issueKey: 'oil:review_rules' },
      { priority: 'medium', title: '核查 Bybit 永续手续费档位配置', detail: '确认是否触发降档。', issueKey: '' },
    ],
  });
  let mem: DailyReportMemory = updateMemoryWithReport(emptyDailyReportMemory(), day1Rec, day1Col, Date.UTC(2026, 11, 8, 4, 0, 0));
  assert.equal(mem.metricsSnapshot?.reportDate, '2026-12-08');
  assert.equal(mem.prevDayMetricsSnapshot, null);
  // System key is deduplicated against AI action with same issueKey
  assert.equal(mem.trackedItems.filter(t => t.source === 'system').length, 1);
  assert.equal(mem.trackedItems.filter(t => t.source === 'action').length, 1);

  // Day 1 same-day manual rerun: still treated as new today (daysOpen=1), remindCount does not increment
  const d1Rerun = computeDailyDelta(day1Col, mem);
  assert.equal(pickBaselineSnapshot(mem, '2026-12-08'), null);
  assert.equal(d1Rerun.newIssues.length, 1);
  assert.equal(d1Rerun.ongoingStableIssues.length, 0);
  mem = updateMemoryWithReport(mem, day1Rec, day1Col, Date.UTC(2026, 11, 8, 6, 0, 0));
  assert.equal(mem.trackedItems.find(t => t.key === 'oil:review_rules')?.remindCount, 1);

  // Day 2 (12-09): same oil:review_rules (1) unchanged; AI obeys suppression and emits empty actionItems
  const day2Col = makeCollected('2026-12-09', {
    strategies: {
      dualLeg: { rules: { reviewCount: 1 }, pnl: { totals: { net: 105 } } },
      options: { deribitIv: { btc: { overview: { dvol: 42.5, percentile365d: 52 } } } },
    },
  });
  const d2 = computeDailyDelta(day2Col, mem);
  assert.equal(d2.baselineDate, '2026-12-08');
  assert.equal(d2.newIssues.length, 0);
  assert.equal(d2.worsenedIssues.length, 0);
  assert.equal(d2.ongoingStableIssues.length, 1);
  assert.equal(d2.ongoingStableIssues[0]!.daysOpen, 2);
  assert.equal(d2.recentActionReminders.length, 1);
  assert.ok(formatDailyDeltaForPrompt(d2).join('\n').includes('严禁重复列入 high/medium actionItems'));

  const day2Rec = makeRecord('2026-12-09', day2Col, { overallStatus: 'healthy', actionItems: [] });
  mem = updateMemoryWithReport(mem, day2Rec, day2Col, Date.UTC(2026, 11, 9, 4, 0, 0));
  // prevDayMetricsSnapshot advances to 12-08, current becomes 12-09
  assert.equal(mem.prevDayMetricsSnapshot?.reportDate, '2026-12-08');
  assert.equal(mem.metricsSnapshot?.reportDate, '2026-12-09');
  // Anti-oscillation: system issue stays tracked even though AI omitted it from actionItems
  const sysTracked = mem.trackedItems.find(t => t.key === 'oil:review_rules');
  assert.ok(sysTracked);
  assert.equal(sysTracked.daysOpen, 2);
  assert.equal(sysTracked.remindCount, 2);
  // Unmentioned AI action enters 3-day cooldown from lastSeenDate (12-08 + 3 = 12-11)
  const actTracked = mem.trackedItems.find(t => t.source === 'action');
  assert.equal(actTracked?.cooldownUntilDate, '2026-12-11');

  // Day 2 same-day rerun still compares against 12-08 baseline!
  assert.equal(pickBaselineSnapshot(mem, '2026-12-09')?.reportDate, '2026-12-08');

  // Day 3 (12-10): oil:review_rules worsens (1 -> 3), oil PnL jumps +60, BTC DVOL jumps +5 into extreme, DEX gate reached
  const day3Col = makeCollected('2026-12-10', {
    strategies: {
      dualLeg: { rules: { reviewCount: 3 }, pnl: { totals: { net: 165 } } },
      options: { deribitIv: { btc: { overview: { dvol: 47.5, percentile365d: 88 } } } },
      dex: { state: { activeRows: [{ symbol: 'NVDA', gate: { reached: true } }] } },
    },
  });
  const d3 = computeDailyDelta(day3Col, mem);
  assert.equal(d3.worsenedIssues.length, 1);
  assert.ok(d3.worsenedIssues[0]!.reason.includes('1 增至 3'));
  assert.ok(d3.metricChanges.some(m => m.label === '原油累计盈亏'));
  assert.ok(d3.metricChanges.some(m => m.label === 'BTC DVOL'));
  assert.ok(d3.opportunitySignals.some(s => s.includes('BTC DVOL')));
  assert.ok(d3.opportunitySignals.some(s => s.includes('NVDA')));
  assert.equal(d3.recentActionReminders.length, 1);
  assert.equal(d3.recentActionReminders[0]!.inCooldown, true);

  // Bigram Jaccard >= 0.65 merges similar rephrased AI action item into existing tracked action
  const day3Rec = makeRecord('2026-12-10', day3Col, {
    overallStatus: 'warning',
    actionItems: [
      { priority: 'medium', title: '核查 Bybit 永续手续费档位配置情况', detail: '费率有变化。', issueKey: '' },
    ],
  });
  mem = updateMemoryWithReport(mem, day3Rec, day3Col, Date.UTC(2026, 11, 10, 4, 0, 0));
  const mergedActions = mem.trackedItems.filter(t => t.source === 'action');
  assert.equal(mergedActions.length, 1);
  assert.equal(mergedActions[0]!.firstSeenDate, '2026-12-08');
  assert.equal(mergedActions[0]!.remindCount, 2);
  assert.equal(mergedActions[0]!.cooldownUntilDate, undefined);

  // Day 7 (12-14): issue resolved, no significant metric deltas or opportunities, old AI action expired beyond 3 days -> quiet day
  const day7Col = makeCollected('2026-12-14', {
    strategies: {
      dualLeg: { rules: { reviewCount: 0 }, pnl: { totals: { net: 165 } } },
      options: { deribitIv: { btc: { overview: { dvol: 47.5, percentile365d: 50 } } } },
    },
  });
  const d7 = computeDailyDelta(day7Col, mem);
  assert.equal(d7.resolvedIssues.length, 1);
  assert.equal(d7.resolvedIssues[0]!.key, 'oil:review_rules');
  assert.equal(d7.recentActionReminders.length, 0);
  assert.equal(d7.isQuietDayHint, true);
  assert.ok(formatDailyDeltaForPrompt(d7).join('\n').includes('静默平稳日'));
});

test('记忆存储：旧版记忆 JSON 向后兼容加载，超大载荷严格分级裁剪至 8 KiB 内且保留净值基线', t => {
  const dir = mkdtempSync(join(tmpdir(), 'tp-dr-mem-'));
  const file = join(dir, DAILY_REPORT_DATABASE);
  const store = openDailyReportStore(file);
  t.after(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });

  // 1) Seed legacy v0.285.0 memory JSON directly into dr_memory without new fields
  const rawDb = new DatabaseSync(file);
  rawDb.prepare('INSERT INTO dr_memory (id, json, updated_at) VALUES (1, ?, ?) ON CONFLICT(id) DO UPDATE SET json = excluded.json, updated_at = excluded.updated_at')
    .run(JSON.stringify({
      updatedAt: 1000,
      lastReportDate: '2026-12-07',
      lastOverallStatus: 'healthy',
      lastHeadline: '旧版日报标题',
      openRisks: ['旧风险 1'],
      openActions: ['旧待办 1'],
      recentDays: [{ date: '2026-12-07', overallStatus: 'healthy', adjustedUsd: 120_000, dailyChangeUsd: 500, headline: '旧版日报标题' }],
    }), 1000);
  rawDb.close();

  const loadedLegacy = store.loadMemory();
  assert.equal(loadedLegacy.lastReportDate, '2026-12-07');
  assert.equal(loadedLegacy.metricsSnapshot, null);
  assert.equal(loadedLegacy.prevDayMetricsSnapshot, null);
  assert.deepEqual(loadedLegacy.trackedItems, []);

  // 2) Oversized memory with huge fields + unexpected junk key in snapshot gets cleanly trimmed <= 8 KiB
  const bloated = {
    ...emptyDailyReportMemory(),
    updatedAt: 2000,
    lastReportDate: '2026-12-08',
    lastOverallStatus: 'warning' as const,
    lastHeadline: '超长标题'.repeat(60),
    openRisks: Array.from({ length: 8 }, (_, i) => `风险条目 ${i}：` + '中文超长描述'.repeat(50)),
    openActions: Array.from({ length: 8 }, (_, i) => `待办条目 ${i}：` + '行动说明细节'.repeat(50)),
    recentDays: Array.from({ length: 7 }, (_, i) => ({
      date: `2026-12-0${i + 1}`,
      overallStatus: 'healthy' as const,
      adjustedUsd: 120_000 + i * 100,
      dailyChangeUsd: 100,
      headline: `第 ${i} 天摘要：` + '较长中文标题内容'.repeat(30),
    })),
    metricsSnapshot: {
      reportDate: '2026-12-08',
      netWorth: {
        snapshotDate: '2026-12-08',
        adjustedUsd: 125_000,
        liveAdjustedUsd: 125_000,
        dailyChangeUsd: 1_500,
        dailyChangePct: 1.2,
        heldUsd: 100_000,
        withdrawnUsd: 25_000,
        knownPositionChangeUsd: 1_400,
        unexplainedUsd: 100,
      },
      // Simulate corrupted extra key in snapshot
      unexpectedBlob: 'Z'.repeat(12_000),
    } as unknown as DailyReportMemory['metricsSnapshot'],
    prevDayMetricsSnapshot: {
      reportDate: '2026-12-07',
      netWorth: {
        snapshotDate: '2026-12-07',
        adjustedUsd: 123_500,
        liveAdjustedUsd: 123_500,
        dailyChangeUsd: 200,
        dailyChangePct: 0.16,
        heldUsd: 98_500,
        withdrawnUsd: 25_000,
        knownPositionChangeUsd: 200,
        unexplainedUsd: 0,
      },
    },
    trackedItems: Array.from({ length: 16 }, (_, i) => ({
      key: `sys:item_${i}`,
      source: (i < 8 ? 'system' : 'action') as 'system' | 'action',
      title: `追踪事项 ${i}：` + '持续跟踪详细说明文字'.repeat(10),
      severity: 'medium' as const,
      firstSeenDate: '2026-12-01',
      lastSeenDate: '2026-12-08',
      daysOpen: 8,
      remindCount: 3,
      ...(i >= 12 ? { cooldownUntilDate: '2026-12-11' } : {}),
    })),
  };

  store.saveMemory(bloated, 2000);
  const checkDb = new DatabaseSync(file);
  const rawRow = checkDb.prepare('SELECT json FROM dr_memory WHERE id = 1').get() as { json: string };
  checkDb.close();
  assert.ok(Buffer.byteLength(rawRow.json, 'utf8') <= MAX_MEMORY_BYTES);
  assert.equal(rawRow.json.includes('unexpectedBlob'), false);

  const reloaded = store.loadMemory();
  assert.equal(reloaded.metricsSnapshot?.netWorth?.adjustedUsd, 125_000);
});

test('审查回归边界：Apyx unknown/premium 不误判折价、同轮重复待办唯一键去重与非法日期记忆容错', t => {
  // 1) Apyx unknown & premium zones must NOT emit discount signals or break quiet-day hint
  for (const [zone, disc] of [['unknown', null], ['premium', 0.35], ['normal', -0.1]] as const) {
    const col = makeCollected('2026-12-08', {
      strategies: {
        apyx: { monitor: { ratios: { apxToCrDiscountPct: disc, zone } } },
      },
    });
    const d = computeDailyDelta(col, emptyDailyReportMemory());
    assert.deepEqual(d.opportunitySignals, [], `zone=${zone} should not trigger discount opportunity`);
    assert.equal(d.isQuietDayHint, true, `zone=${zone} should remain quiet`);
  }

  // normal -> unknown transition does not emit bogus zone change
  const prevNormalMem: DailyReportMemory = {
    ...emptyDailyReportMemory(),
    metricsSnapshot: {
      reportDate: '2026-12-07',
      apyx: { apxToCrDiscountPct: -0.1, zone: 'normal', cappedCr: 1, estimatedLiveCr: 1, execOpenPositions: 0, execTodayPnlUsd: 0, flashActivePositions: 0, flashProjectedLtvPct: null },
    },
  };
  const unknownDay = makeCollected('2026-12-08', {
    strategies: { apyx: { monitor: { ratios: { apxToCrDiscountPct: null, zone: 'unknown' } } } },
  });
  const dUnknown = computeDailyDelta(unknownDay, prevNormalMem);
  assert.equal(dUnknown.metricChanges.some(m => m.label === 'Apyx 估值区间切换'), false);
  assert.equal(dUnknown.isQuietDayHint, true);

  // Genuine dip zones (stress / dip_watch / extreme_dip) trigger opportunity signal
  const dipCol = makeCollected('2026-12-08', {
    strategies: { apyx: { monitor: { ratios: { apxToCrDiscountPct: -0.85, zone: 'dip_watch' } } } },
  });
  const dDip = computeDailyDelta(dipCol, emptyDailyReportMemory());
  assert.equal(dDip.opportunitySignals.length, 1);
  assert.equal(dDip.isQuietDayHint, false);

  // 2) Duplicate actionItems in the same report (matching an existing prevAction key) must produce unique keys
  const dupCol = makeCollected('2026-12-09');
  const prevActionMem: DailyReportMemory = {
    ...emptyDailyReportMemory(),
    trackedItems: [{
      key: 'act:fee_check',
      source: 'action',
      title: '核查费率档位',
      severity: 'medium',
      firstSeenDate: '2026-12-08',
      lastSeenDate: '2026-12-08',
      daysOpen: 1,
      remindCount: 1,
    }],
  };
  const dupRec = makeRecord('2026-12-09', dupCol, {
    overallStatus: 'attention',
    actionItems: [
      { priority: 'medium', title: '核查费率档位', detail: '第一次出现', issueKey: 'act:fee_check' },
      { priority: 'high', title: '核查费率档位', detail: '同轮重复出现', issueKey: 'act:fee_check' },
    ],
  });
  const afterDup = updateMemoryWithReport(prevActionMem, dupRec, dupCol, Date.UTC(2026, 11, 9, 4, 0, 0));
  const actionKeys = afterDup.trackedItems.map(i => i.key);
  assert.equal(new Set(actionKeys).size, actionKeys.length);
  assert.equal(afterDup.trackedItems.filter(i => i.key === 'act:fee_check').length, 1);

  // 3) Corrupt calendar dates in persisted dr_memory are filtered out and never cause RangeError on cooldown shift
  const dir = mkdtempSync(join(tmpdir(), 'tp-dr-baddate-'));
  const file = join(dir, DAILY_REPORT_DATABASE);
  const store = openDailyReportStore(file);
  t.after(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const rawDb = new DatabaseSync(file);
  rawDb.prepare('INSERT INTO dr_memory (id, json, updated_at) VALUES (1, ?, ?) ON CONFLICT(id) DO UPDATE SET json = excluded.json, updated_at = excluded.updated_at')
    .run(JSON.stringify({
      updatedAt: 1000,
      lastReportDate: '2026-12-08',
      lastOverallStatus: 'healthy',
      lastHeadline: '脏日期测试',
      openRisks: [],
      openActions: [],
      recentDays: [],
      metricsSnapshot: { reportDate: 'not-a-date', system: { enabledSources: 1, degradedSources: 0, problemLogCount24h: 0, openDependencyIncidents: 0 } },
      trackedItems: [
        { key: 'act:bad1', source: 'action', title: '坏日期1', severity: 'low', firstSeenDate: '2026-02-30', lastSeenDate: '2026-12-08', daysOpen: 1, remindCount: 1 },
        { key: 'act:bad2', source: 'action', title: '坏日期2', severity: 'low', firstSeenDate: '2026-12-07', lastSeenDate: 'invalid', daysOpen: 1, remindCount: 1 },
        { key: 'act:ok_bad_cd', source: 'action', title: '合法主日但坏冷却日', severity: 'low', firstSeenDate: '2026-12-08', lastSeenDate: '2026-12-08', daysOpen: 1, remindCount: 1, cooldownUntilDate: '9999-99-99' },
      ],
    }), 1000);
  rawDb.close();

  const sanitized = store.loadMemory();
  assert.equal(sanitized.metricsSnapshot, null);
  assert.deepEqual(sanitized.trackedItems.map(i => i.key), ['act:ok_bad_cd']);
  assert.equal(sanitized.trackedItems[0]!.cooldownUntilDate, undefined);

  // Even if an un-sanitized bad lastSeenDate reaches updateMemoryWithReport directly, it must not throw RangeError
  const directBadMem: DailyReportMemory = {
    ...emptyDailyReportMemory(),
    trackedItems: [{
      key: 'act:direct_bad',
      source: 'action',
      title: '直接传入脏日期',
      severity: 'low',
      firstSeenDate: '2026-12-07',
      lastSeenDate: 'bad-date',
      daysOpen: 1,
      remindCount: 1,
    }],
  };
  assert.doesNotThrow(() => updateMemoryWithReport(directBadMem, makeRecord('2026-12-09', dupCol), dupCol, Date.UTC(2026, 11, 9, 4, 0, 0)));
});

test('新模块跨日演化、§8 恢复证据与 8 KiB 记忆上限：降级时不误消旧故障，明确正常观测才消项', t => {
  const dir = mkdtempSync(join(tmpdir(), 'tp-dr-newmods-'));
  const file = join(dir, DAILY_REPORT_DATABASE);
  const store = openDailyReportStore(file);
  t.after(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const okSources = [
    { id: 'asset', label: '资产账本与净值日变动', status: 'ok' as const, note: null },
    { id: 'system', label: '系统与健康状态', status: 'ok' as const, note: null },
    { id: 'crossEx', label: 'CrossEx KORU', status: 'ok' as const, note: null },
    { id: 'exdivArb', label: '除息套利', status: 'ok' as const, note: null },
    { id: 'capYt', label: 'Cap YT', status: 'ok' as const, note: null },
    { id: 'fundingArb', label: '跨所资金费套利', status: 'ok' as const, note: null },
    { id: 'tokenRegime', label: '币种阶段研判', status: 'ok' as const, note: null },
    { id: 'crowdsec', label: 'CrowdSec', status: 'ok' as const, note: null },
    { id: 'cexWick', label: 'CEX 接针', status: 'ok' as const, note: null },
  ];

  // Day 1: active issues across CrossEx, ExDiv, CapYT, CrowdSec, CexWick
  const day1 = makeCollected('2026-12-08', {
    sources: okSources,
    strategies: {
      crossEx: { configured: true, status: 'review', residualShares: 2.5, pendingConflict: false, ledgerBlocked: false, leverageBlocked: null },
      exdivArb: { degradedReason: null, activePositionCount: 1, attentionCount: 2, lastRefreshError: null, realizedPnlUsd: 50, estimatedPnlUsd: 10, koruRebalance: { enabled: true, lastAutoOutcome: 'completed' } },
      capYt: { stale: true, totalEffectiveYt: 10_000, accruedCap: 500, hedge: { coverageAccruedPct: 60 }, netPnlUsd: 200, roiPct: 10, storageError: null },
      fundingArb: { multiVenueAssets: 80, highStabilityPairs: 10, strongGapPairs: 4, bestNetAnn: 0.45, storageAvailable: true, storageError: null },
      tokenRegime: { radarCandidateCount: 20, watchedCount: 5, highRiskOrSqueezeCount: 1, alerts24hCount: 2, storageAvailable: true, storageError: null },
      crowdsec: { state: 'ok', firewallRunning: false, activeBans: 15, sshAlerts24h: 10, droppedPackets: 100 },
      cexWick: { status: 'running', mode: 'live', haltReason: null, pauseReason: null, marginGuarded: false, wsOutageGuarded: false, attentionPositionCount: 1, todayStats: { live: { trades: 1, netPnlUsd: 10 }, shadow: { trades: 0, netPnlUsd: 0 } } },
    },
  });
  const d1 = computeDailyDelta(day1, emptyDailyReportMemory());
  const keys1 = d1.newIssues.map(i => i.key);
  for (const expected of ['crossex:review', 'exdiv:attention', 'cap_yt:stale', 'crowdsec:firewall_down', 'cexWick:attention']) {
    assert.ok(keys1.includes(expected), `应检测到 ${expected}，实际：${keys1.join(', ')}`);
  }
  const mem1 = updateMemoryWithReport(emptyDailyReportMemory(), makeRecord('2026-12-08', day1, { overallStatus: 'warning' }), day1, Date.UTC(2026, 11, 8, 4, 0, 0));
  assert.ok(mem1.metricsSnapshot?.crossEx && mem1.metricsSnapshot?.exdivArb && mem1.metricsSnapshot?.capYt && mem1.metricsSnapshot?.fundingArb && mem1.metricsSnapshot?.tokenRegime && mem1.metricsSnapshot?.crowdsec);

  // Day 2: sources degraded/unavailable (missing positive recovery evidence) -> must NOT falsely resolve tracked issues!
  const day2Degraded = makeCollected('2026-12-09', {
    sources: [
      { id: 'crossEx', label: 'CrossEx KORU', status: 'unavailable', note: '超时' },
      { id: 'exdivArb', label: '除息套利', status: 'degraded', note: '锁冲突' },
      { id: 'capYt', label: 'Cap YT', status: 'unavailable', note: '超时' },
      { id: 'crowdsec', label: 'CrowdSec', status: 'unavailable', note: '读取失败' },
      { id: 'cexWick', label: 'CEX 接针', status: 'degraded', note: '线程重启' },
    ],
    strategies: {
      exdivArb: { degradedReason: '库锁超时', attentionCount: 0 },
      cexWick: { status: 'running', attentionPositionCount: 0 },
    },
  });
  const d2 = computeDailyDelta(day2Degraded, mem1);
  assert.deepEqual(d2.resolvedIssues, [], '来源降级/不可用时不得把既有故障误判为已恢复');

  // Day 3: explicit clean observations across all 5 modules + significant metric shifts -> resolves all 5 & surfaces deltas
  const day3Clean = makeCollected('2026-12-10', {
    sources: okSources,
    strategies: {
      crossEx: { configured: true, status: 'done', residualShares: 0, pendingConflict: false, ledgerBlocked: false, leverageBlocked: null },
      exdivArb: { degradedReason: null, activePositionCount: 2, attentionCount: 0, lastRefreshError: null, realizedPnlUsd: 150, estimatedPnlUsd: 20, koruRebalance: { enabled: true, lastAutoOutcome: 'completed' } },
      capYt: { stale: false, totalEffectiveYt: 10_000, accruedCap: 600, hedge: { coverageAccruedPct: 80 }, netPnlUsd: 320, roiPct: 15, storageError: null },
      fundingArb: { multiVenueAssets: 90, highStabilityPairs: 15, strongGapPairs: 9, bestNetAnn: 0.72, storageAvailable: true, storageError: null },
      tokenRegime: { radarCandidateCount: 25, watchedCount: 6, highRiskOrSqueezeCount: 3, alerts24hCount: 6, storageAvailable: true, storageError: null },
      crowdsec: { state: 'ok', firewallRunning: true, activeBans: 20, sshAlerts24h: 45, droppedPackets: 500 },
      cexWick: { status: 'running', mode: 'live', haltReason: null, pauseReason: null, marginGuarded: false, wsOutageGuarded: false, attentionPositionCount: 0, todayStats: { live: { trades: 2, netPnlUsd: 25 }, shadow: { trades: 0, netPnlUsd: 0 } } },
    },
  });
  const d3 = computeDailyDelta(day3Clean, mem1);
  const resolvedKeys = d3.resolvedIssues.map(i => i.key);
  for (const expected of ['crossex:review', 'exdiv:attention', 'cap_yt:stale', 'crowdsec:firewall_down', 'cexWick:attention']) {
    assert.ok(resolvedKeys.includes(expected), `明确恢复观测应消项 ${expected}，实际：${resolvedKeys.join(', ')}`);
  }
  assert.ok(d3.metricChanges.some(m => m.label === '除息套利已实现盈亏'));
  assert.ok(d3.metricChanges.some(m => m.label === 'Cap YT 对冲覆盖率'));
  assert.ok(d3.metricChanges.some(m => m.label === '跨所资金费强费差对数'));
  assert.ok(d3.metricChanges.some(m => m.label === '币种阶段预警/轧空数'));
  assert.ok(d3.metricChanges.some(m => m.label === 'CrowdSec 24h SSH 告警'));

  // Persist memory with all 6 new snapshot sub-blocks and verify <= 8 KiB budget
  const mem3 = updateMemoryWithReport(mem1, makeRecord('2026-12-10', day3Clean, { overallStatus: 'healthy' }), day3Clean, Date.UTC(2026, 11, 10, 4, 0, 0));
  store.saveMemory(mem3, Date.UTC(2026, 11, 10, 4, 0, 0));
  const rawDb = new DatabaseSync(file);
  const row = rawDb.prepare('SELECT json FROM dr_memory WHERE id = 1').get() as { json: string };
  rawDb.close();
  assert.ok(Buffer.byteLength(row.json, 'utf8') <= MAX_MEMORY_BYTES);
  const reloaded = store.loadMemory();
  assert.equal(reloaded.metricsSnapshot?.crowdsec?.sshAlerts24h, 45);
  assert.equal(reloaded.metricsSnapshot?.fundingArb?.strongGapPairs, 9);
});
