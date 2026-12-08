// Copied from project_aggregation modules/asset/lib/performance-metrics.ts at 0014655. Change: the monthly
// annualization reads the current Beijing month to date (the workbench read the previous month), and needs 7 days, not 25.
/** Performance of Beijing daily snapshots, using held assets plus withdrawals. */
export type PerformancePoint = { date: string; adjusted: number; missingValues?: number };

export type MonthlyPerformance = {
  month: string;
  startValue: number;
  endValue: number;
  gain: number | null;
  returnRate: number | null;
  snapshotCount: number;
  startDate: string;
  endDate: string;
  daysSpan: number;
};

export type AnnualizedMetrics = {
  monthlyAnnualized: number | null;
  overallAnnualized: number | null;
  referenceMonth: string;
  monthlyPeriod: MonthlyPerformance | null;
  daysSpan: number;
  hasData: boolean;
};

const DAY_MS = 86_400_000;
export const MIN_MONTHLY_SPAN_DAYS = 7;

const DAY_TIME_CACHE = new Map<string, number>();
const DAY_TIME_CACHE_MAX = 4096;
const BEIJING_OFFSET_MS = 8 * 3_600_000;

// These are civil dates from assetTrend(), not timestamps in the browser zone.
function dayTime(date: string): number {
  const cached = DAY_TIME_CACHE.get(date);
  if (cached !== undefined) return cached;
  let result = NaN;
  if (date.length === 10 && date.charCodeAt(4) === 45 && date.charCodeAt(7) === 45) {
    const y = Number(date.slice(0, 4)), m = Number(date.slice(5, 7)), d = Number(date.slice(8, 10));
    if (Number.isInteger(y) && Number.isInteger(m) && Number.isInteger(d) && m >= 1 && m <= 12 && d >= 1 && d <= 31
      && /^\d{4}-\d{2}-\d{2}$/.test(date)) {
      const check = new Date(Date.UTC(y, m - 1, d));
      if (y < 100) check.setUTCFullYear(y, m - 1, d);
      const utc = check.getTime();
      if (check.getUTCFullYear() === y && check.getUTCMonth() === m - 1 && check.getUTCDate() === d) {
        result = utc - BEIJING_OFFSET_MS;
      }
    }
  }
  if (DAY_TIME_CACHE.size >= DAY_TIME_CACHE_MAX) DAY_TIME_CACHE.clear();
  DAY_TIME_CACHE.set(date, result);
  return result;
}

function normalizedDays(points: readonly PerformancePoint[]): PerformancePoint[] {
  const days = new Map<string, PerformancePoint>();
  for (const point of points) {
    if (Number.isFinite(point.adjusted) && Number.isFinite(dayTime(point.date))) days.set(point.date, point);
  }
  return [...days.values()].sort((a, b) => a.date.localeCompare(b.date));
}

const finite = (value: number) => Number.isFinite(value) ? value : null;
const daysBetween = (start: string, end: string) => (dayTime(end) - dayTime(start)) / DAY_MS;

/** Actual/Actual year fraction: split elapsed days at each Beijing New Year. */
function yearFraction(start: string, end: string): number {
  let cursor = dayTime(start);
  const finish = dayTime(end);
  let years = 0;
  for (let year = Number(start.slice(0, 4)); cursor < finish; year++) {
    const yearStart = dayTime(String(year).padStart(4, '0') + '-01-01');
    const yearEnd = dayTime(String(year + 1).padStart(4, '0') + '-01-01');
    const until = Math.min(finish, yearEnd);
    years += (until - cursor) / (yearEnd - yearStart);
    cursor = until;
  }
  return years;
}

/** Latest month first; only observed first/last values are used, without interpolation. */
export function calculateMonthlyPerformance(trendData: readonly PerformancePoint[]): MonthlyPerformance[] {
  const days = normalizedDays(trendData);
  if (days.length < 2) return [];
  const byMonth = new Map<string, PerformancePoint[]>();
  for (const point of days) {
    const month = point.date.slice(0, 7);
    const points = byMonth.get(month);
    if (points) points.push(point);
    else byMonth.set(month, [point]);
  }
  return [...byMonth].reverse().map(([month, points]) => {
    const first = points[0], last = points[points.length - 1];
    const gain = points.length >= 2 && !first.missingValues && !last.missingValues ? finite(last.adjusted - first.adjusted) : null;
    return {
      month, startValue: first.adjusted, endValue: last.adjusted, gain,
      returnRate: gain !== null && first.adjusted > 0 ? finite(gain / first.adjusted) : null,
      snapshotCount: points.length, startDate: first.date, endDate: last.date,
      daysSpan: daysBetween(first.date, last.date),
    };
  });
}

/** Simple annualization; the reference month is always the month of today, to date. */
export function calculateAnnualizedReturns(
  trendData: readonly PerformancePoint[],
  monthlyPerformance: readonly MonthlyPerformance[],
  today: string,
): AnnualizedMetrics {
  const days = normalizedDays(trendData);
  const referenceMonth = Number.isFinite(dayTime(today)) ? today.slice(0, 7) : '';
  const monthlyPeriod = monthlyPerformance.find(period => period.month === referenceMonth) ?? null;
  const first = days[0], last = days.at(-1);
  const daysSpan = first && last ? daysBetween(first.date, last.date) : 0;
  const hasData = days.length >= 2 && daysSpan > 0;
  const overallAnnualized = hasData && !first.missingValues && !last?.missingValues && first.adjusted > 0
    ? finite(((last!.adjusted - first.adjusted) / first.adjusted) / yearFraction(first.date, last!.date)) : null;
  const monthlyAnnualized = monthlyPeriod && monthlyPeriod.snapshotCount >= 2 &&
    monthlyPeriod.daysSpan >= MIN_MONTHLY_SPAN_DAYS && monthlyPeriod.returnRate !== null
    ? finite(monthlyPeriod.returnRate / yearFraction(monthlyPeriod.startDate, monthlyPeriod.endDate)) : null;
  return { monthlyAnnualized, overallAnnualized, referenceMonth, monthlyPeriod, daysSpan, hasData };
}

export function performanceTone(value: number | null, scale = 1) {
  const rounded = value === null ? 0 : Number((value * scale).toFixed(2));
  return !Number.isFinite(rounded) || rounded === 0 ? 'performance-neutral' : rounded > 0 ? 'performance-positive' : 'performance-negative';
}

/** Unknown values remain unknown, and values rounding to zero never show -0.00. */
export function formatGain(value: number | null, decimals = 2): string {
  if (value === null || !Number.isFinite(value)) return '—';
  const rounded = Number(value.toFixed(decimals));
  return (rounded < 0 ? '-' : '+') + Math.abs(rounded).toLocaleString('en-US', {
    minimumFractionDigits: decimals, maximumFractionDigits: decimals,
  });
}

export function formatReturnRate(rate: number | null, decimals = 2): string {
  if (rate === null || !Number.isFinite(rate * 100)) return '—';
  return formatGain(rate * 100, decimals) + '%';
}
