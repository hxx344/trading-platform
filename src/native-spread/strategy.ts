import { meetsThreshold, spreadPrices, type NativeBooks, type NativeOpenStrategyId } from '../native-contracts.ts';
import type { Quote } from '../contracts.ts';

/** Decides whether an already validated pair of books meets the immediate opening threshold. */
export function decideNativeOpen(books: NativeBooks, openPercent: string) {
  if (!meetsThreshold('open', books, openPercent)) return null;
  return { action: 'open' as const, reason: 'open_threshold' as const, bounds: spreadPrices('open', books) };
}

export interface NativeOpenTime {
  readonly wallAt: number;
  /** Exclusive wall-clock end of the already validated pair's freshness window. */
  readonly wallValidUntil: number;
  readonly monotonicAt: number;
  /** Exclusive end of the earlier leg's captured monotonic lifetime. */
  readonly monotonicValidUntil: number;
}

export interface NativeOpenObservation extends NativeOpenTime {
  readonly books: NativeBooks;
  readonly generations: readonly [number, number];
  readonly advanced: boolean;
}

/** Check the earlier quote interval against the deadlines captured on both clocks. */
export function coversNextObservation(previous: NativeOpenTime, next: Pick<NativeOpenTime, 'wallAt' | 'monotonicAt'>): boolean {
  return next.wallAt >= previous.wallAt && next.wallAt < previous.wallValidUntil &&
    next.monotonicAt >= previous.monotonicAt && next.monotonicAt < previous.monotonicValidUntil;
}

type SourceQuote = Quote & { sourceTime: number };

/** A duplicate retains its original receive time, even when the transport delivers it again. */
export function checkOpenSource(incoming: Quote, previous?: SourceQuote): { book: SourceQuote; advanced: boolean } | null {
  if (incoming.sourceTime === null) return null;
  const book = { ...incoming, sourceTime: incoming.sourceTime };
  if (!previous || previous.connectionGeneration !== book.connectionGeneration) return { book, advanced: true };
  const sequenceDelta = book.sequence === null || previous.sequence === null ? 0 : book.sequence - previous.sequence;
  if (book.sourceTime < previous.sourceTime || sequenceDelta < 0) return null;
  const advanced = book.sourceTime > previous.sourceTime || sequenceDelta > 0;
  if (!advanced && (book.bid !== previous.bid || book.ask !== previous.ask)) return null;
  book.sequence ??= previous.sequence;
  if (!advanced) book.receivedAt = Math.min(book.receivedAt, previous.receivedAt);
  return { book, advanced };
}

type OpenCheck = (observation: NativeOpenObservation) => ReturnType<typeof decideNativeOpen>;
interface OpenStrategy {
  readonly needsContinuity: boolean;
  create(openPercent: string): OpenCheck;
}

function immediate(openPercent: string): OpenCheck {
  return frame => frame.wallAt < frame.wallValidUntil && frame.monotonicAt < frame.monotonicValidUntil
    ? decideNativeOpen(frame.books, openPercent) : null;
}

function sustained(openPercent: string, holdMs: number): OpenCheck {
  const check = immediate(openPercent);
  let previous: NativeOpenObservation | undefined;
  let since: number | undefined;
  return frame => {
    if (previous && (!coversNextObservation(previous, frame) ||
      frame.generations[0] !== previous.generations[0] || frame.generations[1] !== previous.generations[1])) {
      since = undefined; previous = undefined;
    }
    const intent = check(frame);
    if (!intent) { since = undefined; previous = undefined; return null; }
    if (!frame.advanced) return null;
    previous = frame;
    since ??= frame.monotonicAt;
    return frame.monotonicAt - since >= holdMs ? intent : null;
  };
}

const openStrategies = {
  immediate: { needsContinuity: false, create: immediate },
  'sustained-30s': { needsContinuity: true, create: (openPercent: string) => sustained(openPercent, 30_000) },
} satisfies Record<NativeOpenStrategyId, OpenStrategy>;

export function nativeOpenStrategy(id: NativeOpenStrategyId = 'immediate'): OpenStrategy {
  return openStrategies[id];
}
