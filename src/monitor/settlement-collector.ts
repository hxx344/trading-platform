// 单一调度链同时服务合约价差和资金费套利。目录决定任务集，页面只能提升优先级。
import { setImmediate as yieldTurn } from 'node:timers/promises';
import { randomUUID } from 'node:crypto';
import { ContractError } from '../contracts.ts';
import { isFundingArbVenueId, type BackfillDetails, type BackfillIssue, type BackfillQuery,
  type BackfillRetry, type BackfillRetryResult } from '../funding-arb/types.ts';
import { failureKind, failureText, gapDetails, lanes, shortReason, stages, type Lane } from './settlement-diagnostics.ts';
import { untilAborted } from '../until-aborted.ts';
import { createBoundedSignal, createHttpGuard } from '../core/http-guard.ts';
import { confirmedListing, perpetualPriceIdentity } from '../vendor/perpetual-price-history.ts';
import { fundingHistorySupported, type PerpetualFundingReader } from '../vendor/perpetual-funding-reader.mjs';
import { validateFundingPairs, type FundingArchiveProgress, type PerpetualFundingHistoryStore,
  type PerpetualFundingProgress } from '../vendor/perpetual-funding-history-service.mjs';
import { fundingWindowTotal, PERPETUAL_FUNDING_LOOKBACK_MS as MONTH, PERPETUAL_FUNDING_REFRESH_MS as REFRESH,
  PERPETUAL_FUNDING_STALE_MS as STALE, type PerpetualFundingHistoryReport, type PerpetualFundingLeg } from '../vendor/perpetual-funding-history.ts';
import { FUNDING_PUBLICATION_GRACE_MS, settlementSchedule, settlementSlot } from '../vendor/funding-schedule.ts';
import type { FundingHistoryRange, SettledFundingRecord } from '../vendor/exchange-funding-history.mjs';
import type { PerpetualMarket, PerpetualQuote } from '../vendor/perpetual-stream.mjs';
import { checkedBackfillRange, fundingBackfillWindow, fundingIdleTicks, FUNDING_TICK_MS, type BitgetCursor } from '../vendor/perpetual-funding-pages.ts';
import { blankCheckpoint, CHUNK, DAY, EARLIEST, SettlementConflict, verifiedRecords,
  type Repair, type SettlementCheckpoint, type SettlementStore } from './settlement-store.ts';

interface Options {
  clock: () => number;
  reader: PerpetualFundingReader;
  store: SettlementStore;
  cache?: PerpetualFundingHistoryStore | null;
  quotes: ReadonlyMap<string, PerpetualQuote>;
  getMarket: (exchange: string, symbol: string) => PerpetualMarket | undefined;
  cacheLimit?: number;
}
interface Entry {
  market: PerpetualMarket;
  key: string;
  host: string;
  identity: string;
  listedAt: number | null;
  id: number;
  state: SettlementCheckpoint;
  hole: Repair | null;
  data: PerpetualFundingLeg;
  loaded: boolean;
  broken: boolean;
  ambiguous: boolean;
  termsHours?: number | null;
  termsNext?: number;
  covered: boolean;
  missing: boolean;
  late: number | null;
  last: number;
  selected: number;
  requestedUntil: number;
  controller?: AbortController;
  active?: Lane;
  retry?: { lane: Lane; token: string; requestId: string };
  tokens?: Partial<Record<Lane, string>>;
}
interface Work { entry: Entry; lane: Lane; band: number; range: FundingHistoryRange; page?: BitgetCursor | null }
interface Sample { at: number; recent: number; deep: number }
const keyOf = (m: { exchange: string; symbol: string }) => m.exchange + ':' + m.symbol;
const hostOf = (exchange: string) => exchange === 'entropy' ? 'hyperliquid' : exchange;
const validMarket = (m: PerpetualMarket, now: number) =>
  !(m.delistingAt && m.delistingAt <= now) && !(m.listedAt && m.listedAt > now);
const settlementError = '历史结算读取失败，稍后重试';
const storageError = '永久归档读写失败，保留已提交的记录和进度，稍后重试';
const resetRetry = () => ({ at: 0, failures: 0 });
const MONTH_CACHE_ROWS = 768_000;
const needsRestart = (s: SettlementCheckpoint, now: number) =>
  !s.to || now - s.to > MONTH || ((s.head.failures > 0 || !!s.head.empty) && now - s.to > CHUNK);
const recentLeft = (e: Entry, now: number, s = e.state) => {
  const end = s.to || now;
  return Math.max(0, (s.from || end) - Math.max(e.listedAt ?? EARLIEST, end - MONTH));
};

function newEntry(market: PerpetualMarket, now: number): Entry {
  const { exchange, symbol } = market, key = keyOf(market);
  const identity = perpetualPriceIdentity(market), listedAt = confirmedListing(market.listedAt, now);
  const supported = fundingHistorySupported(market);
  return {
    market, identity, listedAt, key, host: hostOf(exchange), id: 0, loaded: !supported, broken: false, ambiguous: false,
    state: blankCheckpoint(), hole: null, covered: false, missing: false, late: null, last: 0, selected: 0, requestedUntil: 0,
    data: { key, exchange, symbol, identity, listedAt, status: supported ? 'pending' : 'unsupported',
      records: [], coverage: null, fetchedAt: null, error: supported ? '' : '暂不支持该合约的已结算历史' },
  };
}

// 机会榜用 9 天投影，30 天排行、复盘和明细共用展开结果。按记录数及合约数同时限容。
export function createSettlementCollector({ clock, store, cache, reader, quotes, getMarket, cacheLimit = 4096 }: Options) {
  const entries = new Map<string, Entry>(), restore = new Set<Entry>(), full = new Map<Entry, PerpetualFundingLeg>();
  let fullRows = 0;
  function forgetMonth(e: Entry) {
    const previous = full.get(e);
    if (!previous) return;
    full.delete(e);
    fullRows -= previous.records.length;
  }
  function rememberMonth(e: Entry, data: PerpetualFundingLeg) {
    forgetMonth(e);
    full.set(e, data);
    fullRows += data.records.length;
    while (full.size && (full.size > cacheLimit || fullRows > MONTH_CACHE_ROWS)) forgetMonth(full.keys().next().value!);
  }
  const listings = new Map<string, number>();
  const busy = new Set<string>(), spacing = new Map<string, number>();
  const hostGuard = createHttpGuard({
    now: clock,
    maxCooldownMs: 900_000,
    cooldownStatuses: [403, 429, 418],
    cooldownByStatus: { 403: 300_000, 429: 60_000, 418: 60_000 },
    backoffFactor: 1,
    cooldownJitterRatio: 0,
  });
  const initNow = clock();
  for (const [host, retryAt] of store.cooldowns()) {
    if (retryAt > initNow) {
      hostGuard.recordCooldown(host, 429, { floorMs: 1, retryAfterMs: retryAt - initNow, at: initNow });
    }
  }
  const jobs = new Set<Promise<void>>(), hostLast = new Map<string, number>(), turns = new Map<string, number>();
  const samples = new Map<string, Sample[]>(), pendingSince = new Map<string, number>();
  let priorities: ReadonlyMap<string, number> = new Map();
  let running = false, timer: NodeJS.Timeout | undefined, serial = 0, ioRetry = 0, archiveVer = 0;
  let restoring = false;

  function current(e: Entry) {
    return running && entries.get(e.key) === e && getMarket(e.market.exchange, e.market.symbol) === e.market
      && validMarket(e.market, clock());
  }
  function remove(e: Entry) {
    e.controller?.abort();
    entries.delete(e.key);
    restore.delete(e);
    forgetMonth(e);
    archiveVer++;
  }
  function clear() {
    for (const e of entries.values()) remove(e);
  }
  function catalog(exchange: string, markets: ReadonlyMap<string, PerpetualMarket>) {
    const now = clock();
    for (const e of entries.values()) {
      if (e.market.exchange !== exchange) continue;
      const market = markets.get(e.market.symbol);
      if (!market || !validMarket(market, now) || perpetualPriceIdentity(market) !== e.identity
        || confirmedListing(market.listedAt, now) !== e.listedAt) remove(e);
      else {
        e.market = market;
        if (e.broken) restore.add(e);
      }
    }
    for (const market of markets.values()) {
      if (market.exchange !== exchange || entries.has(keyOf(market)) || !validMarket(market, now)) continue;
      const e = newEntry(market, now);
      e.last = serial;
      entries.set(e.key, e);
      archiveVer++;
      if (!e.loaded) {
        if (e.listedAt !== null) listings.set(e.identity, e.listedAt);
        restore.add(e);
      }
    }
    hydrate();
  }

  function terms(e: Entry, records: SettledFundingRecord[], mode: 'sync' | 'publish' | 'commit' = 'commit') {
    const q = quotes.get(e.key), m = e.market;
    if (m.exchange === 'kraken') return { interval: 3_600_000, anchor: 0 };
    const valid = q && q.historyIdentity === e.identity && (q.listedAt ?? null) === e.listedAt;
    const hours = valid && q.fundingIntervalHours && q.fundingIntervalHours > 0 && q.fundingIntervalHours <= 24
      ? q.fundingIntervalHours : m.fundingIntervalHours;
    const next = (valid && q.nextFundingAt) || Number(m.nextFundingAt);
    // A new bid/ask alone does not change the schedule. Never retain a superseded quote.
    // Remember the inputs of the complete month even when its tail lies outside the
    // nine-day view. A commit may use an incomplete page and must not alter this cache.
    if (mode !== 'commit') {
      if (mode === 'sync' && e.termsHours === hours && Object.is(e.termsNext, next)) return e.data.schedule ?? null;
      e.termsHours = hours;
      e.termsNext = next;
    }
    return settlementSchedule(records, hours, next);
  }
  function publish(e: Entry, records: SettledFundingRecord[]) {
    const s = e.state, to = s.to, from = Math.max(s.from, to - MONTH);
    const schedule = terms(e, records, 'publish');
    const last = records.at(-1)?.time;
    const slot = schedule && to ? settlementSlot(to, schedule) : 0;
    e.late = slot && slot >= from && (!last || last < slot) ? slot : null;
    const due = schedule ? (e.late ?? slot + schedule.interval) : 0;
    const failed = s.head.failures > 0 || !!s.head.empty;
    const data: PerpetualFundingLeg = {
      key: e.key, exchange: e.market.exchange, symbol: e.market.symbol, identity: e.identity, listedAt: e.listedAt,
      status: s.head.failures ? 'error' : to && !s.head.empty ? 'ready' : 'pending',
      error: s.head.failures ? settlementError : '',
      coverage: to ? { from, to } : null, records, schedule, fetchedAt: s.fetched || null,
      backfillComplete: !!to && (!!s.boundary || !recentLeft(e, clock())), cacheUpdatedAt: s.fetched,
      nextRefreshAt: !to ? 0 : !schedule ? to + REFRESH : e.late && to >= due + FUNDING_PUBLICATION_GRACE_MS
        ? to + REFRESH : due + FUNDING_PUBLICATION_GRACE_MS,
      freshUntil: (e.late && last && schedule ? settlementSlot(last, schedule) + schedule.interval : due || to) + STALE,
    };
    const total = to - from >= 30 * DAY && last ? fundingWindowTotal(data, data, 720, to) : null;
    e.missing = !!e.late || (!!total && (total.status === 'partial' || !total.longCount
      || records[0]!.time > to - 30 * DAY));
    e.covered = !failed && !e.late && total?.status === 'ready';
    e.data = { ...data, records: records.filter(r => r.time >= to - 9 * DAY) };
    const space = full.size < cacheLimit && fullRows + records.length <= MONTH_CACHE_ROWS;
    if (s.to - s.from > 9 * DAY && (space || full.has(e) || e.requestedUntil > clock())) {
      rememberMonth(e, data);
    } else forgetMonth(e);
    archiveVer++;
  }
  function month(e: Entry) {
    const s = e.state;
    return store.records(e.id, Math.max(s.from, s.to - MONTH), s.to);
  }
  function syncTerms(e: Entry) {
    if (!e.state.to) return;
    if (e.market.exchange === 'kraken') return; // Fixed hourly terms, also used by publish().
    const schedule = terms(e, e.data.records, 'sync'), old = e.data.schedule;
    if (schedule?.interval === old?.interval && (!schedule || (schedule.anchor - old!.anchor) % schedule.interval === 0)) return;
    publish(e, month(e));
  }
  function fault(e: Entry) {
    e.broken = true;
    ioRetry = clock() + 5_000;
    restore.add(e);
    archiveVer++;
  }
  function read(key: string, expanded = false): PerpetualFundingLeg | undefined {
    const e = entries.get(key);
    if (!e || !current(e) || e.broken || e.ambiguous) return;
    try {
      syncTerms(e);
      if (!expanded || !e.state.to || e.state.from >= e.state.to - 9 * DAY) return e.data;
      const data = full.get(e) ?? { ...e.data, records: month(e) };
      rememberMonth(e, data);
      return data;
    } catch { fault(e); return; }
  }

  // 只接纳原缓存中指纹、上市代次及区间相互印证的真实行。按键读取也能找回已淘汰的冷条目。
  function seed(e: Entry) {
    let value: PerpetualFundingLeg, rows: SettledFundingRecord[];
    let saved;
    try {
      saved = cache?.loadFundingHistory?.(e.key)?.[0];
      if (!saved || saved.key !== e.key || saved.identity !== e.identity
        || perpetualPriceIdentity(saved.market as PerpetualMarket) !== e.identity) return;
    } catch { return; }
    const retry = saved.hostRetryAt, now = clock();
    if (typeof retry === 'number' && Number.isSafeInteger(retry) && retry > now && retry <= now + 900_000
      && retry > hostGuard.cooldownUntil(e.host, now)) {
      hostGuard.recordCooldown(e.host, 429, { floorMs: 1, retryAfterMs: retry - now, at: now });
      store.defer(e.host, retry);
    }
    try {
      value = saved.value as PerpetualFundingLeg;
      const range = value.coverage;
      if (!range || value.key !== e.key || value.exchange !== e.market.exchange || value.symbol !== e.market.symbol
        || value.identity !== e.identity || (value.listedAt ?? null) !== e.listedAt
        || ((saved.market as PerpetualMarket).listedAt ?? null) !== e.listedAt
        || !Number.isSafeInteger(range.from) || !Number.isSafeInteger(range.to) || range.to > clock()
        || range.from < (e.listedAt ?? EARLIEST) || range.to - range.from > MONTH) return;
      rows = verifiedRecords(value.records, range);
      if (!rows.length) return;
    } catch { return; }
    const state = { ...blankCheckpoint(), ...value.coverage!, fetched: value.coverage!.to };
    if (state.from === e.listedAt) state.boundary = 'listing';
    Object.assign(e, store.commit(e, state, rows, clock(), value.coverage!, null, terms(e, rows)));
  }
  async function hydrate() {
    if (!running || clock() < ioRetry) return;
    if (listings.size) {
      try { store.observeListings(listings); listings.clear(); }
      catch { ioRetry = clock() + 5_000; return; }
    }
    if (restoring || !restore.size) return;
    restoring = true;
    try {
      while (running && restore.size && clock() >= ioRetry) {
        const started = performance.now();
        for (const e of restore) {
          restore.delete(e);
          if (!current(e)) continue;
          try {
            if (e.listedAt === null && store.hasListing(e.identity)) {
              // 曾经有明确上市代次，目录暂缺日期时不能重新启用同名旧约的未知代次。
              e.ambiguous = true;
              archiveVer++;
              continue;
            }
            const saved = store.load(e.identity, e.listedAt);
            if (saved) {
              Object.assign(e, saved);
              if (saved.state.empty === 1 && saved.state.back.failures === 1 && !saved.state.back.reason) {
                saved.state.back = { at: saved.state.back.at, failures: 0 };
              }
              e.tokens = e.retry = undefined;
              e.hole = store.repair(saved.id, saved.state.from);
            }
            if (!saved || (!saved.state.to && !saved.state.head.failures)) seed(e);
            publish(e, month(e));
            e.loaded = true;
            e.broken = false;
          } catch {
            // 单条损坏不能阻塞其余目录的恢复。等下一次完整目录再核查。
            e.broken = true;
            archiveVer++;
          }
          if (performance.now() - started >= 4) break;
        }
        if (restore.size) await yieldTurn();
      }
    } finally { restoring = false; }
  }

  function note(exchange: string, now: number, recent: number, deep: number) {
    if (!recent && !deep) return;
    const points = samples.get(exchange) ?? [];
    if (points.at(-1) && points.at(-1)!.at > now) points.length = 0;
    while (points.length && points[0].at < now - 300_000) points.shift();
    points.push({ at: now, recent, deep });
    samples.set(exchange, points);
  }
  function speed(points: Sample[], axis: 'recent' | 'deep', now: number) {
    const rows = points.filter(p => p.at >= now - 300_000 && p.at <= now && p[axis] > 0);
    const first = rows[0], last = rows.at(-1);
    if (rows.length < 3 || !last || last.at - first.at < 15_000 || now - last.at >= 90_000) return null;
    return rows.slice(1).reduce((sum, p) => sum + p[axis], 0) / (now - first.at);
  }

  function firstDue(e: Entry) {
    if (!e.listedAt || e.state.to) return 0;
    const schedule = terms(e, []);
    if (!schedule) return 0;
    const first = settlementSlot(e.listedAt - 1, schedule) + schedule.interval;
    return first + (e.market.exchange === 'kraken' ? schedule.interval : 0) + FUNDING_PUBLICATION_GRACE_MS;
  }

  function work(e: Entry, now: number, prefer?: Lane): Work | undefined {
    const s = e.state, floor = e.listedAt ?? EARLIEST, bitget = e.market.exchange === 'bitget';
    // 仅首采与连续近月回补扩窗。恢复旧档、相邻空窗探测、日常增量和修洞保持原步长。
    const chunk = e.market.exchange === 'kraken' ? MONTH : CHUNK;
    const due = !s.to || (now > s.to && now >= (e.data.nextRefreshAt ?? 0));
    const head = due && now >= s.head.at;
    const repair = e.hole && e.hole.from >= s.from && e.hole.due <= now && s.repair.at <= now;
    const back = !!s.to && s.back.at <= now && (!s.boundary || (s.boundary === 'limit' && now >= s.probeAt));
    // 超长停机先恢复最近一段。此前水位会在向前翻页接上时重新接管。
    const restart = needsRestart(s, now);
    if (head && (prefer === 'head' || (!prefer && (restart || e.selected % 4 !== 3 || (!back && !repair))))) {
      if (now < firstDue(e)) return;
      const span = !s.to && !bitget && !s.head.empty && !s.head.failures ? fundingBackfillWindow(e.market.exchange, reader.wideHistory) : chunk;
      const from = restart ? Math.max(now - span, floor) : Math.max(floor, e.late ?? s.to);
      return { entry: e, band: s.to ? 0 : 1, lane: 'head', range: { from, to: Math.min(now, from + span) },
        ...(bitget && restart ? { page: null } : {}) };
    }
    if (e.hole && repair && (prefer === 'repair' || (!prefer && (!back || e.selected % 2 === 1)))) {
      const from = e.hole.resume ?? e.hole.from;
      return { entry: e, band: 3, lane: 'repair', range: { from, to: Math.min(e.hole.to, from + CHUNK - 1) },
        ...(bitget ? { page: s.repairPage } : {}) };
    }
    if (back && (!prefer || prefer === 'back')) {
      // 空读只移动探测窗口，不移动归档断点。先原窗再查一次，再向更早的相邻窗探测。
      const offset = bitget ? 0 : Math.max(0, s.empty - 1) * chunk;
      const to = Math.max(floor, s.from - offset);
      const remaining = recentLeft(e, now);
      const span = !bitget && remaining > chunk && !s.previous && !s.empty && !s.back.failures && !s.boundary
        ? Math.min(remaining, fundingBackfillWindow(e.market.exchange, reader.wideHistory)) : chunk;
      return { entry: e, band: remaining ? 2 : 4, lane: 'back',
        range: { from: Math.max(floor, to - span), to },
        ...(bitget ? { page: s.page } : {}) };
    }
  }

  function save(e: Entry, next: SettlementCheckpoint, rows: SettledFundingRecord[], now: number,
    checked?: FundingHistoryRange, repair?: Repair | null) {
    const old = e.state;
    try {
      Object.assign(e, store.commit(e, next, rows, now, checked, repair,
        checked?.to === next.to ? terms(e, rows) : undefined));
      for (const lane of lanes) {
        if (e.state[lane] !== old[lane]) {
          if (e.tokens) delete e.tokens[lane];
          if (e.retry?.lane === lane) e.retry = undefined;
        }
      }
      if (!old.to || next.to !== old.to || next.head !== old.head || next.boundary !== old.boundary
        || (checked && checked.to >= next.to - MONTH)) publish(e, month(e));
    } catch (error) {
      if (error instanceof SettlementConflict) throw error;
      fault(e);
      return;
    }
    if (!rows.length || !checked || repair) return;
    // 仅计实际新查区间，接回旧档的游标跳跃、重复页及日常增量不计入速度。
    const restart = !old.to || checked.from > old.to;
    const left = Math.max(checked.from, restart ? 0 : old.previous?.to ?? 0);
    const right = Math.min(checked.to, restart ? next.to : old.from);
    const advance = Math.max(0, right - left);
    const recent = Math.max(0, right - Math.max(left, next.to - MONTH));
    note(e.market.exchange, now, recent, advance - recent);
  }

  function failed(item: Work, error: unknown) {
    const { entry: e, lane } = item, now = clock();
    // 保留相邻空窗探测偏移。下次重试必须核对失败的那一窗。
    const s = e.state, next = { ...s };
    const reason = error as { status?: number; retryAfterMs?: number; message?: string } | null;
    const failures = Math.min(Number.MAX_SAFE_INTEGER, s[lane].failures + 1);
    next[lane] = { at: now + Math.min(300_000, 60_000 * 2 ** Math.min(3, failures - 1)), failures,
      ...failureKind(error), target: lane === 'repair' ? e.hole?.from : item.range.to };
    if (reason?.status === 429 || reason?.status === 418 || reason?.status === 403) {
      hostGuard.recordCooldown(e.host, reason.status, {
        retryAfterMs: Number.isFinite(reason.retryAfterMs) ? reason.retryAfterMs : null,
        at: now,
      });
      next.cooldown = hostGuard.cooldownUntil(e.host, now);
    }
    // 页码会随新结算漂移。整页落在旧游标之后时从最新页重新定位，不改时间水位。
    if (item.page && reason?.message?.includes('did not advance')) {
      if (lane === 'repair') next.repairPage = null;
      else next.page = null;
    }
    save(e, next, [], now);
  }

  function accept(item: Work, rows: SettledFundingRecord[], cursor?: BitgetCursor | null) {
    const { entry: e, lane } = item, s = e.state, now = clock();
    const next = { ...s, [lane]: resetRetry() };
    const floor = e.listedAt ?? EARLIEST;
    let { from, to } = item.range;
    if (item.page === undefined && e.market.exchange !== 'kraken' && to - from > CHUNK) {
      from = checkedBackfillRange(item.range, rows).from;
    }
    if (item.page !== undefined) {
      if (lane === 'repair') {
        // 归档缺口可能已经在第 32 页以前。每拍只查一页，落盘重定位游标。
        if (cursor && cursor.before > to) {
          next.repairPage = cursor;
          return save(e, next, [], now);
        }
        next.repairPage = null;
        rows = rows.filter(r => r.time >= from && r.time <= to);
      } else {
        const oldest = rows[0]?.time;
        if (lane === 'back' && oldest && oldest >= s.from && cursor) {
          next.page = cursor;
          return save(e, next, [], now);
        }
        rows = rows.filter(r => r.time >= floor && r.time <= to);
        if (oldest) from = Math.max(oldest, floor);
        if (cursor) next.page = cursor;
      }
    }
    if (lane === 'repair') {
      return save(e, next, rows, now, { from, to }, e.hole);
    }
    if (e.market.exchange === 'kraken' && rows.length && (lane === 'back' || !s.to || from > s.to)) {
      // 单包的首笔可能远晚于请求左界。只有上市后的首个完整计提小时能证明已接到上市日。
      const start = rows[0]!.time - 3_600_000;
      // 前一笔的结束时刻恰为 start，须留在左界之外，才能在接口恢复后按 time < s.from 接回。
      from = e.listedAt && start === Math.ceil(e.listedAt / 3_600_000) * 3_600_000 ? floor : Math.max(from, start + 1);
    }
    if (lane === 'head') {
      const restart = !s.to || item.range.from > s.to;
      if (!rows.length || (!restart && !rows.some(r => r.time > s.to || (e.late && r.time >= e.late)))) {
        // 空读只安排复查，不能与网络或数据错误共用连续失败计数。
        const empty = (s.head.empty ?? 0) + 1;
        if (!s.to && empty > 1 && item.page === undefined && from > floor) {
          next.from = from;
          next.to = to;
        }
        next.head = { at: now + (empty > 1 ? REFRESH : 60_000), failures: 0, empty, target: to };
        return save(e, next, [], now);
      }
      if (restart) {
        if (s.to) next.previous = s.previous ?? { from: s.from, to: s.to, boundary: s.boundary, page: s.page };
        next.from = from;
        next.boundary = null;
        next.back = resetRetry();
        next.page = cursor ?? null;
        next.repairPage = null; // 新区间先从首页定位缺口，旧页码可能已在缺口之前。
        next.empty = 0;
      }
      next.to = to;
      next.fetched = now;
    } else {
      if (!rows.some(r => r.time < s.from)) {
        // 时间窗口和页码都可能临时返回空。第一次保留原水位再查，
        // 之后探测相邻更早窗口。只把重复空读标为可查边界，并定期重新探测。
        next.empty++;
        if (next.empty === 1) {
          next.back = { at: now + 60_000, failures: 0 };
          return save(e, next, [], now);
        }
        if (item.page !== undefined || from === floor || next.empty >= 4) {
          next.boundary = 'limit';
          next.probeAt = now + DAY;
          next.empty = 0;
        }
        return save(e, next, [], now);
      } else {
        next.empty = 0;
        next.boundary = null;
      }
      next.from = Math.min(from, s.from);
      if (next.previous && next.from <= next.previous.to) {
        next.from = Math.min(next.from, next.previous.from);
        next.boundary = next.previous.boundary;
        if (next.previous.page) next.page = next.previous.page;
        next.previous = null;
      }
    }
    if (next.from <= floor) next.boundary = e.listedAt ? 'listing' : 'limit';
    // 日常结算不能顺延追溯复查，否则每天都有增量的合约永远不会复查。
    if (next.boundary === 'limit' && (lane === 'back' || next.boundary !== s.boundary)) next.probeAt = now + DAY;
    save(e, next, rows, now, from <= to ? { from, to } : undefined);
  }

  async function collectOne(item: Work, controller: AbortController) {
    const { entry: e, range, page } = item;
    const signal = createBoundedSignal([controller.signal], 25_000);
    try {
      if (page !== undefined) {
        if (!reader.bitgetPage) throw Error('缺少逐页历史读取器');
        const window = { from: e.listedAt ?? EARLIEST, to: clock() };
        const result = await untilAborted(reader.bitgetPage(e.market, window, page, { signal }), signal);
        if (!current(e) || controller.signal.aborted) return;
        const rows = verifiedRecords(result.records, { from: EARLIEST, to: window.to });
        // 页码可能因新结算漂移。重定位或裁剪之前，同一写者先核对整页的已知记录。
        if (e.id) {
          try { store.checkOverlap(e.id, rows); }
          catch (error) {
            if (error instanceof SettlementConflict) throw error;
            fault(e);
            return;
          }
        }
        const cursor = result.next;
        if (page && rows.length && rows[0].time >= page.before) throw Error('Bitget pagination did not advance');
        if (cursor && (cursor.page !== (page?.page ?? 1) + 1 || cursor.before !== rows[0]?.time)) throw Error('Bitget cursor invalid');
        accept(item, rows, cursor);
      } else {
        const rows = await untilAborted(reader(e.market, range, { signal }), signal);
        if (current(e) && !controller.signal.aborted) accept(item, verifiedRecords(rows, range));
      }
    } catch (error) {
      if (current(e) && !controller.signal.aborted) failed(item, error);
    } finally { controller.abort(); }
  }

  let idleTicks = 0;
  async function collect() {
    if (!running || clock() < ioRetry) return;
    void hydrate();
    if (restoring || listings.size || jobs.size >= 3) return;
    const now = clock(), hosts = new Map<string, Work>();
    const priority = (e: Entry) => Math.max(priorities.get(e.key) ?? 0, e.requestedUntil > now ? 2 : 0);
    for (const e of entries.values()) {
      if (!current(e)) { remove(e); continue; }
      if (!pendingSince.has(e.market.exchange)) pendingSince.set(e.market.exchange, now);
      if (!e.loaded || e.broken || e.data.status === 'unsupported' || e.controller) continue;
      const host = e.host;
      if (busy.has(host) || hostGuard.cooldownRemainingMs(host, now) > 0 || now < (spacing.get(host) ?? 0)) continue;
      try { syncTerms(e); } catch { fault(e); break; }
      const manual = e.retry && work(e, now, e.retry.lane);
      const candidate = manual ?? work(e, now);
      if (!candidate) continue;
      if (manual) candidate.band = -1;
      const old = hosts.get(host);
      // 每第九次无条件给最久未调度的任务。其余时间先结算、再近月、再追溯。
      const fair = (turns.get(host) ?? 0) % 9 === 8;
      if (!old || (fair ? e.last < old.entry.last :
        (candidate.band - old.band || priority(old.entry) - priority(e) || e.last - old.entry.last) < 0)) hosts.set(host, candidate);
    }
    // 各主机独立轮转，不能让前三个繁忙交易所耗尽全部并发。
    const winners = [...hosts.values()].sort((a, b) => (hostLast.get(a.entry.host) ?? 0) - (hostLast.get(b.entry.host) ?? 0));
    // Refill free slots across hosts during backfill. Keep the idle scan at 1 Hz.
    idleTicks = winners.length ? 0 : fundingIdleTicks(now, spacing.values());
    const launched: Promise<void>[] = [];
    for (const item of winners) {
      if (jobs.size >= 3 || clock() < ioRetry) break;
      const e = item.entry, host = e.host;
      e.last = ++serial;
      e.selected++;
      hostLast.set(host, serial);
      turns.set(host, (turns.get(host) ?? 0) + 1);
      const controller = e.controller = new AbortController();
      e.active = item.lane;
      busy.add(host);
      spacing.set(host, now + (host === 'hyperliquid' && item.range.to - item.range.from > CHUNK ? 2500 : 1000));
      const job = collectOne(item, controller).finally(() => {
        e.controller = undefined;
        e.active = undefined;
        busy.delete(host);
        jobs.delete(job);
      });
      jobs.add(job);
      launched.push(job);
    }
    await Promise.all(launched);
  }

  function tail(e: Entry) {
    const { head } = e.state;
    const schedule = e.data.schedule ?? (!e.state.to && head.target ? terms(e, []) : null);
    // 失败或空读没有推进已查水位。只标出这次实际查询所对应的末笔，不向前外推整段。
    if (schedule && head.target && head.target > e.state.to) {
      const due = settlementSlot(head.target - FUNDING_PUBLICATION_GRACE_MS, schedule);
      if (due > e.state.to && due >= (e.listedAt ?? EARLIEST)) return due;
    }
    return e.late;
  }

  function describe(e: Entry, now: number): FundingArchiveProgress {
    const s = e.state;
    const restart = !s.count || needsRestart(s, now);
    const boundary = restart ? null : s.boundary;
    const remaining = restart ? Math.max(1, recentLeft(e, now, blankCheckpoint()))
      : boundary ? 0 : recentLeft(e, now);
    const unavailable = e.broken || e.ambiguous;
    const failed = !!(s.head.failures || s.back.failures || s.repair.failures);
    const pending = !boundary || e.hole || now >= (e.data.nextRefreshAt ?? 0);
    const late = tail(e);
    const fresh = s.to <= now + 5000 && now <= (e.data.freshUntil ?? 0);
    const covered30d = !restart && !unavailable && e.covered && fresh;
    const blocked = restart ? !!(s.head.failures || s.head.empty) || now < firstDue(e) : !!(s.back.failures || s.empty);
    return {
      exchange: e.market.exchange, remaining, boundary, gap: !!e.hole || !!late, records: s.count,
      failed, recentBlocked: blocked, archiveBlocked: blocked, recheck: !!(s.head.empty || (s.empty && !s.back.failures)),
      deepRemaining: boundary ? 0 : restart || s.previous || !e.listedAt ? null : Math.max(0, s.from - e.listedAt),
      covered30d, short: !remaining && !covered30d
        ? shortReason(s, e.listedAt, now, fresh, e.missing || (!!late && !s.head.failures), unavailable) : undefined,
      state: e.data.status === 'unsupported' ? 'unsupported' : unavailable ? 'unavailable' : e.controller ? 'active'
        : failed ? 'error' : !e.loaded ? 'pending' : pending ? 'waiting' : 'idle',
    };
  }
  function progress(): PerpetualFundingProgress | null {
    if (!running) return null;
    const now = clock(), archive = new Map<string, FundingArchiveProgress>(), waiting = new Set<string>();
    const venues = new Map<string, { speed: number | null; deepSpeed: number | null; cooldownUntil: number; stalled: boolean }>();
    let broken = listings.size > 0 && now < ioRetry;
    for (const e of entries.values()) {
      if (!current(e)) continue;
      const task = describe(e, now), { exchange, boundary } = task;
      broken ||= e.broken;
      archive.set(e.key, task);
      if (task.state !== 'unsupported' && (!boundary || hostGuard.cooldownRemainingMs(e.host, now) > 0)) waiting.add(exchange);
    }
    for (const exchange of waiting) {
      const points = samples.get(exchange) ?? [];
      const last = points.at(-1)?.at ?? pendingSince.get(exchange) ?? now;
      venues.set(exchange, { speed: speed(points, 'recent', now), deepSpeed: speed(points, 'deep', now),
        cooldownUntil: hostGuard.cooldownUntil(hostOf(exchange), now), stalled: now - last >= 90_000 });
    }
    return { legs: new Map(), venues, archive, diagnostics: true, ...(broken ? { storageError } : {}) };
  }

  function earliest(e: Entry, lane: Lane) {
    return Math.max(e.state[lane].at, hostGuard.cooldownUntil(e.host), spacing.get(e.host) ?? 0, ioRetry,
      lane === 'head' ? Math.max(e.data.nextRefreshAt ?? 0, firstDue(e)) : lane === 'repair' ? e.hole?.due ?? 0
        : e.state.boundary === 'limit' ? e.state.probeAt : 0);
  }
  function canRetry(e: Entry, lane: Lane) {
    return e.loaded && !e.broken && !e.ambiguous && !e.controller && !e.retry && e.state[lane].failures > 0
      && (lane !== 'repair' || (e.hole && e.hole.from >= e.state.from
        && (e.state.repair.target ?? e.hole.from) === e.hole.from));
  }
  function issue(e: Entry, now: number, gapPage: number): BackfillIssue {
    const { exchange: venue, symbol, base } = e.market, s = e.state;
    if (!isFundingArbVenueId(venue)) throw Error('未知场所');
    const task = describe(e, now);
    const failures = lanes.filter(lane => s[lane].failures > 0).map(lane => {
      const reason = failureText(s[lane]);
      const tokens = e.tokens ??= {};
      return { stage: stages[lane], reason, count: s[lane].failures, nextAt: earliest(e, lane),
        token: canRetry(e, lane) ? tokens[lane] ??= randomUUID() : null, queued: e.retry?.lane === lane };
    });
    const recheck = [s.head.empty && '最近窗口尚无新结算', s.empty && !s.back.failures && '追溯窗口未查到更早记录'].filter(Boolean).join('、');
    const gaps = gapDetails(store, e.id, s, tail(e), e.hole?.from, e.active,
      Math.max(hostGuard.cooldownUntil(e.host, now), spacing.get(e.host) ?? 0, ioRetry), earliest(e, 'head'), gapPage);
    return { venue, symbol, base, listedAt: e.listedAt, from: s.from || null, to: s.to || null,
      short: task.short, limited: task.boundary === 'limit', probeAt: task.boundary === 'limit' ? earliest(e, 'back') : undefined,
      recheck: recheck || undefined, failures, ...gaps, active: !!e.controller };
  }

  function fundingIssues(query: BackfillQuery): BackfillDetails {
    if (!running) throw new ContractError(503, 'unavailable', '归档采集未运行');
    const at = clock(), { venue, filter, symbol } = query;
    const matches: Entry[] = [];
    // 与列表使用同一次读取。常规面板和明细的刷新频率不同。
    const breakdown = { scanned: 0, scannedWithout30d: 0, shortReasons: { new: 0, limit: 0, missing: 0, stale: 0, unknown: 0 } };
    for (const e of entries.values()) {
      if ((venue !== 'all' && e.market.exchange !== venue) || (symbol && e.market.symbol !== symbol)
        || !current(e) || e.data.status === 'unsupported' || !isFundingArbVenueId(e.market.exchange)) continue;
      const t = describe(e, at);
      if (!t.remaining) breakdown.scanned++;
      if (t.short) {
        breakdown.scannedWithout30d++;
        breakdown.shortReasons[t.short]++;
      }
      if (filter === 'failed' ? t.failed : filter === 'gaps' ? t.gap : filter === 'limited' ? t.boundary === 'limit'
        : filter === 'recheck' ? t.recheck : filter === 'short' ? !!t.short : t.short === filter) matches.push(e);
    }
    matches.sort((a, b) => a.key < b.key ? -1 : a.key > b.key ? 1 : 0);
    const total = matches.length, pages = Math.max(1, Math.ceil(total / 10)), page = Math.min(query.page, pages);
    const items = matches.slice((page - 1) * 10, page * 10).map(e => issue(e, at, query.gapPage ?? 1));
    return { at, total, page, pages, items, breakdown };
  }

  function retryFunding(input: BackfillRetry): BackfillRetryResult {
    const e = entries.get(input.venue + ':' + input.symbol);
    if (!running || clock() < ioRetry) throw new ContractError(503, 'unavailable', '归档采集暂不可用');
    if (e && current(e)) {
      const lane = lanes.find(l => e.tokens?.[l] === input.token);
      if (lane && (canRetry(e, lane) || (e.retry?.requestId === input.requestId && e.retry.token === input.token))) {
        // 只提升该次失败的优先级，不清除任何冷却或断点。实际请求仍由 collect 唯一派发。
        e.retry = { lane, token: input.token, requestId: input.requestId };
        return { queued: true, nextAt: earliest(e, lane) };
      }
    }
    throw new ContractError(409, 'conflict', '合约或失败任务已变化、正在处理或已排队，请刷新明细');
  }
  return {
    catalog, clear, progress, collect, fundingArchive: read, fundingIssues, retryFunding,
    version: () => archiveVer,
    fundingPriority(hints: ReadonlyMap<string, number>) { priorities = hints; },
    start() {
      if (running) return;
      running = true;
      void hydrate();
      idleTicks = 0;
      timer = setInterval(() => {
        if (idleTicks > 0) idleTicks--;
        else void collect();
      }, FUNDING_TICK_MS);
      timer.unref();
    },
    async stop() {
      running = false;
      clearInterval(timer);
      clear();
      listings.clear();
      spacing.clear();
      hostLast.clear();
      turns.clear();
      samples.clear();
      pendingSince.clear();
      await Promise.allSettled([...jobs]);
    },
    read(input: unknown, options?: { clone?: boolean }): PerpetualFundingHistoryReport {
      const clone = options?.clone !== false;
      const requests = validateFundingPairs(input, quotes as Map<string, PerpetualQuote>, getMarket);
      const legs: Record<string, PerpetualFundingLeg> = Object.create(null);
      let broken = false;
      for (const [key, market] of requests) {
        const e = entries.get(key);
        if (e) e.requestedUntil = clock() + 300_000;
        const data = read(key, true);
        broken ||= !!e?.broken;
        const resolved = data ?? newEntry(market, clock()).data;
        legs[key] = clone ? structuredClone(resolved) : resolved;
      }
      return { schemaVersion: 1, generatedAt: clock(), legs, ...(broken ? { storageError } : {}) };
    },
  };
}
