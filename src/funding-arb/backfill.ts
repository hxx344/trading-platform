import type { PerpetualFundingProgress } from '../vendor/perpetual-funding-history-service.mjs';
import {
  fundingTotalIsFresh, fundingWindowTotal, PERPETUAL_FUNDING_LOOKBACK_MS, type PerpetualFundingLeg,
} from '../vendor/perpetual-funding-history.ts';
import { matchesSettledLeg, missingSettlementTail } from './settled.ts';
import {
  FUNDING_ARB_VENUES, type FundingArbBackfill, type FundingArbBackfillVenue,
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

function venueProgress(
  id: FundingArbVenueId, supported: boolean, legs: Map<string, FundingArbVenueLeg>,
  source: PerpetualFundingProgress | null | undefined, now: number, stale: boolean,
): FundingArbBackfillVenue {
  const row: FundingArbBackfillVenue = {
    id, market: legs.size, queued: 0, scanned: 0, covered30d: 0, scannedWithout30d: 0, failed: 0, unsupported: 0,
    progress: null, etaMs: null, status: 'unqueued',
  };
  if (!supported) return { ...row, status: 'unsupported' };
  if (!source) return { ...row, status: 'unavailable' };
  if (!legs.size) return { ...row, status: 'offline' };

  let target = 0, scanned = 0, remaining = 0;
  for (const [key, leg] of legs) {
    const data = source.legs.get(key);
    if (!data || !matchesSettledLeg(leg, data)) continue;
    if (data.status === 'unsupported') { row.unsupported++; continue; }
    row.queued++;
    const listedAt = data.listedAt ?? leg.listedAt ?? 0;
    // 与历史服务 taskFor 保持同一截止点，避免两次结算之间平白增加待补跨度。
    const range = data.coverage;
    const reset = !range || range.to < Math.max(listedAt, now - PERPETUAL_FUNDING_LOOKBACK_MS);
    const end = reset ? now : range.to;
    const length = Math.max(0, Math.min(PERPETUAL_FUNDING_LOOKBACK_MS, end - listedAt));
    const done = reset ? 0 : Math.max(0, Math.min(length, end - range.from));
    target += length;
    scanned += done;
    const complete = !reset && done === length;
    if (complete) row.scanned++;
    if (data.status === 'error' || data.error) { row.failed++; continue; }
    if (coversMonth(data, listedAt, now)) row.covered30d++;
    else if (complete) row.scannedWithout30d++;
    remaining += length - done;
  }
  if (!row.queued) return row;
  row.progress = target > 0 ? scanned / target : null;
  const timing = source.venues.get(id);
  if (stale) row.status = 'stale';
  else if (!remaining && row.failed) row.status = 'retry';
  else if (row.scanned === row.queued) row.status = 'scanned';
  else if (timing && timing.cooldownUntil > now) row.status = 'cooldown';
  else if (timing?.stalled) row.status = 'stalled';
  else if (remaining && timing?.speed && timing.speed > 0) {
    row.status = 'running';
    row.etaMs = Math.ceil(remaining / timing.speed);
  } else row.status = 'measuring';
  return row;
}

export function fundingBackfill(
  snapshot: FundingArbMarketSnapshot, source: PerpetualFundingProgress | null | undefined, now: number,
): FundingArbBackfill {
  const market = new Map(FUNDING_ARB_VENUES.map(v => [v.id, new Map<string, FundingArbVenueLeg>()]));
  for (const legs of snapshot.byAsset.values()) {
    for (const leg of legs) market.get(leg.venue)!.set(`${leg.venue}:${leg.contractSymbol}`, leg);
  }
  return {
    available: !!source,
    venues: FUNDING_ARB_VENUES.map(v => venueProgress(v.id, v.settledSupported, market.get(v.id)!, source, now, now - snapshot.capturedAt > 90_000)),
  };
}
