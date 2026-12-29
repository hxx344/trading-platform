import { accountKey, VENUES, VENUE_NAMES, type AccountBinding, type Instrument, type Venue } from '../contracts.ts';
import type { AccountBalanceSnapshot, NativePositionAssetClass, NativePositionRow, VenueConnector } from '../connector.ts';
import { add, cmp, fromUnits, min, sub, units } from '../decimal.ts';
import { anySignal } from '../any-signal.mjs';
import { NATIVE_PORTFOLIO_READ_MS, sameNativePair } from '../native-contracts.ts';
import { BINANCE_PEPE, PEPE_SYMBOL, manualBaseQuantity, nativePairSupported } from '../live/pepe-units.ts';
import { isNativeSymbol, nativeBaseOf, verifiedEquityBase } from '../live/native-symbols.ts';

export { NATIVE_PORTFOLIO_READ_MS };
export const NATIVE_PORTFOLIO_TIMEOUT_MS = 10_000;
export const NATIVE_MANUAL_REFRESH_MIN_MS = 2_000;

// Gate 下单与账户核仓都用基础币，持仓行则另带每张对应的基础币数量。
export function matchesNativePositionSize(instrument: Instrument, size: string): boolean {
  return instrument.venue === 'gate'
    ? cmp(instrument.contractSize, '1') === 0 && cmp(instrument.quantityStep, size) === 0
    : cmp(instrument.contractSize, size) === 0;
}

export type PositionQuoteCurrency = 'USDT' | 'USDC' | 'USDG';
export type BalanceCurrency = 'USDT' | 'USD' | 'USDC' | 'USDG';

export function nativePositionBase(row: NativePositionRow) {
  return row.canonicalBase ?? ((row.assetClass ?? 'crypto') === 'crypto' ? nativeBaseOf(row.symbol) : null) ?? row.symbol.replace(/USDT$/, '');
}

export interface NativeRuleSummary {
  id: string;
  phase: string;
  ticket: { symbol: string; longVenue: Venue; shortVenue: Venue };
}

export interface NativePositionLegView extends NativePositionRow {
  venue: Venue;
  accountId: string;
  accountMode: string;
  base: string;
  venueSymbol: string;
  assetClass: NativePositionAssetClass;
  tradableNative: boolean;
  leverage: string | null;
  liquidationPrice: string | null;
  updatedAt: number | null;
  ruleId: string | null;
  unmatchedQuantity: string;
}

export interface NativeSpreadLegSummary {
  venue: Venue;
  accountId: string;
  accountMode: string;
  venueSymbol: string;
  totalQuantity: string;
  unmatchedQuantity: string;
  contracts: string;
  contractSize: string;
  entryPrice: string | null;
  markPrice: string | null;
  notional: string | null;
  matchedNotional: string | null;
  unrealizedPnl: string | null;
  matchedUnrealizedPnl: string | null;
  leverage: string | null;
  liquidationPrice: string | null;
  updatedAt: number | null;
  quoteCurrency: PositionQuoteCurrency;
  marginMode: 'cross' | 'isolated' | null;
}

export interface NativeSpreadPositionPair {
  id: string;
  symbol: string;
  base: string;
  assetClass: NativePositionAssetClass;
  tradableNative: boolean;
  longVenue: Venue;
  shortVenue: Venue;
  matchedQuantity: string;
  netQuantity: string;
  crossSettlement: boolean;
  quoteCurrency: PositionQuoteCurrency | null;
  long: NativeSpreadLegSummary;
  short: NativeSpreadLegSummary;
  entrySpreadPercent: string | null;
  markSpreadPercent: string | null;
  notional: string | null;
  unrealizedPnl: string | null;
  ruleId: string | null;
  rulePhase: string | null;
  canCloseManually: boolean;
  manualConflict?: boolean;
  adlStatus?: 'monitoring' | 'pending' | 'waiting' | 'unavailable';
  increaseBaselineId?: string;
}

export interface NativeUnmatchedPosition {
  venue: Venue;
  accountId: string;
  accountMode: string;
  symbol: string;
  venueSymbol: string;
  base: string;
  assetClass: NativePositionAssetClass;
  tradableNative: boolean;
  side: 'long' | 'short';
  quantity: string;
  totalQuantity: string;
  entryPrice: string | null;
  markPrice: string | null;
  notional: string | null;
  unrealizedPnl: string | null;
  leverage: string | null;
  liquidationPrice: string | null;
  updatedAt: number | null;
  quoteCurrency: PositionQuoteCurrency;
  marginMode: 'cross' | 'isolated' | null;
  ruleId: string | null;
  /** User confirmed this single leg is held on purpose; current remainder is within the confirmed quantity. */
  manual: boolean;
  /** A manual mark exists but the remainder grew past it; it must be confirmed again. */
  manualStale: boolean;
  /** Short-lived server-side identity. Never derived from the displayed account suffix. */
  single?: { baselineId: string; targets: Venue[]; reduce: boolean; reason?: string };
}

export interface NativeBalanceView {
  availableScope?: 'main';
  currency: BalanceCurrency;
  equity: string;
  available: string | null;
  walletBalance: string | null;
  unrealizedPnl: string | null;
  initialMargin: string | null;
  maintMargin: string | null;
  usdt: { equity: string | null; walletBalance: string | null; available: string | null; unrealizedPnl: string | null } | null;
}

export interface NativeReadSlot<T> {
  data: T | null;
  receivedAt: number | null;
  failedAt: number | null;
  error: string | null;
}

export interface NativeAccountPortfolioView {
  venue: Venue;
  accountId: string;
  accountMode: string;
  balance: NativeReadSlot<NativeBalanceView>;
  positions: NativeReadSlot<NativePositionRow[]>;
}

export interface NativeCurrencySummary {
  currency: BalanceCurrency;
  equity: string;
  available: string | null;
  accounts: number;
  complete: boolean;
}

export interface NativePositionCurrencySummary {
  currency: PositionQuoteCurrency;
  notional: string | null;
  unrealizedPnl: string | null;
  legCount: number;
}

export interface NativePortfolioSummary {
  configuredAccounts: number;
  complete: boolean;
  balanceComplete: boolean;
  byPositionCurrency: NativePositionCurrencySummary[];
  pairCount: number;
  legCount: number;
  /** Unmatched legs still needing review (manually confirmed legs excluded). */
  unmatchedCount: number;
  manualCount: number;
  byCurrency: NativeCurrencySummary[];
}

export interface NativePortfolioAccountsSnapshot {
  readEveryMs: number;
  timeoutMs: number;
  accounts: NativeAccountPortfolioView[];
}

export interface NativePortfolioView {
  now: number;
  readAt: number | null;
  readEveryMs: number;
  timeoutMs: number;
  accounts: NativeAccountPortfolioView[];
  pairs: NativeSpreadPositionPair[];
  legs: NativePositionLegView[];
  unmatched: NativeUnmatchedPosition[];
  summary: NativePortfolioSummary;
}

const shortMessage = (error: unknown): string => (error instanceof Error ? error.message : String(error)).slice(0, 160);
export const maskAccountId = (id: string): string => id.length > 4 ? `***${id.slice(-4)}` : '***';
/** Key of a manual single-leg mark as seen by the portfolio view (account ID already masked). */
export const nativeManualKey = (leg: { venue: Venue; accountId: string; venueSymbol: string; side: 'long' | 'short'; marginMode: string | null }): string =>
  `${leg.venue}:${leg.accountId}:${leg.venueSymbol}:${leg.side}:${leg.marginMode ?? ''}`;
const venueOrder = (venue: Venue): number => {
  const index = VENUES.indexOf(venue);
  return index >= 0 ? index : VENUES.length;
};

function spreadPct(longPrice: string | null, shortPrice: string | null): string | null {
  if (!longPrice || !shortPrice) return null;
  const longUnits = units(longPrice);
  if (longUnits <= 0n) return null;
  return fromUnits((units(shortPrice) - longUnits) * units('100') / longUnits);
}

function shareDecimal(total: string, part: string, whole: string): string {
  if (cmp(part, whole) === 0) return total;
  const denom = units(whole);
  if (denom <= 0n) return '0';
  return fromUnits(units(total) * units(part) / denom);
}

export function emptyNativePortfolioView(now = Date.now()): NativePortfolioView {
  return {
    now,
    readAt: null,
    readEveryMs: NATIVE_PORTFOLIO_READ_MS,
    timeoutMs: NATIVE_PORTFOLIO_TIMEOUT_MS,
    accounts: [],
    pairs: [],
    legs: [],
    unmatched: [],
    summary: {
      configuredAccounts: 0,
      complete: false,
      balanceComplete: false,
      byPositionCurrency: [],
      pairCount: 0,
      legCount: 0,
      unmatchedCount: 0,
      manualCount: 0,
      byCurrency: [],
    },
  };
}

export function summarizeNativePortfolio(
  accounts: readonly NativeAccountPortfolioView[],
  rules: readonly NativeRuleSummary[],
  configuredVenues: readonly Venue[],
  readAt: number | null = null,
  timeoutMs = NATIVE_PORTFOLIO_TIMEOUT_MS,
  serverNow = readAt ?? Date.now(),
  manualMarks: ReadonlyMap<string, string> = new Map(),
): NativePortfolioView {
  const activeRules = rules.filter(rule => rule.phase !== 'ended');
  const configured = new Set<Venue>(configuredVenues);
  const complete = accounts.length > 0 && accounts.every(account => account.positions.data !== null && !account.positions.error);
  const balanceComplete = accounts.length > 0 && accounts.every(account => account.balance.data !== null && !account.balance.error);

  interface MutableLeg {
    account: NativeAccountPortfolioView;
    row: NativePositionRow;
    base: string;
    venueSymbol: string;
    assetClass: NativePositionAssetClass;
    tradableNative: boolean;
    leverage: string | null;
    liquidationPrice: string | null;
    updatedAt: number | null;
    rem: string;
    ruleId: string | null;
  }

  const rawLegs: MutableLeg[] = [];
  for (const account of accounts) {
    if (!account.positions.data) continue;
    for (const row of account.positions.data) {
      if (cmp(row.quantity, '0') <= 0) continue;
      const assetClass: NativePositionAssetClass = row.assetClass ?? 'crypto';
      const base = nativePositionBase(row);
      const venueSymbol = row.venueSymbol ?? row.symbol;
      const tradableNative = row.tradableNative ?? (assetClass === 'crypto' && isNativeSymbol(row.symbol));
      rawLegs.push({
        account,
        row,
        base,
        venueSymbol,
        assetClass,
        tradableNative,
        leverage: row.leverage ?? null,
        liquidationPrice: row.liquidationPrice ?? null,
        updatedAt: row.updatedAt ?? null,
        rem: row.quantity,
        ruleId: null,
      });
    }
  }
  rawLegs.sort((a, b) => a.assetClass.localeCompare(b.assetClass)
    || a.base.localeCompare(b.base)
    || a.row.symbol.localeCompare(b.row.symbol)
    || venueOrder(a.account.venue) - venueOrder(b.account.venue)
    || a.row.side.localeCompare(b.row.side)
    || a.venueSymbol.localeCompare(b.venueSymbol)
    || (a.row.marginMode ?? '').localeCompare(b.row.marginMode ?? ''));

  // Segregate raw position totals by quoteCurrency (USDT / USDC / USDG) directly from deduplicated legs so split pairings never double count.
  const byPositionCurrency: NativePositionCurrencySummary[] = [];
  for (const currency of ['USDT', 'USDC', 'USDG'] as const) {
    const group = rawLegs.filter(leg => leg.row.quoteCurrency === currency);
    if (!group.length) continue;
    let notional: string | null = '0';
    let unrealizedPnl: string | null = '0';
    for (const leg of group) {
      if (notional !== null) {
        if (leg.row.notional === null) notional = null;
        else notional = add(notional, leg.row.notional);
      }
      if (unrealizedPnl !== null) {
        if (leg.row.unrealizedPnl === null) unrealizedPnl = null;
        else unrealizedPnl = add(unrealizedPnl, leg.row.unrealizedPnl);
      }
    }
    byPositionCurrency.push({ currency, notional, unrealizedPnl, legCount: group.length });
  }

  const pairs: NativeSpreadPositionPair[] = [];
  const pairLegRefs: Array<{ pair: NativeSpreadPositionPair; long: MutableLeg; short: MutableLeg }> = [];
  const pairIndexByBase = new Map<string, number>();

  const manualMark = (leg: MutableLeg) => {
    const stored = manualMarks.get(nativeManualKey({
      venue: leg.account.venue, accountId: leg.account.accountId, venueSymbol: leg.venueSymbol, side: leg.row.side, marginMode: leg.row.marginMode,
    }));
    return stored === undefined || !leg.tradableNative ? stored : manualBaseQuantity(leg.account.venue, leg.venueSymbol, stored);
  };
  const takeMatch = (long: MutableLeg, short: MutableLeg, rule: NativeRuleSummary | null) => {
    if (!nativePairSupported(long.row.symbol, long.account.venue, short.account.venue)) return;
    let matchedQuantity = min(long.rem, short.rem);
    // 升级前不参与配对的 1000PEPE 不能吸收任一侧已标记的手动底仓。
    if (long.venueSymbol === BINANCE_PEPE || short.venueSymbol === BINANCE_PEPE) {
      if (!long.tradableNative || !short.tradableNative) return;
      matchedQuantity = min(sub(long.rem, manualMark(long) ?? '0'), sub(short.rem, manualMark(short) ?? '0'));
    }
    if (cmp(matchedQuantity, '0') <= 0) return;
    long.rem = sub(long.rem, matchedQuantity);
    short.rem = sub(short.rem, matchedQuantity);
    if (rule) {
      long.ruleId ??= rule.id;
      short.ruleId ??= rule.id;
    }
    const longNotional = long.row.notional === null ? null : shareDecimal(long.row.notional, matchedQuantity, long.row.quantity);
    const shortNotional = short.row.notional === null ? null : shareDecimal(short.row.notional, matchedQuantity, short.row.quantity);
    const longPnl = long.row.unrealizedPnl === null ? null : shareDecimal(long.row.unrealizedPnl, matchedQuantity, long.row.quantity);
    const shortPnl = short.row.unrealizedPnl === null ? null : shareDecimal(short.row.unrealizedPnl, matchedQuantity, short.row.quantity);
    const crossSettlement = long.row.quoteCurrency !== short.row.quoteCurrency;
    const quoteCurrency = crossSettlement ? null : long.row.quoteCurrency;
    const pairSymbol = long.assetClass === 'crypto' ? long.row.symbol : `${long.base}USDT`;
    const key = `${long.assetClass}:${long.base}:${long.account.venue}:${short.account.venue}`;
    const n = (pairIndexByBase.get(key) ?? 0) + 1;
    pairIndexByBase.set(key, n);
    const tradableNative = (long.assetClass === 'crypto' || long.assetClass === 'equity')
      && long.assetClass === short.assetClass
      && long.tradableNative && short.tradableNative;
    const blockedByRule = long.ruleId !== null || short.ruleId !== null || (tradableNative && activeRules.some(active => sameNativePair({
      symbol: pairSymbol, longVenue: long.account.venue, shortVenue: short.account.venue,
    }, active.ticket)));
    const okxModeMismatch = (item: MutableLeg) => item.account.venue === 'okx'
      && (item.row.marginMode === 'cross' || item.row.marginMode === 'isolated')
      && item.row.marginMode !== item.account.accountMode;
    const canCloseManually = tradableNative
      && !blockedByRule && !okxModeMismatch(long) && !okxModeMismatch(short)
      && configured.has(long.account.venue) && configured.has(short.account.venue);
    const legSummary = (item: MutableLeg, matchedNotional: string | null, matchedUnrealizedPnl: string | null): NativeSpreadLegSummary => ({
      venue: item.account.venue,
      accountId: item.account.accountId,
      accountMode: item.account.accountMode,
      venueSymbol: item.venueSymbol,
      totalQuantity: item.row.quantity,
      unmatchedQuantity: item.rem,
      contracts: item.row.contracts,
      contractSize: item.row.contractSize,
      entryPrice: item.row.entryPrice,
      markPrice: item.row.markPrice,
      notional: item.row.notional,
      matchedNotional,
      unrealizedPnl: item.row.unrealizedPnl,
      matchedUnrealizedPnl,
      leverage: item.leverage,
      liquidationPrice: item.liquidationPrice,
      updatedAt: item.updatedAt,
      quoteCurrency: item.row.quoteCurrency,
      marginMode: item.row.marginMode,
    });
    const builtPair: NativeSpreadPositionPair = {
      id: `${key}:${n}`,
      symbol: pairSymbol,
      base: long.base,
      assetClass: long.assetClass,
      tradableNative,
      longVenue: long.account.venue,
      shortVenue: short.account.venue,
      matchedQuantity,
      netQuantity: '0',
      crossSettlement,
      quoteCurrency,
      long: legSummary(long, longNotional, longPnl),
      short: legSummary(short, shortNotional, shortPnl),
      entrySpreadPercent: spreadPct(long.row.entryPrice, short.row.entryPrice),
      markSpreadPercent: spreadPct(long.row.markPrice, short.row.markPrice),
      notional: !crossSettlement && longNotional !== null && shortNotional !== null ? add(longNotional, shortNotional) : null,
      unrealizedPnl: !crossSettlement && longPnl !== null && shortPnl !== null ? add(longPnl, shortPnl) : null,
      ruleId: rule?.id ?? null,
      rulePhase: rule?.phase ?? null,
      canCloseManually,
    };
    pairs.push(builtPair);
    pairLegRefs.push({ pair: builtPair, long, short });
  };

  for (const rule of activeRules) {
    const { longVenue, shortVenue, symbol } = rule.ticket;
    const usesRh = longVenue === 'rh-lighter' || shortVenue === 'rh-lighter';
    const base = symbol.replace(/USDT$/, '');
    const ruleClass = longVenue === 'hl-xyz' || shortVenue === 'hl-xyz' ? 'equity'
      : usesRh ? (verifiedEquityBase('rh-lighter', base) ? 'equity' : 'crypto') : null;
    // 目录失效时 1000PEPE 仍可能有未结清的规则仓位，只保留归属，禁止转为手动仓。
    if (symbol === PEPE_SYMBOL && (longVenue === 'binance' || shortVenue === 'binance')) {
      for (const leg of rawLegs) {
        if (!leg.tradableNative && leg.account.venue === 'binance' && leg.row.symbol === symbol
          && leg.venueSymbol === BINANCE_PEPE && (leg.row.side === 'long' ? longVenue : shortVenue) === 'binance') {
          leg.ruleId ??= rule.id;
        }
      }
    }
    // The RH position feed still reports the original contract when its
    // catalog entry is missing. Keep ownership without making it tradable.
    if (usesRh) {
      for (const leg of rawLegs) {
        if (!leg.tradableNative && leg.account.venue === 'rh-lighter' && leg.venueSymbol === base
          && leg.row.symbol === symbol && (leg.row.side === 'long' ? longVenue : shortVenue) === 'rh-lighter'
          && (leg.assetClass === 'other' || leg.assetClass === ruleClass)) leg.ruleId ??= rule.id;
      }
    }
    const matchesRuleSymbol = (leg: MutableLeg) => {
      if (ruleClass && leg.assetClass !== ruleClass) return false;
      return leg.row.symbol === rule.ticket.symbol
        || (leg.assetClass === 'equity' && `${leg.base}USDT` === rule.ticket.symbol);
    };
    const candLongs = rawLegs.filter(leg => (leg.assetClass === 'crypto' || leg.assetClass === 'equity') && leg.tradableNative && matchesRuleSymbol(leg) && leg.row.side === 'long' && leg.account.venue === rule.ticket.longVenue && cmp(leg.rem, '0') > 0);
    const candShorts = rawLegs.filter(leg => (leg.assetClass === 'crypto' || leg.assetClass === 'equity') && leg.tradableNative && matchesRuleSymbol(leg) && leg.row.side === 'short' && leg.account.venue === rule.ticket.shortVenue && cmp(leg.rem, '0') > 0);
    const hasBothSides = candLongs.length > 0 && candShorts.length > 0;
    const shortClasses = new Set(candShorts.map(s => s.assetClass));
    const longClasses = new Set(candLongs.map(l => l.assetClass));
    const longs = hasBothSides ? candLongs.filter(l => shortClasses.has(l.assetClass)) : candLongs;
    const shorts = hasBothSides ? candShorts.filter(s => longClasses.has(s.assetClass)) : candShorts;
    // Mark single-leg rule ownership even when the opposite leg has zero position, so a residual leg can never be masked as manual.
    for (const long of longs) long.ruleId ??= rule.id;
    for (const short of shorts) short.ruleId ??= rule.id;
    for (const long of longs) {
      for (const short of shorts) {
        if (short.assetClass !== long.assetClass) continue;
        if (cmp(long.rem, '0') <= 0) break;
        if (cmp(short.rem, '0') <= 0) continue;
        takeMatch(long, short, rule);
      }
    }
  }

  // A leg with no rule counterparty is an outstanding exposure. A completed
  // match can still be split across venues for display, never for manual close.
  const matchedByRule = new Set(pairLegRefs.flatMap(({ long, short }) => [long, short]));
  const isolatedRuleLeg = (leg: MutableLeg) => leg.ruleId !== null && !matchedByRule.has(leg);
  for (const long of rawLegs) {
    if (isolatedRuleLeg(long) || long.row.side !== 'long' || cmp(long.rem, '0') <= 0) continue;
    for (const short of rawLegs) {
      if (isolatedRuleLeg(short) || short.assetClass !== long.assetClass || short.base !== long.base || short.row.side !== 'short' || short.account.venue === long.account.venue || cmp(short.rem, '0') <= 0) continue;
      if (cmp(long.rem, '0') <= 0) break;
      takeMatch(long, short, null);
    }
  }

  // Recompute remaining unmatched quantities directly from the exact matched MutableLeg references (immune to masked accountId or split-row key collisions).
  for (const { pair, long, short } of pairLegRefs) {
    // 常规 1:1 自然配对可能覆盖已标记的手动底仓，不能用展示量替用户填单。
    if ([long, short].some(leg => cmp(manualMark(leg) ?? '0', leg.rem) > 0)) pair.manualConflict = true;
    pair.long.unmatchedQuantity = long.rem;
    pair.short.unmatchedQuantity = short.rem;
    pair.netQuantity = sub(pair.long.unmatchedQuantity, pair.short.unmatchedQuantity);
  }

  const legs: NativePositionLegView[] = rawLegs.map(leg => ({
    ...leg.row,
    venue: leg.account.venue,
    accountId: leg.account.accountId,
    accountMode: leg.account.accountMode,
    base: leg.base,
    venueSymbol: leg.venueSymbol,
    assetClass: leg.assetClass,
    tradableNative: leg.tradableNative,
    leverage: leg.leverage,
    liquidationPrice: leg.liquidationPrice,
    updatedAt: leg.updatedAt,
    ruleId: leg.ruleId,
    unmatchedQuantity: leg.rem,
  }));

  const unmatched: NativeUnmatchedPosition[] = rawLegs
    .filter(leg => cmp(leg.rem, '0') > 0)
    .map(leg => ({
      venue: leg.account.venue,
      accountId: leg.account.accountId,
      accountMode: leg.account.accountMode,
      symbol: leg.assetClass === 'crypto' ? leg.row.symbol : `${leg.base}USDT`,
      venueSymbol: leg.venueSymbol,
      base: leg.base,
      assetClass: leg.assetClass,
      tradableNative: leg.tradableNative,
      side: leg.row.side,
      quantity: leg.rem,
      totalQuantity: leg.row.quantity,
      entryPrice: leg.row.entryPrice,
      markPrice: leg.row.markPrice,
      notional: leg.row.notional === null ? null : shareDecimal(leg.row.notional, leg.rem, leg.row.quantity),
      unrealizedPnl: leg.row.unrealizedPnl === null ? null : shareDecimal(leg.row.unrealizedPnl, leg.rem, leg.row.quantity),
      leverage: leg.leverage,
      liquidationPrice: leg.liquidationPrice,
      updatedAt: leg.updatedAt,
      quoteCurrency: leg.row.quoteCurrency,
      marginMode: leg.row.marginMode,
      ruleId: leg.ruleId,
      ...manualState(leg),
    }));
  function manualState(leg: MutableLeg): { manual: boolean; manualStale: boolean } {
    if (leg.ruleId !== null) return { manual: false, manualStale: false };
    const mark = manualMark(leg);
    if (mark === undefined) return { manual: false, manualStale: false };
    const within = cmp(leg.rem, mark) <= 0;
    return { manual: within, manualStale: !within };
  }
  const manualCount = unmatched.filter(item => item.manual).length;

  const byCurrency: NativeCurrencySummary[] = [];
  for (const currency of ['USDT', 'USD', 'USDC', 'USDG'] as const) {
    const matchedAccounts = accounts.filter(account => account.balance.data?.currency === currency);
    if (!matchedAccounts.length) continue;
    let equity = '0';
    let available: string | null = '0';
    for (const account of matchedAccounts) {
      const bal = account.balance.data!;
      equity = add(equity, bal.equity);
      if (bal.available === null) available = null;
      else if (available !== null) available = add(available, bal.available);
    }
    byCurrency.push({ currency, equity, available, accounts: matchedAccounts.length, complete: balanceComplete });
  }

  return {
    now: serverNow,
    readAt,
    readEveryMs: NATIVE_PORTFOLIO_READ_MS,
    timeoutMs,
    accounts: [...accounts],
    pairs,
    legs,
    unmatched,
    summary: {
      configuredAccounts: accounts.length,
      complete,
      balanceComplete,
      byPositionCurrency,
      pairCount: pairs.length,
      legCount: legs.length,
      unmatchedCount: unmatched.length - manualCount,
      manualCount,
      byCurrency,
    },
  };
}

interface AccountSlotState {
  binding: AccountBinding;
  balance: NativeReadSlot<NativeBalanceView>;
  positions: NativeReadSlot<NativePositionRow[]>;
}

const emptySlot = <T,>(): NativeReadSlot<T> => ({ data: null, receivedAt: null, failedAt: null, error: null });

async function boundedCall<T>(work: (signal: AbortSignal) => Promise<T>, timeoutMs: number, parentSignal: AbortSignal): Promise<T> {
  const signal = anySignal([parentSignal], timeoutMs);
  return await new Promise<T>((resolve, reject) => {
    const abort = () => reject(new Error(parentSignal.aborted ? '已取消读取' : `读取超过 ${timeoutMs} 毫秒`));
    if (signal.aborted) { abort(); return; }
    signal.addEventListener('abort', abort, { once: true });
    Promise.resolve().then(() => work(signal)).then(resolve, reject).finally(() => signal.removeEventListener('abort', abort));
  });
}

function toBalanceView(snapshot: AccountBalanceSnapshot): NativeBalanceView {
  return {
    // 主盘可提与包含子市场的总权益口径不同。
    ...(snapshot.venue === 'hyperliquid' ? { availableScope: 'main' as const } : {}),
    currency: snapshot.currency,
    equity: snapshot.equity,
    available: snapshot.available,
    walletBalance: snapshot.walletBalance,
    unrealizedPnl: snapshot.unrealizedPnl,
    initialMargin: snapshot.initialMargin,
    maintMargin: snapshot.maintMargin,
    usdt: snapshot.usdt ? { ...snapshot.usdt } : null,
  };
}

export function createNativePortfolio({
  connectors,
  accounts,
  now = Date.now,
  timeoutMs = NATIVE_PORTFOLIO_TIMEOUT_MS,
}: {
  connectors: readonly VenueConnector[];
  accounts: () => readonly AccountBinding[];
  now?: () => number;
  timeoutMs?: number;
}) {
  const byVenue = new Map<Venue, VenueConnector>(connectors.map(connector => [connector.venue, connector]));
  const slots = new Map<string, AccountSlotState>();
  const lifecycle = new AbortController();
  let readAt: number | null = null;
  let lastFinishedAt = -Infinity;
  let generation = 0, readGeneration = -1, readStartedAt = -Infinity;
  // Per-account completed reads only. During a refresh a slot can already hold one
  // new response and one old response. Never use that mixture as risk evidence.
  const completed = new WeakMap<AccountSlotState, Pick<AccountSlotState, 'positions' | 'balance'>>();
  function invalidatePositions() { generation++; }
  let inFlight: Promise<void> | null = null;

  const slotKey = (binding: AccountBinding): string => `${accountKey(binding)}:${binding.credentialVersion}:${binding.accountMode}`;

  function syncSlots(): AccountSlotState[] {
    const active = [...accounts()].sort((a, b) => venueOrder(a.venue) - venueOrder(b.venue));
    const keep = new Set<string>();
    const list: AccountSlotState[] = [];
    for (const binding of active) {
      const key = slotKey(binding);
      keep.add(key);
      let slot = slots.get(key);
      if (!slot) {
        slot = { binding, balance: emptySlot(), positions: emptySlot() };
        slots.set(key, slot);
      }
      list.push(slot);
    }
    for (const key of slots.keys()) if (!keep.has(key)) slots.delete(key);
    return list;
  }

  async function refreshAccount(slot: AccountSlotState): Promise<void> {
    const { binding } = slot;
    const connector = byVenue.get(binding.venue);
    const readBalance = async () => {
      try {
        if (!connector?.accountBalance) throw new Error(`${VENUE_NAMES[binding.venue]} 连接器不支持读取账户余额`);
        const snapshot = await boundedCall(signal => connector.accountBalance!(binding, { signal }), timeoutMs, lifecycle.signal);
        if (snapshot.venue !== binding.venue || snapshot.accountId !== binding.accountId) {
          throw new Error(`${VENUE_NAMES[binding.venue]} 账户身份与配置不一致`);
        }
        slot.balance = { data: toBalanceView(snapshot), receivedAt: snapshot.receivedAt, failedAt: slot.balance.failedAt, error: null };
      } catch (error) {
        if (lifecycle.signal.aborted) return;
        slot.balance = { ...slot.balance, failedAt: now(), error: shortMessage(error) };
      }
    };
    const readPositions = async () => {
      try {
        if (!connector?.nativePositions) throw new Error(`${VENUE_NAMES[binding.venue]} 连接器不支持读取原生持仓`);
        const snapshot = await boundedCall(signal => connector.nativePositions!(binding, { signal }), timeoutMs, lifecycle.signal);
        if (snapshot.venue !== binding.venue || snapshot.accountId !== binding.accountId) {
          throw new Error(`${VENUE_NAMES[binding.venue]} 账户身份与配置不一致`);
        }
        slot.positions = { data: snapshot.positions, receivedAt: snapshot.receivedAt, failedAt: slot.positions.failedAt, error: null };
      } catch (error) {
        if (lifecycle.signal.aborted) return;
        slot.positions = { ...slot.positions, failedAt: now(), error: shortMessage(error) };
      }
    };
    await Promise.all([readBalance(), readPositions()]);
  }

  const hasUnreadSlot = (targets: readonly AccountSlotState[]) =>
    targets.some(slot =>
      (slot.balance.receivedAt === null && slot.balance.failedAt === null)
      || (slot.positions.receivedAt === null && slot.positions.failedAt === null),
    );

  async function refresh({ minIntervalMs = 0 }: { minIntervalMs?: number } = {}): Promise<void> {
    if (lifecycle.signal.aborted) return;
    while (inFlight) {
      await inFlight;
      if (lifecycle.signal.aborted || !hasUnreadSlot(syncSlots())) return;
    }
    const targets = syncSlots();
    const hasUnread = hasUnreadSlot(targets);
    if (minIntervalMs > 0 && !hasUnread && now() - lastFinishedAt < minIntervalMs) return;
    const started = generation, startedAt = now();
    const run = (async () => {
      await Promise.all(targets.map(refreshAccount));
      if (!lifecycle.signal.aborted) {
        const finished = now();
        readGeneration = started;
        if (started === generation) {
          for (const slot of targets) completed.set(slot, { positions: slot.positions, balance: slot.balance });
        }
        readStartedAt = startedAt;
        readAt = finished;
        lastFinishedAt = finished;
      }
    })().finally(() => { if (inFlight === run) inFlight = null; });
    inFlight = run;
    await run;
  }

  function riskAccounts(bound: readonly AccountBinding[]) {
    syncSlots();
    return bound.map(binding => {
      const identity = slotKey(binding);
      const slot = slots.get(identity);
      const last = slot && generation === readGeneration ? completed.get(slot) : undefined;
      return { identity, account: {
        venue: binding.venue, accountId: maskAccountId(binding.accountId), accountMode: binding.accountMode,
        balance: last?.balance ?? emptySlot<NativeBalanceView>(),
        positions: last?.positions ?? emptySlot<NativePositionRow[]>(),
      } };
    });
  }

  function accountsSnapshot(): NativePortfolioAccountsSnapshot {
    const accounts = syncSlots().map<NativeAccountPortfolioView>(slot => ({
      venue: slot.binding.venue,
      accountId: maskAccountId(slot.binding.accountId),
      accountMode: slot.binding.accountMode,
      balance: { ...slot.balance, data: slot.balance.data ? { ...slot.balance.data, usdt: slot.balance.data.usdt ? { ...slot.balance.data.usdt } : null } : null },
      positions: { ...slot.positions, data: slot.positions.data ? slot.positions.data.map(item => ({ ...item })) : null },
    }));
    return { readEveryMs: NATIVE_PORTFOLIO_READ_MS, timeoutMs, accounts };
  }

  function view(rules: readonly NativeRuleSummary[], configuredVenues: readonly Venue[], manualMarks?: ReadonlyMap<string, string>): NativePortfolioView {
    return summarizeNativePortfolio(accountsSnapshot().accounts, rules, configuredVenues, readAt, timeoutMs, now(), manualMarks);
  }

  /** Positions keyed by the unmasked account key, for server-side bookkeeping only (never sent to pages). */
  function boundPositions(): { binding: AccountBinding; startedAt: number; positions: NativeReadSlot<NativePositionRow[]> }[] {
    // 各账户独立更新。整轮读完前、或读取跨越本机结算时，禁止混合不同轮次的数据授权交易。
    const valid = !inFlight && generation === readGeneration;
    return syncSlots().map(slot => ({ binding: slot.binding, startedAt: readStartedAt,
      positions: valid ? slot.positions : { ...slot.positions, data: null, error: '等待完整持仓刷新' } }));
  }

  function close(): void {
    lifecycle.abort();
    slots.clear();
  }

  return { refresh, accountsSnapshot, view, boundPositions, riskAccounts, invalidatePositions, close };
}
