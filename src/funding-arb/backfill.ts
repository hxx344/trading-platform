import type { FundingArchiveProgress, PerpetualFundingProgress } from '../vendor/perpetual-funding-history-service.mjs';
import {
  fundingTotalIsFresh, fundingWindowTotal, PERPETUAL_FUNDING_LOOKBACK_MS, type PerpetualFundingLeg,
} from '../vendor/perpetual-funding-history.ts';
import { matchesSettledLeg, missingSettlementTail } from './settled.ts';
import {
  FUNDING_ARB_CORE_VENUES, SHORT_REASONS, VENUE_META_MAP, isCoreFundingArbVenueId,
  type FundingArbBackfill, type FundingArbBackfillVenue,
  type FundingArbMarketSnapshot, type FundingArbVenueId, type FundingArbVenueLeg,
} from './types.ts';

// 历史服务每次接受新记录都会替换数组。复用相同记录和周期下的缺口检查，
// 每轮仍核对身份、上市时间、读取状态和时效。只缓存布尔值，不持有旧行情。
const windows = new WeakMap<PerpetualFundingLeg['records'], { version: string; ready: boolean }>();

function coversMonth(data: PerpetualFundingLeg, listedAt: number, now: number) {
  const range = data.coverage;
  if (!range || data.status !== 'ready' || data.error || !data.records.length
    || Math.max(range.from, listedAt) > range.to - 720 * 3_600_000
    || !fundingTotalIsFresh({ asOf: range.to, freshUntil: data.freshUntil }, now)) return false;
  const version = `${range.from}/${range.to}/${data.schedule?.interval}/${data.schedule?.anchor}`;
  const cached = windows.get(data.records);
  if (cached?.version === version) return cached.ready;
  const ready = !missingSettlementTail(data, range.to) && fundingWindowTotal(data, data, 720, now).status === 'ready';
  windows.set(data.records, { version, ready });
  return ready;
}

type Row = Required<FundingArbBackfillVenue>;

function emptyRow(id: FundingArbVenueId): Row {
  return {
    id, market: 0, queued: 0, scanned: 0, covered30d: 0, scannedWithout30d: 0, failed: 0, unsupported: 0,
    active: 0, waiting: 0, unavailable: 0, archived: 0, limited: 0, gaps: 0, records: 0,
    recheck: 0, shortReasons: { new: 0, limit: 0, missing: 0, stale: 0, unknown: 0 },
    etaCount: 0, archiveEtaCount: 0, recentBlocked: 0, archiveBlocked: 0,
    progress: null, etaMs: null, archiveEtaMs: null, status: 'unqueued',
  };
}

// 兼容未挂载永久归档的行情服务，始终以全市场为分母，未登记合约的工作量也进入估算。
function legacyTask(leg: FundingArbVenueLeg, data: PerpetualFundingLeg | undefined, now: number): FundingArchiveProgress {
  if (data && !matchesSettledLeg(leg, data)) data = undefined;
  const listedAt = data?.listedAt ?? leg.listedAt ?? 0;
  const range = data?.coverage;
  const reset = !range || range.to < Math.max(listedAt, now - PERPETUAL_FUNDING_LOOKBACK_MS);
  const end = reset ? now : range.to;
  const target = Math.max(listedAt, end - PERPETUAL_FUNDING_LOOKBACK_MS);
  const remaining = Math.max(reset ? 1 : 0, (reset ? end : range.from) - target);
  return {
    exchange: leg.venue, remaining,
    state: !data ? 'pending' : data.status === 'unsupported' ? 'unsupported'
      : data.status === 'error' || data.error ? 'error' : remaining ? 'waiting' : 'idle',
    covered30d: !!data && coversMonth(data, listedAt, now),
    boundary: null, gap: false, deepRemaining: null, records: 0,
  };
}

function eta(span: number, speed: number | null | undefined) {
  if (!speed || speed <= 0 || !Number.isFinite(speed) || span <= 0) return null;
  const ms = Math.ceil(span / speed);
  return Number.isSafeInteger(ms) ? ms : null;
}

function finish(row: Row, source: PerpetualFundingProgress | null | undefined, stale: boolean,
  blocked?: 'cooldown' | 'stalled'): FundingArbBackfillVenue {
  const target = row.market - row.unsupported;
  const recentOpen = row.scanned + row.recentBlocked < target;
  const archiveOpen = row.archived + row.archiveBlocked < target;
  if (!target) row.status = row.market ? 'unsupported' : 'offline';
  else if (!source || row.unavailable === target) row.status = 'unavailable';
  else if (stale) row.status = 'stale';
  // 追溯可以与近期回补并行，某个通道退避不等于已停止整个市场。
  else if (source.archive && recentOpen) row.status = row.etaMs || row.active ? 'running' : row.archiveEtaMs ? 'archiving' : 'measuring';
  else if (source.archive && archiveOpen) row.status = 'archiving';
  else if (source.archive && row.archived === target && row.failed < target && !blocked) row.status = 'incremental';
  else if (blocked) row.status = blocked;
  else if (row.failed) row.status = 'retry';
  else if (row.unavailable) row.status = 'unavailable';
  else if (source.archive) row.status = 'stalled'; // 如仅剩正常空窗复查，无可推进的区间。
  else if (row.scanned === target) row.status = 'scanned';
  else if (row.etaMs || row.active) row.status = 'running';
  else if (row.queued) row.status = 'measuring';
  if (target && source) row.progress = row.scanned / target;
  if (!source?.archive) return { ...row, archived: undefined, records: undefined };
  return row;
}

function venueProgress(id: FundingArbVenueId, tasks: FundingArchiveProgress[], source: PerpetualFundingProgress,
  now: number, stale: boolean): FundingArbBackfillVenue {
  const row = emptyRow(id);
  row.market = tasks.length;
  const timing = source.venues.get(id);
  const stopped = timing && timing.cooldownUntil > now ? 'cooldown' : timing?.stalled ? 'stalled' : undefined;
  let recent = 0, deep = 0, recentCount = 0, deepCount = 0;
  for (const task of tasks) {
    const { state, remaining, boundary, deepRemaining } = task;
    if (state === 'unsupported') { row.unsupported++; continue; }
    if (source.archive || state !== 'pending') row.queued++;
    const failed = task.failed ?? state === 'error';
    if (failed) row.failed++;
    if (task.recheck) row.recheck++;
    if (state === 'unavailable') row.unavailable++;
    if (state === 'active') row.active++;
    if (state === 'pending' || state === 'waiting') row.waiting++;
    const blocked = !!stopped || state === 'unavailable';
    const recentBlocked = blocked || (task.recentBlocked ?? failed);
    if (remaining === 0) row.scanned++;
    else if (recentBlocked) row.recentBlocked++;
    else { recent += remaining; recentCount++; }
    // 近期未完的任务还没有独立的深度测速口径。未知起点不算受阻，也不参与估时。
    if (boundary) row.archived++;
    else if (blocked || (remaining ? recentBlocked : (task.archiveBlocked ?? failed))) row.archiveBlocked++;
    else if (!remaining && deepRemaining != null && deepRemaining > 0) { deep += deepRemaining; deepCount++; }
    if (boundary === 'limit') row.limited++;
    if (task.gap) row.gaps++;
    row.records += task.records;
    if (task.covered30d) row.covered30d++;
    else if (!remaining && (source.archive || (!failed && state !== 'unavailable'))) {
      row.scannedWithout30d++;
      row.shortReasons[task.short ?? 'unknown']++;
    }
  }
  if (!stale && !stopped && !source.storageError) {
    if (source.archive || !row.recentBlocked) row.etaMs = eta(recent, timing?.speed);
    if (source.archive) row.archiveEtaMs = eta(deep, timing?.deepSpeed);
    if (row.etaMs) row.etaCount = recentCount;
    if (row.archiveEtaMs) row.archiveEtaCount = deepCount;
  }
  return finish(row, source, stale, stopped);
}

// 各所实测速度已含共享并发预算的等待。取可估子集的最长耗时，不能借用其他所的速度。
function totalProgress(venues: FundingArbBackfillVenue[], source: PerpetualFundingProgress | null | undefined, stale: boolean) {
  const total = emptyRow(FUNDING_ARB_CORE_VENUES[0]!.id);
  for (const row of venues) {
    for (const key of ['market', 'queued', 'scanned', 'covered30d', 'scannedWithout30d', 'failed', 'unsupported',
      'active', 'waiting', 'unavailable', 'archived', 'limited', 'gaps', 'records', 'recheck',
      'etaCount', 'archiveEtaCount', 'recentBlocked', 'archiveBlocked'] as const) total[key] += row[key] ?? 0;
    for (const key of SHORT_REASONS) total.shortReasons[key] += row.shortReasons?.[key] ?? 0;
    if (row.etaMs) total.etaMs = Math.max(total.etaMs ?? 0, row.etaMs);
    if (row.archiveEtaMs) total.archiveEtaMs = Math.max(total.archiveEtaMs ?? 0, row.archiveEtaMs);
  }
  // 已转为增量的场所限流时，不能把另一所的失败重试说成限流，也不能遮住其他正常增量。
  const pending = source?.archive && total.archived < total.market - total.unsupported
    ? venues.filter(v => (v.archived ?? 0) < v.market - v.unsupported) : venues;
  const stopped = pending.some(v => v.status === 'incremental') ? undefined
    : pending.some(v => v.status === 'cooldown') ? 'cooldown' : pending.some(v => v.status === 'stalled') ? 'stalled' : undefined;
  if (!source?.archive && (stopped || total.etaCount < total.market - total.unsupported - total.scanned)) {
    total.etaMs = null;
    total.etaCount = 0;
  }
  return finish(total, source, stale, stopped);
}

export function fundingBackfill(
  snapshot: FundingArbMarketSnapshot,
  source: PerpetualFundingProgress | null | undefined,
  now: number,
  snapshotObservedAt?: number,
): FundingArbBackfill {
  const tasks = new Map(FUNDING_ARB_CORE_VENUES.map(v => [v.id, [] as FundingArchiveProgress[]]));
  const legacy = new Map(FUNDING_ARB_CORE_VENUES.map(v => [v.id, new Map<string, FundingArbVenueLeg>()]));
  if (source?.archive) {
    for (const task of source.archive.values()) if (isCoreFundingArbVenueId(task.exchange)) tasks.get(task.exchange)!.push(task);
  }
  // Variational 等不在永续目录中的不支持场所仍应单列；合成期现腿（hl-spot / hl-staked）与外部扩展腿不纳入 12 所结算归档分母。
  for (const legs of snapshot.byAsset.values()) {
    for (const leg of legs) {
      if (!isCoreFundingArbVenueId(leg.venue)) continue;
      if (!source?.archive || !VENUE_META_MAP.get(leg.venue)?.settledSupported) {
        legacy.get(leg.venue)!.set(`${leg.venue}:${leg.contractSymbol}`, leg);
      }
    }
  }
  const observedAt = snapshotObservedAt ?? snapshot.capturedAt;
  const stale = now - observedAt > 90_000 || observedAt > now + 5_000;
  const venues = FUNDING_ARB_CORE_VENUES.map(({ id, settledSupported }) => {
    const rows = tasks.get(id)!, legs = legacy.get(id)!;
    if (!settledSupported || !source) {
      const row = emptyRow(id);
      row.market = rows.length || legs.size;
      if (!settledSupported) row.unsupported = row.market;
      row.status = settledSupported ? 'unavailable' : 'unsupported';
      return row;
    }
    if (!source.archive) {
      for (const [key, leg] of legs) rows.push(legacyTask(leg, source.legs.get(key), now));
    }
    return venueProgress(id, rows, source, now, stale);
  });
  const total = totalProgress(venues, source, stale);
  const expected = FUNDING_ARB_CORE_VENUES.filter(v => v.settledSupported && source?.catalogs?.has(v.id));
  const missing: FundingArbVenueId[] = expected.filter(v => !source!.catalogs!.get(v.id)).map(v => v.id);
  if (missing.length) {
    for (const row of [total, ...venues.filter(v => missing.includes(v.id))]) {
      row.status = 'unavailable';
      row.etaMs = row.archiveEtaMs = row.progress = null;
      row.etaCount = row.archiveEtaCount = 0;
    }
  }
  return {
    available: !!source, venues, total,
    ...(source?.archive && source.diagnostics ? { diagnostics: true } : {}),
    ...(expected.length ? { catalogs: { received: expected.length - missing.length, expected: expected.length, missing } } : {}),
    ...(source?.storageError ? { storageError: source.storageError } : {}),
  };
}
