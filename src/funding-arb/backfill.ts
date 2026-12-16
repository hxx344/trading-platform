import type { FundingArchiveProgress, PerpetualFundingProgress } from '../vendor/perpetual-funding-history-service.mjs';
import {
  fundingTotalIsFresh, fundingWindowTotal, PERPETUAL_FUNDING_LOOKBACK_MS, type PerpetualFundingLeg,
} from '../vendor/perpetual-funding-history.ts';
import { matchesSettledLeg, missingSettlementTail } from './settled.ts';
import {
  FUNDING_ARB_VENUES, isFundingArbVenueId, VENUE_META_MAP, type FundingArbBackfill, type FundingArbBackfillVenue,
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
  if (!target) row.status = row.market ? 'unsupported' : 'offline';
  else if (!source || row.unavailable === target) row.status = 'unavailable';
  else if (stale) row.status = 'stale';
  else if (blocked) row.status = blocked;
  else if (row.failed) row.status = 'retry';
  else if (row.scanned === target) row.status = !source.archive ? 'scanned' : row.archived === target ? 'incremental' : 'archiving';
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
  let recent = 0, deep = 0;
  let recentBlocked = false, deepBlocked = false;
  for (const task of tasks) {
    const { state, remaining, boundary, deepRemaining } = task;
    if (state === 'unsupported') { row.unsupported++; continue; }
    if (source.archive || state !== 'pending') row.queued++;
    if (state === 'error') row.failed++;
    if (state === 'unavailable') row.unavailable++;
    if (state === 'active') row.active++;
    if (state === 'pending' || state === 'waiting') row.waiting++;
    const blocked = state === 'error' || state === 'unavailable';
    if (remaining === 0) row.scanned++;
    else if (blocked) recentBlocked = true;
    else recent += remaining;
    if (boundary) row.archived++;
    else if (blocked || deepRemaining == null) deepBlocked = true;
    else deep += deepRemaining;
    if (boundary === 'limit') row.limited++;
    if (task.gap) row.gaps++;
    row.records += task.records;
    if (task.covered30d) row.covered30d++;
    else if (!remaining && !blocked) row.scannedWithout30d++;
  }
  const timing = source.venues.get(id);
  const stopped = timing && timing.cooldownUntil > now ? 'cooldown' : timing?.stalled ? 'stalled' : undefined;
  if (!stale && !stopped && !source.storageError) {
    if (!recentBlocked) row.etaMs = eta(recent, timing?.speed);
    if (row.scanned === row.market - row.unsupported && !deepBlocked) row.archiveEtaMs = eta(deep, timing?.deepSpeed);
  }
  return finish(row, source, stale, stopped);
}

// 各所实测速度已含共享并发预算的等待。只要仍有一所无法估时，就不以其他所的速度替它估算。
function totalProgress(venues: FundingArbBackfillVenue[], source: PerpetualFundingProgress | null | undefined, stale: boolean) {
  const total = emptyRow(FUNDING_ARB_VENUES[0].id);
  const recent: number[] = [], deep: number[] = [];
  for (const row of venues) {
    for (const key of ['market', 'queued', 'scanned', 'covered30d', 'scannedWithout30d', 'failed', 'unsupported',
      'active', 'waiting', 'unavailable', 'archived', 'limited', 'gaps', 'records'] as const) total[key] += row[key] ?? 0;
    const target = row.market - row.unsupported;
    if (row.scanned < target) recent.push(row.etaMs ?? 0);
    if ((row.archived ?? 0) < target) deep.push(row.archiveEtaMs ?? 0);
  }
  const stopped = venues.some(v => v.status === 'cooldown') ? 'cooldown' : venues.some(v => v.status === 'stalled') ? 'stalled' : undefined;
  if (!stopped && recent.length && recent.every(ms => ms > 0)) total.etaMs = Math.max(...recent);
  if (!stopped && !recent.length && deep.length && deep.every(ms => ms > 0)) total.archiveEtaMs = Math.max(...deep);
  return finish(total, source, stale, stopped);
}

export function fundingBackfill(
  snapshot: FundingArbMarketSnapshot, source: PerpetualFundingProgress | null | undefined, now: number,
): FundingArbBackfill {
  const tasks = new Map(FUNDING_ARB_VENUES.map(v => [v.id, [] as FundingArchiveProgress[]]));
  const legacy = new Map(FUNDING_ARB_VENUES.map(v => [v.id, new Map<string, FundingArbVenueLeg>()]));
  if (source?.archive) {
    for (const task of source.archive.values()) if (isFundingArbVenueId(task.exchange)) tasks.get(task.exchange)!.push(task);
  }
  // Variational 等不在永续目录中的不支持场所仍应单列。归档接入后绝不从报价推断支持合约数。
  for (const legs of snapshot.byAsset.values()) {
    for (const leg of legs) {
      if (!source?.archive || !VENUE_META_MAP.get(leg.venue)?.settledSupported) {
        legacy.get(leg.venue)!.set(`${leg.venue}:${leg.contractSymbol}`, leg);
      }
    }
  }
  const stale = now - snapshot.capturedAt > 90_000 || snapshot.capturedAt > now + 5_000;
  const venues = FUNDING_ARB_VENUES.map(({ id, settledSupported }) => {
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
  const expected = FUNDING_ARB_VENUES.filter(v => v.settledSupported && source?.catalogs?.has(v.id));
  const missing = expected.filter(v => !source!.catalogs!.get(v.id)).map(v => v.id);
  if (missing.length) {
    for (const row of [total, ...venues.filter(v => missing.includes(v.id))]) {
      row.status = 'unavailable';
      row.etaMs = row.archiveEtaMs = row.progress = null;
    }
  }
  return {
    available: !!source, venues, total,
    ...(expected.length ? { catalogs: { received: expected.length - missing.length, expected: expected.length, missing } } : {}),
    ...(source?.storageError ? { storageError: source.storageError } : {}),
  };
}
