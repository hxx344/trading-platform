/** First known settlement boundary after this observation. Missing clocks do not invent a payment schedule. */
export function fundingRateExpiresAt(
  fundingAt: number | undefined | null, intervalHours: number | null,
  next: number | undefined | null, scheduleAt?: number,
): number {
  // A new rate can arrive before the new countdown. The old boundary cannot invalidate that rate.
  if (!fundingAt || !next || !Number.isFinite(next) || fundingAt >= next) return Infinity;
  // Conversely, a countdown-only update may already describe the following period.
  if (scheduleAt !== undefined && scheduleAt > fundingAt && intervalHours && intervalHours > 0 && intervalHours <= 168) {
    const start = next - Math.round(intervalHours * 3_600_000);
    if (fundingAt < start) return start;
  }
  return next;
}
