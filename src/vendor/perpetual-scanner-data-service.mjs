// 复制自 project-aggregation 工作台 modules/monitor/server/perpetual-scanner-data.mjs（提交 c84ba27；改名免得与同目录的
// perpetual-scanner-data.ts 混淆），只改导入路径；扩展双向 3/7/30 天稳定度汇总与只读缓存。
import { fundingTotalIsFresh, fundingWindowTotal, KRAKEN_TAIL_REASON, SETTLEMENT_GAP_REASON } from './perpetual-funding-history.ts';
import { analyzeFundingStabilityPair } from './perpetual-funding-stability.ts';
import { canonicalScannerDataPair, fitsScannerHistoryBatch, SCANNER_HISTORY_BATCH, scannerDataPairKey } from './perpetual-scanner-data.ts';

const HOURS = new Set([24, 72, 168, 720]);
const STABILITY_HOURS = new Set([72, 168, 720]);
const IDENTITY_FIELDS = ['exchange', 'symbol', 'base', 'rawBase', 'quoteCurrency', 'marketId', 'multiplier', 'contractSize', 'dex', 'contractUnit', 'collateralCurrency', 'settlementCurrency', 'counterCurrency', 'productType', 'contractKind', 'assetClass'];
const keyOf = market => `${market.exchange}:${market.symbol}`;
const invalid = () => Object.assign(Error('请核对当前合约组合和筛选窗口，普通请求至多 30 对，批量历史至多 240 对且不超过 120 份合约'), { status: 400 });

function legSnapshotMatches(leg, snap) {
  return leg === snap.leg
    && leg.records === snap.records
    && leg.records.length === snap.recordCount
    && leg.coverage?.from === snap.from
    && leg.coverage?.to === snap.to
    && leg.status === snap.status
    && leg.error === snap.error
    && leg.backfillComplete === snap.backfillComplete
    && leg.listedAt === snap.listedAt
    && leg.freshUntil === snap.freshUntil
    && leg.schedule === snap.schedule;
}
function legSnapshotOf(leg) {
  return {
    leg,
    records: leg.records,
    recordCount: leg.records.length,
    from: leg.coverage?.from,
    to: leg.coverage?.to,
    status: leg.status,
    error: leg.error,
    backfillComplete: leg.backfillComplete,
    listedAt: leg.listedAt,
    freshUntil: leg.freshUntil,
    schedule: leg.schedule,
  };
}

/** Project a now-independent cached total + optional stability onto live clock `now` (L049). */
function projectFreshness(base, now) {
  let total = base;
  if (total.asOf !== null && total.netPercent !== null && !fundingTotalIsFresh(total, now)) {
    total = { ...total, status: 'stale', reason: '历史已过期，保留上次累计' };
  }
  if (!total.stability) return total;
  const st = total.stability;
  if (total.asOf !== null) {
    if (total.asOf > now + 5_000) {
      return { ...total, stability: { ...st, status: 'stale', reason: '历史截止时间超前，暂不计算稳定度', forward: null, reverse: null } };
    }
    const hasGapOrLate = st.status === 'partial' && (st.reason === SETTLEMENT_GAP_REASON || st.reason === KRAKEN_TAIL_REASON);
    if (!hasGapOrLate && st.status !== 'unsupported' && !fundingTotalIsFresh(total, now)) {
      return { ...total, stability: { ...st, status: 'stale', reason: '历史已过期，保留已取得的结算数据' } };
    }
  }
  return total;
}

/** This endpoint reads and registers bounded batches in the existing durable
 * collectors. Complete validation precedes either collector's registration. */
export function createPerpetualScannerDataService({ quoteIndex, getSnapshot, getMarket, marketMetrics, fundingHistory, fullArchive = false, clock = Date.now }) {
  // WeakMap memoization keyed on immutable leg objects (with inline field verification for mutating test stubs).
  const pairCache = new WeakMap();
  return {
    read(input) {
      if (!input || typeof input.metrics !== 'boolean'
        || (input.stability !== undefined && typeof input.stability !== 'boolean')
        || !Array.isArray(input.historyHours) || input.historyHours.length > 4 || input.historyHours.some(hours => !HOURS.has(hours))) throw invalid();
      let candidates = input.pairs;
      if (input.historyKeys !== undefined) {
        if (candidates !== undefined || input.metrics || !input.historyHours.length || !Array.isArray(input.historyKeys)
          || input.historyKeys.length > SCANNER_HISTORY_BATCH) throw invalid();
        candidates = input.historyKeys.map(tuple => {
          if (!Array.isArray(tuple) || tuple.length !== 3) throw invalid();
          return { base: tuple[0], longKey: tuple[1], shortKey: tuple[2] };
        });
        if (!fitsScannerHistoryBatch(candidates)) throw invalid();
      } else if (!Array.isArray(candidates) || candidates.length > 30) throw invalid();
      const now = clock(), quotes = quoteIndex ?? new Map((getSnapshot()?.quotes ?? []).map(quote => [keyOf(quote), quote])), requested = new Map();
      for (const pair of candidates) {
        if (!pair || typeof pair.base !== 'string' || !pair.base || pair.base.length > 100
          || typeof pair.longKey !== 'string' || pair.longKey.length > 160 || typeof pair.shortKey !== 'string' || pair.shortKey.length > 160
          || (pair.identity !== undefined && (typeof pair.identity !== 'string' || pair.identity.length > 4096))) throw invalid();
        const long = quotes.get(pair.longKey), short = quotes.get(pair.shortKey);
        if (!long || !short || long.exchange === short.exchange || long.base !== pair.base || short.base !== pair.base || long.comparable === false || short.comparable === false) throw invalid();
        for (const quote of [long, short]) {
          const catalog = getMarket(quote.exchange, quote.symbol);
          if (!catalog || ['exchange', 'symbol', 'base', 'quoteCurrency'].some(field => catalog[field] !== quote[field])
            || IDENTITY_FIELDS.some(field => Object.hasOwn(quote, field) && Object.hasOwn(catalog, field) && quote[field] !== catalog[field])
            || catalog.comparable === false || (catalog.delistingAt && catalog.delistingAt <= now)) throw invalid();
        }
        const canonical = canonicalScannerDataPair(pair);
        requested.set(scannerDataPairKey(pair), canonical);
      }
      const pairs = [...requested.values()], historyHours = [...new Set(input.historyHours)];
      const wantStability = input.stability === true;
      const metrics = input.metrics && pairs.length ? marketMetrics.read({ pairs }) : null;
      const funding = historyHours.length && pairs.length ? Object.create(null) : null;
      const errors = new Set(metrics?.storageError ? [metrics.storageError] : []);
      if (funding) {
        // Resolve each distinct contract once. The underlying public registration
        // contract remains limited to 30 genuine, already validated pairs.
        const covered = new Set(), registrations = [];
        for (const pair of pairs) {
          if (covered.has(pair.longKey) && covered.has(pair.shortKey)) continue;
          covered.add(pair.longKey); covered.add(pair.shortKey);
          registrations.push(pair);
        }
        for (let start = 0; start < registrations.length; start += 30) {
          const report = fundingHistory.read({ pairs: registrations.slice(start, start + 30) }, { clone: false });
          Object.assign(funding, report.legs);
          if (report.storageError) errors.add(report.storageError);
        }
      }
      // Only reuse gaps within this response (and WeakMap-cached pair totals across unchanged legs).
      const history = Object.create(null), gapCache = new Map();
      if (funding) for (const [key, pair] of requested) {
        const long = funding[pair.longKey], short = funding[pair.shortKey];
        const problem = [long, short].find(leg => leg?.error || leg?.status === 'error');
        const scheduled = fullArchive && !problem && !errors.size && [long, short].every(leg =>
          leg?.status === 'ready' && leg.backfillComplete === true && leg.schedule
          && Number.isSafeInteger(leg.nextRefreshAt) && leg.nextRefreshAt > now);
        const canCache = Boolean(long && short && long.coverage && short.coverage);
        const byShort = canCache ? pairCache.get(long) : undefined;
        const cachedEntry = byShort?.get(short);
        const validCache = canCache && cachedEntry && legSnapshotMatches(long, cachedEntry.long) && legSnapshotMatches(short, cachedEntry.short)
          ? cachedEntry : null;
        let pairEntry = validCache;
        history[key] = Object.fromEntries(historyHours.map(hours => {
          const withStability = wantStability && STABILITY_HOURS.has(hours);
          const cacheKey = withStability ? `${hours}:1` : `${hours}:0`;
          let base = pairEntry?.windows.get(cacheKey);
          if (!base) {
            const refNow = canCache ? Math.min(long.coverage.to, short.coverage.to) : now;
            let computed = fundingWindowTotal(long, short, hours, refNow, gapCache);
            if (withStability) {
              // Keep stability aligned with total when a pending/error/unsupported leg leaves asOf unset
              // so L049 freshness & ahead-cutoff checks can never be bypassed by old coverage.
              const stability = computed.asOf === null
                ? { days: hours / 24, status: computed.status, reason: computed.reason, validDays: 0, totalDays: hours / 24, forward: null, reverse: null }
                : analyzeFundingStabilityPair(long, short, hours / 24, refNow, gapCache);
              computed = { ...computed, stability };
            }
            if (canCache) {
              if (!pairEntry) {
                pairEntry = { long: legSnapshotOf(long), short: legSnapshotOf(short), windows: new Map() };
                let map = pairCache.get(long);
                if (!map) { map = new WeakMap(); pairCache.set(long, map); }
                map.set(short, pairEntry);
              }
              pairEntry.windows.set(cacheKey, computed);
            }
            base = computed;
          }
          let total = canCache ? projectFreshness(base, now) : base;
          // A failed or full collector queue must not hold the browser batch
          // forever just because this window has not acquired coverage yet.
          if (problem) {
            const reason = problem.error || '历史更新失败，稍后重试';
            const fixTotal = total.status === 'pending';
            const fixStability = Boolean(total.stability && total.stability.status === 'pending');
            if (fixTotal || fixStability) {
              total = {
                ...total,
                ...(fixTotal ? { status: 'error', reason } : {}),
                ...(fixStability ? { stability: { ...total.stability, status: 'error', reason } } : {}),
              };
            }
          }
          // Read the live deadlines, never cache them in the pair's WeakMap.
          if (scheduled && total.status === 'ready' && (!withStability || total.stability?.status === 'ready')) {
            const due = Math.min(long.nextRefreshAt, short.nextRefreshAt, total.freshUntil);
            if (Number.isSafeInteger(due) && due > now) total = { ...total, nextRefreshAt: due };
          }
          return [hours, total];
        }));
      }
      const storageError = [...errors].join(' ');
      return { schemaVersion: 1, generatedAt: now, metrics: metrics?.legs ?? Object.create(null), history,
        ...(funding ? { historyBatch: fullArchive ? 'archive' : 'bounded' } : {}), ...(storageError ? { storageError } : {}) };
    },
  };
}
