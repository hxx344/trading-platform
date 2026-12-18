// 复制自 project-aggregation 工作台 modules/monitor/lib/perpetual-funding-history-feed.ts（提交 c84ba27）。改动：资金费历史类型指向 src/vendor 的副本。
import { PERPETUAL_FUNDING_REFRESH_MS, type FundingHistoryPairRequest, type PerpetualFundingHistoryReport, type PerpetualFundingLeg } from "../../../src/vendor/perpetual-funding-history.ts";
import { confirmedListing, listingChanged } from "../../../src/vendor/perpetual-price-history.ts";
import { clearPerpetualContractDataCache, contractListings, createPerpetualContractDataCache, perpetualContractRequestKey, startPerpetualContractDataFeed, type PerpetualContractFeedOptions } from "./perpetual-contract-data-feed.ts";
import { READ_SESSION_EXPIRED } from '../shared/read-cache-events.ts';

export const fundingHistoryRequestKey = perpetualContractRequestKey;

export function isFundingHistoryReport(value: unknown): value is PerpetualFundingHistoryReport {
  if (!value || typeof value !== "object") return false;
  const report = value as PerpetualFundingHistoryReport;
  const timestamp = (time: unknown) => typeof time === "number" && Number.isSafeInteger(time) && time >= 0;
  if (report.schemaVersion !== 1 || !timestamp(report.generatedAt) || (report.storageError !== undefined && typeof report.storageError !== "string") || !report.legs || typeof report.legs !== "object" || Array.isArray(report.legs) || Object.keys(report.legs).length > 60) return false;
  return Object.entries(report.legs).every(([key, leg]) => {
    if (!leg || leg.key !== key || typeof leg.exchange !== "string" || typeof leg.symbol !== "string" || typeof leg.identity !== "string" || !leg.identity
      || (leg.listedAt != null && !confirmedListing(leg.listedAt, report.generatedAt))
      || (leg.schedule != null && (!timestamp(leg.schedule.anchor) || !timestamp(leg.schedule.interval) || leg.schedule.interval === 0 || leg.schedule.interval > 86_400_000))
      || key !== `${leg.exchange}:${leg.symbol}` || !["pending", "ready", "error", "unsupported"].includes(leg.status)
      || (leg.fetchedAt !== null && !timestamp(leg.fetchedAt)) || typeof leg.error !== "string"
      || (leg.backfillComplete !== undefined && typeof leg.backfillComplete !== "boolean")
      || (leg.nextRefreshAt !== undefined && !timestamp(leg.nextRefreshAt)) || (leg.freshUntil !== undefined && !timestamp(leg.freshUntil)) || (leg.cacheUpdatedAt !== undefined && !timestamp(leg.cacheUpdatedAt))
      || (leg.coverage !== null && (!timestamp(leg.coverage?.from) || !timestamp(leg.coverage?.to) || leg.coverage.from > leg.coverage.to))
      || !Array.isArray(leg.records) || leg.records.length > 2000 || (!leg.coverage && (leg.records.length > 0 || leg.status === "ready"))) return false;
    const times = new Set<number>();
    return leg.records.every(record => {
      if (!record || !timestamp(record.time) || !Number.isFinite(record.rate) || Math.abs(record.rate) > 1 || !leg.coverage
        || record.time < (leg.listedAt ?? 0) || record.time < leg.coverage.from || record.time > leg.coverage.to || times.has(record.time)) return false;
      times.add(record.time); return true;
    });
  });
}

function forListing(leg: PerpetualFundingLeg, at?: number) {
  if (at == null || leg.listedAt === at) return leg;
  if (listingChanged(leg.listedAt, at) || leg.records.some(row => row.time < at)) return undefined;
  return { ...leg, listedAt: at };
}

/** The selection render happens before the effect that invalidates the shared cache. */
export function selectedFundingReport(report: PerpetualFundingHistoryReport | null, pairs: FundingHistoryPairRequest[]) {
  if (!report) return null;
  let legs = report.legs;
  for (const [key, at] of contractListings(pairs)) {
    const leg = legs[key];
    if (!leg || forListing(leg, at)) continue;
    if (legs === report.legs) legs = { ...legs };
    delete legs[key];
  }
  return legs === report.legs ? report : { ...report, legs };
}

export const createPerpetualFundingHistoryCache = () => createPerpetualContractDataCache<PerpetualFundingLeg>();
let browserCache: ReturnType<typeof createPerpetualFundingHistoryCache> | undefined;
export function clearPerpetualFundingHistoryCache(event?: Event) {
  if (browserCache) clearPerpetualContractDataCache(browserCache, event ? { expired: true, event } : undefined);
}
(globalThis as { addEventListener?: (type: string, listener: (event: Event) => void) => void })
  .addEventListener?.(READ_SESSION_EXPIRED, event => clearPerpetualFundingHistoryCache(event));
function defaultCache() {
  if (typeof window === "undefined") return createPerpetualFundingHistoryCache();
  return browserCache ??= createPerpetualFundingHistoryCache();
}

export function startPerpetualFundingHistoryFeed(options: PerpetualContractFeedOptions<PerpetualFundingLeg>) {
  return startPerpetualContractDataFeed({ ...options, cache: options.cache ?? defaultCache() }, {
    validate: isFundingHistoryReport,
    forListing,
    merge(previous, incoming): PerpetualFundingLeg {
      if (!previous || previous.identity !== incoming.identity || listingChanged(previous.listedAt, incoming.listedAt)) return incoming;
      const at = incoming.listedAt ?? previous.listedAt ?? undefined;
      const current = forListing(incoming, at);
      if (!current) return { ...incoming, listedAt: at, coverage: null, records: [], status: 'pending', backfillComplete: false };
      if (!previous.coverage || incoming.status === "unsupported" || !forListing(previous, at)) return current;
      // Backfill can extend `from` without advancing `to`. Preserve an older full
      // range only when the incoming snapshot loses coverage, not when it adds it.
      if (!incoming.coverage || incoming.coverage.to < previous.coverage.to
        || (incoming.coverage.to === previous.coverage.to && incoming.coverage.from > previous.coverage.from)) {
        return { ...previous, listedAt: at, status: incoming.status, error: incoming.error, backfillComplete: incoming.backfillComplete ?? previous.backfillComplete };
      }
      return current;
    },
    refreshAfter: leg => leg.status !== "unsupported" && (leg.status === "pending" || leg.backfillComplete === false) ? 3_000 : PERPETUAL_FUNDING_REFRESH_MS,
    missingMessage: "历史结算接口未返回该合约",
    failureMessage: "历史结算暂时无法更新，保留上次记录，稍后自动重试。",
    deniedMessage: "当前无法读取历史结算。",
  });
}
