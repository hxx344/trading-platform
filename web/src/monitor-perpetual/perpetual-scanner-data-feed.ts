// 复制自 project-aggregation 工作台 modules/monitor/lib/perpetual-scanner-data-feed.ts（提交 c84ba27）。改动：资金费历史、市场指标与
// 汇总数据的类型和函数指向 src/vendor 的副本。
import { fundingTotalIsFresh, type FundingWindowHours, type FundingWindowTotal } from '../../../src/vendor/perpetual-funding-history.ts';
import { confirmedListing } from '../../../src/vendor/perpetual-price-history.ts';
import { readAccessDenied } from '../live-resource.ts';
import { READ_SESSION_EXPIRED } from '../shared/read-cache-events.ts';
import { resetScannerStorage, SCANNER_RESET } from '../shared/scanner-cache-scope.ts';
import { MAX_RETENTION_MS, scannerStore, type ScannerStore } from './perpetual-scanner-store.ts';
import { restoreSettledDecisions, settledDecisions } from './perpetual-stability-match.ts';
import type { FundingStabilityFilter } from './perpetual-truth.ts';
import { backgroundReadDelay } from '../shared/read-activity.ts';
import { pairReadBudget, readPairBatches } from './perpetual-pair-batches.ts';
import { isPerpetualMarketMetricsReport } from './perpetual-market-metrics-feed.ts';
import { PERPETUAL_MARKET_METRICS_REFRESH_MS, type PerpetualMarketMetricsLeg } from '../../../src/vendor/perpetual-market-metrics.ts';
import { fitsScannerHistoryBatch, SCANNER_HISTORY_BATCH, scannerDataPairKey, scannerDataRequirementsKey, scannerDataSelectionKey, scannerDataWireRequest, scannerWindowMatches,
  type PerpetualScannerDataReport, type ScannerDataPair, type ScannerDataRequest, type ScannerDataRequirements } from '../../../src/vendor/perpetual-scanner-data.ts';

const HISTORY_REFRESH_MS = 300_000, POLL_MS = 3_000, FAILURE_MS = 60_000, NO_PROGRESS_MS = 20 * 60_000;
const HOURS: FundingWindowHours[] = [24, 72, 168, 720];
const STABILITY_HOURS = new Set<FundingWindowHours>([72, 168, 720]);
const emptyRequirements = (): ScannerDataRequirements => ({ metrics: false, historyHours: [] });
const enabled = (requirements: ScannerDataRequirements) => requirements.metrics || requirements.historyHours.length > 0;
const timestamp = (value: unknown) => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
const object = (value: unknown): value is Record<string, unknown> => Boolean(value) && typeof value === 'object' && !Array.isArray(value);

function isStabilityMetrics(raw: unknown, totalDays: number): boolean {
  if (!object(raw)) return false;
  return timestamp(raw.positiveDays) && Number(raw.positiveDays) <= totalDays
    && typeof raw.positiveRatio === 'number' && Number.isFinite(raw.positiveRatio) && raw.positiveRatio >= 0 && raw.positiveRatio <= 1
    && typeof raw.worstDayPercent === 'number' && Number.isFinite(raw.worstDayPercent)
    && timestamp(raw.longestNegativeDays) && Number(raw.longestNegativeDays) <= totalDays
    && typeof raw.maxDrawdownPercent === 'number' && Number.isFinite(raw.maxDrawdownPercent) && raw.maxDrawdownPercent >= 0
    && typeof raw.meanDayPercent === 'number' && Number.isFinite(raw.meanDayPercent)
    && (raw.stdAnnPercent === undefined || raw.stdAnnPercent === null
      || (typeof raw.stdAnnPercent === 'number' && Number.isFinite(raw.stdAnnPercent) && raw.stdAnnPercent >= 0));
}

function isCanonicalWindowStability(raw: unknown, hours: number): boolean {
  if (raw === undefined) return true;
  if (!object(raw)) return false;
  const days = raw.days;
  if ((days !== 3 && days !== 7 && days !== 30) || days !== hours / 24) return false;
  if (!['ready', 'pending', 'partial', 'stale', 'error', 'unsupported'].includes(String(raw.status)) || typeof raw.reason !== 'string') return false;
  if (raw.totalDays !== days || !timestamp(raw.validDays) || Number(raw.validDays) > days) return false;
  const validDays = Number(raw.validDays);
  if (raw.forward === null && raw.reverse === null) return raw.status !== 'ready';
  if (validDays !== days || !isStabilityMetrics(raw.forward, days) || !isStabilityMetrics(raw.reverse, days)) return false;
  const forward = raw.forward as Record<string, unknown>;
  const reverse = raw.reverse as Record<string, unknown>;
  return Number(forward.positiveDays) + Number(reverse.positiveDays) <= validDays;
}

export function isPerpetualScannerDataReport(input: unknown): input is PerpetualScannerDataReport {
  if (!object(input) || input.schemaVersion !== 1 || !timestamp(input.generatedAt) || !object(input.history)
    || (input.historyBatch !== undefined && input.historyBatch !== 'archive' && input.historyBatch !== 'bounded')
    || Object.keys(input.history).length > (input.historyBatch ? SCANNER_HISTORY_BATCH : 30) || (input.storageError !== undefined && typeof input.storageError !== 'string')
    || !isPerpetualMarketMetricsReport({ schemaVersion: 1, generatedAt: input.generatedAt, legs: input.metrics })) return false;
  const generatedAt = Number(input.generatedAt);
  return Object.entries(input.history).every(([key, windows]) => {
    try {
      const [base, longKey, shortKey, extra] = JSON.parse(key);
      if (extra !== undefined || typeof base !== 'string' || typeof longKey !== 'string' || typeof shortKey !== 'string'
        || key !== scannerDataPairKey({ base, longKey, shortKey }) || !object(windows)) return false;
      return Object.entries(windows).every(([hours, raw]) => {
        if (!HOURS.includes(Number(hours) as FundingWindowHours) || !object(raw) || raw.hours !== Number(hours)
          || !['ready', 'pending', 'partial', 'stale', 'error', 'unsupported'].includes(String(raw.status)) || typeof raw.reason !== 'string'
          || [raw.longListedAt, raw.shortListedAt].some(at => at != null && !confirmedListing(at, generatedAt))
          || (raw.nextRefreshAt !== undefined && (!timestamp(raw.nextRefreshAt) || !timestamp(raw.freshUntil) || Number(raw.nextRefreshAt) > Number(raw.freshUntil)))
          || (raw.asOf !== null && !timestamp(raw.asOf)) || (raw.freshUntil !== undefined && !timestamp(raw.freshUntil)) || !timestamp(raw.longCount) || !timestamp(raw.shortCount)) return false;
        return ['longPercent', 'shortPercent', 'netPercent'].every(field => raw[field] === null || (typeof raw[field] === 'number' && Number.isFinite(raw[field])))
          && (raw.status !== 'ready' || (raw.asOf !== null && raw.longPercent !== null && raw.shortPercent !== null && raw.netPercent !== null))
          && isCanonicalWindowStability(raw.stability, Number(hours));
      });
    } catch { return false; }
  });
}

interface Timed<T> { value?: T; nextReadAt: number; terminal: boolean; failure?: string; isolated?: boolean }
interface HistorySlot extends Timed<FundingWindowTotal> { stabilityAttempted?: boolean }
export type ScannerBrowserReport = PerpetualScannerDataReport & { rejectedMetrics?: string[] };
interface Entry {
  pair: ScannerDataPair;
  identity: string;
  lastUsed: number;
  metrics?: Timed<Record<string, PerpetualMarketMetricsLeg>> & { round: number; restoredAt?: number; missing?: Set<string> };
  history: Map<FundingWindowHours, HistorySlot>;
  windows?: PerpetualScannerDataReport['history'][string];
  deferred: boolean;
}
interface Subscriber {
  options: ScannerDataFeedOptions;
  pairs: Map<string, ScannerDataPair>;
  requirements: ScannerDataRequirements;
  active: boolean;
  delivered: PerpetualScannerDataReport | null;
  warning?: string;
}
interface BatchItem { entry: Entry; progressAt: number; fingerprint: string }
interface Batch { items: Map<string, BatchItem> }
interface Demand { entry: Entry; requirements: ScannerDataRequirements }
export interface ScannerDataFeedOptions {
  load: (request: ScannerDataRequest, signal: AbortSignal) => Promise<PerpetualScannerDataReport>;
  onData: (report: ScannerBrowserReport) => void;
  onError: (error: string) => void;
  onLoading: (loading: boolean) => void;
  cache?: PerpetualScannerDataCache;
  now?: () => number;
  sourceNow?: () => number;
  readFilter?: () => FundingStabilityFilter | undefined;
  schedule?: (callback: () => void, delay: number) => unknown;
  cancel?: (timer: unknown) => void;
  /** Defaults cover a full 500-contract host rotation before yielding a stall. */
  noProgressMs?: number;
  inactiveLimit?: number;
  /** At most 360 unsettled legs against the production collectors' 500-leg caches. */
  maxPendingPairs?: number;
}

function union(left: ScannerDataRequirements, right: ScannerDataRequirements): ScannerDataRequirements {
  const stability = Boolean(left.stability || right.stability);
  return {
    metrics: left.metrics || right.metrics,
    historyHours: [...new Set([...left.historyHours, ...right.historyHours])].sort((a, b) => a - b),
    ...(stability ? { stability: true } : {}),
  };
}
function mergeLeg(previous: PerpetualMarketMetricsLeg | undefined, incoming: PerpetualMarketMetricsLeg): PerpetualMarketMetricsLeg {
  if (!previous || previous.identity !== incoming.identity || incoming.status === 'unsupported') return incoming;
  const keep = (field: 'volume24h' | 'openInterest') => {
    const old = previous[field], next = incoming[field];
    return old.value !== null && (next.value === null || (next.observedAt ?? 0) < (old.observedAt ?? 0))
      ? { ...old, error: next.error || incoming.error || '更新尚未取得新值，保留上次数据' } : next;
  };
  return { ...incoming, volume24h: keep('volume24h'), openInterest: keep('openInterest') };
}
function predatesListing(leg: PerpetualMarketMetricsLeg | undefined, at?: number | null) {
  return leg && at != null && [leg.volume24h, leg.openInterest].some(field =>
    field.value !== null && (field.observedAt ?? 0) < at);
}
function mergeWindow(previous: FundingWindowTotal | undefined, incoming: FundingWindowTotal): FundingWindowTotal {
  if (previous && previous.netPercent !== null && incoming.status !== 'unsupported' && incoming.status !== 'partial'
    && scannerWindowMatches(previous, true, incoming.longListedAt, incoming.shortListedAt)
    && (incoming.netPercent === null || (incoming.asOf ?? 0) < (previous.asOf ?? 0))) {
    const reason = incoming.reason || '保留上次累计，等待更新';
    return {
      ...previous,
      status: incoming.status,
      reason,
      ...(previous.stability ? { stability: { ...previous.stability, status: incoming.status, reason: incoming.stability?.reason || reason } } : {}),
    };
  }
  if (previous?.stability && !incoming.stability && incoming.status !== 'unsupported' && incoming.status !== 'partial'
    && scannerWindowMatches(previous, true, incoming.longListedAt, incoming.shortListedAt)
    && incoming.asOf !== null && incoming.asOf === previous.asOf) {
    const stability = incoming.status === 'ready'
      ? previous.stability
      : { ...previous.stability, status: incoming.status, reason: incoming.reason || previous.stability.reason };
    return { ...incoming, stability };
  }
  return incoming;
}
type Listings = Pick<ScannerDataPair, 'longListedAt' | 'shortListedAt'>;
interface LegListing { at?: number; quoteAt?: number; pairs: Set<string> }
function rememberListings<T extends Listings>(next: T, previous: Listings): T {
  return { ...next,
    ...(next.longListedAt == null && previous.longListedAt != null ? { longListedAt: previous.longListedAt } : {}),
    ...(next.shortListedAt == null && previous.shortListedAt != null ? { shortListedAt: previous.shortListedAt } : {}) };
}
function failedLeg(key: string, reason: string, previous?: PerpetualMarketMetricsLeg): PerpetualMarketMetricsLeg {
  const split = key.indexOf(':'), missing = { value: null, currency: null, observedAt: null, source: '', error: reason };
  return { key, exchange: key.slice(0, split), symbol: key.slice(split + 1), identity: `missing:${key}`, fetchedAt: null, ...previous,
    status: 'error', error: reason, volume24h: { ...(previous?.volume24h ?? missing), error: reason }, openInterest: { ...(previous?.openInterest ?? missing), error: reason } };
}
function failedWindow(hours: FundingWindowHours, reason: string, previous?: FundingWindowTotal, wantStability = false): FundingWindowTotal {
  const stability = previous?.stability
    ? { ...previous.stability, status: 'error' as const, reason }
    : wantStability && STABILITY_HOURS.has(hours)
      ? { days: (hours / 24) as 3 | 7 | 30, status: 'error' as const, reason, validDays: 0, totalDays: (hours / 24) as 3 | 7 | 30, forward: null, reverse: null }
      : undefined;
  return {
    hours, asOf: null, longPercent: null, shortPercent: null, netPercent: null, longCount: 0, shortCount: 0, ...previous,
    status: 'error', reason,
    ...(stability ? { stability } : {}),
  };
}

/** Amounts belong to contracts. Cover every leg using real, eligible pairs,
 * preferring two new legs per registration. Never use this for pair histories. */
export function metricRegistrationPairs(pairs: ScannerDataPair[], rejected?: ReadonlySet<string>): ScannerDataPair[] {
  // A single new quote elsewhere must not change which pair supplies
  // existing metrics simply because the relative ranking has moved.
  const groups = new Map<string, ScannerDataPair[]>();
  for (const pair of pairs) {
    const group = groups.get(pair.base);
    if (group) group.push(pair);
    else groups.set(pair.base, [pair]);
  }
  const ordered = [...groups.values()].flatMap(group => group.sort((a, b) =>
    a.longKey.localeCompare(b.longKey) || a.shortKey.localeCompare(b.shortKey)));
  const covered = new Set<string>(), result: ScannerDataPair[] = [];
  for (const both of [true, false]) for (const pair of ordered) {
    const left = !covered.has(pair.longKey), right = !covered.has(pair.shortKey);
    if (both ? left && right : left || right) {
      result.push(pair);
      covered.add(pair.longKey);
      covered.add(pair.shortKey);
    }
  }
  if (!rejected?.size) return result;
  // Keep the initial registrations on their own retry clocks. If their
  // common peer disappeared, cover the stranded legs through other real
  // candidates. Keep rejected alternatives subscribed for their normal
  // backoff, but only count an unblocked alternative as covering a leg.
  const primary = new Set(result), missing = new Set<string>();
  for (const pair of primary) if (rejected.has(scannerDataPairKey(pair))) {
    missing.add(pair.longKey); missing.add(pair.shortKey);
  }
  for (const pair of primary) if (!rejected.has(scannerDataPairKey(pair))) {
    missing.delete(pair.longKey); missing.delete(pair.shortKey);
  }
  for (const pair of ordered) {
    if (!missing.size) break;
    if (primary.has(pair) || (!missing.has(pair.longKey) && !missing.has(pair.shortKey))) continue;
    result.push(pair);
    if (rejected.has(scannerDataPairKey(pair))) continue;
    missing.delete(pair.longKey); missing.delete(pair.shortKey);
  }
  return result;
}

function historyDelay(value: FundingWindowTotal, generatedAt: number) {
  const due = value.nextRefreshAt;
  if (value.status !== 'ready' || !due || due <= generatedAt || due - generatedAt > MAX_RETENTION_MS) return HISTORY_REFRESH_MS;
  return Math.max(POLL_MS, due - generatedAt);
}

/** Keep only finished public window/amount values. A miss, withdrawal or
 * failed refresh must replace an earlier success on disk as well. */
function encodeEntry(entry: Entry, generatedAt: number, now: number, filter?: FundingStabilityFilter): string | null {
  if (!entry.identity || !generatedAt) return null;
  const history = [...entry.history.values()].flatMap(slot => {
    const value = slot.value;
    if (!slot.terminal || slot.failure || slot.nextReadAt <= now || !value
      || !['ready', 'partial', 'unsupported'].includes(value.status)
      || (value.stability && !['ready', 'partial', 'unsupported'].includes(value.stability.status))) return [];
    return [{ value, nextReadAt: slot.nextReadAt, decisions: settledDecisions(value, filter) }];
  });
  const slot = entry.metrics;
  const metrics = slot?.terminal && !slot.failure && slot.nextReadAt > now && slot.value
    && Object.values(slot.value).every(leg => leg.status === 'ready' && !leg.error && !leg.volume24h.error && !leg.openInterest.error)
    ? { value: slot.value, nextReadAt: slot.nextReadAt } : undefined;
  if (!history.length && !metrics) return null;
  return JSON.stringify({ identity: entry.identity, long: entry.pair.longListedAt ?? null, short: entry.pair.shortListedAt ?? null,
    generatedAt, writtenAt: now, history, metrics });
}

function restoreEntry(payload: string, key: string, entry: Entry, now: number, sourceNow: number): number {
  try {
    const saved = JSON.parse(payload);
    const { longKey, shortKey, longListedAt, shortListedAt } = entry.pair;
    if (!entry.identity || saved.identity !== entry.identity || saved.long !== (longListedAt ?? null) || saved.short !== (shortListedAt ?? null)
      || !timestamp(saved.writtenAt) || saved.writtenAt > now || now - saved.writtenAt > MAX_RETENTION_MS
      || !timestamp(saved.generatedAt) || saved.generatedAt > sourceNow + 5000
      || !Array.isArray(saved.history) || saved.history.length > HOURS.length) return 0;
    const windows: PerpetualScannerDataReport['history'][string] = {};
    for (const { value } of saved.history) windows[value.hours as FundingWindowHours] = value;
    const metrics = saved.metrics?.value ?? {};
    if (!isPerpetualScannerDataReport({ schemaVersion: 1, generatedAt: saved.generatedAt, history: { [key]: windows }, metrics })) return 0;
    // Respect both clocks. Reopening, reading another window, or a local clock
    // change cannot turn a previously scheduled refresh into a new full TTL.
    const deadline = (next: number, delay: number) => Math.min(next, now + saved.generatedAt + delay - sourceNow);
    for (const { value, nextReadAt, decisions } of saved.history) {
      const delay = historyDelay(value, saved.generatedAt);
      const due = deadline(nextReadAt, delay);
      if (!timestamp(nextReadAt) || due <= now || nextReadAt > saved.writtenAt + MAX_RETENTION_MS
        || !['ready', 'partial', 'unsupported'].includes(value.status)
        || (value.stability && !['ready', 'partial', 'unsupported'].includes(value.stability.status))
        || (value.status === 'ready' && !fundingTotalIsFresh(value, sourceNow))
        || !scannerWindowMatches(value, true, longListedAt, shortListedAt)) continue;
      restoreSettledDecisions(value, decisions);
      entry.history.set(value.hours, { value, nextReadAt: due, terminal: true, stabilityAttempted: !!value.stability });
    }
    if (saved.metrics && timestamp(saved.metrics.nextReadAt) && Object.keys(metrics).length === 2) {
      const due = deadline(saved.metrics.nextReadAt, PERPETUAL_MARKET_METRICS_REFRESH_MS);
      if (due > now && [longKey, shortKey].every(k => metrics[k]?.status === 'ready' && !metrics[k].error
        && !metrics[k].volume24h.error && !metrics[k].openInterest.error && !predatesListing(metrics[k], k === longKey ? longListedAt : shortListedAt))) {
        entry.metrics = { value: metrics, nextReadAt: due, terminal: true, round: 0,
          restoredAt: saved.metrics.nextReadAt - PERPETUAL_MARKET_METRICS_REFRESH_MS };
      }
    }
    return entry.history.size || entry.metrics ? saved.generatedAt : 0;
  } catch { return 0; }
}

/** One in-flight read per browser cache, independent retry clocks per pair. */
export class PerpetualScannerDataCache {
  private historyBatch?: PerpetualScannerDataReport['historyBatch'];
  private peer?: PerpetualScannerDataCache;
  private store?: ScannerStore;
  private restoring = false;
  private restored?: Map<string, string>;
  constructor(peer?: PerpetualScannerDataCache, store?: ScannerStore) {
    this.store = store;
    if (peer) { this.peer = peer; peer.peer = this; }
  }
  private entries = new Map<string, Entry>();
  private listings = new Map<string, LegListing>();
  private subscribers = new Set<Subscriber>();
  private batch: Batch | null = null;
  private waiting = new Map<string, BatchItem>();
  private budget = pairReadBudget();
  private activeDemands?: Map<string, Demand>;
  private allDemands?: Map<string, Demand>;
  private publishTimer: unknown;
  private lastBuild = -Infinity;
  private request: { controller: AbortController; timeout: unknown } | null = null;
  private timer: unknown;
  private environment: Pick<ScannerDataFeedOptions, 'now' | 'schedule' | 'cancel' | 'noProgressMs' | 'inactiveLimit' | 'maxPendingPairs'> | null = null;
  private order = 0;
  private report: ScannerBrowserReport | null = null;
  private round = 0;
  private generatedAt = 0;
  private storageError = '';
  private failure = '';
  private lastReadAt = -Infinity;
  private idleSince?: number;
  private now = () => this.environment?.now?.() ?? Date.now();
  private restore(key: string, entry: Entry, sourceNow: number) {
    const payload = this.restored?.get(key);
    if (!payload) return;
    this.restored!.delete(key);
    this.generatedAt = Math.max(this.generatedAt, restoreEntry(payload, key, entry, this.now(), sourceNow));
  }
  private persist(batch: Batch) {
    if (!this.store) return;
    const changes = new Map<string, string | null>();
    const now = this.now();
    const filter = [...this.subscribers].find(s => s.active)?.options.readFilter?.();
    for (const [key, item] of batch.items) {
      if (this.entries.get(key) === item.entry) changes.set(key, encodeEntry(item.entry, this.generatedAt, now, filter));
    }
    this.store.write(changes);
  }
  private schedule = (callback: () => void, delay: number) => this.environment?.schedule?.(callback, delay) ?? setTimeout(callback, delay);
  private cancel = (timer: unknown) => {
    if (timer === undefined) return;
    if (this.environment?.cancel) this.environment.cancel(timer);
    else clearTimeout(timer as ReturnType<typeof setTimeout>);
  };
  private invalidateDemands() {
    this.activeDemands = this.allDemands = undefined;
  }
  private demands(onlyActive: boolean): Map<string, Demand> {
    const previous = onlyActive ? this.activeDemands : this.allDemands;
    if (previous) return previous;
    const demands = new Map<string, Demand>();
    for (const subscriber of this.subscribers) {
      if (onlyActive && !subscriber.active) continue;
      for (const [key] of subscriber.pairs) {
        const entry = this.entries.get(key);
        if (entry) demands.set(key, { entry, requirements: union(demands.get(key)?.requirements ?? emptyRequirements(), subscriber.requirements) });
      }
    }
    if (onlyActive) this.activeDemands = demands;
    else this.allDemands = demands;
    return demands;
  }
  private prune() {
    // Hidden/offline subscribers retain their full candidate set for re-entry.
    const protectedKeys = this.demands(false), inactive = [...this.entries].filter(([key]) => !protectedKeys.has(key)).sort(([, a], [, b]) => a.lastUsed - b.lastUsed);
    const limit = this.environment?.inactiveLimit ?? (this.historyBatch ? 20_000 : 12_000);
    for (const [key, { pair }] of inactive.slice(0, Math.max(0, inactive.length - limit))) {
      this.entries.delete(key);
      for (const leg of [pair.longKey, pair.shortKey]) {
        const listing = this.listings.get(leg)!;
        listing.pairs.delete(key);
        if (!listing.pairs.size) this.listings.delete(leg);
      }
    }
  }
  private link(leg: string, key: string) {
    let listing = this.listings.get(leg);
    if (!listing) {
      const other = this.peer?.listings.get(leg);
      this.listings.set(leg, listing = { pairs: new Set(), at: other?.at, quoteAt: other?.quoteAt });
    }
    listing.pairs.add(key);
    return listing.at;
  }
  /** The same contract may occur on either side of active and inactive pairs.
   * Replace their entry objects to retire old batches, even on first discovery
   * if an unbound request is still in flight. */
  private observeListing(leg: string, at?: number | null, report?: PerpetualScannerDataReport, fromPeer = false) {
    if (at == null) return;
    const listing = this.listings.get(leg)!;
    if (!report) {
      // A changed filter can resubmit an unchanged quote after the history
      // service has already observed the next generation.
      if (listing.quoteAt === at) return;
      listing.quoteAt = at;
    }
    // A quote or history response can arrive while the other channel has no
    // subscribers. Its inactive pairs and outstanding reads must retire too.
    if (!fromPeer && this.peer?.listings.has(leg)) this.peer.observeListing(leg, at, report, true);
    if (listing.at === at) return;
    if (fromPeer) this.lastBuild = -Infinity;
    const relisted = listing.at != null;
    listing.at = at;
    this.invalidateDemands();
    for (const key of listing.pairs) {
      const previous = this.entries.get(key)!;
      const field = previous.pair.longKey === leg ? 'longListedAt' : 'shortListedAt';
      const pair = { ...previous.pair, [field]: at };
      const reset = relisted || predatesListing(previous.metrics?.value?.[leg], at) || [...previous.history.values()].some(({ value }) =>
        value && !scannerWindowMatches(value, true, pair.longListedAt, pair.shortListedAt));
      // Never coalesce a withdrawal with later successful additions.
      if (reset) {
        this.lastBuild = -Infinity;
        this.restored?.delete(key);
        this.store?.write(new Map([[key, null]]));
      }
      const entry: Entry = reset
        ? { pair, identity: previous.identity, lastUsed: previous.lastUsed, history: new Map(), deferred: false }
        : { ...previous, pair, windows: undefined };
      if (!reset) for (const slot of entry.history.values()) {
        if (slot.value) slot.value = rememberListings(slot.value, pair);
      }
      this.entries.set(key, entry);
      const item = this.batch?.items.get(key);
      if (!item || item.entry !== previous || !report || fromPeer) continue;
      // Only this response's explicitly bound windows may finish the new entry.
      const windows = Object.values(report.history[key] ?? {});
      if (windows.length && windows.every(window => window[field] === at)) item.entry = entry;
    }
  }
  private publishListingChanges() {
    if (this.peer?.lastBuild === -Infinity) {
      this.peer.rebuild();
      this.peer.pump();
    }
  }
  private historyNeedsUpgrade(slot: HistorySlot | undefined, hours: FundingWindowHours, wantStability?: boolean): boolean {
    return Boolean(wantStability && STABILITY_HOURS.has(hours) && slot !== undefined && slot.value?.stability === undefined && !slot.stabilityAttempted);
  }
  private historyTerminal(slot: HistorySlot | undefined, hours: FundingWindowHours, wantStability?: boolean): boolean {
    return Boolean(slot?.terminal && (!wantStability || !STABILITY_HOURS.has(hours) || slot.value?.stability !== undefined || slot.stabilityAttempted));
  }
  private allTerminal(entry: Entry, requirements: ScannerDataRequirements): boolean {
    if (requirements.metrics && !entry.metrics?.terminal) return false;
    return requirements.historyHours.every(hours => this.historyTerminal(entry.history.get(hours), hours, requirements.stability));
  }
  private hasUnseen(entry: Entry, requirements: ScannerDataRequirements): boolean {
    if (requirements.metrics && !entry.metrics) return true;
    return requirements.historyHours.some(hours => {
      const slot = entry.history.get(hours);
      return !slot || this.historyNeedsUpgrade(slot, hours, requirements.stability);
    });
  }
  private nextDueAt(entry: Entry, requirements: ScannerDataRequirements): number {
    let due = Infinity;
    if (requirements.metrics) due = Math.min(due, entry.metrics?.nextReadAt ?? 0);
    for (const hours of requirements.historyHours) {
      const slot = entry.history.get(hours);
      due = Math.min(due, !slot || this.historyNeedsUpgrade(slot, hours, requirements.stability) ? 0 : slot.nextReadAt);
    }
    return due;
  }
  private slots(entry: Entry, requirements: ScannerDataRequirements): (Timed<unknown> | undefined)[] {
    return [...(requirements.metrics ? [entry.metrics] : []), ...requirements.historyHours.map(hours => entry.history.get(hours))];
  }
  private rebuild() {
    this.cancel(this.publishTimer); this.publishTimer = undefined;
    this.lastBuild = this.now();
    const metrics: PerpetualScannerDataReport['metrics'] = Object.create(null), history: PerpetualScannerDataReport['history'] = Object.create(null);
    const priorities = new Map<string, { priority: number; restoredAt: number }>();
    const demands = this.demands(false), progress = { total: 0, completed: 0, pending: 0, deferred: 0 };
    const issues = new Map<string, Entry>();
    const rejectedMetrics: string[] = [];
    for (const [key, { entry, requirements }] of demands) {
      if (enabled(requirements)) {
        progress.total++;
        const slots = this.slots(entry, requirements);
        if (slots.some(slot => slot?.failure) || entry.deferred) issues.set(key, entry);
        if (this.allTerminal(entry, requirements)) progress.completed++;
        else { progress.pending++; if (entry.deferred) progress.deferred++; }
      }
      if (requirements.metrics && entry.metrics?.isolated) rejectedMetrics.push(key);
      if (entry.metrics?.value) for (const [legKey, leg] of Object.entries(entry.metrics.value)) {
        // A rejected pair supplies no evidence about its healthy peer. Preserve
        // the independently read contract, including its original freshness.
        // Within one read round a real leg beats a synthetic failure. A later
        // failed refresh still invalidates that older evidence.
        const priority = entry.metrics.isolated ? -1 : 2 * entry.metrics.round + (entry.metrics.missing?.has(legKey) ? 0 : 1);
        // Restored pairs share round zero, and a shared leg may have been
        // refreshed in a different pair. Never let iteration order undo it.
        const previous = priorities.get(legKey), restoredAt = entry.metrics.restoredAt ?? 0;
        if (!previous || priority > previous.priority || (priority === previous.priority && restoredAt >= previous.restoredAt)) {
          metrics[legKey] = leg;
          priorities.set(legKey, { priority, restoredAt });
        }
      }
      if (entry.history.size) {
        if (!entry.windows) {
          const windows: PerpetualScannerDataReport['history'][string] = {};
          for (const [hours, slot] of entry.history) if (slot.value) windows[hours] = slot.value;
          entry.windows = windows;
        }
        history[key] = entry.windows;
      }
    }
    for (const subscriber of this.subscribers) {
      let failed = 0, deferred = false;
      const reasons = new Set<string>();
      for (const [key, entry] of issues) {
        if (!subscriber.pairs.has(key)) continue;
        const slots = this.slots(entry, subscriber.requirements);
        if (slots.some(slot => slot?.failure)) {
          failed++;
          for (const slot of slots) if (slot?.failure) reasons.add(slot.failure);
        }
        if (entry.deferred && !this.allTerminal(entry, subscriber.requirements)) deferred = true;
      }
      subscriber.warning = [
        failed ? `筛选数据有 ${failed} 对读取失败（${[...reasons].join('、')}），结果可能不完整，稍后自动重试。` : '',
        deferred ? '部分组合长时间未取得完整数据，已继续检查其余组合，缺失数据稍后重试。' : '',
      ].filter(Boolean).join(' ');
    }
    this.report = { schemaVersion: 1, generatedAt: this.generatedAt, metrics, history, progress,
      ...(rejectedMetrics.length ? { rejectedMetrics } : {}), ...(this.storageError ? { storageError: this.storageError } : {}) };
  }
  private publish() {
    for (const subscriber of this.subscribers) if (subscriber.active) {
      if (this.report && subscriber.delivered !== this.report) { subscriber.delivered = this.report; subscriber.options.onData(this.report); }
      subscriber.options.onError(this.failure || subscriber.warning || '');
      subscriber.options.onLoading(Boolean(this.restoring || this.request || this.waiting.size));
    }
  }
  private needs(entry: Entry, requirements: ScannerDataRequirements): ScannerDataRequirements {
    const now = this.now();
    const historyHours = requirements.historyHours.filter(hours => {
      const slot = entry.history.get(hours);
      return (slot?.nextReadAt ?? 0) <= now || this.historyNeedsUpgrade(slot, hours, requirements.stability);
    });
    const stability = Boolean(requirements.stability && historyHours.some(hours => STABILITY_HOURS.has(hours)));
    return {
      metrics: requirements.metrics && (entry.metrics?.nextReadAt ?? 0) <= now,
      historyHours,
      ...(stability ? { stability: true } : {}),
    };
  }
  private postpone(entry: Entry, requirements: ScannerDataRequirements, delay: number, terminal: boolean) {
    const nextReadAt = this.now() + delay;
    if (requirements.metrics) entry.metrics = { round: this.round, ...entry.metrics, terminal, nextReadAt };
    for (const hours of requirements.historyHours) entry.history.set(hours, { ...entry.history.get(hours), terminal, nextReadAt });
  }
  private pauseIfUnused() {
    if ([...this.subscribers].some(subscriber => subscriber.active && subscriber.pairs.size && enabled(subscriber.requirements))) return false;
    this.cancel(this.timer); this.timer = undefined; this.batch = null; this.waiting.clear();
    if (this.request) { const request = this.request; this.request = null; this.cancel(request.timeout); request.controller.abort(); }
    return true;
  }
  private pump = () => {
    this.cancel(this.timer); this.timer = undefined;
    if (this.pauseIfUnused()) { if (this.publishTimer !== undefined) this.rebuild(); this.publish(); return; }
    if (this.store && !this.restored) {
      if (!this.restoring) {
        this.restoring = true;
        const store = this.store;
        void store.read().catch(() => new Map<string, string>()).then(rows => {
          if (this.store !== store) return;
          this.restored = rows;
          this.restoring = false;
          const sourceNow = [...this.subscribers].find(s => s.active)?.options.sourceNow?.() ?? this.now();
          for (const [key, entry] of this.entries) this.restore(key, entry, sourceNow);
          this.rebuild();
          this.pump();
        });
      }
      this.publish();
      return;
    }
    if (this.request) { this.publish(); return; }
    const wait = this.lastReadAt + backgroundReadDelay(0) - this.now();
    if (wait > 0) { if (this.publishTimer !== undefined) this.rebuild(); this.timer = this.schedule(this.pump, wait); this.publish(); return; }
    const demands = this.demands(true), now = this.now();
    // The full archive owns the entire directory independently of page requests.
    // Only its pending pairs can safely yield their registration slots immediately.
    const sweep = this.historyBatch && ![...this.subscribers].some(s => s.active && s.requirements.metrics);
    const archive = sweep && this.historyBatch === 'archive';
    const limit = archive ? Infinity : Math.min(180, Math.max(30, this.environment?.maxPendingPairs ?? 180));
    const batchSize = sweep ? Math.min(SCANNER_HISTORY_BATCH, limit) : 30;
    // A full cold request may need many polls. Keep its own progress clocks,
    // but let other requests use the idle time until those fields are due.
    const items = new Map<string, BatchItem>();
    const overdue: [string, BatchItem][] = [];
    const pendingLegs = sweep && !archive ? new Set<string>() : null;
    let next = Infinity;
    for (const [key, item] of this.waiting) {
      const demand = demands.get(key);
      if (!demand || demand.entry !== item.entry || this.allTerminal(item.entry, demand.requirements)) {
        this.waiting.delete(key);
        continue;
      }
      pendingLegs?.add(item.entry.pair.longKey);
      pendingLegs?.add(item.entry.pair.shortKey);
      const due = this.nextDueAt(item.entry, demand.requirements);
      next = Math.min(next, due);
      if (due <= now && items.size < batchSize) {
        if (archive && items.size >= batchSize / 2) {
          if (overdue.length < batchSize / 2) overdue.push([key, item]);
        } else items.set(key, item);
      }
    }
    const renew = !sweep && (this.waiting.size <= 10 || limit === 30);
    const reserve = renew ? this.waiting.size : items.size;
    // The small collector stores legs. Dense groups can safely register more
    // pairs without exceeding the same 360-contract pending budget.
    const occupied = pendingLegs ? Math.ceil(pendingLegs.size / 2) : this.waiting.size;
    const capacity = Math.min(batchSize - reserve, limit - occupied);
    if (capacity > 0) {
      const first: [string, Entry][] = [], refresh: [string, Entry, number][] = [];
      for (const [key, { entry, requirements }] of demands) {
        if (this.waiting.has(key)) continue;
        if (this.hasUnseen(entry, requirements)) {
          if (first.length < capacity) first.push([key, entry]);
        } else {
          const due = this.nextDueAt(entry, requirements);
          next = Math.min(next, due);
          if (due <= now) refresh.push([key, entry, due]);
        }
      }
      // Reserve seats for overdue refreshes without starving unseen contracts.
      refresh.sort((a, b) => a[2] - b[2]);
      const take = Math.min(first.length, Math.max(capacity - refresh.length, Math.ceil(capacity / 2)));
      for (const [key, entry] of [...first.slice(0, take), ...refresh.slice(0, capacity - take)]) {
        items.set(key, { entry, progressAt: now, fingerprint: '' });
      }
    }
    for (const [key, item] of overdue) if (items.size < batchSize) items.set(key, item);
    if (!items.size) {
      if (this.publishTimer !== undefined) this.rebuild();
      if (Number.isFinite(next)) this.timer = this.schedule(this.pump, Math.max(1, next - now));
      this.publish(); return;
    }
    // When space permits, renew all outstanding registrations together on
    // small collectors. Never resend an entire blocked batch with every read.
    if (renew) {
      for (const [key, item] of this.waiting) if (items.size < batchSize) items.set(key, item);
    }
    this.batch = { items };
    void this.load(this.batch, demands);
  };
  private fail(key: string, entry: Entry, needed: ScannerDataRequirements, failure: string, isolated = false) {
    const reason = `${failure}，保留上次数据并稍后重试`;
    const state = { nextReadAt: this.now() + FAILURE_MS, terminal: true, failure, isolated };
    if (needed.metrics) entry.metrics = { ...state, round: this.round, missing: new Set([entry.pair.longKey, entry.pair.shortKey]),
      value: Object.fromEntries([entry.pair.longKey, entry.pair.shortKey]
      .map(leg => [leg, failedLeg(leg, reason, entry.metrics?.value?.[leg])])) };
    for (const hours of needed.historyHours) {
      const wantStability = Boolean(needed.stability && STABILITY_HOURS.has(hours));
      entry.windows = undefined;
      entry.history.set(hours, {
        ...state,
        stabilityAttempted: wantStability || entry.history.get(hours)?.stabilityAttempted,
        value: failedWindow(hours, reason, entry.history.get(hours)?.value, wantStability),
      });
    }
    this.waiting.delete(key);
    this.lastBuild = -Infinity;
  }
  private async load(batch: Batch, demands: Map<string, Demand>) {
    const owner = [...this.subscribers].find(subscriber => subscriber.active && subscriber.pairs.size);
    if (!owner) return;
    this.round++;
    this.lastReadAt = this.now();
    let requirements = emptyRequirements();
    const requested = new Map<string, ScannerDataRequirements>();
    const pairs = [...batch.items.keys()].flatMap(key => {
      const demand = demands.get(key);
      if (!demand) return [];
      const needed = this.needs(demand.entry, demand.requirements);
      if (enabled(needed)) requested.set(key, needed);
      requirements = union(requirements, needed);
      // Retain unfinished pairs in the registration batch even when another
      // pair supplies this read's due fields, so server LRU cannot evict them.
      return [demand.entry.pair];
    });
    const controller = new AbortController();
    let timedOut = false;
    const request = { controller, timeout: this.schedule(() => { timedOut = true; controller.abort(); }, 12_000) };
    this.request = request; this.publish();
    try {
      const body = (pairs: ScannerDataPair[]) => ({ pairs, ...requirements });
      const results = await readPairBatches(pairs, controller.signal, part => scannerDataWireRequest(body(part)),
        part => owner.options.load(body(part), controller.signal), isPerpetualScannerDataReport, this.budget, fitsScannerHistoryBatch);
      if (this.request !== request || (controller.signal.aborted && !timedOut)) return;
      const byKey = new Map([...results].map(([pair, result]) => [scannerDataPairKey(pair), result]));
      const storageErrors = new Set<string>();
      // Resolve all shared legs before any totals are merged or published.
      for (const [key, { entry }] of batch.items) {
        if (this.entries.get(key) !== entry) continue;
        const result = byKey.get(key);
        if (!result || !('report' in result)) continue;
        const { report } = result;
        if (requirements.historyHours.length) this.historyBatch = report.historyBatch;
        this.generatedAt = Math.max(this.generatedAt, report.generatedAt);
        if (report.storageError) storageErrors.add(report.storageError);
        for (const value of Object.values(report.history[key] ?? {})) {
          this.observeListing(entry.pair.longKey, value.longListedAt, report);
          this.observeListing(entry.pair.shortKey, value.shortListedAt, report);
        }
      }
      const now = this.now(), currentDemands = this.demands(true);
      this.publishListingChanges();
      // Avoid hammering an unchanged full-market backlog. Small selections
      // keep their 3s poll; a broad archive sweep retries within 20s.
      const historyPoll = this.historyBatch === 'archive' ? Math.min(20_000, Math.max(POLL_MS, currentDemands.size)) : POLL_MS;
      this.storageError = [...storageErrors].join(' ');
      for (const [key, item] of batch.items) {
        const entry = this.entries.get(key);
        if (!entry || entry !== item.entry) { batch.items.delete(key); continue; }
        const needed = requested.get(key);
        if (!needed) continue;
        const result = byKey.get(key)!;
        if ('error' in result) {
          this.fail(key, entry, needed, result.error, result.isolated);
          continue;
        }
        const { report } = result;
        this.waiting.delete(key);
        if (needed.metrics) {
          const keys = [entry.pair.longKey, entry.pair.shortKey];
          const missing = new Set(keys.filter(key => !report.metrics[key]));
          const failure = missing.size ? '合约指标未返回' : undefined;
          const legs = keys.map(legKey => {
            const leg = report.metrics[legKey];
            const at = entry.pair.longKey === legKey ? entry.pair.longListedAt : entry.pair.shortListedAt;
            if (predatesListing(leg, at)) return failedLeg(legKey, '合约指标早于当前上市时间');
            if (leg) return leg;
            return failedLeg(legKey, '接口未返回该合约指标', entry.metrics?.value?.[legKey]);
          });
          const terminal = legs.every(leg => leg.status !== 'pending' || Boolean(leg.error));
          const value = Object.fromEntries(legs.map(leg => [leg.key, mergeLeg(entry.metrics?.value?.[leg.key], leg)]));
          if (entry.metrics?.value && legs.some(leg => leg.status !== 'ready' || leg.error || leg.volume24h.error || leg.openInterest.error)) this.lastBuild = -Infinity;
          entry.metrics = { value, terminal, failure, round: this.round, missing: missing.size ? missing : undefined,
            nextReadAt: now + (terminal ? PERPETUAL_MARKET_METRICS_REFRESH_MS : POLL_MS) };
        }
        for (const hours of needed.historyHours) {
          const wantStability = Boolean(needed.stability && STABILITY_HOURS.has(hours));
          const window = report.history[key]?.[hours];
          const previous = entry.history.get(hours);
          const incoming = window ?? failedWindow(hours, '接口未返回该组合窗口', previous?.value, wantStability);
          const terminal = incoming.status !== 'pending' && (!wantStability || incoming.stability?.status !== 'pending');
          if (previous?.value?.status === 'ready' && incoming.status !== 'ready') this.lastBuild = -Infinity;
          const merged = rememberListings(mergeWindow(previous?.value, incoming), entry.pair);
          entry.windows = undefined;
          entry.history.set(hours, {
            value: merged,
            terminal,
            stabilityAttempted: wantStability || merged.stability !== undefined,
            failure: window ? undefined : '历史窗口未返回',
            nextReadAt: now + (!window ? FAILURE_MS : terminal ? historyDelay(window, report.generatedAt) : historyPoll),
          });
        }
        const effective = currentDemands.get(key)?.requirements ?? emptyRequirements();
        if (this.allTerminal(entry, effective)) {
          entry.deferred = false;
          continue;
        }
        // Refilling another position can reintroduce already completed metrics
        // or windows. Only this item's unfinished work measures its progress.
        const fingerprint: unknown[] = [];
        if (effective.metrics && !entry.metrics?.terminal) fingerprint.push(['metrics',
          [entry.pair.longKey, entry.pair.shortKey].map(legKey => {
            const leg = entry.metrics?.value?.[legKey];
            // A fresh timestamp on a ready peer cannot advance the stuck leg.
            return leg ? [leg.status, leg.error] : null;
          })]);
        for (const hours of effective.historyHours) {
          const slot = entry.history.get(hours), value = slot?.value;
          // A newer tail cutoff alone does not fill an older history gap.
          if (!this.historyTerminal(slot, hours, effective.stability)) {
            fingerprint.push([hours, value?.status, value?.longCount, value?.shortCount, value?.reason, value?.stability?.status, value?.stability?.validDays]);
          }
        }
        const serialized = JSON.stringify(fingerprint);
        if (serialized !== item.fingerprint) { item.fingerprint = serialized; item.progressAt = now; }
        else if (now - item.progressAt >= (this.environment?.noProgressMs ?? NO_PROGRESS_MS)) {
          const unfinished = { metrics: effective.metrics && !entry.metrics?.terminal,
            historyHours: effective.historyHours.filter(hours => !this.historyTerminal(entry.history.get(hours), hours, effective.stability)) };
          this.postpone(entry, unfinished, HISTORY_REFRESH_MS, false); entry.deferred = true;
        }
        if (!entry.deferred || (effective.metrics && entry.metrics && !entry.metrics.terminal && entry.metrics.nextReadAt <= now + POLL_MS)
          || effective.historyHours.some(hours => {
            const slot = entry.history.get(hours);
            return slot && !this.historyTerminal(slot, hours, effective.stability) && (this.historyNeedsUpgrade(slot, hours, effective.stability) || slot.nextReadAt <= now + historyPoll);
          })) {
          this.waiting.set(key, item);
        }
      }
      const remaining = this.lastBuild + 200 - now;
      if (remaining <= 0 || currentDemands.size <= 180 || !this.report?.generatedAt) this.rebuild();
      else if (this.publishTimer === undefined) {
        this.publishTimer = this.schedule(() => { this.rebuild(); this.publish(); }, remaining);
      }
    } catch (cause) {
      if (this.request !== request || (controller.signal.aborted && !timedOut)) return;
      if (readAccessDenied(cause)) {
        if (this === browserCache || this === metricsCache) resetScannerStorage();
        else this.clear();
        return;
      }
      for (const [key, item] of batch.items) {
        const entry = this.entries.get(key);
        if (!entry || entry !== item.entry) continue;
        const needed = requested.get(key);
        if (!needed) continue;
        this.fail(key, entry, needed, timedOut ? '请求超时' : '筛选数据读取失败');
      }
      this.batch = null; this.rebuild();
    } finally {
      this.cancel(request.timeout);
      if (this.request === request) {
        this.persist(batch);
        this.request = null; this.batch = null; this.publish(); queueMicrotask(this.pump);
      }
    }
  }
  clear() {
    this.store?.close?.();
    this.store = undefined; this.restored = undefined; this.restoring = false;
    const request = this.request;
    this.request = null;
    if (request) { this.cancel(request.timeout); request.controller.abort(); }
    this.cancel(this.timer); this.timer = undefined;
    this.batch = null; this.waiting.clear(); this.entries.clear(); this.listings.clear();
    this.budget = pairReadBudget();
    this.historyBatch = undefined;
    this.failure = '筛选数据不可用，重新进入后核对。';
    this.generatedAt = 0; this.storageError = ''; this.lastReadAt = -Infinity;
    this.invalidateDemands(); this.rebuild(); this.publish();
    this.failure = '';
  }
  subscribe(options: ScannerDataFeedOptions) {
    if (!this.environment) {
      const { now, schedule, cancel, noProgressMs, inactiveLimit, maxPendingPairs } = options;
      this.environment = { now, schedule, cancel, noProgressMs, inactiveLimit, maxPendingPairs };
    }
    // Idle tabs own no clocks or network requests. Expire lazily, before
    // binding a new selection. Existing slots keep their original deadlines.
    if (this.idleSince !== undefined && (this.now() < this.idleSince || (!this.store && this.now() - this.idleSince >= HISTORY_REFRESH_MS))) this.clear();
    this.idleSince = undefined;
    const subscriber: Subscriber = { options, pairs: new Map(), requirements: emptyRequirements(), active: false, delivered: null };
    this.subscribers.add(subscriber);
    let stopped = false, selectionKey = '[]', requirementsKey = scannerDataRequirementsKey(subscriber.requirements);
    return {
      refresh: () => { if (!stopped) this.pump(); },
      setSelection: (pairs: ScannerDataPair[], requirements: ScannerDataRequirements, ranked = false) => {
        if (stopped) return;
        // The panel's selector already supplies unique canonical pairs with
        // stable references. Other subscribers may supply reversed duplicates.
        const nextSelection = ranked ? '' : scannerDataSelectionKey(pairs), nextRequirements = scannerDataRequirementsKey(requirements);
        if (!ranked && nextSelection === selectionKey && nextRequirements === requirementsKey) return;
        selectionKey = nextSelection; requirementsKey = nextRequirements;
        subscriber.requirements = JSON.parse(nextRequirements) as ScannerDataRequirements;
        subscriber.pairs = new Map((ranked ? pairs : JSON.parse(nextSelection) as ScannerDataPair[]).map(pair => [scannerDataPairKey(pair), pair]));
        const sourceNow = options.sourceNow?.() ?? this.now();
        for (const [key, pair] of subscriber.pairs) {
          const entry = this.entries.get(key), identity = pair.identity ?? '';
          if (!entry || entry.identity !== identity) {
            const current = { ...pair, longListedAt: this.link(pair.longKey, key), shortListedAt: this.link(pair.shortKey, key) };
            this.entries.set(key, { pair: current, identity, lastUsed: ++this.order, history: new Map(), deferred: false });
          } else entry.lastUsed = ++this.order;
          this.observeListing(pair.longKey, pair.longListedAt);
          this.observeListing(pair.shortKey, pair.shortListedAt);
          if (!entry) this.restore(key, this.entries.get(key)!, sourceNow);
        }
        this.publishListingChanges();
        this.invalidateDemands(); this.prune(); this.rebuild(); this.pump();
      },
      setActive: (active: boolean) => {
        if (stopped || subscriber.active === active) return;
        subscriber.active = active; this.invalidateDemands();
        if (!active) options.onLoading(false);
        this.pump();
      },
      stop: () => {
        if (stopped) return;
        stopped = true; this.subscribers.delete(subscriber);
        if (!this.subscribers.size) this.idleSince = this.now();
        this.invalidateDemands(); this.prune(); this.rebuild(); this.pump();
      },
    };
  }
}

export const createPerpetualScannerDataCache = () => new PerpetualScannerDataCache();
let browserCache: PerpetualScannerDataCache | undefined;
let metricsCache: PerpetualScannerDataCache | undefined;
let currentStream: string | undefined;
export function clearPerpetualScannerDataCache() {
  browserCache?.clear();
  metricsCache?.clear();
  browserCache = undefined;
  metricsCache = undefined;
  currentStream = undefined;
}
globalThis.addEventListener?.(READ_SESSION_EXPIRED, clearPerpetualScannerDataCache);
globalThis.addEventListener?.(SCANNER_RESET, clearPerpetualScannerDataCache);

export function startPerpetualScannerDataFeed(options: ScannerDataFeedOptions, streamId?: string, metricsOnly = false) {
  if (options.cache || typeof window === 'undefined' || !streamId) {
    return (options.cache ?? createPerpetualScannerDataCache()).subscribe(options);
  }
  if (streamId !== currentStream) {
    clearPerpetualScannerDataCache();
    currentStream = streamId;
  }
  metricsCache ??= new PerpetualScannerDataCache(undefined, scannerStore('metrics', streamId));
  if (metricsOnly) return metricsCache.subscribe(options);
  browserCache ??= new PerpetualScannerDataCache(metricsCache, scannerStore('history', streamId));
  return browserCache.subscribe(options);
}
