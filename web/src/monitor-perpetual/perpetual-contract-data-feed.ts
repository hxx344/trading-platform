// 复制自 project-aggregation 工作台 modules/monitor/lib/perpetual-contract-data-feed.ts（提交 c84ba27）。改动：资金费历史指向 src/vendor 的副本，read-activity 为本服务的独立页版。
import type { FundingHistoryPairRequest } from "../../../src/vendor/perpetual-funding-history.ts";
import { listingChanged } from "../../../src/vendor/perpetual-price-history.ts";
import { readAccessDenied } from '../live-resource.ts';
import { backgroundReadDelay } from '../shared/read-activity.ts';
import { READ_SESSION_EXPIRED } from '../shared/read-cache-events.ts';
import { pairReadBudget, readPairBatches } from './perpetual-pair-batches.ts';

const errorStatus = (cause: unknown) => (cause as { status?: number } | null)?.status;
type CacheEvent = 'denied' | 'cleared' | 'expired';
const handledCacheEvents = new WeakMap<PerpetualContractDataCache<unknown>, WeakSet<Event>>();

interface ContractLeg { key: string; identity: string; status: string; error: string }
interface ContractReport<Leg> { schemaVersion: 1; generatedAt: number; legs: Record<string, Leg>; storageError?: string }
interface CacheEntry<Leg> { leg?: Leg; nextReadAt: number; failed?: boolean; version?: string }
interface SharedRequest { controller: AbortController; keys: Set<string>; listings: Map<string, number>; versions: Map<string, string>; clearTimeout: () => void }

export interface PerpetualContractDataCache<Leg> {
  entries: Map<string, CacheEntry<Leg>>;
  report: ContractReport<Leg> | null;
  request: SharedRequest | null;
  listeners: Set<(event?: CacheEvent) => void>;
  active: Set<object>;
  failure: { keys: Set<string>; message: string } | null;
  lastReadAt: number;
}

/** A factory allows isolated server/test instances; only the browser opts into sharing. */
export function createPerpetualContractDataCache<Leg>(): PerpetualContractDataCache<Leg> {
  return { entries: new Map(), report: null, request: null, listeners: new Set(), active: new Set(), failure: null, lastReadAt: -Infinity };
}

/** Evict all cached contract legs and abort any shared read (e.g. on session expiry/logout). */
export function clearPerpetualContractDataCache<Leg>(
  cache: PerpetualContractDataCache<Leg>,
  options?: { expired?: boolean; event?: Event },
): void {
  if (options?.event) {
    let seen = handledCacheEvents.get(cache as PerpetualContractDataCache<unknown>);
    if (!seen) {
      seen = new WeakSet<Event>();
      handledCacheEvents.set(cache as PerpetualContractDataCache<unknown>, seen);
    }
    if (seen.has(options.event)) return;
    seen.add(options.event);
  }
  if (cache.request) {
    const request = cache.request;
    cache.request = null;
    request.clearTimeout();
    request.controller.abort();
  }
  cache.entries.clear();
  cache.report = null;
  cache.failure = null;
  cache.lastReadAt = -Infinity;
  const kind: CacheEvent = options?.expired ? 'expired' : 'cleared';
  for (const listener of [...cache.listeners]) listener(kind);
}

/** Prices, quote times and ranking order do not change the requested contracts. */
export function perpetualContractRequestKey(pairs: FundingHistoryPairRequest[]) {
  const entries = new Map<string, FundingHistoryPairRequest>();
  for (const { base, longKey, shortKey, longListedAt, shortListedAt } of pairs.slice(0, 30)) {
    entries.set(JSON.stringify([base, longKey, shortKey]), { base, longKey, shortKey,
      ...(longListedAt == null ? {} : { longListedAt }), ...(shortListedAt == null ? {} : { shortListedAt }) });
  }
  return JSON.stringify([...entries].sort(([a], [b]) => a.localeCompare(b)).map(([, pair]) => pair));
}

export function contractListings(pairs: FundingHistoryPairRequest[]) {
  const listings = new Map<string, number>();
  for (const pair of pairs) {
    if (pair.longListedAt != null) listings.set(pair.longKey, pair.longListedAt);
    if (pair.shortListedAt != null) listings.set(pair.shortKey, pair.shortListedAt);
  }
  return listings;
}

export interface PerpetualContractFeedOptions<Leg> {
  load: (pairs: FundingHistoryPairRequest[], signal: AbortSignal) => Promise<ContractReport<Leg>>;
  onData: (report: ContractReport<Leg> | null) => void;
  onError: (message: string) => void;
  onFailedKeys?: (keys: ReadonlySet<string>) => void;
  onLoading: (loading: boolean) => void;
  onExpired?: () => void;
  cache?: PerpetualContractDataCache<Leg>;
  now?: () => number;
  schedule?: (callback: () => void, delay: number) => unknown;
  cancel?: (timer: unknown) => void;
}

interface ContractFeedPolicy<Leg> {
  validate: (value: unknown) => value is ContractReport<Leg>;
  forListing?: (leg: Leg, listedAt?: number) => Leg | undefined;
  merge: (previous: Leg | undefined, incoming: Leg) => Leg;
  refreshAfter: (leg: Leg) => number;
  missingMessage: string;
  failureMessage: string;
  deniedMessage?: string;
}

/** Shared requests and per-leg freshness survive selections, pagination and hook remounts. */
export function startPerpetualContractDataFeed<Leg extends ContractLeg>(options: PerpetualContractFeedOptions<Leg>, policy: ContractFeedPolicy<Leg>) {
  const cache = options.cache ?? createPerpetualContractDataCache<Leg>();
  const now = options.now ?? Date.now;
  const schedule = options.schedule ?? ((callback, delay) => setTimeout(callback, delay));
  const cancel = options.cancel ?? (timer => clearTimeout(timer as ReturnType<typeof setTimeout>));
  const subscriber = {};
  const budget = pairReadBudget();
  let active = false, stopped = false, selecting = false;
  let pairs: FundingHistoryPairRequest[] = [], key = "[]";
  let versions = new Map<string, string>();
  let refreshTimer: unknown, debounceTimer: unknown, deadlineTimer: unknown;
  let delivered: ContractReport<Leg> | null = null;
  let retryAt = 0;
  let notifyingExpired = false;
  const clear = (timer: unknown) => { if (timer !== undefined) cancel(timer); };
  const legKeys = () => new Set(pairs.flatMap(pair => [pair.longKey, pair.shortKey]));
  function triggerExpired() {
    if (notifyingExpired) return;
    notifyingExpired = true;
    try { options.onExpired?.(); } finally { notifyingExpired = false; }
  }
  function clearSelectionTimers() { clear(debounceTimer); clear(deadlineTimer); debounceTimer = deadlineTimer = undefined; selecting = false; }
  function clearTimers() { clearSelectionTimers(); clear(refreshTimer); refreshTimer = undefined; }
  function notify(event?: CacheEvent) { for (const listener of [...cache.listeners]) listener(event); }
  function abortIfUnused() {
    if (cache.active.size || !cache.request) return;
    const request = cache.request;
    cache.request = null;
    request.clearTimeout(); request.controller.abort();
  }
  function publish() {
    if (!active || stopped) return;
    if (delivered !== cache.report) { delivered = cache.report; options.onData(cache.report); }
    const keys = legKeys();
    // Denials still clear the shared cache. Ordinary errors are scoped to
    // the failed legs and expire only when those legs are re-read or evicted.
    const failed = new Set([...keys].filter(key => cache.entries.get(key)?.failed || cache.failure?.keys.has(key)));
    options.onFailedKeys?.(failed);
    options.onError(failed.size ? cache.failure?.message ?? policy.failureMessage : "");
    options.onLoading(Boolean(cache.request && [...keys].some(key => cache.request!.keys.has(key))));
  }
  function snapshot(report: ContractReport<Leg> | null) {
    while (cache.entries.size > 500) cache.entries.delete(cache.entries.keys().next().value!);
    if (!report) return;
    cache.report = { schemaVersion: 1, generatedAt: Math.max(report.generatedAt, cache.report?.generatedAt ?? 0), legs: Object.fromEntries([...cache.entries].flatMap(([key, entry]) => entry.leg ? [[key, entry.leg]] : [])), ...(report.storageError ? { storageError: report.storageError } : {}) };
  }
  function synchronize(event?: CacheEvent) {
    if (event === 'cleared' || event === 'expired') {
      clearTimers();
      retryAt = 0;
      if (!active || stopped) { delivered = null; return; }
      if (delivered !== cache.report) { delivered = cache.report; options.onData(cache.report); }
      options.onFailedKeys?.(new Set());
      options.onLoading(false);
      if (event === 'expired') {
        if (pairs.length > 0) {
          options.onError(policy.deniedMessage ?? policy.failureMessage);
          triggerExpired();
        } else {
          options.onError("");
        }
      } else {
        options.onError("");
      }
      return;
    }
    if (event === 'denied') retryAt = Math.max(retryAt, now() + 60_000);
    else if (cache.report) retryAt = 0;
    publish();
    clear(refreshTimer); refreshTimer = undefined;
    if (stopped || !active || !pairs.length || selecting || cache.request) return;
    const earliest = Math.max(retryAt, Math.min(...[...legKeys()].map(key => cache.entries.get(key)?.nextReadAt ?? 0)));
    if (earliest <= now()) { void load(); return; }
    refreshTimer = schedule(() => { refreshTimer = undefined; synchronize(); }, Math.max(1, earliest - now()));
  }
  async function load() {
    if (stopped || !active || selecting || cache.request) return;
    const wait = cache.lastReadAt + backgroundReadDelay(0) - now();
    if (wait > 0) { clear(refreshTimer); refreshTimer = schedule(() => { void load(); }, wait); return; }
    const at = now();
    const keys = new Set([...legKeys()].filter(key => (cache.entries.get(key)?.nextReadAt ?? 0) <= at));
    if (!keys.size) { synchronize(); return; }
    // A pair is only a means of reading the due legs. Do not overwrite a
    // still-current peer on failure, or poll a failed peer every three seconds
    // when another pair already covers the pending leg.
    const candidates = pairs.filter(pair => keys.has(pair.longKey) || keys.has(pair.shortKey));
    const requested = candidates.filter(pair => ![pair.longKey, pair.shortKey].some(key => !keys.has(key) && cache.entries.get(key)?.failed));
    if (requested.length !== candidates.length) {
      const covered = new Set(requested.flatMap(pair => [pair.longKey, pair.shortKey]));
      for (const pair of candidates) {
        if (![pair.longKey, pair.shortKey].some(key => keys.has(key) && !covered.has(key))) continue;
        requested.push(pair); covered.add(pair.longKey); covered.add(pair.shortKey);
      }
    }
    cache.lastReadAt = at;
    const controller = new AbortController();
    let timedOut = false;
    const timeout = schedule(() => { timedOut = true; controller.abort(); }, 12_000);
    const request = { controller, keys, listings: contractListings(requested), versions, clearTimeout: () => cancel(timeout) };
    cache.request = request;
    notify();
    let denied = false, expired = false;
    try {
      const results = await readPairBatches(requested, controller.signal, pairs => ({ pairs }),
        part => options.load(part, controller.signal), policy.validate, budget);
      if ((controller.signal.aborted && !timedOut) || cache.request !== request) return;
      const reports = new Map<string, ContractReport<Leg>>();
      let latest = cache.report;
      for (const [pair, result] of results) {
        if (!('report' in result)) continue;
        const { report } = result;
        latest = report;
        for (const key of [pair.longKey, pair.shortKey]) {
          if (report.legs[key]) reports.set(key, report);
        }
      }
      for (const key of keys) {
        const previous = cache.entries.get(key)?.leg, raw = reports.get(key)?.legs[key];
        const version = request.versions.get(key);
        const incoming = raw && policy.forListing ? policy.forListing(raw, request.listings.get(key)) : raw;
        if (raw && !incoming) { cache.entries.set(key, { nextReadAt: now() + 3_000 }); continue; }
        const leg = incoming ? policy.merge(previous, incoming) : previous ? { ...previous, status: "error", error: policy.missingMessage } : undefined;
        cache.entries.delete(key);
        cache.entries.set(key, { leg, version, failed: !incoming, nextReadAt: now() + (incoming ? policy.refreshAfter(incoming) : 60_000) });
      }
      cache.failure = null;
      snapshot(latest);
    } catch (cause) {
      if (cache.request !== request || (controller.signal.aborted && !timedOut)) return;
      if (readAccessDenied(cause)) {
        denied = true;
        expired = errorStatus(cause) === 401;
        cache.entries.clear();
        cache.report = null;
        cache.lastReadAt = -Infinity;
        cache.failure = { keys, message: policy.deniedMessage ?? policy.failureMessage };
      } else {
        for (const key of keys) {
          const previous = cache.entries.get(key);
          cache.entries.delete(key);
          cache.entries.set(key, { ...previous, version: request.versions.get(key), failed: true, nextReadAt: now() + 60_000 });
        }
        if (cache.entries.size > 500) snapshot(cache.report);
      }
    } finally {
      request.clearTimeout();
      if (cache.request === request) {
        cache.request = null;
        notify(denied ? 'denied' : undefined);
        if (expired) triggerExpired();
      }
    }
  }
  function requestLatest() { clearSelectionTimers(); synchronize(); }
  const onSessionExpired = (event: Event) => { clearPerpetualContractDataCache(cache, { expired: true, event }); };
  const sessionTarget = globalThis as {
    addEventListener?: (type: string, listener: (event: Event) => void) => void;
    removeEventListener?: (type: string, listener: (event: Event) => void) => void;
  };
  sessionTarget.addEventListener?.(READ_SESSION_EXPIRED, onSessionExpired);
  cache.listeners.add(synchronize);
  return {
    refresh: requestLatest,
    setPairs(next: FundingHistoryPairRequest[], nextVersions = new Map<string, string>()) {
      const nextKey = perpetualContractRequestKey(next);
      if (stopped || (nextKey === key && versions.size === nextVersions.size
        && [...nextVersions].every(([leg, version]) => versions.get(leg) === version))) return;
      const wasEmpty = !pairs.length;
      key = nextKey; pairs = JSON.parse(nextKey) as FundingHistoryPairRequest[]; versions = nextVersions;
      let invalidated = false;
      for (const [leg, version] of versions) {
        const pending = cache.request;
        if (pending?.keys.has(leg) && pending.versions.get(leg) !== version) {
          pending.keys.delete(leg);
          invalidated = true;
        }
        const entry = cache.entries.get(leg);
        if (entry && entry.version !== version) {
          cache.entries.delete(leg);
          invalidated = true;
        }
      }
      if (invalidated) {
        if (cache.request && !cache.request.keys.size) {
          const pending = cache.request;
          cache.request = null;
          pending.clearTimeout(); pending.controller.abort();
        }
        snapshot(cache.report);
      }
      if (policy.forListing) {
        let changed = false;
        for (const [key, at] of contractListings(pairs)) {
          // Do not let a late response or its failure backoff replace this
          // listing. Unchanged legs still complete the shared batch.
          const request = cache.request;
          if (request?.keys.has(key)) {
            if (listingChanged(request.listings.get(key), at)) request.keys.delete(key);
            else request.listings.set(key, at);
          }
          const entry = cache.entries.get(key);
          if (!entry?.leg) continue;
          const current = policy.forListing(entry.leg, at);
          if (current === entry.leg) continue;
          if (current) entry.leg = current;
          else { cache.entries.delete(key); request?.keys.delete(key); }
          changed = true;
        }
        if (changed && cache.report) snapshot(cache.report);
      }
      clear(refreshTimer); refreshTimer = undefined;
      if (!pairs.length) { cache.active.delete(subscriber); clearSelectionTimers(); abortIfUnused(); options.onLoading(false); return; }
      if (!active) return;
      cache.active.add(subscriber);
      publish();
      // Cached legs are immediately usable, regardless of direction or page order.
      if (invalidated || [...legKeys()].every(key => (cache.entries.get(key)?.nextReadAt ?? 0) > now()) || wasEmpty) { requestLatest(); return; }
      selecting = true;
      clear(debounceTimer); debounceTimer = schedule(requestLatest, 1_200);
      if (deadlineTimer === undefined) deadlineTimer = schedule(requestLatest, 5_000);
    },
    setActive(value: boolean) {
      if (active === value || stopped) return;
      active = value;
      if (active) { if (pairs.length) cache.active.add(subscriber); requestLatest(); return; }
      cache.active.delete(subscriber); clearTimers(); abortIfUnused(); options.onLoading(false);
    },
    stop() {
      stopped = true; active = false;
      sessionTarget.removeEventListener?.(READ_SESSION_EXPIRED, onSessionExpired);
      cache.listeners.delete(synchronize); cache.active.delete(subscriber);
      clearTimers(); abortIfUnused();
    },
  };
}
