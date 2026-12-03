import { meetsThreshold, spreadPrices, type NativeBooks, type NativeOpenStrategyId } from '../native-contracts.ts';

/** Decides whether an already validated pair of books meets the immediate opening threshold. */
export function decideNativeOpen(books: NativeBooks, openPercent: string) {
  if (!meetsThreshold('open', books, openPercent)) return null;
  return { action: 'open' as const, reason: 'open_threshold' as const, bounds: spreadPrices('open', books) };
}

export interface NativeOpenObservation {
  readonly books: NativeBooks;
  readonly at: number;
  /** Exclusive end of the already validated pair's freshness window. */
  readonly validUntil: number;
  readonly generations: readonly [number, number];
}

type OpenCheck = (observation: NativeOpenObservation) => ReturnType<typeof decideNativeOpen>;
interface OpenStrategy {
  readonly needsContinuity: boolean;
  create(openPercent: string): OpenCheck;
}

function immediate(openPercent: string): OpenCheck {
  return frame => frame.at < frame.validUntil ? decideNativeOpen(frame.books, openPercent) : null;
}

function sustained(openPercent: string, holdMs: number): OpenCheck {
  const check = immediate(openPercent);
  let previous: NativeOpenObservation | undefined;
  let since: number | undefined;
  return frame => {
    if (previous && (frame.at < previous.at || frame.at >= previous.validUntil ||
      frame.generations[0] !== previous.generations[0] || frame.generations[1] !== previous.generations[1])) since = undefined;
    previous = frame;
    const intent = check(frame);
    if (!intent) { since = undefined; return null; }
    since ??= frame.at;
    return frame.at - since >= holdMs ? intent : null;
  };
}

const openStrategies = {
  immediate: { needsContinuity: false, create: immediate },
  'sustained-30s': { needsContinuity: true, create: (openPercent: string) => sustained(openPercent, 30_000) },
} satisfies Record<NativeOpenStrategyId, OpenStrategy>;

export function nativeOpenStrategy(id: NativeOpenStrategyId = 'immediate'): OpenStrategy {
  return openStrategies[id];
}
