export interface QuoteClockReading {
  readonly wallAt: number;
  readonly monotonicAt: number;
}

export interface QuoteClockBasis {
  readonly epoch: number;
  readonly origin: QuoteClockReading;
  readonly quotesAfter: number;
  readonly stableAfter: number;
}

const CLOCK_STEP_MS = 250;
const CLOCK_STABILITY_MS = 1_000;
const shiftBetween = (from: QuoteClockReading, to: QuoteClockReading) =>
  (to.wallAt - from.wallAt) - (to.monotonicAt - from.monotonicAt);

export function crossedClockStep(from: QuoteClockReading, to: QuoteClockReading): boolean {
  return Math.abs(shiftBetween(from, to)) > CLOCK_STEP_MS;
}

export function createQuoteClock(onStep: () => void) {
  let basis: QuoteClockBasis | undefined;
  let last: QuoteClockReading | undefined;
  let lastTrusted: QuoteClockReading | undefined;
  let previousTrustedOrigin: QuoteClockReading | undefined;

  function beginCalibration(previous: QuoteClockBasis, reading: QuoteClockReading) {
    // The latest trusted reading may already reflect the lower offset. Keep the old
    // basis in the cutoff as well, so old source and receive times stay ambiguous.
    previousTrustedOrigin ??= lastTrusted ?? previous.origin;
    const project = (origin: QuoteClockReading) => origin.wallAt + (reading.monotonicAt - origin.monotonicAt);
    const previousWall = Math.max(project(previousTrustedOrigin), project(previous.origin), reading.wallAt);
    basis = {
      epoch: previous.epoch + 1, origin: reading,
      quotesAfter: Math.max(previous.quotesAfter, previousWall + CLOCK_STEP_MS),
      stableAfter: reading.monotonicAt + CLOCK_STABILITY_MS,
    };
    onStep();
  }

  function observe(reading: QuoteClockReading, initialize: true): QuoteClockBasis;
  function observe(reading: QuoteClockReading): QuoteClockBasis | undefined;
  function observe(reading: QuoteClockReading, initialize = false) {
    if (!basis) {
      if (initialize) basis = { epoch: 0, origin: reading, quotesAfter: -Infinity, stableAfter: -Infinity };
    } else if ((last && shiftBetween(last, reading) < -CLOCK_STEP_MS) ||
      (previousTrustedOrigin && crossedClockStep(basis.origin, reading))) {
      beginCalibration(basis, reading);
    } else if (previousTrustedOrigin && last && last.monotonicAt < basis.stableAfter && shiftBetween(basis.origin, reading) > 0) {
      // Keep the highest offset through the stabilization wait, before quotes can use it.
      basis = { ...basis, origin: reading };
    }
    last = reading;
    return basis;
  }

  return {
    observe,
    recover(reading: QuoteClockReading) {
      if (!basis || previousTrustedOrigin || shiftBetween(basis.origin, reading) >= 0) return false;
      beginCalibration(basis, reading);
      return true;
    },
    confirm(accepted: QuoteClockBasis, reading: QuoteClockReading) {
      if (basis !== accepted) return;
      lastTrusted = reading;
      previousTrustedOrigin = undefined;
    },
  };
}
