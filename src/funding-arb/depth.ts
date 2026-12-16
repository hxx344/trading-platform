import { anySignal } from '../any-signal.mjs';
import { untilAborted } from '../until-aborted.ts';
import { depthEstimateExpired, type PerpetualDepthEstimate } from '../vendor/perpetual-execution.ts';
import type { PerpetualExitEstimate } from '../vendor/perpetual-exit.ts';
import { legIdentity, type TrackingDepth } from './tracking.ts';
import type { FundingArbVenueLeg as Leg } from './types.ts';

export interface DepthReader {
  running(): boolean;
  depth?(input: unknown): Promise<PerpetualDepthEstimate>;
  exit?(input: unknown): Promise<PerpetualExitEstimate>;
  legContract?(venue: string, symbol: string): { identity: string; listedAt?: number | null } | null;
}

const contract = (leg: Leg) => ({ exchange: leg.venue, symbol: leg.contractSymbol });
const identifiers = new WeakMap<Leg, string>();
function identity(leg: Leg) {
  let id = identifiers.get(leg);
  if (!id) identifiers.set(leg, id = legIdentity(leg));
  return id;
}
const key = (a: Leg, b: Leg, usd: number) => identity(a) + '\0' + identity(b) + '\0' + usd;
const same = (reader: DepthReader, leg: Leg) => {
  if (!reader.legContract) return true;
  const market = reader.legContract(leg.venue, leg.contractSymbol);
  return !!market && market.identity === leg.historyIdentity && (market.listedAt ?? null) === (leg.listedAt ?? null);
};
const eligible = (reader: DepthReader, a: Leg, b: Leg) => reader.running()
  && a.assetKey === b.assetKey && a.venue !== b.venue && a.venue !== 'variational' && b.venue !== 'variational'
  && a.marketStatus === 'open' && b.marketStatus === 'open' && same(reader, a) && same(reader, b);

/** Only prioritised pairs reach the existing rate-limited book reader. A late book cannot replace a new listing. */
export function createArbDepth(source: () => DepthReader | null | undefined, now: () => number, stop: AbortSignal) {
  const cache = new Map<string, PerpetualDepthEstimate>();
  const pending = new Map<string, Promise<void>>();
  const lookup = (a: Leg, b: Leg, usd: number) => {
    const hit = cache.size ? cache.get(key(a, b, usd)) : null;
    return hit && now() - hit.generatedAt < 30_000 ? hit : null;
  };
  function inspect(a: Leg, b: Leg, usd: number) {
    const reader = source();
    if (stop.aborted || !reader?.depth || !eligible(reader, a, b)) return;
    const k = key(a, b, usd);
    const hit = cache.get(k);
    if (hit && !depthEstimateExpired(hit, now()) && now() - hit.generatedAt < 4000) return;
    const prior = pending.get(k);
    if (prior || pending.size >= 3) return prior;
    const request = untilAborted(reader.depth({ long: contract(a), short: contract(b), notional: usd }),
      anySignal([stop], 4000)).then(result => {
      if (stop.aborted || !eligible(reader, a, b)) return;
      cache.delete(k);
      if (cache.size >= 64) cache.delete(cache.keys().next().value!);
      cache.set(k, result);
    }).catch(() => { cache.delete(k); }).finally(() => pending.delete(k));
    pending.set(k, request);
    return request;
  }
  // The exit reader walks both sides for an exact base quantity. Reversing the sides prices entry
  // at the same quantity. Only book VWAPs enter the simulation, never its illustrative PnL.
  const tracking: TrackingDepth = async (a, b, _usd, side, quantity) => {
    const reader = source();
    if (stop.aborted || !reader?.exit || !eligible(reader, a, b) || a.quoteCurrency !== 'USDT' || b.quoteCurrency !== 'USDT') return null;
    const [sell, buy] = side === 'open' ? [b, a] : [a, b];
    if (!sell.bid || !buy.ask) return null;
    try {
      const result = await untilAborted(reader.exit({
        long: contract(sell), short: contract(buy), quantity,
        entryLongPrice: sell.bid, entryShortPrice: buy.ask, entryFeePaid: 0, settledFunding: 0, capital: null,
      }), anySignal([stop], 5000));
      const { long, short } = result;
      if (!eligible(reader, a, b) || !result.bookComplete || !long?.vwap || !short?.vwap
        || long.symbol !== sell.contractSymbol || long.exchange !== sell.venue || short.symbol !== buy.contractSymbol || short.exchange !== buy.venue
        || [long, short].some(leg => !leg.complete || Math.abs(leg.filledQuantity / quantity - 1) > 1e-8)) return null;
      const at = Math.min(long.sourceTime, short.sourceTime, long.receivedAt, short.receivedAt);
      const times = [long.sourceTime, short.sourceTime, long.receivedAt, short.receivedAt];
      if (!times.every(Number.isFinite) || Math.max(...times) - at > 5_000 || now() - at > 10_000
        || Math.max(...times) > now() + 5_000 || ![long.vwap, short.vwap].every(p => Number.isFinite(p) && p > 0)) return null;
      return side === 'open' ? { longPrice: short.vwap, shortPrice: long.vwap, at }
        : { longPrice: long.vwap, shortPrice: short.vwap, at };
    } catch { return null; }
  };
  return { lookup, inspect, tracking };
}
