// 实时行情与公开 REST 共用。费率为小数，年化为百分数，时间为来源毫秒。
import { MAX_FUTURE_MS } from '../vendor/perpetual-stream.mjs';
import { fundingRateExpiresAt } from '../vendor/perpetual-funding-period.ts';

export function isFreshPerpTime(sourceAt: number | null | undefined, now: number): sourceAt is number {
  return typeof sourceAt === 'number' && Number.isSafeInteger(sourceAt) && sourceAt > 0
    && sourceAt <= now + MAX_FUTURE_MS && now - sourceAt <= 5 * 60_000;
}

export function annualizedFundingPct(rate8h: number | null): number | null {
  return rate8h === null ? null : rate8h * (8760 / 8) * 100;
}

export function normalizeFunding(
  raw: number | null,
  hours: number | null | undefined,
  source: string,
  sourceAt: number | null | undefined,
  now: number,
  nextFundingAt?: number | null,
  scheduleAt?: number,
  venueAt?: number,
) {
  const fundingAt = isFreshPerpTime(sourceAt, now) && now < fundingRateExpiresAt(sourceAt, hours ?? null, nextFundingAt, scheduleAt, venueAt) ? sourceAt : null;
  const fundingRateRaw = fundingAt !== null && raw !== null && Number.isFinite(raw) && Math.abs(raw) < 1 ? raw : null;
  const fundingIntervalHours = hours != null && hours > 0 && hours <= 168 ? hours : null;
  const rate = fundingRateRaw !== null && fundingIntervalHours !== null ? fundingRateRaw * (8 / fundingIntervalHours) : null;
  const fundingRate8h = rate !== null && Number.isFinite(annualizedFundingPct(rate)) ? rate : null;
  return {
    fundingAt,
    ...(nextFundingAt == null ? {} : { nextFundingAt }),
    fundingSource: source,
    fundingRateRaw,
    fundingIntervalHours,
    fundingRate8h,
    fundingAnnualizedPct: annualizedFundingPct(fundingRate8h),
  };
}
