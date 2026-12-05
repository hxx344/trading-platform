// DEX 进程内的逐笔录制（docs/dexspread.md 第 46、50 节）。录哪些腿由币种名单与分场所开关决定，与配对是否启用无关；
// 消费已采集的行情和已判定的信号，写入端的缓冲与 ACK 由 recorder 管理。
import type { BinanceRefPair } from './binance-ticks.ts';
import { VarLighterError } from './errors.ts';
import type { LiveStream } from './feeds.ts';
import { TOKEN_QUOTE_MAX_AGE_MS, VENUE_IDS, isHyperliquidVenue, parsePairKey, type LegInfo, type LiveVenue, type MarketSpec, type PairInfo, type Sample, type VarListing, type VenueId } from './model.ts';
import { RECORD_SETTINGS_KEY, RECORD_SYMBOLS_MAX, RECORD_VENUES, createTickRecorder, normalizeRecordSettings, readRecordSettings,
  type RecordSettings, type TickRecorderOptions, type TopQuote } from './recorder.ts';
import { parseScalpPairKey } from './scalp.ts';
import type { Baseline } from './stats.ts';
import type { VarLighterStore } from './store.ts';
import { ParamsError, type Decision, type SymbolParams } from './strategy.ts';
import { TICK_MAINTENANCE_MS, TICK_MAX_BYTES, TICK_MIN_FREE_BYTES, TICK_RETENTION_DAYS, type SignalOutcome } from './tick-store.ts';
import type { TokenQuote } from './varquote.ts';
import type { RecordLegMode, RecordingView } from './views.ts';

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
  /** 已启用或有持仓的配对键：只用于从旧版迁移名单，以及把 Var 按量询价归到在录的 Var 腿上。 */
  activeKeys(): Iterable<string>;
  pairOf(key: string): PairInfo | undefined;
  /** 当前全部配对：参考腿按含在录币种的配对匹配与核价。 */
  pairs(): Iterable<PairInfo>;
  /** 场所目录里这个代码的市场；没上架或目录还没取到时为 undefined。 */
  marketOf(venue: VenueId, symbol: string): MarketSpec | undefined;
  /** Lighter 场所的这个市场此刻是否订着完整盘口与 ticker（逐笔精度）；否则一档来自约每秒一批的全市场行情。 */
  depthOn?(venue: LiveVenue, marketId: number): boolean;
  /** 名单或开关变化后由引擎重排行情订阅，再回调 syncLegs；没给时直接 syncLegs。 */
  resync?(): void;
  scalpTargets?: () => readonly RecordingScalpTarget[];
  streamOf(venue: LiveVenue): Pick<LiveStream, 'running' | 'topAt' | 'topSource'> | null;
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
/** 名单迁移写库失败后，隔这么久再试；期间按算出的名单录。 */
export const RECORD_SEED_RETRY_MS = 30_000;

export function createDexRecording({ store, sink, activeKeys, pairOf, pairs, marketOf, depthOn, resync, scalpTargets, streamOf, varGapMs, now, log }: RecordingOptions) {
  let settings = normalizeRecordSettings(store.state<unknown>(RECORD_SETTINGS_KEY), log);
  const recorder = createTickRecorder({ sink, enabled: settings.enabled, log });
  let applying: Promise<void> = Promise.resolve();
  let marketLegs = new Map<string, string>();
  let varSymbols = new Map<string, number>(), nextSubscription = 0;
  let counts = emptyCounts();
  /** 此刻实际在录的币种（总开关关着或写入端没起时为空），到线信号按它过滤。 */
  let recorded: ReadonlySet<string> = new Set();
  let seedPending: { symbols: readonly string[]; retryAt: number } | null = null;
  /** Lighter 腿上一次同步时是否订着完整盘口；精度切换时给这条腿标一个断点。 */
  let legDepth = new Map<string, boolean>();

  /**
   * 旧版按「已启用或有持仓的配对」决定录什么。升级后第一次同步时把那一刻在录的币种写成名单，此后只由名单决定。
   * 目录还没取到的配对按键里的代码计入；写库失败时先按算出的名单录，隔 RECORD_SEED_RETRY_MS 再试，
   * 这个函数在行情订阅重排的同步路径上被反复调用，不能每次都重试写事务。
   */
  function symbolList(): readonly string[] {
    if (settings.symbols) return settings.symbols;
    // 没有录制库的实例不录，也不为它迁移名单（不往状态库写东西）。
    if (sink === null) return [];
    if (seedPending && now() < seedPending.retryAt && now() >= seedPending.retryAt - RECORD_SEED_RETRY_MS) return seedPending.symbols;
    const found = new Set<string>();
    for (const key of activeKeys()) {
      const pair = pairOf(key);
      if (pair) { if (pair.identity !== 'mismatch') { found.add(pair.a.symbol); found.add(pair.b.symbol); } continue; }
      const parsed = parsePairKey(key);
      if (parsed) { found.add(parsed.a.symbol); found.add(parsed.b.symbol); continue; }
      const scalp = parseScalpPairKey(key);
      if (scalp) found.add(scalp.entropy.symbol);
    }
    const symbols = [...found].sort().slice(0, RECORD_SYMBOLS_MAX), next: RecordSettings = { ...settings, symbols };
    try {
      const time = now();
      store.writeLiveTransaction(() => {
        store.setState(RECORD_SETTINGS_KEY, next, time);
        store.event(time, 'settings', null, `逐笔录制改为按币种名单：沿用升级时在录的 ${symbols.length} 个币种，此后启用或停用配对不再改变名单`);
      });
      settings = next; seedPending = null;
    } catch (error) {
      if (!seedPending) log(`varlighter: 录制的币种名单没有保存，稍后重试：${String(error instanceof Error ? error.message : error).slice(0, 200)}`);
      seedPending = { symbols, retryAt: now() + RECORD_SEED_RETRY_MS };
    }
    return symbols;
  }

  /** 名单里的币种在这个场所的市场（场所开关关着、总开关关着或写入端没起时为空），按名单顺序。引擎据此订阅行情。 */
  function markets(venue: LiveVenue): MarketSpec[] {
    try {
      if (!settings.enabled || !recorder.enabled() || !settings.venues[venue]) return [];
      return symbolList().flatMap(symbol => marketOf(venue, symbol) ?? []);
    } catch { return []; }
  }
  // 写入端首次返回旧库的源时间，此后跨线程重启和开关保留。读错时下次轮询重试。
  let varRecordedAt: Map<string, number> | null = null;
  let restoring: Promise<Map<string, number> | null> | null = null;

  function syncLegs(): void {
    try {
      const byMarket = new Map<string, string>(), polled = new Map<string, number>();
      const readers = new Map<string, (() => TopQuote | null) | null>();
      const refs: BinanceRefPair[] = [], arcusRefs: BinanceRefPair[] = [], nextCounts = emptyCounts(), nextDepth = new Map<string, boolean>();
      // 名单迁移不看开关：总开关关着时升级，重开后仍沿用升级那一刻在录的币种。
      const list = symbolList(), on = settings.enabled && recorder.enabled();
      const wanted = new Set(on ? list : []);
      for (const symbol of wanted) {
        for (const venue of VENUE_IDS) {
          if (!settings.venues[venue]) continue;
          const market = marketOf(venue, symbol);
          if (!market) continue;
          const name = `${venue}:${symbol}`;
          nextCounts[venue]++;
          if (venue === 'var') {
            polled.set(symbol, varSymbols.get(symbol) ?? ++nextSubscription);
            readers.set(name, null); // 只录真实轮询报价；每秒 flush 不给它补同价关键帧。
          } else {
            const id = market.id;
            if (!isHyperliquidVenue(venue)) {
              // 盘口逐笔与全市场行情（滞后数秒）是两种口径，切换处留一个断点，读的人能分段。
              const deep = depthOn?.(venue, id) ?? false, before = legDepth.get(name);
              nextDepth.set(name, deep);
              if (before !== undefined && before !== deep) recorder.markGap(name);
            }
            byMarket.set(`${venue}:${id}`, name);
            readers.set(name, () => {
              const stream = streamOf(venue);
              return stream?.running ? stream.topAt(id, now()) : null;
            });
          }
        }
      }
      if (wanted.size && (settings.venues.binance || settings.venues.arcus)) {
        for (const pair of pairs()) {
          if (pair.identity === 'mismatch' || (!wanted.has(pair.a.symbol) && !wanted.has(pair.b.symbol))) continue;
          const refPair: BinanceRefPair = { pair: pair.key, bases: [pair.a, pair.b].map(leg => ({ symbol: leg.symbol, mark: leg.market.mark })) };
          if (settings.venues.binance) refs.push(refPair);
          if (settings.venues.arcus) arcusRefs.push(refPair);
        }
      }
      if (wanted.size && settings.venues.binance && scalpTargets) {
        // 剥头皮配对的 Binance 腿带着指定的合约代码；Entropy 腿已在上面按名单纳入。
        for (const target of scalpTargets()) {
          if (!wanted.has(target.entropySymbol)) continue;
          refs.push({ pair: target.pairKey, binanceSymbol: target.binanceSymbol, bases: [{ symbol: target.entropySymbol, mark: target.entropyMark }] });
        }
      }
      recorded = wanted;
      legDepth = nextDepth;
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

  /**
   * 引擎在改盘口订阅之前调用：退订会让行情流立刻把一档改回全市场行情价并推送一次，
   * 断点要先标上，这一行才落在断点之后。syncLegs 随后看到的状态已一致，不会重复标。
   */
  function depthChanging(venue: LiveVenue, marketId: number, deep: boolean): void {
    const name = marketLegs.get(`${venue}:${marketId}`);
    if (name === undefined || legDepth.get(name) === deep) return;
    legDepth.set(name, deep);
    recorder.markGap(name);
  }

  function onTop(venue: LiveVenue, marketId: number, time: number): void {
    const name = marketLegs.get(`${venue}:${marketId}`);
    if (name === undefined) return;
    try {
      const stream = streamOf(venue), top = stream?.topAt(marketId, time);
      // 这一行就是刚到的那次推送：带上推送自带的交易所时间（第 63 节），没有的场所为 null。
      if (top) recorder.tick(name, top.bid, top.ask, time, null, null, stream?.topSource?.(marketId, top.at) ?? null);
    } catch { /* 录制不影响推送判断 */ }
  }

  function signal({ pair, sample, params, baseline, decision }: JudgedSample, outcome: SignalOutcome, reason: string | null): void {
    try {
      const legOn = (leg: LegInfo) => settings.venues[leg.venue] && recorded.has(leg.symbol);
      if (decision.kind !== 'open' || !settings.enabled || (!legOn(pair.a) && !legOn(pair.b))) return;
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

  function legMode(venue: VenueId, market: MarketSpec): RecordLegMode {
    if (!settings.venues[venue]) return 'off';
    if (venue === 'var') return 'poll';
    if (!streamOf(venue)?.running) return 'idle';
    return isHyperliquidVenue(venue) || depthOn?.(venue, market.id) ? 'tick' : 'stats';
  }

  function view(): RecordingView {
    // 名单还没从旧版迁移（服务刚起、尚未同步过）时不给这两项，页面据此显示「待迁移」而不是空名单。
    const symbols = settings.symbols;
    return {
      ...recorder.status(),
      available: sink !== null,
      settings: { enabled: settings.enabled, venues: { ...settings.venues }, ...(symbols ? { symbols: [...symbols] } : {}) },
      venueLegs: { ...counts },
      ...(symbols ? { symbols: symbols.map(symbol => ({
        symbol,
        legs: VENUE_IDS.flatMap(venue => { const market = marketOf(venue, symbol); return market ? [{ venue, mode: legMode(venue, market) }] : []; }),
      })) } : {}),
      policy: { retentionDays: TICK_RETENTION_DAYS, maxBytes: TICK_MAX_BYTES, minFreeBytes: TICK_MIN_FREE_BYTES, maintenanceMs: TICK_MAINTENANCE_MS },
    };
  }

  async function update(body: unknown): Promise<RecordingView> {
    if (sink === null) throw new VarLighterError(409, 'recording_unavailable', '当前服务未配置逐笔录制库');
    let next: RecordSettings;
    symbolList();
    // 名单还没迁移落库时不接受名单改动：否则会以空名单为底，把升级时在录的币种全部丢掉。
    if (!settings.symbols && typeof body === 'object' && body !== null && 'symbols' in body) {
      throw new VarLighterError(503, 'recording_list_unsaved', '录制币种名单还没有保存成功，请稍后再试');
    }
    try { next = readRecordSettings(body, settings); }
    catch (error) { if (error instanceof ParamsError) throw new VarLighterError(400, 'invalid_params', error.message); throw error; }
    const before = settings.symbols ?? [], after = next.symbols ?? before;
    const added = after.filter(symbol => !before.includes(symbol)), removed = before.filter(symbol => !after.includes(symbol));
    const changed = next.enabled !== settings.enabled || RECORD_VENUES.some(venue => next.venues[venue] !== settings.venues[venue]) || added.length > 0 || removed.length > 0;
    if (!changed && next.enabled === recorder.enabled()) return view();
    if (changed) {
      const time = now();
      const disabledVenues = RECORD_VENUES.filter(venue => !next.venues[venue]).join('、') || '无';
      const symbolNote = added.length || removed.length
        ? `；币种名单 ${after.length} 个${added.length ? `，加入 ${added.slice(0, 20).join('、')}` : ''}${removed.length ? `，移出 ${removed.slice(0, 20).join('、')}` : ''}`
        : '';
      store.writeLiveTransaction(() => {
        store.setState(RECORD_SETTINGS_KEY, next, time);
        store.event(time, 'settings', null, `逐笔录制开关已更新：总开关 ${next.enabled ? '开启' : '关闭'}，停录场所：${disabledVenues}${symbolNote}`);
      });
      settings = next;
    }
    if (!settings.enabled || !settings.venues.var) varSymbols = new Map();
    if (!settings.enabled) {
      marketLegs.clear();
      counts = emptyCounts();
      recorded = new Set();
    }
    // 排队期间可能已有更新的局部设置。等旧写入端退出后，按最新配置和此刻的活跃配对恢复。
    applying = applying.catch(() => {}).then(async () => {
      if (settings.enabled !== recorder.enabled()) await recorder.setEnabled(settings.enabled, now());
      if (settings.enabled !== recorder.enabled()) return;
      try { (resync ?? syncLegs)(); }
      catch (error) { log(`varlighter: 逐笔录制的行情订阅没有重排：${String(error instanceof Error ? error.message : error).slice(0, 200)}`); syncLegs(); }
    });
    await applying;
    return view();
  }

  function close(): Promise<void> {
    varSymbols = new Map();
    return recorder.close(now());
  }
  return { syncLegs, markets, depthChanging, onTop, signal, varFailure, varQuotes, view, update, flush: () => recorder.flush(now()), close };
}
