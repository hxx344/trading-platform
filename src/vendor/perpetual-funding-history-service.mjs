// 复制自 project-aggregation 工作台 modules/monitor/server/perpetual-funding-history.mjs（提交 c84ba27；改名免得与同目录的
// perpetual-funding-history.ts 混淆）。按历史结算周期补缺，并独立核对上市时间。
import { createPerpetualFundingReader } from './perpetual-funding-reader.mjs';
import { checkedBackfillRange, fundingBackfillWindow, fundingIdleTicks, FUNDING_TICK_MS } from './perpetual-funding-pages.ts';
import { PERPETUAL_FUNDING_REFRESH_MS, PERPETUAL_FUNDING_STALE_MS, PERPETUAL_FUNDING_LOOKBACK_MS, settlementGaps } from './perpetual-funding-history.ts';
import { FUNDING_PUBLICATION_GRACE_MS, settlementSchedule, settlementSlot } from './funding-schedule.ts';
import { confirmedListing, listingChanged, perpetualPriceIdentity as identityOf } from './perpetual-price-history.ts';

const DAY = 86_400_000, CHUNK_MS = 4 * DAY, EIGHT_DAY = 8 * DAY, GAP_RETRY_MS = 3_600_000, HOST_STREAK_YIELD = 8;
const SPEED_WINDOW_MS = 300_000, SPEED_MIN_MS = 15_000, STALL_MS = 90_000;
const keyOf = quote => `${quote.exchange}:${quote.symbol}`;
const hostOf = exchange => exchange === 'entropy' ? 'hyperliquid' : exchange;
const invalid = () => Object.assign(new Error('历史资金费请求必须包含至多 30 个有效的当前合约组合'), { status: 400 });
const timestamp = value => Number.isSafeInteger(value) && value >= 0;
function abortable(promise, signal) {
  return new Promise((resolve, reject) => {
    const abort = () => { signal.removeEventListener('abort', abort); reject(signal.reason); };
    signal.addEventListener('abort', abort, { once: true });
    Promise.resolve(promise).then(value => { signal.removeEventListener('abort', abort); resolve(value); }, error => { signal.removeEventListener('abort', abort); reject(error); });
    if (signal.aborted) abort();
  });
}

export function validateFundingPairs(input, quotes, getMarket) {
  if (!input || !Array.isArray(input.pairs) || input.pairs.length > 30) throw invalid();
  const requested = new Map();
  // Validate the complete batch before creating any cache registration.
  for (const pair of input.pairs) {
    if (!pair || typeof pair.base !== 'string' || pair.base.length > 100 || typeof pair.longKey !== 'string' || pair.longKey.length > 160 || typeof pair.shortKey !== 'string' || pair.shortKey.length > 160) throw invalid();
    const long = quotes.get(pair.longKey), short = quotes.get(pair.shortKey);
    if (!long || !short || long.exchange === short.exchange || long.base !== pair.base || short.base !== pair.base || long.comparable === false || short.comparable === false) throw invalid();
    for (const quote of [long, short]) {
      const catalog = getMarket(quote.exchange, quote.symbol);
      if (catalog && (catalog.exchange !== quote.exchange || catalog.symbol !== quote.symbol || catalog.base !== quote.base || catalog.quoteCurrency !== quote.quoteCurrency || catalog.comparable === false)) throw invalid();
      requested.set(keyOf(quote), catalog ?? quote);
    }
  }
  return requested;
}

/** One durable history per contract. HTTP reads return caches; the scheduler owns
 * incremental refresh and resumable, contiguous backfill independently of tabs. */
export function createPerpetualFundingHistoryService({ quoteIndex, getSnapshot, getMarket = () => null, getQuote, catalogReady, store, clock = Date.now, reader, cacheLimit = 500, maxConcurrent = 3, hostSpacingMs = 350 } = {}) {
  reader ??= createPerpetualFundingReader({ clock, requestSpacingMs: hostSpacingMs, wideHistory: true });
  const cache = new Map(), hostUntil = new Map(), busyHosts = new Set(), jobs = new Set(), hostStreaks = new Map();
  const hostCooldown = new Map(), advances = new Map();
  let pendingSince = new Map();
  let running = false, timer, order = 0, storageError = '', storageRetryAt = 0;
  const snapshotQuotes = () => quoteIndex ?? new Map(getSnapshot().quotes.map(quote => [keyOf(quote), quote]));
  function deferHost(host, until) {
    // Keep actual 429/418 cooldowns separate from normal inter-request spacing.
    hostUntil.set(host, Math.max(hostUntil.get(host) ?? 0, until));
    hostCooldown.set(host, Math.max(hostCooldown.get(host) ?? 0, until));
  }
  function noteAdvance(exchange, now, span) {
    if (span <= 0) return;
    const points = advances.get(exchange) ?? [];
    if (points.at(-1)?.at > now) points.length = 0;
    while (points[0]?.at < now - SPEED_WINDOW_MS) points.shift();
    // At most one point per second, even for a burst of Bitget pages.
    if (Math.floor(points.at(-1)?.at / 1000) === Math.floor(now / 1000)) span += points.pop().span;
    points.push({ at: now, span });
    advances.set(exchange, points);
  }
  function venueProgress(exchange, now, pending) {
    const points = (advances.get(exchange) ?? []).filter(point => point.at >= now - SPEED_WINDOW_MS && point.at <= now);
    const first = points[0], last = points.at(-1);
    const cooldown = hostCooldown.get(hostOf(exchange)) ?? 0;
    // The first point is the baseline. Include subsequent waiting time in the denominator.
    const speed = points.length >= 3 && last.at - first.at >= SPEED_MIN_MS && now - last.at < STALL_MS
      ? points.slice(1).reduce((sum, point) => sum + point.span, 0) / (now - first.at) : null;
    const stalled = pending && now - Math.max(pendingSince.get(exchange) ?? now, last?.at ?? 0) >= STALL_MS;
    return { speed, cooldownUntil: cooldown > now ? cooldown : 0, stalled };
  }
  function progress() {
    if (!running) return null;
    const now = clock(), legs = new Map(), pending = new Map();
    for (const { key, market, identity, value } of cache.values()) {
      const current = getMarket(market.exchange, market.symbol);
      if (!current || current.comparable === false || keyOf(current) !== key || identityOf(current) !== identity ||
          value.exchange !== current.exchange || value.symbol !== current.symbol) continue;
      const listedAt = confirmedListing(current.listedAt, now);
      // Wait for bindMarket to filter records when the catalog first supplies a listing.
      if (listedAt !== null && value.listedAt !== listedAt) continue;
      legs.set(key, { ...value });
      pending.set(current.exchange, pending.get(current.exchange) || (!value.backfillComplete && value.status !== 'unsupported'));
    }
    const venues = new Map();
    for (const [exchange, waiting] of pending) venues.set(exchange, venueProgress(exchange, now, waiting));
    return { legs, venues };
  }
  // The catalog owns identity and listing. A live ticker can publish new
  // settlement terms before the next catalog refresh. Use one precedence rule
  // for registration, dispatch, progress and completion.
  function withFundingTerms(market, quote, listedAt) {
    if (!quote || listingChanged(listedAt, confirmedListing(quote.listedAt, clock()))) return market;
    const hours = quote.fundingIntervalHours, next = quote.nextFundingAt;
    return { ...market,
      fundingIntervalHours: Number.isFinite(hours) && hours > 0 && hours <= 24 ? hours : market.fundingIntervalHours,
      nextFundingAt: Number.isSafeInteger(next) && next > 0 ? next : market.nextFundingAt };
  }
  function empty(quote) {
    return { key: keyOf(quote), exchange: quote.exchange, symbol: quote.symbol, identity: identityOf(quote), listedAt: confirmedListing(quote.listedAt, clock()), status: 'pending', fetchedAt: null, coverage: null, records: [], error: '', backfillComplete: false, nextRefreshAt: 0, cacheUpdatedAt: 0 };
  }
  function normalize(records, range) {
    if (!range || !timestamp(range.from) || !timestamp(range.to) || range.from > range.to || !Array.isArray(records) || records.length > 2000) throw Error('历史结算记录格式异常');
    const values = new Map();
    for (const row of records) {
      if (!row || !timestamp(row.time) || row.time < range.from || row.time > range.to || typeof row.rate !== 'number' || !Number.isFinite(row.rate) || Math.abs(row.rate) > 1) throw Error('历史结算记录超出有效范围');
      if (values.has(row.time) && values.get(row.time) !== row.rate) throw Error('历史结算记录冲突');
      values.set(row.time, row.rate);
    }
    return [...values].sort(([a], [b]) => a - b).map(([time, rate]) => ({ time, rate }));
  }
  function restore(saved) {
    try {
      if (!saved || !saved.market || saved.key !== keyOf(saved.market) || saved.identity !== identityOf(saved.market) || saved.value?.key !== saved.key || saved.value.identity !== saved.identity || !timestamp(saved.lastAccessAt)) return null;
      const value = saved.value;
      if (!['pending', 'ready', 'error', 'unsupported'].includes(value.status) || typeof value.error !== 'string' || (value.fetchedAt !== null && !timestamp(value.fetchedAt)) || value.coverage?.to > clock() + 5000) return null;
      const listedAt = confirmedListing(saved.market.listedAt, clock()) ?? confirmedListing(value.listedAt, clock());
      if (listingChanged(listedAt, confirmedListing(value.listedAt, clock()))) return null;
      const records = value.coverage ? normalize(value.records, value.coverage).filter(row => row.time >= (listedAt ?? 0)) : [];
      if (!value.coverage && (value.status === 'ready' || value.records?.length)) return null;
      const entry = { ...saved, value: { ...value, listedAt, records }, retryAt: timestamp(saved.retryAt) ? saved.retryAt : 0, backfillDueAt: timestamp(saved.backfillDueAt) ? saved.backfillDueAt : clock(), failures: Number.isInteger(saved.failures) ? Math.max(0, Math.min(saved.failures, 10)) : 0, lastScheduled: 0, controller: null, dirty: false };
      entry.gapRetryAt = timestamp(saved.gapRetryAt) ? saved.gapRetryAt : clock();
      if (timestamp(saved.hostRetryAt) && saved.hostRetryAt <= clock() + 900_000) deferHost(hostOf(saved.market.exchange), saved.hostRetryAt);
      if (value.coverage) planSettlements(entry, false);
      return entry;
    } catch { return null; }
  }
  function persist(entry) {
    if (!entry.dirty || clock() < storageRetryAt) return;
    try {
      const { key, identity, market, value, retryAt, backfillDueAt, failures, lastAccessAt, gapRetryAt, gapCursor, hostRetryAt } = entry;
      store?.saveFundingHistory?.({ key, identity, market, value, retryAt, backfillDueAt, failures, lastAccessAt, gapRetryAt, gapCursor, hostRetryAt });
      entry.dirty = false; storageError = '';
    } catch { storageError = '历史缓存保存失败，当前保留内存记录并重试保存。'; storageRetryAt = clock() + 5000; }
  }
  try {
    for (const saved of store?.loadFundingHistory?.(undefined, cacheLimit) ?? []) {
      const entry = restore(saved);
      if (entry && cache.size < cacheLimit) cache.set(entry.key, entry);
    }
  } catch { storageError = '历史缓存读取失败，重新采集后自动保存。'; }
  function prune(protectedKeys) {
    if (cache.size < cacheLimit) return;
    let oldest, earliest = Infinity;
    for (const entry of cache.values()) {
      if (entry.controller || entry.dirty || protectedKeys.has(entry.key)) continue;
      const pending = entry.value.status === 'pending' || entry.value.backfillComplete === false;
      const retainUntil = entry.lastAccessAt + (pending ? 30_000 : 0);
      if (retainUntil < earliest) { oldest = entry.key; earliest = retainUntil; }
    }
    if (oldest) cache.delete(oldest);
  }
  function reset(entry, market) {
    entry.controller?.abort();
    Object.assign(entry, { market, identity: identityOf(market), value: empty(market), retryAt: 0, backfillDueAt: clock(), gapRetryAt: 0, gapCursor: 0, gap: null, late: null, failures: 0, dirty: true });
    persist(entry);
  }
  function bindMarket(entry, catalog, quote) {
    const listedAt = confirmedListing(catalog.listedAt, clock());
    const market = withFundingTerms(catalog, quote, listedAt ?? entry.value.listedAt);
    if (entry.identity !== identityOf(market) || listingChanged(entry.value.listedAt, listedAt)) {
      reset(entry, market);
      return false;
    }
    const learned = listedAt !== null && entry.value.listedAt == null;
    if (learned) {
      entry.value = { ...entry.value, listedAt, records: entry.value.records.filter(row => row.time >= listedAt) };
      entry.dirty = true;
    }
    const changed = market.fundingIntervalHours !== entry.market.fundingIntervalHours || market.nextFundingAt !== entry.market.nextFundingAt;
    entry.market = { ...market, listedAt: entry.value.listedAt };
    if (entry.value.coverage && (changed || learned)) { planSettlements(entry, false); entry.dirty = true; }
    if (learned) persist(entry);
    return true;
  }
  function planSettlements(entry, tailChecked) {
    const prev = entry.value, { from, to } = prev.coverage;
    const schedule = settlementSchedule(prev.records, entry.market.fundingIntervalHours, entry.market.nextFundingAt);
    entry.gap = entry.late = null;
    const backfillComplete = from <= Math.max(prev.listedAt ?? 0, to - PERPETUAL_FUNDING_LOOKBACK_MS);
    if (backfillComplete) {
      const gaps = settlementGaps(prev.records, schedule, entry.market.exchange);
      const cursor = timestamp(entry.gapCursor) ? entry.gapCursor : 0;
      const gap = gaps.find(item => item.to > cursor) ?? gaps[0];
      if (gap) {
        // Rotate through long holes too, even when a repair returns an empty page.
        const first = cursor < gap.from || cursor >= gap.to ? gap.from
          : gap.from + (Math.floor((cursor - gap.from) / gap.interval) + 1) * gap.interval;
        const start = Math.floor(first / 60_000) * 60_000;
        entry.gap = { from: start, to: Math.min(Math.floor(gap.to / 60_000) * 60_000 + gap.interval - 1, start + CHUNK_MS - 1, to) };
      }
    }
    const last = prev.records.at(-1);
    let freshUntil;
    let nextRefreshAt;
    if (!schedule) {
      freshUntil = to + PERPETUAL_FUNDING_STALE_MS;
      nextRefreshAt = to + PERPETUAL_FUNDING_REFRESH_MS;
    } else {
      const slot = settlementSlot(to, schedule);
      if (slot >= Math.max(from, prev.listedAt ?? 0) && (!last || last.time < slot)) entry.late = slot;
      const due = entry.late ?? slot + schedule.interval;
      freshUntil = (last && entry.late !== null ? settlementSlot(last.time, schedule) + schedule.interval : due) + PERPETUAL_FUNDING_STALE_MS;
      nextRefreshAt = entry.late !== null && to >= due + FUNDING_PUBLICATION_GRACE_MS
        ? Math.max(to + PERPETUAL_FUNDING_REFRESH_MS, tailChecked ? clock() + PERPETUAL_FUNDING_REFRESH_MS : 0)
        : due + FUNDING_PUBLICATION_GRACE_MS;
    }
    entry.value = { ...prev, schedule, backfillComplete, freshUntil, nextRefreshAt };
  }
  function taskFor(entry, now) {
    const previous = entry.value.coverage;
    // Bitget has page numbers only. Read its initial window once and publish
    // safe page progress; other venues use bounded time chunks.
    const chunk = fundingBackfillWindow(entry.market.exchange, reader.wideHistory && !entry.failures);
    const listedAt = entry.value.listedAt ?? 0;
    if (!previous || previous.to < Math.max(listedAt, now - PERPETUAL_FUNDING_LOOKBACK_MS)) return { priority: 1, dueAt: entry.backfillDueAt, reset: true, range: { from: Math.max(listedAt, now - chunk), to: now } };
    const target = Math.max(listedAt, previous.to - PERPETUAL_FUNDING_LOOKBACK_MS);
    const start = entry.late ?? previous.to;
    const refresh = now >= (entry.value.nextRefreshAt ?? 0) && now > previous.to
      ? { priority: 0, dueAt: entry.value.nextRefreshAt ?? 0, range: { from: start, to: Math.min(now, start + CHUNK_MS) } } : null;
    // Refresh has a short head start, but cannot indefinitely displace either
    // another contract or this contract's older, unfinished backfill.
    const backfill = previous.from > target
      ? { priority: 2, dueAt: entry.backfillDueAt + 30_000, range: { from: Math.max(target, previous.from - chunk), to: previous.from } } : null;
    const repair = entry.gap && now >= entry.gapRetryAt ? { priority: 3, dueAt: entry.gapRetryAt, range: entry.gap } : null;
    const history = backfill ?? repair;
    return !refresh ? history : history && history.dueAt < refresh.dueAt ? history : refresh;
  }
  function accept(entry, records, range, replace = false, repaired = false) {
    const incoming = normalize(records, range), previous = replace ? null : entry.value.coverage;
    if (entry.market.exchange !== 'bitget' && entry.market.exchange !== 'kraken') {
      if (!incoming.length && range.to - range.from > CHUNK_MS) throw Error('历史结算大窗口未返回记录');
      range = checkedBackfillRange(range, incoming);
      // A truncated response containing only the previous anchor cannot
      // advance the left edge. Use the regular probe after backoff.
      if (previous && range.from === range.to && range.to === previous.from) throw Error('历史结算回补未前进');
    }
    if (previous && (range.from > previous.to || range.to < previous.from)) throw Error('历史结算覆盖存在空档');
    const coverage = previous ? { from: Math.min(previous.from, range.from), to: Math.max(previous.to, range.to) } : { ...range };
    const combined = new Map((previous ? entry.value.records : []).map(row => [row.time, row.rate]));
    for (const row of incoming) {
      if (combined.has(row.time) && combined.get(row.time) !== row.rate) throw Error('历史结算记录冲突');
      combined.set(row.time, row.rate);
    }
    // Retain real anchors before the longest 30-day window, not an unbounded log.
    coverage.from = Math.max(coverage.from, entry.value.listedAt ?? 0, coverage.to - PERPETUAL_FUNDING_LOOKBACK_MS);
    const kept = normalize([...combined].filter(([time]) => time >= coverage.from && time <= coverage.to).map(([time, rate]) => ({ time, rate })), coverage);
    entry.value = { ...entry.value, status: 'ready', fetchedAt: clock(), coverage, records: kept, error: '', cacheUpdatedAt: clock() };
    if (repaired || !entry.gapRetryAt) entry.gapRetryAt = clock() + GAP_RETRY_MS;
    if (repaired) entry.gapCursor = range.to;
    planSettlements(entry, range.to === coverage.to);
    entry.failures = 0; entry.retryAt = 0; entry.dirty = true;
    // Only count accepted left-edge extensions. Repeated pages and tail refreshes add nothing.
    if (!repaired) noteAdvance(entry.market.exchange, entry.value.fetchedAt, (previous?.from ?? coverage.to) - coverage.from);
    persist(entry);
  }
  function bandOf(entry, task) {
    if (entry.failures > 0) return 5;
    if (task.priority === 1) return 0; // healthy initial window
    if (task.priority === 0) return 1; // healthy incremental refresh
    if (task.priority === 2) {
      const cov = entry.value.coverage;
      return cov && cov.to - cov.from < EIGHT_DAY ? 2 : 3; // 4d->8d before 8..32d
    }
    return 4; // healthy gap repair
  }
  function pickHostWinner(host, list) {
    list.sort((a, b) => a.band - b.band || a.dueAt - b.dueAt || a.entry.lastScheduled - b.entry.lastScheduled);
    const top = list[0];
    const streak = hostStreaks.get(host);
    if (!streak || top.band >= 3) return top;
    if (streak.b0 >= HOST_STREAK_YIELD && top.band === 0) return list.find(item => item.band >= 1) ?? top;
    if (streak.fg >= HOST_STREAK_YIELD && top.band <= 1) return list.find(item => item.band >= 2) ?? top;
    if (streak.mid >= HOST_STREAK_YIELD && top.band <= 2) return list.find(item => item.band >= 3) ?? top;
    return top;
  }
  function noteHostLaunch(host, band) {
    const streak = hostStreaks.get(host) ?? { b0: 0, fg: 0, mid: 0 };
    if (band === 0) {
      streak.b0 += 1; streak.fg += 1; streak.mid += 1;
    } else if (band === 1) {
      streak.b0 = 0; streak.fg += 1; streak.mid += 1;
    } else if (band === 2) {
      streak.b0 = 0; streak.fg = 0; streak.mid += 1;
    } else {
      streak.b0 = 0; streak.fg = 0; streak.mid = 0;
    }
    hostStreaks.set(host, streak);
  }
  let idleTicks = 0;
  async function collect() {
    // A disconnected feed retains its last snapshot until the next reset.
    // Do not spend retry budget on that directory during the IPC handshake.
    if (!running || catalogReady?.() === false) return;
    const now = clock(), byHost = new Map(), pending = new Map();
    const quotes = !getQuote && cache.size ? snapshotQuotes() : null;
    for (const entry of cache.values()) {
      persist(entry);
      const market = getMarket(entry.market.exchange, entry.market.symbol);
      // Stored metadata is not an authority: wait for current discovery.
      if (!market || keyOf(market) !== entry.key || market.comparable === false) continue;
      const live = getQuote ? getQuote(market.exchange, market.symbol) : quotes?.get(entry.key);
      bindMarket(entry, market, live);
      if (!entry.value.backfillComplete && entry.value.status !== 'unsupported') pending.set(market.exchange, pendingSince.get(market.exchange) ?? now);
      if (entry.controller || now < entry.retryAt) continue;
      const host = hostOf(entry.market.exchange);
      if (busyHosts.has(host) || now < (hostUntil.get(host) ?? 0)) continue;
      const task = taskFor(entry, now);
      if (!task) continue;
      const list = byHost.get(host);
      const item = { entry, task, host, band: bandOf(entry, task), dueAt: Math.max(task.dueAt, entry.retryAt) };
      if (list) list.push(item);
      else byHost.set(host, [item]);
    }
    pendingSince = pending;
    const winners = [];
    for (const [host, list] of byHost) winners.push(pickHostWinner(host, list));
    winners.sort((a, b) => a.band - b.band || a.dueAt - b.dueAt || a.entry.lastScheduled - b.entry.lastScheduled);
    const launched = [];
    idleTicks = winners.length ? 0 : fundingIdleTicks(now, hostUntil.values());
    for (const { entry, task, host, band } of winners) {
      if (jobs.size >= maxConcurrent) break;
      if (busyHosts.has(host) || clock() < (hostUntil.get(host) ?? 0)) continue;
      const controller = new AbortController(), identity = entry.identity;
      entry.controller = controller; entry.lastScheduled = ++order;
      if (task.priority !== 0) entry.backfillDueAt = clock();
      noteHostLaunch(host, band);
      const wide = task.range.to - task.range.from > CHUNK_MS;
      const spacing = wide && host === 'hyperliquid' ? 2500 : host === 'binance' && reader.wideHistory ? 1000 : 0;
      busyHosts.add(host); hostUntil.set(host, clock() + Math.max(hostSpacingMs, spacing));
      let progressed = false;
      const current = () => {
        if (!running || controller.signal.aborted || cache.get(entry.key) !== entry || entry.identity !== identity) return false;
        const market = getMarket(entry.market.exchange, entry.market.symbol);
        if (!market || keyOf(market) !== entry.key || market.comparable === false) return false;
        return bindMarket(entry, market, getQuote ? getQuote(market.exchange, market.symbol) : entry.market);
      };
      const job = Promise.resolve().then(() => abortable(reader(entry.market, task.range, { signal: controller.signal, onProgress(progress) {
        if (!current()) return;
        if (!progress?.coverage || progress.coverage.from < task.range.from || progress.coverage.to > task.range.to) throw Error('历史回补进度无效');
        accept(entry, progress.records, progress.coverage, task.reset && !progressed); progressed = true;
      } }), controller.signal)).then(records => {
        if (!current()) return;
        accept(entry, records, task.range, task.reset && !progressed, task.priority === 3);
      }).catch(error => {
        if (!current()) return;
        const unsupported = error?.code === 'UNSUPPORTED';
        entry.value = { ...entry.value, status: unsupported ? 'unsupported' : 'error', error: unsupported ? error.message : '本合约历史读取失败，保留已完成记录并稍后重试', cacheUpdatedAt: clock() };
        entry.retryAt = clock() + (unsupported ? 3_600_000 : Math.min(300_000, 60_000 * 2 ** Math.min(entry.failures++, 3)));
        if (error?.status === 429 || error?.status === 418 || error?.status === 403) {
          const minimum = error.status === 403 ? 300_000 : 60_000;
          const retry = Number.isFinite(error.retryAfterMs) ? Math.max(minimum, Math.min(900_000, error.retryAfterMs)) : minimum;
          entry.hostRetryAt = Math.max(hostUntil.get(host) ?? 0, clock() + retry); deferHost(host, entry.hostRetryAt);
        }
        entry.dirty = true; persist(entry);
      }).finally(() => { entry.controller = null; busyHosts.delete(host); jobs.delete(job); });
      jobs.add(job); launched.push(job);
    }
    await Promise.all(launched);
  }
  return {
    start() {
      if (running) return;
      running = true;
      timer = setInterval(() => {
        if (idleTicks > 0) idleTicks--;
        else if (jobs.size < maxConcurrent) void collect();
      }, FUNDING_TICK_MS);
      timer.unref?.();
      queueMicrotask(() => { void collect(); });
    },
    async stop() { running = false; clearInterval(timer); hostStreaks.clear(); advances.clear(); pendingSince.clear(); for (const entry of cache.values()) entry.controller?.abort(); await Promise.allSettled([...jobs]); storageRetryAt = 0; for (const entry of cache.values()) persist(entry); },
    collect, progress,
    read(input, options) {
      const clone = options?.clone !== false;
      const quotes = snapshotQuotes(), requested = validateFundingPairs(input, quotes, getMarket);
      const now = clock(), legs = Object.create(null);
      let registered = false;
      for (const [key, market] of requested) {
        let entry = cache.get(key);
        if (!entry) {
          try { entry = restore(store?.loadFundingHistory?.(key)?.[0]); }
          catch { storageError = '历史缓存读取失败，重新采集后自动保存。'; }
          prune(requested);
          if (cache.size >= cacheLimit) { legs[key] = { ...empty(market), error: '历史查询队列繁忙，稍后重试' }; continue; }
          entry ??= { key, identity: identityOf(market), market, value: empty(market), lastAccessAt: now, retryAt: 0, backfillDueAt: now, failures: 0, controller: null, lastScheduled: 0, dirty: true };
          cache.set(key, entry);
          registered = true;
        }
        if (!bindMarket(entry, market, quotes.get(key))) registered = true;
        entry.lastAccessAt = now;
        legs[key] = clone ? structuredClone(entry.value) : entry.value;
      }
      if (running && registered) queueMicrotask(() => { void collect(); });
      return { schemaVersion: 1, generatedAt: now, legs, ...(storageError ? { storageError } : {}) };
    },
    metrics: () => ({ cached: cache.size, inFlight: jobs.size, backfilling: [...cache.values()].filter(entry => entry.value.backfillComplete === false).length, storageError }),
  };
}
