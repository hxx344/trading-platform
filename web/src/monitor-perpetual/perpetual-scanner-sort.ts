// 复制自 project-aggregation 工作台 modules/monitor/lib/perpetual-scanner-sort.ts（提交 c84ba27）。改动：capital-metrics 与资金费历史指向 src/vendor 的副本。
import type { PerpetualDepthVerifyReport } from "../../../src/monitor/perpetual-depth-verify.ts";
import { effectiveValuationUsd, type PerpetualScreenMeta } from "../../../src/vendor/perpetual-curated.ts";
import type { FundingWindowHours } from "../../../src/vendor/perpetual-funding-history.ts";
import { fundingStabilityRankScore } from "../../../src/vendor/perpetual-funding-stability.ts";
import { scannerDataStabilityForRow } from "../../../src/vendor/perpetual-scanner-data.ts";
import type { OpportunityQuality } from "../../../src/vendor/perpetual-quality.ts";
import { DEFAULT_CAPITAL_ASSUMPTIONS, type CapitalAssumptions } from "../../../src/vendor/capital-metrics.mjs";
import type { QualityBudget } from "../../../src/vendor/perpetual-fees.ts";
import { estimateFundingPayback } from "./perpetual-funding-payback.ts";
import { scannerCapitalMetrics } from "./perpetual-capital.ts";
import { delistingDue, scannerAmountValue, scannerCurrencyValue, scannerHistoryValue, type ScannerRangeData, type ScannerRangeValue } from "./perpetual-scanner-filters.ts";
import { annualizedFundingPercent } from "./perpetual-scanner.ts";
import { normalizedFunding8h, perpetualSpreadKey, quoteIsFresh, type PerpetualFilters, type PerpetualSpread } from "../../../src/vendor/perpetual-spreads.ts";
import { compareVarStabilityMeta, hasVarStabilityScore, type VarPairMeta } from "./perpetual-variational.ts";

export type ScannerSortColumn = "fdv" | "fundingSpread" | "fundingStability" | "fundingStability30d" | "depth" | "annualized" | "volume" | "openInterest" | "quote" | "spread" | "capital" | "roc" | "history24h" | "history7d" | "history30d" | "quality";
export interface ScannerSort { column: ScannerSortColumn; direction: "asc" | "desc"; leg?: "long" | "short" }

const columns = new Set<string>(["fdv", "fundingSpread", "fundingStability", "fundingStability30d", "depth", "annualized", "volume", "openInterest", "quote", "spread", "capital", "roc", "history24h", "history7d", "history30d", "quality"]);
const legColumns = new Set<ScannerSortColumn>(["volume", "openInterest", "quote"]);
const historyWindows: Partial<Record<ScannerSortColumn, FundingWindowHours>> = { history24h: 24, history7d: 168, history30d: 720 };

/** Stored preferences are independent of current rates, list positions and formatting. */
export function parseScannerSort(raw: unknown): ScannerSort | null {
  let value = raw;
  if (typeof value === "string") {
    try { value = JSON.parse(value); } catch { return null; }
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const saved = value as Record<string, unknown>;
  if (!Object.hasOwn(saved, "column") || !Object.hasOwn(saved, "direction") || typeof saved.column !== "string" || !columns.has(saved.column)
    || (saved.direction !== "asc" && saved.direction !== "desc")) return null;
  const column = saved.column as ScannerSortColumn, direction = saved.direction;
  if (!legColumns.has(column)) return { column, direction };
  const leg = Object.hasOwn(saved, "leg") ? saved.leg : undefined;
  return leg === undefined || leg === "long" || leg === "short" ? { column, direction, leg: leg ?? "long" } : null;
}

export function nextScannerSort(current: ScannerSort | null, column: ScannerSortColumn, leg?: "long" | "short"): ScannerSort {
  const previous = parseScannerSort(current), selectedLeg = legColumns.has(column) ? leg ?? "long" : undefined;
  const direction = previous?.column === column && previous.leg === selectedLeg && previous.direction === "desc" ? "asc" : "desc";
  return { column, direction, ...(selectedLeg === undefined ? {} : { leg: selectedLeg }) };
}

export function scannerSortRequirements(sort: ScannerSort | null): { metrics: boolean; historyHours: FundingWindowHours[]; stability?: boolean; needsFx: boolean } {
  if (sort?.column === "fundingStability30d") {
    return { metrics: false, historyHours: [168, 720], stability: true, needsFx: false };
  }
  const metrics = sort?.column === "volume" || sort?.column === "openInterest", hours = sort ? historyWindows[sort.column] : undefined;
  return { metrics, historyHours: hours === undefined ? [] : [hours], needsFx: metrics || sort?.column === "quote" };
}

type SortData = ScannerRangeData & {
  net: boolean;
  fundingMode?: boolean;
  budget?: QualityBudget;
  priceMode: PerpetualFilters["priceMode"];
  staleAfterMs: number;
  capital?: CapitalAssumptions;
  varMetaByKey?: ReadonlyMap<string, VarPairMeta>;
  varStatsWindow?: string | null;
  depthReport?: PerpetualDepthVerifyReport | null;
  qualities?: ReadonlyMap<string, OpportunityQuality>;
  screenMeta?: PerpetualScreenMeta | null;
};
const finite = (value: number | null | undefined): number | null => typeof value === "number" && Number.isFinite(value) ? value : null;
const numeric = (value: ScannerRangeValue): number | null => typeof value === "number" ? finite(value) : null;

function sortValue(row: PerpetualSpread, sort: ScannerSort, data: SortData): number | null {
  if (sort.column === "fdv") {
    return finite(effectiveValuationUsd(data.screenMeta?.fundamentals[row.base]));
  }
  if (sort.column === "fundingStability30d") {
    if (row.long.exchange === "variational" || row.short.exchange === "variational") {
      if (data.varStatsWindow !== "7d") return null;
      const meta = data.varMetaByKey?.get(perpetualSpreadKey(row));
      const st = meta?.stability;
      if (!st || !st.sufficient || meta?.reversedAgainstRow || meta?.flipped) return null;
      const meanAnn = finite(meta?.orientedMeanDiffAnn);
      if (meanAnn === null || meanAnn <= 0) return null;
      const meanDayPct = (meanAnn * 100) / 365;
      const sameDir = Math.max(0, Math.min(1, (st.sameDirPct ?? 0) / 100));
      const flips = Math.max(0, st.flips);
      const stdAnnPct = st.stdDiff !== null && Number.isFinite(st.stdDiff) ? Math.max(0, st.stdDiff * 100) : 100;
      return finite((meanDayPct * sameDir * (0.5 + 0.5 * sameDir)) / ((1 + 0.25 * flips) * (1 + stdAnnPct / 10)));
    }
    const report = data.history ? { history: data.history } : null;
    const s30 = scannerDataStabilityForRow(report, row, 720, data.now);
    if (!s30 || s30.status !== "ready" || !s30.metrics || s30.validDays !== 30) return null;
    const s7 = scannerDataStabilityForRow(report, row, 168, data.now);
    return finite(fundingStabilityRankScore(s30.metrics, s7?.status === "ready" && s7.validDays === 7 ? s7.metrics : null));
  }
  if (sort.column === "depth") {
    if (data.fundingMode) return estimateFundingPayback(row, data).best?.net24hPct ?? null;
    const entry = data.depthReport?.items[perpetualSpreadKey(row)];
    if (!entry || entry.status !== "verified" || !entry.estimate) return null;
    if (entry.expiresAt !== null && entry.expiresAt <= data.now) return null;
    const rt = entry.estimate.roundTrip;
    const entrySpread = finite(entry.estimate.estimatedSpreadPct);
    const fee = finite(rt?.roundTripFeePct);
    return entrySpread === null ? null : fee !== null ? entrySpread - fee : entrySpread;
  }
  if (sort.column === "quality") {
    return finite(data.qualities?.get(perpetualSpreadKey(row))?.score);
  }
  const hours = historyWindows[sort.column];
  if (hours !== undefined) return numeric(scannerHistoryValue(row, hours, data));
  if (sort.column === "volume" || sort.column === "openInterest") {
    return numeric(scannerAmountValue(row[sort.leg ?? "long"], sort.column === "volume" ? "volume24h" : "openInterest", data, "USDT"));
  }
  if (sort.column === "quote") {
    const leg = sort.leg ?? "long", quote = row[leg], price = finite(leg === "long" ? row.buyPrice : row.sellPrice);
    if (price === null || price <= 0 || !quoteIsFresh(quote, data.priceMode, data.now, data.staleAfterMs)) return null;
    // Public prices are already normalized per asset; do not apply multiplier again.
    return numeric(scannerCurrencyValue(price, quote.quoteCurrency, "USDT", data));
  }
  if (sort.column === "spread" || sort.column === "capital" || sort.column === "roc") {
    if (!quoteIsFresh(row.long, data.priceMode, data.now, data.staleAfterMs) || !quoteIsFresh(row.short, data.priceMode, data.now, data.staleAfterMs)) return null;
    if (sort.column === "spread") return finite(data.net ? row.netSpreadPercent : row.spreadPercent);
    const { capital, roc } = scannerCapitalMetrics(row, data.capital ?? DEFAULT_CAPITAL_ASSUMPTIONS, data);
    return sort.column === "capital" ? capital.capitalPercent : roc.rocPercent;
  }
  const long = normalizedFunding8h(row.long, data.now), short = normalizedFunding8h(row.short, data.now);
  if (long === null || short === null) return null;
  const carry = short - long;
  return finite(sort.column === "annualized" ? annualizedFundingPercent(carry) : carry * 100);
}

/** Count only missing inputs for the selected sort among actual matches.
 * A range can be warming unrelated metrics while ROC is already sortable. */
export function pendingScannerSortCount(rows: readonly PerpetualSpread[], sort: ScannerSort, data: ScannerRangeData) {
  if (sort.column === 'fundingStability30d') {
    const report = data.history ? { history: data.history } : null;
    let count = 0;
    for (const row of rows) {
      if (row.long.exchange === 'variational' || row.short.exchange === 'variational') continue;
      if (delistingDue(row.long, data.now) || delistingDue(row.short, data.now)) continue;
      const s30 = scannerDataStabilityForRow(report, row, 720, data.now);
      if (!s30 || s30.status === 'pending') count++;
    }
    return count;
  }
  const hours = historyWindows[sort.column];
  if (!hours && sort.column !== 'volume' && sort.column !== 'openInterest') return 0;
  let count = 0;
  for (const row of rows) {
    if (delistingDue(row.long, data.now) || delistingDue(row.short, data.now)) continue;
    const value = hours ? scannerHistoryValue(row, hours, data)
      : scannerAmountValue(row[sort.leg ?? 'long'], sort.column === 'volume' ? 'volume24h' : 'openInterest', data, 'USDT');
    if (value === 'pending') count++;
  }
  return count;
}

/** Sort all matched rows before pagination. Missing evidence stays last in both directions. */
export function sortScannerRows(rows: readonly PerpetualSpread[], sort: ScannerSort, data: SortData): PerpetualSpread[] {
  const n = rows.length;
  if (n === 0) return [];
  if (n === 1) return [rows[0]!];
  const direction = sort.direction === "asc" ? 1 : -1;
  const cachedKeys = new Array<string | undefined>(n);
  const keyAt = (idx: number): string => {
    let k = cachedKeys[idx];
    if (k === undefined) {
      k = perpetualSpreadKey(rows[idx]!);
      cachedKeys[idx] = k;
    }
    return k;
  };

  if (sort.column === "fundingStability") {
    const varMeta = data.varMetaByKey;
    const metas = new Array<VarPairMeta | undefined>(n);
    const hasScores = new Uint8Array(n);
    for (let i = 0; i < n; i++) {
      const k = keyAt(i);
      const m = varMeta?.get(k);
      metas[i] = m;
      hasScores[i] = hasVarStabilityScore(m) ? 1 : 0;
    }
    const indices = new Array<number>(n);
    for (let i = 0; i < n; i++) indices[i] = i;
    indices.sort((ia, ib) => {
      const ha = hasScores[ia]!;
      const hb = hasScores[ib]!;
      if (!ha && hb) return 1;
      if (ha && !hb) return -1;
      if (ha && hb) {
        const cmp = compareVarStabilityMeta(metas[ia], metas[ib]);
        if (cmp !== 0) return cmp * direction;
      }
      const ka = keyAt(ia);
      const kb = keyAt(ib);
      return ka < kb ? -1 : ka > kb ? 1 : 0;
    });
    const out = new Array<PerpetualSpread>(n);
    for (let i = 0; i < n; i++) out[i] = rows[indices[i]!]!;
    return out;
  }

  const values = new Float64Array(n);
  const present = new Uint8Array(n);
  for (let i = 0; i < n; i++) {
    const v = sortValue(rows[i]!, sort, data);
    if (v !== null) {
      present[i] = 1;
      values[i] = v;
    }
  }
  const indices = new Array<number>(n);
  for (let i = 0; i < n; i++) indices[i] = i;
  indices.sort((ia, ib) => {
    const pa = present[ia]!;
    const pb = present[ib]!;
    if (!pa && pb) return 1;
    if (pa && !pb) return -1;
    if (pa && pb) {
      const va = values[ia]!;
      const vb = values[ib]!;
      if (va !== vb) return (va < vb ? -1 : 1) * direction;
    }
    const ka = keyAt(ia);
    const kb = keyAt(ib);
    return ka < kb ? -1 : ka > kb ? 1 : 0;
  });
  const out = new Array<PerpetualSpread>(n);
  for (let i = 0; i < n; i++) out[i] = rows[indices[i]!]!;
  return out;
}
