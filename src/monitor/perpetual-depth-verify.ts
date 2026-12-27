// Bounded background L2 round-trip depth verification (default 20,000 USDT) on the isolated background depth lane.
// Page POST reads answer immediately from memory and renew leases; network verification runs at most 1 pair per tick.
import { anySignal } from '../any-signal.mjs';
import { estimateDepthPair, type MarketDepthResult } from '../vendor/perpetual-estimates.mjs';
import type { PerpetualDepthEstimate } from '../vendor/perpetual-execution.ts';
import { pairTakerFees } from '../vendor/perpetual-fees.ts';
import type { PerpetualFxSnapshot } from '../vendor/perpetual-fx.ts';
import { REST_DEPTH_EXCHANGES } from '../vendor/perpetual-depth.mjs';
import { isQuoteReduceOnly, normalizedFunding8h, perpetualSpreadKey, quoteIsFresh, quoteLegSpreadPercent, quotePrice } from '../vendor/perpetual-spreads.ts';
import { perpetualPriceIdentity, type PerpetualMarket, type PerpetualQuote } from '../vendor/perpetual-stream.mjs';

const MISSING_TAKER_FEE_REASON = '两腿公开 taker 费率不齐全，暂无法计算含费总成本';

export const DEFAULT_VERIFY_NOTIONAL = 20_000;
const MAX_REQUEST_PAIRS = 12;
const MAX_LEASED_PAIRS = 24;
const MAX_CACHE_ENTRIES = 80;
const LEASE_TTL_MS = 180_000;
const VERIFIED_TTL_MS = 90_000;
const REFRESH_AFTER_MS = 45_000;
const INSUFFICIENT_COOLDOWN_MS = 120_000;
const ERROR_BASE_COOLDOWN_MS = 60_000;
const MAX_ERROR_COOLDOWN_MS = 300_000;
const TICK_MS = 10_000;
const AUTO_WARM_LIMIT = 6;
const CROSSEX_EXEC_EXCHANGES = new Set(['binance', 'bybit', 'okx', 'gate']);

export type DepthVerifyStatus = 'verified' | 'insufficient' | 'pending' | 'unsupported' | 'error' | 'cooldown' | 'deferred';

export interface PerpetualDepthVerifyEntry {
  key: string;
  base: string;
  longKey: string;
  shortKey: string;
  notional: number;
  status: DepthVerifyStatus;
  checkedAt: number | null;
  expiresAt: number | null;
  cooldownUntil: number | null;
  identity: string;
  estimate: PerpetualDepthEstimate | null;
  reason: string | null;
}

export interface PerpetualDepthVerifyReport {
  schemaVersion: 1;
  generatedAt: number;
  notional: number;
  ttlMs: number;
  deferred: boolean;
  available: boolean;
  unavailableReason: string | null;
  items: Record<string, PerpetualDepthVerifyEntry>;
}

interface PairRequest {
  base: string;
  longKey: string;
  shortKey: string;
}

interface Lease {
  pair: PairRequest;
  pairKey: string;
  notional: number;
  takerOverrides?: Record<string, number>;
  at: number;
}

interface CachedEntry extends PerpetualDepthVerifyEntry {
  cacheKey: string;
  failures: number;
}

export interface PerpetualDepthVerifyOptions {
  getLiveQuotes: () => readonly PerpetualQuote[];
  getQuote: (exchange: string, symbol: string) => PerpetualQuote | undefined;
  getMarket: (exchange: string, symbol: string) => PerpetualMarket | undefined;
  readBackgroundBooks: (legs: [PerpetualQuote, PerpetualQuote], signal?: AbortSignal) => Promise<MarketDepthResult[] | null>;
  readFx: (signal?: AbortSignal) => Promise<PerpetualFxSnapshot | null>;
  clock?: () => number;
  intervalMs?: number;
  timeoutMs?: number;
  shouldDeferAuxiliary?: () => boolean;
}

const VERIFY_TIMEOUT_MS = 12_000;

function raceSignal<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(signal.reason ?? new DOMException('Aborted', 'AbortError'));
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason ?? new DOMException('Aborted', 'AbortError'));
    signal.addEventListener('abort', onAbort, { once: true });
    work.then(
      value => { signal.removeEventListener('abort', onAbort); resolve(value); },
      error => { signal.removeEventListener('abort', onAbort); reject(error); },
    );
  });
}

function badRequest(message: string): Error {
  return Object.assign(new Error(message), { status: 400 });
}

function parseNotional(raw: unknown): number {
  if (raw === undefined || raw === null) return DEFAULT_VERIFY_NOTIONAL;
  const value = typeof raw === 'number' ? raw : typeof raw === 'string' && raw.trim() ? Number(raw) : NaN;
  if (!Number.isFinite(value) || value < 100 || value > 10_000_000) {
    throw badRequest('目标金额须在 100 至 10,000,000 USDT 之间');
  }
  return Math.round(value);
}

function parseOverrides(raw: unknown): Record<string, number> | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== 'object' || Array.isArray(raw)) throw badRequest('手续费覆盖格式无效');
  const out: Record<string, number> = {};
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    if (key.length > 160 || typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > 10) {
      throw badRequest('手续费覆盖格式无效');
    }
    out[key] = value;
  }
  return Object.keys(out).length ? out : undefined;
}

function pairIdentity(long: PerpetualQuote, short: PerpetualQuote, getMarket: (ex: string, sym: string) => PerpetualMarket | undefined): string {
  const longM = getMarket(long.exchange, long.symbol);
  const shortM = getMarket(short.exchange, short.symbol);
  return JSON.stringify([
    long.historyIdentity ?? (longM ? perpetualPriceIdentity(longM) : `${long.exchange}:${long.symbol}`),
    short.historyIdentity ?? (shortM ? perpetualPriceIdentity(shortM) : `${short.exchange}:${short.symbol}`),
  ]);
}

function entryCacheKey(pairKey: string, notional: number): string {
  return `${pairKey}@${notional}`;
}

/** Re-project fee- and funding-dependent round-trip fields for the caller's takerOverrides without re-fetching order books. */
function projectEstimateWithOverrides(
  estimate: PerpetualDepthEstimate,
  long: PerpetualQuote,
  short: PerpetualQuote,
  takerOverrides: Record<string, number> | undefined,
  now: number,
): PerpetualDepthEstimate {
  const rt = estimate.roundTrip;
  if (!rt) return estimate;
  const fees = pairTakerFees({ long, short }, takerOverrides ?? {}, now);
  const roundTripFeePct = fees.roundTripPercent;
  const longF = normalizedFunding8h(long, now);
  const shortF = normalizedFunding8h(short, now);
  const fundingSpread8hPct = longF !== null && shortF !== null ? (shortF - longF) * 100 : null;
  const bookCostPct = rt.bookCostPct;
  const totalCostPct = bookCostPct !== null && roundTripFeePct !== null ? bookCostPct + roundTripFeePct : null;
  const fundingBreakEvenHours = totalCostPct !== null && fundingSpread8hPct !== null && fundingSpread8hPct > 0
    ? (totalCostPct / fundingSpread8hPct) * 8
    : null;
  const net24hAfterRoundTripPct = totalCostPct !== null && fundingSpread8hPct !== null
    ? fundingSpread8hPct * 3 - totalCostPct
    : null;
  const reasons = rt.reasons.filter(item => item !== MISSING_TAKER_FEE_REASON);
  if (roundTripFeePct === null) reasons.push(MISSING_TAKER_FEE_REASON);
  return {
    ...estimate,
    roundTrip: {
      ...rt,
      roundTripFeePct,
      totalCostPct,
      fundingSpread8hPct,
      fundingBreakEvenHours,
      net24hAfterRoundTripPct,
      reasons,
    },
  };
}

export function createPerpetualDepthVerifyService(options: PerpetualDepthVerifyOptions) {
  const {
    getLiveQuotes,
    getQuote,
    getMarket,
    readBackgroundBooks,
    readFx,
    clock = Date.now,
    intervalMs = TICK_MS,
    timeoutMs = VERIFY_TIMEOUT_MS,
    shouldDeferAuxiliary = () => false,
  } = options;

  const leases = new Map<string, Lease>();
  const cache = new Map<string, CachedEntry>();
  let running = false;
  let busy = false;
  let generation = 0;
  let timer: ReturnType<typeof setInterval> | null = null;
  let controller: AbortController | null = null;
  let pendingWork: Promise<void> = Promise.resolve();
  let unavailableReason: string | null = null;

  function prune(now: number): void {
    for (const [key, lease] of leases) {
      if (now - lease.at > LEASE_TTL_MS) leases.delete(key);
    }
    while (leases.size > MAX_LEASED_PAIRS) {
      const oldest = leases.keys().next().value;
      if (oldest === undefined) break;
      leases.delete(oldest);
    }
    while (cache.size > MAX_CACHE_ENTRIES) {
      const oldest = cache.keys().next().value;
      if (oldest === undefined) break;
      cache.delete(oldest);
    }
  }

  function resolvePairQuotes(pair: PairRequest): { long: PerpetualQuote; short: PerpetualQuote; identity: string } | null {
    const [longEx, ...longSymParts] = pair.longKey.split(':');
    const [shortEx, ...shortSymParts] = pair.shortKey.split(':');
    const longSym = longSymParts.join(':'), shortSym = shortSymParts.join(':');
    if (!longEx || !longSym || !shortEx || !shortSym || longEx === shortEx) return null;
    const long = getQuote(longEx, longSym), short = getQuote(shortEx, shortSym);
    if (!long || !short || long.comparable === false || short.comparable === false) return null;
    if (long.base !== pair.base || short.base !== pair.base) return null;
    return { long, short, identity: pairIdentity(long, short, getMarket) };
  }

  function buildWarmCandidates(now: number): Lease[] {
    const quotes = getLiveQuotes();
    const byBase = new Map<string, PerpetualQuote[]>();
    for (const q of quotes) {
      if (!CROSSEX_EXEC_EXCHANGES.has(q.exchange) || q.comparable === false) continue;
      if (q.quoteCurrency !== 'USDT') continue;
      if (q.delisting || isQuoteReduceOnly(q, now)) continue;
      if (!quoteIsFresh(q, 'book', now, 30_000)) continue;
      if (quotePrice(q, 'book', 'buy') === null || quotePrice(q, 'book', 'sell') === null) continue;
      const legSpread = quoteLegSpreadPercent(q);
      if (legSpread === null || legSpread > 1.0) continue;
      let group = byBase.get(q.base);
      if (!group) { group = []; byBase.set(q.base, group); }
      group.push(q);
    }
    const ranked: { lease: Lease; fundingPct: number }[] = [];
    for (const [base, group] of byBase) {
      if (group.length < 2) continue;
      let best: { long: PerpetualQuote; short: PerpetualQuote; fundingPct: number } | null = null;
      for (const long of group) {
        const longF = normalizedFunding8h(long, now);
        if (longF === null) continue;
        for (const short of group) {
          if (short.exchange === long.exchange) continue;
          const shortF = normalizedFunding8h(short, now);
          if (shortF === null) continue;
          const fundingPct = (shortF - longF) * 100;
          if (fundingPct > 0 && (!best || fundingPct > best.fundingPct)) {
            best = { long, short, fundingPct };
          }
        }
      }
      if (best) {
        const pair: PairRequest = {
          base,
          longKey: `${best.long.exchange}:${best.long.symbol}`,
          shortKey: `${best.short.exchange}:${best.short.symbol}`,
        };
        const pairKey = perpetualSpreadKey({ base, long: best.long, short: best.short });
        ranked.push({
          lease: { pair, pairKey, notional: DEFAULT_VERIFY_NOTIONAL, at: now },
          fundingPct: best.fundingPct,
        });
      }
    }
    ranked.sort((a, b) => b.fundingPct - a.fundingPct);
    return ranked.slice(0, AUTO_WARM_LIMIT).map(item => item.lease);
  }

  function needsRefresh(entry: CachedEntry | undefined, identity: string, now: number): boolean {
    if (!entry || entry.identity !== identity) return true;
    if (entry.status === 'unsupported') return false;
    if (entry.cooldownUntil !== null && now < entry.cooldownUntil) return false;
    if (entry.checkedAt === null) return true;
    return now - entry.checkedAt >= REFRESH_AFTER_MS;
  }

  async function verifyOne(target: Lease): Promise<void> {
    const gen = generation;
    const now = clock();
    const resolved = resolvePairQuotes(target.pair);
    if (!resolved) return;
    const { long, short, identity } = resolved;
    const cKey = entryCacheKey(target.pairKey, target.notional);
    if (!REST_DEPTH_EXCHANGES.has(long.exchange) || !REST_DEPTH_EXCHANGES.has(short.exchange)) {
      cache.set(cKey, {
        cacheKey: cKey,
        key: target.pairKey,
        base: target.pair.base,
        longKey: target.pair.longKey,
        shortKey: target.pair.shortKey,
        notional: target.notional,
        status: 'unsupported',
        checkedAt: now,
        expiresAt: null,
        cooldownUntil: null,
        identity,
        estimate: null,
        reason: '该交易所仅支持手动单次深度校验',
        failures: 0,
      });
      return;
    }

    const previous = cache.get(cKey);
    const signal = controller ? anySignal([controller.signal], timeoutMs) : anySignal([], timeoutMs);
    try {
      const fx = long.quoteCurrency === 'USDT' && short.quoteCurrency === 'USDT' ? null : await raceSignal(readFx(signal), signal);
      signal.throwIfAborted();
      if (!running || gen !== generation) return;
      const books = await raceSignal(readBackgroundBooks([long, short], signal), signal);
      signal.throwIfAborted();
      if (!running || gen !== generation) return;
      if (books === null) {
        unavailableReason = '当前行情进程版本不支持后台自动深度复核';
        return;
      }
      unavailableReason = null;
      // Confirm identity did not change while awaiting network reads.
      const after = resolvePairQuotes(target.pair);
      if (!after || after.identity !== identity) return;

      const checkNow = clock();
      const [longBook, shortBook] = books;
      const bookFailure = [longBook, shortBook].find(item => item && 'reason' in item && typeof item.reason === 'string') as { reason: string } | undefined;
      if (bookFailure) {
        const failures = (previous?.failures ?? 0) + 1;
        const waitMs = Math.min(MAX_ERROR_COOLDOWN_MS, ERROR_BASE_COOLDOWN_MS * (2 ** Math.min(failures - 1, 3)));
        cache.delete(cKey);
        cache.set(cKey, {
          cacheKey: cKey,
          key: target.pairKey,
          base: target.pair.base,
          longKey: target.pair.longKey,
          shortKey: target.pair.shortKey,
          notional: target.notional,
          status: 'cooldown',
          checkedAt: checkNow,
          expiresAt: checkNow + waitMs,
          cooldownUntil: checkNow + waitMs,
          identity,
          estimate: null,
          reason: bookFailure.reason,
          failures,
        });
        return;
      }

      const estimate = estimateDepthPair(longBook, shortBook, target.notional, fx, checkNow, {
        quotes: [after.long, after.short],
        takerOverrides: target.takerOverrides,
      });
      const completeRoundTrip = estimate.complete && (estimate.roundTrip?.complete ?? false);
      const status: DepthVerifyStatus = completeRoundTrip ? 'verified' : 'insufficient';
      const ttl = completeRoundTrip ? VERIFIED_TTL_MS : INSUFFICIENT_COOLDOWN_MS;
      const combinedReasons = [...estimate.reasons, ...(estimate.roundTrip?.reasons ?? [])];
      cache.delete(cKey);
      cache.set(cKey, {
        cacheKey: cKey,
        key: target.pairKey,
        base: target.pair.base,
        longKey: target.pair.longKey,
        shortKey: target.pair.shortKey,
        notional: target.notional,
        status,
        checkedAt: checkNow,
        expiresAt: checkNow + ttl,
        cooldownUntil: completeRoundTrip ? null : checkNow + INSUFFICIENT_COOLDOWN_MS,
        identity,
        estimate,
        reason: combinedReasons.length ? combinedReasons[0]! : null,
        failures: 0,
      });
    } catch (error) {
      if (!running || gen !== generation || signal.aborted) return;
      const checkNow = clock();
      const failures = (previous?.failures ?? 0) + 1;
      const waitMs = Math.min(MAX_ERROR_COOLDOWN_MS, ERROR_BASE_COOLDOWN_MS * (2 ** Math.min(failures - 1, 3)));
      const message = error instanceof Error ? error.message.slice(0, 160) : '后台深度复核暂不可用';
      if (message.includes('不支持后台自动深度')) {
        unavailableReason = message;
        return;
      }
      cache.delete(cKey);
      cache.set(cKey, {
        cacheKey: cKey,
        key: target.pairKey,
        base: target.pair.base,
        longKey: target.pair.longKey,
        shortKey: target.pair.shortKey,
        notional: target.notional,
        status: 'cooldown',
        checkedAt: checkNow,
        expiresAt: checkNow + waitMs,
        cooldownUntil: checkNow + waitMs,
        identity,
        estimate: null,
        reason: message,
        failures,
      });
    } finally {
      if (gen === generation) prune(clock());
    }
  }

  async function tick(): Promise<void> {
    if (!running || busy || shouldDeferAuxiliary()) return;
    const now = clock();
    prune(now);
    const ordered: Lease[] = [...leases.values()].sort((a, b) => b.at - a.at);
    const seen = new Set(ordered.map(item => entryCacheKey(item.pairKey, item.notional)));
    for (const warm of buildWarmCandidates(now)) {
      const ck = entryCacheKey(warm.pairKey, warm.notional);
      if (!seen.has(ck)) {
        seen.add(ck);
        ordered.push(warm);
      }
    }
    let chosen: Lease | null = null;
    for (const candidate of ordered) {
      const resolved = resolvePairQuotes(candidate.pair);
      if (!resolved) continue;
      const cached = cache.get(entryCacheKey(candidate.pairKey, candidate.notional));
      if (needsRefresh(cached, resolved.identity, now)) {
        chosen = candidate;
        break;
      }
    }
    if (!chosen) return;
    busy = true;
    const work = verifyOne(chosen).finally(() => { busy = false; });
    pendingWork = work;
    await work;
  }

  function read(input: unknown): PerpetualDepthVerifyReport {
    if (!input || typeof input !== 'object' || Array.isArray(input)) throw badRequest('深度核验请求格式无效');
    const body = input as Record<string, unknown>;
    if (!Array.isArray(body.pairs) || body.pairs.length > MAX_REQUEST_PAIRS) {
      throw badRequest(`每次最多自动核验 ${MAX_REQUEST_PAIRS} 个平台组合`);
    }
    const notional = parseNotional(body.notional);
    const takerOverrides = parseOverrides(body.takerOverrides);
    const now = clock();
    const deferred = shouldDeferAuxiliary();
    const items: Record<string, PerpetualDepthVerifyEntry> = {};

    for (const rawPair of body.pairs) {
      if (!rawPair || typeof rawPair !== 'object' || Array.isArray(rawPair)) throw badRequest('平台组合格式无效');
      const pairObj = rawPair as Record<string, unknown>;
      if (['base', 'longKey', 'shortKey'].some(k => typeof pairObj[k] !== 'string' || (pairObj[k] as string).length === 0 || (pairObj[k] as string).length > 160)) {
        throw badRequest('平台组合格式无效');
      }
      const pair: PairRequest = {
        base: pairObj.base as string,
        longKey: pairObj.longKey as string,
        shortKey: pairObj.shortKey as string,
      };
      const pairKey = JSON.stringify([pair.base, pair.longKey, pair.shortKey]);
      const resolved = resolvePairQuotes(pair);
      if (!resolved) continue;

      if (!REST_DEPTH_EXCHANGES.has(resolved.long.exchange) || !REST_DEPTH_EXCHANGES.has(resolved.short.exchange)) {
        items[pairKey] = {
          key: pairKey,
          base: pair.base,
          longKey: pair.longKey,
          shortKey: pair.shortKey,
          notional,
          status: 'unsupported',
          checkedAt: null,
          expiresAt: null,
          cooldownUntil: null,
          identity: resolved.identity,
          estimate: null,
          reason: '该交易所仅支持手动单次深度校验',
        };
        continue;
      }

      const cKey = entryCacheKey(pairKey, notional);
      leases.delete(cKey);
      leases.set(cKey, { pair, pairKey, notional, takerOverrides, at: now });

      const cached = cache.get(cKey);
      const validCached = cached
        && cached.identity === resolved.identity
        && (cached.expiresAt === null || now <= cached.expiresAt);
      if (validCached) {
        const projected = cached.estimate
          ? projectEstimateWithOverrides(cached.estimate, resolved.long, resolved.short, takerOverrides, now)
          : null;
        const projectedReason = projected
          ? ([...projected.reasons, ...(projected.roundTrip?.reasons ?? [])][0] ?? null)
          : cached.reason;
        items[pairKey] = {
          key: cached.key,
          base: cached.base,
          longKey: cached.longKey,
          shortKey: cached.shortKey,
          notional: cached.notional,
          status: cached.status,
          checkedAt: cached.checkedAt,
          expiresAt: cached.expiresAt,
          cooldownUntil: cached.cooldownUntil,
          identity: cached.identity,
          estimate: projected,
          reason: projectedReason,
        };
      } else {
        items[pairKey] = {
          key: pairKey,
          base: pair.base,
          longKey: pair.longKey,
          shortKey: pair.shortKey,
          notional,
          status: unavailableReason ? 'unsupported' : deferred ? 'deferred' : 'pending',
          checkedAt: null,
          expiresAt: null,
          cooldownUntil: null,
          identity: resolved.identity,
          estimate: null,
          reason: unavailableReason ?? (deferred ? '采集端负载偏高，已暂缓后台自动深度' : '后台排队核验中'),
        };
      }
    }

    prune(now);
    return {
      schemaVersion: 1,
      generatedAt: now,
      notional,
      ttlMs: VERIFIED_TTL_MS,
      deferred,
      available: unavailableReason === null,
      unavailableReason,
      items,
    };
  }

  return {
    read,
    tick,
    start(): void {
      if (running) return;
      running = true;
      unavailableReason = null;
      controller = new AbortController();
      timer = setInterval(() => { void tick().catch(() => undefined); }, intervalMs);
      timer.unref?.();
    },
    async stop(): Promise<void> {
      running = false;
      generation++;
      if (timer) { clearInterval(timer); timer = null; }
      controller?.abort();
      controller = null;
      await pendingWork.catch(() => undefined);
      leases.clear();
      cache.clear();
      unavailableReason = null;
    },
    reset(): void {
      generation++;
      controller?.abort();
      controller = running ? new AbortController() : null;
      cache.clear();
      leases.clear();
      unavailableReason = null;
    },
    metrics: () => ({ leases: leases.size, cached: cache.size, busy, unavailableReason }),
  };
}

export type PerpetualDepthVerifyService = ReturnType<typeof createPerpetualDepthVerifyService>;
