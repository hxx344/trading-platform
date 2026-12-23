// 公开盘口和实际结算事件的只读模拟。固定观察时点，不读取或写入交易账户。
import type { DatabaseSync } from 'node:sqlite';
import { expectSqliteNullableNumber, expectSqliteNumber, queryRows, type SqliteRow } from '../core/sqlite-base.ts';
import { hasLegBlocks, legRange } from './sample-blocks.ts';
import { settlementSlot } from '../vendor/funding-schedule.ts';
import { hasSettlementGap, settlementGaps, type PerpetualFundingLeg } from '../vendor/perpetual-funding-history.ts';
import { matchesSettledLeg } from './settled.ts';
import {
  FUNDING_ARB_STEP_MS, fundingArbBucketFloor, legIdentity, round2, round6,
  type FundingArbHours, type FundingArbVenueId, type FundingArbVenueLeg, type WatchlistPairRecord,
} from './types.ts';

export type TrackingRecords = (leg: FundingArbVenueLeg, ts: number) => PerpetualFundingLeg | undefined;
export type TrackingDepth = (
  long: FundingArbVenueLeg, short: FundingArbVenueLeg,
  usd: 1000 | 10000, side: 'open' | 'close', quantity: number,
) => Promise<{ longPrice: number; shortPrice: number; at: number } | 'unfilled' | null>;

export type TrackingGroup = 'net' | 'gap' | 'watch';
export interface FundingArbTrackingStats {
  group: TrackingGroup;
  hours: FundingArbHours;
  method: 'book' | 'depth';
  amountUsd: number;
  total: number;
  pending: number;
  missing: number;
  unfilled: number;
  completed: number;
  paybackPct: number | null;
  meanNetUsd: number | null;
  worstNetUsd: number | null;
  maxDrawdownUsd: number | null;
  drawdownSamples: number;
  sizeDecayBps: number | null;
  matchedSizes: number;
  contributions: { longVenue: FundingArbVenueId; shortVenue: FundingArbVenueId; count: number; netUsd: number }[];
}
export interface FundingArbTrackingReport {
  asOf: number | null;
  retentionDays: number;
  topN: number;
  intervalHours: number;
  stats: FundingArbTrackingStats[];
}
export interface FundingArbTrackingDetail {
  amountUsd: number;
  crossCurrency?: boolean;
  positiveHours: number | null;
  medianLifeHours: number | null;
  pastRuns: number;
  paybackPct: number | null;
  paybackSamples: number;
  worst24hUsd: number | null;
  openPercentile: number | null;
  closePercentile: number | null;
  points: {
    at: number;
    openSpreadBps: number | null;
    closeSpreadBps: number | null;
    /** 跨计价币按等名义累计两腿实际结算之差，单位 %，不换算成美元。 */
    fundingPct?: number | null;
    fundingUsd: number | null;
    netUsd: number | null;
  }[];
}

export { legIdentity };

export function watchMatches(record: WatchlistPairRecord, long?: FundingArbVenueLeg, short?: FundingArbVenueLeg): boolean {
  return Boolean(long && short && long.venue === record.longVenue && short.venue === record.shortVenue
    && long.historyIdentity !== null && short.historyIdentity !== null
    && long.assetKey === record.assetKey && short.assetKey === record.assetKey
    && record.longIdentity === legIdentity(long) && record.shortIdentity === legIdentity(short));
}

const HOUR = 3_600_000;

interface Book {
  at: number;
  sourceAt: number;
  longBid: number;
  longAsk: number;
  shortBid: number;
  shortAsk: number;
  longFee: number | null;
  shortFee: number | null;
  reference: number;
}

function book(at: number, longBid: number | null, longAsk: number | null, shortBid: number | null,
  shortAsk: number | null, longFee: number | null, shortFee: number | null, sourceAt: number): Book | null {
  if (!longBid || !shortBid || !longAsk || !shortAsk || longBid <= 0 || shortBid <= 0
    || longAsk < longBid || shortAsk < shortBid) return null;
  const ratio = (shortBid + shortAsk) / (longBid + longAsk);
  const reference = (longBid + longAsk + shortBid + shortAsk) / 4;
  if (ratio < 0.5 || ratio > 2 || !Number.isFinite(reference)) return null;
  return { at, sourceAt, longBid, longAsk, shortBid, shortAsk, longFee, shortFee, reference };
}

function freshPair(at: number, a: number | null, b: number | null) {
  if (a === null || b === null || Math.abs(a - b) > 5_000) return false;
  const oldest = Math.min(a, b);
  return oldest > 0 && at - oldest <= 60_000 && Math.max(a, b) <= at + 5_000;
}

// 跨计价币基差可作观察，但没有汇兑证据不能直接形成美元收益。
function comparable(long: FundingArbVenueLeg, short: FundingArbVenueLeg) {
  return long.quoteCurrency === 'USDT' && short.quoteCurrency === 'USDT'
    && long.historyIdentity !== null && short.historyIdentity !== null;
}

export function currentBook(long: FundingArbVenueLeg, short: FundingArbVenueLeg, ts: number) {
  if (long.scaled || short.scaled || long.assetKey !== short.assetKey || long.venue === short.venue
    || long.marketStatus !== 'open' || short.marketStatus !== 'open'
    || !freshPair(ts, long.bidAskAt, short.bidAskAt)) return null;
  const valued = comparable(long, short);
  return book(ts, long.bid, long.ask, short.bid, short.ask, valued ? long.takerFeeBps : null,
    valued ? short.takerFeeBps : null, Math.min(long.bidAskAt!, short.bidAskAt!));
}

export interface TrackingFill {
  at: number;
  sourceAt: number;
  longPrice: number;
  shortPrice: number;
  quantity: number;
  feeUsd: number;
}

export function fill(b: Book | null, side: 'open' | 'close', amount: number, heldQuantity?: number,
  depth?: { longPrice: number; shortPrice: number; at: number }): TrackingFill | null {
  if (!b || b.longFee === null || b.shortFee === null || b.longFee < 0 || b.shortFee < 0) return null;
  const longPrice = depth?.longPrice ?? (side === 'open' ? b.longAsk : b.longBid);
  const shortPrice = depth?.shortPrice ?? (side === 'open' ? b.shortBid : b.shortAsk);
  const quantity = heldQuantity ?? amount / b.reference;
  const feeUsd = (longPrice * b.longFee + shortPrice * b.shortFee) * quantity / 10_000;
  if (!(longPrice > 0 && shortPrice > 0 && quantity > 0) || !Number.isFinite(feeUsd)) return null;
  return { at: b.at, sourceAt: depth?.at ?? b.sourceAt, longPrice, shortPrice, quantity, feeUsd };
}

// 分腿按事件做前缀和，(from, to] 不对齐、平摊或外推。区间内无事件只有在有前后锚点
// 或尚未到下一次已知结算时才可能确认为零。缺口离开窗口后，新窗口可独立恢复。
function eventSum(data: PerpetualFundingLeg | undefined) {
  if (!data?.coverage || data.status !== 'ready' || data.error || !data.records.length) return null;
  const { records, schedule, coverage } = data;
  const gaps = settlementGaps(records, schedule, data.exchange);
  const sums = new Float64Array(records.length + 1);
  for (let i = 0; i < records.length; i++) {
    const row = records[i]!;
    if (!Number.isFinite(row.rate) || !Number.isSafeInteger(row.time) || (i && row.time <= records[i - 1]!.time)) return null;
    sums[i + 1] = sums[i]! + row.rate;
  }
  const upper = (time: number) => {
    let low = 0, high = records.length;
    while (low < high) {
      const mid = (low + high) >>> 1;
      if (records[mid]!.time <= time) low = mid + 1;
      else high = mid;
    }
    return low;
  };
  return (from: number, to: number) => {
    if (to < from || coverage.from > from || hasSettlementGap(gaps, from, to)) return null;
    if (coverage.to < to && (!schedule || to > (data.freshUntil ?? coverage.to)
      || settlementSlot(to, schedule) > coverage.to)) return null;
    const start = upper(from), end = upper(to);
    if (start === 0 || (start === end && to - from >= 24 * HOUR)) return null;
    if (end === records.length && records[end - 1]!.time < to
      && (!schedule || records[end - 1]!.time < settlementSlot(to, schedule))) return null;
    return sums[end]! - sums[start]!;
  };
}

export function carryFor(long: PerpetualFundingLeg | undefined, short: PerpetualFundingLeg | undefined) {
  const a = eventSum(long), b = eventSum(short);
  return (from: number, to: number, amount: number) => {
    const l = a?.(from, to), s = b?.(from, to);
    return l == null || s == null ? null : (s - l) * amount;
  };
}

export function liquidationNet(open: TrackingFill | null, close: TrackingFill | null, funding: number | null) {
  if (!open || !close || funding === null) return null;
  const pnl = open.quantity * ((close.longPrice - open.longPrice) + (open.shortPrice - close.shortPrice))
    + funding - open.feeUsd - close.feeUsd;
  return Number.isFinite(pnl) ? pnl : null;
}

interface PairSample {
  at: number;
  observed: number;
  diff: number;
  book: Book | null;
}
interface SampleRow {
  bucket: number; observed: number; diff: number; same: number;
  lb: number | null; la: number | null; lt: number | null; lf: number | null;
  sb: number | null; sa: number | null; st: number | null; sf: number | null;
}

const decodeSampleRow = (row: SqliteRow): SampleRow => ({
  bucket: expectSqliteNumber(row, 'bucket'),
  observed: expectSqliteNumber(row, 'observed'),
  diff: expectSqliteNumber(row, 'diff'),
  same: expectSqliteNumber(row, 'same'),
  lb: expectSqliteNullableNumber(row, 'lb'),
  la: expectSqliteNullableNumber(row, 'la'),
  lt: expectSqliteNullableNumber(row, 'lt'),
  lf: expectSqliteNullableNumber(row, 'lf'),
  sb: expectSqliteNullableNumber(row, 'sb'),
  sa: expectSqliteNullableNumber(row, 'sa'),
  st: expectSqliteNullableNumber(row, 'st'),
  sf: expectSqliteNullableNumber(row, 'sf'),
});

// Same inner join and identity filters as the legacy SQL. Missing times do not become zero-rate samples.
function joinedBlocks(db: DatabaseSync, long: FundingArbVenueLeg, short: FundingArbVenueLeg, from: number, to: number) {
  const read = (leg: FundingArbVenueLeg) => legRange(db, long.assetKey, leg.venue, legIdentity(leg),
    fundingArbBucketFloor(from), fundingArbBucketFloor(to), to);
  const a = read(long), b = read(short);
  const rows: SampleRow[] = [];
  for (const [bucket, l] of a) {
    const s = b.get(bucket);
    if (!s) continue;
    rows.push({ bucket, observed: l[9]!, diff: s[1] - l[1], same: Number(l[9] === s[9]),
      lb: l[10]!, la: l[11]!, lt: l[12]!, lf: l[7]!, sb: s[10]!, sa: s[11]!, st: s[12]!, sf: s[7]! });
  }
  return rows;
}

// 只按两条合约和时间范围走主键。不允许 A→B→A 时跨过中间的 B 继续统计连续时长。
export function samples(db: DatabaseSync, long: FundingArbVenueLeg, short: FundingArbVenueLeg, from: number, to: number) {
  const list: PairSample[] = [];
  const valued = comparable(long, short);
  const rows = hasLegBlocks(db) ? joinedBlocks(db, long, short, from, to) : queryRows(
    db.prepare(`
      SELECT l.bucket_at AS bucket, l.observed_at AS observed, s.ann_rate - l.ann_rate AS diff,
        l.observed_at = s.observed_at AS same,
        l.bid AS lb, l.ask AS la, l.book_at AS lt, l.taker_fee_bps AS lf,
        s.bid AS sb, s.ask AS sa, s.book_at AS st, s.taker_fee_bps AS sf
      FROM leg_funding_samples l
      JOIN leg_funding_samples s ON l.asset_key=s.asset_key AND l.bucket_at=s.bucket_at
      WHERE l.asset_key=? AND l.venue=? AND s.venue=? AND l.bucket_at BETWEEN ? AND ?
        AND l.contract_id=(SELECT id FROM funding_contracts WHERE identity=?)
        AND s.contract_id=(SELECT id FROM funding_contracts WHERE identity=?)
        AND l.observed_at<=? AND s.observed_at<=?
      ORDER BY l.bucket_at
    `),
    decodeSampleRow,
    long.assetKey, long.venue, short.venue, fundingArbBucketFloor(from), fundingArbBucketFloor(to),
    legIdentity(long), legIdentity(short), to, to,
  );
  for (const r of rows) {
    const valid = r.same && !long.scaled && !short.scaled && freshPair(r.observed, r.lt, r.st);
    list.push({
      at: r.bucket, observed: r.observed, diff: r.diff,
      book: valid ? book(r.observed, r.lb, r.la, r.sb, r.sa,
        valued ? r.lf : null, valued ? r.sf : null, Math.min(r.lt!, r.st!)) : null,
    });
  }
  return list;
}

export function drawdownUsd(points: PairSample[], open: TrackingFill, close: TrackingFill, amount: number,
  carry: ReturnType<typeof carryFor>, finalNet: number) {
  let worst = 0, peak = 0;
  let next = fundingArbBucketFloor(open.at) + FUNDING_ARB_STEP_MS;
  for (const point of points) {
    if (point.observed < open.at || point.observed >= close.at) continue;
    if (point.at > next) return null;
    next = point.at + FUNDING_ARB_STEP_MS;
    const net = liquidationNet(open, fill(point.book, 'close', amount, open.quantity), carry(open.at, point.observed, amount));
    if (net === null) return null;
    peak = Math.max(peak, net);
    worst = Math.max(worst, peak - net);
  }
  return next < fundingArbBucketFloor(close.at) ? null : Math.max(worst, peak - finalNet);
}

function spreads(b: Book | null) {
  return {
    openSpreadBps: b ? round2(10_000 * (b.shortBid - b.longAsk) / b.reference) : null,
    closeSpreadBps: b ? round2(10_000 * (b.longBid - b.shortAsk) / b.reference) : null,
  };
}

export function trackingDetail(db: DatabaseSync | null, long: FundingArbVenueLeg, short: FundingArbVenueLeg,
  hours: FundingArbHours, ts: number, records: TrackingRecords, amountUsd: number): FundingArbTrackingDetail {
  const list = db ? samples(db, long, short, ts - hours * HOUR, ts) : [];
  const crossCurrency = long.quoteCurrency !== short.quoteCurrency;
  const matched = (leg: FundingArbVenueLeg) => {
    const data = records(leg, ts);
    return data && matchesSettledLeg(leg, data) ? data : undefined;
  };
  const carry = carryFor(matched(long), matched(short));
  const points: FundingArbTrackingDetail['points'] = [];
  const byTime = new Map<number, PairSample>();
  const runs: number[] = [];
  let first: TrackingFill | null = null;
  let firstBookAt: number | undefined;
  let worst24hUsd: number | null = null;
  let paid = 0, paybackSamples = 0, start = -1;
  const result = (open: TrackingFill | null, end: PairSample) => open
    ? liquidationNet(open, fill(end.book, 'close', amountUsd, open.quantity), carry(open.at, end.observed, amountUsd))
    : null;
  for (let i = 0; i < list.length; i++) {
    const row = list[i]!;
    byTime.set(row.at, row);
    first ??= fill(row.book, 'open', amountUsd);
    const funding = first ? carry(first.at, row.observed, amountUsd) : null;
    const net = result(first, row);
    // 跨计价只用同一时刻两腿盘口确定观察起点和采样点。缺盘口断线，结算有缺口则累计值保持未知。
    if (crossCurrency && row.book) firstBookAt ??= row.observed;
    const pct = firstBookAt !== undefined && row.book ? carry(firstBookAt, row.observed, 100) : null;
    points.push({ at: row.at, ...spreads(row.book), fundingUsd: funding === null ? null : round6(funding),
      ...(crossCurrency && { fundingPct: pct === null ? null : round6(pct) }),
      netUsd: net === null ? null : round6(net) });
    const priorDay = byTime.get(row.at - 24 * HOUR);
    if (priorDay) {
      const dayNet = result(fill(priorDay.book, 'open', amountUsd), row);
      if (dayNet !== null && (worst24hUsd === null || dayNet < worst24hUsd)) worst24hUsd = dayNet;
    }
    if (i && row.at !== list[i - 1]!.at + FUNDING_ARB_STEP_MS) start = -1;
    if (row.diff > 0) {
      if (start < 0) start = i;
    } else if (start >= 0) {
      // 两端都必须有非正费差实测，排除窗口截断和断采后重新出现的片段。
      if (start > 0 && list[start - 1]!.at + FUNDING_ARB_STEP_MS === list[start]!.at) {
        runs.push((row.at - list[start]!.at) / HOUR);
        const entry = fill(list[start]!.book, 'open', amountUsd);
        let complete = true, recovered = false;
        for (let j = start; j <= i; j++) {
          const running = result(entry, list[j]!);
          if (running === null) complete = false;
          else if (running >= 0) recovered = true;
        }
        if (complete) {
          paybackSamples++;
          if (recovered) paid++;
        }
      }
      start = -1;
    }
  }
  const current = spreads(currentBook(long, short, ts));
  const percentile = (key: keyof typeof current) => {
    const value = current[key];
    const observed = points.map(p => p[key]).filter(v => v !== null);
    return value !== null && observed.length ? round2(100 * observed.filter(x => x <= value).length / observed.length) : null;
  };
  runs.sort((a, b) => a - b);
  const mid = Math.floor(runs.length / 2);
  const positiveHours = list.at(-1)?.at !== fundingArbBucketFloor(ts) ? null
    : start < 0 || short.annualized <= long.annualized ? 0 : round2((ts - list[start]!.observed) / HOUR);
  return {
    points, amountUsd, ...(crossCurrency && { crossCurrency }), positiveHours, pastRuns: runs.length,
    medianLifeHours: runs.length ? (runs[mid]! + runs[(runs.length - 1) >> 1]!) / 2 : null,
    paybackSamples, paybackPct: paybackSamples ? round2(100 * paid / paybackSamples) : null,
    worst24hUsd: worst24hUsd === null ? null : round6(worst24hUsd),
    openPercentile: percentile('openSpreadBps'), closePercentile: percentile('closeSpreadBps'),
  };
}
