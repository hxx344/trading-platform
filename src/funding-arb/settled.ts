// 将完整目录的近期归档投影到任意两腿。交易所请求、限频和持久化由 monitor 统一管理。
import { anySignal } from '../any-signal.mjs';
import { untilAborted } from '../until-aborted.ts';
import {
  fundingFreshUntil, fundingTotalIsFresh, fundingWindowTotal, hasSettlementGap,
  missingKrakenTail, PERPETUAL_FUNDING_REFRESH_MS, settlementGaps,
  type FundingWindowTotal, type PerpetualFundingLeg,
} from '../vendor/perpetual-funding-history.ts';
import { listingChanged } from '../vendor/perpetual-price-history.ts';
import { settlementSchedule, settlementSlot } from '../vendor/funding-schedule.ts';
import type { FundingArbPerpetualReader } from './feed.ts';
import {
  FUNDING_ARB_WINDOW_RULES, VENUE_META_MAP, VENUE_ORDER_MAP, computePairStabilityFromArrays,
  round2, round6, windowForHours,
  type FundingArbHours, type FundingArbMarketSnapshot, type FundingArbPairStability,
  type FundingArbSettledLegView, type FundingArbSettledStatus, type FundingArbSettledSummaryView,
  type FundingArbVenueLeg, type FundingArbWindow, type PairSettledLookup, type PairSettledStatusLookup,
} from './types.ts';

const HOUR = 3_600_000;
const DAY = 86_400_000;
export const SETTLED_POLL_MS = 5_000;
const BATCH_SIZE = 30;
const MAX_TRACKED_LEGS = 300;
const OPEN_LEG_BONUS = 1e6;
const MAX_BG_ACTIVE = 30;
const VISIBLE_TTL_MS = 5 * 60_000;
const MIN_WAKE_GAP_MS = 1_000;
const SETTLED_STABILITY_MIN_SAMPLES = 3;
const SNAP_TOLERANCE_MS = 5 * 60_000;
const keyOf = (leg: FundingArbVenueLeg) => `${leg.venue}:${leg.contractSymbol}`;
const legTag = (assetKey: string, venue: string) => `${assetKey}\0${venue}`;
const supported = (leg: FundingArbVenueLeg) => Boolean(VENUE_META_MAP.get(leg.venue)?.settledSupported);
// 页面读取会在两轮采样之间换新快照。同一合约代次的新旧腿对象视为同一条腿，结算时刻平移仍由 sync 重新登记。
function sameLeg(entry: FundingArbVenueLeg, leg: FundingArbVenueLeg): boolean {
  return entry === leg || (entry.assetKey === leg.assetKey && entry.venue === leg.venue
    && entry.contractSymbol === leg.contractSymbol && entry.quoteCurrency === leg.quoteCurrency
    && entry.scaled === leg.scaled && entry.monitorBase === leg.monitorBase
    && entry.historyIdentity === leg.historyIdentity && (entry.listedAt ?? null) === (leg.listedAt ?? null)
    && sameSchedule(entry, leg));
}

interface Entry {
  key: string;
  leg: FundingArbVenueLeg;
  data?: PerpetualFundingLeg;
  serial: number;
  directUntil?: number;
  batchError?: boolean;
}
interface Job {
  a: Entry;
  b: Entry;
  checked: number;
  due: number;
  pendingSince?: number;
  lastSpan?: number;
  isolate?: boolean;
  score: number;
}

function matches(leg: FundingArbVenueLeg, data: PerpetualFundingLeg): boolean {
  return data.key === keyOf(leg) && data.exchange === leg.venue && data.symbol === leg.contractSymbol
    && leg.historyIdentity !== null && (leg.historyIdentity === undefined || leg.historyIdentity === data.identity)
    && !listingChanged(leg.listedAt, data.listedAt);
}

export { matches as matchesSettledLeg, missingTail as missingSettlementTail };

function sameSchedule(a: FundingArbVenueLeg, b: FundingArbVenueLeg): boolean {
  if (a.intervalHours !== b.intervalHours) return false;
  if (a.nextFundingAt === b.nextFundingAt) return true;
  if (a.nextFundingAt === null || b.nextFundingAt === null || !a.intervalHours) return false;
  // 正常滚动一个或多个完整周期无需重新登记，结算时刻平移则废弃此前的刷新期限。
  return (a.nextFundingAt - b.nextFundingAt) % Math.round(a.intervalHours * 3_600_000) === 0;
}

function annualized(total?: FundingWindowTotal): number | null {
  return total?.status === 'ready' && total.netPercent !== null
    ? round6((total.netPercent / 100) * (8760 / total.hours)) : null;
}

function missingTail(data: PerpetualFundingLeg, end: number): boolean {
  if (!data.schedule) return false;
  const slot = settlementSlot(end, data.schedule);
  // 后续记录不能替代窗口截止时应有的结算。
  for (let i = data.records.length - 1; i >= 0; i--) {
    const time = data.records[i].time;
    if (time <= end) return time < slot;
  }
  return true;
}

function isFresh(data: PerpetualFundingLeg, ts: number): boolean {
  return fundingTotalIsFresh({ asOf: data.coverage?.to ?? null, freshUntil: data.freshUntil }, ts);
}

function snapIntervalMs(dt: number): number {
  if (dt <= 0 || dt > DAY) return 0;
  const nearestHour = Math.round(dt / HOUR) * HOUR;
  if (nearestHour >= HOUR && Math.abs(dt - nearestHour) <= SNAP_TOLERANCE_MS) return nearestHour;
  return dt;
}

function settledRecordsUpTo(data: PerpetualFundingLeg, end: number): { time: number; rate: number }[] {
  const out: { time: number; rate: number }[] = [];
  let sorted = true;
  let prev = -Infinity;
  for (const r of data.records) {
    if (r.time > end) continue;
    if (r.time < prev) sorted = false;
    prev = r.time;
    out.push(r);
  }
  if (!sorted) out.sort((x, y) => x.time - y.time);
  return out;
}

function maxIntervalInWindow(records: readonly { time: number; rate: number }[], from: number, end: number): number {
  let maxDt = 0;
  for (let i = 1; i < records.length; i++) {
    const prev = records[i - 1]!.time;
    const curr = records[i]!.time;
    if (curr <= from) continue;
    if (prev >= end) break;
    const dt = curr - prev;
    if (dt > 0 && dt <= DAY) {
      const snapped = snapIntervalMs(dt);
      if (snapped > maxDt) maxDt = snapped;
    }
  }
  return maxDt;
}

function integrateLegBuckets(
  records: readonly { time: number; rate: number }[],
  tStart: number,
  deltaMs: number,
  count: number,
): Float64Array | null {
  const out = new Float64Array(count);
  const scale = (8760 * HOUR) / deltaMs;
  let k = 1;
  const len = records.length;
  for (let i = 0; i < count; i++) {
    const b0 = tStart + i * deltaMs;
    const b1 = b0 + deltaMs;
    while (k < len && records[k]!.time <= b0) k++;
    let acc = 0;
    let covered = 0;
    let j = k;
    while (j < len) {
      const s0 = records[j - 1]!.time;
      const s1 = records[j]!.time;
      if (s0 >= b1) break;
      const segLen = s1 - s0;
      if (segLen > 0) {
        const ov0 = s0 > b0 ? s0 : b0;
        const ov1 = s1 < b1 ? s1 : b1;
        if (ov1 > ov0) {
          const ov = ov1 - ov0;
          acc += records[j]!.rate * (ov / segLen);
          covered += ov;
        }
      }
      if (s1 >= b1) break;
      j++;
    }
    while (k < len && records[k]!.time <= b1) k++;
    if (covered < deltaMs - 1) return null;
    out[i] = round6(acc * scale);
  }
  return out;
}

function lastTimeAtOrBefore(records: readonly { time: number }[], t: number): number {
  let best = records[0]!.time;
  for (const r of records) {
    if (r.time <= t) best = r.time;
    else break;
  }
  return best;
}

function hasOversizedSegment(records: readonly { time: number }[], tStart: number, tEnd: number): boolean {
  for (let i = 1; i < records.length; i++) {
    const prev = records[i - 1]!.time;
    const curr = records[i]!.time;
    if (curr <= tStart) continue;
    if (prev >= tEnd) break;
    const dt = curr - prev;
    if (dt <= 0 || dt > DAY) return true;
  }
  return false;
}

function trend6h(a: PerpetualFundingLeg, b: PerpetualFundingLeg, end: number): number | null {
  if (!a.coverage || !b.coverage || missingTail(a, end) || missingTail(b, end)
    || missingKrakenTail(a, end) || missingKrakenTail(b, end)) return null;
  const longRecs = settledRecordsUpTo(a, end);
  const shortRecs = settledRecordsUpTo(b, end);
  if (longRecs.length < 2 || shortRecs.length < 2) return null;
  const tEnd = Math.min(longRecs.at(-1)!.time, shortRecs.at(-1)!.time);
  // 6 小时可能短于一腿周期，近 6 小时内任一腿尚无新结算时不把旧窗口当作近 6 小时趋势。
  if (tEnd <= end - 6 * HOUR) return null;
  const tStart = tEnd - 6 * HOUR;
  if (a.coverage.from > tStart || b.coverage.from > tStart
    || longRecs[0]!.time > tStart || shortRecs[0]!.time > tStart) return null;
  const longLeft = lastTimeAtOrBefore(longRecs, tStart);
  const shortLeft = lastTimeAtOrBefore(shortRecs, tStart);
  if (hasSettlementGap(settlementGaps(a.records, a.schedule, a.exchange), longLeft, end)
    || hasSettlementGap(settlementGaps(b.records, b.schedule, b.exchange), shortLeft, end)
    || hasOversizedSegment(longRecs, tStart, tEnd)
    || hasOversizedSegment(shortRecs, tStart, tEnd)) {
    return null;
  }
  const longAnns = integrateLegBuckets(longRecs, tStart, 6 * HOUR, 1);
  if (!longAnns) return null;
  const shortAnns = integrateLegBuckets(shortRecs, tStart, 6 * HOUR, 1);
  if (!shortAnns) return null;
  const diff = round6(shortAnns[0]! - longAnns[0]!);
  return Object.is(diff, -0) ? 0 : diff;
}

/**
 * 跨结算周期已结算稳定度：严格截止于共同 end（零未来泄露），按分段常速应计积分到统一公共桶
 * deltaMs = max(1h, maxSnappedDt)，再复用 computePairStabilityFromArrays 计算分档与翻转。
 */
function computeSettledPairStability(
  a: PerpetualFundingLeg,
  b: PerpetualFundingLeg,
  hours: FundingArbHours,
  end: number,
): FundingArbPairStability | null {
  if (!a.coverage || !b.coverage || missingTail(a, end) || missingTail(b, end)
    || missingKrakenTail(a, end) || missingKrakenTail(b, end)) return null;
  const longRecs = settledRecordsUpTo(a, end);
  const shortRecs = settledRecordsUpTo(b, end);
  if (longRecs.length < 2 || shortRecs.length < 2) return null;
  const tEnd = Math.min(longRecs.at(-1)!.time, shortRecs.at(-1)!.time);
  const windowMs = hours * HOUR;
  const rawFrom = tEnd - windowMs;
  const deltaMs = Math.max(
    HOUR,
    maxIntervalInWindow(longRecs, rawFrom, tEnd),
    maxIntervalInWindow(shortRecs, rawFrom, tEnd),
  );
  if (!Number.isFinite(deltaMs) || deltaMs <= 0) return null;
  if (end - tEnd > Math.max(deltaMs, DAY)) return null;

  const tAvail = Math.max(rawFrom, longRecs[0]!.time, shortRecs[0]!.time, a.coverage.from, b.coverage.from);
  const count = Math.floor((tEnd - tAvail) / deltaMs);
  if (count <= 0) return null;
  const tStart = tEnd - count * deltaMs;

  // 若 tEnd 早于 end 导致对齐区间向左平移，需复核实际被积分覆盖的整段区间是否存在未修复缺口或跨日黑洞。
  const longLeft = lastTimeAtOrBefore(longRecs, tStart);
  const shortLeft = lastTimeAtOrBefore(shortRecs, tStart);
  if (hasSettlementGap(settlementGaps(a.records, a.schedule, a.exchange), longLeft, end)
    || hasSettlementGap(settlementGaps(b.records, b.schedule, b.exchange), shortLeft, end)
    || hasOversizedSegment(longRecs, tStart, tEnd)
    || hasOversizedSegment(shortRecs, tStart, tEnd)) {
    return null;
  }

  const longAnns = integrateLegBuckets(longRecs, tStart, deltaMs, count);
  if (!longAnns) return null;
  const shortAnns = integrateLegBuckets(shortRecs, tStart, deltaMs, count);
  if (!shortAnns) return null;

  const ats = new Float64Array(count);
  for (let i = 0; i < count; i++) ats[i] = tStart + (i + 1) * deltaMs;
  return computePairStabilityFromArrays(
    ats,
    longAnns,
    shortAnns,
    count,
    windowForHours(hours),
    null,
    {
      source: 'settled',
      stepHours: round2(deltaMs / HOUR),
      minSamples: SETTLED_STABILITY_MIN_SAMPLES,
      spanHoursOverride: (count * deltaMs) / HOUR,
    },
  );
}

function legView(leg: FundingArbVenueLeg, data: PerpetualFundingLeg | undefined, end: number, running: boolean, ts: number): FundingArbSettledLegView {
  let status: FundingArbSettledLegView['status'] = data?.status ?? 'pending';
  let reason = data?.error ?? '';
  if (!supported(leg) || leg.historyIdentity === null) {
    status = 'unsupported';
    reason = leg.venue === 'variational' ? 'Variational 暂未接入已结算历史' : '合约身份尚未核实';
  } else if (!running) {
    status = 'error';
    reason = '合约行情监控未运行';
  } else if (status === 'ready' && !data?.records.length) {
    status = data?.backfillComplete === false ? 'pending' : 'partial';
    reason = '近 7 天暂无已结算记录';
  } else if (status === 'ready' && data?.coverage && !isFresh(data, ts)) {
    status = 'stale';
    reason = '已结算历史已过期';
  } else if (status === 'ready' && (!data?.coverage || data.coverage.from > end - 7 * DAY)) {
    status = 'partial';
    reason = '已结算历史未覆盖 7 天';
  }
  // 即使一侧暂不支持，也保留另一腿的实际累计。单腿年化仍须通过完整窗口校验。
  const stats = (hours: FundingArbHours) => {
    const from = end - hours * 3_600_000;
    const rows = data?.records.filter(r => r.time > from && r.time <= end) ?? [];
    const sum = rows.reduce((s, r) => s + r.rate, 0);
    const sumPct = rows.length ? round6(sum * 100) : null;
    const legAtEnd = data?.coverage && data.status === 'ready' && data.coverage.to >= end
      ? { ...data, coverage: { from: data.coverage.from, to: end } } : undefined;
    const full = legAtEnd && status !== 'stale' && !missingTail(legAtEnd, end)
      && fundingWindowTotal(legAtEnd, legAtEnd, hours, ts).status === 'ready';
    return { count: rows.length, sumPct, ann: full && rows.length ? round6(sum * (8760 / hours)) : null };
  };
  const d = stats(24), d3 = stats(72), d7 = stats(168);
  if (status === 'ready' && [d, d3, d7].some(s => s.ann === null)) {
    status = 'partial';
    reason = '部分窗口结算记录不完整';
  }
  return {
    venue: leg.venue, symbol: leg.contractSymbol, status, reason, asOf: data?.coverage ? end : null,
    count24h: d.count, count3d: d3.count, count7d: d7.count,
    sum24hPct: d.sumPct, sum3dPct: d3.sumPct, sum7dPct: d7.sumPct,
    ann24h: d.ann, ann3d: d3.ann, ann7d: d7.ann, fetchedAt: data?.fetchedAt ?? null,
  };
}

export function createSettledHistory(
  source: () => FundingArbPerpetualReader | null | undefined,
  now: () => number,
  stop: AbortSignal,
  options?: { onWake?: () => void },
) {
  let entries = new Map<string, Entry>();
  let jobs = new Map<string, Job>();
  let scheduledEntries = new Set<Entry>();
  let bgJobSet = new Set<Job>();
  let visibleAssetOrder = new Map<string, number>();
  let visibleLegOrder = new Map<string, number>();
  let visibleAt = 0;
  let preferredWindow: FundingArbWindow = '24h';
  let watchedAssets = new Set<string>();
  let watchedLegs = new Set<string>();
  let maturingLegs = new Set<string>();
  let heldContracts: ReadonlySet<string> | undefined;
  const archiveKeys = new Map<string, string>();
  let highYield: string[] = [];
  // 常规榜仍仅遍历最多 9 天记录，30 天详情按需读取同一次回包的完整记录。
  const fullRecords = new WeakMap<PerpetualFundingLeg, PerpetualFundingLeg>();
  let serial = 0;
  let polling = false;
  let nextPoll = 0;
  let lastPollAt = 0;

  function entryPhase(entry: Entry): 0 | 1 | 2 {
    const data = entry.data;
    if (!data) return 0;
    if (data.status === 'unsupported') return 2;
    if (data.status === 'error' || data.error) {
      if (!data.coverage) return 0;
      const span = data.coverage.to - data.coverage.from;
      return span < 4 * DAY ? 0 : span < 8 * DAY ? 1 : 2;
    }
    if (!data.coverage || data.status === 'pending') return 0;
    if (data.backfillComplete !== false) return 2;
    const span = data.coverage.to - data.coverage.from;
    if (span < 4 * DAY) return 0;
    if (span < 8 * DAY) return 1;
    return 2;
  }

  function jobPhase(job: Job): 0 | 1 | 2 {
    return Math.min(entryPhase(job.a), entryPhase(job.b)) as 0 | 1 | 2;
  }

  function entryHasError(entry: Entry): boolean {
    return Boolean(entry.batchError || entry.data?.status === 'error' || entry.data?.error || entry.data?.status === 'unsupported');
  }

  function jobSpan(job: Job): number {
    const span = (entry: Entry) => entry.data?.coverage ? entry.data.coverage.to - entry.data.coverage.from : -1;
    return Math.min(span(job.a), span(job.b));
  }

  function priorityOf(job: Job, ts: number): { tier: number; order: number } {
    const a = job.a.leg, b = job.b.leg;
    if (watchedLegs.has(legTag(a.assetKey, a.venue)) || watchedLegs.has(legTag(b.assetKey, b.venue))) {
      return { tier: 4, order: 0 };
    }
    if (watchedAssets.has(a.assetKey)) return { tier: 3, order: 0 };
    if (visibleAt > 0 && ts - visibleAt <= VISIBLE_TTL_MS) {
      const ordA = visibleLegOrder.get(legTag(a.assetKey, a.venue));
      const ordB = visibleLegOrder.get(legTag(b.assetKey, b.venue));
      if (ordA !== undefined || ordB !== undefined) {
        return { tier: 2, order: Math.min(ordA ?? Infinity, ordB ?? Infinity) };
      }
      const assetOrd = visibleAssetOrder.get(a.assetKey);
      if (assetOrd !== undefined) return { tier: 1, order: assetOrd };
    }
    return { tier: 0, order: Infinity };
  }

  function updateWatchlist(watchlist: readonly { assetKey: string; longVenue?: string; shortVenue?: string }[]) {
    watchedAssets = new Set(watchlist.map(row => row.assetKey));
    watchedLegs = new Set<string>();
    for (const row of watchlist) {
      if (row.longVenue) watchedLegs.add(legTag(row.assetKey, row.longVenue));
      if (row.shortVenue) watchedLegs.add(legTag(row.assetKey, row.shortVenue));
    }
  }

  // 调度提示只改变优先次序。持仓可包含非代表计价币、单所合约，直接用原始合约代码。
  function publishPriority(perp: FundingArbPerpetualReader, ts: number) {
    if (!perp.fundingPriority || !perp.running() || stop.aborted) return;
    const hints = new Map<string, number>(highYield.map(key => [key, 1]));
    const raise = (tags: Iterable<string>, priority: number) => {
      for (const tag of tags) {
        const key = archiveKeys.get(tag);
        if (key) hints.set(key, priority);
      }
    };
    if (visibleAt > 0 && ts - visibleAt <= VISIBLE_TTL_MS) raise(visibleLegOrder.keys(), 2);
    raise(maturingLegs, 3);
    raise(watchedLegs, 4);
    if (heldContracts) for (const key of heldContracts) hints.set(key, 5);
    perp.fundingPriority(hints);
  }

  function rebuildBgJobs(ts: number) {
    const perp = source();
    if (perp?.fundingArchive) return publishPriority(perp, ts);
    // 旧读取器没有独立归档，维持原有 500 腿共享缓存的工作集上限。
    const tracked = new Set<string>();
    for (const job of jobs.values()) {
      if (priorityOf(job, ts).tier >= 1) {
        tracked.add(job.a.key);
        tracked.add(job.b.key);
      }
    }
    const nextBg = new Set<Job>();
    // 掉榜组合到期前仍需获取真实结算。仅提升后台顺序，不扩容共享缓存。
    const maturing = new Set<Job>();
    if (maturingLegs.size) {
      for (const job of jobs.values()) {
        const { a, b } = job;
        if (maturingLegs.has(legTag(a.leg.assetKey, a.leg.venue))
          || maturingLegs.has(legTag(b.leg.assetKey, b.leg.venue))) maturing.add(job);
      }
    }
    const ranked = [...jobs.values()].sort((x, y) => Number(maturing.has(y)) - Number(maturing.has(x)) || y.score - x.score);
    for (const job of ranked) {
      if (priorityOf(job, ts).tier >= 1) continue;
      let added = 0;
      if (!tracked.has(job.a.key)) added++;
      if (!tracked.has(job.b.key)) added++;
      if (tracked.size + added > MAX_TRACKED_LEGS) continue;
      tracked.add(job.a.key);
      tracked.add(job.b.key);
      nextBg.add(job);
    }
    bgJobSet = nextBg;
  }

  function promoteAndWake(ts: number) {
    let wakeNeeded = false;
    for (const job of jobs.values()) {
      const { tier } = priorityOf(job, ts);
      if (tier < 1) continue;
      if (job.isolate || entryHasError(job.a) || entryHasError(job.b)) continue;
      const phase = jobPhase(job);
      const urgent = preferredWindow === '7d' ? phase <= 1 : phase === 0;
      if (!urgent) continue;
      // 曾因后台超时推后的组合一旦进入自选或当前屏，立即解除冷却参与优先调度。
      if (job.pendingSince === undefined && job.due > ts) {
        job.due = 0;
      }
      if (job.due <= ts) wakeNeeded = true;
    }
    if (wakeNeeded) {
      const target = lastPollAt > 0 ? lastPollAt + MIN_WAKE_GAP_MS : 0;
      if (nextPoll > target) {
        nextPoll = target;
        options?.onWake?.();
      }
    }
  }

  // 每轮仅保留仍在线的代表合约。合约换代或结算周期改变后，旧的在途读取不得写入新条目。
  function sync(snapshot: FundingArbMarketSnapshot, watchlist: readonly { assetKey: string; longVenue?: string; shortVenue?: string }[]) {
    updateWatchlist(watchlist);
    const archive = source()?.fundingArchive;
    archiveKeys.clear();
    const ranked: { key: string; score: number }[] = [];
    const current = new Map<string, Entry>();
    const work = new Map<string, Job>();
    const nextScheduled = new Set<Entry>();
    for (const legs of snapshot.byAsset.values()) {
      if (!archive && legs.length < 2) continue;
      const supportedLegs = legs.filter(leg => supported(leg) && leg.monitorBase && leg.historyIdentity !== null);
      let minOpenAnn = Infinity, maxOpenAnn = -Infinity;
      let minAnyAnn = Infinity, maxAnyAnn = -Infinity;
      for (const leg of supportedLegs) {
        if (leg.annualized < minAnyAnn) minAnyAnn = leg.annualized;
        if (leg.annualized > maxAnyAnn) maxAnyAnn = leg.annualized;
        if (leg.marketStatus !== 'closed') {
          if (leg.annualized < minOpenAnn) minOpenAnn = leg.annualized;
          if (leg.annualized > maxOpenAnn) maxOpenAnn = leg.annualized;
        }
      }
      const legScore = (leg: FundingArbVenueLeg) => {
        const open = leg.marketStatus !== 'closed';
        const hi = open && Number.isFinite(maxOpenAnn) ? maxOpenAnn : maxAnyAnn;
        const lo = open && Number.isFinite(minOpenAnn) ? minOpenAnn : minAnyAnn;
        const gap = Math.max(Math.abs(hi - leg.annualized), Math.abs(leg.annualized - lo));
        return (open ? OPEN_LEG_BONUS : 0) + (Number.isFinite(gap) ? gap : 0);
      };
      const groups = new Map<string, Entry[]>();
      for (const leg of supportedLegs) {
        const key = keyOf(leg);
        if (archive) {
          // 不依赖同 base 的辅助腿、批量登记或活跃缓存。所有代表腿都直接可读。
          current.set(key, { key, leg, serial: 0 });
          archiveKeys.set(legTag(leg.assetKey, leg.venue), key);
          const score = legScore(leg);
          if (score > OPEN_LEG_BONUS) ranked.push({ key, score });
          continue;
        }
        const old = entries.get(key);
        const entry = old && old.leg.assetKey === leg.assetKey && old.leg.monitorBase === leg.monitorBase
          && old.leg.quoteCurrency === leg.quoteCurrency && old.leg.historyIdentity === leg.historyIdentity
          && old.leg.listedAt === leg.listedAt && sameSchedule(old.leg, leg)
          ? old : { key, leg, serial: 0 };
        entry.leg = leg;
        current.set(key, entry);
        const group = groups.get(leg.monitorBase!) ?? [];
        group.push(entry);
        groups.set(leg.monitorBase!, group);
      }
      // 固定场所序后再做最少配对，保证同一批合约配对键稳定，C(n, 2) 方向组合在本地复用这些腿。
      for (const group of groups.values()) {
        if (group.length < 2) continue;
        group.sort((x, y) => (VENUE_ORDER_MAP.get(x.leg.venue) ?? 99) - (VENUE_ORDER_MAP.get(y.leg.venue) ?? 99) || (x.key < y.key ? -1 : x.key > y.key ? 1 : 0));
        for (let i = 0; i < group.length; i += 2) {
          const a = group[i]!, b = group[i + 1] ?? group[0]!;
          const key = a.key + '\0' + b.key;
          const score = Math.max(legScore(a.leg), legScore(b.leg));
          const old = jobs.get(key);
          const job = old?.a === a && old.b === b ? old : { a, b, checked: 0, due: 0, score };
          job.score = score;
          work.set(key, job);
          nextScheduled.add(a);
          nextScheduled.add(b);
        }
      }
    }
    entries = current;
    let nextDataCount = 0;
    for (const entry of entries.values()) if (entry.data !== undefined) nextDataCount++;
    entriesWithData = nextDataCount;
    highYield = ranked.sort((a, b) => b.score - a.score).slice(0, MAX_TRACKED_LEGS).map(item => item.key);
    jobs = work;
    scheduledEntries = nextScheduled;
    rebuildBgJobs(now());
  }

  // 计算一次后按两腿数据对象复用，换新任一腿即失效。读取时仍要检查两侧中较早的时效截止点。
  const totals = new WeakMap<PerpetualFundingLeg, WeakMap<PerpetualFundingLeg, Map<number, FundingWindowTotal>>>();
  const stabilities = new WeakMap<PerpetualFundingLeg, WeakMap<PerpetualFundingLeg, Map<number, FundingArbPairStability | null>>>();

  function total(a: PerpetualFundingLeg | undefined, b: PerpetualFundingLeg | undefined, hours: FundingArbHours | 720, ts: number, through?: number) {
    if (!a || !b || a.status !== 'ready' || b.status !== 'ready' || !a.coverage || !b.coverage
      || a.coverage.to > ts + 5_000 || b.coverage.to > ts + 5_000) return;
    // 通用窗口检查识别两次结算之间的缺口。共同截止点已到而末笔仍未发布时也要等待。
    const end = Math.min(a.coverage.to, b.coverage.to);
    if (through !== undefined && through < end) {
      if (missingTail(a, through) || missingTail(b, through)) return;
      // 只收窄统计范围，保留原始回补的有效期限。非标准截止的比较不写入常规窗口缓存。
      const clipped = { ...a, coverage: { from: a.coverage.from, to: through }, freshUntil: fundingFreshUntil(a, b) };
      return fundingWindowTotal(clipped, b, hours, ts);
    }
    let shorts = totals.get(a);
    if (!shorts) totals.set(a, shorts = new WeakMap());
    let windows = shorts.get(b);
    if (!windows) shorts.set(b, windows = new Map());
    let result = windows.get(hours);
    if (!result) {
      if (missingTail(a, end) || missingTail(b, end)) return;
      result = fundingWindowTotal(a, b, hours, ts);
      windows.set(hours, result);
    }
    return fundingTotalIsFresh(result, ts) ? result : undefined;
  }

  function settledStability(
    a: PerpetualFundingLeg,
    b: PerpetualFundingLeg,
    hours: FundingArbHours,
    end: number,
  ): FundingArbPairStability | null {
    let shorts = stabilities.get(a);
    if (!shorts) stabilities.set(a, shorts = new WeakMap());
    let windows = shorts.get(b);
    if (!windows) shorts.set(b, windows = new Map());
    if (windows.has(hours)) return windows.get(hours)!;
    const computed = computeSettledPairStability(a, b, hours, end);
    windows.set(hours, computed);
    return computed;
  }

  function readData(perp: FundingArbPerpetualReader, entry: Entry, full = false) {
    if (!perp.fundingArchive) return entry.data;
    const { leg, key } = entry;
    if (!leg.historyIdentity) return;
    const data = perp.fundingArchive(key, full);
    // 一侧新学到上市日时，等待另一侧跟进，不能沿用同名旧约或未知代次。
    if (data && matches(leg, data) && (leg.listedAt ?? null) === (data.listedAt ?? null)) return data;
  }

  function records(leg: FundingArbVenueLeg, ts: number): PerpetualFundingLeg | undefined {
    const entry = entries.get(keyOf(leg)), perp = source();
    if (stop.aborted || !entry || !sameLeg(entry.leg, leg) || entry.batchError || !perp?.running()) return;
    const data = readData(perp, entry, true);
    if (!data?.coverage
      || data.status !== 'ready' || data.error || !matches(leg, data) || !isFresh(data, ts)
      || !data.records.length) return;
    return fullRecords.get(data) ?? data;
  }

  function trend(long: FundingArbVenueLeg, short: FundingArbVenueLeg, ts: number) {
    const result: Record<6 | 24 | 72 | 168 | 720, number | null> = { 6: null, 24: null, 72: null, 168: null, 720: null };
    const a = records(long, ts), b = records(short, ts);
    if (!a?.coverage || !b?.coverage) return result;
    const end = Math.min(ts, a.coverage.to, b.coverage.to);
    for (const hours of [24, 72, 168, 720] as const) result[hours] = annualized(total(a, b, hours, ts, end));
    result[6] = trend6h(a, b, end);
    return result;
  }

  let dataRev = 0;
  let entriesWithData = 0;
  const setEntryData = (entry: Entry, next: PerpetualFundingLeg | undefined) => {
    const had = entry.data !== undefined;
    const has = next !== undefined;
    if (had !== has) entriesWithData += has ? 1 : -1;
    entry.data = next;
    dataRev++;
  };

  function hasAnyData(): boolean {
    const perp = source();
    if (stop.aborted || !perp?.running()) return false;
    return Boolean(perp.fundingArchive) || entriesWithData > 0;
  }

  function earliestExpiryAt(ts: number): number {
    const perp = source();
    if (stop.aborted || !perp?.running()) return Infinity;
    if (!perp.fundingArchive && entriesWithData <= 0) return Infinity;
    let until = Infinity;
    const bound = (edge: number) => { if (edge >= ts && edge < until) until = edge; };
    for (const entry of entries.values()) {
      const data = readData(perp, entry);
      if (!data?.coverage) continue;
      if (data.coverage.to > ts + 5_000) {
        bound(data.coverage.to - 5_001);
        continue;
      }
      const freshLimit = data.freshUntil ?? (data.coverage.to + PERPETUAL_FUNDING_REFRESH_MS);
      if (freshLimit >= ts) bound(freshLimit);
    }
    return until;
  }

  function lookup(ts: number): PairSettledLookup {
    const perp = source();
    if (stop.aborted || !perp?.running()) return () => null;
    if (!perp.fundingArchive && entriesWithData <= 0) return () => null;
    // 一轮排序按 leg 对象引用只查每腿一次，避免 C(n,2) 重复拼接 key 与校验 sameLeg。
    // 24h/3d/7d 走 7d 裁剪记录；30d 走完整 32d 归档记录（经 fullRecords 还原）。
    const seenShort = new Map<Entry, PerpetualFundingLeg | undefined>();
    const seenFull = new Map<Entry, PerpetualFundingLeg | undefined>();
    const legShort = new Map<FundingArbVenueLeg, PerpetualFundingLeg | undefined>();
    const legFull = new Map<FundingArbVenueLeg, PerpetualFundingLeg | undefined>();
    const read = (entry: Entry, full: boolean) => {
      const cache = full ? seenFull : seenShort;
      if (!cache.has(entry)) {
        const raw = readData(perp, entry, full);
        cache.set(entry, full && raw ? (fullRecords.get(raw) ?? raw) : raw);
      }
      return cache.get(entry);
    };
    const readLeg = (leg: FundingArbVenueLeg, full: boolean): PerpetualFundingLeg | undefined => {
      const cache = full ? legFull : legShort;
      if (cache.has(leg)) return cache.get(leg);
      const entry = entries.get(keyOf(leg));
      const data = entry && sameLeg(entry.leg, leg) ? read(entry, full) : undefined;
      cache.set(leg, data);
      return data;
    };
    return (long, short, window, through) => {
      const full = window === '30d';
      const da = readLeg(long, full), db = readLeg(short, full);
      if (!da || !db) return null;
      const hours = FUNDING_ARB_WINDOW_RULES[window].hours;
      const t = total(da, db, hours, ts, through);
      const ann = annualized(t);
      if (ann === null || t?.asOf == null) return null;
      const longAnn = round6(t.longPercent! / 100 * 8760 / hours);
      const shortAnn = round6(t.shortPercent! / 100 * 8760 / hours);
      if (through !== undefined) return { ann, asOf: t.asOf, longAnn, shortAnn };
      return {
        ann, longAnn, shortAnn,
        asOf: t.asOf,
        stability: settledStability(da, db, hours, t.asOf),
      };
    };
  }

  function status(ts: number): PairSettledStatusLookup {
    const perp = source();
    const running = !stop.aborted && Boolean(perp?.running());
    const legEntry = new Map<FundingArbVenueLeg, Entry | null>();
    const legDataShort = new Map<Entry, PerpetualFundingLeg | undefined>();
    const legDataFull = new Map<Entry, PerpetualFundingLeg | undefined>();
    const resolveEntry = (leg: FundingArbVenueLeg): Entry | null => {
      if (legEntry.has(leg)) return legEntry.get(leg)!;
      const e = entries.get(keyOf(leg));
      const matched = e && sameLeg(e.leg, leg) ? e : null;
      legEntry.set(leg, matched);
      return matched;
    };
    const resolveData = (entry: Entry, full: boolean): PerpetualFundingLeg | undefined => {
      const cache = full ? legDataFull : legDataShort;
      if (!cache.has(entry)) {
        const raw = readData(perp!, entry, full);
        cache.set(entry, full && raw ? (fullRecords.get(raw) ?? raw) : raw);
      }
      return cache.get(entry);
    };
    return (long, short, window) => {
      if (!supported(long) || !supported(short) || long.historyIdentity === null || short.historyIdentity === null) {
        return 'unsupported';
      }
      if (!running || !perp) return 'unavailable';
      const a = resolveEntry(long), b = resolveEntry(short);
      if (!a || !b) return 'unavailable';
      const full = window === '30d';
      const da = resolveData(a, full), db = resolveData(b, full);
      if (!perp?.fundingHistory && (!da || !db)) return 'unavailable';
      if (da?.status === 'unsupported' || db?.status === 'unsupported') return 'unsupported';
      if (a.batchError || b.batchError || da?.status === 'error' || db?.status === 'error' || da?.error || db?.error) {
        return 'error';
      }
      if ((!da && !scheduledEntries.has(a)) || (!db && !scheduledEntries.has(b))) {
        return 'unavailable';
      }
      if (!da || !db || !da.coverage || !db.coverage || da.status === 'pending' || db.status === 'pending') {
        return 'pending';
      }
      if (da.coverage.to > ts + 5_000 || db.coverage.to > ts + 5_000) return 'stale';
      if (!isFresh(da, ts) || !isFresh(db, ts)) return 'stale';
      const end = Math.min(da.coverage.to, db.coverage.to);
      if (missingTail(da, end) || missingTail(db, end)) return 'partial';
      const hours = FUNDING_ARB_WINDOW_RULES[window].hours;
      const t = total(da, db, hours, ts);
      if (t) return t.status;
      return fundingWindowTotal(da, db, hours, ts).status;
    };
  }

  async function readBatch(perp: FundingArbPerpetualReader, batch: Pick<Job, 'a' | 'b'>[], signal?: AbortSignal) {
    const id = ++serial;
    const requested = new Set(batch.flatMap(job => [job.a, job.b]));
    for (const entry of requested) entry.serial = id;
    const pairs = batch.map(({ a, b }) => ({ base: a.leg.monitorBase, longKey: a.key, shortKey: b.key }));
    // fundingHistory 仅登记合约并返回本地缓存，绝不等待实际交易所回补。
    const life = anySignal([stop, signal], 2_000);
    const report = await untilAborted(perp.fundingHistory!({ pairs }), life).catch(error => {
      if (!signal?.aborted) {
        // 多对整批 400 进入逐对隔离时保留未过期的既有健康缓存，避免同批正常组合闪回 pending。
        const isBatch400 = (error as { status?: number })?.status === 400 && batch.length > 1;
        if (!isBatch400) {
          for (const entry of requested) if (entry.serial === id) setEntryData(entry, undefined);
        }
      }
      throw error;
    });
    if (stop.aborted || !perp.running()) return;
    for (const entry of requested) {
      if (entry.serial !== id || entries.get(entry.key) !== entry) continue;
      entry.batchError = false;
      const data = report.legs[entry.key];
      entry.directUntil = undefined;
      if (!data || !matches(entry.leg, data)) {
        setEntryData(entry, undefined);
        continue;
      }
      const old = entry.data;
      if (old && old.cacheUpdatedAt && old.cacheUpdatedAt === data.cacheUpdatedAt && old.status === data.status
        && old.freshUntil === data.freshUntil && old.listedAt === data.listedAt && old.error === data.error
        && old.coverage?.from === data.coverage?.from && old.coverage?.to === data.coverage?.to
        && old.schedule?.anchor === data.schedule?.anchor && old.schedule?.interval === data.schedule?.interval) continue;
      // 共享服务已将完整记录限制在 32 天内，9 天足够常规 7 天窗口和周期识别。
      const from = (data.coverage?.to ?? 0) - 9 * DAY;
      const snapshot = { ...data, records: data.records.map(r => ({ ...r })) };
      const trimmed = { ...snapshot, records: snapshot.records.filter(r => r.time >= from) };
      setEntryData(entry, trimmed);
      fullRecords.set(trimmed, snapshot);
    }
  }

  function planNext(job: Job, ts: number) {
    const next = (entry: Entry) => {
      const data = entry.data;
      if (data?.status === 'unsupported') return ts + 3_600_000;
      if (!data || data.status === 'error' || data.error) return ts + 60_000;
      if (!data.coverage || data.status === 'pending' || (data.backfillComplete === false
        && data.coverage.to - data.coverage.from < 8 * DAY)) return 0;
      const due = Math.min(data.nextRefreshAt ?? ts + PERPETUAL_FUNDING_REFRESH_MS, data.freshUntil ?? Infinity);
      return due <= ts ? 0 : due;
    };
    const due = Math.min(next(job.a), next(job.b));
    const span = jobSpan(job);
    if (!due) {
      // 只要覆盖跨度在推进，就重置等待起点，避免正常分段回补误触发 180s 超时。
      if (job.pendingSince === undefined || (job.lastSpan !== undefined && span > job.lastSpan)) {
        job.pendingSince = ts;
      }
      job.lastSpan = span;
      if (ts - job.pendingSince < 180_000) {
        job.due = ts + SETTLED_POLL_MS;
      } else {
        job.pendingSince = undefined;
        job.due = ts + 60_000;
      }
    } else {
      job.pendingSince = undefined;
      job.lastSpan = span;
      job.due = due;
    }
  }

  // 自选与当前可见页无条件优先插队，不被后台配额阻塞；后台轮转严格控制在 MAX_TRACKED_LEGS 与 MAX_BG_ACTIVE 以内。
  async function poll() {
    const ts = now();
    if (polling || stop.aborted || ts < nextPoll) return;
    const perp = source();
    if (!perp?.running() || perp.fundingArchive || !perp.fundingHistory) return;
    if (visibleAt > 0 && ts - visibleAt > VISIBLE_TTL_MS) {
      visibleAssetOrder.clear();
      visibleLegOrder.clear();
      visibleAt = 0;
      rebuildBgJobs(ts);
    }

    const prioDue: { job: Job; tier: number; order: number; phase: 0 | 1 | 2 }[] = [];
    const bgPending: Job[] = [];
    const bgFresh: Job[] = [];
    const isolated: Job[] = [];
    let bgActive = 0;

    for (const job of jobs.values()) {
      const { tier, order } = priorityOf(job, ts);
      const phase = jobPhase(job);
      if (tier === 0) {
        if (job.pendingSince !== undefined && phase === 0) bgActive++;
        if (!bgJobSet.has(job) && !job.isolate) continue;
      }
      if (job.due > ts) continue;
      if (job.isolate) {
        isolated.push(job);
      } else if (tier >= 1) {
        prioDue.push({ job, tier, order, phase });
      } else if (job.pendingSince !== undefined) {
        bgPending.push(job);
      } else {
        bgFresh.push(job);
      }
    }

    prioDue.sort((x, y) => {
      const xUrgent = preferredWindow === '7d' ? (x.phase <= 1 ? 0 : 1) : (x.phase === 0 ? 0 : 1);
      const yUrgent = preferredWindow === '7d' ? (y.phase <= 1 ? 0 : 1) : (y.phase === 0 ? 0 : 1);
      if (xUrgent !== yUrgent) return xUrgent - yUrgent;
      if (x.tier !== y.tier) return y.tier - x.tier;
      if (x.order !== y.order) return x.order - y.order;
      if (x.phase !== y.phase) return x.phase - y.phase;
      return x.job.checked - y.job.checked;
    });

    const batch: Job[] = prioDue.slice(0, BATCH_SIZE).map(item => item.job);
    const chosen = new Set(batch);
    const remBatch = BATCH_SIZE - batch.length;

    if (remBatch > 0) {
      bgPending.sort((a, b) => jobPhase(a) - jobPhase(b) || a.checked - b.checked);
      const pendingCap = bgFresh.length && bgActive < MAX_BG_ACTIVE ? Math.min(remBatch, 20) : remBatch;
      let addedPending = 0;
      for (const job of bgPending) {
        if (batch.length >= BATCH_SIZE || addedPending >= pendingCap) break;
        if (chosen.has(job)) continue;
        chosen.add(job);
        batch.push(job);
        addedPending++;
      }
      if (batch.length < BATCH_SIZE && bgFresh.length > 0) {
        bgFresh.sort((a, b) => {
          const ap = jobPhase(a), bp = jobPhase(b);
          if (ap !== bp) return ap - bp;
          if (a.checked !== b.checked) return a.checked - b.checked;
          return b.score - a.score;
        });
        let newBgBudget = Math.max(0, MAX_BG_ACTIVE - bgActive);
        for (const job of bgFresh) {
          if (batch.length >= BATCH_SIZE) break;
          if (chosen.has(job)) continue;
          if (jobPhase(job) === 0) {
            if (newBgBudget <= 0) continue;
            newBgBudget--;
          }
          chosen.add(job);
          batch.push(job);
        }
      }
    }

    if (!batch.length && !isolated.length) return;
    polling = true;
    lastPollAt = ts;
    nextPoll = ts + SETTLED_POLL_MS;
    async function refresh(group: Job[], reader: FundingArbPerpetualReader) {
      if (!group.length || stop.aborted) return;
      try {
        await readBatch(reader, group);
        for (const job of group) {
          job.checked = ts;
          job.isolate = false;
          planNext(job, ts);
        }
      } catch (error) {
        // 任一合约过期会使整批校验返回 400。后续每轮额外单查一对，避免长期拖累同批合约；
        // 单对仍失败或非 400 错误时标记 batchError，避免列表永久显示“回补中”。
        const is400 = (error as { status?: number })?.status === 400;
        const markError = !is400 || group.length === 1;
        for (const job of group) {
          job.checked = ts;
          job.pendingSince = undefined;
          job.isolate = is400;
          if (markError) {
            job.a.batchError = true;
            job.b.batchError = true;
          }
          job.due = ts + (job.isolate && group.length > 1 ? SETTLED_POLL_MS : 60_000);
        }
      }
    }
    try {
      await refresh(batch, perp);
      await refresh(isolated.sort((a, b) => a.checked - b.checked).slice(0, 1), perp);
    } finally {
      polling = false;
    }
  }

  // 仅详情页在没有同 base 辅助腿或没有批量读取器时才直接查询单腿。
  async function direct(perp: FundingArbPerpetualReader, entry: Entry, signal?: AbortSignal) {
    const ts = now();
    if ((entry.directUntil ?? 0) > ts) return;
    const id = entry.serial = ++serial;
    const leg = entry.leg;
    const combined = anySignal([stop, signal], 8_000);
    const from = ts - 8 * DAY, mid = ts - 4 * DAY;
    const read = (start: number, end: number) => perp.legFunding!(leg.venue, leg.contractSymbol,
      { from: start, to: end }, combined, leg.historyIdentity ?? undefined, leg.listedAt);
    let result;
    try {
      if (!perp.legFunding) throw Object.assign(Error(), { code: 'UNSUPPORTED' });
      result = await untilAborted(Promise.all([read(from, mid), read(mid + 1, ts)]), combined);
    } catch (error) {
      if (stop.aborted || signal?.aborted || entry.serial !== id || entries.get(entry.key) !== entry) return;
      const unsupported = (error as { code?: string })?.code === 'UNSUPPORTED';
      entry.directUntil = ts + (unsupported ? PERPETUAL_FUNDING_REFRESH_MS : 60_000);
      setEntryData(entry, {
        key: entry.key, exchange: leg.venue, symbol: leg.contractSymbol, identity: leg.historyIdentity ?? entry.key,
        status: unsupported ? 'unsupported' : 'error', coverage: null, records: [], fetchedAt: null,
        error: unsupported ? '该合约暂不支持单腿已结算查询' : '单腿已结算历史读取失败，稍后重试',
      });
      return;
    }
    const [older, newer] = result;
    if (combined.aborted || !perp.running() || entry.serial !== id || entries.get(entry.key) !== entry) return;
    const records = [...older, ...newer].filter(r => r.time >= (leg.listedAt ?? 0)).sort((a, b) => a.time - b.time);
    entry.batchError = false;
    entry.directUntil = ts + PERPETUAL_FUNDING_REFRESH_MS;
    setEntryData(entry, {
      key: entry.key, exchange: leg.venue, symbol: leg.contractSymbol, identity: leg.historyIdentity ?? entry.key,
      listedAt: leg.listedAt, coverage: { from: Math.max(from, leg.listedAt ?? 0), to: ts }, records,
      schedule: settlementSchedule(records, leg.intervalHours, (leg.nextFundingAt ?? 0) > ts ? leg.nextFundingAt : null),
      status: 'ready', error: '', fetchedAt: ts, freshUntil: entry.directUntil,
    });
  }

  async function detail(
    long: FundingArbVenueLeg,
    short: FundingArbVenueLeg,
    signal?: AbortSignal,
    options?: { noFetch?: boolean },
  ): Promise<FundingArbSettledSummaryView> {
    const perp = source();
    const a = entries.get(keyOf(long)), b = entries.get(keyOf(short));
    let failed = false;
    if (!options?.noFetch && perp?.running() && !perp.fundingArchive && !stop.aborted) {
      const batch: Pick<Job, 'a' | 'b'>[] = [];
      const singles: Entry[] = [];
      for (const entry of [a, b]) {
        if (!entry || batch.some(pair => pair.b === entry)) continue;
        const helper = [a, b].find(other => other && other !== entry && other.leg.monitorBase === entry.leg.monitorBase)
          ?? [...entries.values()].find(other => other !== entry && other.leg.assetKey === entry.leg.assetKey && other.leg.monitorBase === entry.leg.monitorBase);
        if (helper && perp.fundingHistory) batch.push({ a: entry, b: helper });
        else singles.push(entry);
      }
      const reads = singles.map(entry => direct(perp, entry, signal));
      if (batch.length) reads.push(readBatch(perp, batch, signal));
      const results = await Promise.allSettled(reads);
      failed = results.some(result => result.status === 'rejected');
    }
    const ts = now();
    const running = !!perp?.running() && !stop.aborted;
    const left = running && perp && a && sameLeg(a.leg, long) ? readData(perp, a) : undefined;
    const right = running && perp && b && sameLeg(b.leg, short) ? readData(perp, b) : undefined;
    // 异常腿可能保留很早的 coverage，不能据此截掉另一腿最近的有效结算。
    const end = left?.status === 'ready' && right?.status === 'ready' && left.coverage && right.coverage
      && isFresh(left, ts) && isFresh(right, ts) ? Math.min(left.coverage.to, right.coverage.to) : null;
    const longView = legView(long, left, end ?? left?.coverage?.to ?? ts, running, ts);
    const shortView = legView(short, right, end ?? right?.coverage?.to ?? ts, running, ts);
    const d = total(left, right, 24, ts), d3 = total(left, right, 72, ts), d7 = total(left, right, 168, ts);
    const views = [longView, shortView];
    let status: FundingArbSettledSummaryView['status'] = 'ready';
    let note = '按双腿共同截止时间累计实际结算费率，净收益为空腿减多腿。';
    if (!running) {
      status = 'unavailable';
      note = '行情监控永续采集未运行，暂无法核验交易所已结算资金费。';
    } else if (failed || views.some(v => v.status === 'error')) {
      status = 'partial';
      note = '已结算历史读取失败，仅保留可用数据。';
    } else if (views.some(v => v.status === 'unsupported')) {
      status = views.every(v => v.status === 'unsupported') ? 'unsupported' : 'partial';
      note = '部分场所暂不支持已结算历史，组合均值参考本地采样。';
    } else if (views.some(v => v.status === 'pending')) {
      status = 'pending';
      note = '交易所已结算历史正在后台回补。';
    } else if ([d, d3, d7].some(t => t?.status !== 'ready')) {
      status = 'partial';
      note = '仅对覆盖完整、无缺口且未过期的窗口计算净年化。';
    }
    return {
      status, note, long: longView, short: shortView,
      net24hPct: d?.netPercent ?? null, net3dPct: d3?.netPercent ?? null, net7dPct: d7?.netPercent ?? null,
      netAnn24h: annualized(d), netAnn3d: annualized(d3), netAnn7d: annualized(d7),
    };
  }

  return {
    sync, poll, lookup, status, detail, records, trend,
    revision: () => dataRev,
    hasAnyData,
    earliestExpiryAt,
    setPositions(keys: ReadonlySet<string> | undefined) { heldContracts = keys; },
    setTracking(targets: readonly { assetKey: string; longVenue: string; shortVenue: string }[]) {
      maturingLegs = new Set(targets.flatMap(t => [legTag(t.assetKey, t.longVenue), legTag(t.assetKey, t.shortVenue)]));
    },
    setWatchlist(watchlist: readonly { assetKey: string; longVenue?: string; shortVenue?: string }[]) {
      const ts = now();
      updateWatchlist(watchlist);
      rebuildBgJobs(ts);
      promoteAndWake(ts);
    },
    prioritize(rows: readonly { assetKey: string; longVenue?: string; shortVenue?: string }[], window: FundingArbWindow = '24h') {
      const ts = now();
      visibleAssetOrder = new Map<string, number>();
      visibleLegOrder = new Map<string, number>();
      for (let i = 0; i < rows.length; i++) {
        const row = rows[i]!;
        if (!visibleAssetOrder.has(row.assetKey)) visibleAssetOrder.set(row.assetKey, i);
        if (row.longVenue) {
          const tag = legTag(row.assetKey, row.longVenue);
          if (!visibleLegOrder.has(tag)) visibleLegOrder.set(tag, i);
        }
        if (row.shortVenue) {
          const tag = legTag(row.assetKey, row.shortVenue);
          if (!visibleLegOrder.has(tag)) visibleLegOrder.set(tag, i);
        }
      }
      visibleAt = rows.length > 0 ? ts : 0;
      preferredWindow = window;
      rebuildBgJobs(ts);
      promoteAndWake(ts);
    },
    nextPollDelay(ts: number) {
      return nextPoll <= ts ? SETTLED_POLL_MS : Math.min(SETTLED_POLL_MS, nextPoll - ts);
    },
  };
}
