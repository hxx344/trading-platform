// Bounded 1-second persistence tracker for perpetual spread and funding opportunities.
// Keeps at most MAX_TRACKED_PAIRS × WINDOW_SECONDS in memory (no SQLite writes).
// Strictly breaks continuous streaks on disconnect, stale book, or identity change (L100).
import { quoteCurrencyFx, type PerpetualFxSnapshot } from '../vendor/perpetual-fx.ts';
import { normalizedFunding8h, perpetualSpreadKey, quoteIsFresh, quotePrice, quotePriceTime } from '../vendor/perpetual-spreads.ts';
import { qualityHistoryIdentity, type PairShortTermStats } from '../vendor/perpetual-quality.ts';
import type { PerpetualQuote } from '../vendor/perpetual-stream.mjs';

export const SHORT_TERM_WINDOW_SEC = 180 as const;
const MAX_TRACKED_PAIRS = 300;
const WATCH_TTL_MS = 180_000;
const MAX_WATCHED_PAIRS = 120;
const STALE_AFTER_MS = 30_000;
const MAX_PAIR_SKEW_MS = 5_000;
const EMPTY_VALUE = Number.NaN;
const STABLE_QUOTES = new Set(['USDT', 'USDC', 'USD', 'USD1', 'USDG', 'FDUSD', 'USDE']);

interface PairSpec {
  base: string;
  longKey: string;
  shortKey: string;
}

interface RingEntry {
  key: string;
  base: string;
  longKey: string;
  shortKey: string;
  identity: string;
  /** Ring buffer indexed by `sec % SHORT_TERM_WINDOW_SEC`. */
  secs: Float64Array;
  spreads: Float32Array;
  fundings: Float32Array;
  lastSec: number;
  lastAt: number;
  continuousPositiveSpreadSec: number;
  continuousPositiveFundingSec: number;
}

function createEntry(key: string, spec: PairSpec, identity: string): RingEntry {
  const secs = new Float64Array(SHORT_TERM_WINDOW_SEC);
  const spreads = new Float32Array(SHORT_TERM_WINDOW_SEC);
  const fundings = new Float32Array(SHORT_TERM_WINDOW_SEC);
  spreads.fill(EMPTY_VALUE);
  fundings.fill(EMPTY_VALUE);
  return {
    key,
    base: spec.base,
    longKey: spec.longKey,
    shortKey: spec.shortKey,
    identity,
    secs,
    spreads,
    fundings,
    lastSec: -1,
    lastAt: 0,
    continuousPositiveSpreadSec: 0,
    continuousPositiveFundingSec: 0,
  };
}

function median(values: number[]): number | null {
  if (!values.length) return null;
  values.sort((a, b) => a - b);
  const mid = values.length >> 1;
  return values.length % 2 === 1 ? values[mid]! : (values[mid - 1]! + values[mid]!) / 2;
}

export function createPerpetualPersistence({ clock = Date.now, staleAfterMs = STALE_AFTER_MS }: { clock?: () => number; staleAfterMs?: number } = {}) {
  const entries = new Map<string, RingEntry>();
  const watched = new Map<string, { spec: PairSpec; at: number }>();

  function watch(specs: readonly PairSpec[], now = clock()): void {
    for (const spec of specs) {
      if (!spec.base || !spec.longKey || !spec.shortKey) continue;
      const key = JSON.stringify([spec.base, spec.longKey, spec.shortKey]);
      watched.delete(key);
      watched.set(key, { spec: { base: spec.base, longKey: spec.longKey, shortKey: spec.shortKey }, at: now });
      while (watched.size > MAX_WATCHED_PAIRS) {
        const oldest = watched.keys().next().value;
        if (oldest === undefined) break;
        watched.delete(oldest);
      }
    }
  }

  function recordPair(key: string, spec: PairSpec, long: PerpetualQuote, short: PerpetualQuote, now: number, sec: number, fx: PerpetualFxSnapshot | null): boolean {
    const sameCurrency = long.quoteCurrency === short.quoteCurrency;
    if (!sameCurrency && (!STABLE_QUOTES.has(long.quoteCurrency) || !STABLE_QUOTES.has(short.quoteCurrency))) return false;
    if (!quoteIsFresh(long, 'book', now, staleAfterMs) || !quoteIsFresh(short, 'book', now, staleAfterMs)) return false;
    const buy = quotePrice(long, 'book', 'buy'), sell = quotePrice(short, 'book', 'sell');
    if (buy === null || sell === null) return false;
    if (Math.abs(quotePriceTime(long, 'book') - quotePriceTime(short, 'book')) > MAX_PAIR_SKEW_MS) return false;

    let spreadPct = EMPTY_VALUE;
    if (sameCurrency) {
      spreadPct = (sell / buy - 1) * 100;
    } else if (fx) {
      const longFx = quoteCurrencyFx(long.quoteCurrency, fx, now);
      const shortFx = quoteCurrencyFx(short.quoteCurrency, fx, now);
      if (longFx && shortFx) spreadPct = ((sell * shortFx.bid) / (buy * longFx.ask) - 1) * 100;
    }
    const longF = normalizedFunding8h(long, now), shortF = normalizedFunding8h(short, now);
    const fundingPct = longF !== null && shortF !== null ? (shortF - longF) * 100 : EMPTY_VALUE;
    const identity = qualityHistoryIdentity(long, short);

    let entry = entries.get(key);
    if (!entry || entry.identity !== identity) {
      entry = createEntry(key, spec, identity);
      entries.set(key, entry);
    } else {
      // Touch LRU order.
      entries.delete(key);
      entries.set(key, entry);
    }
    if (entry.lastSec === sec) return true;

    const contiguous = entry.lastSec >= 0 && sec === entry.lastSec + 1;
    const slot = sec % SHORT_TERM_WINDOW_SEC;
    entry.secs[slot] = sec;
    entry.spreads[slot] = Number.isFinite(spreadPct) ? spreadPct : EMPTY_VALUE;
    entry.fundings[slot] = Number.isFinite(fundingPct) ? fundingPct : EMPTY_VALUE;
    entry.lastSec = sec;
    entry.lastAt = now;

    if (Number.isFinite(spreadPct) && spreadPct > 0) {
      entry.continuousPositiveSpreadSec = contiguous ? Math.min(SHORT_TERM_WINDOW_SEC, entry.continuousPositiveSpreadSec + 1) : 1;
    } else {
      entry.continuousPositiveSpreadSec = 0;
    }
    if (Number.isFinite(fundingPct) && fundingPct > 0) {
      entry.continuousPositiveFundingSec = contiguous ? Math.min(SHORT_TERM_WINDOW_SEC, entry.continuousPositiveFundingSec + 1) : 1;
    } else {
      entry.continuousPositiveFundingSec = 0;
    }
    return true;
  }

  function observe(liveQuotes: readonly PerpetualQuote[], now = clock(), fx: PerpetualFxSnapshot | null = null): void {
    const sec = Math.floor(now / 1000);
    if (!Number.isSafeInteger(sec) || sec <= 0) return;

    // Prune expired watches.
    for (const [key, item] of watched) {
      if (now - item.at > WATCH_TTL_MS) watched.delete(key);
    }

    const byKey = new Map<string, PerpetualQuote>();
    const byBase = new Map<string, PerpetualQuote[]>();
    for (const quote of liveQuotes) {
      if (quote.comparable === false) continue;
      const qk = `${quote.exchange}:${quote.symbol}`;
      byKey.set(qk, quote);
      if (quote.delisting || quote.reduceOnly || (quote.reduceOnlyAt != null && quote.reduceOnlyAt <= now)) continue;
      if (!quoteIsFresh(quote, 'book', now, staleAfterMs)) continue;
      if (quotePrice(quote, 'book', 'buy') === null || quotePrice(quote, 'book', 'sell') === null) continue;
      let list = byBase.get(quote.base);
      if (!list) { list = []; byBase.set(quote.base, list); }
      list.push(quote);
    }

    const observedThisSec = new Set<string>();

    // 1. Always observe watched pairs first.
    for (const [key, item] of watched) {
      const long = byKey.get(item.spec.longKey), short = byKey.get(item.spec.shortKey);
      if (!long || !short || long.base !== item.spec.base || short.base !== item.spec.base || long.exchange === short.exchange) continue;
      if (recordPair(key, item.spec, long, short, now, sec, fx)) observedThisSec.add(key);
    }

    // 2. Auto-observe best funding-positive (same-currency or stable-to-stable) and best spread-positive pair per base.
    const autoCandidates: { key: string; spec: PairSpec; long: PerpetualQuote; short: PerpetualQuote; priority: number }[] = [];
    for (const [base, group] of byBase) {
      if (group.length < 2) continue;
      let bestFunding: { long: PerpetualQuote; short: PerpetualQuote; score: number } | null = null;
      let bestSpread: { long: PerpetualQuote; short: PerpetualQuote; score: number } | null = null;
      for (const long of group) {
        const buy = quotePrice(long, 'book', 'buy');
        if (buy === null) continue;
        const longTime = quotePriceTime(long, 'book');
        const longF = normalizedFunding8h(long, now);
        const longFx = fx && long.quoteCurrency !== 'USDT' ? quoteCurrencyFx(long.quoteCurrency, fx, now) : long.quoteCurrency === 'USDT' ? { bid: 1, ask: 1 } : null;
        for (const short of group) {
          if (short.exchange === long.exchange) continue;
          const sameCurrency = short.quoteCurrency === long.quoteCurrency;
          if (!sameCurrency && (!STABLE_QUOTES.has(long.quoteCurrency) || !STABLE_QUOTES.has(short.quoteCurrency))) continue;
          if (Math.abs(longTime - quotePriceTime(short, 'book')) > MAX_PAIR_SKEW_MS) continue;
          const sell = quotePrice(short, 'book', 'sell');
          if (sell === null) continue;
          let spreadPct = EMPTY_VALUE;
          if (sameCurrency) {
            spreadPct = (sell / buy - 1) * 100;
          } else if (fx && longFx) {
            const shortFx = quoteCurrencyFx(short.quoteCurrency, fx, now);
            if (shortFx) spreadPct = ((sell * shortFx.bid) / (buy * longFx.ask) - 1) * 100;
          }
          if (Number.isFinite(spreadPct) && spreadPct > 0 && (!bestSpread || spreadPct > bestSpread.score)) {
            bestSpread = { long, short, score: spreadPct };
          }
          const shortF = normalizedFunding8h(short, now);
          if (longF !== null && shortF !== null) {
            const fundingPct = (shortF - longF) * 100;
            if (fundingPct > 0 && (!bestFunding || fundingPct > bestFunding.score)) {
              bestFunding = { long, short, score: fundingPct };
            }
          }
        }
      }
      if (bestFunding) {
        const spec = { base, longKey: `${bestFunding.long.exchange}:${bestFunding.long.symbol}`, shortKey: `${bestFunding.short.exchange}:${bestFunding.short.symbol}` };
        const key = perpetualSpreadKey({ base, long: bestFunding.long, short: bestFunding.short });
        if (!observedThisSec.has(key)) autoCandidates.push({ key, spec, long: bestFunding.long, short: bestFunding.short, priority: bestFunding.score * 10 + 1 });
      }
      if (bestSpread) {
        const spec = { base, longKey: `${bestSpread.long.exchange}:${bestSpread.long.symbol}`, shortKey: `${bestSpread.short.exchange}:${bestSpread.short.symbol}` };
        const key = perpetualSpreadKey({ base, long: bestSpread.long, short: bestSpread.short });
        if (!observedThisSec.has(key) && (!bestFunding || key !== perpetualSpreadKey({ base, long: bestFunding.long, short: bestFunding.short }))) {
          autoCandidates.push({ key, spec, long: bestSpread.long, short: bestSpread.short, priority: bestSpread.score });
        }
      }
    }
    autoCandidates.sort((a, b) => b.priority - a.priority);
    const budget = Math.max(0, MAX_TRACKED_PAIRS - watched.size);
    for (const candidate of autoCandidates.slice(0, budget)) {
      if (recordPair(candidate.key, candidate.spec, candidate.long, candidate.short, now, sec, fx)) observedThisSec.add(candidate.key);
    }

    // Break streaks immediately for tracked pairs absent in this live tick (L100) and evict stale entries.
    const cutoffSec = sec - SHORT_TERM_WINDOW_SEC;
    for (const [key, entry] of entries) {
      if (!observedThisSec.has(key)) {
        entry.continuousPositiveSpreadSec = 0;
        entry.continuousPositiveFundingSec = 0;
        if (entry.lastSec < cutoffSec && !watched.has(key)) entries.delete(key);
      }
    }
    while (entries.size > MAX_TRACKED_PAIRS) {
      let evicted = false;
      for (const key of entries.keys()) {
        if (!watched.has(key)) { entries.delete(key); evicted = true; break; }
      }
      if (!evicted) {
        const oldest = entries.keys().next().value;
        if (oldest === undefined) break;
        entries.delete(oldest);
      }
    }
  }

  function get(key: string, now = clock(), expectedIdentity?: string): PairShortTermStats | undefined {
    const entry = entries.get(key);
    if (!entry) return undefined;
    if (expectedIdentity !== undefined && entry.identity !== expectedIdentity) return undefined;
    const nowSec = Math.floor(now / 1000);
    const minSec = nowSec - SHORT_TERM_WINDOW_SEC + 1;
    const spreads: number[] = [];
    const fundings: number[] = [];
    let samples = 0, positiveSpread = 0, positiveFunding = 0;
    let minSpread = Infinity, minFunding = Infinity;
    for (let i = 0; i < SHORT_TERM_WINDOW_SEC; i++) {
      const s = entry.secs[i]!;
      if (s < minSec || s > nowSec) continue;
      samples++;
      const sp = entry.spreads[i]!;
      if (Number.isFinite(sp)) {
        spreads.push(sp);
        if (sp > 0) positiveSpread++;
        if (sp < minSpread) minSpread = sp;
      }
      const fp = entry.fundings[i]!;
      if (Number.isFinite(fp)) {
        fundings.push(fp);
        if (fp > 0) positiveFunding++;
        if (fp < minFunding) minFunding = fp;
      }
    }
    if (samples === 0) return undefined;
    const freshStreak = now - entry.lastAt <= 2_500 && nowSec - entry.lastSec <= 2;
    return {
      windowSec: SHORT_TERM_WINDOW_SEC,
      samples,
      continuousPositiveSpreadSec: freshStreak ? entry.continuousPositiveSpreadSec : 0,
      continuousPositiveFundingSec: freshStreak ? entry.continuousPositiveFundingSec : 0,
      positiveSpreadRatio: spreads.length ? positiveSpread / spreads.length : null,
      positiveFundingRatio: fundings.length ? positiveFunding / fundings.length : null,
      minSpreadPct: spreads.length ? minSpread : null,
      medianSpreadPct: median(spreads),
      minFundingSpread8hPct: fundings.length ? minFunding : null,
      medianFundingSpread8hPct: median(fundings),
      lastAt: entry.lastAt > 0 ? entry.lastAt : null,
    };
  }

  function clear(): void {
    entries.clear();
    watched.clear();
  }

  return {
    watch,
    observe,
    get,
    clear,
    metrics: () => ({ trackedPairs: entries.size, watchedPairs: watched.size }),
  };
}

export type PerpetualPersistence = ReturnType<typeof createPerpetualPersistence>;
