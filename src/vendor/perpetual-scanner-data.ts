// 复制自 project-aggregation 工作台 modules/monitor/lib/perpetual-scanner-data.ts（提交 c84ba27）。改动：服务端也用，放在 src/vendor；
// PerpetualSpread 在同目录的 perpetual-spreads.ts，这里只取它用到的 base / long / short 三个字段（结构相同，页面行可直接传入）。
import { fundingTotalIsFresh, KRAKEN_TAIL_REASON, SETTLEMENT_GAP_REASON, type FundingHistoryPairRequest, type FundingWindowHours, type FundingWindowTotal } from './perpetual-funding-history.ts';
import type { DirectedFundingStability } from './perpetual-funding-stability.ts';
import type { PerpetualMarketMetricsLeg } from './perpetual-market-metrics.ts';
import type { PerpetualQuote } from './perpetual-types.ts';
import { listingChanged } from './perpetual-price-history.ts';

type PerpetualSpread = { base: string; long: PerpetualQuote; short: PerpetualQuote };

export interface ScannerDataPair extends FundingHistoryPairRequest { identity?: string }
export interface ScannerDataRequirements { metrics: boolean; historyHours: FundingWindowHours[]; stability?: boolean }
export interface PerpetualScannerDataReport {
  schemaVersion: 1;
  generatedAt: number;
  metrics: Record<string, PerpetualMarketMetricsLeg>;
  /** The lexical first contract is the long leg in each canonical result. */
  history: Record<string, Partial<Record<FundingWindowHours, FundingWindowTotal>>>;
  storageError?: string;
  /** Advertised only by servers supporting compact history-only batches. */
  historyBatch?: 'archive' | 'bounded';
  /** Browser queue progress for the entire subscribed candidate set. */
  progress?: { total: number; completed: number; pending: number; deferred: number };
}
export interface ScannerDataRequest extends ScannerDataRequirements { pairs: ScannerDataPair[] }

export const SCANNER_HISTORY_BATCH = 240;
export const SCANNER_HISTORY_LEGS = 120;
export function fitsScannerHistoryBatch(pairs: FundingHistoryPairRequest[]) {
  if (pairs.length <= SCANNER_HISTORY_LEGS / 2) return true;
  const keys = new Set<string>();
  for (const pair of pairs) {
    keys.add(pair.longKey); keys.add(pair.shortKey);
    if (keys.size > SCANNER_HISTORY_LEGS) return false;
  }
  return true;
}

/** Listing timestamps come from the verified catalog. The browser still binds each
 * response to its original entry and checks both timestamps before reuse. */
export function scannerDataWireRequest(request: ScannerDataRequest) {
  if (request.metrics || request.pairs.length <= 30) return request;
  const { pairs, ...requirements } = request;
  return { ...requirements, historyKeys: pairs.map(p => [p.base, p.longKey, p.shortKey]) };
}

interface ScannerDataLegIdentity { key: string; quote: PerpetualQuote; identity: string; listedAt?: number | null; seen: number }
interface ScannerDataSelectionEntry {
  pair: ScannerDataPair;
  first: ScannerDataLegIdentity;
  second: ScannerDataLegIdentity;
  seen: number;
}

// A cadence change can move a complete archive's next read forward. Use the
// settlement phase so ordinary rolls to the following slot keep their identity.
function settlementPhase(quote: PerpetualQuote) {
  const minutes = Math.round((quote.fundingIntervalHours ?? 0) * 60);
  return minutes > 0 && quote.nextFundingAt ? Math.floor(quote.nextFundingAt / 60_000) % minutes : null;
}
function sameScannerDataLegIdentity(left: PerpetualQuote, right: PerpetualQuote): boolean {
  return left.base === right.base && left.quoteCurrency === right.quoteCurrency
    && (left.marketId ?? null) === (right.marketId ?? null) && (left.multiplier ?? 1) === (right.multiplier ?? 1)
    && (left.contractUnit ?? null) === (right.contractUnit ?? null)
    && (left.collateralCurrency ?? null) === (right.collateralCurrency ?? null)
    && (left.settlementCurrency ?? null) === (right.settlementCurrency ?? null)
    && (left.metricsIdentity ?? null) === (right.metricsIdentity ?? null)
    && (left.fundingIntervalHours ?? null) === (right.fundingIntervalHours ?? null) && settlementPhase(left) === settlementPhase(right)
    && (left.historyIdentity ?? null) === (right.historyIdentity ?? null);
}

/** Keep subscription membership independent of quote ticks, rank order and direction.
 * Only changed catalog identities are serialized; departed candidates are released. */
export function createScannerDataPairSelector() {
  const legs = new Map<string, ScannerDataLegIdentity>();
  const groups = new Map<string, Map<string, Map<string, ScannerDataSelectionEntry>>>();
  let entries: ScannerDataSelectionEntry[] = [], result: ScannerDataPair[] = [], revision = 0;
  const legIdentity = (quote: PerpetualQuote): ScannerDataLegIdentity => {
    const key = `${quote.exchange}:${quote.symbol}`, previous = legs.get(key);
    const sameContract = previous && (previous.quote === quote || sameScannerDataLegIdentity(previous.quote, quote));
    const listedAt = quote.listedAt ?? (sameContract ? previous?.listedAt : undefined);
    if (previous && sameContract && previous.listedAt === listedAt) {
      previous.quote = quote; previous.seen = revision;
      return previous;
    }
    const identity = JSON.stringify([key, quote.base, quote.quoteCurrency, quote.marketId ?? null, quote.multiplier ?? 1,
      quote.contractUnit ?? null, quote.collateralCurrency ?? null, quote.settlementCurrency ?? null, quote.historyIdentity ?? null, quote.metricsIdentity ?? null,
      quote.fundingIntervalHours ?? null, settlementPhase(quote)]);
    const next = { key, quote, identity, listedAt, seen: revision };
    legs.set(key, next);
    return next;
  };
  return (rows: readonly PerpetualSpread[]): ScannerDataPair[] => {
    revision++;
    const selected: ScannerDataSelectionEntry[] = [];
    let changed = false;
    for (const row of rows) {
      const long = legIdentity(row.long), short = legIdentity(row.short);
      const first = long.key < short.key ? long : short, second = long.key < short.key ? short : long;
      let base = groups.get(row.base);
      if (!base) { base = new Map(); groups.set(row.base, base); }
      let pairs = base.get(first.key);
      if (!pairs) { pairs = new Map(); base.set(first.key, pairs); }
      let entry = pairs.get(second.key);
      if (!entry) {
        entry = { pair: { base: row.base, longKey: first.key, shortKey: second.key }, first, second,
          seen: 0 };
        pairs.set(second.key, entry);
      }
      if (entry.pair.identity === undefined || entry.first !== first || entry.second !== second) {
        // Preserve the existing locale ordering inside catalog fingerprints.
        const identity = first.key.localeCompare(second.key) <= 0 ? `[${first.identity},${second.identity}]` : `[${second.identity},${first.identity}]`;
        entry.pair = { base: row.base, longKey: first.key, shortKey: second.key, identity,
          ...listingFields(first.listedAt, second.listedAt) };
        entry.first = first; entry.second = second; changed = true;
      }
      if (entry.seen !== revision) { entry.seen = revision; selected.push(entry); }
    }
    for (const entry of entries) if (entry.seen !== revision) {
      const base = groups.get(entry.pair.base)!, pairs = base.get(entry.pair.longKey)!;
      pairs.delete(entry.pair.shortKey);
      if (!pairs.size) base.delete(entry.pair.longKey);
      if (!base.size) groups.delete(entry.pair.base);
    }
    for (const [key, leg] of legs) if (leg.seen !== revision) legs.delete(key);
    if (changed || selected.length !== entries.length) {
      // Prioritize the current ranking when membership changes. Reordering alone
      // must not rebuild subscriptions or reset a slow contract's progress.
      entries = selected;
      result = entries.map(entry => entry.pair);
    }
    return result;
  };
}

function listingFields(longListedAt?: number | null, shortListedAt?: number | null) {
  return { ...(longListedAt == null ? {} : { longListedAt }), ...(shortListedAt == null ? {} : { shortListedAt }) };
}
export function canonicalScannerDataPair(pair: ScannerDataPair): ScannerDataPair {
  const [longKey, shortKey] = [pair.longKey, pair.shortKey].sort();
  const listings = longKey === pair.longKey ? listingFields(pair.longListedAt, pair.shortListedAt) : listingFields(pair.shortListedAt, pair.longListedAt);
  return { base: pair.base, longKey, shortKey, ...(pair.identity === undefined ? {} : { identity: pair.identity }), ...listings };
}
export function scannerDataPairKey(pair: FundingHistoryPairRequest): string {
  const { base, longKey, shortKey } = pair;
  return JSON.stringify(longKey < shortKey ? [base, longKey, shortKey] : [base, shortKey, longKey]);
}
export function scannerDataSelectionKey(pairs: ScannerDataPair[]): string {
  const unique = new Map(pairs.map(pair => [scannerDataPairKey(pair), canonicalScannerDataPair(pair)]));
  return JSON.stringify([...unique].sort(([a], [b]) => a.localeCompare(b)).map(([, pair]) => pair));
}
export function scannerDataRequirementsKey(requirements: ScannerDataRequirements): string {
  const historyHours = [...new Set(requirements.historyHours)].sort((a, b) => a - b);
  return JSON.stringify(requirements.stability
    ? { metrics: requirements.metrics, historyHours, stability: true }
    : { metrics: requirements.metrics, historyHours });
}
/** A quote update can precede the subscription effect that drops the old totals. */
export function scannerWindowMatches(value: FundingWindowTotal, forward: boolean, long?: number | null, short?: number | null): boolean {
  // A legacy total without listing metadata may only cover time since listing.
  const listedAt = Math.max(long ?? 0, short ?? 0, value.longListedAt ?? 0, value.shortListedAt ?? 0);
  if (listedAt && value.netPercent !== null && value.asOf !== null && listedAt > value.asOf - value.hours * 3_600_000) return false;
  return !listingChanged(long, forward ? value.longListedAt : value.shortListedAt)
    && !listingChanged(short, forward ? value.shortListedAt : value.longListedAt);
}
/** Consumers never need to infer which direction a cached canonical sum uses. */
export function scannerDataHistoryForPair(report: Pick<PerpetualScannerDataReport, 'history'> | null | undefined, pair: FundingHistoryPairRequest, hours: FundingWindowHours): FundingWindowTotal | undefined {
  const value = report?.history[scannerDataPairKey(pair)]?.[hours];
  if (!value) return undefined;
  const forward = pair.longKey < pair.shortKey;
  if (!scannerWindowMatches(value, forward, pair.longListedAt, pair.shortListedAt)) return undefined;
  if (forward) return value;
  const { longListedAt, shortListedAt, stability, ...rest } = value;
  return {
    ...rest,
    ...listingFields(shortListedAt, longListedAt),
    longPercent: value.shortPercent,
    shortPercent: value.longPercent,
    longCount: value.shortCount,
    shortCount: value.longCount,
    netPercent: value.netPercent === null ? null : (value.netPercent === 0 ? 0 : -value.netPercent),
    ...(stability ? { stability: { ...stability, forward: stability.reverse, reverse: stability.forward } } : {}),
  };
}

// Filtering, ranking, progress and the shortlist visit the same immutable row.
// Cache only its identity, never the projected result or its live freshness.
const rowKeys = new WeakMap<PerpetualSpread, { pair: FundingHistoryPairRequest; key: string }>();
export function scannerDataStabilityForRow(
  report: Pick<PerpetualScannerDataReport, 'history'> | null | undefined,
  row: PerpetualSpread, hours: 72 | 168 | 720, now: number,
) {
  if (!report) return undefined;
  const longKey = `${row.long.exchange}:${row.long.symbol}`, shortKey = `${row.short.exchange}:${row.short.symbol}`;
  let cached = rowKeys.get(row);
  if (!cached || cached.pair.base !== row.base || cached.pair.longKey !== longKey || cached.pair.shortKey !== shortKey
    || cached.pair.longListedAt !== row.long.listedAt || cached.pair.shortListedAt !== row.short.listedAt) {
    const pair = { base: row.base, longKey, shortKey, longListedAt: row.long.listedAt, shortListedAt: row.short.listedAt };
    cached = { pair, key: scannerDataPairKey(pair) };
    rowKeys.set(row, cached);
  }
  return directedStability(report.history[cached.key]?.[hours], cached.pair, hours, now);
}

/** Direction-safe stability projection for a pair with live freshness verification (L049).
 * Returns undefined when the pair/window has not returned stability yet or its listing changed. */
export function scannerDataStabilityForPair(
  report: Pick<PerpetualScannerDataReport, 'history'> | null | undefined,
  pair: FundingHistoryPairRequest,
  hours: 72 | 168 | 720,
  now: number,
): DirectedFundingStability | undefined {
  return directedStability(report?.history[scannerDataPairKey(pair)]?.[hours], pair, hours, now);
}
function directedStability(value: FundingWindowTotal | undefined, pair: FundingHistoryPairRequest, hours: 72 | 168 | 720,
  now: number): DirectedFundingStability | undefined {
  if (!value?.stability) return undefined;
  const forward = pair.longKey < pair.shortKey;
  if (!scannerWindowMatches(value, forward, pair.longListedAt, pair.shortListedAt)) return undefined;
  const st = value.stability;
  if (st.days !== hours / 24) return undefined;
  const netPercent = value.netPercent === null ? null : (forward ? value.netPercent : (value.netPercent === 0 ? 0 : -value.netPercent));
  const rawMetrics = forward ? st.forward : st.reverse;
  if (value.asOf === null) {
    if (st.status === 'ready') {
      const status = value.status === 'ready' ? 'stale' : value.status;
      return {
        days: st.days, status, reason: value.reason || '历史截止时间缺失，暂不计算稳定度',
        validDays: 0, totalDays: st.totalDays, asOf: null, freshUntil: value.freshUntil,
        netPercent: null, metrics: null,
      };
    }
    return {
      days: st.days, status: st.status, reason: st.reason,
      validDays: st.validDays, totalDays: st.totalDays, asOf: null, freshUntil: value.freshUntil,
      netPercent, metrics: null,
    };
  }
  if (Number.isFinite(now)) {
    if (value.asOf > now + 5_000) {
      return {
        days: st.days, status: 'stale', reason: '历史截止时间超前，暂不计算稳定度',
        validDays: st.validDays, totalDays: st.totalDays, asOf: value.asOf, freshUntil: value.freshUntil,
        netPercent: null, metrics: null,
      };
    }
    const hasGapOrLate = st.status === 'partial' && (st.reason === SETTLEMENT_GAP_REASON || st.reason === KRAKEN_TAIL_REASON);
    if (!hasGapOrLate && st.status !== 'unsupported' && !fundingTotalIsFresh(value, now)) {
      return {
        days: st.days, status: 'stale', reason: '历史已过期，保留已取得的结算数据',
        validDays: st.validDays, totalDays: st.totalDays, asOf: value.asOf, freshUntil: value.freshUntil,
        netPercent, metrics: rawMetrics,
      };
    }
  }
  return {
    days: st.days, status: st.status, reason: st.reason,
    validDays: st.validDays, totalDays: st.totalDays, asOf: value.asOf, freshUntil: value.freshUntil,
    netPercent, metrics: rawMetrics,
  };
}
