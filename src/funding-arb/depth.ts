import { anySignal } from '../any-signal.mjs';
import { untilAborted } from '../until-aborted.ts';
import { depthEstimateExpired, type PerpetualDepthEstimate } from '../vendor/perpetual-execution.ts';
import { exitEstimateExpired, type PerpetualExitEstimate } from '../vendor/perpetual-exit.ts';
import { isSyntheticSpotVenue } from './strategies.ts';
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
  && a.assetKey === b.assetKey && a.venue !== b.venue
  && a.venue !== 'variational' && b.venue !== 'variational'
  && !isSyntheticSpotVenue(a.venue) && !isSyntheticSpotVenue(b.venue)
  && a.marketStatus === 'open' && b.marketStatus === 'open' && same(reader, a) && same(reader, b);

/** Only prioritised pairs reach the existing rate-limited book reader. A late book cannot replace a new listing. */
export function createArbDepth(source: () => DepthReader | null | undefined, now: () => number, stop: AbortSignal) {
  const cache = new Map<string, PerpetualDepthEstimate>();
  const pending = new Map<string, Promise<void>>();
  let rev = 0;
  const lookup = (a: Leg, b: Leg, usd: number) => {
    const hit = cache.size ? cache.get(key(a, b, usd)) : null;
    return hit && now() - hit.generatedAt < 30_000 ? hit : null;
  };
  function earliestExpiryAt(ts: number): number {
    let until = Infinity;
    for (const hit of cache.values()) {
      const age = Math.min(hit.staleAfterMs, 10_000);
      const edges = [
        hit.generatedAt + age,
        hit.generatedAt + 30_000,
        hit.long?.sourceTime ? hit.long.sourceTime + age : Infinity,
        hit.short?.sourceTime ? hit.short.sourceTime + age : Infinity,
        hit.long?.receivedAt ? hit.long.receivedAt + age : Infinity,
        hit.short?.receivedAt ? hit.short.receivedAt + age : Infinity,
      ];
      for (const edge of edges) {
        if (edge >= ts && edge < until) until = edge;
      }
    }
    return until;
  }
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
      rev++;
    }).catch(() => { if (cache.delete(k)) rev++; }).finally(() => pending.delete(k));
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
      if (stop.aborted || !eligible(reader, a, b) || !long?.vwap || !short?.vwap || exitEstimateExpired(result, now())
        || result.position.quantity !== quantity || long.action !== 'sell' || short.action !== 'buy'
        || long.symbol !== sell.contractSymbol || long.exchange !== sell.venue
        || short.symbol !== buy.contractSymbol || short.exchange !== buy.venue) return null;
      const times = [long.sourceTime, short.sourceTime, long.receivedAt, short.receivedAt];
      const at = Math.min(...times);
      if (Math.max(...times) - at > 5_000) return null;
      // 仅完整可信的两侧盘口可以证明容量不足。单腿缺失、数量与容量矛盾均按缺数处理。
      for (const leg of [long, short]) {
        const expected = Math.min(quantity, leg.capacityQuantity);
        if (leg.quoteCurrency !== 'USDT' || !leg.vwap || !Number.isFinite(leg.vwap) || leg.vwap <= 0
          || !Number.isFinite(leg.capacityQuantity) || !(expected > 0) || !Number.isFinite(leg.filledQuantity)
          || Math.abs(leg.filledQuantity / expected - 1) > 1e-8
          || leg.complete !== (quantity - expected <= quantity * 1e-8)) return null;
      }
      if (result.bookComplete !== (long.complete && short.complete)) return null;
      if (!result.bookComplete) return 'unfilled';
      return side === 'open' ? { longPrice: short.vwap, shortPrice: long.vwap, at }
        : { longPrice: long.vwap, shortPrice: short.vwap, at };
    } catch { return null; }
  };
  return { lookup, inspect, tracking, revision: () => rev, hasEntries: () => cache.size > 0, earliestExpiryAt };
}
