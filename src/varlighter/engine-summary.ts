// 日报读取少量明细。两个入口共享预测挂单、双边挂单和下单测速摘要。
import type { ArbConfig } from './arb-adaptive.ts';
import type { BinanceScalpFeedStatus } from './binance-scalp-feed.ts';
import type { DoubleMakerConfig, DoubleMakerPersistedState } from './double-maker.ts';
import type { LivePosition, LiveTrader } from './live.ts';
import type { createMakerEngine } from './maker-engine.ts';
import type { PairInfo } from './model.ts';
import type { ScalpTrader } from './scalp-live.ts';
import type { LivePositionMark, OrderBenchView, ScalpLiveView } from './views.ts';

export function liveReportSummary(base: ReturnType<LiveTrader['view']>, keysProblem: string | null, signerProblem: () => string | null,
  liveMarkOf: (position: LivePosition, time: number) => LivePositionMark) {
  const positions = base.positions.slice(0, 10);
  return {
    settings: { on: base.settings.on },
    halt: base.halt,
    paused: base.paused,
    keysProblem,
    signerProblem: signerProblem(),
    positions,
    marks: Object.fromEntries(positions.map(position => [position.id, liveMarkOf(position, base.now)])),
    todayNetUsd: base.todayNetUsd,
    totals: base.totals,
    outcomes: base.outcomes,
    ...(base.breakdown ? { breakdown: { byDay: base.breakdown.byDay.slice(0, 7) } } : {}),
  };
}

export function scalpReportSummary(base: ReturnType<ScalpTrader['view']>, stats: () => ScalpLiveView['stats'] | null, leadFeed: () => BinanceScalpFeedStatus) {
  return {
    config: { on: base.config.on },
    halt: base.halt,
    paused: base.paused,
    positions: base.positions.slice(0, 10),
    todayNetUsd: base.todayNetUsd,
    totals: base.totals,
    stats: stats(),
    leadFeed: leadFeed(),
  };
}

interface ArbReportSources {
  pairs: readonly PairInfo[];
  readonly arbConfig: Pick<ArbConfig, 'enabled' | 'pairs'>;
  allOpen: readonly LivePosition[];
  strategyOf(position: LivePosition): { notionalUsd: number };
  viewArbTotals(time: number): { todayNetUsd: number; totalNetUsd: number; trades: number; wins: number };
  liveTrader: Pick<LiveTrader, 'settings' | 'halt'> | null;
}

export function arbReportSummary(time: number, sources: ArbReportSources) {
  const { pairs, allOpen, strategyOf, viewArbTotals, liveTrader } = sources;
  const candidatePairs = pairs.filter(pair => pair.a.venue !== 'var' && pair.b.venue !== 'var' && pair.identity !== 'mismatch');
  const activeArbSet = new Set(sources.arbConfig.enabled ? sources.arbConfig.pairs : []);
  const arbOpen = allOpen.filter(item => item.strategy?.arb === true);
  const arbOpenNotionalUsd = arbOpen.reduce((sum, item) => sum + strategyOf(item).notionalUsd, 0);
  const { todayNetUsd: arbTodayNetUsd, totalNetUsd: arbTotalNetUsd, trades: arbTrades, wins: arbWins } = viewArbTotals(time);
  return {
    config: { enabled: sources.arbConfig.enabled },
    liveOn: liveTrader?.settings().on ?? false,
    liveHalt: liveTrader?.halt() ?? null,
    summary: {
      selectedPairs: activeArbSet.size,
      openPositions: arbOpen.length,
      openNotionalUsd: arbOpenNotionalUsd,
      todayNetUsd: arbTodayNetUsd,
      totalNetUsd: arbTotalNetUsd,
      trades: arbTrades,
      wins: arbWins,
    },
    candidateCount: candidatePairs.length,
    activeCount: activeArbSet.size,
  };
}

export function doubleMakerSummary(doubleMakerPersisted: DoubleMakerPersistedState | null, doubleMakerCfg: Pick<DoubleMakerConfig, 'enabled'>,
  pairsByKey: ReadonlyMap<string, PairInfo>, parseDoubleMakerVenues: (key: string) => { hlVenue: 'entropy' | 'xyz'; lighterVenue: 'lighter' | 'rh' } | null) {
  const pairEntries = Object.entries(doubleMakerPersisted?.pairs ?? {});
  let activeOrderCount = 0;
  let pendingCount = 0;
  let attentionCount = 0;
  const positions: Array<{
    pairKey: string;
    symbol: string;
    hlVenue: 'entropy' | 'xyz';
    lighterVenue: 'lighter' | 'rh';
    hlQty: number;
    lighterQty: number;
    hlNotionalUsd: number;
    lighterNotionalUsd: number;
    phase: string;
    unhedged: boolean;
  }> = [];
  for (const [pk, st] of pairEntries) {
    const venues = parseDoubleMakerVenues(pk);
    const hlVenue = st.hlVenue ?? venues?.hlVenue ?? 'entropy';
    const lighterVenue = st.lighterVenue ?? venues?.lighterVenue ?? 'lighter';
    if (st.phase === 'attention') attentionCount++;
    if (st.phase === 'pending_reconcile') pendingCount++;
    for (const ord of st.orders) {
      if (ord.status === 'sending' || ord.status === 'resting' || ord.status === 'canceling') activeOrderCount++;
      if (ord.status === 'unknown') {
        activeOrderCount++;
        pendingCount++;
      }
    }
    const hlAnchor = st.closeAnchored ? (st.closeAnchorHlBase ?? 0) : 0;
    const ltAnchor = st.closeAnchored ? (st.closeAnchorLtBase ?? 0) : 0;
    const hlInFlight = st.orders.filter(o => o.leg === 'hl').reduce((s, o) => s + (o.side === 'buy' ? 1 : -1) * o.filledQty, 0);
    const ltInFlight = st.orders.filter(o => o.leg === 'lighter').reduce((s, o) => s + (o.side === 'buy' ? 1 : -1) * o.filledQty, 0);
    const hlQty = hlAnchor + (st.settledHlBase ?? 0) + hlInFlight;
    const ltQty = ltAnchor + (st.settledLtBase ?? 0) + ltInFlight;
    if (Math.abs(hlQty) > 1e-9 || Math.abs(ltQty) > 1e-9) {
      const pairInfo = pairsByKey.get(pk);
      const ratio = pairInfo?.ratio ?? 1;
      const hlLeg = pairInfo ? (pairInfo.a.venue === hlVenue ? pairInfo.a : pairInfo.b) : null;
      const ltLeg = pairInfo ? (pairInfo.a.venue === lighterVenue ? pairInfo.a : pairInfo.b) : null;
      const hlPx = (st.lastHlMidPx && st.lastHlMidPx > 0 ? st.lastHlMidPx : null) ?? hlLeg?.market.mark ?? 0;
      const ltPx = (st.lastLtMidPx && st.lastLtMidPx > 0 ? st.lastLtMidPx : null) ?? ltLeg?.market.mark ?? 0;
      const unhedged = Math.abs(hlQty + ltQty * ratio) > 1e-6
        || st.phase === 'attention'
        || st.phase === 'passive_rebalance'
        || st.phase === 'ioc_hedging';
      positions.push({
        pairKey: pk,
        symbol: st.symbol,
        hlVenue,
        lighterVenue,
        hlQty,
        lighterQty: ltQty,
        hlNotionalUsd: Math.abs(hlQty) * hlPx,
        lighterNotionalUsd: Math.abs(ltQty) * ltPx,
        phase: st.phase,
        unhedged,
      });
    }
  }
  return {
    config: { enabled: doubleMakerCfg.enabled },
    activeOrderCount,
    pendingCount,
    attentionCount,
    positionCount: positions.length,
    positions,
  };
}

export function orderBenchSummary(bv: OrderBenchView | null) {
  return {
    activeRunId: bv?.active?.id ?? null,
    pendingCount: bv?.pending.length ?? 0,
    storageError: bv?.ledgerUnavailable ? '下单测速账本不可用' : null,
  };
}

interface OverviewExtras {
  maker: ReturnType<ReturnType<typeof createMakerEngine>['overviewSummary']>;
  doubleMaker: ReturnType<typeof doubleMakerSummary>;
  orderBench: ReturnType<typeof orderBenchSummary>;
}

/** 驾驶舱跳过日报的准入判断、估值和历史分组。保留完整活跃持仓列表及下单测速的既有读取。 */
export function buildOverviewSummary(time: number, liveTrader: Pick<LiveTrader, 'settings' | 'halt' | 'active'> | null,
  scalpTrader: Pick<ScalpTrader, 'config' | 'halt' | 'active'> | null, arbEnabled: () => boolean, extras: () => OverviewExtras) {
  const liveOn = liveTrader?.settings().on ?? false;
  const liveHalt = liveTrader?.halt() ?? null;
  return {
    now: time,
    live: liveTrader ? {
      settings: { on: liveOn },
      halt: liveHalt,
      positions: liveTrader.active(),
    } : null,
    scalp: scalpTrader ? {
      config: { on: scalpTrader.config().on },
      halt: scalpTrader.halt(),
      positions: scalpTrader.active(),
    } : null,
    arb: {
      config: { enabled: arbEnabled() },
      liveOn,
      liveHalt,
    },
    ...extras(),
  };
}
