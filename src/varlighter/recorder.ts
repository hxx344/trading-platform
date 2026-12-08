// 实盘逐笔一档录制的主线程一侧（docs/dexspread.md 第 30 节）：把行攒进内存缓冲，由主循环每秒交给写入端。
// 这里的每个入口都不抛错、不做磁盘写：录制出任何问题只计数与限频记日志，不影响推送判断与下单。
import { Worker } from 'node:worker_threads';
import { createArcusTickFeed, type ArcusTickFeed, type ArcusTickStats } from './arcus-ticks.ts';
import { createBinanceTickFeed, type BinanceRefPair, type BinanceTickFeed, type BinanceTickStats } from './binance-ticks.ts';
import type { Connect, FetchLike } from './feeds.ts';
import { proxyEnvOnly } from './proxy-env.ts';
import type { VenueId } from './model.ts';
import { ParamsError } from './strategy.ts';
import { DAY_MS, TICK_MAINTENANCE_MS, TICK_RETENTION_DAYS, TICK_RETENTION_MAX_DAYS, TICK_RETENTION_MIN_DAYS, TICK_SEQ, createTickWriter, freeBytesOf, openTickStore, validRetentionMs,
  type SignalRow, type TickAck, type TickBatch, type TickRow, type TickStorageStatus } from './tick-store.ts';
import type { TickWorkerData, TickWorkerReply, TickWorkerRequest } from './tick-worker.ts';

export type RecordVenue = VenueId | 'binance' | 'arcus';
export const RECORD_VENUES: readonly RecordVenue[] = ['var', 'lighter', 'rh', 'entropy', 'xyz', 'binance', 'arcus'];
export const RECORD_SETTINGS_KEY = 'tickRecording';
/** 录制名单里的币种上限。 */
export const RECORD_SYMBOLS_MAX = 200;
const RECORD_SYMBOL = /^[A-Za-z0-9._-]{1,24}$/;
/**
 * symbols 是按币种录制的名单（第 50 节），顺序即 Lighter 盘口名额的先后；
 * 没有这一项表示还没从旧版「跟随启用配对」迁移，由录制模块首次同步时写入。
 * retentionDays 是页面设的保留天数；没有这一项（旧设置、从没改过）按 TICK_RETENTION_DAYS。
 */
export interface RecordSettings { enabled: boolean; venues: Record<RecordVenue, boolean>; symbols?: string[]; retentionDays?: number }
export const DEFAULT_RECORD_SETTINGS: RecordSettings = {
  enabled: true,
  venues: { var: true, lighter: true, rh: true, entropy: true, xyz: true, binance: true, arcus: true },
};

const isPlainObject = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value);
const cloneRecordSettings = (value: RecordSettings): RecordSettings => ({ enabled: value.enabled, venues: { ...value.venues }, ...(value.symbols ? { symbols: [...value.symbols] } : {}),
  ...(value.retentionDays !== undefined ? { retentionDays: value.retentionDays } : {}) });
const validRetentionDays = (value: unknown): value is number => typeof value === 'number' && Number.isInteger(value) && value >= TICK_RETENTION_MIN_DAYS && value <= TICK_RETENTION_MAX_DAYS;
/** 录制设置实际采用的保留天数。 */
export const recordRetentionDays = (settings: Pick<RecordSettings, 'retentionDays'>): number => settings.retentionDays ?? TICK_RETENTION_DAYS;
/** 页面提交的保留天数：只收 TICK_RETENTION_MIN_DAYS–TICK_RETENTION_MAX_DAYS 的整数。 */
export function readRetentionDays(value: unknown): number {
  if (!validRetentionDays(value)) throw new ParamsError(`保留天数须为 ${TICK_RETENTION_MIN_DAYS}–${TICK_RETENTION_MAX_DAYS} 的整数`);
  return value;
}

/** 校验并合并页面提交的录制开关配置（支持仅传 enabled、局部 venues 或局部 symbols patch；symbols 的值 true 加入名单、false 移出）。 */
export function readRecordSettings(value: unknown, base: RecordSettings = DEFAULT_RECORD_SETTINGS): RecordSettings {
  if (!isPlainObject(value)) throw new ParamsError('录制设置须为对象');
  const unknown = Object.keys(value).find(key => key !== 'enabled' && key !== 'venues' && key !== 'symbols' && key !== 'retentionDays');
  if (unknown) throw new ParamsError(`录制设置包含未知字段 ${unknown.slice(0, 40)}`);
  let enabled = base.enabled;
  if ('enabled' in value) {
    if (typeof value.enabled !== 'boolean') throw new ParamsError('录制总开关须为布尔值');
    enabled = value.enabled;
  }
  const venues = { ...base.venues };
  if ('venues' in value) {
    if (!isPlainObject(value.venues)) throw new ParamsError('场所录制开关须为对象');
    for (const [key, flag] of Object.entries(value.venues)) {
      if (!RECORD_VENUES.includes(key as RecordVenue)) throw new ParamsError(`未知录制场所 ${key.slice(0, 40)}`);
      if (typeof flag !== 'boolean') throw new ParamsError(`${key} 录制开关须为布尔值`);
      venues[key as RecordVenue] = flag;
    }
  }
  const retentionDays = 'retentionDays' in value ? readRetentionDays(value.retentionDays) : base.retentionDays;
  const retention = retentionDays !== undefined ? { retentionDays } : {};
  if (!('symbols' in value)) return { enabled, venues, ...(base.symbols ? { symbols: [...base.symbols] } : {}), ...retention };
  if (!isPlainObject(value.symbols)) throw new ParamsError('币种录制开关须为对象');
  const symbols = [...base.symbols ?? []];
  for (const [symbol, flag] of Object.entries(value.symbols)) {
    if (!RECORD_SYMBOL.test(symbol)) throw new ParamsError(`币种代码 ${symbol.slice(0, 40)} 无效`);
    if (typeof flag !== 'boolean') throw new ParamsError(`${symbol} 录制开关须为布尔值`);
    const index = symbols.indexOf(symbol);
    if (flag && index < 0) symbols.push(symbol);
    if (!flag && index >= 0) symbols.splice(index, 1);
  }
  if (symbols.length > RECORD_SYMBOLS_MAX) throw new ParamsError(`录制名单最多 ${RECORD_SYMBOLS_MAX} 个币种`);
  return { enabled, venues, symbols, ...retention };
}

/** 启动读取持久化的录制开关：缺项与新版本残留的未知场所键兼容回退默认值。 */
export function normalizeRecordSettings(raw: unknown, warn?: (line: string) => void): RecordSettings {
  if (raw === null || raw === undefined) return cloneRecordSettings(DEFAULT_RECORD_SETTINGS);
  if (!isPlainObject(raw)) {
    warn?.('varlighter: 已保存的录制开关配置无效，已回退默认全开');
    return cloneRecordSettings(DEFAULT_RECORD_SETTINGS);
  }
  const enabled = typeof raw.enabled === 'boolean' ? raw.enabled : true;
  if ('enabled' in raw && typeof raw.enabled !== 'boolean') warn?.('varlighter: 录制总开关配置无效，已回退默认开启');
  const venues = { ...DEFAULT_RECORD_SETTINGS.venues };
  if ('venues' in raw) {
    if (isPlainObject(raw.venues)) {
      for (const venue of RECORD_VENUES) {
        const flag = raw.venues[venue];
        if (typeof flag === 'boolean') venues[venue] = flag;
      }
    } else {
      warn?.('varlighter: 场所录制开关配置无效，已回退默认全开');
    }
  }
  let retention: { retentionDays?: number } = {};
  if ('retentionDays' in raw) {
    if (validRetentionDays(raw.retentionDays)) retention = { retentionDays: raw.retentionDays };
    else warn?.(`varlighter: 录制保留天数配置无效，已按默认 ${TICK_RETENTION_DAYS} 天`);
  }
  if (!('symbols' in raw)) return { enabled, venues, ...retention };
  // 名单无效时按空名单处理而不是重新迁移：不让损坏的值把录制悄悄接回启用配对。
  if (!Array.isArray(raw.symbols)) {
    warn?.('varlighter: 币种录制名单配置无效，已按空名单处理');
    return { enabled, venues, symbols: [], ...retention };
  }
  const symbols = [...new Set(raw.symbols.filter((item): item is string => typeof item === 'string' && RECORD_SYMBOL.test(item)))].slice(0, RECORD_SYMBOLS_MAX);
  if (symbols.length !== raw.symbols.length) warn?.('varlighter: 币种录制名单里的无效或重复项已忽略');
  return { enabled, venues, symbols, ...retention };
}

/** 连续这么久没有记录的腿补一条同价的关键帧。 */
export const TICK_KEYFRAME_MS = 60_000;
/** 缓冲与已交出未确认的行数上限；超出的丢弃并计数。 */
export const TICK_MAX_PENDING = 200_000;
/** 行情自带的交易所时间与本机时刻相差超过这么久就不记（第 63 节）：缺字段、单位不对或测试桩的占位值。 */
export const TICK_SRC_MAX_SKEW_MS = 600_000;
/** 工作线程退出后这么久才重新拉起。 */
export const TICK_RESPAWN_MS = 30_000;
/** 同一配对、结果、方向、原因（数字不计）的没开成的信号在这段时间里只记第一条。 */
export const SIGNAL_REPEAT_MS = 1_000;
const LOG_MS = 60_000, MAX_SIGNALS = 10_000, CLOSE_MS = 1_500;

export interface TopQuote { bid: number; ask: number; bidQty?: number | null; askQty?: number | null }
/** 状态视图里的录制状态（服务启动以来，只在内存）。 */
export interface RecordStats {
  on: boolean; legs: number; written: number; signals: number; dropped: number; pending: number;
  /** 成功 ACK 到达时最近一次主循环采样的时刻。 */ lastWriteAt: number | null;
  bytes: number | null; full: boolean; error: string | null;
  /** 工作线程独立回报的维护状态。null 表示本线程尚无报告，旧服务没有此项。 */ storage?: TickStorageStatus | null;
  /** Binance 合约参考腿（第 36 节）：写入端还没起这条腿、或写入端不带它时没有这一项。 */ binance?: BinanceTickStats;
  /** Arcus 合约参考腿（第 48 节）：写入端还没起这条腿、或写入端不带它时没有这一项。 */ arcus?: ArcusTickStats;
}
/** 写入端：post 返回 false 表示这一批没有交出去（由调用方计入丢弃）。 */
export interface TickSink {
  post(batch: TickBatch): boolean;
  /** 在录的配对（第 36 节），供写入端录 Binance 合约参考腿。 */
  refs?(pairs: readonly BinanceRefPair[]): void;
  /** 在录的配对（第 48 节），供写入端录 Arcus 合约参考腿。 */
  arcusRefs?(pairs: readonly BinanceRefPair[]): void;
  /** 主循环每秒给退出的参考腿线程一次恢复机会，即使两条 DEX 腿都没有待写行。 */
  retryRefs?(): void;
  /** 恢复 Var 源时间；正式服务由持有录制库的线程读取。 */
  varCursors?(): Promise<Map<string, number>>;
  /** 已保存的保留期改了：写入端从下一次维护起按它清理。 */
  retention?(ms: number): void;
  close(graceMs?: number): Promise<void>;
}
export interface TickSinkHandlers {
  ack(ack: TickAck): void;
  /** 写入端不可用。已在途且不会收到应答的批次只结算一次。 */ lost(reason?: string): void;
  log(line: string): void; binance?(stats: BinanceTickStats | null): void; arcus?(stats: ArcusTickStats | null): void; storage?(stats: TickStorageStatus | null): void;
  /** 此刻已保存的保留期（毫秒）：写入端建库或拉起线程时读一次，之后的改动经 TickSink.retention 送达。 */
  retentionMs?(): number;
}
export interface BinanceFeedDeps { connect: Connect; fetchImpl: FetchLike; now: () => number; monoNow: () => number; log: (line: string) => void }
export interface DirectTickRefs extends Pick<BinanceFeedDeps, 'connect' | 'fetchImpl'> { binance?: boolean; arcus?: boolean }

/** 在写入端里起 Binance 参考腿（第 36 节）：它自己的录制缓冲每秒直接写同一个库，断点、关键帧与游标的规则和两腿相同。 */
export function hostBinanceFeed(deps: BinanceFeedDeps, write: (batch: TickBatch) => TickAck, saveRefs: (rows: readonly { pair: string; leg: string }[], t: number) => void): BinanceTickFeed {
  const recorder = createTickRecorder({ sink: handlers => ({ post(batch) { handlers.ack(write(batch)); return true; }, async close() {} }), log: deps.log });
  return createBinanceTickFeed({ ...deps, recorder, saveRefs });
}

/** 在写入端里起 Arcus 参考腿（第 48 节）：它自己的录制缓冲每秒直接写同一个库，断点、关键帧与游标的规则和两腿相同。 */
export function hostArcusFeed(deps: BinanceFeedDeps, write: (batch: TickBatch) => TickAck, saveRefs: (rows: readonly { pair: string; leg: string }[], t: number) => void): ArcusTickFeed {
  const recorder = createTickRecorder({ sink: handlers => ({ post(batch) { handlers.ack(write(batch)); return true; }, async close() {} }), log: deps.log });
  return createArcusTickFeed({ ...deps, recorder, saveRefs });
}

const text = (error: unknown) => (error instanceof Error ? error.message : String(error)).slice(0, 200);

/** 进程内写入（测试/本地预览用）：同步写、同步应答。给了连接与请求依赖时按配置起 Binance / Arcus 参考腿，每次交批或 flush 时推进。 */
export function directTickSink(file: string, handlers: TickSinkHandlers, now: () => number, refs?: DirectTickRefs): TickSink {
  const initialRetention = handlers.retentionMs?.();
  const store = openTickStore(file), writer = createTickWriter(store, handlers.log, undefined, validRetentionMs(initialRetention) ? initialRetention : undefined, file === ':memory:' ? undefined : () => freeBytesOf(file));
  const writeMain = writer.recordingStream();
  const enableBinance = refs !== undefined && refs.binance !== false;
  const enableArcus = refs?.arcus === true;
  let closed = false, maintainedAt = -Infinity, feed: BinanceTickFeed | null = null, arcusFeed: ArcusTickFeed | null = null;
  const tickFeeds = (t: number) => {
    if (feed) { feed.tick(); handlers.binance?.({ ...feed.status(), reportedAt: t }); }
    if (arcusFeed) { arcusFeed.tick(); handlers.arcus?.({ ...arcusFeed.status(), reportedAt: t }); }
  };
  return {
    async varCursors() { return store.varCursors(); },
    retention(ms) {
      if (closed || !writer.setRetentionMs(ms)) return;
      maintainedAt = -Infinity;
    },
    post(batch) {
      if (closed) return false;
      const t = now();
      if (t - maintainedAt >= TICK_MAINTENANCE_MS) { maintainedAt = t; const report = writer.maintain(t); handlers.storage?.(report); }
      tickFeeds(t);
      handlers.ack(writeMain(batch));
      return true;
    },
    refs(pairs) {
      if (closed || !enableBinance || !refs) return;
      if (!feed && pairs.length) feed = hostBinanceFeed({ connect: refs.connect, fetchImpl: refs.fetchImpl, now, monoNow: now, log: handlers.log }, writer.recordingStream(), (rows, t) => store.saveRefs(rows, t));
      feed?.setPairs(pairs);
    },
    arcusRefs(pairs) {
      if (closed || !enableArcus || !refs) return;
      if (!arcusFeed && pairs.length) arcusFeed = hostArcusFeed({ connect: refs.connect, fetchImpl: refs.fetchImpl, now, monoNow: now, log: handlers.log }, writer.recordingStream(), (rows, t) => store.saveSourceRefs('arcus', rows, t));
      arcusFeed?.setPairs(pairs);
    },
    retryRefs() {
      if (!closed && (feed || arcusFeed)) tickFeeds(now());
    },
    async close() {
      if (!closed) {
        closed = true;
        try { feed?.close(); } finally {
          try { arcusFeed?.close(); } finally { store.close(); }
        }
      }
    },
  };
}

/** 工作线程写入：第一批（或第一份在录的配对）到来时才启动线程；线程退出后 TICK_RESPAWN_MS 内的批次不交出。 */
export function workerTickSink(file: string, handlers: TickSinkHandlers, now: () => number = Date.now,
  // 引擎向写入端传递的第四参供进程内参考腿使用。工作线程自行创建行情连接。
  _refs?: DirectTickRefs,
  startWorker = (tickFile: string, retentionMs?: number) => new Worker(new URL('./tick-worker.ts', import.meta.url), { workerData: { tickFile, ...(retentionMs !== undefined ? { retentionMs } : {}) } satisfies TickWorkerData, env: proxyEnvOnly(), execArgv: [], resourceLimits: { maxOldGenerationSizeMb: 192 } })): TickSink {
  let worker: Worker | null = null, closed = false, retryAt = -Infinity, closing: Promise<void> | null = null;
  const firstRetention = handlers.retentionMs?.();
  let retentionMs = validRetentionMs(firstRetention) ? firstRetention : undefined;
  let cursorRequestId = 0;
  /** 最近一份在录的配对：线程每次启动后先交给它。 */
  let refPairs: readonly BinanceRefPair[] = [];
  let arcusRefPairs: readonly BinanceRefPair[] = [];
  const spawn = (): Worker | null => {
    if (worker) return worker;
    if (now() < retryAt) return null;
    let started: Worker;
    try { started = startWorker(file, retentionMs); }
    catch (error) {
      retryAt = now() + TICK_RESPAWN_MS;
      const reason = `逐笔录制线程启动失败：${text(error)}`;
      handlers.lost(reason); handlers.log(`varlighter: ${reason}`); return null;
    }
    worker = started;
    started.on('message', (message: TickWorkerReply) => {
      if (worker !== started) return;
      try {
        if (message.type === 'ack') handlers.ack(message.ack); else if (message.type === 'log') handlers.log(message.line);
        else if (message.type === 'binance') handlers.binance?.(message.stats);
        else if (message.type === 'arcus') handlers.arcus?.(message.stats);
        else if (message.type === 'storage') handlers.storage?.(message.status);
      }
      catch { /* 应答处理出错不影响后续批次 */ }
    });
    started.on('error', error => handlers.log(`varlighter: 逐笔录制线程出错：${text(error)}`));
    started.on('exit', code => {
      if (worker !== started) return;
      worker = null;
      try { handlers.binance?.(null); } catch { /* 只是状态 */ }
      try { handlers.arcus?.(null); } catch { /* 只是状态 */ }
      try { handlers.storage?.(null); } catch { /* 只是状态 */ }
      if (closed) return;
      retryAt = now() + TICK_RESPAWN_MS;
      handlers.log(`varlighter: 逐笔录制线程退出（code ${code}），${TICK_RESPAWN_MS / 1000} 秒后重试`);
      try { handlers.lost(); } catch { /* 只是计数 */ }
    });
    if (refPairs.length) { try { started.postMessage({ type: 'refs', pairs: [...refPairs] } satisfies TickWorkerRequest); } catch { /* 下一次配对变化时再交 */ } }
    if (arcusRefPairs.length) { try { started.postMessage({ type: 'arcusRefs', pairs: [...arcusRefPairs] } satisfies TickWorkerRequest); } catch { /* 下一次配对变化时再交 */ } }
    return started;
  };
  return {
    post(batch) {
      if (closed) return false;
      const target = spawn();
      if (!target) return false;
      try { target.postMessage({ type: 'batch', batch } satisfies TickWorkerRequest); return true; }
      catch (error) { handlers.log(`varlighter: 逐笔录制批次没有交出：${text(error)}`); return false; }
    },
    refs(pairs) {
      if (closed) return;
      refPairs = pairs;
      // 线程刚启动时已经在 spawn 里收到这份配对；没有配对要录时不为此启动线程。
      const running = worker;
      if (running) { try { running.postMessage({ type: 'refs', pairs: [...pairs] } satisfies TickWorkerRequest); } catch (error) { handlers.log(`varlighter: 逐笔录制的配对没有交给线程：${text(error)}`); } }
      else if (pairs.length) spawn();
    },
    arcusRefs(pairs) {
      if (closed) return;
      arcusRefPairs = pairs;
      const running = worker;
      if (running) { try { running.postMessage({ type: 'arcusRefs', pairs: [...pairs] } satisfies TickWorkerRequest); } catch (error) { handlers.log(`varlighter: Arcus 逐笔录制的配对没有交给线程：${text(error)}`); } }
      else if (pairs.length) spawn();
    },
    retryRefs() {
      if (!closed && !worker && (refPairs.length || arcusRefPairs.length)) spawn();
    },
    retention(ms) {
      if (closed || !validRetentionMs(ms)) return;
      retentionMs = ms;
      // 没在跑的线程下次拉起时从 workerData 拿到这个值。
      const running = worker;
      if (running) { try { running.postMessage({ type: 'retention', ms } satisfies TickWorkerRequest); } catch (error) { handlers.log(`varlighter: 逐笔录制的保留期没有交给线程：${text(error)}`); } }
    },
    async varCursors() {
      const target = !closed && spawn();
      if (!target) throw new Error('录制线程暂不可用');
      const id = ++cursorRequestId;
      return new Promise<Map<string, number>>((resolve, reject) => {
        const cleanup = () => {
          clearTimeout(timer);
          target.off('message', reply);
          target.off('exit', exited);
        };
        const fail = (error: unknown) => { cleanup(); reject(error); };
        const exited = () => fail(new Error('录制线程已退出'));
        const reply = (message: TickWorkerReply) => {
          if (message.type !== 'varCursors' || message.id !== id) return;
          cleanup();
          if ('error' in message) reject(new Error(message.error)); else resolve(message.cursors);
        };
        const timer = setTimeout(() => fail(new Error('读取 Var 录制游标超时')), 5_000);
        timer.unref();
        target.on('message', reply);
        target.once('exit', exited);
        try { target.postMessage({ type: 'varCursors', id } satisfies TickWorkerRequest); }
        catch (error) { fail(error); }
      });
    },
    close(graceMs = CLOSE_MS) {
      if (closing) return closing;
      closed = true;
      const current = worker;
      if (!current) return closing = Promise.resolve();
      return closing = new Promise<void>(resolve => {
        let settled = false;
        const done = () => { if (settled) return; settled = true; clearTimeout(force); if (worker === current) worker = null; resolve(); };
        const force = setTimeout(() => { void current.terminate().then(done, done); }, graceMs);
        force.unref?.();
        current.once('exit', done);
        try { current.postMessage({ type: 'close' } satisfies TickWorkerRequest); } catch { void current.terminate().then(done, done); }
      });
    },
  };
}

interface LegState {
  read: (() => TopQuote | null) | null; ms: number; n: number; bid: number | null; ask: number | null; bidQty: number | null; askQty: number | null; at: number; seen: boolean;
  /** 最后入缓冲的行所属的批号，用来识别尚未确认的同毫秒序号。 */
  batch: number;
  /** 下一行之前要先记一条断点：这条腿刚开始录（进程启动、重新启用），或它前面有行没写进库。 */ gap: boolean;
}

export interface TickRecorderOptions {
  /** 建写入端；null 表示不录（没有库文件可写）。 */ sink: ((handlers: TickSinkHandlers) => TickSink) | null;
  /** 初始总开关状态；默认 true。设为 false 时不启动写入端。 */ enabled?: boolean;
  /** 已保存的保留期（毫秒）；默认 TICK_RETENTION_DAYS。 */ retentionMs?: number;
  log?: (line: string) => void; maxPending?: number;
}

export function createTickRecorder({ sink: makeSink, enabled: initialEnabled = true, retentionMs: initialRetention = TICK_RETENTION_DAYS * DAY_MS, log = () => {}, maxPending = TICK_MAX_PENDING }: TickRecorderOptions) {
  let retentionMs = initialRetention;
  const legs = new Map<string, LegState>();
  let ticks: TickRow[] = [], signals: SignalRow[] = [];
  // 下一批留在可补断点的缓冲中，直到写入端确认这一批。交易和行情入口从不等待 ACK。
  let inFlight: TickBatch | null = null;
  let nextSeq = 1;
  let closing: Promise<void> | null = null, onSettled: (() => void) | undefined;
  /** 最近一次记下的「被挡」信号：配对 → 方向与原因、时刻。 */
  const lastBlocked = new Map<string, { key: string; t: number }>();
  /** 失败批次释放的每腿至少一个缓冲名额，用来在已排队的首价之前补断点。 */
  const markGaps = (missing: readonly TickRow[], knownLegs?: readonly string[]): void => {
    const needGap = new Set(knownLegs ?? missing.map(row => row[0]));
    if (!needGap.size) return;
    const cursors = new Map<string, number>();
    // 失败批次里的接收序号不能当作库尾。Var 保留原来源游标，由旧键去重。
    for (const [key, k] of missing) {
      if (needGap.has(key)) cursors.set(key, key.startsWith('var:') ? k : -1);
    }
    const repaired: TickRow[] = [];
    for (const row of ticks) {
      const [key, k, bid] = row, previous = cursors.get(key);
      if (previous === undefined) { repaired.push(row); continue; }
      const start = k - k % TICK_SEQ;
      // 沿用原毫秒及原行顺序。时间较早的区间仍交给写入端按各场所的游标规则核实。
      const firstFree = previous >= start && previous < start + TICK_SEQ ? previous + 1 : start;
      const addGap = needGap.has(key) && bid !== null;
      const cursor = Math.max(k, firstFree + Number(addGap));
      if (cursor >= start + TICK_SEQ) {
        stats.dropped++;
        needGap.add(key);
        continue;
      }
      if (addGap) repaired.push([key, firstFree, null, null]);
      row[1] = cursor;
      repaired.push(row);
      cursors.set(key, cursor);
      needGap.delete(key);
      const state = legs.get(key);
      if (state && state.ms === Math.floor(cursor / TICK_SEQ)) state.n = Math.max(state.n, cursor % TICK_SEQ);
    }
    ticks = repaired;
    for (const key of needGap) {
      const state = legs.get(key);
      if (state) {
        state.gap = true;
        if (state.batch !== nextSeq && !key.startsWith('var:')) state.n = -1;
      }
    }
  };
  let logAt = -Infinity, clock = 0, closed = false, refsSent = '', arcusRefsSent = '';
  let workerError: string | null = null;
  let desiredEnabled = makeSink !== null && initialEnabled;
  let enabled = desiredEnabled;
  let sink: TickSink | null = null;
  let sinkGen = 0, stopping = false;
  let transition: Promise<void> | null = null;
  const stats: RecordStats = { on: enabled, legs: 0, written: 0, signals: 0, dropped: 0, pending: 0, lastWriteAt: null, bytes: null, full: false, error: null, storage: null };
  const note = (line: string, error: string): void => {
    stats.error = error;
    if (clock - logAt < LOG_MS) return;
    logAt = clock; log(line);
  };
  const openSink = (): void => {
    if (!makeSink || closed || !desiredEnabled) return;
    const gen = ++sinkGen;
    const handlers: TickSinkHandlers = {
      ack(ack) {
        if (gen !== sinkGen) return;
        const sent = inFlight;
        if (!sent || sent.seq !== ack.seq) return;
        workerError = null;
        inFlight = null;
        const lostRows = ack.tickLoss?.dropped ?? sent.ticks.length - ack.written;
        stats.written += ack.written; stats.signals += ack.signals; stats.dropped += lostRows + sent.signals.length - ack.signals;
        if (lostRows > 0) markGaps(sent.ticks, ack.tickLoss?.gapLegs);
        stats.bytes = ack.bytes; stats.full = ack.full;
        if (ack.written || ack.signals) stats.lastWriteAt = clock;
        if (ack.error) note(`varlighter: 逐笔录制写库失败：${ack.error}`, ack.error); else stats.error = null;
        onSettled?.();
      },
      lost(reason = '录制线程退出') {
        if (gen !== sinkGen) return;
        if (inFlight) {
          stats.dropped += inFlight.ticks.length + inFlight.signals.length;
          markGaps(inFlight.ticks); inFlight = null;
        }
        stats.storage = null; delete stats.binance; delete stats.arcus;
        if (!stopping) workerError = reason;
        onSettled?.();
      },
      binance(next) { if (gen !== sinkGen || stopping) return; if (next) stats.binance = next; else delete stats.binance; },
      arcus(next) { if (gen !== sinkGen || stopping) return; if (next) stats.arcus = next; else delete stats.arcus; },
      storage(next) { if (gen !== sinkGen || stopping) return; stats.storage = next; if (next) workerError = null; },
      retentionMs: () => retentionMs,
      log,
    };
    try {
      sink = makeSink(handlers);
      enabled = true;
      stats.on = true;
      workerError = null;
      stats.error = null;
    } catch (error) {
      sink = null;
      enabled = false;
      stats.on = false;
      stats.error = text(error);
      log(`varlighter: 逐笔录制没有启动：${text(error)}`);
    }
  };
  if (desiredEnabled) openSink();

  /** 追加一行并推进这条腿的游标；缓冲已满时丢弃，并让下一行之前先记断点。 */
  const qtyOrNull = (value: number | null | undefined): number | null => typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null;
  const srcOrNull = (value: number | null | undefined, t: number): number | null =>
    typeof value === 'number' && Number.isSafeInteger(value) && value > 0 && Math.abs(t - value) <= TICK_SRC_MAX_SKEW_MS ? value : null;
  function emit(key: string, state: LegState, t: number, bid: number | null, ask: number | null, bidQty: number | null = null, askQty: number | null = null, src: number | null = null): boolean {
    // 同一毫秒内按序号区分；时钟回拨时沿用上一条的毫秒，保证同一条腿的 k 单调递增。
    const sameMs = state.seen && t <= state.ms;
    // 在途的接收时间序号可能整批未落库。新缓冲先独立排位，写入端再接上真实库尾。
    const pendingSequence = inFlight?.seq === state.batch;
    const n = sameMs && (!pendingSequence || key.startsWith('var:')) ? state.n + 1 : 0;
    if (n >= TICK_SEQ || ticks.length + (inFlight?.ticks.length ?? 0) >= maxPending) { stats.dropped++; state.gap = true; return false; }
    if (!sameMs) state.ms = t;
    state.n = n;
    state.batch = nextSeq;
    state.seen = true;
    const bq = bid === null || ask === null ? null : qtyOrNull(bidQty);
    const aq = bid === null || ask === null ? null : qtyOrNull(askQty);
    // 交易所时间与调用方给的本机时刻 t 比较（不是回拨后沿用的 state.ms），断点行不带。
    const source = bid === null || ask === null ? null : srcOrNull(src, t), cursor = state.ms * TICK_SEQ + state.n;
    ticks.push(source !== null ? [key, cursor, bid, ask, bq, aq, source] : bq === null && aq === null ? [key, cursor, bid, ask] : [key, cursor, bid, ask, bq, aq]);
    return true;
  }
  /** 记一行；没写进缓冲时不更新这条腿「最后记下的价」，下一秒的核对会再补。 */
  function push(key: string, state: LegState, t: number, bid: number | null, ask: number | null, bidQty: number | null = null, askQty: number | null = null, src: number | null = null): boolean {
    if (state.gap) {
      // 缺口自描述：前面可能缺行时先记一条断点，读取方不会把缺口当成「价格没变」。
      if (!emit(key, state, t, null, null)) return false;
      state.gap = false; state.bid = null; state.ask = null; state.bidQty = null; state.askQty = null; state.at = t;
      if (bid === null) return true;
    }
    if (!emit(key, state, t, bid, ask, bidQty, askQty, src)) return false;
    const valid = bid !== null && ask !== null;
    state.bid = bid; state.ask = ask; state.bidQty = valid ? qtyOrNull(bidQty) : null; state.askQty = valid ? qtyOrNull(askQty) : null; state.at = t;
    return true;
  }

  function postBuffered(): void {
    if (!sink || inFlight || (!ticks.length && !signals.length)) return;
    const batch: TickBatch = { seq: nextSeq++, ticks, signals, freshTicks: true };
    ticks = []; signals = []; inFlight = batch;
    let posted = false;
    try { posted = sink.post(batch); } catch (error) { note(`varlighter: 逐笔录制交批失败：${text(error)}`, text(error)); }
    if (!posted && inFlight === batch) {
      inFlight = null; stats.dropped += batch.ticks.length + batch.signals.length; markGaps(batch.ticks);
    }
  }

  async function teardownSink(t: number, deadline: number): Promise<void> {
    clock = t;
    const target = sink;
    if (!target) {
      stats.dropped += ticks.length + signals.length; ticks = []; signals = [];
      return;
    }
    stopping = true;
    if (inFlight && (ticks.length || signals.length)) {
      const waitMs = Math.max(0, Math.ceil(deadline - performance.now()));
      await new Promise<void>(resolve => {
        const timeout = setTimeout(resolve, waitMs);
        onSettled = () => { clearTimeout(timeout); resolve(); };
      });
      onSettled = undefined;
    }
    postBuffered();
    stats.dropped += ticks.length + signals.length; ticks = []; signals = [];
    try { await target.close(Math.max(0, Math.ceil(deadline - performance.now()))); }
    catch (error) { log(`varlighter: 逐笔录制关闭失败：${text(error)}`); }
    sinkGen++;
    sink = null;
    stopping = false;
    if (inFlight) { stats.dropped += inFlight.ticks.length + inFlight.signals.length; markGaps(inFlight.ticks); inFlight = null; }
    stats.storage = null;
    delete stats.binance;
    delete stats.arcus;
  }

  return {
    enabled: (): boolean => enabled,
    /** 保存成功后调用：在跑的写入端立刻改用新值，之后新建的写入端从 handlers.retentionMs 读到它。 */
    setRetention(ms: number): void {
      retentionMs = ms;
      if (!sink || closed) return;
      try { sink.retention?.(ms); } catch (error) { log(`varlighter: 逐笔录制的保留期没有交给写入端：${text(error)}`); }
    },
    async varCursors(): Promise<Map<string, number>> {
      if (!sink || closed || !enabled) throw new Error('录制已停止');
      if (!sink.varCursors) throw new Error('写入端不能读取 Var 录制游标');
      return sink.varCursors();
    },
    /** 运行期切换总开关：同一时间只推进一次写入端启停，保证旧工作线程退出后才启动新线程。 */
    setEnabled(next: boolean, t: number): Promise<void> {
      if (!makeSink || closed) return Promise.resolve();
      clock = t;
      desiredEnabled = next;
      if (!next) {
        enabled = false;
        stats.on = false;
      }
      const prev = transition ?? Promise.resolve();
      const job = prev.catch(() => {}).then(async () => {
        if (closed) return;
        if (!desiredEnabled) {
          legs.clear();
          stats.legs = 0;
          refsSent = '';
          arcusRefsSent = '';
          lastBlocked.clear();
          workerError = null;
          stats.error = null;
          stats.storage = null;
          delete stats.binance;
          delete stats.arcus;
          if (sink) await teardownSink(t, performance.now() + CLOSE_MS);
          if (!desiredEnabled) { workerError = null; stats.error = null; }
          return;
        }
        if (!sink) openSink();
        else if (!enabled) { enabled = true; stats.on = true; workerError = null; stats.error = null; }
      }).finally(() => { if (transition === job) transition = null; });
      transition = job;
      return job;
    },
    /** 要录的腿：腿键 → 读当前一档的函数（null 表示由轮询入口直接调用 tick() 写入）。不在新表里的腿停止录制，新加的腿等下一次核对或轮询补第一条。 */
    setLegs(next: ReadonlyMap<string, (() => TopQuote | null) | null>): void {
      try {
        if (!enabled) return;
        for (const key of [...legs.keys()]) if (!next.has(key)) legs.delete(key);
        for (const [key, read] of next) {
          const state = legs.get(key);
          if (state) state.read = read; else legs.set(key, { read, ms: 0, n: 0, batch: nextSeq, bid: null, ask: null, bidQty: null, askQty: null, at: -Infinity, seen: false, gap: true });
        }
        stats.legs = legs.size;
      } catch { /* 录制不影响调用方 */ }
    },
    /** 在录的配对（第 36 节）：有变化才交给写入端。 */
    setRefPairs(pairs: readonly BinanceRefPair[]): void {
      if (!sink || closed || !enabled) return;
      try {
        const encoded = JSON.stringify(pairs);
        if (encoded === refsSent) return;
        refsSent = encoded;
        sink.refs?.(pairs);
      } catch { /* 录制不影响调用方 */ }
    },
    /** 在录的配对（第 48 节）：有变化才交给写入端录 Arcus 参考腿。 */
    setArcusRefPairs(pairs: readonly BinanceRefPair[]): void {
      if (!sink || closed || !enabled) return;
      try {
        const encoded = JSON.stringify(pairs);
        if (encoded === arcusRefsSent) return;
        arcusRefsSent = encoded;
        sink.arcusRefs?.(pairs);
      } catch { /* 录制不影响调用方 */ }
    },
    /** 行情流通知一档变化或轮询腿收到报价时调用；返回是否写入内存缓冲。src 是这次推送自带的交易所毫秒时间（第 63 节），没有不传。 */
    tick(key: string, bid: number, ask: number, t: number, bidQty: number | null = null, askQty: number | null = null, src: number | null = null): boolean {
      if (!sink || closed || !enabled) return false;
      try {
        const state = legs.get(key);
        return !!(state && bid > 0 && ask >= bid && push(key, state, t, bid, ask, bidQty, askQty, src));
      } catch { stats.dropped++; return false; }
    },
    /** 轮询腿单轮漏采时标记缺口，下一条报价到达时先按当时报价时刻写断点。 */
    markGap(key: string): void {
      if (!sink || closed || !enabled) return;
      try {
        const state = legs.get(key);
        if (state && state.bid !== null) state.gap = true;
      } catch { /* 录制不影响调用方 */ }
    },
    /** 轮询腿连续失联时立即写一条断点；仅在写入缺口断点时返回 true。 */
    gap(key: string, t: number): boolean {
      if (!sink || closed || !enabled) return false;
      try {
        const state = legs.get(key);
        return !!(state && state.bid !== null && push(key, state, t, null, null));
      } catch { stats.dropped++; return false; }
    },
    signal(row: SignalRow): void {
      if (!sink || closed || !enabled) return;
      try {
        // 被持续性原因挡住的配对每次一档变化都会判断一次：同一配对、结果、方向、原因在 SIGNAL_REPEAT_MS 内只记第一条。
        // 原因里的数字（偏离多少基点、已多少毫秒）逐笔在变，比较时不计。
        if (row.outcome !== 'opened') {
          const key = `${row.outcome}|${row.direction}|${String(row.reason).replace(/[\d.]+/g, '#')}`, last = lastBlocked.get(row.pair);
          if (last && last.key === key && row.t >= last.t && row.t - last.t < SIGNAL_REPEAT_MS) return;
          if (lastBlocked.size > 1_000) lastBlocked.clear();
          lastBlocked.set(row.pair, { key, t: row.t });
        } else lastBlocked.delete(row.pair);
        if (signals.length + (inFlight?.signals.length ?? 0) < MAX_SIGNALS) signals.push(row); else stats.dropped++;
      } catch { stats.dropped++; }
    },
    /** 主循环每秒调用：核对行情流每条腿（补点、断点、关键帧），再把缓冲（含轮询腿）交给写入端。 */
    flush(t: number): void {
      if (!sink || closed || !enabled) return;
      try {
        clock = t;
        sink.retryRefs?.();
        for (const [key, state] of legs) {
          if (!state.read) continue;
          let top: TopQuote | null = null;
          try { top = state.read(); } catch { top = null; }
          if (top && !(top.bid > 0 && top.ask >= top.bid)) top = null;
          if (!top) { if (state.bid !== null) push(key, state, t, null, null); continue; }
          const nextBidQty = qtyOrNull(top.bidQty), nextAskQty = qtyOrNull(top.askQty);
          if (state.gap || state.bid !== top.bid || state.ask !== top.ask || t - state.at >= TICK_KEYFRAME_MS) push(key, state, t, top.bid, top.ask, nextBidQty, nextAskQty);
        }
        postBuffered();
      } catch (error) { note(`varlighter: 逐笔录制交批失败：${text(error)}`, text(error)); }
    },
    status: (): RecordStats => ({ ...stats, error: workerError ?? stats.error, pending: ticks.length + signals.length + (inFlight?.ticks.length ?? 0) + (inFlight?.signals.length ?? 0) }),
    /** 最后一批也经过相同的应答和计数。等待前批与关线程共用停服宽限。 */
    close(t: number): Promise<void> {
      if (closing) return closing;
      closed = true; desiredEnabled = false; enabled = false; stats.on = false; clock = t;
      const deadline = performance.now() + CLOSE_MS;
      const inflightTransition = transition;
      if (!inflightTransition) {
        return closing = teardownSink(t, deadline);
      }
      return closing = (async () => {
        await inflightTransition.catch(() => {});
        await teardownSink(t, deadline);
      })();
    },
  };
}
export type TickRecorder = ReturnType<typeof createTickRecorder>;
