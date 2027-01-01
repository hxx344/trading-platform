// 账户资产、成交和资金费展示。读取已有快照，按当前账户指纹筛选，刷新与凭据检查留在引擎。
import { lighterAccountIndicesOf, type DexAccountsState } from '../dex/keys.ts';
import type { createAccountCurveReader } from './account-curve-cache.ts';
import { sampleExtrema } from './account-curves.ts';
import { ACCOUNT_HISTORY_LIMIT, ACCOUNT_HISTORY_WINDOW_MS, ACCOUNT_VENUES, ACCOUNT_VENUE_NAMES, COLLATERAL_ASSET,
  type AccountFunding, type AccountHistorySnapshot, type AccountSnapshot, type AccountTrade, type AccountVenue } from './accounts.ts';
import { ACCOUNT_STALE_MS, ACCOUNT_HISTORY_STALE_MS, ACCOUNT_MANUAL_REFRESH_COOLDOWN_MS, reject, type VenueRuntime } from './engine-shared.ts';
import type { LighterAccountTierStatus } from './lighter-tier.ts';
import type { LiveTrader } from './live.ts';
import { accountHashOf } from './livekeys.ts';
import { VENUE_NAMES, hyperliquidCoinOf, isHyperliquidVenue, type LiveVenue } from './model.ts';
import type { AccountsView, VenueAccountView, VenuePositionView } from './views.ts';

const ACCOUNT_CURVE_POINTS_MAX = 300;

export interface AccountRead<T> { hash: string; at: number | null; snapshot: T | null; error: string | null }
export interface AccountTierRead { hash: string; at: number; tier: LighterAccountTierStatus; shardCount: number }

interface AccountScope extends DexAccountsState {
  configured: AccountVenue[];
  configuredSet: ReadonlySet<AccountVenue>;
  xyzShown: boolean;
  scalpShown: boolean;
  hasTradingKey(venue: AccountVenue): boolean;
}

interface AccountViewSources {
  now(): number;
  readScope(): AccountScope;
  accountReads: ReadonlyMap<AccountVenue, AccountRead<AccountSnapshot>>;
  accountHistories: ReadonlyMap<AccountVenue, AccountRead<AccountHistorySnapshot>>;
  lighterTierReads: ReadonlyMap<'lighter' | 'rh', AccountTierRead>;
  marketFor(venue: AccountVenue): { marketVenue: LiveVenue; runtime: Pick<VenueRuntime, 'markets' | 'stream'> | undefined };
  readEquityCurves: ReturnType<typeof createAccountCurveReader>;
  liveTrader: Pick<LiveTrader, 'view'> | null;
  elapsedSinceRefresh(): number;
  refreshing(): boolean;
  signerProblem(): string | null;
}

const boundedInt = (raw: unknown, name: string, min: number, max: number, fallback: number): number => {
  if (raw === undefined || raw === null || raw === '') return fallback;
  let value: number;
  if (typeof raw === 'number') value = raw;
  else if (typeof raw === 'string' && /^\d{1,3}$/.test(raw)) value = Number(raw);
  else return reject('invalid_params', `${name} 须为 ${min}–${max} 的整数`);
  if (!Number.isSafeInteger(value) || value < min || value > max) return reject('invalid_params', `${name} 须为 ${min}–${max} 的整数`);
  return value;
};
const optionalFlag = (raw: unknown, name: string, fallback = true): boolean => {
  if (raw === undefined || raw === null || raw === '') return fallback;
  if (raw === true || raw === '1') return true;
  if (raw === false || raw === '0') return false;
  return reject('invalid_params', `${name} 须为 0 或 1`);
};

export function createAccountsView({ now, readScope, accountReads, accountHistories, lighterTierReads, marketFor, readEquityCurves,
  liveTrader, elapsedSinceRefresh, refreshing, signerProblem }: AccountViewSources) {
  function markPriceFor(venue: AccountVenue, symbol: string, size: number, valueUsd: number, time: number): { markPrice: number | null; markEstimated: boolean } {
    const { marketVenue, runtime } = marketFor(venue);
    const market = runtime?.markets.find(item => (isHyperliquidVenue(marketVenue) ? (item.coin ?? hyperliquidCoinOf(marketVenue, item.symbol)) === symbol || item.symbol === symbol : item.symbol === symbol));
    if (market) {
      const liveMark = runtime?.stream?.topAt(market.id, time)?.mark ?? market.mark;
      if (typeof liveMark === 'number' && Number.isFinite(liveMark) && liveMark > 0) return { markPrice: liveMark, markEstimated: false };
    }
    const abs = Math.abs(size);
    if (abs > 0 && Number.isFinite(valueUsd) && valueUsd > 0) return { markPrice: valueUsd / abs, markEstimated: true };
    return { markPrice: null, markEstimated: false };
  }

  return function accountsView(options?: { venue?: unknown; trades?: unknown; funding?: unknown; points?: unknown; live?: unknown }): AccountsView {
    const historyVenue = options?.venue ?? 'all';
    if (historyVenue !== 'all' && !ACCOUNT_VENUES.some(venue => venue === historyVenue)) return reject('invalid_params', '账户场所无效');
    const tradesLimit = boundedInt(options?.trades, 'trades', 0, ACCOUNT_HISTORY_LIMIT, ACCOUNT_HISTORY_LIMIT);
    const fundingLimit = boundedInt(options?.funding, 'funding', 0, ACCOUNT_HISTORY_LIMIT, ACCOUNT_HISTORY_LIMIT);
    const pointsLimit = boundedInt(options?.points, 'points', 0, ACCOUNT_CURVE_POINTS_MAX, ACCOUNT_CURVE_POINTS_MAX);
    const includeLive = optionalFlag(options?.live, 'live', true);
    const time = now(), cutoff = time - ACCOUNT_HISTORY_WINDOW_MS;
    const { accounts, problem, configured, configuredSet, xyzShown, scalpShown, hasTradingKey } = readScope();
    const venuesToShow = ACCOUNT_VENUES.filter(venue => (venue !== 'xyz' || xyzShown) && (venue !== 'entropy_scalp' || scalpShown));
    const xyzHash = configuredSet.has('xyz') ? accountHashOf('xyz', accounts) : null;
    const entHash = configuredSet.has('entropy') ? accountHashOf('entropy', accounts) : null;
    const xyzRead = xyzHash ? accountReads.get('xyz') : undefined;
    const entRead = entHash ? accountReads.get('entropy') : undefined;
    const xyzSeparate = Boolean(accounts.xyz && (!accounts.entropy || accounts.xyz.address.toLowerCase() !== accounts.entropy.address.toLowerCase()));
    const xyzUnifiedShared = !xyzSeparate && configuredSet.has('entropy') && configuredSet.has('xyz')
      && ((xyzRead?.hash === xyzHash && xyzRead.snapshot?.accountMode === 'unifiedAccount')
        || (entRead?.hash === entHash && entRead.snapshot?.accountMode === 'unifiedAccount'));
    const scalpSameAsMain = configuredSet.has('entropy') && configuredSet.has('entropy_scalp')
      && Boolean(accounts.entropy?.address && accounts.entropy_scalp?.address && accounts.entropy.address.toLowerCase() === accounts.entropy_scalp.address.toLowerCase());
    const scalpSameAsXyz = !scalpSameAsMain && configuredSet.has('xyz') && configuredSet.has('entropy_scalp')
      && Boolean((accounts.xyz?.address ?? accounts.entropy?.address) && accounts.entropy_scalp?.address
        && (accounts.xyz?.address ?? accounts.entropy?.address)!.toLowerCase() === accounts.entropy_scalp.address.toLowerCase());
    const scalpDuplicateTarget: 'entropy' | 'xyz' | null = scalpSameAsMain ? 'entropy' : scalpSameAsXyz ? 'xyz' : null;
    const venues: VenueAccountView[] = [];
    const positionsList: VenuePositionView[] = [];
    const tradesList: AccountTrade[] = [];
    const fundingList: AccountFunding[] = [];
    const curveScopes = configured
      .filter(venue => !(venue === 'xyz' && xyzUnifiedShared) && !(venue === 'entropy_scalp' && scalpDuplicateTarget !== null))
      .map(venue => ({ venue, hash: accountHashOf(venue, accounts)! }));
    const curves = readEquityCurves(curveScopes, cutoff, pointsLimit);

    for (const venue of venuesToShow) {
      const isConf = configuredSet.has(venue);
      const hash = isConf ? accountHashOf(venue, accounts) : null;
      const rawRead = isConf && hash ? accountReads.get(venue) : undefined;
      const read = rawRead && rawRead.hash === hash ? rawRead : undefined;
      const rawHist = isConf && hash ? accountHistories.get(venue) : undefined;
      const hist = rawHist && rawHist.hash === hash ? rawHist : undefined;
      const snap = read?.snapshot ?? null;
      const at = read?.at ?? null;
      const stale = isConf ? !(at !== null && at <= time && time - at <= ACCOUNT_STALE_MS) : false;
      const equity = snap ? (snap.equity ?? snap.collateral) : null;
      const unrealizedPnl = snap ? (snap.unrealizedPnl ?? null) : null;
      const posRealizedKnown = snap && (snap.positions.length === 0 || snap.positions.every(item => item.realizedPnl !== null && item.realizedPnl !== undefined));
      const positionRealizedPnl = snap && posRealizedKnown ? snap.positions.reduce((sum, item) => sum + (item.realizedPnl ?? 0), 0) : null;
      const hasKey = hasTradingKey(venue);
      const singleCurve = curves.venues.get(venue);
      const histSnap = hist?.snapshot ?? null;
      const historyAt = hist?.at ?? null;
      const historyStale = isConf ? !(historyAt !== null && historyAt <= time && time - historyAt <= ACCOUNT_HISTORY_STALE_MS) : false;
      const summary = histSnap?.summary ?? { tradeCount: 0, volumeUsd: 0, feeUsd: null, realizedPnlUsd: null, fundingUsd: null };

      venues.push({
        venue,
        name: ACCOUNT_VENUE_NAMES[venue],
        collateralAsset: COLLATERAL_ASSET[venue],
        configured: isConf,
        hasTradingKey: hasKey,
        accountMode: snap?.accountMode ?? null,
        ...((venue === 'xyz' && xyzUnifiedShared)
          ? { sharedMarginWith: 'entropy' as const }
          : (venue === 'entropy_scalp' && scalpDuplicateTarget !== null)
            ? { sharedMarginWith: scalpDuplicateTarget }
            : {}),
        at,
        stale,
        error: read?.error ?? null,
        equity,
        collateral: snap ? snap.collateral : null,
        available: snap ? snap.available : null,
        marginUsed: snap ? (snap.marginUsed ?? null) : null,
        unrealizedPnl,
        positionRealizedPnl,
        positionsCount: snap ? snap.positions.length : 0,
        assets: snap?.assets ?? [],
        historyAt,
        historyStale,
        authRequired: histSnap?.authRequired ?? false,
        tradesError: histSnap?.tradesError ?? hist?.error ?? null,
        fundingError: histSnap?.fundingError ?? hist?.error ?? null,
        pnlError: histSnap?.pnlError ?? hist?.error ?? null,
        tradesTruncated: histSnap?.tradesTruncated ?? false,
        fundingTruncated: histSnap?.fundingTruncated ?? false,
        summary,
        equityCurve: singleCurve?.points ?? [],
        ...(pointsLimit > 0 && { equityCoverage: singleCurve?.coverage ?? { from: null, to: null, samples: 0, gaps: 0, lastGap: null } }),
        pnlCurve: sampleExtrema(histSnap?.pnlSeries ?? [], pointsLimit, point => point.at, point => point.pnlUsd),
        ...((venue === 'lighter' || venue === 'rh') && isConf && hash ? (() => {
          const tierRead = lighterTierReads.get(venue);
          const validTier = tierRead && tierRead.hash === hash ? tierRead : null;
          const acc = accounts[venue];
          const shardCount = snap?.lighterShardCount ?? validTier?.shardCount ?? (acc ? lighterAccountIndicesOf(acc).length : 1);
          const tier = snap?.lighterTier ?? validTier?.tier ?? null;
          return {
            ...(tier ? { lighterTier: tier } : {}),
            ...(shardCount > 1 || tier ? { lighterShardCount: shardCount } : {}),
          };
        })() : {}),
      });

      const duplicateScalpMain = venue === 'entropy_scalp' && scalpDuplicateTarget !== null;
      if (snap && !duplicateScalpMain) {
        for (const item of snap.positions) {
          const { markPrice, markEstimated } = markPriceFor(venue, item.symbol, item.size, item.valueUsd, time);
          const itemUnrealized = item.unrealizedPnl ?? null;
          const basis = item.entryPrice && Math.abs(item.size) > 0 ? item.entryPrice * Math.abs(item.size) : item.valueUsd;
          positionsList.push({
            venue,
            venueName: ACCOUNT_VENUE_NAMES[venue],
            collateralAsset: COLLATERAL_ASSET[venue],
            symbol: item.symbol,
            size: item.size,
            side: item.size >= 0 ? 'long' : 'short',
            valueUsd: item.valueUsd,
            entryPrice: item.entryPrice ?? null,
            markPrice,
            markEstimated,
            unrealizedPnl: itemUnrealized,
            unrealizedPnlPct: itemUnrealized !== null && basis > 0 ? itemUnrealized / basis : null,
            realizedPnl: item.realizedPnl ?? null,
            liquidationPrice: item.liquidationPrice ?? null,
            leverage: item.leverage ?? null,
            marginMode: item.marginMode ?? null,
          });
        }
      }
      if (histSnap && (historyVenue === 'all' ? !duplicateScalpMain : venue === historyVenue)) {
        tradesList.push(...histSnap.trades);
        fundingList.push(...histSnap.funding);
      }
    }

    tradesList.sort((a, b) => b.at - a.at);
    fundingList.sort((a, b) => b.at - a.at);
    const configuredViews = venues.filter(item => item.configured);
    const activeSummaryViews = configuredViews.filter(item => !(item.venue === 'entropy_scalp' && scalpDuplicateTarget !== null));
    const withSnap = activeSummaryViews.filter(item => item.equity !== null);
    const balanceViews = withSnap.filter(item => !item.sharedMarginWith);
    const withHistory = activeSummaryViews.filter(item => item.historyAt !== null);
    const feeList = withHistory.filter(item => !item.tradesError && item.summary.feeUsd !== null);
    const realizedList = withHistory.filter(item => !item.tradesError && item.summary.realizedPnlUsd !== null);
    const fundingSummaryList = withHistory.filter(item => !item.fundingError && item.summary.fundingUsd !== null);
    const liveData = liveTrader?.view() ?? null;
    const elapsed = elapsedSinceRefresh();
    const cooldownMs = elapsed >= 0 && elapsed < ACCOUNT_MANUAL_REFRESH_COOLDOWN_MS
      ? ACCOUNT_MANUAL_REFRESH_COOLDOWN_MS - elapsed
      : 0;

    return {
      now: time,
      windowDays: Math.round(ACCOUNT_HISTORY_WINDOW_MS / 86_400_000),
      refreshing: refreshing(),
      cooldownMs,
      keysProblem: problem,
      signerProblem: liveTrader ? signerProblem() : null,
      totals: {
        configured: configured.length,
        fresh: configuredViews.filter(item => !item.stale).length,
        staleVenues: configuredViews.filter(item => item.stale).map(item => item.venue),
        errorVenues: configuredViews.filter(item => item.error !== null).map(item => item.venue),
        complete: configured.length > 0 && configuredViews.every(item => item.equity !== null && !item.stale),
        equityUsd: balanceViews.length ? balanceViews.reduce((sum, item) => sum + item.equity!, 0) : null,
        collateralUsd: balanceViews.length ? balanceViews.reduce((sum, item) => sum + item.collateral!, 0) : null,
        availableUsd: balanceViews.length ? balanceViews.reduce((sum, item) => sum + item.available!, 0) : null,
        marginUsedUsd: withSnap.length && withSnap.every(item => item.marginUsed !== null) ? withSnap.reduce((sum, item) => sum + item.marginUsed!, 0) : null,
        unrealizedPnlUsd: withSnap.length && withSnap.every(item => item.unrealizedPnl !== null) ? withSnap.reduce((sum, item) => sum + item.unrealizedPnl!, 0) : null,
        positionsCount: positionsList.length,
        positionsNotionalUsd: positionsList.reduce((sum, item) => sum + item.valueUsd, 0),
        tradeCount30d: withHistory.reduce((sum, item) => sum + item.summary.tradeCount, 0),
        volumeUsd30d: withHistory.reduce((sum, item) => sum + item.summary.volumeUsd, 0),
        feeUsd30d: activeSummaryViews.length > 0 && withHistory.length === activeSummaryViews.length && feeList.length === activeSummaryViews.length
          ? feeList.reduce((sum, item) => sum + item.summary.feeUsd!, 0)
          : null,
        realizedPnlUsd30d: realizedList.length ? realizedList.reduce((sum, item) => sum + item.summary.realizedPnlUsd!, 0) : null,
        realizedVenues: realizedList.map(item => item.venue),
        fundingUsd30d: fundingSummaryList.length ? fundingSummaryList.reduce((sum, item) => sum + item.summary.fundingUsd!, 0) : null,
        fundingVenues: fundingSummaryList.map(item => item.venue),
        liveTrades: liveData?.totals.trades ?? 0,
        liveNetUsd: liveData?.totals.netUsd ?? 0,
        liveTodayNetUsd: liveData?.todayNetUsd ?? 0,
        liveWins: liveData?.totals.wins ?? 0,
        liveOpenCount: liveData?.positions.length ?? 0,
      },
      venues,
      positions: positionsList,
      trades: tradesList.slice(0, tradesLimit),
      funding: fundingList.slice(0, fundingLimit),
      equityCurve: curves.combined?.points ?? [],
      ...(curves.combined && { equityCoverage: curves.combined.coverage }),
      equityComplete: curves.complete,
      liveTrades: includeLive ? (liveData?.trades ?? []) : [],
      venueNames: VENUE_NAMES,
    };
  };
}
