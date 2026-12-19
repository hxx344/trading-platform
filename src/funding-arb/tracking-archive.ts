import type { DatabaseSync } from 'node:sqlite';
import {
  expectSqliteEnum,
  expectSqliteNullableNumber,
  expectSqliteNullableString,
  expectSqliteNumber,
  expectSqliteString,
  queryRows,
  type SqliteRow,
} from '../core/sqlite-base.ts';
import {
  DEFAULT_FUNDING_ARB_QUERY, compareOpportunityRows, filterAndPaginateOpportunities, isFundingArbVenueId, round2, round6,
  type FundingArbHours, type FundingArbMarketSnapshot, type FundingArbOpportunityRow,
  type FundingArbVenueId, type FundingArbVenueLeg, type WatchlistPairRecord,
} from './types.ts';
import {
  carryFor, currentBook, drawdownUsd, fill, legIdentity, liquidationNet, samples,
  type FundingArbTrackingReport, type FundingArbTrackingStats, type TrackingDepth, type TrackingFill,
  type TrackingGroup, type TrackingRecords,
} from './tracking.ts';

const HOUR = 3_600_000;
const WAIT_FOR_SETTLEMENT = 20 * HOUR;
const PRICE_GRACE = 5 * 60_000;
const RETENTION = 30;
const TOP = 10;
const INTERVAL = 6 * HOUR;
const HOLD = [24, 72, 168] as const;

export function emptyTrackingReport(): FundingArbTrackingReport {
  return { asOf: null, retentionDays: RETENTION, intervalHours: INTERVAL / HOUR, topN: TOP, stats: [] };
}

export interface TrackingTarget {
  assetKey: string;
  longVenue: FundingArbVenueId;
  shortVenue: FundingArbVenueId;
}

interface Candidate extends TrackingTarget {
  li: string | null;
  si: string | null;
  ranks: Partial<Record<TrackingGroup, number>>;
  gap: number | null;
  predicted: number | null;
  cost: number | null;
}

// 旧榜完全按实时年化挑选，不套用新版的成本和可交易性分层。即使自选换约、缺行情，也保留原标识。
function select(snapshot: FundingArbMarketSnapshot, rows: readonly FundingArbOpportunityRow[], watches: readonly WatchlistPairRecord[]) {
  const selected = new Map<string, Candidate>();
  const add = (pair: FundingArbOpportunityRow | WatchlistPairRecord, group: TrackingGroup, rank: number) => {
    const { assetKey, longVenue, shortVenue } = pair;
    const legs = snapshot.byAsset.get(assetKey);
    const a = legs?.find(l => l.venue === longVenue), b = legs?.find(l => l.venue === shortVenue);
    const li = 'id' in pair ? pair.longIdentity ?? null : a ? legIdentity(a) : null;
    const si = 'id' in pair ? pair.shortIdentity ?? null : b ? legIdentity(b) : null;
    const key = JSON.stringify([assetKey, longVenue, shortVenue, li, si]);
    const existing = selected.get(key);
    if (existing) {
      existing.ranks[group] = rank;
      return;
    }
    selected.set(key, {
      assetKey, longVenue, shortVenue, li, si, ranks: { [group]: rank },
      gap: 'netAnn' in pair ? pair.netAnn : a && b && legIdentity(a) === li && legIdentity(b) === si
        ? b.annualized - a.annualized : null,
      predicted: 'economics' in pair ? pair.economics?.netUsd ?? null : null,
      cost: 'economics' in pair ? pair.economics?.costUsd ?? null : null,
    });
  };
  const baseline = new Map<string, FundingArbOpportunityRow>();
  const byGap = (a: FundingArbOpportunityRow, b: FundingArbOpportunityRow) => compareOpportunityRows(a, b, 'gapDesc');
  for (const row of rows) {
    const prev = baseline.get(row.assetKey);
    if (!prev || byGap(row, prev) < 0) baseline.set(row.assetKey, row);
  }
  const eligible = rows.filter(r => Number.isFinite(r.economics?.netUsd));
  const page = filterAndPaginateOpportunities(eligible, { ...DEFAULT_FUNDING_ARB_QUERY, pageSize: TOP });
  page.rows.forEach((row, index) => add(row, 'net', index + 1));
  [...baseline.values()].sort(byGap).slice(0, TOP).forEach((row, index) => add(row, 'gap', index + 1));
  watches.forEach((watch, index) => add(watch, 'watch', index + 1));
  return [...selected.values()];
}

const SCHEMA = `
  CREATE TABLE IF NOT EXISTS arb_cohorts (
    id INTEGER PRIMARY KEY, captured INTEGER NOT NULL, asset TEXT NOT NULL,
    lv TEXT NOT NULL, sv TEXT NOT NULL, li TEXT, si TEXT,
    net INTEGER, gap INTEGER, watch INTEGER,
    annualized REAL, predicted_usd REAL, predicted_cost REAL
  );
  CREATE INDEX IF NOT EXISTS arb_cohorts_by_time ON arb_cohorts(captured);
  CREATE TABLE IF NOT EXISTS arb_trials (
    cohort INTEGER NOT NULL, hours INTEGER NOT NULL, method TEXT NOT NULL, amount INTEGER NOT NULL,
    stage TEXT NOT NULL, due INTEGER, entry TEXT, exit TEXT, funding REAL, net_usd REAL, drawdown REAL,
    PRIMARY KEY (cohort,hours,method,amount)
  ) WITHOUT ROWID;
  CREATE INDEX IF NOT EXISTS arb_trials_by_due ON arb_trials(due) WHERE due IS NOT NULL;
`;

type Stage = 'entry' | 'exit' | 'settle' | 'ready' | 'missing' | 'unfilled';
const STAGES: readonly Stage[] = ['entry', 'exit', 'settle', 'ready', 'missing', 'unfilled'];
const METHODS: readonly ('book' | 'depth')[] = ['book', 'depth'];

function expectVenue(row: SqliteRow, col: string): FundingArbVenueId {
  const v = expectSqliteString(row, col);
  if (!isFundingArbVenueId(v)) throw new TypeError(`SQLite 列 ${col} 场所 ID 非法：${v}`);
  return v;
}

function expectHours(row: SqliteRow, col: string): FundingArbHours {
  const v = expectSqliteNumber(row, col);
  if (v === 24 || v === 72 || v === 168) return v;
  throw new TypeError(`SQLite 列 ${col} 持仓周期非法：${v}`);
}

function expectAmount(row: SqliteRow, col: string): 1000 | 10000 {
  const v = expectSqliteNumber(row, col);
  if (v === 1000 || v === 10000) return v;
  throw new TypeError(`SQLite 列 ${col} 金额档位非法：${v}`);
}

const decodeTarget = (row: SqliteRow): TrackingTarget => ({
  assetKey: expectSqliteString(row, 'assetKey'),
  longVenue: expectVenue(row, 'longVenue'),
  shortVenue: expectVenue(row, 'shortVenue'),
});

const decodeTrial = (row: SqliteRow): Trial => ({
  ...decodeTarget(row),
  cohort: expectSqliteNumber(row, 'cohort'),
  captured: expectSqliteNumber(row, 'captured'),
  li: expectSqliteNullableString(row, 'li') ?? '',
  si: expectSqliteNullableString(row, 'si') ?? '',
  hours: expectHours(row, 'hours'),
  method: expectSqliteEnum(row, 'method', METHODS),
  amount: expectAmount(row, 'amount'),
  stage: expectSqliteEnum(row, 'stage', STAGES),
  due: expectSqliteNumber(row, 'due'),
  entry: expectSqliteNullableString(row, 'entry'),
  exit: expectSqliteNullableString(row, 'exit'),
});

const decodeResultRow = (row: SqliteRow): ResultRow => ({
  hours: expectHours(row, 'hours'),
  method: expectSqliteEnum(row, 'method', METHODS),
  amount: expectAmount(row, 'amount'),
  stage: expectSqliteEnum(row, 'stage', STAGES),
  longVenue: expectVenue(row, 'longVenue'),
  shortVenue: expectVenue(row, 'shortVenue'),
  net: expectSqliteNullableNumber(row, 'net'),
  gap: expectSqliteNullableNumber(row, 'gap'),
  watch: expectSqliteNullableNumber(row, 'watch'),
  net_usd: expectSqliteNullableNumber(row, 'net_usd'),
  drawdown: expectSqliteNullableNumber(row, 'drawdown'),
  small_net: expectSqliteNullableNumber(row, 'small_net'),
});

function* decodeResultRows(iter: Iterable<SqliteRow>): Generator<ResultRow> {
  for (const row of iter) yield decodeResultRow(row);
}

interface Trial extends TrackingTarget {
  cohort: number;
  captured: number;
  li: string;
  si: string;
  hours: FundingArbHours;
  method: 'book' | 'depth';
  amount: 1000 | 10000;
  stage: Stage;
  due: number;
  entry: string | null;
  exit: string | null;
}

interface ResultRow extends Pick<Trial, 'hours' | 'method' | 'amount' | 'stage' | 'longVenue' | 'shortVenue'> {
  net: number | null;
  gap: number | null;
  watch: number | null;
  net_usd: number | null;
  drawdown: number | null;
  small_net: number | null;
}

function summarize(rows: Iterable<ResultRow>): FundingArbTrackingStats[] {
  type Contribution = FundingArbTrackingStats['contributions'][number];
  const groups = new Map<string, {
    value: FundingArbTrackingStats; wins: number; sum: number; decay: number; pairs: Map<string, Contribution>;
  }>();
  for (const row of rows) {
    for (const group of ['net', 'gap', 'watch'] as const) {
      if (row[group] === null || (row.method === 'depth' && row[group] !== 1)) continue;
      const key = [group, row.hours, row.method, row.amount].join('/');
      let item = groups.get(key);
      if (!item) {
        item = { wins: 0, sum: 0, decay: 0, pairs: new Map(), value: {
          group, hours: row.hours, method: row.method, amountUsd: row.amount,
          total: 0, pending: 0, missing: 0, unfilled: 0, completed: 0,
          paybackPct: null, meanNetUsd: null, worstNetUsd: null, maxDrawdownUsd: null,
          drawdownSamples: 0, sizeDecayBps: null, matchedSizes: 0, contributions: [],
        } };
        groups.set(key, item);
      }
      const v = item.value;
      v.total++;
      if (row.stage === 'missing') v.missing++;
      else if (row.stage === 'unfilled') v.unfilled++;
      else if (row.stage !== 'ready' || row.net_usd === null) v.pending++;
      else {
        v.completed++;
        item.sum += row.net_usd;
        if (row.net_usd >= 0) item.wins++;
        v.worstNetUsd = Math.min(v.worstNetUsd ?? Infinity, row.net_usd);
        if (row.drawdown !== null) {
          v.drawdownSamples++;
          v.maxDrawdownUsd = Math.max(v.maxDrawdownUsd ?? 0, row.drawdown);
        }
        // 同一入围时点、同一组合、同一期限必须两档都完成。不能用两组幸存样本均值相减。
        if (row.amount === 10_000 && row.small_net !== null) {
          item.decay += row.small_net * 10 - row.net_usd;
          v.matchedSizes++;
        }
        const k = row.longVenue + '/' + row.shortVenue;
        const contribution = item.pairs.get(k) ?? { longVenue: row.longVenue, shortVenue: row.shortVenue, count: 0, netUsd: 0 };
        contribution.count++;
        contribution.netUsd += row.net_usd;
        item.pairs.set(k, contribution);
      }
    }
  }
  return [...groups.values()].map(({ value, wins, sum, decay, pairs }) => {
    if (value.completed) {
      value.paybackPct = round2(100 * wins / value.completed);
      value.meanNetUsd = round6(sum / value.completed);
    }
    if (value.matchedSizes) value.sizeDecayBps = round6(decay / value.matchedSizes);
    value.contributions = [...pairs.values()].sort((a, b) => b.netUsd - a.netUsd).map(p => ({ ...p, netUsd: round6(p.netUsd) }));
    return value;
  });
}

function livePair(snapshot: FundingArbMarketSnapshot, row: TrackingTarget & { li: string | null; si: string | null }) {
  const legs = snapshot.byAsset.get(row.assetKey);
  const a = legs?.find(l => l.venue === row.longVenue), b = legs?.find(l => l.venue === row.shortVenue);
  return a && b && legIdentity(a) === row.li && legIdentity(b) === row.si ? [a, b] as const : null;
}

export function createTracker(db: DatabaseSync, now: () => number, stopped: () => boolean) {
  db.exec(SCHEMA);
  const add = db.prepare(`INSERT INTO arb_cohorts(captured,asset,lv,sv,li,si,net,gap,watch,annualized,predicted_usd,predicted_cost)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`);
  const trial = db.prepare(`INSERT INTO arb_trials(cohort,hours,method,amount,stage,due,entry) VALUES (?,?,?,?,?,?,?)`);
  const write = db.prepare(`UPDATE arb_trials SET stage=?,due=?,entry=?,exit=?,funding=?,net_usd=?,drawdown=?
    WHERE cohort=? AND hours=? AND method=? AND amount=?`);
  const due = db.prepare(`SELECT t.*, c.captured, c.asset AS assetKey, c.lv AS longVenue, c.sv AS shortVenue, c.li,c.si
    FROM arb_trials t JOIN arb_cohorts c ON c.id=t.cohort WHERE t.due<=? ORDER BY t.due LIMIT 384`);
  const upcoming = db.prepare(`SELECT DISTINCT c.asset AS assetKey, c.lv AS longVenue, c.sv AS shortVenue
    FROM arb_trials t JOIN arb_cohorts c ON c.id=t.cohort WHERE t.due<=? AND t.stage IN ('exit','settle') LIMIT 150`);
  let last = Number(db.prepare('SELECT MAX(captured) AS latest FROM arb_cohorts').get()?.latest ?? 0);
  let lastPrune = last;
  let cached: FundingArbTrackingReport | null = null;
  let busy = false;
  let lastDepth = 0;

  function transaction(fn: () => void) {
    db.exec('BEGIN IMMEDIATE');
    try {
      fn();
      db.exec('COMMIT');
    } catch (error) {
      try { db.exec('ROLLBACK'); } catch { /* SQLite may have auto-rolled back */ }
      throw error;
    }
  }

  function prune(ts: number) {
    const cutoff = ts - RETENTION * 24 * HOUR;
    db.prepare('DELETE FROM arb_trials WHERE cohort IN (SELECT id FROM arb_cohorts WHERE captured<?)').run(cutoff);
    if (db.prepare('DELETE FROM arb_cohorts WHERE captured<?').run(cutoff).changes) cached = null;
    lastPrune = ts;
  }

  function freeze(snapshot: FundingArbMarketSnapshot, candidates: Candidate[]) {
    const ts = snapshot.capturedAt;
    transaction(() => {
      prune(ts);
      for (const c of candidates) {
        const { net, gap, watch } = c.ranks;
        const id = add.run(ts, c.assetKey, c.longVenue, c.shortVenue, c.li, c.si, net ?? null, gap ?? null,
          watch ?? null, c.gap, c.predicted, c.cost).lastInsertRowid;
        const legs = livePair(snapshot, c);
        const entry = legs ? fill(currentBook(...legs, ts), 'open', 1000) : null;
        for (const hours of HOLD) {
          trial.run(id, hours, 'book', 1000, entry ? 'exit' : 'missing', entry ? ts + hours * HOUR : null,
            entry ? JSON.stringify(entry) : null);
          if (net === 1 || gap === 1 || watch === 1) {
            for (const amount of [1000, 10000]) {
              trial.run(id, hours, 'depth', amount, entry ? 'entry' : 'missing', entry ? ts : null, null);
            }
          }
        }
      }
    });
    last = ts;
    cached = null;
  }

  function update(row: Trial, stage: Stage, next: number | null = null, entry = row.entry, exit = row.exit,
    funding: number | null = null, net: number | null = null, drawdown: number | null = null) {
    write.run(stage, next, entry, exit, funding, net, drawdown, row.cohort, row.hours, row.method, row.amount);
    // entry / exit / settle 都算待结算，等待回补期间不重复汇总 30 天历史。
    if (next === null) cached = null;
  }

  // 退出价只能取到期首轮快照。结算发布滞后时先固定退出证据，再按原起止点补算。
  function settle(row: Trial, closed: TrackingFill, snapshot: FundingArbMarketSnapshot, records: TrackingRecords) {
    const ts = snapshot.capturedAt;
    const exit = JSON.stringify(closed);
    const deadline = closed.at + WAIT_FOR_SETTLEMENT;
    const checkedAt = Math.max(ts, now());
    // 即使重启后缓存已补齐，也不能让截止之后取得的记录改变该批结果。
    if (checkedAt > deadline) return update(row, 'missing', null, row.entry, exit);
    const entry: TrackingFill = JSON.parse(row.entry!);
    const pair = livePair(snapshot, row);
    if (pair) {
      const [a, b] = pair;
      const carry = carryFor(records(a, ts), records(b, ts));
      const funding = carry(entry.at, closed.at, row.amount);
      const net = liquidationNet(entry, closed, funding);
      if (net !== null) {
        const dd = row.method === 'book' ? drawdownUsd(samples(db, a, b, entry.at, closed.at),
          entry, closed, row.amount, carry, net) : null;
        update(row, 'ready', null, row.entry, exit, funding, net, dd);
        return;
      }
    }
    if (checkedAt >= deadline) update(row, 'missing', null, row.entry, exit);
    else update(row, 'settle', Math.min(deadline, checkedAt + 5 * 60_000), row.entry, exit);
  }

  async function quote(depth: TrackingDepth | undefined, row: Trial, a: FundingArbVenueLeg, b: FundingArbVenueLeg, ts: number) {
    const book = currentBook(a, b, ts);
    if (!depth || !book) return null;
    const side = row.stage === 'entry' ? 'open' : 'close';
    const quantity = row.entry ? (JSON.parse(row.entry) as TrackingFill).quantity : row.amount / book.reference;
    const price = await depth(a, b, row.amount, side, quantity).catch(() => null);
    const received = Math.max(now(), ts);
    if (!price || received - row.due > PRICE_GRACE) return null;
    if (price === 'unfilled') return price;
    if (received - price.at > 10_000 || price.at > received + 5_000 || !Number.isFinite(price.at)) return null;
    return fill({ ...book, at: received }, side, row.amount, quantity, price);
  }

  async function track(snapshot: FundingArbMarketSnapshot, rows: () => readonly FundingArbOpportunityRow[],
    watches: readonly WatchlistPairRecord[], records: TrackingRecords, depth?: TrackingDepth, signal?: AbortSignal) {
    const ts = snapshot.capturedAt;
    const cancelled = () => stopped() || signal?.aborted;
    if (busy || cancelled() || ts < last || !Number.isSafeInteger(ts)) return;
    busy = true;
    try {
      if (!last || Math.floor(ts / INTERVAL) > Math.floor(last / INTERVAL)) {
        const candidates = select(snapshot, rows(), watches);
        if (candidates.length) freeze(snapshot, candidates);
        else if (ts - lastPrune >= INTERVAL) transaction(() => prune(ts));
      }
      const pending = queryRows(due, decodeTrial, ts);
      if (!pending.length) return;
      const requests = new Map<string, { rows: Trial[]; legs: readonly [FundingArbVenueLeg, FundingArbVenueLeg] }>();
      const selected = new Set<number>();
      transaction(() => {
        for (const row of pending) {
          if (row.stage === 'settle') {
            settle(row, JSON.parse(row.exit!), snapshot, records);
            continue;
          }
          const legs = livePair(snapshot, row);
          if (!legs || ts - row.due > PRICE_GRACE) {
            update(row, 'missing');
            continue;
          }
          if (row.method === 'book') {
            const exit = fill(currentBook(...legs, ts), 'close', row.amount, (JSON.parse(row.entry!) as TrackingFill).quantity);
            if (exit) settle(row, exit, snapshot, records);
            else update(row, 'missing');
            continue;
          }
          if (!depth || !currentBook(...legs, ts)) {
            update(row, 'missing');
            continue;
          }
          // 共享深度读取上限为 30 秒 10 腿；每轮最多四对，入场价在三个期限间复用。
          if (ts - lastDepth < 30_000 || (selected.size >= 4 && !selected.has(row.cohort))) continue;
          selected.add(row.cohort);
          const key = [row.cohort, row.amount, row.stage].join('/');
          const group = requests.get(key) ?? { rows: [], legs };
          group.rows.push(row);
          requests.set(key, group);
        }
      });
      if (!requests.size) return;
      lastDepth = ts;
      const results = await Promise.all([...requests.values()].map(async group => ({
        rows: group.rows, price: await quote(depth, group.rows[0]!, ...group.legs, ts),
      })));
      if (cancelled()) return;
      transaction(() => {
        for (const { rows: batch, price } of results) {
          for (const row of batch) {
            if (!price) update(row, 'missing');
            else if (price === 'unfilled') update(row, 'unfilled');
            else if (row.stage === 'entry') update(row, 'exit', price.at + row.hours * HOUR, JSON.stringify(price));
            else settle(row, price, snapshot, records);
          }
        }
      });
    } finally {
      busy = false;
    }
  }

  return {
    track,
    targets: (ts: number) => queryRows(upcoming, decodeTarget, ts + HOUR / 2),
    report(): FundingArbTrackingReport {
      if (cached) return cached;
      const rows = db.prepare(`SELECT t.hours,t.method,t.amount,t.stage,t.net_usd,t.drawdown,
        c.net,c.gap,c.watch,c.lv AS longVenue,c.sv AS shortVenue,small.net_usd AS small_net
        FROM arb_trials t JOIN arb_cohorts c ON c.id=t.cohort
        LEFT JOIN arb_trials small ON t.amount=10000 AND small.cohort=t.cohort AND small.hours=t.hours
        AND small.method='depth' AND small.amount=1000 AND small.stage='ready'
        AND abs(t.funding-10*small.funding)<0.000001
        AND abs(json_extract(t.entry,'$.sourceAt')-json_extract(small.entry,'$.sourceAt'))<=5000
        AND abs(json_extract(t.exit,'$.sourceAt')-json_extract(small.exit,'$.sourceAt'))<=5000`).iterate();
      cached = { ...emptyTrackingReport(), asOf: last || null, stats: summarize(decodeResultRows(rows)) };
      return cached;
    },
  };
}
