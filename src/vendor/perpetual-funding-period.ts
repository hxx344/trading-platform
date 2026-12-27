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
  // An independently observed countdown establishes the current period, not the order of receipt.
  // A late pre-settlement rate can follow a newer countdown capped at the local clock. A projection
  // without a countdown timestamp supplies only its explicit next boundary (no inferred prior one).
  if (scheduleAt !== undefined && Number.isSafeInteger(scheduleAt) && scheduleAt > 0 && intervalHours && intervalHours > 0 && intervalHours <= 168) {
    const start = next - Math.round(intervalHours * 3_600_000);
    if (periodAt < start) return start;
  }
  return next;
}
