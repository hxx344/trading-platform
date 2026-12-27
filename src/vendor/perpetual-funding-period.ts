import { MAX_FUTURE_MS } from './perpetual-stream.mjs';

/** First known settlement boundary after this observation. Missing clocks do not invent a payment schedule. */
export function fundingRateExpiresAt(
  fundingAt: number | undefined | null, intervalHours: number | null,
  next: number | undefined | null, scheduleAt?: number, venueAt?: number,
): number {
  if (!fundingAt || !next || !Number.isFinite(next)) return Infinity;
  // A new rate can arrive before the new countdown. The accepted venue clock disambiguates a capped
  // receive time across settlement, without extending the caller's ordinary age limit.
  const periodAt = venueAt !== undefined && Number.isSafeInteger(venueAt) && venueAt > fundingAt
    && venueAt - fundingAt <= MAX_FUTURE_MS ? venueAt : fundingAt;
  if (periodAt >= next) return Infinity;
  // A countdown can roll in the very same millisecond as the last quote, including two distinct venue
  // timestamps capped at one receive time. A rate at the new period start is already a valid replacement.
  if (scheduleAt !== undefined && scheduleAt >= fundingAt && intervalHours && intervalHours > 0 && intervalHours <= 168) {
    const start = next - Math.round(intervalHours * 3_600_000);
    if (periodAt < start) return start;
  }
  return next;
}
