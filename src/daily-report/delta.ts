// Deterministic multi-day metrics snapshot extraction, delta computation, and anti-nagging issue tracking
// for the concise incremental daily AI report (docs/daily-report.md).
// All inputs are already sanitized/redacted by collectDailyReportContext; this module performs zero I/O.
import type { CollectedDailyContext } from './collector.ts';
import {
  chinaDueAt,
  dateDiffDays,
  isValidCalendarDate,
  shiftChinaDate,
  type DailyReportIvQuality,
  type DailyReportMemory,
  type DailyReportMemoryDay,
  type DailyReportMetricsSnapshot,
  type DailyReportPriority,
  type DailyReportRecord,
  type DailyReportTrackedItem,
} from './schema.ts';

type Json = Record<string, unknown>;
const isObj = (value: unknown): value is Json => value !== null && typeof value === 'object' && !Array.isArray(value);
const num = (value: unknown): number | null => {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.trim()) {
    const parsed = Number(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return null;
};
const str = (value: unknown): string | null => (typeof value === 'string' && value.trim() ? value.trim() : null);
const round = (value: number | null, digits = 2): number | null => {
  if (value === null || !Number.isFinite(value)) return null;
  const f = 10 ** digits;
  return Math.round(value * f) / f;
};
const clip = (text: string, maxLen: number): string => {
  const s = text.replace(/\s+/g, ' ').trim();
  return s.length > maxLen ? `${s.slice(0, maxLen - 1)}…` : s;
};

const SEVERITY_RANK: Record<DailyReportPriority, number> = { high: 3, medium: 2, low: 1 };
const ACTION_COOLDOWN_DAYS = 3;
const MAX_TRACKED_ITEMS = 16;

export interface CurrentDetectedIssue {
  key: string;
  title: string;
  severity: DailyReportPriority;
  metric?: string;
  magnitude?: number;
}

export interface MetricDeltaItem {
  label: string;
  detail: string;
  significant: boolean;
}

export interface DailyDeltaReport {
  reportDate: string;
  baselineDate: string | null;
  currentSnapshot: DailyReportMetricsSnapshot;
  metricChanges: MetricDeltaItem[];
  comparisonNotes: string[];
  opportunitySignals: string[];
  limitedSignals: string[];
  newIssues: CurrentDetectedIssue[];
  worsenedIssues: { issue: CurrentDetectedIssue; prevDaysOpen: number; reason: string }[];
  resolvedIssues: { key: string; title: string; daysOpen: number; confirmedDays: number }[];
  unconfirmedIssues: { key: string; title: string; lastSeenDate: string }[];
  ongoingStableIssues: { issue: CurrentDetectedIssue; daysOpen: number; remindCount: number; firstSeenDate: string }[];
  recentActionReminders: { key: string; title: string; daysOpen: number; remindCount: number; lastSeenDate: string; inCooldown: boolean }[];
  isQuietDayHint: boolean;
}

const DEFAULT_IV_STALE_MS = 180_000;
const IV_CLOCK_SKEW_MS = 60_000;

/** Strictly assesses one currency's Deribit IV 365D completeness and freshness without borrowing sibling state (#230). */
function assessIvCurrency(
  ccyRaw: unknown,
  collectedAt: number,
): { dvol: number | null; pct365: number | null; quality: DailyReportIvQuality | null } {
  if (!isObj(ccyRaw)) return { dvol: null, pct365: null, quality: null };
  const ov = isObj(ccyRaw.overview) ? ccyRaw.overview : (isObj(ccyRaw.current) ? ccyRaw.current : null);
  const dvol = ov ? round(num(ov.dvol), 2) : null;
  const pct365 = ov ? round(num(ov.percentile365d), 1) : null;
  const staleTop = typeof ccyRaw.stale === 'boolean' ? ccyRaw.stale : null;
  const staleOv = typeof ov?.stale === 'boolean' ? ov.stale : null;
  const stale = staleTop === true || staleOv === true
    ? true
    : (staleTop === false || staleOv === false ? false : null);
  const staleSeconds = num(ccyRaw.staleSeconds);
  const maxAgeMs = staleSeconds !== null && staleSeconds > 0 ? staleSeconds * 1000 : DEFAULT_IV_STALE_MS;
  const receivedAt = num(ccyRaw.receivedAt) ?? (ov ? num(ov.receivedAt) : null);
  const sourceAt = num(ccyRaw.sourceAt) ?? (ov ? num(ov.sourceAt) : null);
  const d365Top = typeof ccyRaw.d365Complete === 'boolean' ? ccyRaw.d365Complete : null;
  const d365Ov = typeof ov?.d365Complete === 'boolean' ? ov.d365Complete : null;
  const d365Raw = d365Top === false || d365Ov === false
    ? false
    : (d365Top === true || d365Ov === true ? true : null);
  const dailyComplete = typeof ccyRaw.dailyComplete === 'boolean' ? ccyRaw.dailyComplete : null;
  const d365Complete = d365Raw === false || dailyComplete === false ? false : d365Raw;
  const sampleDays365 = num(ccyRaw.sampleDays365);

  const isTsFresh = (ts: number): boolean => ts > 0 && ts <= collectedAt + IV_CLOCK_SKEW_MS && collectedAt - ts <= maxAgeMs;
  const hasAnyTs = receivedAt !== null || sourceAt !== null;
  const allPresentTsFresh = hasAnyTs
    && (receivedAt === null || isTsFresh(receivedAt))
    && (sourceAt === null || isTsFresh(sourceAt));
  const isFresh = stale === false && allPresentTsFresh;
  const isComplete365 = d365Complete === true && dailyComplete !== false;

  const reasons: string[] = [];
  if (stale === true || (hasAnyTs && !allPresentTsFresh)) {
    reasons.push('行情缓存已过期');
  } else if (stale === null || !hasAnyTs) {
    reasons.push('缺少有效时效证据');
  }
  if (d365Complete === false || dailyComplete === false) {
    reasons.push(sampleDays365 !== null ? `365D 历史样本不足（仅 ${Math.floor(sampleDays365)} 天）` : '365D 历史样本不完整');
  } else if (d365Complete === null) {
    reasons.push('缺少 365D 完整性证据');
  }

  const validForExtreme365 = dvol !== null && pct365 !== null && isFresh && isComplete365;
  return {
    dvol,
    pct365,
    quality: {
      d365Complete,
      sampleDays365,
      sourceAt,
      receivedAt,
      stale,
      validForExtreme365,
      invalidReason: reasons.length ? reasons.join('且') : null,
    },
  };
}

function isIvExplicitlyStale(quality: DailyReportIvQuality | null | undefined): boolean {
  if (!quality) return false;
  if (quality.stale === true) return true;
  return Boolean(quality.invalidReason && quality.invalidReason.includes('行情缓存已过期'));
}

function sumFinite(values: readonly (number | null)[]): number | null {
  let hasAny = false;
  let total = 0;
  for (const v of values) {
    if (v !== null && Number.isFinite(v)) {
      hasAny = true;
      total += v;
    }
  }
  return hasAny ? round(total, 2) : null;
}

/** Deterministically extracts a compact numeric baseline from already-redacted collected context. */
export function extractMetricsSnapshot(collected: CollectedDailyContext): DailyReportMetricsSnapshot {
  const snapshot: DailyReportMetricsSnapshot = {
    reportDate: collected.facts.reportDate,
  };

  const nw = collected.facts.netWorth;
  if (nw.status === 'ok') {
    snapshot.netWorth = {
      snapshotDate: nw.snapshotDate,
      adjustedUsd: round(nw.adjustedUsd, 2),
      liveAdjustedUsd: round(nw.liveAdjustedUsd, 2),
      dailyChangeUsd: round(nw.dailyChangeUsd, 2),
      dailyChangePct: round(nw.dailyChangePct, 2),
      heldUsd: round(nw.heldUsd, 2),
      withdrawnUsd: round(nw.withdrawnUsd, 2),
      knownPositionChangeUsd: round(nw.knownPositionChangeUsd, 2),
      unexplainedUsd: round(nw.unexplainedUsd, 2),
    };
  }

  const pos = collected.payload.assetPositions;
  if (isObj(pos)) {
    const hedged = Array.isArray(pos.crossVenueHedged) ? pos.crossVenueHedged.length : 0;
    snapshot.positions = {
      totalPositions: num(pos.totalPositions) ?? 0,
      hedgedAssetsCount: hedged,
      staleOrErrorScopes: num(pos.staleOrErrorScopes) ?? 0,
    };
  }

  snapshot.system = {
    enabledSources: collected.facts.moduleCounts.enabled,
    degradedSources: collected.facts.moduleCounts.degraded + collected.facts.moduleCounts.unavailable,
    problemLogCount24h: collected.facts.problemLogCount24h,
    openDependencyIncidents: collected.facts.dependencyIncidentsOpen,
  };

  const strategies = collected.payload.strategies;

  const dualLeg = isObj(strategies.dualLeg) ? strategies.dualLeg : null;
  if (dualLeg) {
    const oil = isObj(dualLeg.oil) ? dualLeg.oil : null;
    const oilPos = oil && isObj(oil.positions) ? oil.positions : null;
    const rules = isObj(dualLeg.rules) ? dualLeg.rules : null;
    const pnl = isObj(dualLeg.pnl) && dualLeg.pnl.available !== false ? dualLeg.pnl : null;
    const pnlTotals = pnl && isObj(pnl.totals) ? pnl.totals : null;
    const oilRealized = pnlTotals ? num(pnlTotals.realized) : null;
    const oilFunding = pnlTotals ? num(pnlTotals.funding) : null;
    const oilFee = pnlTotals ? num(pnlTotals.fee) : null;
    const oilPnlNetUsd = pnlTotals
      ? (num(pnlTotals.net) ?? (oilRealized !== null && oilFunding !== null && oilFee !== null ? round(oilRealized + oilFunding + oilFee, 2) : null))
      : null;
    const oilPnlRange = pnl ? str(pnl.range) : null;
    const oilPnlCurrency = pnl ? str(pnl.currency) : null;
    const oilPnlWindowStart = pnl ? num(pnl.start) : null;
    const oilPnlWindowEnd = pnl ? num(pnl.now) : null;
    const oilLedgerCoveredUntil = pnl ? num(pnl.ledgerCoveredUntil) : null;
    const oilLedgerComplete = pnl ? pnl.ledgerComplete !== false : false;
    const oilPnlCursorAt = pnl && pnlTotals && oilLedgerComplete
      ? (oilPnlWindowEnd !== null && oilLedgerCoveredUntil !== null
          ? Math.min(oilPnlWindowEnd, oilLedgerCoveredUntil)
          : (oilLedgerCoveredUntil ?? oilPnlWindowEnd))
      : null;

    const hynix = isObj(dualLeg.hynix) ? dualLeg.hynix : null;
    const hynixPos = hynix && isObj(hynix.positions) ? hynix.positions : null;
    const hynixBal = hynix && isObj(hynix.balance) ? hynix.balance : null;
    const hynixVenues = hynixBal && Array.isArray(hynixBal.venues) ? hynixBal.venues.filter(isObj) : null;
    const hynixUnpairedVenues = hynixVenues ? hynixVenues.filter(v => str(v.status) === 'unpaired').length : null;

    const goldoil = isObj(dualLeg.goldoil) ? dualLeg.goldoil : null;
    const goldoilPos = goldoil && isObj(goldoil.positions) ? goldoil.positions : null;

    const native = isObj(dualLeg.native) ? dualLeg.native : null;
    const nativePf = native && isObj(native.portfolio) ? native.portfolio : null;
    const nativePairs = nativePf && Array.isArray(nativePf.pairs) ? nativePf.pairs.filter(isObj) : null;
    const nativePairCount = nativePf ? num(nativePf.pairCount) : null;
    let nativeUnrealizedPnlUsd: number | null = null;
    if (nativePf && nativePf.complete !== false) {
      if (Object.hasOwn(nativePf, 'totalUnrealizedPnlUsd')) {
        nativeUnrealizedPnlUsd = round(num(nativePf.totalUnrealizedPnlUsd), 2);
      } else if (nativePairs !== null) {
        if (nativePairs.length === 0) {
          if (nativePf.complete === true && (nativePairCount === null || nativePairCount === 0)) {
            nativeUnrealizedPnlUsd = 0;
          }
        } else if (nativePairCount === null || nativePairs.length >= nativePairCount) {
          const vals = nativePairs.map(p => num(p.unrealizedPnl));
          if (vals.every((v): v is number => v !== null)) {
            nativeUnrealizedPnlUsd = round(vals.reduce((a, b) => a + b, 0), 2);
          }
        }
      }
    }

    snapshot.dualLeg = {
      oilHeldCount: oilPos ? num(oilPos.heldCount) : null,
      oilReviewRules: rules ? num(rules.reviewCount) : null,
      oilBlockedRules: rules ? num(rules.blockedCount) : null,
      oilPnlNetUsd: round(oilPnlNetUsd, 2),
      ...(oilPnlRange !== null ? { oilPnlRange } : {}),
      ...(oilPnlCurrency !== null ? { oilPnlCurrency } : {}),
      ...(oilPnlWindowStart !== null ? { oilPnlWindowStart } : {}),
      ...(oilPnlWindowEnd !== null ? { oilPnlWindowEnd } : {}),
      ...(oilPnlCursorAt !== null ? { oilPnlCursorAt } : {}),
      hynixHeldCount: hynixPos ? num(hynixPos.heldCount) : null,
      hynixUnpairedVenues,
      goldoilHeldCount: goldoilPos ? num(goldoilPos.heldCount) : null,
      nativePairCount: nativePf ? num(nativePf.pairCount) : null,
      nativeUnmatchedCount: nativePf ? num(nativePf.unmatchedCount) : null,
      nativeReviewRules: native ? num(native.reviewRuleCount) : null,
      nativeUnrealizedPnlUsd,
    };
  }

  const options = isObj(strategies.options) ? strategies.options : null;
  if (options) {
    const bybit = isObj(options.bybit) ? options.bybit : null;
    const bybitState = bybit && isObj(bybit.state) ? bybit.state : null;
    const health = bybitState && isObj(bybitState.health) ? bybitState.health : null;
    const greeksRaw = bybitState && isObj(bybitState.greeks) ? bybitState.greeks : null;
    // Live Bybit greeks use { status, totals: { delta, gamma, vega, theta } }; tests may stub top-level keys.
    const greeks = greeksRaw && isObj(greeksRaw.totals) ? greeksRaw.totals : greeksRaw;
    const iv = isObj(options.deribitIv) ? options.deribitIv : null;
    const btcIv = assessIvCurrency(iv?.btc, collected.facts.collectedAt);
    const ethIv = assessIvCurrency(iv?.eth, collected.facts.collectedAt);
    snapshot.options = {
      positionCount: bybitState ? num(bybitState.positionCount) : (bybit ? num(bybit.positionCount) : null),
      totalEquityUsd: health ? round(num(health.totalEquityUsd), 2) : null,
      maintMarginRate: health ? round(num(health.maintenanceMarginRate), 4) : null,
      delta: greeks ? round(num(greeks.delta), 4) : null,
      gamma: greeks ? round(num(greeks.gamma), 4) : null,
      vega: greeks ? round(num(greeks.vega), 2) : null,
      theta: greeks ? round(num(greeks.theta), 2) : null,
      btcDvol: btcIv.dvol,
      btcIvPct365: btcIv.pct365,
      ...(btcIv.quality ? { btcIvQuality: btcIv.quality } : {}),
      ethDvol: ethIv.dvol,
      ethIvPct365: ethIv.pct365,
      ...(ethIv.quality ? { ethIvQuality: ethIv.quality } : {}),
    };
  }

  const dex = isObj(strategies.dex) ? strategies.dex : null;
  if (dex) {
    const state = isObj(dex.state) ? dex.state : null;
    const live = isObj(dex.live) ? dex.live : null;
    const liveTotals = live && isObj(live.totals) ? live.totals : null;
    const scalp = isObj(dex.scalp) ? dex.scalp : null;
    const scalpTotals = scalp && isObj(scalp.totals) ? scalp.totals : null;
    const scalpStats = scalp && isObj(scalp.stats) ? scalp.stats : null;
    const arb = isObj(dex.arb) ? dex.arb : null;
    snapshot.dex = {
      livePositionCount: live ? num(live.positionCount) : null,
      liveTodayNetUsd: live ? round(num(live.todayNetUsd), 2) : null,
      liveTotalNetUsd: liveTotals ? round(num(liveTotals.netUsd), 2) : null,
      scalpPositionCount: scalp ? num(scalp.positionCount) : null,
      scalpTodayNetUsd: scalp ? round(num(scalp.todayNetUsd), 2) : null,
      scalpTotalNetUsd: scalpTotals ? round(num(scalpTotals.netUsd), 2) : null,
      scalpFillRate: scalpStats ? round(num(scalpStats.fillRate), 4) : null,
      scalpSlippageBps: scalpStats ? round(num(scalpStats.slippageMeanBps), 2) : null,
      arbActiveCount: arb ? num(arb.activeCount) : null,
      orphanCount: state ? num(state.orphanCount) : null,
    };
  }

  const mev = isObj(strategies.mev) ? strategies.mev : null;
  if (mev) {
    const today = isObj(mev.today) ? mev.today : null;
    const profits = today && Array.isArray(today.profits) ? today.profits.filter(isObj) : null;
    const todayProfitUsd = profits
      ? (profits.length > 0 ? sumFinite(profits.map(p => num(p.usd))) : 0)
      : null;
    snapshot.mev = {
      mode: str(mev.mode),
      todaySuccess: today ? num(today.success) : null,
      todayReverted: today ? num(today.reverted) : null,
      todayProfitUsd,
      todayGasEth: today ? round(num(today.gasSpentEth), 5) : null,
    };
  }

  const apyx = isObj(strategies.apyx) ? strategies.apyx : null;
  if (apyx) {
    const monitor = isObj(apyx.monitor) ? apyx.monitor : null;
    const ratios = monitor && isObj(monitor.ratios) ? monitor.ratios : null;
    const protocol = monitor && isObj(monitor.protocol) ? monitor.protocol : null;
    const exec = isObj(apyx.exec) ? apyx.exec : null;
    const execSummary = exec && isObj(exec.summary) ? exec.summary : null;
    const flash = isObj(apyx.flashLoop) ? apyx.flashLoop : null;
    const anchor = flash && isObj(flash.anchor) ? flash.anchor : null;
    snapshot.apyx = {
      apxToCrDiscountPct: ratios ? round(num(ratios.apxToCrDiscountPct), 3) : null,
      zone: ratios ? str(ratios.zone) : null,
      cappedCr: protocol ? round(num(protocol.cappedCr), 4) : null,
      estimatedLiveCr: protocol ? round(num(protocol.estimatedLiveCr), 4) : null,
      execOpenPositions: execSummary ? num(execSummary.openPositionCount) : null,
      execTodayPnlUsd: execSummary ? round(num(execSummary.todayRealizedPnlUsd), 2) : null,
      flashActivePositions: flash ? num(flash.activePositionCount) : null,
      flashProjectedLtvPct: anchor ? round(num(anchor.projectedLtvPct), 2) : null,
    };
  }

  const fb = isObj(strategies.fundingbook) ? strategies.fundingbook : null;
  if (fb) {
    const book = isObj(fb.book) ? fb.book : null;
    const roundObj = isObj(fb.round) ? fb.round : null;
    snapshot.fundingbook = {
      equity: book ? round(num(book.equity), 2) : null,
      funding: book ? round(num(book.funding), 2) : null,
      fees: book ? round(num(book.fees), 2) : null,
      positionCount: book ? num(book.positionCount) : null,
      expectedApr: roundObj ? round(num(roundObj.expectedApr), 4) : null,
    };
  }

  const market = collected.payload.marketOpportunities;
  if (isObj(market)) {
    const vs = isObj(market.varScreener) ? market.varScreener : null;
    const topItems = vs && Array.isArray(vs.topItems) ? vs.topItems.filter(isObj) : [];
    let varTopFundingGapApr: number | null = null;
    let varTopSymbol: string | null = null;
    for (const item of topItems) {
      const gap = num(item.maxFundingGapAnnualized);
      if (gap !== null && (varTopFundingGapApr === null || gap > varTopFundingGapApr)) {
        varTopFundingGapApr = round(gap, 4);
        varTopSymbol = str(item.symbol);
      }
    }
    const chainArb = isObj(market.chainArb) ? market.chainArb : null;
    const topArb = chainArb && Array.isArray(chainArb.top) && isObj(chainArb.top[0]) ? chainArb.top[0] : null;
    snapshot.market = {
      varTopFundingGapApr,
      varTopSymbol,
      chainArbTopNetBps: topArb ? round(num(topArb.netBps), 1) : null,
      chainArbTopSymbol: topArb ? str(topArb.symbol) : null,
    };
  }

  const crossEx = isObj(strategies.crossEx) ? strategies.crossEx : null;
  if (crossEx) {
    snapshot.crossEx = {
      configured: crossEx.configured === true,
      status: str(crossEx.status),
      residualShares: round(num(crossEx.residualShares), 4),
      pendingConflict: typeof crossEx.pendingConflict === 'boolean' ? crossEx.pendingConflict : null,
      ...(typeof crossEx.iocConflict === 'boolean' ? { iocConflict: crossEx.iocConflict } : {}),
      ledgerBlocked: typeof crossEx.ledgerBlocked === 'boolean' ? crossEx.ledgerBlocked : null,
    };
  }

  const exdivArb = isObj(strategies.exdivArb) ? strategies.exdivArb : null;
  if (exdivArb) {
    snapshot.exdivArb = {
      activePositions: num(exdivArb.activePositionCount),
      attentionCount: num(exdivArb.attentionCount),
      realizedPnlUsd: round(num(exdivArb.realizedPnlUsd), 2),
      ...(exdivArb.realizedBasis === 'closed_live_gross' ? { realizedBasis: 'closed_live_gross' as const } : {}),
      estimatedPnlUsd: round(num(exdivArb.estimatedPnlUsd), 2),
    };
  }

  const capYt = isObj(strategies.capYt) ? strategies.capYt : null;
  if (capYt) {
    const hedge = isObj(capYt.hedge) ? capYt.hedge : null;
    snapshot.capYt = {
      effectiveYt: round(num(capYt.totalEffectiveYt), 2),
      accruedCap: round(num(capYt.accruedCap), 2),
      coverageAccruedPct: hedge ? round(num(hedge.coverageAccruedPct), 1) : null,
      netPnlUsd: round(num(capYt.netPnlUsd), 2),
      roiPct: round(num(capYt.roiPct), 2),
    };
  }

  const fundingArb = isObj(strategies.fundingArb) ? strategies.fundingArb : null;
  if (fundingArb) {
    snapshot.fundingArb = {
      multiVenueAssets: num(fundingArb.multiVenueAssets),
      highStabilityPairs: num(fundingArb.highStabilityPairs),
      strongGapPairs: num(fundingArb.strongGapPairs),
      bestNetAnn: round(num(fundingArb.bestNetAnn), 4),
    };
  }

  const tokenRegime = isObj(strategies.tokenRegime) ? strategies.tokenRegime : null;
  if (tokenRegime) {
    snapshot.tokenRegime = {
      radarCandidates: num(tokenRegime.radarCandidateCount),
      watchedCount: num(tokenRegime.watchedCount),
      highRiskOrSqueezeCount: num(tokenRegime.highRiskOrSqueezeCount),
      alerts24hCount: num(tokenRegime.alerts24hCount),
    };
  }

  const crowdsec = isObj(strategies.crowdsec) ? strategies.crowdsec : null;
  if (crowdsec) {
    snapshot.crowdsec = {
      state: str(crowdsec.state),
      activeBans: num(crowdsec.activeBans),
      sshAlerts24h: num(crowdsec.sshAlerts24h),
      droppedPackets: num(crowdsec.droppedPackets),
    };
  }

  return snapshot;
}

/** Deterministically detects active operational or trading faults from collected snapshots (ignoring benign/disabled configs). */
export function extractCurrentIssues(collected: CollectedDailyContext): CurrentDetectedIssue[] {
  return scanIssues(collected).issues;
}

// A missing positive observation is not a negative observation. Record explicit all-clear evidence
// next to each detector, so a new or unrecognized key defaults to unknown on an incomplete read.
function scanIssues(collected: CollectedDailyContext) {
  const issues: CurrentDetectedIssue[] = [];
  const cleared = new Set<string>();
  const successTimes = new Map<string, number | null>();
  const sourceStatusById = new Map(collected.facts.sources.map(s => [s.id, s.status]));
  const healthySources = new Set(collected.facts.sources.filter(s => s.status === 'ok').map(s => s.id));
  const systemStatus = sourceStatusById.get('system');
  // system 的 degraded 来自业务子告警本身，不代表采集通道失败；各子告警按自身完整字段独立消项。
  const systemChannelReadable = systemStatus === 'ok' || systemStatus === 'degraded';
  const clear = (source: string, key: string, confirmed: boolean) => {
    if (confirmed && healthySources.has(source)) cleared.add(key);
  };
  const clearSystem = (key: string, confirmed: boolean) => {
    if (confirmed && systemChannelReadable) cleared.add(key);
  };
  const push = (issue: CurrentDetectedIssue) => {
    if (issues.some(item => item.key === issue.key)) return;
    issues.push({
      ...issue,
      title: clip(issue.title, 80),
      ...(issue.metric ? { metric: clip(issue.metric, 48) } : {}),
    });
  };
  const textFault = (source: string, key: string, title: string, severity: DailyReportPriority, value: unknown, available = true) => {
    const metric = str(value);
    if (metric) push({ key, title, severity, metric, magnitude: 1 });
    else clear(source, key, available && value === null);
  };
  const timedFault = (source: string, key: string, title: string, severity: DailyReportPriority, error: unknown, at: number | null) => {
    const valid = at !== null && at > 0 && at <= collected.facts.collectedAt;
    successTimes.set(key, valid ? at : null);
    textFault(source, key, title, severity, error, valid);
  };
  const canResolve = (prev: DailyReportTrackedItem) => {
    if (!cleared.has(prev.key)) return false;
    const successAt = successTimes.get(prev.key);
    // Older memories only have the day. Require a success after the last possible fault that day.
    return successAt === undefined || (successAt !== null && successAt > (prev.lastSeenAt ?? chinaDueAt(prev.lastSeenDate, 24, 0) - 1));
  };

  for (const src of collected.facts.sources) {
    if (src.status === 'ok') cleared.add(`src:${src.id}`);
    if (src.id === 'system' && src.status !== 'unavailable') continue;
    if (src.status === 'unavailable' || src.status === 'degraded') {
      push({
        key: `src:${src.id}`,
        title: `${src.label}${src.status === 'unavailable' ? '不可用' : '降级'}`,
        severity: src.status === 'unavailable' ? 'high' : 'medium',
        metric: src.note ?? src.status,
        magnitude: src.status === 'unavailable' ? 2 : 1,
      });
    }
  }

  const sys = collected.payload.system;
  if (isObj(sys)) {
    clearSystem('sys:retired', sys.retired === false);
    if (sys.retired === true) {
      push({ key: 'sys:retired', title: '执行器已失去写入权', severity: 'high', metric: 'retired=true', magnitude: 1 });
    }
    const depEvents = isObj(sys.dependencyEvents24h) ? sys.dependencyEvents24h : null;
    clearSystem('sys:dep_incidents', num(sys.openDependencyIncidents) === 0
      && num(depEvents?.ongoing) === 0 && depEvents?.incomplete !== true);
    const ongoingDep = Math.max(num(sys.openDependencyIncidents) ?? 0, num(depEvents?.ongoing) ?? 0);
    if (ongoingDep > 0) {
      push({ key: 'sys:dep_incidents', title: '存在未恢复依赖告警', severity: 'high', metric: `${ongoingDep} 项`, magnitude: ongoingDep });
    }
    const failingLoops = Array.isArray(sys.failingLoops) ? sys.failingLoops.filter(isObj) : [];
    clearSystem('sys:failing_loops', Array.isArray(sys.failingLoops) && sys.failingLoops.length === 0);
    if (failingLoops.length > 0) {
      push({ key: 'sys:failing_loops', title: '后台任务循环连续失败', severity: 'high', metric: `${failingLoops.length} 个`, magnitude: failingLoops.length });
    }
    const badConns = Array.isArray(sys.badConnections) ? sys.badConnections.filter(isObj) : [];
    clearSystem('sys:bad_connections', Array.isArray(sys.badConnections) && sys.badConnections.length === 0);
    if (badConns.length > 0) {
      push({ key: 'sys:bad_connections', title: '服务间连线异常', severity: 'medium', metric: `${badConns.length} 项`, magnitude: badConns.length });
    }
    const feishu = isObj(sys.feishuOutbox) ? sys.feishuOutbox : null;
    clearSystem('sys:feishu_retrying', num(feishu?.retrying) === 0);
    const retrying = num(feishu?.retrying) ?? 0;
    if (retrying > 0) {
      push({ key: 'sys:feishu_retrying', title: '飞书告警发件箱存在重试积压', severity: 'medium', metric: `${retrying} 条`, magnitude: retrying });
    }
  }

  const pos = collected.payload.assetPositions;
  if (isObj(pos)) {
    // 跨所持仓采集通道独立于资产净值快照（partial/staleSnapshot 不得阻塞已恢复的持仓作用域消项）。
    if (sourceStatusById.get('asset') !== 'disabled' && num(pos.staleOrErrorScopes) === 0 && (pos.loadingScopes === undefined || pos.loadingScopes === 0)) {
      cleared.add('pos:stale_scopes');
    }
    const staleScopes = num(pos.staleOrErrorScopes) ?? 0;
    if (staleScopes > 0) {
      push({ key: 'pos:stale_scopes', title: '跨所持仓存在异常或陈旧作用域', severity: 'medium', metric: `${staleScopes} 个`, magnitude: staleScopes });
    }
  }

  const strategies = collected.payload.strategies;

  const dualLeg = isObj(strategies.dualLeg) ? strategies.dualLeg : null;
  if (dualLeg) {
    const rules = isObj(dualLeg.rules) ? dualLeg.rules : null;
    if (rules && rules.available !== false && rules.liveAvailable !== false) {
      clear('dualLeg', 'oil:review_rules', num(rules.reviewCount) === 0);
      clear('dualLeg', 'oil:blocked_rules', num(rules.blockedCount) === 0);
    }
    const reviewOil = num(rules?.reviewCount) ?? 0;
    if (reviewOil > 0) {
      push({ key: 'oil:review_rules', title: '原油自动规则待人工核对', severity: 'high', metric: `${reviewOil} 条`, magnitude: reviewOil });
    }
    const blockedOil = num(rules?.blockedCount) ?? 0;
    if (blockedOil > 0) {
      push({ key: 'oil:blocked_rules', title: '原油自动规则受阻', severity: 'medium', metric: `${blockedOil} 条`, magnitude: blockedOil });
    }
    const hynix = isObj(dualLeg.hynix) ? dualLeg.hynix : null;
    const hynixBal = hynix && isObj(hynix.balance) ? hynix.balance : null;
    const hynixVenues = hynixBal && Array.isArray(hynixBal.venues) ? hynixBal.venues.filter(isObj) : [];
    for (const v of hynixVenues) {
      if (str(v.venue) && (v.status === 'paired' || v.status === 'none')) {
        clear('dualLeg', `hynix:unpaired:${str(v.venue)!.toLowerCase()}`, true);
      }
      if (str(v.status) === 'unpaired') {
        const venue = str(v.venue) ?? 'unknown';
        push({
          key: `hynix:unpaired:${venue.toLowerCase()}`,
          title: `海力士 ${venue} 存在未配对单腿持仓`,
          severity: 'high',
          metric: str(v.reason) ?? 'unpaired',
          magnitude: Array.isArray(v.legs) ? v.legs.length : 1,
        });
      }
    }
    const native = isObj(dualLeg.native) ? dualLeg.native : null;
    if (native) {
      clear('dualLeg', 'native:review_rules', !str(native.error) && num(native.reviewRuleCount) === 0);
      const reviewNative = num(native.reviewRuleCount) ?? 0;
      if (reviewNative > 0) {
        push({ key: 'native:review_rules', title: '原生跨所规则待人工核对', severity: 'high', metric: `${reviewNative} 条`, magnitude: reviewNative });
      }
      const nativePf = isObj(native.portfolio) ? native.portfolio : null;
      if (nativePf && !str(native.error) && nativePf.complete === true && nativePf.balanceComplete === true
        && Array.isArray(nativePf.accountErrors) && nativePf.accountErrors.length === 0) {
        clear('dualLeg', 'native:account_errors', true);
        clear('dualLeg', 'native:unmatched', num(nativePf.unmatchedCount) === 0);
      }
      const unmatched = num(nativePf?.unmatchedCount) ?? 0;
      if (unmatched > 0) {
        push({ key: 'native:unmatched', title: '原生跨所存在未匹配单腿持仓', severity: 'high', metric: `${unmatched} 条`, magnitude: unmatched });
      }
      const acctErrs = nativePf && Array.isArray(nativePf.accountErrors) ? nativePf.accountErrors : [];
      if (acctErrs.length > 0) {
        push({ key: 'native:account_errors', title: '原生跨所账户余额/持仓读取异常', severity: 'medium', metric: `${acctErrs.length} 项`, magnitude: acctErrs.length });
      }
    }
  }

  const options = isObj(strategies.options) ? strategies.options : null;
  if (options) {
    const bybit = isObj(options.bybit) ? options.bybit : null;
    if (bybit) {
      if (bybit.running === false) {
        push({ key: 'options:not_running', title: 'Bybit 期权模块未启动', severity: 'high', metric: 'stopped', magnitude: 1 });
      }
      const state = isObj(bybit.state) ? bybit.state : null;
      clear('options', 'options:not_running', bybit.running === true);
      const rec = state && isObj(state.reconciliation) ? state.reconciliation : null;
      timedFault('options', 'options:reconcile_err', '期权对账异常', 'high', rec?.error, num(rec?.lastSuccessAt));
      timedFault('options', 'options:positions_err', '期权持仓读取失败', 'high', state?.positionsError, num(state?.positionsAt));
      const mkt = state && isObj(state.market) ? state.market : null;
      clear('options', 'options:market_stale', mkt?.stale === false && !str(mkt.error));
      if (mkt?.stale === true) {
        push({ key: 'options:market_stale', title: '期权行情快照陈旧', severity: 'medium', metric: str(mkt.error) ?? 'stale', magnitude: 1 });
      }
      const health = state && isObj(state.health) ? state.health : null;
      const mmr = num(health?.maintenanceMarginRate);
      clear('options', 'options:high_mmr', health?.available !== false && mmr !== null && mmr >= 0 && mmr < 0.7);
      if (mmr !== null && mmr >= 0.7) {
        push({ key: 'options:high_mmr', title: '期权账户维持保证金率偏高', severity: 'high', metric: `${(mmr * 100).toFixed(1)}%`, magnitude: round(mmr * 100, 1) ?? 70 });
      }
    }
  }

  const dex = isObj(strategies.dex) ? strategies.dex : null;
  if (dex) {
    const state = isObj(dex.state) ? dex.state : null;
    const live = isObj(dex.live) ? dex.live : null;
    const scalp = isObj(dex.scalp) ? dex.scalp : null;
    const arb = isObj(dex.arb) ? dex.arb : null;
    textFault('dex', 'dex:live_halt', 'DEX 实盘已急停', 'high', live?.halt);
    textFault('dex', 'dex:keys_problem', 'DEX 密钥异常', 'high', live?.keysProblem);
    textFault('dex', 'dex:signer_problem', 'DEX 签名器异常', 'high', live?.signerProblem);
    const livePositions = live && Array.isArray(live.positions) ? live.positions.filter(isObj) : [];
    // report-summary caps the position preview at ten. A full preview may hide more rows.
    clear('dex', 'dex:single_leg', Array.isArray(live?.positions) && live.positions.length < 10
      && (live.positionCount === undefined || num(live.positionCount) === live.positions.length)
      && live.positions.every(p => isObj(p) && p.singleLeg === false));
    const singleLegCount = livePositions.filter(p => p.singleLeg === true).length;
    if (singleLegCount > 0) {
      push({ key: 'dex:single_leg', title: 'DEX 价差存在单腿仓位', severity: 'high', metric: `${singleLegCount} 笔`, magnitude: singleLegCount });
    }
    textFault('dex', 'dex:scalp_halt', 'DEX 剥头皮已停机', 'high', scalp?.halt);
    textFault('dex', 'dex:arb_halt', 'DEX 自适应套利已停机', 'high', arb?.liveHalt);
    clear('dex', 'dex:orphans', num(state?.orphanCount) === 0);
    const orphans = num(state?.orphanCount) ?? 0;
    if (orphans > 0) {
      push({ key: 'dex:orphans', title: 'DEX 存在孤儿仓位', severity: 'high', metric: `${orphans} 笔`, magnitude: orphans });
    }
  }

  const mev = isObj(strategies.mev) ? strategies.mev : null;
  if (mev) {
    textFault('mev', 'mev:halt', 'MEV 套利已停机', 'high', mev.haltReason);
    textFault('mev', 'mev:fault', 'MEV 套利故障', 'high', mev.fault);
    clear('mev', 'mev:lagging', mev.lagging === false);
    if (mev.lagging === true) push({ key: 'mev:lagging', title: 'MEV 链上同步落后', severity: 'medium', metric: 'lagging', magnitude: 1 });
    textFault('mev', 'mev:rpc_err', 'MEV RPC 异常', 'medium', mev.rpcError);
    const revertCount = num(mev.consecutiveReverts);
    clear('mev', 'mev:reverts', revertCount !== null && revertCount >= 0 && revertCount < 3);
    if (revertCount !== null && revertCount >= 3) {
      push({ key: 'mev:reverts', title: 'MEV 连续回滚偏高', severity: 'medium', metric: `${revertCount} 次`, magnitude: revertCount });
    }
  }

  const apyx = isObj(strategies.apyx) ? strategies.apyx : null;
  if (apyx) {
    const monitor = isObj(apyx.monitor) ? apyx.monitor : null;
    const exec = isObj(apyx.exec) ? apyx.exec : null;
    const flash = isObj(apyx.flashLoop) ? apyx.flashLoop : null;
    const anchor = flash && isObj(flash.anchor) ? flash.anchor : null;
    if (monitor?.stale === true) push({ key: 'apyx:stale', title: 'Apyx 监控数据陈旧', severity: 'medium', metric: 'stale', magnitude: 1 });
    clear('apyx', 'apyx:stale', monitor?.stale === false);
    textFault('apyx', 'apyx:exec_halt', 'Apyx 执行器已停机', 'high', exec?.haltReason, exec?.available !== false);
    textFault('apyx', 'apyx:exec_block', 'Apyx 执行受阻', 'medium', exec?.blockReason, exec?.available !== false);
    textFault('apyx', 'apyx:flash_halt', 'Apyx 闪电循环贷已停机', 'high', flash?.haltReason);
    textFault('apyx', 'apyx:flash_err', 'Apyx 闪电循环贷报错', 'medium', flash?.lastError);
    clear('apyx', 'apyx:oracle_skew', anchor?.oracleSkewDetected === false);
    if (anchor?.oracleSkewDetected === true) push({ key: 'apyx:oracle_skew', title: 'Apyx 预言机偏差告警', severity: 'high', metric: 'oracleSkew', magnitude: 1 });
  }

  const fb = isObj(strategies.fundingbook) ? strategies.fundingbook : null;
  timedFault('fundingbook', 'fundingbook:round_err', '资金费组合求解异常', 'medium', fb?.roundError,
    fb?.running === true ? num(fb.lastRoundAt) : null);

  // CrossEx KORU (§8 positive recovery evidence)
  const crossEx = isObj(strategies.crossEx) ? strategies.crossEx : null;
  if (crossEx) {
    const st = str(crossEx.status);
    clear('crossEx', 'crossex:review', st !== null && st !== 'review');
    if (st === 'review') {
      push({ key: 'crossex:review', title: 'CrossEx KORU 任务待人工核对', severity: 'high', metric: 'review', magnitude: 1 });
    }
    const hasConflict = crossEx.pendingConflict === true || crossEx.iocConflict === true;
    clear('crossEx', 'crossex:conflict', crossEx.pendingConflict === false && crossEx.iocConflict === false);
    if (hasConflict) {
      const metric = crossEx.pendingConflict === true && crossEx.iocConflict === true
        ? 'pendingConflict+iocConflict'
        : crossEx.iocConflict === true
          ? 'iocConflict'
          : 'pendingConflict';
      push({ key: 'crossex:conflict', title: 'CrossEx KORU 存在未决委托冲突', severity: 'high', metric, magnitude: 1 });
    }
    clear('crossEx', 'crossex:ledger_blocked', crossEx.ledgerBlocked === false);
    if (crossEx.ledgerBlocked === true) {
      push({ key: 'crossex:ledger_blocked', title: 'CrossEx KORU 执行账本受阻', severity: 'high', metric: 'ledgerBlocked', magnitude: 1 });
    }
    textFault('crossEx', 'crossex:leverage_blocked', 'CrossEx KORU 杠杆或账户锁受阻', 'medium', crossEx.leverageBlocked);
  }

  // ExDiv Arb (§8 positive recovery evidence)
  const exdiv = isObj(strategies.exdivArb) ? strategies.exdivArb : null;
  if (exdiv) {
    textFault('exdivArb', 'exdiv:degraded', '除息套利状态库降级', 'high', exdiv.degradedReason);
    const exAttn = num(exdiv.attentionCount);
    clear('exdivArb', 'exdiv:attention', exdiv.degradedReason === null && exAttn === 0);
    if (exAttn !== null && exAttn > 0) {
      push({ key: 'exdiv:attention', title: '除息套利存在待人工核对仓位', severity: 'high', metric: `${exAttn} 笔`, magnitude: exAttn });
    }
    textFault('exdivArb', 'exdiv:refresh_err', '除息套利行情刷新异常', 'medium', exdiv.lastRefreshError, exdiv.degradedReason === null);
    const reb = isObj(exdiv.koruRebalance) ? exdiv.koruRebalance : null;
    const rebOutcome = str(reb?.lastAutoOutcome);
    clear('exdivArb', 'exdiv:rebalance_attention', exdiv.degradedReason === null && reb !== null && rebOutcome !== 'attention' && rebOutcome !== 'failed');
    if (rebOutcome === 'attention' || rebOutcome === 'failed') {
      push({ key: 'exdiv:rebalance_attention', title: 'KORU 调仓最近一次执行异常', severity: 'high', metric: rebOutcome, magnitude: 1 });
    }
  }

  // Cap YT-stcUSD (§8 positive recovery evidence)
  const capYt = isObj(strategies.capYt) ? strategies.capYt : null;
  if (capYt) {
    clear('capYt', 'cap_yt:stale', capYt.stale === false);
    if (capYt.stale === true) {
      push({ key: 'cap_yt:stale', title: 'Cap YT 监控快照已陈旧', severity: 'medium', metric: 'stale', magnitude: 1 });
    }
    textFault('capYt', 'cap_yt:storage_err', 'Cap YT 本地存储异常', 'medium', capYt.storageError);
  }

  // Funding Arb (§8 positive recovery evidence)
  const fundingArb = isObj(strategies.fundingArb) ? strategies.fundingArb : null;
  if (fundingArb) {
    textFault('fundingArb', 'funding_arb:storage_err', '跨所资金费套利存储异常', 'medium', fundingArb.storageError, fundingArb.storageAvailable !== false);
  }

  // Token Regime (§8 positive recovery evidence)
  const tokenRegime = isObj(strategies.tokenRegime) ? strategies.tokenRegime : null;
  if (tokenRegime) {
    textFault('tokenRegime', 'token_regime:storage_err', '币种阶段研判存储异常', 'medium', tokenRegime.storageError, tokenRegime.storageAvailable !== false);
  }

  // CrowdSec (§8 positive recovery evidence)
  const crowdsec = isObj(strategies.crowdsec) ? strategies.crowdsec : null;
  if (crowdsec) {
    const csState = str(crowdsec.state);
    clear('crowdsec', 'crowdsec:stale', csState === 'ok');
    clear('crowdsec', 'crowdsec:error', csState === 'ok');
    if (csState === 'stale') {
      push({ key: 'crowdsec:stale', title: 'CrowdSec 拦截统计已陈旧', severity: 'medium', metric: 'stale', magnitude: 1 });
    } else if (csState === 'invalid' || csState === 'error') {
      push({ key: 'crowdsec:error', title: 'CrowdSec 拦截统计读取异常', severity: 'medium', metric: csState, magnitude: 1 });
    }
    clear('crowdsec', 'crowdsec:firewall_down', csState === 'ok' && crowdsec.firewallRunning === true);
    if (csState === 'ok' && crowdsec.firewallRunning === false) {
      push({ key: 'crowdsec:firewall_down', title: 'CrowdSec 防火墙拦截器未运行', severity: 'high', metric: 'stopped', magnitude: 1 });
    }
  }

  return { issues, canResolve, successTimes };
}

/** Selects the latest snapshot strictly earlier than reportDate so same-day reruns keep cross-day comparison. */
export function pickBaselineSnapshot(memory: DailyReportMemory, reportDate: string): DailyReportMetricsSnapshot | null {
  if (memory.metricsSnapshot && memory.metricsSnapshot.reportDate < reportDate) {
    return memory.metricsSnapshot;
  }
  if (memory.prevDayMetricsSnapshot && memory.prevDayMetricsSnapshot.reportDate < reportDate) {
    return memory.prevDayMetricsSnapshot;
  }
  return null;
}

const fmtSigned = (n: number, digits = 2): string => `${n > 0 ? '+' : ''}${n.toFixed(digits)}`;
const fmtMoneySigned = (n: number, currency = 'USD'): string => `${n > 0 ? '+' : ''}${n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })} ${currency}`;
const fmtUsdSigned = (n: number): string => fmtMoneySigned(n, 'USD');

/**
 * Computes exact inter-report new oil ledger PnL over (prevCursorAt, currCursorAt] instead of
 * subtracting two rolling 7d window totals (#229). Fail-closed on missing metadata, range/currency
 * mismatch, window gap, or pagination truncation (L093).
 */
function evaluateOilPnlDelta(
  prevDual: NonNullable<DailyReportMetricsSnapshot['dualLeg']>,
  currDual: NonNullable<DailyReportMetricsSnapshot['dualLeg']>,
  dualLegRaw: Json | null,
  metricChanges: MetricDeltaItem[],
  comparisonNotes: string[],
): void {
  if (prevDual.oilPnlNetUsd === null || currDual.oilPnlNetUsd === null) return;
  const prevRange = str(prevDual.oilPnlRange);
  const currRange = str(currDual.oilPnlRange);
  const prevCcy = str(prevDual.oilPnlCurrency);
  const currCcy = str(currDual.oilPnlCurrency);
  const prevCursor = num(prevDual.oilPnlCursorAt);
  const currCursor = num(currDual.oilPnlCursorAt);
  const currStart = num(currDual.oilPnlWindowStart);
  const currWindowEnd = num(currDual.oilPnlWindowEnd);

  if (!prevRange || !currRange || !prevCcy || !currCcy || prevCursor === null || currCursor === null || currStart === null) {
    comparisonNotes.push('原油盈亏为滚动窗口口径，因基线或当前快照缺少窗口/币种/覆盖游标元数据，不以滚动窗口差值推算跨日增量');
    return;
  }
  if (prevRange !== currRange || prevCcy !== currCcy) {
    comparisonNotes.push(`原油盈亏口径发生变化（${prevRange}/${prevCcy} → ${currRange}/${currCcy}），不计算跨日增量`);
    return;
  }
  if (currCursor <= prevCursor) {
    if (currWindowEnd !== null && currWindowEnd > currCursor) {
      comparisonNotes.push('原油账单同步覆盖水位尚未推进超过上次基线，暂不计算跨日新增流水盈亏');
    }
    return;
  }
  if (currStart > prevCursor) {
    comparisonNotes.push(`原油近 ${currRange} 滚动窗口起点晚于上次基线（跨度超出滚动窗口），不计算跨日新增流水盈亏`);
    return;
  }

  const pnlRaw = dualLegRaw && isObj(dualLegRaw.pnl) && dualLegRaw.pnl.available !== false ? dualLegRaw.pnl : null;
  if (!pnlRaw || pnlRaw.ledgerComplete === false) {
    comparisonNotes.push('原油账单同步尚未覆盖全部账户，暂不计算跨日新增流水盈亏');
    return;
  }
  const rawEntries = Array.isArray(pnlRaw.recentEntries) ? pnlRaw.recentEntries : null;
  if (!rawEntries) {
    comparisonNotes.push('原油盈亏缺少流水明细，不以滚动窗口差值推算跨日增量');
    return;
  }
  const parsedEntries: [number, number][] = [];
  for (const item of rawEntries) {
    if (!Array.isArray(item) || item.length !== 2) {
      comparisonNotes.push('原油盈亏流水明细格式无效，暂不计算跨日新增流水盈亏');
      return;
    }
    const ts = num(item[0]);
    const amt = num(item[1]);
    if (ts === null || amt === null) {
      comparisonNotes.push('原油盈亏流水明细数值无效，暂不计算跨日新增流水盈亏');
      return;
    }
    parsedEntries.push([ts, amt]);
  }

  const entryTotal = num(pnlRaw.entryTotal);
  const entryPages = num(pnlRaw.entryPages);
  const entryPage = num(pnlRaw.entryPage);
  const oldestShown = num(pnlRaw.oldestShownEntryAt);
  const firstPage = entryPage === null || entryPage === 0;
  const completeZero = firstPage && entryTotal === 0 && parsedEntries.length === 0;
  const completeSinglePage = firstPage && entryTotal !== null && entryPages === 1 && parsedEntries.length === entryTotal;
  // Strictly `< prevCursor` prevents same-millisecond page-boundary ties from hiding rows on page 2 (L093).
  const completeMultiPage = firstPage && entryTotal !== null && entryPages !== null && entryPages > 1
    && oldestShown !== null && oldestShown < prevCursor;
  if (!(completeZero || completeSinglePage || completeMultiPage)) {
    comparisonNotes.push(`原油近 ${currRange} 期间流水已分页截断（共 ${entryTotal ?? '未知'} 笔），无法精确核算跨日新增流水盈亏`);
    return;
  }

  let newNet = 0;
  let newCount = 0;
  for (const [ts, amt] of parsedEntries) {
    if (ts > prevCursor && ts <= currCursor) {
      newNet += amt;
      newCount += 1;
    }
  }
  const roundedNew = round(newNet, 2) ?? 0;
  if (newCount > 0 && Math.abs(roundedNew) >= 20) {
    const rollingNote = `近 ${currRange} 滚动窗口 ${prevDual.oilPnlNetUsd.toFixed(2)} → ${currDual.oilPnlNetUsd.toFixed(2)} ${currCcy}`;
    metricChanges.push({
      label: '原油新增流水盈亏',
      detail: `${fmtMoneySigned(roundedNew, currCcy)}（期间新增 ${newCount} 笔；${rollingNote}）`,
      significant: true,
    });
  }
}

function bigrams(text: string): Set<string> {
  const norm = text.toLowerCase().replace(/[\s\p{P}\p{S}]+/gu, '');
  const set = new Set<string>();
  if (norm.length <= 2) {
    if (norm) set.add(norm);
    return set;
  }
  for (let i = 0; i < norm.length - 1; i += 1) {
    set.add(norm.slice(i, i + 2));
  }
  return set;
}

function jaccardBigrams(a: string, b: string): number {
  const sa = bigrams(a);
  const sb = bigrams(b);
  if (sa.size === 0 || sb.size === 0) return 0;
  let inter = 0;
  for (const token of sa) {
    if (sb.has(token)) inter += 1;
  }
  return inter / (sa.size + sb.size - inter);
}

function normalizeActionKey(title: string, issueKey?: string): string {
  if (issueKey && issueKey.trim()) return issueKey.trim().slice(0, 48);
  const slug = title
    .toLowerCase()
    .replace(/[\s\p{P}\p{S}]+/gu, '')
    .slice(0, 28);
  return `act:${slug || 'item'}`;
}

/** Computes deterministic day-over-day metric changes, opportunity windows, and anti-nagging issue transitions. */
export function computeDailyDelta(collected: CollectedDailyContext, memory: DailyReportMemory): DailyDeltaReport {
  const reportDate = collected.facts.reportDate;
  const currentSnapshot = extractMetricsSnapshot(collected);
  const baseline = pickBaselineSnapshot(memory, reportDate);
  const metricChanges: MetricDeltaItem[] = [];
  const comparisonNotes: string[] = [];
  const opportunitySignals: string[] = [];
  const limitedSignals: string[] = [];

  const addDelta = (
    label: string,
    prevVal: number | null | undefined,
    currVal: number | null | undefined,
    threshold: number,
    format: (prev: number, curr: number, diff: number) => string,
  ) => {
    if (prevVal === null || prevVal === undefined || currVal === null || currVal === undefined) return;
    if (!Number.isFinite(prevVal) || !Number.isFinite(currVal)) return;
    const diff = currVal - prevVal;
    if (Math.abs(diff) < 1e-9) return;
    const significant = Math.abs(diff) >= threshold;
    if (significant) {
      metricChanges.push({ label, detail: format(prevVal, currVal, diff), significant: true });
    }
  };

  // Strategy & market delta comparisons against previous-day numeric baseline
  if (baseline) {
    if (baseline.positions && currentSnapshot.positions) {
      addDelta('实时持仓数', baseline.positions.totalPositions, currentSnapshot.positions.totalPositions, 1,
        (p, c, d) => `${p} → ${c} (${d > 0 ? `+${d}` : d})`);
    }
    if (baseline.dualLeg && currentSnapshot.dualLeg) {
      addDelta('原油持仓数', baseline.dualLeg.oilHeldCount, currentSnapshot.dualLeg.oilHeldCount, 1,
        (p, c, d) => `${p} → ${c} (${d > 0 ? `+${d}` : d})`);
      const dualLegRaw = isObj(collected.payload.strategies.dualLeg) ? collected.payload.strategies.dualLeg : null;
      evaluateOilPnlDelta(baseline.dualLeg, currentSnapshot.dualLeg, dualLegRaw, metricChanges, comparisonNotes);
      addDelta('海力士持仓数', baseline.dualLeg.hynixHeldCount, currentSnapshot.dualLeg.hynixHeldCount, 1,
        (p, c, d) => `${p} → ${c} (${d > 0 ? `+${d}` : d})`);
      addDelta('金油持仓数', baseline.dualLeg.goldoilHeldCount, currentSnapshot.dualLeg.goldoilHeldCount, 1,
        (p, c, d) => `${p} → ${c} (${d > 0 ? `+${d}` : d})`);
      addDelta('原生跨所配对数', baseline.dualLeg.nativePairCount, currentSnapshot.dualLeg.nativePairCount, 1,
        (p, c, d) => `${p} → ${c} (${d > 0 ? `+${d}` : d})`);
      addDelta('原生跨所浮盈亏', baseline.dualLeg.nativeUnrealizedPnlUsd, currentSnapshot.dualLeg.nativeUnrealizedPnlUsd, 20,
        (p, c, d) => `${p.toFixed(2)} → ${c.toFixed(2)} USD (${fmtUsdSigned(d)})`);
    }
    if (baseline.options && currentSnapshot.options) {
      addDelta('期权持仓数', baseline.options.positionCount, currentSnapshot.options.positionCount, 1,
        (p, c, d) => `${p} → ${c} (${d > 0 ? `+${d}` : d})`);
      addDelta('期权账户权益', baseline.options.totalEquityUsd, currentSnapshot.options.totalEquityUsd, 50,
        (p, c, d) => `${p.toFixed(2)} → ${c.toFixed(2)} USD (${fmtUsdSigned(d)})`);
      addDelta('期权净 Delta', baseline.options.delta, currentSnapshot.options.delta, 0.15,
        (p, c, d) => `${p.toFixed(3)} → ${c.toFixed(3)} (${fmtSigned(d, 3)})`);
      if (!isIvExplicitlyStale(baseline.options.btcIvQuality) && !isIvExplicitlyStale(currentSnapshot.options.btcIvQuality)) {
        addDelta('BTC DVOL', baseline.options.btcDvol, currentSnapshot.options.btcDvol, 3,
          (p, c, d) => `${p.toFixed(1)}% → ${c.toFixed(1)}% (${fmtSigned(d, 1)} pts)`);
      }
      if (!isIvExplicitlyStale(baseline.options.ethIvQuality) && !isIvExplicitlyStale(currentSnapshot.options.ethIvQuality)) {
        addDelta('ETH DVOL', baseline.options.ethDvol, currentSnapshot.options.ethDvol, 3,
          (p, c, d) => `${p.toFixed(1)}% → ${c.toFixed(1)}% (${fmtSigned(d, 1)} pts)`);
      }
    }
    if (baseline.dex && currentSnapshot.dex) {
      addDelta('DEX 实盘持仓', baseline.dex.livePositionCount, currentSnapshot.dex.livePositionCount, 1,
        (p, c, d) => `${p} → ${c} (${d > 0 ? `+${d}` : d})`);
      addDelta('DEX 实盘累计净盈亏', baseline.dex.liveTotalNetUsd, currentSnapshot.dex.liveTotalNetUsd, 20,
        (p, c, d) => `${p.toFixed(2)} → ${c.toFixed(2)} USD (${fmtUsdSigned(d)})`);
      addDelta('DEX 剥头皮累计净盈亏', baseline.dex.scalpTotalNetUsd, currentSnapshot.dex.scalpTotalNetUsd, 20,
        (p, c, d) => `${p.toFixed(2)} → ${c.toFixed(2)} USD (${fmtUsdSigned(d)})`);
      addDelta('DEX 剥头皮平均滑点', baseline.dex.scalpSlippageBps, currentSnapshot.dex.scalpSlippageBps, 1.5,
        (p, c, d) => `${p.toFixed(2)} → ${c.toFixed(2)} bps (${fmtSigned(d, 2)} bps)`);
    }
    if (baseline.apyx && currentSnapshot.apyx) {
      addDelta('Apyx apxUSD/CR 折价', baseline.apyx.apxToCrDiscountPct, currentSnapshot.apyx.apxToCrDiscountPct, 0.25,
        (p, c, d) => `${p.toFixed(2)}% → ${c.toFixed(2)}% (${fmtSigned(d, 2)}%)`);
      if (
        baseline.apyx.zone && currentSnapshot.apyx.zone
        && baseline.apyx.zone !== 'unknown' && currentSnapshot.apyx.zone !== 'unknown'
        && baseline.apyx.zone !== currentSnapshot.apyx.zone
      ) {
        metricChanges.push({
          label: 'Apyx 估值区间切换',
          detail: `${baseline.apyx.zone} → ${currentSnapshot.apyx.zone}`,
          significant: true,
        });
      }
      addDelta('Apyx 循环贷预估 LTV', baseline.apyx.flashProjectedLtvPct, currentSnapshot.apyx.flashProjectedLtvPct, 2,
        (p, c, d) => `${p.toFixed(1)}% → ${c.toFixed(1)}% (${fmtSigned(d, 1)}%)`);
    }
    if (baseline.fundingbook && currentSnapshot.fundingbook) {
      addDelta('资金费组合权益', baseline.fundingbook.equity, currentSnapshot.fundingbook.equity, 20,
        (p, c, d) => `${p.toFixed(2)} → ${c.toFixed(2)} USD (${fmtUsdSigned(d)})`);
      addDelta('资金费组合预期年化', baseline.fundingbook.expectedApr, currentSnapshot.fundingbook.expectedApr, 0.03,
        (p, c, d) => `${(p * 100).toFixed(1)}% → ${(c * 100).toFixed(1)}% (${fmtSigned(d * 100, 1)}%)`);
    }
    if (baseline.exdivArb && currentSnapshot.exdivArb) {
      addDelta('除息套利在持仓位', baseline.exdivArb.activePositions, currentSnapshot.exdivArb.activePositions, 1,
        (p, c, d) => `${p} → ${c} (${d > 0 ? `+${d}` : d})`);
      if (baseline.exdivArb.realizedBasis === currentSnapshot.exdivArb.realizedBasis) {
        addDelta(currentSnapshot.exdivArb.realizedBasis ? '除息实盘可见已平仓毛额' : '除息套利已实现盈亏',
          baseline.exdivArb.realizedPnlUsd, currentSnapshot.exdivArb.realizedPnlUsd, 20,
          (p, c, d) => `${p.toFixed(2)} → ${c.toFixed(2)} USD (${fmtUsdSigned(d)})`);
      }
    }
    if (baseline.capYt && currentSnapshot.capYt) {
      addDelta('Cap YT 对冲覆盖率', baseline.capYt.coverageAccruedPct, currentSnapshot.capYt.coverageAccruedPct, 5,
        (p, c, d) => `${p.toFixed(1)}% → ${c.toFixed(1)}% (${fmtSigned(d, 1)}%)`);
      addDelta('Cap YT 估算净盈亏', baseline.capYt.netPnlUsd, currentSnapshot.capYt.netPnlUsd, 50,
        (p, c, d) => `${p.toFixed(2)} → ${c.toFixed(2)} USD (${fmtUsdSigned(d)})`);
    }
    if (baseline.fundingArb && currentSnapshot.fundingArb) {
      addDelta('跨所资金费强费差对数', baseline.fundingArb.strongGapPairs, currentSnapshot.fundingArb.strongGapPairs, 2,
        (p, c, d) => `${p} → ${c} (${d > 0 ? `+${d}` : d})`);
    }
    if (baseline.tokenRegime && currentSnapshot.tokenRegime) {
      addDelta('币种阶段预警/轧空数', baseline.tokenRegime.highRiskOrSqueezeCount, currentSnapshot.tokenRegime.highRiskOrSqueezeCount, 1,
        (p, c, d) => `${p} → ${c} (${d > 0 ? `+${d}` : d})`);
    }
    if (baseline.crowdsec && currentSnapshot.crowdsec) {
      addDelta('CrowdSec 24h SSH 告警', baseline.crowdsec.sshAlerts24h, currentSnapshot.crowdsec.sshAlerts24h, 20,
        (p, c, d) => `${p} → ${c} (${d > 0 ? `+${d}` : d})`);
    }
  }

  // Same-day strategy PnL highlights even when no baseline exists yet (or within-day realized activity)
  if (currentSnapshot.dex?.liveTodayNetUsd !== null && currentSnapshot.dex?.liveTodayNetUsd !== undefined && Math.abs(currentSnapshot.dex.liveTodayNetUsd) >= 20) {
    metricChanges.push({
      label: 'DEX 实盘今日净盈亏',
      detail: fmtUsdSigned(currentSnapshot.dex.liveTodayNetUsd),
      significant: true,
    });
  }
  if (currentSnapshot.dex?.scalpTodayNetUsd !== null && currentSnapshot.dex?.scalpTodayNetUsd !== undefined && Math.abs(currentSnapshot.dex.scalpTodayNetUsd) >= 20) {
    metricChanges.push({
      label: 'DEX 剥头皮今日净盈亏',
      detail: fmtUsdSigned(currentSnapshot.dex.scalpTodayNetUsd),
      significant: true,
    });
  }
  if (currentSnapshot.mev?.todayProfitUsd !== null && currentSnapshot.mev?.todayProfitUsd !== undefined && Math.abs(currentSnapshot.mev.todayProfitUsd) >= 20) {
    metricChanges.push({
      label: 'MEV 今日毛收益',
      detail: `${fmtUsdSigned(currentSnapshot.mev.todayProfitUsd)}（成功 ${currentSnapshot.mev.todaySuccess ?? 0} 笔）`,
      significant: true,
    });
  }
  if (currentSnapshot.apyx?.execTodayPnlUsd !== null && currentSnapshot.apyx?.execTodayPnlUsd !== undefined && Math.abs(currentSnapshot.apyx.execTodayPnlUsd) >= 20) {
    metricChanges.push({
      label: 'Apyx 今日已实现盈亏',
      detail: fmtUsdSigned(currentSnapshot.apyx.execTodayPnlUsd),
      significant: true,
    });
  }

  // Actionable trading opportunity signals (point-in-time thresholds)
  if (currentSnapshot.apyx) {
    const disc = currentSnapshot.apyx.apxToCrDiscountPct;
    const zone = currentSnapshot.apyx.zone;
    const isDipZone = zone === 'stress' || zone === 'dip_watch' || zone === 'extreme_dip';
    if ((disc !== null && disc <= -0.5) || isDipZone) {
      opportunitySignals.push(`Apyx apxUSD/CR 折价 ${disc !== null ? `${disc.toFixed(2)}%` : '未知'}（区间 ${zone ?? '未知'}）`);
    }
  }
  if (currentSnapshot.options) {
    for (const [label, dvol, pct, quality] of [
      ['BTC', currentSnapshot.options.btcDvol, currentSnapshot.options.btcIvPct365, currentSnapshot.options.btcIvQuality],
      ['ETH', currentSnapshot.options.ethDvol, currentSnapshot.options.ethIvPct365, currentSnapshot.options.ethIvQuality],
    ] as const) {
      if (pct !== null && (pct <= 15 || pct >= 85)) {
        if (quality?.validForExtreme365 === true) {
          opportunitySignals.push(`${label} DVOL ${dvol?.toFixed(1) ?? '--'}% 处于 365D ${pct <= 15 ? '低波' : '高波'}极值（${pct.toFixed(0)}% 分位）`);
        } else {
          limitedSignals.push(`${label} DVOL 365D 分位（${pct.toFixed(0)}%）暂不作为 365D 极值机会：${quality?.invalidReason ?? '缺少完整度或时效证据'}`);
        }
      }
    }
  }
  if (currentSnapshot.market?.varTopFundingGapApr !== null && currentSnapshot.market?.varTopFundingGapApr !== undefined && currentSnapshot.market.varTopFundingGapApr >= 0.25) {
    opportunitySignals.push(`Var 筛选 ${currentSnapshot.market.varTopSymbol ?? '标的'} 跨所年化费差 ${(currentSnapshot.market.varTopFundingGapApr * 100).toFixed(1)}%`);
  }
  if (currentSnapshot.market?.chainArbTopNetBps !== null && currentSnapshot.market?.chainArbTopNetBps !== undefined && currentSnapshot.market.chainArbTopNetBps >= 30) {
    opportunitySignals.push(`链上折价 ${currentSnapshot.market.chainArbTopSymbol ?? '标的'} 净空间 +${currentSnapshot.market.chainArbTopNetBps.toFixed(1)} bps`);
  }
  const dexRaw = isObj(collected.payload.strategies.dex) ? collected.payload.strategies.dex : null;
  const dexState = dexRaw && isObj(dexRaw.state) ? dexRaw.state : null;
  const activeRows = dexState && Array.isArray(dexState.activeRows) ? dexState.activeRows.filter(isObj) : [];
  const reachedSymbols = activeRows
    .filter(r => isObj(r.gate) && r.gate.reached === true)
    .map(r => str(r.symbol) ?? str(r.key))
    .filter((s): s is string => Boolean(s));
  if (reachedSymbols.length > 0) {
    opportunitySignals.push(`DEX 价差达标待关注：${reachedSymbols.slice(0, 3).join('、')}`);
  }
  if (currentSnapshot.fundingArb?.bestNetAnn !== null && currentSnapshot.fundingArb?.bestNetAnn !== undefined && currentSnapshot.fundingArb.bestNetAnn >= 0.30) {
    const faRaw = isObj(collected.payload.strategies.fundingArb) ? collected.payload.strategies.fundingArb : null;
    const label = str(faRaw?.bestPairLabel);
    opportunitySignals.push(`跨所资金费套利最优净年化 ${(currentSnapshot.fundingArb.bestNetAnn * 100).toFixed(1)}%${label ? `（${label}）` : ''}，强费差 ${currentSnapshot.fundingArb.strongGapPairs ?? 0} 对`);
  }
  if (currentSnapshot.tokenRegime?.highRiskOrSqueezeCount !== null && currentSnapshot.tokenRegime?.highRiskOrSqueezeCount !== undefined && currentSnapshot.tokenRegime.highRiskOrSqueezeCount > 0) {
    const trRaw = isObj(collected.payload.strategies.tokenRegime) ? collected.payload.strategies.tokenRegime : null;
    const sigs = Array.isArray(trRaw?.topSignals) ? trRaw.topSignals.filter(isObj) : [];
    const syms = sigs.map(s => `${str(s.symbol) ?? '?'}(${str(s.regime) ?? '?'})`).slice(0, 3);
    opportunitySignals.push(`币种阶段研判高风险/轧空信号 ${currentSnapshot.tokenRegime.highRiskOrSqueezeCount} 币${syms.length ? `：${syms.join('、')}` : ''}`);
  }

  // Anti-nagging issue transitions
  const { issues: currentIssues, canResolve } = scanIssues(collected);
  const prevTracked = Array.isArray(memory.trackedItems) ? memory.trackedItems : [];
  const prevSystemMap = new Map<string, DailyReportTrackedItem>();
  for (const item of prevTracked) {
    if (item.source === 'system') prevSystemMap.set(item.key, item);
  }

  const newIssues: CurrentDetectedIssue[] = [];
  const worsenedIssues: DailyDeltaReport['worsenedIssues'] = [];
  const ongoingStableIssues: DailyDeltaReport['ongoingStableIssues'] = [];
  const currentSystemKeys = new Set<string>();

  for (const issue of currentIssues) {
    currentSystemKeys.add(issue.key);
    const prev = prevSystemMap.get(issue.key);
    if (!prev) {
      newIssues.push(issue);
      continue;
    }
    const daysOpen = Math.max(1, dateDiffDays(prev.firstSeenDate, reportDate) + 1);
    const remindCount = prev.lastSeenDate === reportDate ? prev.remindCount : prev.remindCount + 1;
    const severityUp = SEVERITY_RANK[issue.severity] > SEVERITY_RANK[prev.severity];
    const magnitudeUp = issue.magnitude !== undefined && prev.lastMagnitude !== undefined && issue.magnitude > prev.lastMagnitude;
    if (severityUp || magnitudeUp) {
      const reason = severityUp
        ? `级别从 ${prev.severity} 升至 ${issue.severity}`
        : `规模从 ${prev.lastMagnitude} 增至 ${issue.magnitude}`;
      worsenedIssues.push({ issue, prevDaysOpen: daysOpen, reason });
    } else if (daysOpen <= 1) {
      // Same-day rerun of an issue first seen today: treat as new for today's report.
      newIssues.push(issue);
    } else {
      ongoingStableIssues.push({
        issue,
        daysOpen,
        remindCount,
        firstSeenDate: prev.firstSeenDate,
      });
    }
  }

  const resolvedIssues: DailyDeltaReport['resolvedIssues'] = [];
  const unconfirmedIssues: DailyDeltaReport['unconfirmedIssues'] = [];
  for (const prev of prevSystemMap.values()) {
    if (currentSystemKeys.has(prev.key)) continue;
    if (canResolve(prev)) {
      resolvedIssues.push({
        key: prev.key,
        title: prev.title,
        daysOpen: prev.daysOpen,
        confirmedDays: prev.remindCount,
      });
    } else {
      unconfirmedIssues.push({ key: prev.key, title: prev.title, lastSeenDate: prev.lastSeenDate });
    }
  }

  const recentActionReminders: DailyDeltaReport['recentActionReminders'] = [];
  for (const item of prevTracked) {
    if (item.source !== 'action') continue;
    const inCooldown = Boolean(item.cooldownUntilDate);
    if (item.cooldownUntilDate && reportDate > item.cooldownUntilDate) continue;
    if (!inCooldown && dateDiffDays(item.lastSeenDate, reportDate) > ACTION_COOLDOWN_DAYS) continue;
    recentActionReminders.push({
      key: item.key,
      title: item.title,
      daysOpen: Math.max(1, dateDiffDays(item.firstSeenDate, reportDate) + 1),
      remindCount: item.remindCount,
      lastSeenDate: item.lastSeenDate,
      inCooldown,
    });
  }

  const nw = collected.facts.netWorth;
  const bigNetWorthMove = nw.status === 'ok' && nw.dailyChangeUsd !== null && (
    Math.abs(nw.dailyChangeUsd) >= 500
    || (nw.dailyChangePct !== null && Math.abs(nw.dailyChangePct) >= 0.8)
  );
  const isQuietDayHint = (
    newIssues.length === 0
    && worsenedIssues.length === 0
    && unconfirmedIssues.length === 0
    && collected.facts.dependencyIncidentsOpen === 0
    && collected.facts.moduleCounts.unavailable === 0
    && !bigNetWorthMove
    && metricChanges.length === 0
    && opportunitySignals.length === 0
  );

  return {
    reportDate,
    baselineDate: baseline?.reportDate ?? null,
    currentSnapshot,
    metricChanges,
    comparisonNotes,
    opportunitySignals,
    limitedSignals,
    newIssues,
    worsenedIssues,
    resolvedIssues,
    unconfirmedIssues,
    ongoingStableIssues,
    recentActionReminders,
    isQuietDayHint,
  };
}

/** Renders deterministic delta and anti-nagging tracker summary for prompt injection. */
export function formatDailyDeltaForPrompt(delta: DailyDeltaReport): string[] {
  const lines: string[] = [];
  if (delta.baselineDate) {
    lines.push(`数值对比基线日: ${delta.baselineDate} → ${delta.reportDate} | 今日节奏提示: ${delta.isQuietDayHint ? '【静默平稳日，请极简输出、无事留空】' : '【存在变动/事件/机会，请聚焦增量】'}`);
  } else {
    lines.push(`数值对比基线日: 无（首次建立结构化数值基线）| 今日节奏提示: ${delta.isQuietDayHint ? '【当前整体平稳，请极简输出、无事留空】' : '【存在变动/事件/机会，请聚焦核心】'}`);
  }

  if (delta.newIssues.length > 0) {
    lines.push('【今日新增异常（高关注，须核查是否列入 actionItems）】:');
    for (const issue of delta.newIssues) {
      lines.push(`- [${issue.severity} | key=${issue.key}] ${issue.title}${issue.metric ? `（${issue.metric}）` : ''}`);
    }
  }
  if (delta.worsenedIssues.length > 0) {
    lines.push('【明显恶化异常（须重新列入 actionItems）】:');
    for (const entry of delta.worsenedIssues) {
      lines.push(`- [${entry.issue.severity} | key=${entry.issue.key} | 首次发现后第${entry.prevDaysOpen}天] ${entry.issue.title}（${entry.reason}${entry.issue.metric ? `，当前 ${entry.issue.metric}` : ''}）`);
    }
  }
  if (delta.resolvedIssues.length > 0) {
    lines.push(`【较上次已消除】: ${delta.resolvedIssues.map(r => `${r.title}（曾确认 ${r.confirmedDays} 天）`).join('；')}`);
  }
  if (delta.unconfirmedIssues.length > 0) {
    lines.push('【状态未知（采集失败、降级或缺项，禁止推断已恢复或仍在持续）】');
    for (const item of delta.unconfirmedIssues) {
      lines.push(`- [key=${item.key} | 上次确认 ${item.lastSeenDate}] ${item.title}`);
    }
  }
  if (delta.ongoingStableIssues.length > 0) {
    const continuous = delta.ongoingStableIssues.every(entry => entry.daysOpen === entry.remindCount);
    const heading = continuous ? '持续存在但无恶化的旧项' : '今日确认且无恶化的旧项';
    lines.push(`【${heading}（自动降噪：严禁重复列入 high/medium actionItems，最多在 yesterdayComparison 一笔带过）】:`);
    for (const entry of delta.ongoingStableIssues) {
      const duration = entry.daysOpen === entry.remindCount ? `持续第 ${entry.daysOpen} 天` : '今日再次确认';
      lines.push(`- [key=${entry.issue.key} | 首次 ${entry.firstSeenDate} | ${duration} | 已追踪 ${entry.remindCount} 日] ${entry.issue.title}${entry.issue.metric ? `（${entry.issue.metric}）` : ''}`);
    }
  }
  if (delta.recentActionReminders.length > 0) {
    lines.push('【近 3 日已提醒过的待办（若今日无新进展或恶化，严禁再次写入 actionItems）】:');
    for (const item of delta.recentActionReminders) {
      lines.push(`- [key=${item.key} | 已提醒 ${item.remindCount} 日 | 最近 ${item.lastSeenDate}] ${item.title}`);
    }
  }
  if (delta.metricChanges.length > 0) {
    lines.push('【显著指标与盈亏变动】:');
    for (const item of delta.metricChanges) {
      lines.push(`- ${item.label}: ${item.detail}`);
    }
  } else if (delta.baselineDate) {
    lines.push('【显著指标与盈亏变动】: 仅在有可比读数的范围内未发现显著变化。');
  }
  if (delta.comparisonNotes.length > 0) {
    lines.push('【跨日对比口径降级说明（禁止自行用滚动窗口差值推算盈亏）】:');
    for (const note of delta.comparisonNotes) {
      lines.push(`- ${note}`);
    }
  }
  if (delta.opportunitySignals.length > 0) {
    lines.push('【临近交易窗口/极值信号】:');
    for (const sig of delta.opportunitySignals) {
      lines.push(`- ${sig}`);
    }
  }
  if (delta.limitedSignals.length > 0) {
    lines.push('【受限/不满足条件的极值读数（样本不足或缓存已过期，严禁写入 opportunities）】:');
    for (const sig of delta.limitedSignals) {
      lines.push(`- ${sig}`);
    }
  }
  return lines;
}

/** Updates persisted daily-report memory with new numeric baseline and anti-oscillation tracked items. */
export function updateMemoryWithReport(
  prev: DailyReportMemory,
  record: DailyReportRecord,
  collected: CollectedDailyContext,
  at: number,
): DailyReportMemory {
  const reportDate = record.reportDate;
  const currentSnapshot = extractMetricsSnapshot(collected);
  const { issues: currentIssues, canResolve, successTimes } = scanIssues(collected);

  // Advance previous-day baseline only when calendar date moves forward so same-day manual reruns keep cross-day diff.
  const prevDayMetricsSnapshot = prev.metricsSnapshot && prev.metricsSnapshot.reportDate < reportDate
    ? prev.metricsSnapshot
    : prev.prevDayMetricsSnapshot;

  const dayEntry: DailyReportMemoryDay = {
    date: reportDate,
    overallStatus: record.output.overallStatus,
    adjustedUsd: record.facts.netWorth.adjustedUsd,
    dailyChangeUsd: record.facts.netWorth.dailyChangeUsd,
    headline: record.output.headline,
  };
  const mergedDays = [dayEntry, ...prev.recentDays.filter(item => item.date !== reportDate)].slice(0, 7);

  const prevTracked = Array.isArray(prev.trackedItems) ? prev.trackedItems : [];
  const nextTracked: DailyReportTrackedItem[] = [];
  const systemKeySet = new Set<string>();

  // 1) System-detected issues are always driven by live collected facts (prevents every-other-day oscillation).
  for (const issue of currentIssues) {
    systemKeySet.add(issue.key);
    const observed = successTimes.has(issue.key) ? { lastSeenAt: collected.facts.collectedAt } : {};
    const existing = prevTracked.find(item => item.source === 'system' && item.key === issue.key);
    if (existing) {
      const daysOpen = Math.max(1, dateDiffDays(existing.firstSeenDate, reportDate) + 1);
      const remindCount = existing.lastSeenDate === reportDate ? existing.remindCount : existing.remindCount + 1;
      nextTracked.push({
        key: issue.key,
        source: 'system',
        title: issue.title,
        severity: issue.severity,
        firstSeenDate: existing.firstSeenDate,
        lastSeenDate: reportDate,
        ...observed,
        daysOpen,
        remindCount,
        ...(issue.metric ? { lastMetric: issue.metric } : {}),
        ...(issue.magnitude !== undefined ? { lastMagnitude: issue.magnitude } : {}),
      });
    } else {
      nextTracked.push({
        key: issue.key,
        source: 'system',
        title: issue.title,
        severity: issue.severity,
        firstSeenDate: reportDate,
        lastSeenDate: reportDate,
        ...observed,
        daysOpen: 1,
        remindCount: 1,
        ...(issue.metric ? { lastMetric: issue.metric } : {}),
        ...(issue.magnitude !== undefined ? { lastMagnitude: issue.magnitude } : {}),
      });
    }
  }

  // No new observation: keep the last confirmed reading without incrementing reminders or dating it today.
  for (const item of prevTracked) {
    if (item.source !== 'system' || systemKeySet.has(item.key) || canResolve(item)) continue;
    systemKeySet.add(item.key);
    nextTracked.push(item);
  }

  // 2) AI-authored action items: deduplicate against system keys and previous action items via key or bigram similarity.
  const prevActions = prevTracked.filter(item => item.source === 'action');
  const matchedPrevActionKeys = new Set<string>();

  for (const action of record.output.actionItems) {
    const rawKey = action.issueKey?.trim();
    if (rawKey && systemKeySet.has(rawKey)) continue;
    const normKey = normalizeActionKey(action.title, rawKey);
    if (systemKeySet.has(normKey)) continue;

    const existing = prevActions.find(item => !matchedPrevActionKeys.has(item.key) && item.key === normKey)
      ?? prevActions.find(item => !matchedPrevActionKeys.has(item.key) && jaccardBigrams(item.title, action.title) >= 0.65);

    if (existing) {
      if (nextTracked.some(item => item.key === existing.key)) continue;
      matchedPrevActionKeys.add(existing.key);
      const daysOpen = Math.max(1, dateDiffDays(existing.firstSeenDate, reportDate) + 1);
      const remindCount = existing.lastSeenDate === reportDate ? existing.remindCount : existing.remindCount + 1;
      nextTracked.push({
        key: existing.key,
        source: 'action',
        title: clip(action.title, 80),
        severity: action.priority,
        firstSeenDate: existing.firstSeenDate,
        lastSeenDate: reportDate,
        daysOpen,
        remindCount,
      });
    } else {
      if (nextTracked.some(item => item.key === normKey)) continue;
      nextTracked.push({
        key: normKey,
        source: 'action',
        title: clip(action.title, 80),
        severity: action.priority,
        firstSeenDate: reportDate,
        lastSeenDate: reportDate,
        daysOpen: 1,
        remindCount: 1,
      });
    }
  }

  // 3) Keep unmentioned action items in a 3-day cooldown window from lastSeenDate to prevent alternating-day nagging.
  for (const prevAct of prevActions) {
    if (matchedPrevActionKeys.has(prevAct.key)) continue;
    if (nextTracked.some(item => item.key === prevAct.key)) continue;
    const anchorDate = isValidCalendarDate(prevAct.lastSeenDate) ? prevAct.lastSeenDate : reportDate;
    const cooldownUntilDate = prevAct.cooldownUntilDate && isValidCalendarDate(prevAct.cooldownUntilDate)
      ? prevAct.cooldownUntilDate
      : shiftChinaDate(anchorDate, ACTION_COOLDOWN_DAYS);
    if (reportDate > cooldownUntilDate) continue;
    nextTracked.push({
      ...prevAct,
      cooldownUntilDate,
    });
  }

  nextTracked.sort((a, b) => {
    if (a.source !== b.source) return a.source === 'system' ? -1 : 1;
    const aActive = a.cooldownUntilDate ? 1 : 0;
    const bActive = b.cooldownUntilDate ? 1 : 0;
    if (aActive !== bActive) return aActive - bActive;
    if (SEVERITY_RANK[a.severity] !== SEVERITY_RANK[b.severity]) return SEVERITY_RANK[b.severity] - SEVERITY_RANK[a.severity];
    return b.daysOpen - a.daysOpen;
  });

  // Legacy openRisks / openActions kept populated only with real unresolved items for rollback compatibility.
  const openRisks: string[] = [];
  for (const issue of currentIssues.slice(0, 6)) {
    openRisks.push(`${issue.title}${issue.metric ? `（${issue.metric}）` : ''}`);
  }
  if (openRisks.length < 6 && record.output.systemHealth.status !== 'healthy' && record.output.systemHealth.summary) {
    openRisks.push(`系统(${record.output.systemHealth.status})：${record.output.systemHealth.summary.slice(0, 120)}`);
  }
  for (const sec of record.output.strategySections) {
    if (openRisks.length >= 8) break;
    if (sec.status !== 'healthy') {
      openRisks.push(`${sec.module}(${sec.status})：${sec.summary.slice(0, 120)}`);
    }
  }

  const openActions = record.output.actionItems
    .filter(item => item.priority === 'high' || item.priority === 'medium')
    .map(item => `[${item.priority}] ${item.title}：${item.detail.slice(0, 100)}`)
    .slice(0, 6);

  return {
    updatedAt: at,
    lastReportDate: reportDate,
    lastOverallStatus: record.output.overallStatus,
    lastHeadline: record.output.headline,
    openRisks: openRisks.slice(0, 8),
    openActions,
    recentDays: mergedDays,
    metricsSnapshot: currentSnapshot,
    prevDayMetricsSnapshot,
    trackedItems: nextTracked.slice(0, MAX_TRACKED_ITEMS),
  };
}
