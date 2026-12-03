// DEX 进程内的逐笔录制（docs/dexspread.md 第 46 节）。消费已采集的行情和已判定的信号，写入端的缓冲与 ACK 由 recorder 管理。
import type { BinanceRefPair } from './binance-ticks.ts';
import { VarLighterError } from './errors.ts';
import type { LiveStream } from './feeds.ts';
import { TOKEN_QUOTE_MAX_AGE_MS, legKey, type LiveVenue, type PairInfo, type Sample, type VarListing, type VenueId } from './model.ts';
import { RECORD_SETTINGS_KEY, RECORD_VENUES, createTickRecorder, normalizeRecordSettings, readRecordSettings,
  type RecordSettings, type TickRecorderOptions, type TopQuote } from './recorder.ts';
import type { Baseline } from './stats.ts';
import type { VarLighterStore } from './store.ts';
import { ParamsError, type Decision, type SymbolParams } from './strategy.ts';
import { TICK_MAINTENANCE_MS, TICK_MAX_BYTES, TICK_MIN_FREE_BYTES, TICK_RETENTION_DAYS, type SignalOutcome } from './tick-store.ts';
import type { TokenQuote } from './varquote.ts';
import type { RecordingView } from './views.ts';

interface RecordingScalpTarget {
  pairKey: string;
  binanceSymbol: string;
  entropySymbol: string;
  entropyMark: number | null;
  marketId?: number;
}

interface RecordingOptions {
  store: Pick<VarLighterStore, 'state' | 'setState' | 'event' | 'writeLiveTransaction'>;
  sink: TickRecorderOptions['sink'];
  activeKeys(): Iterable<string>;
  pairOf(key: string): PairInfo | undefined;
  scalpTargets?: () => readonly RecordingScalpTarget[];
  streamOf(venue: LiveVenue): Pick<LiveStream, 'running' | 'topAt'> | null;
  varGapMs: number;
  now(): number;
  log(line: string): void;
}

interface JudgedSample {
  pair: PairInfo;
  sample: Sample;
  params: Pick<SymbolParams, 'entryBps'>;
  baseline: Pick<Baseline, 'median'> | null;
  decision: Decision;
}

const emptyCounts = (): Record<VenueId, number> => ({ var: 0, rh: 0, lighter: 0, entropy: 0, xyz: 0 });

export function createDexRecording({ store, sink, activeKeys, pairOf, scalpTargets, streamOf, varGapMs, now, log }: RecordingOptions) {
  let settings = normalizeRecordSettings(store.state<unknown>(RECORD_SETTINGS_KEY), log);
  const recorder = createTickRecorder({ sink, enabled: settings.enabled, log });
  let applying: Promise<void> = Promise.resolve();
  let marketLegs = new Map<string, string>();
  let varSymbols = new Map<string, number>(), nextSubscription = 0;
  let counts = emptyCounts();
  // 写入端首次返回旧库的源时间，此后跨线程重启和开关保留。读错时下次轮询重试。
  let varRecordedAt: Map<string, number> | null = null;
  let restoring: Promise<Map<string, number> | null> | null = null;

  function syncLegs(): void {
    try {
      const byMarket = new Map<string, string>(), polled = new Map<string, number>();
      const readers = new Map<string, (() => TopQuote | null) | null>();
      const refs: BinanceRefPair[] = [], arcusRefs: BinanceRefPair[] = [], nextCounts = emptyCounts();
      for (const key of settings.enabled && recorder.enabled() ? activeKeys() : []) {
        const pair = pairOf(key);
        if (!pair || pair.identity === 'mismatch') continue;
        if (settings.venues.binance || settings.venues.arcus) {
          const refPair: BinanceRefPair = { pair: pair.key, bases: [pair.a, pair.b].map(leg => ({ symbol: leg.symbol, mark: leg.market.mark })) };
          if (settings.venues.binance) refs.push(refPair);
          if (settings.venues.arcus) arcusRefs.push(refPair);
        }
        for (const leg of [pair.a, pair.b]) {
          const venue = leg.venue;
          if (!settings.venues[venue]) continue;
          const name = legKey(leg);
          if (!readers.has(name)) nextCounts[venue]++;
          if (venue === 'var') {
            if (!polled.has(leg.symbol)) polled.set(leg.symbol, varSymbols.get(leg.symbol) ?? ++nextSubscription);
            readers.set(name, null); // 只录真实轮询报价；每秒 flush 不给它补同价关键帧。
          } else {
            const id = leg.market.id;
            byMarket.set(`${venue}:${id}`, name);
            readers.set(name, () => {
              const stream = streamOf(venue);
              return stream?.running ? stream.topAt(id, now()) : null;
            });
          }
        }
      }
      if (settings.enabled && recorder.enabled() && scalpTargets) {
        for (const target of scalpTargets()) {
          if (settings.venues.binance) {
            refs.push({
              pair: target.pairKey,
              binanceSymbol: target.binanceSymbol,
              bases: [{ symbol: target.entropySymbol, mark: target.entropyMark }],
            });
          }
          if (settings.venues.entropy && target.marketId !== undefined) {
            const name = `entropy:${target.entropySymbol}`;
            if (!readers.has(name)) nextCounts.entropy++;
            const id = target.marketId;
            byMarket.set(`entropy:${id}`, name);
            readers.set(name, () => {
              const stream = streamOf('entropy');
              return stream?.running ? stream.topAt(id, now()) : null;
            });
          }
        }
      }
      marketLegs = byMarket;
      varSymbols = polled;
      counts = nextCounts;
      recorder.setLegs(readers);
      recorder.setRefPairs(refs);
      recorder.setArcusRefPairs(arcusRefs);
    } catch (error) {
      log(`varlighter: 逐笔录制的腿没有更新：${String(error instanceof Error ? error.message : error).slice(0, 200)}`);
    }
  }

  function onTop(venue: LiveVenue, marketId: number, time: number): void {
    const name = marketLegs.get(`${venue}:${marketId}`);
    if (name === undefined) return;
    try {
      const top = streamOf(venue)?.topAt(marketId, time);
      if (top) recorder.tick(name, top.bid, top.ask, time);
    } catch { /* 录制不影响推送判断 */ }
  }

  function signal({ pair, sample, params, baseline, decision }: JudgedSample, outcome: SignalOutcome, reason: string | null): void {
    try {
      if (decision.kind !== 'open' || !settings.enabled || (!settings.venues[pair.a.venue] && !settings.venues[pair.b.venue])) return;
      recorder.signal({ t: sample.t, pair: pair.key, direction: decision.direction, outcome, reason, deviation: decision.deviation,
        baseline: baseline?.median ?? null, entryBps: params.entryBps, aBid: sample.aBid0, aAsk: sample.aAsk0, bBid: sample.bBid0, bAsk: sample.bAsk0 });
    } catch { /* 录制不影响开平仓判断 */ }
  }

  function varGap(symbol: string, time: number): void {
    if (!varRecordedAt) return;
    const leg = `var:${symbol}`, lastAt = varRecordedAt.get(symbol);
    if (lastAt != null && time - lastAt > varGapMs) {
      if (recorder.gap(leg, time)) varRecordedAt.set(symbol, time);
    } else {
      recorder.markGap(leg);
    }
  }

  function varFailure(time: number): void {
    if (!settings.enabled || !settings.venues.var) return;
    for (const symbol of varSymbols.keys()) varGap(symbol, time);
  }

  async function varQuotes(asked: ReadonlyMap<string, TokenQuote>, listings: ReadonlyMap<string, VarListing>): Promise<void> {
    if (!settings.enabled || !settings.venues.var || !varSymbols.size) return;
    const subscribed = varSymbols, checkAt = now(), bestToken = new Map<string, TokenQuote>();
    for (const key of [...activeKeys()].sort()) {
      const pair = pairOf(key);
      if (!pair || pair.identity === 'mismatch') continue;
      const leg = pair.a.venue === 'var' ? pair.a : pair.b.venue === 'var' ? pair.b : null;
      if (!leg || !varSymbols.has(leg.symbol)) continue;
      const token = asked.get(key);
      if (!token || checkAt - token.at > TOKEN_QUOTE_MAX_AGE_MS || !(token.bid > 0 && token.ask >= token.bid)) continue;
      const prev = bestToken.get(leg.symbol);
      if (!prev || token.qty < prev.qty || (token.qty === prev.qty && token.at > prev.at)) bestToken.set(leg.symbol, token);
    }
    if (!varRecordedAt) {
      restoring ??= recorder.varCursors().catch(error => {
        log(`varlighter: 逐笔录制暂缓恢复 Var 游标：${String(error instanceof Error ? error.message : error).slice(0, 200)}`);
        return null;
      }).finally(() => { restoring = null; });
      const saved = await restoring;
      if (!saved) return;
      varRecordedAt ??= saved;
    }
    for (const [symbol, subscription] of subscribed) {
      // 恢复游标期间已停录或重新启用的腿，要等它下一轮自己的报价。
      if (varSymbols.get(symbol) !== subscription) continue;
      const leg = `var:${symbol}`, token = bestToken.get(symbol);
      const lastAt = varRecordedAt.get(symbol);
      if (token) {
        if ((lastAt == null || token.at > lastAt) && recorder.tick(leg, token.bid, token.ask, token.at)) varRecordedAt.set(symbol, token.at);
        continue;
      }
      const quote = listings.get(symbol)?.quote;
      if (quote && (lastAt == null || quote.at > lastAt)) {
        if (recorder.tick(leg, quote.bid0, quote.ask0, quote.at)) varRecordedAt.set(symbol, quote.at);
      } else if (!quote || (lastAt != null && checkAt - lastAt > varGapMs)) {
        varGap(symbol, checkAt);
      }
    }
  }

  function view(): RecordingView {
    return {
      ...recorder.status(),
      available: sink !== null,
      settings: { enabled: settings.enabled, venues: { ...settings.venues } },
      venueLegs: { ...counts },
      policy: { retentionDays: TICK_RETENTION_DAYS, maxBytes: TICK_MAX_BYTES, minFreeBytes: TICK_MIN_FREE_BYTES, maintenanceMs: TICK_MAINTENANCE_MS },
    };
  }

  async function update(body: unknown): Promise<RecordingView> {
    if (sink === null) throw new VarLighterError(409, 'recording_unavailable', '当前服务未配置逐笔录制库');
    let next: RecordSettings;
    try { next = readRecordSettings(body, settings); }
    catch (error) { if (error instanceof ParamsError) throw new VarLighterError(400, 'invalid_params', error.message); throw error; }
    const changed = next.enabled !== settings.enabled || RECORD_VENUES.some(venue => next.venues[venue] !== settings.venues[venue]);
    if (!changed && next.enabled === recorder.enabled()) return view();
    if (changed) {
      const time = now();
      const disabledVenues = RECORD_VENUES.filter(venue => !next.venues[venue]).join('、') || '无';
      store.writeLiveTransaction(() => {
        store.setState(RECORD_SETTINGS_KEY, next, time);
        store.event(time, 'settings', null, `逐笔录制开关已更新：总开关 ${next.enabled ? '开启' : '关闭'}，停录场所：${disabledVenues}`);
      });
      settings = next;
    }
    if (!settings.enabled || !settings.venues.var) varSymbols = new Map();
    if (!settings.enabled) {
      marketLegs.clear();
      counts = emptyCounts();
    }
    // 排队期间可能已有更新的局部设置。等旧写入端退出后，按最新配置和此刻的活跃配对恢复。
    applying = applying.catch(() => {}).then(async () => {
      if (settings.enabled !== recorder.enabled()) await recorder.setEnabled(settings.enabled, now());
      if (settings.enabled === recorder.enabled()) syncLegs();
    });
    await applying;
    return view();
  }

  function close(): Promise<void> {
    varSymbols = new Map();
    return recorder.close(now());
  }
  return { syncLegs, onTop, signal, varFailure, varQuotes, view, update, flush: () => recorder.flush(now()), close };
}
