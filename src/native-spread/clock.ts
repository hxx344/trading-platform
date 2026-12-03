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

  function observe(reading: QuoteClockReading, initialize: true): QuoteClockBasis;
  function observe(reading: QuoteClockReading): QuoteClockBasis | undefined;
  function observe(reading: QuoteClockReading, initialize = false) {
    if (!basis) {
      if (initialize) basis = { epoch: 0, origin: reading, quotesAfter: -Infinity, stableAfter: -Infinity };
    } else if ((last && shiftBetween(last, reading) < -CLOCK_STEP_MS) ||
      (previousTrustedOrigin && crossedClockStep(basis.origin, reading))) {
      // Keep the last trusted projection while a calibration is still being confirmed.
      // The newest plausible pre-step timestamp is ambiguous under the new offset.
      previousTrustedOrigin ??= lastTrusted ?? basis.origin;
      const previousWall = previousTrustedOrigin.wallAt + (reading.monotonicAt - previousTrustedOrigin.monotonicAt);
      basis = {
        epoch: basis.epoch + 1, origin: reading,
        quotesAfter: Math.max(basis.quotesAfter, Math.max(previousWall, reading.wallAt) + CLOCK_STEP_MS),
        stableAfter: reading.monotonicAt + CLOCK_STABILITY_MS,
      };
      onStep();
    }
    last = reading;
    return basis;
  }

  return {
    observe,
    confirm(accepted: QuoteClockBasis, reading: QuoteClockReading) {
      if (basis !== accepted) return;
      lastTrusted = reading;
      previousTrustedOrigin = undefined;
    },
  };
}
