// Read-only module collector wiring for the executor service (keeps src/service/main.ts lean and free of
// cross-service imports like src/varlighter/, preserving deploy/component-digests.mjs boundaries).
// Every module view is strictly whitelist-projected here against each module's actual runtime view contract so
// private order IDs, transfer receipts, ledger IDs, wallet addresses, and raw event logs never enter prompts (L215).
import { exDivClosedPnl } from './analytics/exdiv-pnl.ts';
import type { DailyReportCollectors } from '../daily-report/collector.ts';
import type { DexPageRequest } from '../dex/ipc.ts';
import type { FlashView } from '../news/feed.ts';
import { redactClientAddresses, redactDiagnostic } from '../redact-diagnostic.ts';

type Json = Record<string, unknown>;
const isObj = (value: unknown): value is Json => value !== null && typeof value === 'object' && !Array.isArray(value);
const numOrNull = (value: unknown): number | null => {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.trim()) {
    const parsed = Number(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return null;
};
const strOrNull = (value: unknown): string | null => (typeof value === 'string' && value.trim() ? value : null);
const boolOrNull = (value: unknown): boolean | null => (typeof value === 'boolean' ? value : null);
const cleanText = (value: unknown, maxLen = 160): string | null => {
  const s = strOrNull(value);
  if (!s) return null;
  const cleaned = redactClientAddresses(redactDiagnostic(s)).replace(/\s+/g, ' ').trim();
  if (!cleaned) return null;
  return cleaned.length > maxLen ? `${cleaned.slice(0, maxLen - 1)}…` : cleaned;
};

// A nullable fault is cleared only by an explicit null. Preserve missing or malformed fields as
// unknown through projection so an incomplete payload cannot clear yesterday's warning.
const faultText = (value: unknown) => value === null ? null : cleanText(value) ?? undefined;

export interface DailyReportWiringInput {
  asset?: {
    state(): Promise<unknown>;
    ledger(): Promise<unknown>;
    dailyChanges(): Promise<unknown>;
    dailyReportSnapshot?: () => Promise<{ state: unknown; ledger: unknown; dailyChanges: unknown }>;
    positions(options: { wait?: boolean; waitMs?: number; signal?: AbortSignal }): Promise<unknown>;
  } | null;
  host: () => Promise<unknown>;
  status: () => unknown;
  problemLogs?: () => unknown;
  dependencyHistory?: () => unknown;
  oilState?: () => unknown;
  oilPnl?: () => unknown;
  oilRules?: () => unknown;
  hynixState?: () => unknown;
  goldoilState?: () => unknown;
  nativeState?: () => unknown;
  options?: {
    running(): boolean;
    state(): unknown;
    performance(): unknown;
    ai(): unknown;
  } | null;
  optionsIv?: {
    view(currency: 'BTC' | 'ETH', window: '30d' | '90d' | '180d' | '365d'): unknown;
  } | null;
  crossEx?: {
    state(): unknown;
  } | null;
  exdivArb?: {
    state(): unknown;
    degradedReason?: () => string | null;
  } | null;
  capYt?: {
    view(): unknown;
  } | null;
  fundingArb?: {
    state(): unknown;
  } | null;
  tokenRegime?: {
    state(): unknown;
  } | null;
  crowdsec?: (() => Promise<unknown> | unknown) | null;
  dexForward?: ((request: DexPageRequest, signal?: AbortSignal) => Promise<{ status: number; body: unknown }>) | null;
  mev?: {
    state(): unknown;
  } | null;
  apyx?: {
    view(): unknown;
    execState?: () => unknown;
    flashLoopState?: () => unknown;
  } | null;
  fundingbook?: {
    state(): unknown;
  } | null;
  monitor?: {
    status(): unknown;
    perpetualSummary?: () => unknown;
    chainArbBackground?: () => unknown;
  } | null;
  varScreener?: ((signal?: AbortSignal) => Promise<unknown>) | null;
  newsFlash?: (() => Promise<FlashView | null>) | null;
}

function safeCall<T>(fn: (() => T) | undefined): T | null {
  if (!fn) return null;
  try { return fn(); } catch { return null; }
}

function summarizeJobs(rawJobs: unknown): Record<string, unknown> {
  // JobStatus (src/legs/executor.ts:84): 'accepted' | 'running' | 'completed' | 'failed' | 'stopped' | 'attention'
  const jobs = Array.isArray(rawJobs) ? rawJobs.filter(isObj) : [];
  let active = 0;
  let succeeded = 0;
  let failed = 0;
  let stopped = 0;
  let attention = 0;
  for (const job of jobs) {
    const st = String(job.status ?? '').toLowerCase();
    if (st === 'completed') succeeded += 1;
    else if (st === 'failed') failed += 1;
    else if (st === 'stopped') stopped += 1;
    else if (st === 'attention') attention += 1;
    else active += 1;
  }
  const latest = jobs[0];
  return {
    total: jobs.length,
    active,
    succeeded,
    failed,
    stopped,
    attention,
    latest: latest ? {
      market: strOrNull(latest.market),
      action: strOrNull(latest.action) ?? strOrNull(latest.side),
      status: strOrNull(latest.status),
      createdAt: numOrNull(latest.createdAt),
      error: cleanText(latest.error) ?? cleanText(latest.reason),
    } : null,
  };
}

function summarizeAccounts(rawAccounts: unknown): Record<string, unknown> {
  // executor.accounts() (src/legs/executor.ts:2562): { venue, accountMode, credentialVersion, accountId }
  const list = Array.isArray(rawAccounts) ? rawAccounts.filter(isObj) : [];
  return {
    count: list.length,
    venues: list.slice(0, 8).map(acc => ({
      venue: strOrNull(acc.venue),
      accountMode: strOrNull(acc.accountMode),
    })),
  };
}

function countNonZeroRecord(raw: unknown): number {
  if (!isObj(raw)) return 0;
  let count = 0;
  for (const val of Object.values(raw)) {
    const n = numOrNull(val);
    if (n !== null && n !== 0) count += 1;
  }
  return count;
}

function summarizeDualLegPositionsView(rawPositions: unknown): Record<string, unknown> | null {
  // positionsView() (src/dual-leg/market-reader.ts:122-127): { readAt, readEveryMs, timeoutMs, accounts: [{ venue, long, short, openOrders, receivedAt, failedAt, error }] }
  if (!isObj(rawPositions)) return null;
  const accounts = Array.isArray(rawPositions.accounts) ? rawPositions.accounts.filter(isObj) : [];
  let heldCount = 0;
  let errorCount = 0;
  let openOrdersTotal = 0;
  const items = accounts.slice(0, 10).map(acc => {
    const longCount = countNonZeroRecord(acc.long);
    const shortCount = countNonZeroRecord(acc.short);
    const openOrders = numOrNull(acc.openOrders) ?? (Array.isArray(acc.openOrders) ? acc.openOrders.length : 0);
    const err = cleanText(acc.error);
    heldCount += longCount + shortCount;
    openOrdersTotal += openOrders;
    if (err) errorCount += 1;
    return {
      venue: strOrNull(acc.venue),
      longCount,
      shortCount,
      openOrders,
      receivedAt: numOrNull(acc.receivedAt),
      failedAt: numOrNull(acc.failedAt),
      error: err,
    };
  });
  return {
    readAt: numOrNull(rawPositions.readAt),
    accountCount: accounts.length,
    heldCount,
    openOrdersTotal,
    errorCount,
    accounts: items,
  };
}

function projectDualLegState(raw: unknown, kind: 'oil' | 'hynix' | 'goldoil'): Record<string, unknown> | null {
  if (!isObj(raw)) return null;
  const out: Record<string, unknown> = {
    accounts: summarizeAccounts(raw.accounts),
    positions: summarizeDualLegPositionsView(raw.positions),
    jobs: summarizeJobs(raw.jobs),
  };
  if (kind === 'hynix' && isObj(raw.balance)) {
    // BalanceRow (src/hynix/market.ts:47-60 & src/legs/pair-balance.ts:125-128): discriminated union by status ('none' | 'unpaired' | 'paired' | 'unavailable')
    const venues = Array.isArray(raw.balance.venues) ? raw.balance.venues.filter(isObj) : [];
    out.balance = {
      settingsAvailable: boolOrNull(raw.balance.settingsAvailable),
      settingsError: cleanText(raw.balance.settingsError),
      alertEnabled: isObj(raw.balance.settings) ? boolOrNull(raw.balance.settings.alertEnabled) : null,
      venues: venues.slice(0, 6).map(v => {
        const status = strOrNull(v.status);
        const crossOffsets = Array.isArray(v.crossOffsets) ? v.crossOffsets.filter(isObj) : [];
        const reason = cleanText(v.reason);
        const row: Record<string, unknown> = {
          venue: strOrNull(v.venue),
          status,
          level: strOrNull(v.level),
        };
        if (status === 'paired') {
          row.percent = numOrNull(v.percent);
          row.gap = numOrNull(v.gap);
          row.netSide = strOrNull(v.netSide);
          if (reason) row.reason = reason;
        } else if (status === 'unpaired') {
          if (reason) row.reason = reason;
          const legs = Array.isArray(v.legs) ? v.legs.filter(isObj) : [];
          if (legs.length) {
            row.legs = legs.slice(0, 6).map(l => ({
              symbol: strOrNull(l.symbol),
              side: strOrNull(l.side),
              quantity: strOrNull(l.quantity),
              notional: strOrNull(l.notional),
            }));
          }
        } else if (status === 'none') {
          if (crossOffsets.length) row.offsetBalanced = true;
        } else if (reason) {
          row.reason = reason;
        }
        if (crossOffsets.length) {
          row.crossOffsetCount = crossOffsets.length;
          row.crossOffsets = crossOffsets.slice(0, 8).map(c => ({
            symbol: strOrNull(c.symbol),
            side: strOrNull(c.side),
            quantity: strOrNull(c.quantity),
            counterparty: strOrNull(c.counterparty),
          }));
        }
        return row;
      }),
    };
  }
  if (kind === 'goldoil' && Array.isArray(raw.goldoilHeld)) {
    out.goldoilHeld = raw.goldoilHeld.filter(isObj).slice(0, 6).map(h => ({
      venue: strOrNull(h.venue),
      longCount: countNonZeroRecord(h.long),
      shortCount: countNonZeroRecord(h.short),
      uncertainCount: isObj(h.uncertain)
        ? (Array.isArray(h.uncertain.long) ? h.uncertain.long.length : 0)
          + (Array.isArray(h.uncertain.short) ? h.uncertain.short.length : 0)
        : 0,
    }));
  }
  return out;
}

function projectOilPnl(raw: unknown): Record<string, unknown> | null {
  if (!isObj(raw)) return null;
  if (raw.available === false) {
    return { available: false, error: cleanText(raw.error) };
  }
  const nowVal = numOrNull(raw.now);
  let ledgerCoveredUntil: number | null = nowVal;
  let ledgerComplete: boolean | null = null;
  let ledgerErrorCount = 0;
  if (Array.isArray(raw.accounts)) {
    const accounts = raw.accounts.filter(isObj);
    if (accounts.length === 0) {
      ledgerComplete = true;
      ledgerCoveredUntil = nowVal;
    } else {
      const coveredList: number[] = [];
      for (const acct of accounts) {
        const ledger = isObj(acct.ledger) ? acct.ledger : null;
        const cov = ledger ? numOrNull(ledger.coveredUntil) : null;
        if (cov !== null && cov > 0) coveredList.push(cov);
        if (ledger && cleanText(ledger.error)) ledgerErrorCount += 1;
      }
      if (coveredList.length === accounts.length) {
        ledgerComplete = true;
        ledgerCoveredUntil = Math.min(...coveredList);
      } else {
        ledgerComplete = false;
        ledgerCoveredUntil = null;
      }
    }
  }
  const entries = isObj(raw.entries) ? raw.entries : null;
  const entryTotal = entries ? numOrNull(entries.total) : null;
  const entryPages = entries ? numOrNull(entries.pages) : null;
  const entryPage = entries ? numOrNull(entries.page) : null;
  let recentEntries: [number, number][] | null = null;
  let oldestShownEntryAt: number | null = null;
  let latestEntryAt: number | null = null;
  if (entries && Array.isArray(entries.rows)) {
    const allowedKinds = new Set(['funding', 'realized', 'fee']);
    const parsed: [number, number][] = [];
    let allValid = entries.rows.length <= 50;
    if (allValid) {
      for (const row of entries.rows) {
        if (!isObj(row)) { allValid = false; break; }
        const kind = strOrNull(row.kind);
        if (kind !== null && !allowedKinds.has(kind)) { allValid = false; break; }
        const time = numOrNull(row.time);
        const amount = numOrNull(row.amount);
        if (time === null || amount === null) { allValid = false; break; }
        parsed.push([time, amount]);
        if (oldestShownEntryAt === null || time < oldestShownEntryAt) oldestShownEntryAt = time;
        if (latestEntryAt === null || time > latestEntryAt) latestEntryAt = time;
      }
    }
    if (allValid) {
      recentEntries = parsed;
    } else {
      oldestShownEntryAt = null;
      latestEntryAt = null;
    }
  }
  return {
    available: raw.available ?? true,
    currency: strOrNull(raw.currency),
    range: strOrNull(raw.range),
    status: strOrNull(raw.status),
    now: nowVal,
    requestedStart: numOrNull(raw.requestedStart),
    start: numOrNull(raw.start),
    sampledAt: numOrNull(raw.sampledAt),
    ledgerComplete,
    ledgerCoveredUntil,
    ...(ledgerErrorCount > 0 ? { ledgerErrorCount } : {}),
    totals: isObj(raw.totals) ? raw.totals : null,
    summary: isObj(raw.summary) ? raw.summary : null,
    entryTotal,
    entryPages,
    entryPage,
    oldestShownEntryAt,
    latestEntryAt,
    ...(recentEntries !== null ? { recentEntries } : {}),
  };
}

function projectOilRules(raw: unknown): Record<string, unknown> | null {
  // oilRules.view() (src/oil/rules.ts:671-696): rules[].{ mode, observing, problem, config.market, live: { enabled, phase, phaseName, failures, blocked, reason } }
  if (!isObj(raw)) return null;
  if (raw.available === false) {
    return { available: false, error: cleanText(raw.error) };
  }
  if (!Array.isArray(raw.rules) || !raw.rules.every(isObj)) return { available: false };
  const rules = raw.rules;
  let liveCount = 0;
  let observingCount = 0;
  let reviewCount = 0;
  let blockedCount = 0;
  const items: Json[] = [];
  for (const r of rules) {
    const mode = strOrNull(r.mode);
    const observing = boolOrNull(r.observing) === true;
    const live = isObj(r.live) ? r.live : null;
    const phase = live ? strOrNull(live.phase) : null;
    const blocked = Boolean(live && isObj(live.blocked));
    if (mode === 'live') liveCount += 1;
    if (observing) observingCount += 1;
    if (phase === 'review') reviewCount += 1;
    if (blocked) blockedCount += 1;
    if (items.length === 10) continue;
    const cfg = isObj(r.config) ? r.config : null;
    items.push({
      title: cleanText(r.title, 80),
      market: cfg ? strOrNull(cfg.market) : null,
      mode,
      observing,
      phase,
      phaseName: live ? strOrNull(live.phaseName) : null,
      failures: live ? numOrNull(live.failures) : null,
      blocked,
      problem: cleanText(r.problem),
      reason: live ? cleanText(live.reason) : null,
    });
  }
  return {
    available: raw.available ?? true,
    liveAvailable: boolOrNull(raw.liveAvailable),
    ruleCount: rules.length,
    liveCount,
    observingCount,
    reviewCount,
    blockedCount,
    rules: items,
  };
}

function projectNativeState(raw: unknown): Record<string, unknown> | null {
  // nativeStateView() (src/native-spread/executor-runtime.ts:86-91):
  // { venues: Venue[], error, transport, rules: Rule[], jobs, portfolio: NativePortfolioView }
  // Rule.phase: 'waiting' | 'holding' | 'working' | 'review' | 'ended' (src/native-spread/records.ts:4)
  // NativeAccountPortfolioView: { venue, balance: { error }, positions: { error } } (src/dual-leg/native-portfolio.ts:123-129)
  // NativeSpreadPositionPair: { symbol, base, longVenue, shortVenue, rulePhase, notional, quoteCurrency, unrealizedPnl, entrySpreadPercent, markSpreadPercent }
  if (!isObj(raw)) return null;
  const venues = Array.isArray(raw.venues) ? raw.venues.filter((v): v is string => typeof v === 'string') : [];
  const rules = Array.isArray(raw.rules) ? raw.rules.filter(isObj) : [];
  const portfolio = isObj(raw.portfolio) ? raw.portfolio : null;
  const summary = portfolio && isObj(portfolio.summary) ? portfolio.summary : null;
  const pairs = portfolio && Array.isArray(portfolio.pairs) ? portfolio.pairs.filter(isObj) : [];
  const unmatched = portfolio && Array.isArray(portfolio.unmatched) ? portfolio.unmatched.filter(isObj) : [];
  const accounts = portfolio && Array.isArray(portfolio.accounts) ? portfolio.accounts.filter(isObj) : [];
  const accountErrors: string[] = [];
  for (const acct of accounts) {
    const venue = strOrNull(acct.venue) ?? 'unknown';
    const balErr = isObj(acct.balance) ? cleanText(acct.balance.error) : null;
    const posErr = isObj(acct.positions) ? cleanText(acct.positions.error) : null;
    if (balErr) accountErrors.push(`${venue} balance: ${balErr}`);
    if (posErr) accountErrors.push(`${venue} positions: ${posErr}`);
  }
  const usdStables = new Set(['USD', 'USDT', 'USDC', 'USDG', 'USD1', 'FDUSD', 'BUSD', 'USDE', 'DAI', 'USDH', 'USDT0']);
  const pairCount = summary ? (numOrNull(summary.pairCount) ?? pairs.length) : null;
  let totalUnrealizedPnlUsd: number | null = null;
  if (summary && boolOrNull(summary.complete) === true && Array.isArray(portfolio?.pairs) && pairs.length === pairCount) {
    if (pairs.length === 0) {
      totalUnrealizedPnlUsd = 0;
    } else {
      let sum = 0;
      let allValid = true;
      for (const p of pairs) {
        const u = numOrNull(p.unrealizedPnl);
        const qc = strOrNull(p.quoteCurrency);
        if (u === null || (qc !== null && !usdStables.has(qc.toUpperCase()))) {
          allValid = false;
          break;
        }
        sum += u;
      }
      if (allValid) totalUnrealizedPnlUsd = Math.round(sum * 100) / 100;
    }
  }
  return {
    transport: strOrNull(raw.transport),
    error: cleanText(raw.error),
    venues,
    ruleCount: rules.length,
    activeRuleCount: rules.filter(r => typeof r.phase === 'string' && r.phase !== 'ended').length,
    reviewRuleCount: Array.isArray(raw.rules) ? rules.filter(r => r.phase === 'review').length : null,
    portfolio: summary ? {
      readAt: numOrNull(portfolio?.readAt),
      configuredAccounts: numOrNull(summary.configuredAccounts),
      complete: boolOrNull(summary.complete),
      balanceComplete: boolOrNull(summary.balanceComplete),
      pairCount,
      legCount: numOrNull(summary.legCount),
      unmatchedCount: numOrNull(summary.unmatchedCount) ?? (Array.isArray(portfolio?.unmatched) ? unmatched.filter(u => u.manual !== true).length : null),
      totalUnrealizedPnlUsd,
      accountErrors: Array.isArray(portfolio?.accounts) ? accountErrors.slice(0, 6) : null,
      pairs: pairs.slice(0, 10).map(p => ({
        symbol: strOrNull(p.symbol) ?? strOrNull(p.base),
        longVenue: strOrNull(p.longVenue),
        shortVenue: strOrNull(p.shortVenue),
        rulePhase: strOrNull(p.rulePhase),
        notional: numOrNull(p.notional),
        quoteCurrency: strOrNull(p.quoteCurrency),
        unrealizedPnl: numOrNull(p.unrealizedPnl),
        entrySpreadPercent: numOrNull(p.entrySpreadPercent),
        markSpreadPercent: numOrNull(p.markSpreadPercent),
      })),
    } : null,
    jobs: summarizeJobs(raw.jobs),
  };
}

function projectDexState(raw: unknown): Record<string, unknown> | null {
  if (!isObj(raw)) return null;
  const rows = Array.isArray(raw.rows) ? raw.rows.filter(isObj) : [];
  const active = rows.filter(r => r.enabled === true || r.arb === true || isObj(r.position));
  const trading = isObj(raw.trading) ? raw.trading : null;
  return {
    pairTotal: numOrNull(raw.pairTotal) ?? rows.length,
    activeCount: numOrNull(raw.activeCount) ?? active.length,
    orphanCount: numOrNull(raw.orphanCount) ?? (Array.isArray(raw.orphans) ? raw.orphans.length : null),
    trading: trading ? {
      on: boolOrNull(trading.on),
      pairCount: Array.isArray(trading.pairs) ? trading.pairs.length : 0,
      open: numOrNull(trading.open),
      openNotionalUsd: numOrNull(trading.openNotionalUsd),
      todayNetUsd: numOrNull(trading.todayNetUsd),
    } : null,
    activeRows: active.slice(0, 12).map(r => ({
      key: strOrNull(r.key),
      symbol: strOrNull(r.symbol),
      enabled: boolOrNull(r.enabled),
      arb: boolOrNull(r.arb),
      mid: numOrNull(r.mid),
      z: numOrNull(r.z),
      totalCost: numOrNull(r.totalCost),
      // GateView (src/varlighter/views.ts:91-101): blocker: string | null, attention: boolean, reached: boolean
      gate: isObj(r.gate) ? {
        blocker: cleanText(r.gate.blocker),
        attention: boolOrNull(r.gate.attention),
        reached: boolOrNull(r.gate.reached),
        deviation: numOrNull(r.gate.deviation),
        expectedNetBps: numOrNull(r.gate.expectedNetBps),
      } : null,
      hasPosition: isObj(r.position),
    })),
  };
}

function projectDexLive(raw: unknown): Record<string, unknown> | null {
  if (!isObj(raw)) return null;
  // LiveView (src/varlighter/views.ts:251-271): settings.on, halt, paused, positions[], marks[p.id], todayNetUsd, totals, outcomes, breakdown
  const positions = Array.isArray(raw.positions) ? raw.positions.filter(isObj) : [];
  const marks = isObj(raw.marks) ? raw.marks : null;
  const settings = isObj(raw.settings) ? raw.settings : null;
  const breakdown = isObj(raw.breakdown) ? raw.breakdown : null;
  return {
    enabled: settings ? boolOrNull(settings.on) : null,
    halt: faultText(raw.halt),
    pausedCount: isObj(raw.paused) ? Object.keys(raw.paused).length : 0,
    keysProblem: faultText(raw.keysProblem),
    signerProblem: faultText(raw.signerProblem),
    positionCount: positions.length,
    positions: positions.slice(0, 10).map(p => {
      const mark = typeof p.id === 'string' && marks && isObj(marks[p.id]) ? marks[p.id] as Json : null;
      return {
        symbol: strOrNull(p.symbol),
        direction: strOrNull(p.direction),
        state: strOrNull(p.state),
        step: strOrNull(p.step),
        singleLeg: boolOrNull(p.singleLeg),
        netUsd: numOrNull(p.netUsd),
        markNetUsd: mark ? numOrNull(mark.netUsd) : null,
        markPnlBps: mark ? numOrNull(mark.pnlBps) : null,
        entrySpread: mark ? numOrNull(mark.entrySpread) : null,
        note: cleanText(p.note),
      };
    }),
    todayNetUsd: numOrNull(raw.todayNetUsd),
    totals: isObj(raw.totals) ? raw.totals : null,
    outcomes: isObj(raw.outcomes) ? raw.outcomes : null,
    byDay: breakdown && Array.isArray(breakdown.byDay) ? breakdown.byDay.slice(0, 7) : null,
  };
}

function projectDexScalp(raw: unknown): Record<string, unknown> | null {
  if (!isObj(raw)) return null;
  // ScalpLiveView (src/varlighter/views.ts:1006-1050) + ScalpStatsView (src/varlighter/scalp-stats.ts:14-41)
  const positions = Array.isArray(raw.positions) ? raw.positions.filter(isObj) : [];
  const config = isObj(raw.config) ? raw.config : null;
  const leadFeed = isObj(raw.leadFeed) ? raw.leadFeed : null;
  const stats = isObj(raw.stats) ? raw.stats : null;
  const all = stats && isObj(stats.all) ? stats.all : null;
  const orders = all && isObj(all.orders) ? all.orders : null;
  const latency = all && isObj(all.latency) ? all.latency : null;
  const sendToMatch = latency && isObj(latency.sendToMatchMs) ? latency.sendToMatchMs : null;
  const slippage = all && isObj(all.slippageBps) ? all.slippageBps : null;
  return {
    enabled: config ? boolOrNull(config.on) : null,
    halt: faultText(raw.halt),
    pausedCount: isObj(raw.paused) ? Object.keys(raw.paused).length : 0,
    positionCount: positions.length,
    todayNetUsd: numOrNull(raw.todayNetUsd),
    totals: isObj(raw.totals) ? raw.totals : null,
    stats: stats ? {
      historyTrades: numOrNull(stats.historyTrades),
      activePositions: numOrNull(stats.activePositions),
      openMisses: isObj(stats.openMisses) ? numOrNull(stats.openMisses.n) : null,
      ordersSent: orders ? numOrNull(orders.sent) : null,
      ordersFilled: orders ? numOrNull(orders.filled) : null,
      fillRate: orders ? numOrNull(orders.fillRate) : null,
      sendToMatchP50Ms: sendToMatch ? numOrNull(sendToMatch.p50) : null,
      sendToMatchP90Ms: sendToMatch ? numOrNull(sendToMatch.p90) : null,
      slippageMeanBps: slippage ? numOrNull(slippage.mean) : null,
    } : null,
    leadFeed: leadFeed ? {
      connected: boolOrNull(leadFeed.connected),
      targetCount: numOrNull(leadFeed.targetCount),
      subscribedCount: numOrNull(leadFeed.subscribedCount),
      lastError: cleanText(leadFeed.lastError),
    } : null,
  };
}

function projectDexArb(raw: unknown): Record<string, unknown> | null {
  if (!isObj(raw)) return null;
  const config = isObj(raw.config) ? raw.config : null;
  const candidates = Array.isArray(raw.candidates) ? raw.candidates.filter(isObj) : [];
  const active = candidates.filter(c => c.enabled === true || c.eligible === true || isObj(c.position));
  return {
    enabled: config ? boolOrNull(config.enabled) ?? boolOrNull(config.on) : null,
    liveOn: boolOrNull(raw.liveOn),
    liveHalt: faultText(raw.liveHalt),
    summary: isObj(raw.summary) ? raw.summary : null,
    candidateCount: numOrNull(raw.candidateCount) ?? candidates.length,
    activeCount: numOrNull(raw.activeCount) ?? active.length,
  };
}

function projectPerpetualMonitor(summaryRaw: unknown, perpetualStatusRaw: unknown): {
  statusCompact: Record<string, unknown> | null;
  summaryProjected: unknown;
} {
  const statusObj = isObj(perpetualStatusRaw) ? perpetualStatusRaw : null;
  const statusRunning = statusObj ? boolOrNull(statusObj.running) : null;
  const venues = statusObj && Array.isArray(statusObj.venues) ? statusObj.venues.filter(isObj) : [];
  const degradedVenues = venues
    .filter(v => v.status !== 'live' && v.status !== 'disabled')
    .map(v => ({
      id: strOrNull(v.id),
      status: strOrNull(v.status),
      reconnects: numOrNull(v.reconnects),
      error: cleanText(v.error, 80),
    }));
  const liveVenueCount = venues.filter(v => v.status === 'live').length;
  const totalReconnects = venues.reduce((sum, v) => sum + (numOrNull(v.reconnects) ?? 0), 0);
  const allVenuesLive = statusRunning === true && liveVenueCount > 0 && degradedVenues.length === 0;

  const statusCompact = statusObj ? {
    running: statusRunning,
    connections: numOrNull(statusObj.connections),
    venueCount: venues.length,
    liveVenueCount,
    allVenuesLive,
    totalReconnects,
    ...(degradedVenues.length ? { degradedVenues } : {}),
  } : null;

  if (!isObj(summaryRaw)) return { statusCompact, summaryProjected: summaryRaw };
  // Preserve lightweight stubs or non-PerpetualSummary objects as-is.
  if (summaryRaw.exchangeCount === undefined && summaryRaw.quoteCount === undefined) {
    return { statusCompact, summaryProjected: summaryRaw };
  }
  const summaryRunning = boolOrNull(summaryRaw.running);
  const summaryStatus = strOrNull(summaryRaw.status);
  const exchangeCount = numOrNull(summaryRaw.exchangeCount);
  const onlineExchangeCount = numOrNull(summaryRaw.onlineExchangeCount);
  const liveExchangeCount = numOrNull(summaryRaw.liveExchangeCount);
  const allExchangesHealthy = summaryRunning === true
    && summaryStatus === 'live'
    && degradedVenues.length === 0
    && (venues.length === 0 || allVenuesLive)
    && exchangeCount !== null
    && exchangeCount > 0
    && liveExchangeCount === exchangeCount;
  const venueHealth = summaryRunning === false
    ? 'stopped'
    : allExchangesHealthy
      ? 'all_live'
      : 'degraded';
  const rawMessage = typeof summaryRaw.message === 'string' ? summaryRaw.message : '';
  const tailMatch = /(\d+)\s*条盘口过期或缺失/.exec(rawMessage);
  const tailInactiveBookCount = tailMatch ? Number(tailMatch[1]) : 0;

  const summaryProjected: Record<string, unknown> = {
    running: summaryRunning,
    venueHealth,
    status: summaryStatus,
    exchangeCount,
    onlineExchangeCount,
    liveExchangeCount,
    baseCount: numOrNull(summaryRaw.baseCount),
    quoteCount: numOrNull(summaryRaw.quoteCount),
    ...(venues.length > 0 ? { totalReconnects } : {}),
    ...(tailInactiveBookCount > 0 ? { tailInactiveBookCount } : {}),
    ...(!allExchangesHealthy ? {
      state: strOrNull(summaryRaw.state),
      message: cleanText(rawMessage, 160),
      ...(degradedVenues.length ? { degradedVenues } : {}),
    } : {}),
  };
  return { statusCompact, summaryProjected };
}

function projectVarScreener(raw: unknown): Record<string, unknown> | null {
  if (!isObj(raw)) return null;
  const items = Array.isArray(raw.items) ? raw.items.filter(isObj) : [];
  const rest = isObj(raw.rest) ? raw.rest : null;
  const ws = isObj(raw.marketStatusWs) ? raw.marketStatusWs : null;
  return {
    platform: isObj(raw.platform) ? raw.platform : null,
    rest: rest ? { stale: boolOrNull(rest.stale), error: cleanText(rest.error) } : null,
    marketStatusWs: ws ? {
      state: strOrNull(ws.state),
      openCount: numOrNull(ws.openCount),
      closedCount: numOrNull(ws.closedCount),
    } : null,
    itemCount: items.length,
    topItems: items.slice(0, 8).map(it => {
      const ext = Array.isArray(it.externalFunding) ? it.externalFunding.filter(isObj) : [];
      const varFund = numOrNull(it.fundingAnnualized);
      let bestVenue: string | null = null;
      let bestGap: number | null = null;
      if (varFund !== null) {
        for (const e of ext) {
          const extFund = numOrNull(e.annualized);
          if (extFund === null) continue;
          const gap = Math.abs(varFund - extFund);
          if (bestGap === null || gap > bestGap) {
            bestGap = Math.round(gap * 10000) / 10000;
            bestVenue = strOrNull(e.venue);
          }
        }
      }
      return {
        symbol: strOrNull(it.symbol),
        spreadBaseBps: numOrNull(it.spreadBaseBps),
        spread1kBps: numOrNull(it.spread1kBps),
        totalOiUsd: numOrNull(it.totalOiUsd),
        fundingAnnualized: varFund,
        bestExternalVenue: bestVenue,
        maxFundingGapAnnualized: bestGap,
      };
    }),
  };
}

function projectCrossEx(raw: unknown): Record<string, unknown> | null {
  if (!isObj(raw)) return null;
  if (raw.configured !== true && !isObj(raw.job)) return null;
  const owned = isObj(raw.owned) ? raw.owned : null;
  const gate = numOrNull(owned?.GATE) ?? 0;
  const binance = numOrNull(owned?.BINANCE) ?? 0;
  const okx = numOrNull(owned?.OKX) ?? 0;
  const residualShares = Math.round((gate + binance + okx) * 1e6) / 1e6;
  const job = isObj(raw.job) ? raw.job : null;
  const plan = job && isObj(job.plan) ? job.plan : null;
  const lastOrders = job && Array.isArray(job.lastOrders) ? job.lastOrders.filter(isObj) : [];
  let failedOrders = 0;
  let partialOrders = 0;
  for (const o of lastOrders) {
    const st = String(o.status ?? '').toLowerCase();
    const filled = numOrNull(o.filled) ?? 0;
    const qty = numOrNull(o.qty) ?? 0;
    if (
      st === 'fail'
      || st === 'failed'
      || st === 'reject'
      || st === 'rejected'
      || st === 'expired'
      || ((st === 'canceled' || st === 'cancelled') && filled === 0)
    ) failedOrders += 1;
    else if (qty > 0 && filled > 0 && filled < qty * 0.999) partialOrders += 1;
  }
  const hasPendingOrder = Boolean(
    strOrNull(raw.pendingId)
    || strOrNull(raw.iocId)
    || (job && (isObj(job.pending) || isObj(job.ioc))),
  );
  const hasPendingHedge = Boolean(job && isObj(job.pendingHedge));
  const hasPendingLeverage = Boolean(isObj(raw.pendingLeverage));
  return {
    configured: raw.configured === true,
    working: boolOrNull(raw.working),
    inBatch: boolOrNull(raw.inBatch),
    ledgerBlocked: boolOrNull(raw.ledgerBlocked),
    leverageBlocked: faultText(raw.leverageBlocked),
    pendingConflict: boolOrNull(raw.pendingConflict),
    iocConflict: boolOrNull(raw.iocConflict),
    pendingPositive: boolOrNull(raw.pendingPositive),
    pendingFill: strOrNull(raw.pendingFill),
    hasPendingOrder,
    hasPendingHedge,
    hasPendingLeverage,
    owned: owned ? { GATE: gate, BINANCE: binance, OKX: okx } : null,
    residualShares,
    status: job ? strOrNull(job.status) : 'idle',
    job: job ? {
      status: strOrNull(job.status),
      action: plan ? strOrNull(plan.action) : null,
      short: plan ? strOrNull(plan.short) : null,
      qty: plan ? numOrNull(plan.qty) : null,
      done: numOrNull(job.done),
      batches: numOrNull(job.batches),
      message: cleanText(job.message),
      orderCount: lastOrders.length,
      failedOrders,
      partialOrders,
    } : null,
    notice: faultText(raw.notice),
  };
}

function projectExDivArb(raw: unknown, degradedReason: string | null): Record<string, unknown> | null {
  if (degradedReason) {
    return {
      _degraded: true,
      degradedReason: cleanText(degradedReason),
      note: cleanText(degradedReason),
    };
  }
  if (!isObj(raw)) return null;
  const positions = Array.isArray(raw.positions) ? raw.positions.filter(isObj) : [];
  const activePositions = positions.filter(p => p.status === 'open' || p.status === 'attention');
  const attentionPositions = positions.filter(p => p.status === 'attention');
  const jobs = Array.isArray(raw.recentJobs) ? raw.recentJobs.filter(isObj) : [];
  const abnormalJobs = jobs.filter(j => j.status === 'attention' || j.status === 'failed');
  const closed = exDivClosedPnl(raw, null);
  const partial = activePositions.filter(p => p.mode === 'live' && numOrNull(p.realizedPnlUsd) !== null);
  const partialGross = partial.reduce((sum, p) => sum + numOrNull(p.realizedPnlUsd)!, 0);
  const events = Array.isArray(raw.events) ? raw.events.filter(isObj) : [];
  const upcomingEvents = events
    .filter(row => isObj(row.event) && row.event.enabled !== false)
    .slice(0, 5)
    .map(row => {
      const ev = row.event as Json;
      const pr = isObj(row.pricing) ? row.pricing : null;
      return {
        id: strOrNull(ev.id),
        name: cleanText(ev.name, 48),
        path: strOrNull(ev.path),
        exDate: strOrNull(ev.exDate),
        exemptionStatus: strOrNull(ev.exemptionStatus),
        netYieldLeg1Bp: pr && !(Array.isArray(pr.warnings) && pr.warnings.some(code =>
          code === 'quote_missing' || code === 'quote_stale' || code === 'funding_interval_unknown'))
          ? numOrNull(pr.netYieldLeg1Bp) : null,
        openPositionCount: numOrNull(row.openPositionCount) ?? 0,
      };
    });
  const reb = isObj(raw.koruRebalance) ? raw.koruRebalance : null;
  const rebCfg = reb && isObj(reb.config) ? reb.config : null;
  const rebSt = reb && isObj(reb.state) ? reb.state : null;
  const accounts = isObj(raw.accounts) ? raw.accounts : null;
  return {
    degradedReason: null,
    activeBinanceReady: accounts ? boolOrNull(accounts.activeBinanceReady) : null,
    activeHlReady: accounts ? boolOrNull(accounts.activeHlReady) : null,
    activePositionCount: activePositions.length,
    attentionCount: numOrNull(raw.attentionCount) ?? attentionPositions.length,
    busySymbolCount: Array.isArray(raw.busySymbols) ? raw.busySymbols.length : 0,
    lastRefreshError: faultText(raw.lastRefreshError),
    realizedPnlUsd: closed.grossPnlUsd,
    realizedBasis: 'closed_live_gross',
    feesUsd: closed.feesUsd,
    netPnlUsd: closed.netPnlUsd,
    shadowGrossUsd: closed.shadowPriced ? Math.round(closed.shadowGross * 100) / 100 : null,
    partialGrossUsd: partial.length ? Math.round(partialGross * 100) / 100 : null,
    attentionPositions: attentionPositions.slice(0, 5).map(p => ({
      eventName: cleanText(p.eventName, 48),
      path: strOrNull(p.path),
      mode: strOrNull(p.mode),
      leg1Symbol: strOrNull(p.leg1Symbol),
      leg2Symbol: strOrNull(p.leg2Symbol),
      attentionReason: cleanText(p.attentionReason, 120),
    })),
    abnormalJobCount: abnormalJobs.length,
    abnormalJobs: abnormalJobs.slice(0, 5).map(j => ({
      action: strOrNull(j.action),
      mode: strOrNull(j.mode),
      status: strOrNull(j.status),
      message: cleanText(j.message, 120),
    })),
    upcomingEvents,
    koruRebalance: reb ? {
      enabled: rebCfg ? boolOrNull(rebCfg.enabled) : null,
      lastAutoOutcome: rebSt ? strOrNull(rebSt.lastAutoOutcome) : null,
      lastAutoMessage: rebSt ? cleanText(rebSt.lastAutoMessage, 120) : null,
    } : null,
  };
}

function projectCapYt(raw: unknown): Record<string, unknown> | null {
  if (!isObj(raw)) return null;
  const assetStatus = isObj(raw.assetStatus) ? raw.assetStatus : null;
  const pos = isObj(raw.position) ? raw.position : null;
  const hedge = isObj(raw.hedge) ? raw.hedge : null;
  const market = isObj(raw.market) ? raw.market : null;
  const campaign = isObj(raw.campaign) ? raw.campaign : null;
  const storage = isObj(raw.storage) ? raw.storage : null;
  const sources = isObj(raw.sources) ? raw.sources : null;
  const wallets = Array.isArray(raw.wallets) ? raw.wallets.filter(isObj) : [];
  // Skip completely empty unconfigured state (0 wallets and 0 effective YT and 0 hedges and no storage error)
  const totalYt = numOrNull(pos?.totalEffectiveYt) ?? 0;
  const totalHedged = numOrNull(hedge?.totalHedgedCap) ?? 0;
  const storageErr = storage ? faultText(storage.error) : null;
  if (wallets.length === 0 && totalYt === 0 && totalHedged === 0 && !storageErr && assetStatus?.enabled === false) {
    return null;
  }
  const sourceErrors: string[] = [];
  if (sources) {
    for (const [k, v] of Object.entries(sources)) {
      if (isObj(v) && v.ok === false && strOrNull(v.error)) {
        sourceErrors.push(`${k}: ${cleanText(v.error, 80)}`);
      }
    }
  }
  return {
    stale: boolOrNull(raw.stale),
    walletCount: wallets.length,
    daysLeft: campaign ? numOrNull(campaign.daysLeft) : null,
    ytPriceUsd: market ? numOrNull(market.ytPriceUsd) : null,
    capPriceUsd: market ? numOrNull(market.capPriceUsd) : null,
    impliedApyPct: market ? numOrNull(market.impliedApyPct) : null,
    totalEffectiveYt: pos ? numOrNull(pos.totalEffectiveYt) : null,
    totalCostUsd: pos ? numOrNull(pos.totalCostUsd) : null,
    accruedCap: pos && pos.accruedCapComplete !== false ? numOrNull(pos.accruedCap) : null,
    expectedTotalCap: pos ? numOrNull(pos.expectedTotalCap) : null,
    netPnlUsd: pos ? numOrNull(pos.netPnlUsd) : null,
    roiPct: pos ? numOrNull(pos.roiPct) : null,
    hedge: hedge ? {
      totalHedgedCap: hedge.totalHedgedCapComplete === false ? null : numOrNull(hedge.totalHedgedCap),
      coverageAccruedPct: numOrNull(hedge.coverageAccruedPct),
      coverageExpectedPct: numOrNull(hedge.coverageExpectedPct),
      netUnhedgedCap: numOrNull(hedge.netUnhedgedCap),
      hedgedUnrealizedPnlUsd: numOrNull(hedge.hedgedUnrealizedPnlUsd),
    } : null,
    storageDegraded: storage ? boolOrNull(storage.degraded) : null,
    storageError: storageErr,
    sourceErrors: sourceErrors.slice(0, 5),
  };
}

function projectFundingArb(raw: unknown): Record<string, unknown> | null {
  if (!isObj(raw)) return null;
  const venues = Array.isArray(raw.venues) ? raw.venues.filter(isObj) : [];
  const onlineVenues = venues.filter(v => v.ok === true).length;
  const kpi = isObj(raw.kpi) ? raw.kpi : null;
  const rows = Array.isArray(raw.rows) ? raw.rows.filter(isObj) : [];
  return {
    capturedAt: numOrNull(raw.capturedAt),
    monitorSource: strOrNull(raw.monitorSource),
    onlineVenues,
    totalVenues: venues.length,
    multiVenueAssets: kpi ? numOrNull(kpi.multiVenueAssets) : null,
    totalCandidatePairs: kpi ? numOrNull(kpi.totalCandidatePairs) : null,
    highStabilityPairs: kpi ? numOrNull(kpi.highStabilityPairs) : null,
    strongGapPairs: kpi ? numOrNull(kpi.strongGapPairs) : null,
    bestNetAnn: kpi ? numOrNull(kpi.bestNetAnn) : null,
    bestPairLabel: kpi ? cleanText(kpi.bestPairLabel, 64) : null,
    watchlistCount: kpi ? numOrNull(kpi.watchlistCount) : (Array.isArray(raw.watchlist) ? raw.watchlist.length : 0),
    storageAvailable: boolOrNull(raw.storageAvailable),
    storageError: faultText(raw.storageError),
    topPairs: rows.slice(0, 5).map(r => {
      const cost = isObj(r.cost) ? r.cost : null;
      const econ = isObj(r.economics) ? r.economics : null;
      const econHours = econ ? numOrNull(econ.paybackHours) : null;
      const paybackDays = (cost ? numOrNull(cost.paybackDays) : null)
        ?? (econHours !== null ? Math.round((econHours / 24) * 100) / 100 : null);
      return {
        symbol: strOrNull(r.symbol),
        longVenue: strOrNull(r.longVenue),
        shortVenue: strOrNull(r.shortVenue),
        netAnn: numOrNull(r.netAnn),
        grade: isObj(r.stability) ? strOrNull(r.stability.grade) : null,
        paybackDays,
      };
    }),
  };
}

function projectTokenRegime(raw: unknown): Record<string, unknown> | null {
  if (!isObj(raw)) return null;
  const kpis = isObj(raw.kpis) ? raw.kpis : null;
  const watchlist = Array.isArray(raw.watchlist) ? raw.watchlist.filter(isObj) : [];
  const stageCounts: Record<string, number> = {};
  const topSignals: Record<string, unknown>[] = [];
  for (const w of watchlist) {
    const stage = strOrNull(w.regime) ?? 'unknown';
    stageCounts[stage] = (stageCounts[stage] ?? 0) + 1;
    if ((stage === 'distribution_warning' || stage === 'accumulation_squeeze' || stage === 'euphoria_top') && topSignals.length < 5) {
      topSignals.push({
        symbol: strOrNull(w.symbol),
        regime: stage,
        primaryEvidence: cleanText(w.primaryEvidence, 100),
        change24hPct: numOrNull(w.change24hPct),
        fundingAnnualizedPct: numOrNull(w.fundingAnnualizedPct),
        cexNetInflow24hUsd: numOrNull(w.cexNetInflow24hUsd),
      });
    }
  }
  return {
    samplingEnabled: boolOrNull(raw.samplingEnabled),
    storageAvailable: boolOrNull(raw.storageAvailable),
    storageError: faultText(raw.storageError),
    perpSourceMode: strOrNull(raw.perpSourceMode),
    radarCandidateCount: kpis ? numOrNull(kpis.radarCandidateCount) : null,
    watchedCount: kpis ? numOrNull(kpis.watchedCount) : watchlist.length,
    highRiskOrSqueezeCount: kpis ? numOrNull(kpis.highRiskOrSqueezeCount) : null,
    alerts24hCount: kpis ? numOrNull(kpis.alerts24hCount) : null,
    stageCounts,
    topSignals,
  };
}

function projectCrowdSec(raw: unknown): Record<string, unknown> | null {
  if (!isObj(raw)) return null;
  const state = strOrNull(raw.state);
  if (state === 'missing') return null;
  const nowMs = numOrNull(raw.now) ?? Date.now();
  const snap = isObj(raw.snapshot) ? raw.snapshot : null;
  const firewalls = snap && Array.isArray(snap.firewalls) ? snap.firewalls.filter(isObj) : [];
  const sumNums = (vals: (number | null)[]): number | null => {
    const ok = vals.filter((n): n is number => n !== null);
    return ok.length > 0 ? ok.reduce((a, b) => a + b, 0) : null;
  };
  const activeBans = sumNums(firewalls.flatMap(f =>
    Array.isArray(f.sources) ? f.sources.filter(isObj).map(s => numOrNull(s.active)) : [],
  ));
  const droppedPackets = sumNums(firewalls.flatMap(f =>
    Array.isArray(f.hours) ? f.hours.filter(isObj).map(h => numOrNull(h.packets)) : [],
  ));
  const droppedBytes = sumNums(firewalls.flatMap(f =>
    Array.isArray(f.hours) ? f.hours.filter(isObj).map(h => numOrNull(h.bytes)) : [],
  ));
  const firewallRunning = firewalls.length === 0
    ? null
    : firewalls.every(f => {
        const lp = numOrNull(f.lastPull);
        return lp !== null && nowMs - lp <= 180_000;
      });
  const activity = snap && isObj(snap.activity) ? snap.activity : null;
  return {
    state,
    sampledAt: snap ? numOrNull(snap.sampledAt) : null,
    firewallCount: firewalls.length,
    firewallRunning,
    activeBans,
    droppedPackets,
    droppedBytes,
    sshAlerts24h: snap ? numOrNull(snap.sshAlerts) : null,
    lastAlertAt: snap ? numOrNull(snap.lastAlert) : null,
    localBans: activity && Array.isArray(activity.bans) ? activity.bans.length : null,
    recentAlerts: activity && Array.isArray(activity.alerts) ? activity.alerts.length : null,
    ...(state === 'invalid' || state === 'error' ? { _degraded: true, error: `CrowdSec 统计文件状态异常（${state}）` } : {}),
  };
}

/** Builds DailyReportCollectors from live executor-side module handles. */
export function buildDailyReportCollectors(input: DailyReportWiringInput): DailyReportCollectors {
  const collectors: DailyReportCollectors = {
    system: {
      host: input.host,
      status: input.status,
      ...(input.problemLogs ? { problemLogs: input.problemLogs } : {}),
      ...(input.dependencyHistory ? { dependencyHistory: input.dependencyHistory } : {}),
    },
  };

  if (input.asset) {
    const asset = input.asset;
    collectors.asset = {
      state: () => asset.state(),
      ledger: () => asset.ledger(),
      dailyChanges: () => asset.dailyChanges(),
      ...(asset.dailyReportSnapshot ? { dailyReportSnapshot: () => asset.dailyReportSnapshot!() } : {}),
      positions: signal => asset.positions({ wait: true, waitMs: 4_500, signal }),
    };
  }

  if (input.oilState || input.hynixState || input.goldoilState || input.nativeState) {
    collectors.dualLeg = () => {
      const oil = projectDualLegState(safeCall(input.oilState), 'oil');
      const hynix = projectDualLegState(safeCall(input.hynixState), 'hynix');
      const goldoil = projectDualLegState(safeCall(input.goldoilState), 'goldoil');
      const pnl = projectOilPnl(safeCall(input.oilPnl));
      const rules = projectOilRules(safeCall(input.oilRules));
      const native = projectNativeState(safeCall(input.nativeState));
      if (!oil && !hynix && !goldoil && !native) return null;
      return { oil, hynix, goldoil, pnl, rules, native };
    };
  }

  if (input.options || input.optionsIv) {
    collectors.options = () => {
      const out: Record<string, unknown> = {};
      if (input.options) {
        if (input.options.running()) {
          // Options stateView (src/options/engine.ts:2356-2369) + AccountHealth (src/options/account.ts:81-88)
          const state = safeCall(() => input.options!.state());
          const perf = safeCall(() => input.options!.performance());
          const ai = safeCall(() => input.options!.ai());
          const tracked = isObj(state) && isObj(state.tracked) ? state.tracked : null;
          const trackedGroups = isObj(state) && Array.isArray(state.trackedGroups) ? state.trackedGroups : null;
          const health = isObj(state) && isObj(state.health) ? state.health : null;
          const reconciliation = isObj(state) && isObj(state.reconciliation) ? state.reconciliation : null;
          const market = isObj(state) && isObj(state.market) ? state.market : null;
          const positions = isObj(state) && isObj(state.positions) && Array.isArray(state.positions.rows) ? state.positions : null;
          out.bybit = {
            running: true,
            state: isObj(state) ? {
              busy: boolOrNull(state.busy),
              rfqActive: boolOrNull(state.rfqActive),
              tracked: tracked ? {
                active: trackedGroups ? trackedGroups.length > 0 : Boolean(tracked.groupId),
                mode: strOrNull(tracked.mode),
                legCount: Array.isArray(tracked.legs) ? tracked.legs.length : 0,
                groupCount: trackedGroups ? trackedGroups.length : (tracked.groupId ? 1 : 0),
                ...(trackedGroups ? {
                  groups: trackedGroups.filter(isObj).map(g => ({
                    groupId: strOrNull(g.groupId),
                    mode: strOrNull(g.mode),
                    legCount: Array.isArray(g.legs) ? g.legs.length : 0,
                  })),
                } : {}),
              } : null,
              positionCount: positions && Array.isArray(positions.rows) ? positions.rows.length : null,
              positionsAt: numOrNull(positions?.at),
              positionsError: faultText(state.positionsError),
              greeks: isObj(state.greeks) ? state.greeks : null,
              health: health ? {
                available: boolOrNull(health.available),
                message: cleanText(health.message),
                marginMode: strOrNull(health.marginMode),
                totalEquityUsd: numOrNull(health.totalEquityUsd),
                availableBalanceUsd: numOrNull(health.availableBalanceUsd),
                initialMarginRate: numOrNull(health.initialMarginRate),
                maintenanceMarginRate: numOrNull(health.maintenanceMarginRate),
                portfolioMarginMessage: cleanText(health.portfolioMarginMessage),
              } : null,
              reconciliation: reconciliation ? {
                error: faultText(reconciliation.error),
                lastSuccessAt: numOrNull(reconciliation.lastSuccessAt),
                pendingOrders: numOrNull(reconciliation.pendingOrders),
              } : null,
              market: market ? {
                stale: boolOrNull(market.stale),
                error: cleanText(market.error),
              } : null,
            } : null,
            performance: isObj(perf) ? {
              error: cleanText(perf.error),
              groupCount: Array.isArray(perf.groups) ? perf.groups.length : 0,
              unassignedCloses: Array.isArray(perf.unassignedCloses) ? perf.unassignedCloses.length : 0,
              ledgerCount: isObj(perf.ledger) ? numOrNull(perf.ledger.count) : null,
            } : null,
            ai: isObj(ai) ? {
              authOk: isObj(ai.auth) ? boolOrNull(ai.auth.ok) : null,
              latestAction: isObj(ai.latest) && isObj(ai.latest.proposal) && isObj(ai.latest.proposal.output)
                ? {
                    action: strOrNull(ai.latest.proposal.output.action),
                    title: cleanText(ai.latest.proposal.output.title, 100),
                    status: strOrNull(ai.latest.proposal.status),
                  }
                : null,
            } : null,
          };
        } else {
          out.bybit = { running: false, _degraded: true, note: '期权模块未启动（后台重试中）' };
        }
      }
      if (input.optionsIv) {
        // optionsIv.view() (src/options/iv-monitor.ts:578-603): { overview: { BTC, ETH }, detail: { ..., stale, errors }, alertsSummary }
        const btc = safeCall(() => input.optionsIv!.view('BTC', '90d'));
        const eth = safeCall(() => input.optionsIv!.view('ETH', '90d'));
        const projectIv = (raw: unknown, ccy: 'BTC' | 'ETH') => {
          if (!isObj(raw)) return null;
          const overview = isObj(raw.overview) && isObj(raw.overview[ccy]) ? raw.overview[ccy] as Json : null;
          const detail = isObj(raw.detail) ? raw.detail : null;
          const stats365 = detail && isObj(detail.stats) && isObj(detail.stats.d365) ? detail.stats.d365 : null;
          const staleDetail = detail ? boolOrNull(detail.stale) : null;
          const staleOverview = overview ? boolOrNull(overview.stale) : null;
          const stale = staleDetail === true || staleOverview === true
            ? true
            : (staleDetail === false || staleOverview === false ? false : null);
          return {
            overview,
            stale,
            staleSeconds: numOrNull(raw.staleSeconds),
            sourceAt: (detail ? numOrNull(detail.sourceAt) : null) ?? (overview ? numOrNull(overview.sourceAt) : null),
            receivedAt: (detail ? numOrNull(detail.receivedAt) : null) ?? (overview ? numOrNull(overview.receivedAt) : null),
            d365Complete: (overview ? boolOrNull(overview.d365Complete) : null) ?? (stats365 ? boolOrNull(stats365.complete) : null),
            dailyComplete: detail ? boolOrNull(detail.dailyComplete) : null,
            sampleDays365: stats365 ? numOrNull(stats365.sampleDays) : null,
            error: overview ? cleanText(overview.error) : null,
            errors: detail && Array.isArray(detail.errors) ? detail.errors.slice(0, 4).map(e => cleanText(e)).filter(Boolean) : [],
          };
        };
        const alertsSummary = isObj(btc) && isObj(btc.alertsSummary) ? {
          enabled: boolOrNull(btc.alertsSummary.enabled),
          recentCount: numOrNull(btc.alertsSummary.recentCount),
        } : null;
        out.deribitIv = {
          btc: projectIv(btc, 'BTC'),
          eth: projectIv(eth, 'ETH'),
          alertsSummary,
        };
      }
      return Object.keys(out).length ? out : null;
    };
  }

  if (input.crossEx) {
    collectors.crossEx = () => projectCrossEx(safeCall(() => input.crossEx!.state()));
  }

  if (input.exdivArb) {
    collectors.exdivArb = () => projectExDivArb(
      safeCall(() => input.exdivArb!.state()),
      safeCall(input.exdivArb!.degradedReason) ?? null,
    );
  }

  if (input.capYt) {
    collectors.capYt = () => projectCapYt(safeCall(() => input.capYt!.view()));
  }

  if (input.fundingArb) {
    collectors.fundingArb = () => projectFundingArb(safeCall(() => input.fundingArb!.state()));
  }

  if (input.tokenRegime) {
    collectors.tokenRegime = () => projectTokenRegime(safeCall(() => input.tokenRegime!.state()));
  }

  if (input.crowdsec) {
    collectors.crowdsec = async () => projectCrowdSec(await Promise.resolve(input.crowdsec!()));
  }

  if (input.dexForward) {
    const forward = input.dexForward;
    collectors.dex = async signal => {
      const read = async (path: string): Promise<{ status: number; body: unknown } | null> => {
        try {
          return await forward({ method: 'GET', path, query: [], noFetch: true }, signal);
        } catch {
          return null;
        }
      };
      const fast = await read('report-summary');
      // 真实的空列表是有效读数。空对象和错误封装不能被投影器转换成正常的零仓。
      const project = (state: unknown, live: unknown, scalp: unknown, arb: unknown, summary?: Json) => {
        const validRows = (value: unknown) => Array.isArray(value) && value.every(isObj);
        const result = {
          state: isObj(state) && validRows(state.rows) ? projectDexState(state) : null,
          live: isObj(live) && validRows(live.positions) ? projectDexLive(live) : null,
          scalp: isObj(scalp) && validRows(scalp.positions) ? projectDexScalp(scalp) : null,
          arb: isObj(arb) && ('candidates' in arb ? validRows(arb.candidates)
            : isObj(arb.summary) && Number.isFinite(arb.summary.openPositions) && Number.isFinite(arb.candidateCount))
            ? projectDexArb(arb) : null,
        };
        if (!Object.values(result).some(Boolean)) throw new Error('DEX 摘要缺少有效数据');
        // Even non-empty arrays and old fault text can be stale when a reader has failed.
        // Keep valid sibling views while withholding the explicitly degraded view in full.
        const failed = (v: unknown) => isObj(v) && (v._degraded === true || v.available === false || !!strOrNull(v.error));
        if (![summary, state, live, scalp, arb].some(failed)) return result;
        return {
          _degraded: true,
          state: failed(summary) || failed(state) ? null : result.state,
          live: failed(summary) || failed(live) ? null : result.live,
          scalp: failed(summary) || failed(scalp) ? null : result.scalp,
          arb: failed(summary) || failed(arb) ? null : result.arb,
        };
      };
      if (fast && fast.status === 200 && isObj(fast.body)) {
        const body = fast.body;
        return project(body.state, body.live, body.scalp, body.arb, body);
      }
      // Backward compatibility when executor talks to an older DEX process without GET report-summary (404).
      // If fast failed (null / timeout / 5xx), do not fall through to 4 heavier IPC calls.
      if (!fast || fast.status !== 404) throw new Error('DEX 摘要读取失败');
      const readOk = async (path: string) => {
        const reply = await read(path);
        return reply && reply.status === 200 ? reply.body : null;
      };
      const [stateRaw, liveRaw, scalpRaw, arbRaw] = await Promise.all([
        readOk('state'),
        readOk('live'),
        readOk('scalp'),
        readOk('arb'),
      ]);
      return project(stateRaw, liveRaw, scalpRaw, arbRaw);
    };
  }

  if (input.mev) {
    collectors.mev = () => {
      const state = safeCall(() => input.mev!.state());
      if (!isObj(state)) return null;
      // Unconfigured MEV manager returns { setup } without engine fields (`mode`).
      if (typeof state.mode !== 'string') return null;
      const today = isObj(state.today) ? state.today : null;
      return {
        mode: state.mode,
        live: state.mode === 'live',
        haltReason: faultText(state.haltReason),
        fault: faultText(state.fault),
        lagging: boolOrNull(state.lagging),
        rpcError: faultText(state.rpcError),
        consecutiveReverts: numOrNull(state.consecutiveReverts),
        today: today ? {
          gasSpentEth: numOrNull(today.gasSpentEth),
          reservedEth: numOrNull(today.reservedEth),
          budgetEth: numOrNull(today.budgetEth),
          success: numOrNull(today.success),
          reverted: numOrNull(today.reverted),
          profits: Array.isArray(today.profits) ? today.profits.filter(isObj).slice(0, 6).map(p => ({
            symbol: strOrNull(p.symbol),
            amount: p.amount ?? null,
            usd: numOrNull(p.usd),
          })) : [],
        } : null,
        totals: isObj(state.totals) ? state.totals : null,
      };
    };
  }

  if (input.apyx) {
    collectors.apyx = () => {
      const view = safeCall(() => input.apyx!.view());
      const exec = safeCall(input.apyx!.execState);
      const flash = safeCall(input.apyx!.flashLoopState);
      if (!view && !exec && !flash) return null;
      const ratios = isObj(view) && isObj(view.ratios) ? view.ratios : null;
      const protocol = isObj(view) && isObj(view.protocol) ? view.protocol : null;
      const sources = isObj(view) && isObj(view.sources) ? view.sources : null;
      const flashAnchor = isObj(flash) && isObj(flash.anchor) ? flash.anchor : null;
      return {
        monitor: isObj(view) ? {
          stale: boolOrNull(view.stale),
          sources: sources ? {
            rpcError: isObj(sources.rpc) ? cleanText(sources.rpc.error) : null,
            morphoError: isObj(sources.morpho) ? cleanText(sources.morpho.error) : null,
            strcError: isObj(sources.strc) ? cleanText(sources.strc.error) : null,
          } : null,
          ratios: ratios ? {
            apxToCr: numOrNull(ratios.apxToCr),
            apxToCrDiscountPct: numOrNull(ratios.apxToCrDiscountPct),
            zone: strOrNull(ratios.zone),
            apxToEstimatedCr: numOrNull(ratios.apxToEstimatedCr),
            apyToOfficialNavDiscountPct: numOrNull(ratios.apyToOfficialNavDiscountPct),
            reversionToMedianPct: numOrNull(ratios.reversionToMedianPct),
          } : null,
          protocol: protocol ? {
            cappedCr: numOrNull(protocol.cappedCr),
            estimatedLiveCr: numOrNull(protocol.estimatedLiveCr),
          } : null,
        } : null,
        exec: isObj(exec) ? {
          available: boolOrNull(exec.available),
          mode: strOrNull(exec.mode),
          status: strOrNull(exec.status),
          haltReason: faultText(exec.haltReason),
          blockReason: faultText(exec.blockReason),
          liveReady: boolOrNull(exec.liveReady),
          liveBlockersCount: Array.isArray(exec.liveBlockers) ? exec.liveBlockers.length : 0,
          summary: isObj(exec.summary) ? exec.summary : null,
        } : null,
        flashLoop: isObj(flash) ? {
          status: strOrNull(flash.status),
          mode: strOrNull(flash.mode),
          haltReason: faultText(flash.haltReason),
          lastError: faultText(flash.lastError),
          activePositionCount: Array.isArray(flash.activePositions) ? flash.activePositions.length : 0,
          anchor: flashAnchor ? {
            effectiveAnchorCr: numOrNull(flashAnchor.effectiveAnchorCr),
            discountPct: numOrNull(flashAnchor.discountPct),
            projectedLtvPct: numOrNull(flashAnchor.projectedLtvPct),
            oracleSkewDetected: boolOrNull(flashAnchor.oracleSkewDetected),
          } : null,
          stats: isObj(flash.stats) ? flash.stats : null,
        } : null,
      };
    };
  }

  if (input.fundingbook) {
    collectors.fundingbook = () => {
      // FundingBook StateView (src/fundingbook/views.ts:37-70): RoundView uses expectedApr/stepCount/bases, BookView uses equity/initialCapital/funding/fees/realized/accounts[].positions
      const state = safeCall(() => input.fundingbook!.state());
      if (!isObj(state)) return null;
      const settings = isObj(state.settings) ? state.settings : null;
      if (settings && settings.enabled === false) return null;
      const round = isObj(state.round) ? state.round : null;
      const book = isObj(state.book) ? state.book : null;
      const bookAccounts = book && Array.isArray(book.accounts) ? book.accounts.filter(isObj) : [];
      const positionCount = bookAccounts.reduce((sum, acct) => sum + (Array.isArray(acct.positions) ? acct.positions.length : 0), 0);
      return {
        running: boolOrNull(state.running),
        enabled: settings ? boolOrNull(settings.enabled) : null,
        solving: boolOrNull(state.solving),
        roundError: faultText(state.roundError),
        lastRoundAt: numOrNull(state.lastRoundAt),
        round: round ? {
          at: numOrNull(round.at),
          capital: numOrNull(round.capital),
          gross: numOrNull(round.gross),
          stepCount: numOrNull(round.stepCount),
          expectedApr: numOrNull(round.expectedApr),
          optimisticApr: numOrNull(round.optimisticApr),
          baseCount: Array.isArray(round.bases) ? round.bases.length : 0,
          applied: boolOrNull(round.applied),
        } : null,
        book: book ? {
          initialCapital: numOrNull(book.initialCapital),
          equity: numOrNull(book.equity),
          funding: numOrNull(book.funding),
          fees: numOrNull(book.fees),
          realized: numOrNull(book.realized),
          accountCount: bookAccounts.length,
          positionCount,
        } : null,
      };
    };
  }

  if (input.monitor || input.varScreener) {
    collectors.market = async signal => {
      const out: Record<string, unknown> = {};
      if (input.monitor) {
        const rawMonitorStatus = safeCall(() => input.monitor!.status());
        const rawPerpSummary = safeCall(input.monitor.perpetualSummary);
        const perpStatusRaw = isObj(rawMonitorStatus) ? rawMonitorStatus.perpetual : null;
        const { statusCompact, summaryProjected } = projectPerpetualMonitor(
          rawPerpSummary ?? (isObj(perpStatusRaw) ? perpStatusRaw.summary : null),
          perpStatusRaw,
        );
        out.monitorStatus = isObj(rawMonitorStatus) && statusCompact
          ? { ...rawMonitorStatus, perpetual: statusCompact }
          : rawMonitorStatus;
        out.perpetualSummary = summaryProjected;
        const chainArb = safeCall(input.monitor.chainArbBackground);
        if (isObj(chainArb)) {
          const settings = isObj(chainArb.settings) ? chainArb.settings : null;
          const results = isObj(chainArb.results) ? chainArb.results : null;
          const rows: Record<string, unknown>[] = [];
          let venueCount = 0;
          if (results) {
            for (const [venue, snap] of Object.entries(results)) {
              if (!isObj(snap)) continue;
              venueCount += 1;
              if (Array.isArray(snap.rows)) {
                for (const row of snap.rows) {
                  if (!isObj(row)) continue;
                  rows.push({
                    venue,
                    symbol: strOrNull(row.symbol),
                    netBps: numOrNull(row.netBps),
                    phase: strOrNull(snap.phase),
                  });
                }
              }
            }
          }
          rows.sort((a, b) => (numOrNull(b.netBps) ?? -Infinity) - (numOrNull(a.netBps) ?? -Infinity));
          out.chainArb = {
            enabled: settings ? boolOrNull(settings.enabled) : null,
            error: cleanText(chainArb.error),
            venueCount,
            opportunityCount: rows.length,
            top: rows.slice(0, 4),
          };
        }
      }
      if (input.varScreener) {
        try {
          const vs = await input.varScreener(signal);
          out.varScreener = projectVarScreener(vs);
        } catch { /* non-fatal */ }
      }
      return Object.keys(out).length ? out : null;
    };
  }

  if (input.newsFlash) {
    collectors.news = () => input.newsFlash!();
  }

  return collectors;
}
