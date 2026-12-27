import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createReadTokens } from '../../src/read-token.ts';
import { cockpitHttp } from '../../src/service/cockpit-http.ts';
import { newsHttp } from '../../src/service/news.ts';
import { registerModuleHttp } from '../../src/module-routes.ts';
import { loadWebApp } from '../../src/web-assets.ts';
import { bindAccounts } from '../../test/harness.ts';
import { serve } from './fixture.mjs';

export const network = { latency: 80, downloadThroughput: 625_000, uploadThroughput: 625_000, offline: false };
const root = fileURLToPath(new URL('../../', import.meta.url));
export function buildInfo(browser) {
  const dir = process.env.TP_WEB_TEST_DIST ?? join(root, 'web/dist');
  const app = loadWebApp(dir), digest = createHash('sha256').update(app.index);
  for (const [key] of [...app.assets].sort(([a], [b]) => a.localeCompare(b, 'en'))) {
    digest.update(key).update(readFileSync(join(dir, 'assets', key)));
  }
  const git = args => execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim();
  return { sha: git(['rev-parse', 'HEAD']), dirty: !!git(['status', '--porcelain']),
    bundleSha256: digest.digest('hex'), node: process.version, browser: browser.version(), network, viewport: '1280x800' };
}

/**
 * The default page (总览驾驶舱, #/overview) reads /api/risk/overview; #/status reads /api/status and the
 * dependency timeline. Fixed answers for both (`nonempty` or `empty`), so the first screen always has content to time.
 */
export function homeOverview(dataset, now = Date.UTC(2026, 10, 13, 8, 15)) {
  const rows = dataset === 'nonempty';
  return {
    generatedAt: now,
    overallLevel: 'normal',
    asset: {
      available: rows,
      imported: rows,
      dataKind: rows ? 'personal' : null,
      totalUsd: rows ? 250_000 : null,
      adjustedUsd: rows ? 248_500 : null,
      dailyChangeUsd: rows ? 1_420 : null,
      dailyChangePct: rows ? 0.57 : null,
      dailyChangeDate: rows ? '2026-11-13' : null,
      stale: false,
      missingValues: 0,
      partial: false,
      lastSyncAt: rows ? new Date(now - 30_000).toISOString() : null,
      staleReason: null,
      error: null,
    },
    strategySummary: {
      totalEnabled: rows ? 2 : 0,
      running: rows ? 1 : 0,
      paused: 0,
      stopped: 0,
      error: 0,
      attention: 0,
      idle: rows ? 1 : 0,
      attentionTotal: 0,
      pendingTotal: 0,
    },
    strategies: rows ? [
      { key: 'native-spread', label: '原生跨所套利', href: '#/native-spread', enabled: true, state: 'running', level: 'normal', activeCount: 1, attentionCount: 0, pendingCount: 0, summary: '规则启用 1 · 活跃归属 1', canKillSwitch: true },
      { key: 'crossex', label: 'CrossEx', href: '#/crossex', enabled: true, state: 'idle', level: 'normal', activeCount: 0, attentionCount: 0, pendingCount: 0, summary: '无活跃挂单', canKillSwitch: true },
    ] : [],
    risk: {
      level: 'normal',
      totalGrossNotionalUsd: rows ? 20_000 : 0,
      totalNetDeltaUsd: 0,
      symbolExposures: rows ? [{
        symbol: 'BTC',
        longNotionalUsd: 10_000,
        shortNotionalUsd: 10_000,
        netDeltaUsd: 0,
        grossNotionalUsd: 20_000,
        hedgeRatioPct: 100,
        sources: ['native-spread'],
        level: 'normal',
      }] : [],
      venueMargins: rows ? [{
        venue: 'binance',
        source: 'native-spread',
        equityUsd: 100_000,
        availableUsd: 85_000,
        initialMarginUsd: 5_000,
        maintMarginUsd: 1_500,
        marginUsagePct: 5,
        maintMarginRatePct: 1.5,
        marginGuarded: false,
        level: 'normal',
        stale: false,
        error: null,
      }] : [],
      defiHealth: [],
      dataQuality: { partial: false, missingSources: [], note: null },
    },
    alerts: { available: true, unackedCounts: { total: 0, p0: 0, p1: 0 }, recentUnacked: [], quietActive: false, quietUntil: null },
    l205: { available: true, updatedAt: now, failClosed: false, degradedProviderCount: 0, providerCount: 0, claimCount: 0, conflictCount: 0, quotaCount: 0, activeReservationCount: 0, conflicts: [] },
    killSwitch: { available: true, inProgress: false, lastEvent: null, recentEvents: [], storeError: null },
  };
}

/** 当日亏损熔断（docs/loss-breaker.md）的未启用替身：总览首屏会读取它，写接口在这些用例里不应被调用。 */
export function lossBreakerView(overrides = {}) {
  return {
    status: 'disabled', revision: 0, limitUsd: null, lossUsd: null, thresholdUsd: null, day: '2026-11-13',
    evaluatedAt: null, stale: false, covered: 0, total: 0, sources: [], trip: null, baselineUsd: null, error: null, events: [],
    ...overrides,
  };
}

export function lossBreakerFixture() {
  const view = lossBreakerView();
  const refuse = () => { throw new Error('loss breaker fixture is read-only'); };
  return { view: () => view, configure: refuse, release: refuse };
}

export function homeCockpitHttp(dataset, now = Date.UTC(2026, 10, 13, 8, 15), measure = (_name, read) => read) {
  const overview = homeOverview(dataset, now);
  return cockpitHttp({
    lossBreaker: lossBreakerFixture(),
    overview: measure('overview', async () => overview),
    killSwitch: async () => ({
      id: 'ks-fixture-1',
      requestId: 'fixture-ks',
      sessionHash: 'fixture',
      reason: 'fixture',
      targetModules: null,
      status: 'completed',
      allConfirmedStopped: true,
      startedAt: now,
      finishedAt: now,
      summary: { total: 0, paused: 0, cancelled: 0, idle: 0, failed: 0, unknown: 0 },
      modules: [],
      alertSent: true,
      persisted: true,
      persistError: null,
    }),
    killSwitchHistory: () => ({ items: [], storeError: null }),
  });
}

export function homeViews(dataset, now = Date.UTC(2026, 10, 13, 8, 15)) {
  const rows = dataset === 'nonempty';
  const loops = rows ? [{ name: '两腿任务', lastOkAt: now - 2_000, failures: 0, lastError: null, lastErrorAt: null }] : [];
  const status = {
    health: { startedAt: now - 3_600_000, now, generation: 1, retired: false, schemaVersion: 4, walBytes: 0, walLimitBytes: 64 * 2 ** 20,
      writes: { transactions: rows ? 12 : 0, busy: 0, waitBucketsMs: [1, 10, 100], waitBuckets: [rows ? 12 : 0, 0, 0, 0], maxWaitMs: 0.4, maxHoldMs: 1.2 }, loops },
    budget: { usedLastMinute: rows ? 40 : 0, limitPerMinute: 1200, ipUsedThisMinute: rows ? 40 : null, ipCeiling: 2100, coolingUntil: null, reason: null },
    feishu: { configured: rows, pending: 0, retrying: 0, lastSentAt: rows ? now - 60_000 : null, lastError: null, nextRetryAt: null, retentionMs: 7 * 86_400_000,
      recent: rows ? [{ id: 1, createdAt: now - 60_000, text: '固定告警样本', attempts: 0, nextAt: now - 60_000, sentAt: now - 59_000, lastError: null }] : [] },
  };
  const dependencies = {
    available: true, error: null, now, from: now - 86_400_000, to: now, retentionMs: 7 * 86_400_000, items: [], next: null, keys: [], gaps: [],
    run: { startedAt: now - 3_600_000, lastSeenAt: now }, writes: { failing: false, since: null, lastError: null, unwritten: 0, dropped: 0 },
  };
  const metrics = {
    available: true, error: null, range: '24h', now, from: now - 86_400_000, to: now,
    sampleIntervalMs: 60_000, retentionMs: 7 * 86_400_000, bucketMs: 60_000,
    points: rows ? [{
      ts: now - 60_000, cpuPct: 14.2, memUsedPct: 41.5, diskUsedPct: 38.0,
      execRssBytes: 180 * 1024 * 1024, execHeapBytes: 72 * 1024 * 1024, execLoopP99Ms: 12.4,
      marketRssBytes: 120 * 1024 * 1024, marketHeapBytes: 44 * 1024 * 1024, marketLoopP99Ms: 9.8,
      dexRssBytes: null, dexHeapBytes: null, dexLoopP99Ms: null,
      rest429: 0, rest403: 0, restErrors: 0, wsReconnects: 0, wsLiveVenues: 10, wsTotalVenues: 10,
      sqliteTotalBytes: 24 * 1024 * 1024,
    }] : [],
    latest: rows ? { ts: now - 60_000, sqliteTotalBytes: 24 * 1024 * 1024, sqliteTop: [{ name: 'logs.sqlite', bytes: 8 * 1024 * 1024 }], restByVenue: [] } : null,
    summary: {
      sampleCount: rows ? 1 : 0, maxExecRssBytes: rows ? 180 * 1024 * 1024 : null, maxMarketRssBytes: rows ? 120 * 1024 * 1024 : null, maxDexRssBytes: null,
      maxExecLoopP99Ms: rows ? 12.4 : null, maxMarketLoopP99Ms: rows ? 9.8 : null, maxDexLoopP99Ms: null,
      totalRest429: 0, totalRest403: 0, totalRestErrors: 0, totalWsReconnects: 0, sqliteGrowthBytes: null,
    },
    alerts: [], writes: { failing: false, since: null, lastError: null },
  };
  const tickerTape = rows ? {
    schemaVersion: 1,
    latestUpdatedAt: now - 2_000,
    activeSources: ['perpetual', 'oil', 'goldoil', 'optionsIv'],
    liveCount: 6,
    staleCount: 0,
    items: [
      { id: 'perp:BTC', symbol: 'BTC', category: 'perp', venue: 'Binance', source: 'perpetual', value: 92450.5, valueUnit: 'usd', secondary: { label: '年化', value: 10.95, unit: 'pct_annual', signed: true }, direction: 'up', updatedAt: now - 2_000, staleAfterMs: 30_000, stale: false, targetPage: 'monitor', href: '#/monitor' },
      { id: 'perp:ETH', symbol: 'ETH', category: 'perp', venue: 'Binance', source: 'perpetual', value: 3320.4, valueUnit: 'usd', secondary: { label: '年化', value: 8.4, unit: 'pct_annual', signed: true }, direction: 'up', updatedAt: now - 2_000, staleAfterMs: 30_000, stale: false, targetPage: 'monitor', href: '#/monitor' },
      { id: 'perp:SOL', symbol: 'SOL', category: 'perp', venue: 'OKX', source: 'perpetual', value: 215.18, valueUnit: 'usd', secondary: { label: '年化', value: -4.2, unit: 'pct_annual', signed: true }, direction: 'down', updatedAt: now - 2_000, staleAfterMs: 30_000, stale: false, targetPage: 'monitor', href: '#/monitor' },
      { id: 'oil:brent', symbol: '原油 BZ', category: 'commodity', venue: 'Binance', source: 'oil', value: 74.35, valueUnit: 'usdt_bbl', secondary: { label: 'BZ-CL', value: 3.82, unit: 'usdt_bbl', signed: true }, direction: 'up', updatedAt: now - 2_000, staleAfterMs: 60_000, stale: false, targetPage: 'oil', href: '#/oil' },
      { id: 'goldoil:xau', symbol: '黄金 XAU', category: 'commodity', venue: 'Binance', source: 'goldoil', value: 2648.5, valueUnit: 'usdt_oz', secondary: { label: '金油比', value: 37.55, unit: 'bbl_per_oz', signed: false }, direction: 'flat', updatedAt: now - 2_000, staleAfterMs: 60_000, stale: false, targetPage: 'goldoil', href: '#/goldoil' },
      { id: 'iv:BTC', symbol: 'BTC DVOL', category: 'iv', venue: 'Deribit', source: 'optionsIv', value: 56.4, valueUnit: 'vol_pts', secondary: { label: '24h', value: 1.8, unit: 'pts', signed: true }, direction: 'up', updatedAt: now - 2_000, staleAfterMs: 180_000, stale: false, targetPage: 'options', href: '#/options/iv' },
    ],
  } : {
    schemaVersion: 1,
    latestUpdatedAt: null,
    activeSources: [],
    liveCount: 0,
    staleCount: 0,
    items: [],
  };
  return { status: () => status, dependencyHistory: () => dependencies, metricsHistory: () => metrics, tickerTape: () => tickerTape };
}

/** Marks `home-content` once the default page shows the overview cockpit (or status health when opened on #/status). */
export function instrument(page) {
  return page.addInitScript(() => {
    window.reactCommits = 0;
    window.__REACT_DEVTOOLS_GLOBAL_HOOK__ = { supportsFiber: true, renderers: new Map(),
      inject(renderer) { const id = this.renderers.size + 1; this.renderers.set(id, renderer); return id; },
      onCommitFiberRoot() { window.reactCommits++; }, onCommitFiberUnmount() {}, onPostCommitFiberRoot() {},
    };
    new MutationObserver((_, observer) => {
      if (!document.querySelector('[data-overview-cockpit], [data-status-health]')) return;
      performance.mark('home-content'); observer.disconnect();
    }).observe(document, { subtree: true, childList: true, characterData: true });
  });
}

export async function loadingSite(t, dataset, { publicToken = false } = {}) {
  let token;
  const views = [], now = Date.UTC(2026, 10, 13, 8, 15);
  const news = { connection: { state: 'open', since: now, lastPushAt: now, closeCode: null, reconnects: 0 },
    rest: { at: now, error: null }, items: [] };
  const moves = { loading: false, channels: [{ key: 'synthetic', name: '合成行情', at: now, error: null }], items: [] };
  const measure = (name, read) => () => {
    const begin = performance.now();
    const result = read();
    views.push({ name, ms: performance.now() - begin });
    return result;
  };
  const site = await serve(t, h => {
    const readTokens = publicToken ? createReadTokens({ dir: h.dir, log() {} }) : undefined;
    if (readTokens) token = readTokens.generate({ name: '本地快讯验收', scopes: ['public'] }).token;
    if (dataset === 'nonempty') {
      bindAccounts(h.ex);
      news.items.push({ no: 1, time: now, zh: '固定快讯样本', coins: ['BTC'], channels: [], points: [], pushed: false });
    }
    const home = homeViews(dataset, now);
    return { readTokens, views: { status: measure('status', home.status), dependencyHistory: measure('dependencies', home.dependencyHistory), metricsHistory: measure('metrics', home.metricsHistory), tickerTape: measure('tickerTape', home.tickerTape) },
      moduleHttp: registerModuleHttp([
        homeCockpitHttp(dataset, now, measure),
        newsHttp(() => ({ flash: measure('news', () => news), moves: measure('moves', () => moves) })),
      ]),
      shell: () => ({ modules: { news: true }, monitor: {} }),
    };
  });
  return { ...site, views, news, moves, publicToken: token };
}
