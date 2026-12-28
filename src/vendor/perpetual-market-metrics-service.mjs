// 复制自 project-aggregation 工作台 modules/monitor/server/perpetual-market-metrics.mjs（提交 c84ba27；改名免得与同目录的
// perpetual-market-metrics.ts 混淆），只改导入路径。
import { createPerpetualMetricsReader, sanitizePerpetualMetricsReaderState } from './perpetual-metrics-reader.mjs';
import { PERPETUAL_MARKET_METRICS_REFRESH_MS, METRIC_IDENTITY_FIELDS as IDENTITY_FIELDS, perpetualMetricsIdentity } from './perpetual-market-metrics.ts';
import { setImmediate as yieldToIO } from 'node:timers/promises';

const keyOf = market => `${market.exchange}:${market.symbol}`;
export { perpetualMetricsIdentity };
const hostOf = exchange => exchange === 'entropy' ? 'hyperliquid' : exchange;
const FAILURE_RETRY_MAX_MS = 300_000, RATE_LIMIT_MAX_MS = 900_000, UNSUPPORTED_RETRY_MS = 3_600_000, MAX_READS_PER_TURN = 30;
const invalid = () => Object.assign(Error('合约指标请求必须包含至多 30 个有效的当前合约组合或单腿合约'), { status: 400 });
const emptyMetric = () => ({ value: null, currency: null, observedAt: null, source: '', error: '' });
const empty = market => ({ key: keyOf(market), exchange: market.exchange, symbol: market.symbol, identity: perpetualMetricsIdentity(market), status: 'pending', fetchedAt: null, volume24h: emptyMetric(), openInterest: emptyMetric(), error: '' });
const nonnegative = value => typeof value === 'number' && Number.isFinite(value) && value >= 0;
const timestamp = (value, now) => Number.isSafeInteger(value) && value >= 1e12 && value <= now + 5000;
const message = value => typeof value === 'string' ? value.slice(0, 500) : '';

function normalizeMetric(raw, now) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw) || typeof raw.source !== 'string' || typeof raw.error !== 'string') throw Error('合约指标金额格式无效');
  const value = raw.value, currency = raw.currency, observedAt = raw.observedAt;
  if (value === null) {
    if (currency !== null || observedAt !== null) throw Error('空指标不能附带金额单位或时间');
  } else if (!nonnegative(value) || typeof currency !== 'string' || !/^[A-Z0-9]{2,12}$/.test(currency) || !timestamp(observedAt, now)) throw Error('合约指标金额、单位或时间无效');
  return { value, currency, observedAt, source: message(raw.source), error: message(raw.error) };
}
function currentMetric(raw, now, since) {
  const metric = normalizeMetric(raw, now);
  return metric.observedAt != null && metric.observedAt < since
    ? { ...emptyMetric(), error: '指标早于当前合约生效时间，等待新数据' } : metric;
}
function retain(previous, next) {
  if (previous.value !== null && next.value === null) return { ...previous, error: next.error || '更新未返回有效金额，保留上次数据' };
  if (previous.value !== null && next.value !== null && next.observedAt < previous.observedAt) return { ...previous, error: '接口返回较旧快照，保留上次数据' };
  return next;
}
function abortable(promise, signal) {
  return new Promise((resolve, reject) => {
    const cancel = () => { signal.removeEventListener('abort', cancel); reject(new DOMException('Aborted', 'AbortError')); };
    signal.addEventListener('abort', cancel, { once: true });
    Promise.resolve(promise).then(value => { signal.removeEventListener('abort', cancel); resolve(value); }, error => { signal.removeEventListener('abort', cancel); reject(error); });
    if (signal.aborted) cancel();
  });
}

/** Registrations survive browser departure and process restart. Reads validate a
 * whole pair batch before mutating anything and never await the upstream API. */
export function createPerpetualMarketMetricsService({ quoteIndex, getSnapshot, getMarket = () => null, store, clock = Date.now, reader = createPerpetualMetricsReader({ clock }), cacheLimit = 500, maxConcurrent = 3, hostSpacingMs = 350, intervalMs = 1000 } = {}) {
  cacheLimit = Math.max(1, Math.min(500, Number.isInteger(cacheLimit) ? cacheLimit : 500));
  maxConcurrent = Math.max(1, Math.min(8, Number.isInteger(maxConcurrent) ? maxConcurrent : 3));
  const cache = new Map(), dirtyEntries = new Set(), jobs = new Set(), busyHosts = new Set(), hostUntil = new Map(), hostBackoffUntil = new Map();
  // Standby entries share the scheduler and host limits, never the 500 slots
  // or on-disk write budget reserved for explicit registrations.
  let standby = new Map();
  const cooldown = { key: '@metrics:host-cooldowns', dirty: false, storageRetryAt: 0 };
  const lastWarm = new Map();
  let warmOrder = 0, metricsRev = 0;
  const current = entry => (cache.get(entry.key) ?? standby.get(entry.key)) === entry;
  let running = false, initialized = false, timer, collection, cacheWake, storageError = '';
  function savedEntry(raw) {
    const now = clock();
    try {
      if (!raw || typeof raw !== 'object' || !raw.market || typeof raw.market.exchange !== 'string' || typeof raw.market.symbol !== 'string' || raw.key !== keyOf(raw.market) || raw.identity !== perpetualMetricsIdentity(raw.market)) return null;
      const value = raw.value;
      if (!value || value.key !== raw.key || value.exchange !== raw.market.exchange || value.symbol !== raw.market.symbol || value.identity !== raw.identity || !['pending', 'ready', 'error', 'unsupported'].includes(value.status) || (value.fetchedAt !== null && !timestamp(value.fetchedAt, now))) return null;
      const since = Math.max(nonnegative(raw.since) ? Math.min(raw.since, now) : 0, raw.market.listedAt ?? 0);
      const volume24h = currentMetric(value.volume24h, now, since), openInterest = currentMetric(value.openInterest, now, since);
      if ((volume24h.value !== null || openInterest.value !== null) && value.fetchedAt === null) return null;
      const hostRetryAt = nonnegative(raw.hostRetryAt) ? Math.min(raw.hostRetryAt, now + RATE_LIMIT_MAX_MS) : 0;
      const retryLimit = value.status === 'unsupported' ? now + UNSUPPORTED_RETRY_MS : value.status === 'error' ? now + RATE_LIMIT_MAX_MS
        : (value.fetchedAt ?? now) + PERPETUAL_MARKET_METRICS_REFRESH_MS;
      return { key: raw.key, identity: raw.identity, since, market: structuredClone(raw.market), value: { ...value, volume24h, openInterest, error: message(value.error) },
        retryAt: Math.max(hostRetryAt, nonnegative(raw.retryAt) ? Math.min(raw.retryAt, retryLimit) : 0), hostRetryAt,
        failures: Number.isInteger(raw.failures) ? Math.min(5, Math.max(0, raw.failures)) : 0,
        lastAccessAt: nonnegative(raw.lastAccessAt) ? Math.min(now, raw.lastAccessAt) : now,
        readerState: sanitizePerpetualMetricsReaderState(raw.readerState, raw.market, now), controller: null, dirty: false, storageRetryAt: 0 };
    } catch { return null; }
  }
  function flush(entry, force = false) {
    if (!entry.dirty || !store?.saveContractMetrics || (!force && clock() < (entry.storageRetryAt ?? 0))) return;
    try {
      if (entry === cooldown) {
        const limits = [...hostBackoffUntil].filter(([, until]) => until > clock());
        // This reserved row is only an eviction index, never an observation.
        // Sort it beyond normal rows until the last active ban expires.
        store.saveContractMetrics({ key: cooldown.key, lastAccessAt: Math.max(clock(), ...limits.map(([, at]) => at)), limits });
      } else {
        const { key, identity, market, value, retryAt, hostRetryAt, failures, lastAccessAt, readerState } = entry;
        store.saveContractMetrics({ key, identity, market, value, retryAt, failures, lastAccessAt, since: entry.since, ...(hostRetryAt ? { hostRetryAt } : {}), ...(readerState ? { readerState } : {}) });
      }
      entry.dirty = false; entry.storageRetryAt = 0; dirtyEntries.delete(entry);
      if (!dirtyEntries.size) storageError = '';
    } catch { entry.storageRetryAt = clock() + 5000; storageError = '合约指标仍可读取，持久缓存写入失败'; }
  }
  function persist(entry) {
    if (!store?.saveContractMetrics || (entry !== cooldown && cache.get(entry.key) !== entry)) return;
    entry.dirty = true; dirtyEntries.add(entry); flush(entry);
  }
  function load(key) {
    try {
      const rows = store?.loadContractMetrics?.(key, key === undefined ? cacheLimit + 1 : 1);
      return Array.isArray(rows) ? rows.filter(row => row?.key !== cooldown.key).slice(0, cacheLimit).map(savedEntry).filter(Boolean) : [];
    } catch { storageError = '持久指标缓存读取失败，正在重新采集'; return []; }
  }
  function initialize() {
    if (initialized) return; initialized = true;
    try {
      const record = store?.loadContractMetrics?.(cooldown.key, 1)?.[0], now = clock();
      if (record?.key === cooldown.key && Array.isArray(record.limits)) for (const pair of record.limits) {
        if (Array.isArray(pair) && typeof pair[0] === 'string' && nonnegative(pair[1]) && pair[1] > now)
          hostBackoffUntil.set(pair[0], Math.min(pair[1], now + RATE_LIMIT_MAX_MS));
      }
    } catch { storageError = '持久指标缓存读取失败，正在重新采集'; }
    let loaded = false;
    for (const entry of load()) if (cache.size < cacheLimit && !cache.has(entry.key)) {
      cache.set(entry.key, entry);
      loaded = true;
      const host = hostOf(entry.market.exchange);
      hostBackoffUntil.set(host, Math.max(hostBackoffUntil.get(host) ?? 0, entry.hostRetryAt ?? 0));
    }
    if (loaded) metricsRev++;
  }
  function prune(protectedKeys) {
    if (cache.size < cacheLimit) return false;
    // A sweep can pass the cache limit between polls. Evict a completed
    // projection before discarding another request's recent cold registration.
    let oldest, earliest = Infinity;
    for (const [key, entry] of cache) {
      if (entry.controller || entry.dirty || protectedKeys.has(key)) continue;
      const retainUntil = entry.lastAccessAt + (entry.value.status === 'pending' ? 30_000 : 0);
      if (retainUntil < earliest) { oldest = key; earliest = retainUntil; }
    }
    if (oldest) { cache.delete(oldest); return true; }
    return false;
  }
  function checkedMarket(quote) {
    const catalog = getMarket(quote.exchange, quote.symbol);
    if (!catalog || catalog.comparable === false || (catalog.delistingAt && catalog.delistingAt <= clock())) return;
    if (['exchange', 'symbol', 'base', 'quoteCurrency'].some(field => catalog[field] !== quote[field])) return;
    if (IDENTITY_FIELDS.some(field => Object.hasOwn(quote, field) && Object.hasOwn(catalog, field) && quote[field] !== catalog[field])) return;
    if (quote.metricsIdentity && quote.metricsIdentity !== perpetualMetricsIdentity(catalog)) return;
    if (quote.listedAt != null && catalog.listedAt != null && quote.listedAt !== catalog.listedAt) return;
    return catalog;
  }
  // A bulk response covers unselected symbols too. Keep the current public
  // universe's identity boundaries separate from both evictable work queues.
  // No quotes, amounts or reader state are retained here.
  let universe;
  function observeUniverse(quotes, now) {
    const next = new Map();
    for (const q of quotes) {
      const market = getMarket(q.exchange, q.symbol);
      if (!market) continue;
      const key = keyOf(market), previous = universe?.get(key);
      const identity = perpetualMetricsIdentity(market), listing = market.listedAt ?? null;
      next.set(key, previous && previous.identity === identity && previous.listing === listing
        ? previous : { identity, listing, since: universe ? now : 0 });
    }
    // A partial feed reset can temporarily omit registered symbols. Retain
    // their previous boundary, but still require the live catalog in catalogFor.
    for (const [key, entry] of cache) if (!next.has(key)) {
      next.set(key, universe?.get(key) ?? {
        identity: entry.identity, listing: entry.market.listedAt ?? null, since: entry.since,
      });
    }
    if (next.size) universe = next;
  }
  function boundary(market, identity) {
    if (!universe) return 0;
    const known = universe.get(keyOf(market));
    if (known && known.identity === identity && known.listing === (market.listedAt ?? null)) return known.since;
    // A foreground read can see a catalog change before the next warm tick.
    const since = clock();
    universe.set(keyOf(market), { identity, listing: market.listedAt ?? null, since });
    return since;
  }
  const matches = (entry, market) => entry.identity === perpetualMetricsIdentity(market)
    && (entry.market.listedAt ?? null) === (market.listedAt ?? null)
    && entry.since >= boundary(market, entry.identity);
  function freshEntry(market, now, changed = false) {
    const value = empty(market);
    return { key: value.key, identity: value.identity, since: Math.max(market.listedAt ?? 0, changed ? now : 0, boundary(market, value.identity)), market, value, retryAt: 0, failures: 0, lastAccessAt: now, controller: null };
  }
  function warm(quotes) {
    if (!running) return;
    if (quotes.length !== 0) observeUniverse(quoteIndex?.values() ?? getSnapshot()?.quotes ?? [], clock());
    const next = new Map();
    let invalidated = false;
    for (const quote of quotes) {
      if (next.size >= 4096) break;
      const market = checkedMarket(quote);
      if (!market || market.delisting || market.delistingAt || quote.delisting || quote.delistingAt) continue;
      const key = keyOf(market), registered = cache.get(key);
      if (registered && !matches(registered, market)) {
        registered.controller?.abort(); dirtyEntries.delete(registered); cache.delete(key);
        invalidated = true;
      }
      const previous = cache.get(key) ?? standby.get(key);
      if (previous && matches(previous, market)) next.set(key, previous);
      else {
        if (previous && (previous.value.volume24h.value !== null || previous.value.openInterest.value !== null)) invalidated = true;
        next.set(key, freshEntry({ ...market }, clock(), Boolean(previous || registered)));
      }
    }
    for (const [key, entry] of standby) {
      if (cache.get(key) !== entry && next.get(key) !== entry) {
        entry.controller?.abort();
        if (entry.value.volume24h.value !== null || entry.value.openInterest.value !== null) invalidated = true;
      }
    }
    standby = next;
    if (invalidated) metricsRev++;
  }
  function catalogFor(entry) {
    const catalog = getMarket(entry.market.exchange, entry.market.symbol);
    if (!catalog || catalog.exchange !== entry.market.exchange || catalog.symbol !== entry.market.symbol
      || catalog.comparable === false || (catalog.delistingAt && catalog.delistingAt <= clock())) return null;
    // Quotes provide the visible identity. Catalog metadata provides contract
    // units and ids. Ignore transient prices/funding in both fingerprints.
    const market = { ...catalog };
    return matches(entry, market) ? market : null;
  }
  function holdHost(host, until) {
    if (!nonnegative(until) || until <= clock()) return;
    const bounded = Math.min(until, clock() + RATE_LIMIT_MAX_MS);
    hostBackoffUntil.set(host, Math.max(hostBackoffUntil.get(host) ?? 0, bounded));
    // Persist the ban with every registered contract on the host, including
    // peers that did not issue the failing request. Restart cannot bypass it.
    persist(cooldown);
    for (const entry of cache.values()) if (hostOf(entry.market.exchange) === host) {
      entry.hostRetryAt = Math.max(entry.hostRetryAt ?? 0, bounded);
      entry.retryAt = Math.max(entry.retryAt, entry.hostRetryAt); persist(entry);
    }
  }
  // A settled bulk response can supply hundreds of contracts. Yield between
  // bounded turns, and never accelerate a cold read or a host in backoff.
  function wakeCached() {
    if (!running || cacheWake || !reader.isCached) return;
    cacheWake = setTimeout(() => {
      cacheWake = undefined;
      if (collection) { wakeCached(); return; }
      if (running) void collect(true);
    }, 25);
    cacheWake.unref?.();
  }
  async function collectTurn(cachedOnly) {
    if (!running) return;
    if (dirtyEntries.size) {
      for (const entry of [...dirtyEntries]) flush(entry);
    }
    if ((!cache.size && !standby.size) || jobs.size >= maxConcurrent) return;
    const now0 = clock();
    if (!universe && cache.size) observeUniverse(quoteIndex?.values() ?? getSnapshot()?.quotes ?? [], now0);
    const scheduled = [];
    for (const entry of cache.values()) {
      if (!entry.controller && now0 >= entry.retryAt) scheduled.push(entry);
    }
    // Keep only one cold candidate per host. Otherwise a venue with hundreds
    // of per-symbol APIs would keep later bulk ticker hosts waiting for minutes.
    const cold = new Map(), hits = new Map();
    for (const entry of standby.values()) {
      if (cache.has(entry.key) || entry.controller || now0 < entry.retryAt) continue;
      const host = hostOf(entry.market.exchange);
      if (now0 < (hostBackoffUntil.get(host) ?? 0) || (hits.get(host) ?? 0) >= MAX_READS_PER_TURN) continue;
      if (reader.isCached?.(entry.market)) {
        scheduled.push(entry); hits.set(host, (hits.get(host) ?? 0) + 1);
      } else if (!cachedOnly && now0 >= (hostUntil.get(host) ?? 0)
        && (!cold.has(host) || cold.get(host).retryAt > entry.retryAt)) cold.set(host, entry);
    }
    // Oldest due work keeps its place when a host cannot serve every contract
    // within one refresh interval. A completed entry rejoins behind that work.
    for (const [host, entry] of [...cold].sort(([a], [b]) => (lastWarm.get(a) ?? 0) - (lastWarm.get(b) ?? 0))) {
      if (!hits.has(host)) scheduled.push(entry);
    }
    // A registration restored from disk or untouched for a full interval
    // competes by age, so idle viewers cannot monopolize a single-symbol host.
    const priority = entry => cache.has(entry.key) && now0 - entry.lastAccessAt < PERPETUAL_MARKET_METRICS_REFRESH_MS ? 0 : 1;
    scheduled.sort((a, b) => priority(a) - priority(b) || a.retryAt - b.retryAt);
    if (!scheduled.length) return;
    const visited = new Set(), networkHosts = new Set();
    let reads = 0;
    while (running && reads < MAX_READS_PER_TURN) {
      const launched = [];
      for (const entry of scheduled) {
      const now = clock(), host = hostOf(entry.market.exchange);
      if (jobs.size >= maxConcurrent || reads >= MAX_READS_PER_TURN) break;
      if (visited.has(entry) || !current(entry) || entry.controller || now < entry.retryAt || busyHosts.has(host) || now < (hostBackoffUntil.get(host) ?? 0)) continue;
      const background = !cache.has(entry.key);
      const cacheHit = reader.isCached?.(entry.market) === true;
      // Reserve a slot for foreground work. All warm reads share the
      // same host pacing, backoff and concurrency as ordinary registrations.
      if (background && jobs.size >= Math.max(1, maxConcurrent - 1)) continue;
      if (!cacheHit && (cachedOnly || networkHosts.has(host) || now < (hostUntil.get(host) ?? 0))) continue;
      const market = catalogFor(entry);
      if (!market) continue;
      if (!cacheHit && background) lastWarm.set(host, ++warmOrder);
      const controller = new AbortController(); entry.controller = controller; entry.market = market;
      visited.add(entry); reads++; busyHosts.add(host);
      if (!cacheHit) { networkHosts.add(host); hostUntil.set(host, now + hostSpacingMs); }
      const job = Promise.resolve().then(() => {
        controller.signal.throwIfAborted();
        return abortable(reader(market, { signal: controller.signal, readerState: entry.readerState }), controller.signal);
      }).then(result => {
        if (!running || controller.signal.aborted || !current(entry) || !catalogFor(entry)) return;
        const completed = clock();
        const volume24h = currentMetric(result?.volume24h, completed, entry.since);
        const openInterest = currentMetric(result?.openInterest, completed, entry.since);
        const hasFresh = volume24h.value !== null || openInterest.value !== null;
        entry.value = { ...entry.value, status: hasFresh ? 'ready' : 'error', fetchedAt: hasFresh ? completed : entry.value.fetchedAt,
          volume24h: retain(entry.value.volume24h, volume24h), openInterest: retain(entry.value.openInterest, openInterest), error: hasFresh ? '' : '本合约暂未取得有效指标' };
        entry.readerState = sanitizePerpetualMetricsReaderState(result?.readerState, market, completed) ?? entry.readerState;
        entry.retryAt = completed + PERPETUAL_MARKET_METRICS_REFRESH_MS; entry.failures = 0;
        metricsRev++;
        holdHost(host, reader.retryAt?.(market)); persist(entry);
        if (!cacheHit || cachedOnly) wakeCached();
      }).catch(error => {
        if (!running || controller.signal.aborted || !current(entry) || !catalogFor(entry)) return;
        const unsupported = error?.code === 'UNSUPPORTED', reason = unsupported ? message(error.message) : '本合约指标更新失败，稍后重试';
        entry.value = { ...entry.value, status: unsupported ? 'unsupported' : 'error', error: reason, volume24h: { ...entry.value.volume24h, error: reason }, openInterest: { ...entry.value.openInterest, error: reason } };
        entry.retryAt = clock() + (unsupported ? UNSUPPORTED_RETRY_MS : Math.min(FAILURE_RETRY_MAX_MS, 60_000 * 2 ** Math.min(entry.failures++, 3)));
        if ([418, 429].includes(error?.status)) holdHost(host, clock() + Math.max(60_000, Math.min(RATE_LIMIT_MAX_MS, nonnegative(error.retryAfterMs) ? error.retryAfterMs : 60_000)));
        holdHost(host, reader.retryAt?.(market));
        persist(entry);
      }).finally(() => { if (entry.controller === controller) entry.controller = null; busyHosts.delete(host); jobs.delete(job); });
      jobs.add(job); launched.push(job);
      }
      if (!launched.length) break;
      // Cached projections settle in this event-loop turn. Never wait for a
      // slow network leg to release unrelated hosts or the next timer tick.
      await yieldToIO();
    }
    if (reads === MAX_READS_PER_TURN) wakeCached();
  }
  function collect(cachedOnly = false) {
    // Timer ticks and new registrations share one bounded drain.
    if (!collection) collection = collectTurn(cachedOnly).finally(() => { collection = undefined; });
    return collection;
  }
  return {
    start() { if (running) return; initialize(); running = true; timer = setInterval(() => { void collect(); }, intervalMs); timer.unref?.(); queueMicrotask(() => { void collect(); }); },
    async stop() { running = false; clearInterval(timer); clearTimeout(cacheWake); cacheWake = undefined; for (const entry of cache.values()) entry.controller?.abort(); for (const entry of standby.values()) entry.controller?.abort(); standby.clear(); lastWarm.clear(); metricsRev++; reader.stop?.(); await Promise.allSettled([...jobs]); for (const entry of dirtyEntries) flush(entry, true); },
    collect, warm,
    /** Pure in-memory full snapshot of valid cached + standby readings (zero network, zero registration side-effects). */
    peekAll() {
      const now = clock();
      const legs = Object.create(null);
      const visit = entry => {
        if (!entry || entry.key in legs) return;
        if (entry.value.volume24h.value === null && entry.value.openInterest.value === null) return;
        if (!catalogFor(entry)) return;
        legs[entry.key] = structuredClone(entry.value);
      };
      for (const entry of cache.values()) visit(entry);
      for (const entry of standby.values()) visit(entry);
      return { schemaVersion: 1, generatedAt: now, legs };
    },
    revision: () => metricsRev,
    read(input) {
      if (!input || typeof input !== 'object' || Array.isArray(input)) throw invalid();
      const hasPairs = Object.hasOwn(input, 'pairs') && input.pairs !== undefined;
      const hasLegs = Object.hasOwn(input, 'legs') && input.legs !== undefined;
      if (hasPairs === hasLegs) throw invalid();
      const quotes = quoteIndex ?? new Map((getSnapshot()?.quotes ?? []).map(quote => [keyOf(quote), quote])), requested = new Map();
      const registerQuote = quote => {
        const catalog = checkedMarket(quote);
        if (!catalog) throw invalid();
        const market = { ...catalog };
        requested.set(keyOf(market), market);
      };
      if (hasPairs) {
        if (!Array.isArray(input.pairs) || input.pairs.length > 30) throw invalid();
        for (const pair of input.pairs) {
          if (!pair || typeof pair.base !== 'string' || !pair.base || pair.base.length > 100 || typeof pair.longKey !== 'string' || pair.longKey.length > 200 || typeof pair.shortKey !== 'string' || pair.shortKey.length > 200) throw invalid();
          const long = quotes.get(pair.longKey), short = quotes.get(pair.shortKey);
          if (!long || !short || long.exchange === short.exchange || long.base !== pair.base || short.base !== pair.base || long.comparable === false || short.comparable === false) throw invalid();
          registerQuote(long);
          registerQuote(short);
        }
      } else {
        if (!Array.isArray(input.legs) || input.legs.length > 30) throw invalid();
        for (const item of input.legs) {
          if (!item || typeof item.base !== 'string' || !item.base || item.base.length > 100 || typeof item.key !== 'string' || !item.key || item.key.length > 200) throw invalid();
          const quote = quotes.get(item.key);
          if (!quote || quote.base !== item.base || quote.comparable === false) throw invalid();
          registerQuote(quote);
        }
      }
      initialize();
      if (!universe && requested.size) observeUniverse(quotes.values(), clock());
      const now = clock(), legs = Object.create(null), protectedKeys = new Set(requested.keys());
      let registered = false, revDirty = false;
      for (const [key, market] of requested) {
        let entry = cache.get(key);
        const changed = entry && !matches(entry, market);
        if (changed) { entry.controller?.abort(); dirtyEntries.delete(entry); cache.delete(key); entry = null; revDirty = true; }
        if (!entry) {
          if (prune(protectedKeys)) revDirty = true;
          if (cache.size >= cacheLimit) { legs[key] = { ...empty(market), error: '指标缓存队列繁忙，稍后重试' }; continue; }
          const prepared = standby.get(key);
          const ready = prepared && matches(prepared, market) ? prepared : undefined;
          // A new generation must not resurrect an older disk snapshot or
          // re-project a bulk ticker collected under a previous contract size.
          if (ready && (ready.controller || ready.value.status !== 'pending' || ready.since)) entry = ready;
          else if (changed || (prepared && !ready)) entry = freshEntry(market, now, true);
          else {
            const saved = load(key).find(row => row.key === key);
            if (saved && matches(saved, market)) {
              entry = saved;
              revDirty = true;
            } else {
              entry = saved ? freshEntry(market, now, true) : ready ?? freshEntry(market, now);
            }
          }
          if (prepared) {
            if (entry !== prepared) {
              prepared.controller?.abort();
              if (prepared.value.volume24h.value !== null || prepared.value.openInterest.value !== null) revDirty = true;
            }
            standby.set(key, entry);
          }
          const host = hostOf(market.exchange);
          entry.hostRetryAt = Math.max(entry.hostRetryAt ?? 0, hostBackoffUntil.get(host) ?? 0);
          entry.retryAt = Math.max(entry.retryAt, entry.hostRetryAt);
          hostBackoffUntil.set(host, Math.max(hostBackoffUntil.get(host) ?? 0, entry.hostRetryAt));
          cache.set(key, entry); entry.lastAccessAt = now; entry.market = market; persist(entry);
          registered = true;
        }
        entry.lastAccessAt = now; entry.market = market;
        legs[key] = structuredClone(entry.value);
      }
      if (revDirty) metricsRev++;
      if (running && registered) queueMicrotask(() => { void collect(); });
      return { schemaVersion: 1, generatedAt: now, legs, ...(storageError ? { storageError } : {}) };
    },
    metrics: () => ({ cached: cache.size, inFlight: jobs.size, storageError }),
  };
}
