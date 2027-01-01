import { anySignal } from '../any-signal.mjs';
import {
  LIVE_ACTIVE_MS, LIVE_IDLE_MS, LIVE_SLACK_MS, VAR_POLL_MS, message, type DepthEntry, type VenueRuntime,
} from './engine-shared.ts';
import {
  MAX_DEPTH_MARKETS, depthAt, fetchEntropyMarkets, fetchRhMarkets, fetchVarListings, fetchXyzMarkets,
  type DepthSnapshot, type FetchLike, type TopPoint,
} from './feeds.ts';
import type { LivePosition } from './live.ts';
import {
  isLive, legKey, lighterMarket, regimeOf, varHourly, varMarket, varQuoteQty,
  type LegInfo, type LiveVenue, type MarketSpec, type PairInfo, type QuoteTarget, type Sample, type VarListing, type VenueId,
} from './model.ts';
import type { createDexRecording } from './recording.ts';
import { TOKEN_QUOTE_CONCURRENCY, TOKEN_QUOTE_MAX_AGE_MS, TOKEN_QUOTE_PHASE_MS, type TokenQuote, type VarQuoter } from './varquote.ts';
import type { LiveStats, PollStats, SourceState } from './views.ts';

interface MarketState {
  listings: Map<string, VarListing>;
  varMarkets: Map<string, MarketSpec>;
  /** Var 拉取最近一次从未就绪或故障（超过 3 分钟没成功）恢复的时刻。 */
  varHealthySince: number;
  readonly varSource: SourceState;
  readonly ages: number[];
  readonly lastLiveAt: Map<string, number>;
  lastPoll: PollStats | null;
  lastLive: LiveStats | null;
}

export function createMarketState(startedAt: number): MarketState {
  return {
    listings: new Map(), varMarkets: new Map(), varHealthySince: startedAt,
    varSource: { at: null, ok: null, error: null, count: 0 }, ages: [],
    lastLiveAt: new Map(), lastPoll: null, lastLive: null,
  };
}

type LegFields = { At: number; Mark: number | null; Index: number | null; Funding: number | null; Bid0: number; Ask0: number; Bid1k: number | null; Ask1k: number | null; Bid100k: number | null; Ask100k: number | null;
  BidRx: number | null; AskRx: number | null; RxAt: number | null; TkQty: number | null; TkReceivedAt: number | null; BidTk: number | null; AskTk: number | null; TkAt: number | null };

interface LiveMarketOptions {
  live: ReadonlyMap<LiveVenue, VenueRuntime>;
  now(): number;
  fetchImpl: FetchLike;
  setEntropyMarkets(markets: readonly MarketSpec[]): void;
  rebuildPairs(): void;
  updateLeadMarkets(): void;
}

export function createLiveMarket({ live, now, fetchImpl, setEntropyMarkets, rebuildPairs, updateLeadMarkets }: LiveMarketOptions) {
  /** 刷新一个行情流场所的目录（合约规格、手续费，以及自动配对规格核对用的标记价）。没有配对用到的场所也取目录，手动配对要从里面选。 */
  async function refreshCatalog(signal: AbortSignal, venue: LiveVenue = 'rh'): Promise<void> {
    const runtime = live.get(venue)!;
    runtime.catalog.at = now();
    try {
      runtime.markets = venue === 'entropy' ? await fetchEntropyMarkets(fetchImpl, signal)
        : venue === 'xyz' ? await fetchXyzMarkets(fetchImpl, signal)
        : (await fetchRhMarkets(fetchImpl, signal, venue)).map(market => lighterMarket(venue, market));
      runtime.bySymbol = new Map(runtime.markets.map(market => [market.symbol, market]));
      runtime.catalog.ok = now(); runtime.catalog.error = null; runtime.catalog.count = runtime.markets.length;
      if (venue === 'entropy') setEntropyMarkets(runtime.markets);
      rebuildPairs();
      updateLeadMarkets();
    } catch (error) { runtime.catalog.error = message(error); }
  }

  /** 只从当前订阅取深度；失效时保留上次可用的来源时刻供状态页显示。 */
  function refreshEntry(runtime: VenueRuntime, entry: DepthEntry, reuseMs = 0): DepthSnapshot | null {
    const snapshot = runtime.stream?.depth(entry.leg.market.id, reuseMs) ?? null;
    if (snapshot) { entry.at = snapshot.at; entry.error = null; } else entry.error = runtime.stream?.depthError(entry.leg.market.id) ?? '行情流未连接';
    return snapshot;
  }
  /** 刷新各场所订阅中的盘口快照（读行情流里的当前盘口，不发请求）。 */
  function refreshDepth(): void {
    for (const runtime of live.values()) for (const entry of runtime.depth.values()) refreshEntry(runtime, entry);
  }

  /** 行情流腿在 t 时刻的一档（带盘口冲击），以及判断时刻 decideAt 的一档；t 时刻没有可用一档为 null。 */
  function liveLeg(leg: LegInfo, t: number, decideAt: number, top?: TopPoint | null, depthReuseMs = 0): LegFields | null {
    const runtime = live.get(leg.venue as LiveVenue)!, stream = runtime.stream;
    const at = top === undefined ? stream?.topAt(leg.market.id, t) ?? null : top;
    if (!at) return null;
    const entry = runtime.depth.get(legKey(leg));
    const depth = depthAt(entry && refreshEntry(runtime, entry, depthReuseMs), at, t);
    const rx = decideAt === t ? at : stream?.topAt(leg.market.id, decideAt) ?? null;
    return {
      At: at.at, Mark: at.mark ?? leg.market.mark, Index: at.index ?? leg.market.index, Funding: at.funding ?? leg.market.fundingHourly,
      Bid0: at.bid, Ask0: at.ask, Bid1k: depth?.bid1k ?? null, Ask1k: depth?.ask1k ?? null, Bid100k: depth?.bid100k ?? null, Ask100k: depth?.ask100k ?? null,
      BidRx: rx?.bid ?? null, AskRx: rx?.ask ?? null, RxAt: rx?.at ?? null, BidTk: null, AskTk: null, TkAt: null, TkQty: null, TkReceivedAt: null,
    };
  }

  return { refreshCatalog, refreshDepth, liveLeg };
}

interface TokenQuoteOptions {
  quoter?: VarQuoter;
  held(): ReadonlyMap<string, LivePosition>;
  activeKeys(): ReadonlySet<string>;
  pairOf(key: string): PairInfo | undefined;
  listingOf(symbol: string): VarListing | undefined;
  strategyOf(position: LivePosition): QuoteTarget;
  paramsOf(key: string): QuoteTarget;
}

export function createTokenQuotes({ quoter, held, activeKeys, pairOf, listingOf, strategyOf, paramsOf }: TokenQuoteOptions) {
  /**
   * 给已启用或有持仓、带 Var 腿的配对各询一次 Var token 价，有持仓按该腿实际数量，空仓按配对名义金额与公开标记价折算。
   * 没有可用 token 时一个请求也不发；单个失败只少这一个配对的询价，原因在询价状态里。
   * 整个阶段有总时限，到点后没发出的不再发、在途的中止，这一轮用已经拿到的；写法没确认的类别与失败后暂停中的标的不询。
   */
  async function tokenQuotes(signal: AbortSignal, stats: PollStats): Promise<Map<string, TokenQuote>> {
    const result = new Map<string, TokenQuote>();
    if (!quoter?.usable()) return result;
    const jobs: (() => Promise<void>)[] = [], phase = anySignal([signal], TOKEN_QUOTE_PHASE_MS), open = held();
    const scheduled = new Map<VenueId, number>();
    for (const key of [...activeKeys()].sort()) {
      const pair = pairOf(key), varLeg = pair && [pair.a, pair.b].find(leg => leg.venue === 'var'), listing = varLeg && listingOf(varLeg.symbol);
      if (!pair || !varLeg || !listing) continue;
      if (!quoter.wants(pair.kind, varLeg.symbol)) { stats.tokenSkipped++; continue; }
      const venue = pair.a.venue === 'var' ? pair.b.venue : pair.a.venue;
      const count = scheduled.get(venue) ?? 0;
      if (count >= MAX_DEPTH_MARKETS) { stats.tokenSkipped++; continue; }
      scheduled.set(venue, count + 1);
      jobs.push(async () => {
        // 到了阶段时限，或这一轮里前面的请求让 token 不可用了（被拒、被拦截）：剩下的不再发。
        if (phase.aborted || !quoter.usable() || !quoter.wants(pair.kind, varLeg.symbol)) { stats.tokenSkipped++; return; }
        const position = open.get(key);
        const qty = varQuoteQty(position ? strategyOf(position) : paramsOf(key), pair.a.venue === 'var' ? 'a' : 'b', pair.ratio, listing.mark);
        if (!qty) { stats.tokenSkipped++; return; }
        await quoter.quote(pair.kind, varLeg.symbol, qty, phase, signal).then(quote => { result.set(key, quote); stats.tokenOk++; }, () => { stats.tokenFailed++; });
      });
    }
    const workers = Array.from({ length: Math.min(TOKEN_QUOTE_CONCURRENCY, jobs.length) }, async () => { for (let job = jobs.shift(); job; job = jobs.shift()) await job(); });
    await Promise.all(workers);
    return result;
  }

  return tokenQuotes;
}

function varLeg(listing: VarListing, token: TokenQuote | null): LegFields {
  const quote = listing.quote!;
  return {
    At: quote.at, Mark: listing.mark, Index: null, Funding: varHourly(listing.fundingRate),
    Bid0: quote.bid0, Ask0: quote.ask0, Bid1k: quote.bid1k, Ask1k: quote.ask1k, Bid100k: quote.bid100k, Ask100k: quote.ask100k,
    BidRx: null, AskRx: null, RxAt: null, BidTk: token?.bid ?? null, AskTk: token?.ask ?? null, TkAt: token?.at ?? null, TkQty: token?.qty ?? null, TkReceivedAt: token?.receivedAt ?? null,
  };
}

export function makeSample(pair: PairInfo, t: number, receivedAt: number, a: LegFields, b: LegFields): Sample {
  return {
    symbol: pair.key,
    t,
    receivedAt,
    decisionAt: null,
    captureKind: 'decision',
    regime: regimeOf(pair.kind, t),
    ratio: pair.ratio,
    aAt: a.At, aMark: a.Mark, aIndex: a.Index, aFunding: a.Funding,
    aBid0: a.Bid0, aAsk0: a.Ask0, aBid1k: a.Bid1k, aAsk1k: a.Ask1k, aBid100k: a.Bid100k, aAsk100k: a.Ask100k,
    aBidRx: a.BidRx, aAskRx: a.AskRx, aRxAt: a.RxAt,
    aTkQty: a.TkQty, aTkReceivedAt: a.TkReceivedAt, aBidTk: a.BidTk, aAskTk: a.AskTk, aTkAt: a.TkAt,
    bAt: b.At, bMark: b.Mark, bIndex: b.Index, bFunding: b.Funding,
    bBid0: b.Bid0, bAsk0: b.Ask0, bBid1k: b.Bid1k, bAsk1k: b.Ask1k, bBid100k: b.Bid100k, bAsk100k: b.Ask100k,
    bBidRx: b.BidRx, bAskRx: b.AskRx, bRxAt: b.RxAt,
    bTkQty: b.TkQty, bTkReceivedAt: b.TkReceivedAt, bBidTk: b.BidTk, bAskTk: b.AskTk, bTkAt: b.TkAt,
  } satisfies Sample;
}

interface SamplingOptions {
  market: MarketState;
  now(): number;
  fetchImpl: FetchLike;
  pairs(): readonly PairInfo[];
  activeKeys(): ReadonlySet<string>;
  rebuildVarPairs(): void;
  recording: Pick<ReturnType<typeof createDexRecording>, 'varFailure' | 'varQuotes'>;
  tokenQuotes: ReturnType<typeof createTokenQuotes>;
  liveLeg: ReturnType<typeof createLiveMarket>['liveLeg'];
  ingest(fresh: { pair: PairInfo; sample: Sample }[], blocked: Record<string, number>, cursors: Map<string, number>): number;
}

export function createMarketSampler({
  market, now, fetchImpl, pairs, activeKeys, rebuildVarPairs, recording, tokenQuotes, liveLeg, ingest,
}: SamplingOptions) {
  const { varSource, ages, lastLiveAt } = market;
  const lastQuoteAt = new Map<string, number>();

  /**
   * 每分钟一轮：拉 Var 报价，（有 token 时）询价；有 Var 腿的配对按报价时刻对齐另一腿当时的一档（盘口冲击取行情流的当前盘口），写库、计入基线（带 Var 腿的配对不开仓）。
   */
  async function pollVar(signal: AbortSignal): Promise<void> {
    varSource.at = now();
    let fetched: VarListing[] | null = null;
    try { fetched = await fetchVarListings(fetchImpl, signal, now); } catch (error) { varSource.error = message(error); }
    const receivedAt = now();
    const stats: PollStats = { at: receivedAt, listings: fetched?.length ?? 0, fresh: 0, unchanged: 0, noQuote: 0, noTop: 0, written: 0, noLive: 0, blocked: {}, tokenOk: 0, tokenFailed: 0, tokenSkipped: 0 };
    if (!fetched) { recording.varFailure(receivedAt); return; }
    if (varSource.ok === null || receivedAt - varSource.ok > 3 * VAR_POLL_MS) market.varHealthySince = receivedAt;
    varSource.ok = receivedAt; varSource.error = null; varSource.count = fetched.length;
    market.listings = new Map(fetched.map(listing => [listing.ticker, listing]));
    market.varMarkets = new Map(fetched.map(listing => [listing.ticker, varMarket(listing)]));
    rebuildVarPairs();
    const asked = await tokenQuotes(signal, stats);
    if (signal.aborted) return;
    const recorded = recording.varQuotes(asked, market.listings);
    const fresh: { pair: PairInfo; sample: Sample }[] = [];
    for (const pair of pairs()) {
      if (pair.identity === 'mismatch' || (pair.a.venue !== 'var' && pair.b.venue !== 'var')) continue;
      const varSide = pair.a.venue === 'var' ? pair.a : pair.b, other = pair.a.venue === 'var' ? pair.b : pair.a;
      const listing = market.listings.get(varSide.symbol), quote = listing?.quote;
      if (!listing || !quote) { stats.noQuote++; continue; }
      if (quote.at <= (lastQuoteAt.get(pair.key) ?? 0)) { stats.unchanged++; continue; }
      // 判断就发生在现在：记下这一刻对手腿的一档，回测按它复核信号。
      const decideAt = now(), otherLeg = liveLeg(other, quote.at, decideAt);
      if (!otherLeg) { stats.noTop++; continue; }
      if (otherLeg.BidRx === null) stats.noLive++;
      const token = asked.get(pair.key), tokenFresh = token && decideAt - token.at <= TOKEN_QUOTE_MAX_AGE_MS ? token : null;
      const varFields = varLeg(listing, tokenFresh ?? null);
      fresh.push({ pair, sample: pair.a.venue === 'var' ? makeSample(pair, quote.at, receivedAt, varFields, otherLeg) : makeSample(pair, quote.at, receivedAt, otherLeg, varFields) });
      ages.push(receivedAt - quote.at);
    }
    if (ages.length > 2000) ages.splice(0, ages.length - 2000);
    stats.fresh = fresh.length;
    stats.written = ingest(fresh, stats.blocked, lastQuoteAt);
    market.lastPoll = stats;
    await recorded;
  }

  /** 两腿都是行情流的配对：到期的（启用或有持仓的 5 秒，其余 20 秒）按本机当前时刻采一条，两腿都要有可用一档。 */
  function sampleLive(): LiveStats {
    const time = now(), active = activeKeys();
    const stats: LiveStats = { at: time, due: 0, written: 0, noTop: 0, blocked: {} };
    const fresh: { pair: PairInfo; sample: Sample }[] = [];
    for (const pair of pairs()) {
      if (pair.identity === 'mismatch' || !isLive(pair.a.venue) || !isLive(pair.b.venue)) continue;
      const interval = active.has(pair.key) ? LIVE_ACTIVE_MS : LIVE_IDLE_MS;
      if (time - (lastLiveAt.get(pair.key) ?? -Infinity) < interval - LIVE_SLACK_MS) continue;
      stats.due++;
      const a = liveLeg(pair.a, time, time), b = liveLeg(pair.b, time, time);
      if (!a || !b) { stats.noTop++; continue; }
      fresh.push({ pair, sample: makeSample(pair, time, time, a, b) });
    }
    stats.written = ingest(fresh, stats.blocked, lastLiveAt);
    // 每秒一检查，多数轮次没有到期的配对：状态里留最近一次有配对到期的那轮。
    if (stats.due > 0 || !market.lastLive) market.lastLive = stats;
    return stats;
  }

  return { pollVar, sampleLive };
}
