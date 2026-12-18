// Explicit whitelist projections for newly exposed read-only token routes (docs/mcp.md).
// Every projector copies only named fields so future session-only fields, secrets, confirmation tokens,
// credential fingerprints, custom RPC/Blockscout URLs, raw account names, or retry mutation tokens
// can never leak to read-only tokens. All outputs still pass through `createRedactor`.
import type { ApyxExecStateView } from './apyx/exec-engine.ts';
import type { FlashLoopStateView } from './apyx/flash-loop-engine.ts';
import type { CapYtHistoryView, CapYtSnapshotView } from './cap-yt/model.ts';
import type { WickStateView } from './cex-wick/engine.ts';
import type { CexWickThreadView } from './cex-wick/http.ts';
import type { CexWickSetupView, UnsettledDbReport } from './cex-wick/setup.ts';
import type { CrossExLocalSnapshot } from './crossex/service.ts';
import type { ExDivStateView } from './exdiv-arb/types.ts';
import type { BackfillDetails, FundingArbDetailView, FundingArbStateView } from './funding-arb/types.ts';
import type { CrowdSecView } from './service/crowdsec.ts';
import type { TokenRegimeDetailView, TokenRegimeStateView, WatchedTokenSummaryView } from './token-regime/types.ts';

function shortHex(raw: string | null | undefined): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (/^0x[0-9a-fA-F]{12,}$/.test(trimmed)) {
    return `${trimmed.slice(0, 6)}…${trimmed.slice(-4)}`;
  }
  return trimmed.slice(0, 16);
}

/** Read-only projection for GET /api/crowdsec (system scope). Attacker IPs are aliased by `address` in `createRedactor`. */
export function readTokenCrowdSecView(view: CrowdSecView): unknown {
  const snap = view.snapshot;
  return {
    now: view.now,
    state: view.state,
    snapshot: snap === null ? null : {
      version: snap.version,
      sampledAt: snap.sampledAt,
      sshAlerts: snap.sshAlerts,
      lastAlert: snap.lastAlert,
      firewalls: snap.firewalls.map(f => ({
        id: f.id,
        lastPull: f.lastPull,
        firstReport: f.firstReport,
        lastReport: f.lastReport,
        reports: f.reports,
        processed: {
          packets: f.processed.packets,
          bytes: f.processed.bytes,
        },
        sources: f.sources.map(s => ({
          origin: s.origin,
          active: s.active,
          packets: s.packets,
          bytes: s.bytes,
        })),
        hours: f.hours.map(h => ({
          packets: h.packets,
          bytes: h.bytes,
        })),
      })),
      ...(snap.activity === undefined ? {} : {
        activity: snap.activity === null ? null : {
          moreBans: snap.activity.moreBans,
          moreAlerts: snap.activity.moreAlerts,
          bans: snap.activity.bans.map(b => ({
            decisionId: b.decisionId,
            alertId: b.alertId,
            address: b.address,
            origin: b.origin,
            country: b.country,
            asn: b.asn,
            network: b.network,
            scenario: b.scenario,
            events: b.events,
            at: b.at,
            until: b.until,
            start: b.start,
            end: b.end,
          })),
          alerts: snap.activity.alerts.map(a => ({
            alertId: a.alertId,
            address: a.address,
            country: a.country,
            asn: a.asn,
            network: a.network,
            scenario: a.scenario,
            events: a.events,
            at: a.at,
            start: a.start,
            end: a.end,
            banUntil: a.banUntil,
          })),
        },
      }),
    },
  };
}

/**
 * Read-only local projection for GET /api/crossex/state (portfolio scope, 0 external HTTP calls).
 * Drops credential fingerprint & sessionScope; maps UID into `accountId` and order/trade refs into redacted order fields.
 */
export function readTokenCrossExStateView(snap: CrossExLocalSnapshot): unknown {
  const job = snap.job;
  return {
    now: snap.now,
    localOnly: true,
    revision: snap.revision,
    configured: snap.configured,
    accountId: snap.accountUid ? `crossex:${snap.accountUid}` : null,
    bindingVersion: snap.bindingVersion,
    ledgerBlocked: snap.ledgerBlocked,
    working: snap.working,
    commanding: snap.commanding,
    inBatch: snap.inBatch,
    leverageBlocked: snap.leverageBlocked,
    pendingLeverage: snap.pendingLeverage === null ? null : {
      venue: snap.pendingLeverage.venue,
      target: snap.pendingLeverage.target,
      requestedAt: snap.pendingLeverage.requestedAt,
    },
    absentAfter: snap.absentAfter,
    ...(snap.conflictHandoffAfter !== undefined ? { conflictHandoffAfter: snap.conflictHandoffAfter } : {}),
    pendingId: snap.pendingId,
    pendingFill: snap.pendingFill,
    pendingPositive: snap.pendingPositive,
    pendingConflict: snap.pendingConflict,
    pendingTrades: [...snap.pendingTrades],
    ...(snap.iocId !== undefined ? { iocId: snap.iocId } : {}),
    ...(snap.iocFill !== undefined ? { iocFill: snap.iocFill } : {}),
    ...(snap.iocPositive !== undefined ? { iocPositive: snap.iocPositive } : {}),
    ...(snap.iocConflict !== undefined ? { iocConflict: snap.iocConflict } : {}),
    owned: {
      GATE: snap.owned.GATE,
      BINANCE: snap.owned.BINANCE,
      OKX: snap.owned.OKX,
    },
    job: job === null ? null : {
      id: job.id,
      status: job.status,
      message: job.message,
      done: job.done,
      ...(job.startOwned !== undefined ? { startOwned: job.startOwned } : {}),
      batches: job.batches,
      nextAt: job.nextAt,
      createdAt: job.createdAt,
      validUntil: job.validUntil,
      updatedAt: job.updatedAt,
      ...(job.pendingHedge === undefined ? {} : {
        pendingHedge: job.pendingHedge === null ? null : {
          gateFilled: job.pendingHedge.gateFilled,
          gateAvgPrice: job.pendingHedge.gateAvgPrice,
          hedgedQty: job.pendingHedge.hedgedQty,
          startedAt: job.pendingHedge.startedAt,
          attempts: job.pendingHedge.attempts,
          consecutiveRejects: job.pendingHedge.consecutiveRejects,
          ...(job.pendingHedge.lastKind !== undefined ? { lastKind: job.pendingHedge.lastKind } : {}),
          ...(job.pendingHedge.lastReason !== undefined ? { lastReason: job.pendingHedge.lastReason } : {}),
        },
      }),
      plan: {
        action: job.plan.action,
        short: job.plan.short,
        ...(job.plan.mode !== undefined ? { mode: job.plan.mode } : {}),
        qty: job.plan.qty,
        slice: job.plan.slice,
        intervalSec: job.plan.intervalSec,
        spreadBps: job.plan.spreadBps,
        slippageBps: job.plan.slippageBps,
        gateLeverage: job.plan.gateLeverage,
        shortLeverage: job.plan.shortLeverage,
        feeBps: job.plan.feeBps,
        dividend: job.plan.dividend,
      },
      pending: job.pending === null ? null : {
        ...(job.pending.orderType !== undefined ? { orderType: job.pending.orderType } : {}),
        ...(job.pending.tif !== undefined ? { tif: job.pending.tif } : {}),
        venue: job.pending.venue,
        side: job.pending.side,
        qty: job.pending.qty,
        price: job.pending.price,
        reduceOnly: job.pending.reduceOnly,
        clientOrderId: job.pending.text,
      },
      ...(job.ioc === undefined ? {} : {
        ioc: job.ioc === null ? null : {
          ...(job.ioc.orderType !== undefined ? { orderType: job.ioc.orderType } : {}),
          ...(job.ioc.tif !== undefined ? { tif: job.ioc.tif } : {}),
          venue: job.ioc.venue,
          side: job.ioc.side,
          qty: job.ioc.qty,
          price: job.ioc.price,
          reduceOnly: job.ioc.reduceOnly,
          clientOrderId: job.ioc.text,
        },
      }),
      lastOrders: job.lastOrders.map(o => ({
        orderId: o.id,
        clientOrderId: o.text,
        ...(o.orderType !== undefined ? { orderType: o.orderType } : {}),
        ...(o.tif !== undefined ? { tif: o.tif } : {}),
        venue: o.venue,
        side: o.side,
        qty: o.qty,
        price: o.price,
        reduceOnly: o.reduceOnly,
        status: o.status,
        terminal: o.terminal,
        filled: o.filled,
        average: o.average,
        at: o.at,
        ...(o.executedAmount !== undefined ? { executedAmount: o.executedAmount } : {}),
        ...(o.fee !== undefined ? { fee: o.fee } : {}),
        ...(o.feeCoin !== undefined ? { feeCoin: o.feeCoin } : {}),
        ...(o.rejection !== undefined ? { rejection: o.rejection } : {}),
      })),
    },
    notice: snap.notice,
  };
}

/**
 * Read-only projection for GET /api/exdiv-arb/state (portfolio scope, 0 network calls, 0 DB writes).
 * Drops raw account labels/masks (keeping configured/ready/mode flags); order IDs are masked via `ORDER_REF_FIELDS`.
 */
export function readTokenExDivStateView(view: ExDivStateView): unknown {
  return {
    now: view.now,
    settings: {
      mode: view.settings.mode,
      revision: view.settings.revision,
      binanceSource: view.settings.binanceSource,
      defaultNotionalUsd: view.settings.defaultNotionalUsd,
      maxSingleNotionalUsd: view.settings.maxSingleNotionalUsd,
      maxSlippageBp: view.settings.maxSlippageBp,
      maxQuoteAgeMs: view.settings.maxQuoteAgeMs,
      binanceTakerFeeBp: view.settings.binanceTakerFeeBp,
      hlTakerFeeBp: view.settings.hlTakerFeeBp,
      alertMinNetYieldBp: view.settings.alertMinNetYieldBp,
      alertOpportunityEnabled: view.settings.alertOpportunityEnabled,
      defaultExitHoldMinutes: view.settings.defaultExitHoldMinutes,
      exemptSymbolCount: view.settings.exemptSymbols.length,
      updatedAt: view.settings.updatedAt,
    },
    accounts: {
      binanceSource: view.accounts.binanceSource,
      oilBinanceAvailable: view.accounts.oilBinanceAvailable,
      dedicatedBinanceConfigured: view.accounts.dedicatedBinance.configured,
      dedicatedBinanceStatus: view.accounts.dedicatedBinance.status,
      dedicatedBinanceError: view.accounts.dedicatedBinance.error ?? null,
      hyperliquidXyzConfigured: view.accounts.hyperliquidXyz.configured,
      hyperliquidXyzStatus: view.accounts.hyperliquidXyz.status,
      hyperliquidXyzError: view.accounts.hyperliquidXyz.error ?? null,
      activeBinanceReady: view.accounts.activeBinanceReady,
      activeHlReady: view.accounts.activeHlReady,
    },
    events: view.events.map(row => ({
      event: {
        id: row.event.id,
        name: row.event.name,
        path: row.event.path,
        issuer: row.event.issuer,
        exDate: row.event.exDate,
        cutoffUtcMs: row.event.cutoffUtcMs,
        exemptionStatus: row.event.exemptionStatus,
        leg1: {
          venue: row.event.leg1.venue,
          symbol: row.event.leg1.symbol,
          openSide: row.event.leg1.openSide,
          dividendUsd: row.event.leg1.dividendUsd,
          notionalRatio: row.event.leg1.notionalRatio,
        },
        leg2: {
          venue: row.event.leg2.venue,
          symbol: row.event.leg2.symbol,
          openSide: row.event.leg2.openSide,
          dividendUsd: row.event.leg2.dividendUsd,
          notionalRatio: row.event.leg2.notionalRatio,
        },
        ...(row.event.binanceDividendUsd !== undefined ? { binanceDividendUsd: row.event.binanceDividendUsd } : {}),
        ...(row.event.capitalGainHighUsd !== undefined ? { capitalGainHighUsd: row.event.capitalGainHighUsd } : {}),
        builtin: row.event.builtin,
        enabled: row.event.enabled,
      },
      quote: row.quote === null ? null : {
        fetchedAt: row.quote.fetchedAt,
        stale: row.quote.stale,
        leg1: row.quote.leg1 ? {
          venue: row.quote.leg1.venue,
          symbol: row.quote.leg1.symbol,
          bid: row.quote.leg1.bid,
          ask: row.quote.leg1.ask,
          mid: row.quote.leg1.mid,
          markPrice: row.quote.leg1.markPrice,
          ...(row.quote.leg1.indexPrice !== undefined ? { indexPrice: row.quote.leg1.indexPrice } : {}),
          fundingRate: row.quote.leg1.fundingRate,
          fundingIntervalHours: row.quote.leg1.fundingIntervalHours,
          nextFundingTimeMs: row.quote.leg1.nextFundingTimeMs,
          receivedAt: row.quote.leg1.receivedAt,
        } : null,
        leg2: row.quote.leg2 ? {
          venue: row.quote.leg2.venue,
          symbol: row.quote.leg2.symbol,
          bid: row.quote.leg2.bid,
          ask: row.quote.leg2.ask,
          mid: row.quote.leg2.mid,
          markPrice: row.quote.leg2.markPrice,
          ...(row.quote.leg2.indexPrice !== undefined ? { indexPrice: row.quote.leg2.indexPrice } : {}),
          fundingRate: row.quote.leg2.fundingRate,
          fundingIntervalHours: row.quote.leg2.fundingIntervalHours,
          nextFundingTimeMs: row.quote.leg2.nextFundingTimeMs,
          receivedAt: row.quote.leg2.receivedAt,
        } : null,
        error: row.quote.error,
      },
      pricing: row.pricing,
      autoRule: row.autoRule === null ? null : {
        eventId: row.autoRule.eventId,
        enabled: row.autoRule.enabled,
        mode: row.autoRule.mode,
        sliceNotionalUsd: row.autoRule.sliceNotionalUsd,
        maxTotalNotionalUsd: row.autoRule.maxTotalNotionalUsd,
      },
      activeModes: row.activeModes,
      ...(row.autoEntryNeedsReview !== undefined ? { autoEntryNeedsReview: row.autoEntryNeedsReview } : {}),
      openPositionCount: row.openPositionCount,
      openNotionalLeg1Usd: row.openNotionalLeg1Usd,
    })),
    positions: view.positions.map(p => ({
      id: p.id,
      eventId: p.eventId,
      eventName: p.eventName,
      path: p.path,
      mode: p.mode,
      status: p.status,
      leg1Venue: p.leg1Venue,
      leg1Symbol: p.leg1Symbol,
      leg1Side: p.leg1Side,
      leg1Qty: p.leg1Qty,
      leg1EntryPrice: p.leg1EntryPrice,
      leg1ClosePrice: p.leg1ClosePrice,
      leg2Venue: p.leg2Venue,
      leg2Symbol: p.leg2Symbol,
      leg2Side: p.leg2Side,
      leg2Qty: p.leg2Qty,
      leg2EntryPrice: p.leg2EntryPrice,
      leg2ClosePrice: p.leg2ClosePrice,
      notionalLeg1Usd: p.notionalLeg1Usd,
      ...(p.initialLeg2NotionalUsd !== undefined ? { initialLeg2NotionalUsd: p.initialLeg2NotionalUsd } : {}),
      ...(p.mergedSlices !== undefined ? { mergedSlices: p.mergedSlices } : {}),
      estimatedPnlUsd: p.estimatedPnlUsd,
      realizedPnlUsd: p.realizedPnlUsd,
      attentionReason: p.attentionReason,
      openedAt: p.openedAt,
      closedAt: p.closedAt,
      updatedAt: p.updatedAt,
    })),
    recentJobs: view.recentJobs.map(j => ({
      id: j.id,
      eventId: j.eventId,
      positionId: j.positionId,
      action: j.action,
      mode: j.mode,
      source: j.source,
      status: j.status,
      notionalLeg1Usd: j.notionalLeg1Usd,
      message: j.message,
      legs: j.legs.map(l => ({
        legIndex: l.legIndex,
        venue: l.venue,
        symbol: l.symbol,
        side: l.side,
        reduceOnly: l.reduceOnly,
        requestedQty: l.requestedQty,
        filledQty: l.filledQty,
        avgPrice: l.avgPrice,
        limitPrice: l.limitPrice,
        status: l.status,
        clientOrderId: l.clientOrderId,
        remoteOrderId: l.remoteOrderId,
        error: l.error,
      })),
      createdAt: j.createdAt,
      updatedAt: j.updatedAt,
    })),
    busySymbols: [...view.busySymbols],
    attentionCount: view.attentionCount,
    lastRefreshAt: view.lastRefreshAt,
    lastRefreshError: view.lastRefreshError,
    ...(view.koruMonitor !== undefined ? { koruMonitor: view.koruMonitor } : {}),
    ...(view.koruRebalance !== undefined ? {
      koruRebalance: {
        config: view.koruRebalance.config,
        state: {
          lastAutoNyDate: view.koruRebalance.state.lastAutoNyDate,
          lastAutoOutcome: view.koruRebalance.state.lastAutoOutcome,
          lastAutoJobId: view.koruRebalance.state.lastAutoJobId,
          lastAutoAt: view.koruRebalance.state.lastAutoAt,
          lastAutoMessage: view.koruRebalance.state.lastAutoMessage,
        },
      },
    } : {}),
  };
}

/**
 * Read-only projection for GET /api/cap-yt (portfolio scope, 0 network calls).
 * Maps walletId -> `accountId` (aliased as `acct-*`), drops raw wallet names/labels, raw hedge IDs/account names/notes,
 * and static contract addresses (preventing alias table pollution).
 */
export function readTokenCapYtView(view: CapYtSnapshotView): unknown {
  return {
    generatedAt: view.generatedAt,
    stale: view.stale,
    staleAfterMs: view.staleAfterMs,
    assetStatus: {
      enabled: view.assetStatus.enabled,
      imported: view.assetStatus.imported,
      evmWalletCount: view.assetStatus.evmWalletCount,
      positionsStatus: view.assetStatus.positionsStatus,
      positionsError: view.assetStatus.positionsError,
    },
    campaign: { ...view.campaign },
    market: { ...view.market },
    position: { ...view.position },
    hedge: {
      autoShortCap: view.hedge.autoShortCap,
      manualShortCap: view.hedge.manualShortCap,
      totalHedgedCap: view.hedge.totalHedgedCap,
      weightedEntryPriceUsd: view.hedge.weightedEntryPriceUsd,
      hedgedNotionalUsd: view.hedge.hedgedNotionalUsd,
      hedgedUnrealizedPnlUsd: view.hedge.hedgedUnrealizedPnlUsd,
      coverageAccruedPct: view.hedge.coverageAccruedPct,
      coverageExpectedPct: view.hedge.coverageExpectedPct,
      netUnhedgedCap: view.hedge.netUnhedgedCap,
      lockedCapValueUsd: view.hedge.lockedCapValueUsd,
      positions: view.hedge.positions.map(p => ({
        source: p.source,
        venue: p.venue,
        symbol: p.symbol,
        qty: p.qty,
        entryPriceUsd: p.entryPriceUsd,
        markPriceUsd: p.markPriceUsd,
        notionalUsd: p.notionalUsd,
        unrealizedPnlUsd: p.unrealizedPnlUsd,
        updatedAt: p.updatedAt,
      })),
    },
    wallets: view.wallets.map(w => ({
      accountId: `cap-yt:${w.walletId}`,
      unreadable: w.unreadable,
      onchainYt: w.onchainYt,
      eligibleYt: w.eligibleYt,
      effectiveYt: w.effectiveYt,
      pendingEligibility: w.pendingEligibility,
      accruedCap: w.accruedCap,
      allocatedSharePct: w.allocatedSharePct,
      asOf: w.asOf,
      costUsd: w.costUsd,
      currentValueUsd: w.currentValueUsd,
      expectedYieldUsd: w.expectedYieldUsd,
      expectedRemainingCap: w.expectedRemainingCap,
      expectedTotalCap: w.expectedTotalCap,
      error: w.error,
    })),
    scenarios: view.scenarios,
    funding: view.funding,
    morpho: view.morpho,
    sources: view.sources,
    storage: view.storage,
  };
}

/** Read-only projection for GET /api/cap-yt/history (portfolio scope, 0 network calls). */
export function readTokenCapYtHistoryView(view: CapYtHistoryView): unknown {
  return {
    generatedAt: view.generatedAt,
    range: view.range,
    from: view.from,
    to: view.to,
    campaignPoints: view.campaignPoints,
    localSamples: view.localSamples,
    storage: view.storage,
  };
}

/**
 * Read-only projection for GET /api/funding-arb/state (public scope, 0 network calls).
 * For tokens without `portfolio` scope, strips ALL private watchlist presence/counts/IDs and `group === 'watch'` tracking stats.
 * Always strips free-text user `note`.
 */
export function readTokenFundingArbStateView(view: FundingArbStateView, includePortfolio: boolean): unknown {
  const kpi = includePortfolio ? view.kpi : (() => {
    const { watchlistCount: _wc, watchlistAlertCount: _wac, ...publicKpi } = view.kpi;
    return publicKpi;
  })();
  const rows = includePortfolio
    ? view.rows
    : view.rows.map(({ watchedId: _omitWatched, ...publicRow }) => publicRow);
  const tracking = !view.tracking || includePortfolio
    ? view.tracking
    : {
        ...view.tracking,
        stats: view.tracking.stats.filter(stat => stat.group !== 'watch'),
      };
  return {
    generatedAt: view.generatedAt,
    capturedAt: view.capturedAt,
    monitorSource: view.monitorSource,
    varSource: view.varSource,
    venues: view.venues,
    historyMeta: view.historyMeta,
    kpi,
    query: view.query,
    totalFiltered: view.totalFiltered,
    totalPages: view.totalPages,
    rows,
    backfill: view.backfill,
    tracking,
    ...(includePortfolio ? {
      watchlistCount: view.watchlist.length,
      watchlist: view.watchlist.map(w => ({
        record: {
          id: w.record.id,
          assetKey: w.record.assetKey,
          longVenue: w.record.longVenue,
          shortVenue: w.record.shortVenue,
          alertEnabled: w.record.alertEnabled,
          minGapAnnPct: w.record.minGapAnnPct,
          openSpreadTargetBps: w.record.openSpreadTargetBps,
          closeSpreadTargetBps: w.record.closeSpreadTargetBps,
          createdAt: w.record.createdAt,
          updatedAt: w.record.updatedAt,
        },
        status: w.status,
        statusNote: w.statusNote,
        opportunity: w.opportunity,
        betterLeg: w.betterLeg,
      })),
    } : {}),
    storageAvailable: view.storageAvailable,
    storageError: view.storageError,
  };
}

/** Read-only projection for GET /api/funding-arb/detail (public scope, 0 network calls). */
export function readTokenFundingArbDetailView(view: FundingArbDetailView, includePortfolio: boolean): unknown {
  const selectedPair = !view.selectedPair || includePortfolio
    ? view.selectedPair
    : (() => {
        const { watchedId: _omitWatched, ...publicPair } = view.selectedPair;
        return publicPair;
      })();
  return {
    generatedAt: view.generatedAt,
    capturedAt: view.capturedAt,
    assetKey: view.assetKey,
    symbol: view.symbol,
    category: view.category,
    hours: view.hours,
    window: view.window,
    execMode: view.execMode,
    varTier: view.varTier,
    paybackBasis: view.paybackBasis,
    legs: view.legs,
    selectedPair,
    betterLeg: view.betterLeg,
    history: view.history,
    settled: view.settled,
    depth: view.depth,
    tracking: view.tracking,
    ...(includePortfolio ? {
      watchlistMatchCount: view.watchlistMatches.length,
      watchlistMatches: view.watchlistMatches.map(m => ({
        id: m.id,
        assetKey: m.assetKey,
        longVenue: m.longVenue,
        shortVenue: m.shortVenue,
        alertEnabled: m.alertEnabled,
        minGapAnnPct: m.minGapAnnPct,
      })),
    } : {}),
  };
}

/** Read-only projection for GET /api/funding-arb/backfill (public scope, 0 network calls). Strips retry mutation tokens. */
export function readTokenFundingArbBackfillView(view: BackfillDetails): unknown {
  return {
    ...(view.breakdown !== undefined ? { breakdown: view.breakdown } : {}),
    at: view.at,
    total: view.total,
    page: view.page,
    pages: view.pages,
    items: view.items.map(item => ({
      venue: item.venue,
      symbol: item.symbol,
      base: item.base,
      listedAt: item.listedAt,
      from: item.from,
      to: item.to,
      ...(item.short !== undefined ? { short: item.short } : {}),
      limited: item.limited,
      ...(item.probeAt !== undefined ? { probeAt: item.probeAt } : {}),
      ...(item.recheck !== undefined ? { recheck: item.recheck } : {}),
      failures: item.failures.map(f => ({
        stage: f.stage,
        reason: f.reason,
        count: f.count,
        nextAt: f.nextAt,
        queued: f.queued,
      })),
      gaps: item.gaps,
      gapTotal: item.gapTotal,
      gapPage: item.gapPage,
      gapPages: item.gapPages,
      active: item.active,
    })),
  };
}

function projectWatchedTokenSummary(token: WatchedTokenSummaryView): Record<string, unknown> {
  // Drop user-entered `notes` and custom `chains[].blockscoutBaseUrl`; shorten public contract addresses so
  // public polling never floods the shared `read-token.json` alias table (`MAX_ALIASES = 5000`).
  const { notes: _omitNotes, chains, ...rest } = token;
  return {
    ...rest,
    chains: chains.map(c => ({
      chainId: c.chainId,
      tokenShort: shortHex(c.tokenAddress),
      decimals: c.decimals,
    })),
  };
}

/** Read-only projection for GET /api/token-regime/state (public scope, 0 network calls). */
export function readTokenTokenRegimeStateView(view: TokenRegimeStateView): unknown {
  return {
    generatedAt: view.generatedAt,
    samplingEnabled: view.samplingEnabled,
    storageAvailable: view.storageAvailable,
    storageError: view.storageError,
    perpSourceMode: view.perpSourceMode,
    sources: view.sources,
    kpis: view.kpis,
    radar: view.radar,
    watchlist: view.watchlist.map(projectWatchedTokenSummary),
  };
}

/**
 * Read-only projection for GET /api/token-regime/detail (public scope, 0 network calls).
 * Public on-chain contract/holder/transfer/pool addresses & txHashes use `shortHex` under non-identifier keys
 * so repeated public reads never pollute the shared `read-token.json` alias table (`MAX_ALIASES = 5000`).
 * User-entered `valuation.unlocks[].recipientAddress` remains redacted via `createRedactor`.
 */
export function readTokenTokenRegimeDetailView(view: TokenRegimeDetailView): unknown {
  const latestVal = view.valuation.latest;
  return {
    generatedAt: view.generatedAt,
    token: projectWatchedTokenSummary(view.token),
    range: view.range,
    interval: view.interval,
    ...(view.effectiveInterval !== undefined ? { effectiveInterval: view.effectiveInterval } : {}),
    series: view.series,
    oiVenues: view.oiVenues,
    regimeHistory: view.regimeHistory,
    perpQuotes: view.perpQuotes,
    perpVenueCoverage: view.perpVenueCoverage,
    onchain: {
      holders: view.onchain.holders.map(h => ({
        chainId: h.chainId,
        capturedAt: h.capturedAt,
        sourceMode: h.sourceMode,
        top10Pct: h.top10Pct,
        top20Pct: h.top20Pct,
        totalSupply: h.totalSupply,
        holders: h.holders.slice(0, 20).map(e => ({
          holderShort: shortHex(e.address),
          balanceTokens: e.balanceTokens,
          sharePct: e.sharePct,
          tagType: e.tagType,
          exchangeName: e.exchangeName,
        })),
      })),
      transfersTotal: view.onchain.transfers.length,
      transfers: view.onchain.transfers.slice(0, 60).map(t => ({
        chainId: t.chainId,
        txShort: shortHex(t.txHash),
        blockNumber: t.blockNumber,
        timestamp: t.timestamp,
        fromShort: shortHex(t.fromAddress),
        toShort: shortHex(t.toAddress),
        amountTokens: t.amountTokens,
        usdValue: t.usdValue,
        flowType: t.flowType,
        fromTagType: t.fromTagType,
        toTagType: t.toTagType,
      })),
      internalRebalanceCount24h: view.onchain.internalRebalanceCount24h,
      cexInflow1hUsd: view.onchain.cexInflow1hUsd,
      cexOutflow1hUsd: view.onchain.cexOutflow1hUsd,
      cexNetInflow1hUsd: view.onchain.cexNetInflow1hUsd,
      cexNetInflow24hUsd: view.onchain.cexNetInflow24hUsd,
      tagCount: view.onchain.tags.length,
      cursors: view.onchain.cursors.map(c => ({
        chainId: c.chainId,
        tokenShort: shortHex(c.tokenAddress),
        lastBlock: c.lastBlock,
        coveredFrom: c.coveredFrom,
        coveredTo: c.coveredTo,
        truncated: c.truncated,
        lastScanAt: c.lastScanAt,
        lastError: c.lastError,
      })),
    },
    dex: view.dex === null ? null : {
      bucketAt: view.dex.bucketAt,
      sampledAt: view.dex.sampledAt,
      liquidityUsd: view.dex.liquidityUsd,
      volumeM5: view.dex.volumeM5,
      volumeH1: view.dex.volumeH1,
      volumeH6: view.dex.volumeH6,
      volumeH24: view.dex.volumeH24,
      buysM5: view.dex.buysM5,
      sellsM5: view.dex.sellsM5,
      buysH1: view.dex.buysH1,
      sellsH1: view.dex.sellsH1,
      buysH24: view.dex.buysH24,
      sellsH24: view.dex.sellsH24,
      sellShareH1: view.dex.sellShareH1,
      buySellRatioH1: view.dex.buySellRatioH1,
      turnoverToLiqH1: view.dex.turnoverToLiqH1,
      pools: view.dex.pools.slice(0, 12).map(p => ({
        dexId: p.dexId,
        chainId: p.chainId,
        pairShort: shortHex(p.pairAddress),
        tokenShort: shortHex(p.tokenAddress),
        quoteSymbol: p.quoteSymbol,
        priceUsd: p.priceUsd,
        liquidityUsd: p.liquidityUsd,
        volumeH1: p.volumeH1,
        volumeH24: p.volumeH24,
        fdvUsd: p.fdvUsd,
      })),
    },
    valuation: {
      latest: latestVal === null ? null : {
        bucketAt: latestVal.bucketAt,
        sampledAt: latestVal.sampledAt,
        tvlUsd: latestVal.tvlUsd,
        fdvUsd: latestVal.fdvUsd,
        mcapUsd: latestVal.mcapUsd,
        tvlFdvRatio: latestVal.tvlFdvRatio,
        source: latestVal.source,
        ...(latestVal.fdvPool ? {
          fdvPool: {
            chainId: latestVal.fdvPool.chainId,
            tokenShort: shortHex(latestVal.fdvPool.tokenAddress),
            pairShort: shortHex(latestVal.fdvPool.pairAddress),
            sampledAt: latestVal.fdvPool.sampledAt,
          },
        } : {}),
      },
      unlocks: view.valuation.unlocks.map(u => ({
        id: u.id,
        tokenId: u.tokenId,
        unlockAt: u.unlockAt,
        amountTokens: u.amountTokens,
        pctCirculating: u.pctCirculating,
        category: u.category,
        pressureClass: u.pressureClass,
        recipientAddress: u.recipientAddress,
      })),
      realUnlock7dTokens: view.valuation.realUnlock7dTokens,
      realUnlock30dTokens: view.valuation.realUnlock30dTokens,
      realUnlock7dPct: view.valuation.realUnlock7dPct,
      realUnlock30dPct: view.valuation.realUnlock30dPct,
      nominalUnlock7dTokens: view.valuation.nominalUnlock7dTokens,
      nominalUnlock30dTokens: view.valuation.nominalUnlock30dTokens,
    },
  };
}

/**
 * Read-only summary projection for GET /api/apyx/exec/state (portfolio scope, 0 network calls).
 * Exposes execution health, anchor, summary, wallet/binance readiness, and sanitized active positions/orders
 * while hiding raw secrets/RPC URLs and masking wallet addresses & order/tx identifiers via `createRedactor`.
 */
export function readTokenApyxExecView(view: ApyxExecStateView): unknown {
  return {
    available: view.available,
    mode: view.mode,
    status: view.status,
    bootRecovered: view.bootRecovered,
    bootRecoveryError: view.bootRecoveryError,
    haltReason: view.haltReason,
    blockReason: view.blockReason,
    configRevision: view.configRevision,
    configUpdatedAt: view.configUpdatedAt,
    config: {
      maxTotalUsdc: view.config.maxTotalUsdc,
      hedgeRatio: view.config.hedgeRatio,
      exitTargetRatio: view.config.exitTargetRatio,
      maxDailyLossUsd: view.config.maxDailyLossUsd,
      kyberEnabled: view.config.kyberEnabled,
      kyberSharePct: view.config.kyberSharePct,
      apyUsdEnabled: view.config.apyUsdEnabled,
      enabledTierCount: view.config.tiers.filter(t => t.enabled).length,
      enabledApyTierCount: view.config.apyUsdTiers.filter(t => t.enabled).length,
    },
    anchor: view.anchor,
    summary: view.summary,
    liveReady: view.liveReady,
    liveBlockers: view.liveBlockers,
    wallet: {
      configured: view.wallet.configured,
      mode: view.wallet.mode,
      address: view.wallet.address,
      tradingAddress: view.wallet.tradingAddress,
      operatorAddress: view.wallet.operatorAddress,
      vaultAddress: view.wallet.vaultAddress,
      expectedOwner: view.wallet.expectedOwner,
      approveSupported: view.wallet.approveSupported,
      rpcHost: view.wallet.rpcHost,
      customRpc: view.wallet.customRpc,
      error: view.wallet.error,
      onchainError: view.wallet.onchainError,
      onchain: view.wallet.onchain ? {
        blockNumber: view.wallet.onchain.blockNumber,
        blockTimestamp: view.wallet.onchain.blockTimestamp,
        nonce: view.wallet.onchain.nonce,
        ethWei: view.wallet.onchain.ethWei,
        usdcBalanceRaw: view.wallet.onchain.usdcBalanceRaw,
        apxBalanceRaw: view.wallet.onchain.apxBalanceRaw,
        ...(view.wallet.onchain.apyBalanceRaw !== undefined ? { apyBalanceRaw: view.wallet.onchain.apyBalanceRaw } : {}),
        checkedAt: view.wallet.onchain.checkedAt,
      } : null,
      vault: view.wallet.vault ? {
        paused: view.wallet.vault.paused,
        codeVerified: view.wallet.vault.codeVerified,
        codeHashMismatch: view.wallet.vault.codeHashMismatch,
        codeMissing: view.wallet.vault.codeMissing,
        operatorMatches: view.wallet.vault.operatorMatches,
        ownerSeparationOk: view.wallet.vault.ownerSeparationOk,
        protocolMatches: view.wallet.vault.protocolMatches,
        pairMatches: view.wallet.vault.pairMatches,
        domainMatches: view.wallet.vault.domainMatches,
        ...(view.wallet.vault.vaultVersion !== undefined ? { vaultVersion: view.wallet.vault.vaultVersion } : {}),
        vaultEthWei: view.wallet.vault.vaultEthWei,
        orderEpoch: view.wallet.vault.orderEpoch,
        checkedAt: view.wallet.vault.checkedAt,
        error: view.wallet.vault.error,
      } : null,
      pendingApproveCount: view.wallet.pendingApproves.length,
      pendingVaultTxCount: view.wallet.pendingVaultTxs.length,
    },
    binance: {
      configured: view.binance.configured,
      accountId: view.binance.accountId,
      accountMode: view.binance.accountMode,
      symbol: view.binance.symbol,
      book: view.binance.book,
      l205BlockedReason: view.binance.l205BlockedReason,
    },
    ...(view.kyber ? {
      kyber: {
        enabled: view.kyber.enabled,
        sharePct: view.kyber.sharePct,
        vaultReady: view.kyber.vaultReady,
        provisionalHedgeEnabled: view.kyber.provisionalHedgeEnabled,
        maxUnhedgedDustUsd: view.kyber.maxUnhedgedDustUsd,
        apiFreeze: view.kyber.apiFreeze,
        activeOrderCount: view.kyber.activeOrders.length,
        activeBuyNotionalUsdc: view.kyber.activeBuyNotionalUsdc,
        dustUsdc: view.kyber.dustUsdc,
      },
    } : {}),
    activeOrderCount: view.activeOrders.length,
    activeOrders: view.activeOrders.slice(0, 20).map(o => ({
      orderUid: o.orderUid,
      mode: o.mode,
      side: o.side,
      baseAsset: o.baseAsset ?? 'apxUSD',
      status: o.status,
      sellAmountRaw: o.sellAmountRaw,
      buyAmountRaw: o.buyAmountRaw,
      executedSellRaw: o.executedSellRaw,
      executedBuyRaw: o.executedBuyRaw,
      limitPriceUsd: o.limitPriceUsd,
      discountPct: o.discountPct,
      validTo: o.validTo,
      createdAt: o.createdAt,
      updatedAt: o.updatedAt,
      error: o.error,
    })),
    activePositions: view.activePositions.slice(0, 30).map(p => ({
      id: p.id,
      mode: p.mode,
      status: p.status,
      venue: p.venue ?? 'cow',
      baseAsset: p.baseAsset ?? 'apxUSD',
      apxQtyRaw: p.apxQtyRaw,
      apxSoldRaw: p.apxSoldRaw,
      entryUsdcRaw: p.entryUsdcRaw,
      exitUsdcRaw: p.exitUsdcRaw,
      entryAvgPriceUsd: p.entryAvgPriceUsd,
      exitAvgPriceUsd: p.exitAvgPriceUsd,
      anchorCrAtEntry: p.anchorCrAtEntry,
      hedgeRatio: p.hedgeRatio,
      targetStrcQty: p.targetStrcQty,
      hedgedStrcQty: p.hedgedStrcQty,
      unwoundStrcQty: p.unwoundStrcQty,
      hedgeAvgPrice: p.hedgeAvgPrice,
      unwindAvgPrice: p.unwindAvgPrice,
      hedgeFeeUsd: p.hedgeFeeUsd,
      realizedPnlUsd: p.realizedPnlUsd,
      attentionReason: p.attentionReason,
      openedAt: p.openedAt,
      closedAt: p.closedAt,
      updatedAt: p.updatedAt,
    })),
    ...(view.autoResume ? { autoResume: view.autoResume } : {}),
    updatedAt: view.updatedAt,
  };
}

/**
 * Read-only summary projection for GET /api/apyx/flash-loop/state (portfolio scope, 0 network calls).
 * Explicitly strips custom `rpcUrls` and `builderEndpoints` from config, and relies on `createRedactor`
 * to mask vault/operator/owner addresses, rpcHost/wsRpcHost, and tx/order references.
 */
export function readTokenApyxFlashLoopView(view: FlashLoopStateView): unknown {
  return {
    status: view.status,
    mode: view.mode,
    revision: view.revision,
    haltReason: view.haltReason,
    ...(view.haltKind !== undefined ? { haltKind: view.haltKind } : {}),
    ...(view.emergencyPauseState !== undefined ? { emergencyPauseState: view.emergencyPauseState } : {}),
    lastError: view.lastError,
    lastBlockNumber: view.lastBlockNumber,
    lastTickAt: view.lastTickAt,
    updatedAt: view.updatedAt,
    config: {
      enabled: view.config.enabled,
      marketKey: view.config.marketKey,
      minDiscountPct: view.config.minDiscountPct,
      maxDiscountPct: view.config.maxDiscountPct,
      targetExitCrRatioPct: view.config.targetExitCrRatioPct,
      equityPerTradeUsdc: view.config.equityPerTradeUsdc,
      maxTotalDebtUsdc: view.config.maxTotalDebtUsdc,
      targetSafeLtvPct: view.config.targetSafeLtvPct,
      offHoursMaxSafeLtvPct: view.config.offHoursMaxSafeLtvPct,
      emergencyDeLoopLtvPct: view.config.emergencyDeLoopLtvPct,
      submitMode: view.config.submitMode,
      enableBinanceHedge: view.config.enableBinanceHedge,
      hedgeRatio: view.config.hedgeRatio,
      mevShareEnabled: view.config.mevShareEnabled,
      customRpcCount: view.config.rpcUrls.length,
      builderCount: view.config.builderEndpoints.length,
    },
    watcher: {
      state: view.watcher.state,
      wsConfigured: view.watcher.wsConfigured,
      wsConnected: view.watcher.wsConnected,
      ...(view.watcher.logsSubscribed !== undefined ? { logsSubscribed: view.watcher.logsSubscribed } : {}),
      fallbackPolling: view.watcher.fallbackPolling,
      lastBlockNumber: view.watcher.lastBlockNumber,
      lastBlockAt: view.watcher.lastBlockAt,
      lastSource: view.watcher.lastSource,
      reconnectAttempts: view.watcher.reconnectAttempts,
      lastError: view.watcher.lastError,
    },
    wallet: {
      configured: view.wallet.configured,
      vaultAddress: view.wallet.vaultAddress,
      operatorAddress: view.wallet.operatorAddress,
      expectedOwner: view.wallet.expectedOwner,
      marketId: view.wallet.marketId,
      rpcHost: view.wallet.rpcHost,
      wsRpcHost: view.wallet.wsRpcHost,
      flashbotsIdentityAddress: view.wallet.flashbotsIdentityAddress,
      onchain: view.wallet.onchain ? {
        chainId: view.wallet.onchain.chainId,
        blockNumber: view.wallet.onchain.blockNumber,
        blockTimestamp: view.wallet.onchain.blockTimestamp,
        baseFeePerGasWei: view.wallet.onchain.baseFeePerGasWei,
        operatorNonce: view.wallet.onchain.operatorNonce,
        operatorEthWei: view.wallet.onchain.operatorEthWei,
        codeVerified: view.wallet.onchain.codeVerified,
        codeHashMismatch: view.wallet.onchain.codeHashMismatch,
        codeMissing: view.wallet.onchain.codeMissing,
        stateReadUnauthorized: view.wallet.onchain.stateReadUnauthorized,
        marketMatches: view.wallet.onchain.marketMatches,
        ...(view.wallet.onchain.marketKey !== undefined ? { marketKey: view.wallet.onchain.marketKey } : {}),
        operatorMatches: view.wallet.onchain.operatorMatches,
        ownerSeparationOk: view.wallet.onchain.ownerSeparationOk,
        paraswapAllowed: view.wallet.onchain.paraswapAllowed,
        pendleAllowed: view.wallet.onchain.pendleAllowed,
        ...(view.wallet.onchain.curveNgAllowed !== undefined ? { curveNgAllowed: view.wallet.onchain.curveNgAllowed } : {}),
        ...(view.wallet.onchain.adapterAllowed !== undefined ? { adapterAllowed: view.wallet.onchain.adapterAllowed } : {}),
        vaultEthWei: view.wallet.onchain.vaultEthWei,
        apxBalance: view.wallet.onchain.apxBalance,
        vaultRate18: view.wallet.onchain.vaultRate18,
        cappedCr1e8: view.wallet.onchain.cappedCr1e8,
        cappedCrUpdatedAtMs: view.wallet.onchain.cappedCrUpdatedAtMs,
        ...(view.wallet.onchain.inlineBorrowApyPct !== undefined ? { inlineBorrowApyPct: view.wallet.onchain.inlineBorrowApyPct } : {}),
        vaultState: view.wallet.onchain.vaultState ? {
          paused: view.wallet.onchain.vaultState.paused,
          loanDecimals: view.wallet.onchain.vaultState.loanDecimals,
          collateralDecimals: view.wallet.onchain.vaultState.collateralDecimals,
          lltv: view.wallet.onchain.vaultState.lltv,
          remainingEquityBudget: view.wallet.onchain.vaultState.remainingEquityBudget,
        } : null,
        positionState: view.wallet.onchain.positionState ? {
          collateral: view.wallet.onchain.positionState.collateral,
          borrowShares: view.wallet.onchain.positionState.borrowShares,
          debt: view.wallet.onchain.positionState.debt,
          oraclePrice: view.wallet.onchain.positionState.oraclePrice,
          ltvBps: view.wallet.onchain.positionState.ltvBps,
          healthFactor1e4: view.wallet.onchain.positionState.healthFactor1e4,
          loanBalance: view.wallet.onchain.positionState.loanBalance,
          collateralBalance: view.wallet.onchain.positionState.collateralBalance,
          morphoAvailableLoan: view.wallet.onchain.positionState.morphoAvailableLoan,
        } : null,
        checkedAt: view.wallet.onchain.checkedAt,
        error: view.wallet.onchain.error,
      } : null,
      pendingFinalityTxCount: view.wallet.pendingFinalityTxCount ?? 0,
      lastError: view.wallet.lastError,
    },
    binance: {
      configured: view.binance.configured,
      account: view.binance.account,
      symbol: view.binance.symbol,
      externalConflict: view.binance.externalConflict,
    },
    morpho: view.morpho,
    anchor: view.anchor,
    stats: view.stats,
    blockers: view.blockers,
    activePositionCount: view.activePositions.length,
    activePositions: view.activePositions.slice(0, 20).map(p => ({
      id: p.id,
      mode: p.mode,
      status: p.status,
      marketKey: p.marketKey ?? 'apyusd-usdc',
      equityUsdc: p.equityUsdc,
      collateralApy: p.collateralApy,
      debtUsdc: p.debtUsdc,
      entryPriceUsdc: p.entryPriceUsdc,
      entryAnchorCr: p.entryAnchorCr,
      entryVaultRate: p.entryVaultRate,
      routerUsed: p.routerUsed,
      hedgeSymbol: p.hedgeSymbol,
      hedgeRatio: p.hedgeRatio,
      targetHedgeQty: p.targetHedgeQty,
      hedgeQty: p.hedgeQty,
      unwoundHedgeQty: p.unwoundHedgeQty,
      realizedPnlUsdc: p.realizedPnlUsdc,
      attentionReason: p.attentionReason,
      createdAt: p.createdAt,
      closedAt: p.closedAt,
      updatedAt: p.updatedAt,
    })),
    recentTxCount: view.recentTxs.length,
    recentTxs: view.recentTxs.slice(0, 10).map(tx => ({
      txHash: tx.txHash,
      kind: tx.kind,
      status: tx.status,
      blockNumber: tx.blockNumber,
      error: tx.error,
      createdAt: tx.createdAt,
      updatedAt: tx.updatedAt,
    })),
    unlockCount: view.unlocks.length,
    ...(view.autoResume ? { autoResume: view.autoResume } : {}),
  };
}

/**
 * Read-only summary projection for GET /api/cex-wick/state (portfolio scope, 0 network calls).
 * Explicitly strips `setup.confirmToken`, raw account names/IDs/masks, and any unknown future fields.
 */
export function readTokenCexWickStateView(
  raw: (WickStateView & CexWickThreadView & { setup: CexWickSetupView })
    | { setup: CexWickSetupView; legacyAsterNotice?: UnsettledDbReport | null }
    | WickStateView,
): unknown {
  const rec = raw as Partial<WickStateView & CexWickThreadView & { setup: CexWickSetupView; legacyAsterNotice?: UnsettledDbReport | null }>;
  const setup = rec.setup ? {
    stage: rec.setup.stage,
    managed: rec.setup.managed,
    observeOnly: rec.setup.observeOnly,
    liveReady: rec.setup.liveReady,
    gateConfigured: rec.setup.gate.configured,
    gateSource: rec.setup.gate.source,
    bitgetConfigured: rec.setup.bitget.configured,
    bitgetSource: rec.setup.bitget.source,
    binanceSource: rec.setup.binanceSource,
    binanceAccountMode: rec.setup.binanceAccountMode,
    engineHalted: rec.setup.engineHalted,
    error: rec.setup.error,
    updatedAt: rec.setup.updatedAt,
  } : undefined;

  if (rec.status === undefined) {
    return {
      ...(setup ? { setup } : {}),
      ...(rec.legacyAsterNotice !== undefined ? { legacyAsterNotice: rec.legacyAsterNotice } : {}),
    };
  }

  const projectVenue = (v: WickStateView['venues']['gate']) => ({
    venue: v.venue,
    configured: v.configured,
    liveReady: v.liveReady,
    enabled: v.enabled,
    accountId: v.accountId ? `${v.venue}:${v.accountId}` : null,
    source: v.source,
    availableUsd: v.availableUsd,
    marginUsd: v.marginUsd,
    freeRatio: v.freeRatio,
    balanceUpdatedAt: v.balanceUpdatedAt,
    streamHealthy: v.streamHealthy,
    wsOutageGuarded: v.wsOutageGuarded,
    marginGuarded: v.marginGuarded,
    publicFeedHealth: v.publicFeedHealth,
    privateStreamHealth: v.privateStreamHealth,
    activeOrders: v.activeOrders,
    activeOrderNotionalUsd: v.activeOrderNotionalUsd,
    openPositions: v.openPositions,
    dailyStats: v.dailyStats,
    budgetSummary: v.budgetSummary,
    pausedReason: v.pausedReason,
  });

  return {
    observeOnly: rec.observeOnly,
    mode: rec.mode,
    status: rec.status,
    configRevision: rec.configRevision,
    haltReason: rec.haltReason ?? null,
    pauseReason: rec.pauseReason ?? null,
    lossCooldownUntil: rec.lossCooldownUntil ?? null,
    recoveryNotice: rec.recoveryNotice ?? null,
    legacyAsterNotice: rec.legacyAsterNotice ?? null,
    wsOutageGuarded: rec.wsOutageGuarded,
    marginGuarded: rec.marginGuarded,
    account: rec.account ? {
      gateSource: rec.account.gateSource,
      bitgetSource: rec.account.bitgetSource,
      binanceSource: rec.account.binanceSource,
    } : undefined,
    venues: rec.venues ? {
      gate: projectVenue(rec.venues.gate),
      bitget: projectVenue(rec.venues.bitget),
    } : undefined,
    balances: rec.balances,
    health: rec.health,
    universe: rec.universe,
    activeQuotes: rec.activeQuotes,
    positions: rec.positions,
    attentionPositions: rec.attentionPositions,
    dailyStats: rec.dailyStats,
    todayStats: rec.todayStats,
    marginBudget: rec.marginBudget,
    recording: rec.recording,
    ...(rec.thread ? { thread: rec.thread } : {}),
    ...(setup ? { setup } : {}),
    updatedAt: rec.updatedAt,
  };
}
