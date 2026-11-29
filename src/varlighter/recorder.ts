// 实盘逐笔一档录制的主线程一侧（docs/dexspread.md 第 30 节）：把行攒进内存缓冲，由主循环每秒交给写入端。
// 这里的每个入口都不抛错、不做磁盘写：录制出任何问题只计数与限频记日志，不影响推送判断与下单。
import { Worker } from 'node:worker_threads';
import { TICK_SEQ, createTickWriter, openTickStore, type SignalRow, type TickAck, type TickBatch, type TickRow } from './tick-store.ts';
import type { TickWorkerData, TickWorkerReply, TickWorkerRequest } from './tick-worker.ts';

/** 连续这么久没有记录的腿补一条同价的关键帧。 */
export const TICK_KEYFRAME_MS = 60_000;
/** 缓冲与已交出未确认的行数上限；超出的丢弃并计数。 */
export const TICK_MAX_PENDING = 200_000;
/** 工作线程退出后这么久才重新拉起。 */
export const TICK_RESPAWN_MS = 30_000;
const LOG_MS = 60_000, MAX_SIGNALS = 10_000;

export interface TopQuote { bid: number; ask: number }
/** 状态视图里的录制状态（服务启动以来，只在内存）。 */
export interface RecordStats {
  on: boolean; legs: number; written: number; signals: number; dropped: number; pending: number;
  lastWriteAt: number | null; bytes: number | null; full: boolean; error: string | null;
}
/** 写入端：post 返回 false 表示这一批没有交出去（由调用方计入丢弃）。 */
export interface TickSink { post(batch: TickBatch): boolean; close(): Promise<void> }
export interface TickSinkHandlers { ack(ack: TickAck): void; /** 写入端失联：已交出未确认的批次不会再有应答。 */ lost(): void; log(line: string): void }

const text = (error: unknown) => (error instanceof Error ? error.message : String(error)).slice(0, 200);

/** 进程内写入（测试用）：同步写、同步应答。 */
export function directTickSink(file: string, handlers: TickSinkHandlers, now: () => number): TickSink {
  const store = openTickStore(file), writer = createTickWriter(store, handlers.log);
  let closed = false, maintainedAt = -Infinity;
  return {
    post(batch) {
      if (closed) return false;
      const t = now();
      if (t - maintainedAt >= 60_000) { maintainedAt = t; writer.maintain(t); }
      handlers.ack(writer.write(batch));
      return true;
    },
    async close() { if (!closed) { closed = true; store.close(); } },
  };
}

/** 工作线程写入：第一批到来时才启动线程；线程退出后 TICK_RESPAWN_MS 内的批次不交出。 */
export function workerTickSink(file: string, handlers: TickSinkHandlers, now: () => number = Date.now): TickSink {
  let worker: Worker | null = null, closed = false, retryAt = -Infinity, closing: Promise<void> | null = null;
  const spawn = (): Worker | null => {
    if (worker) return worker;
    if (now() < retryAt) return null;
    let started: Worker;
    try { started = new Worker(new URL('./tick-worker.ts', import.meta.url), { workerData: { tickFile: file } satisfies TickWorkerData, env: {}, execArgv: [] }); }
    catch (error) { retryAt = now() + TICK_RESPAWN_MS; handlers.log(`varlighter: 逐笔录制线程启动失败：${text(error)}`); return null; }
    worker = started;
    started.on('message', (message: TickWorkerReply) => {
      try { if (message.type === 'ack') handlers.ack(message.ack); else if (message.type === 'log') handlers.log(message.line); }
      catch { /* 应答处理出错不影响后续批次 */ }
    });
    started.on('error', error => handlers.log(`varlighter: 逐笔录制线程出错：${text(error)}`));
    started.on('exit', code => {
      if (worker !== started) return;
      worker = null;
      if (closed) return;
      retryAt = now() + TICK_RESPAWN_MS;
      handlers.log(`varlighter: 逐笔录制线程退出（code ${code}），${TICK_RESPAWN_MS / 1000} 秒后重试`);
      try { handlers.lost(); } catch { /* 只是计数 */ }
    });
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
    close() {
      if (closing) return closing;
      closed = true;
      const current = worker;
      if (!current) return closing = Promise.resolve();
      return closing = new Promise<void>(resolve => {
        let settled = false;
        const done = () => { if (settled) return; settled = true; clearTimeout(force); if (worker === current) worker = null; resolve(); };
        const force = setTimeout(() => { void current.terminate().then(done, done); }, 1_500);
        force.unref?.();
        current.once('exit', done);
        try { current.postMessage({ type: 'close' } satisfies TickWorkerRequest); } catch { void current.terminate().then(done, done); }
      });
    },
  };
}

interface LegState { read: () => TopQuote | null; ms: number; n: number; bid: number | null; ask: number | null; at: number; seen: boolean }

export interface TickRecorderOptions {
  /** 建写入端；null 表示不录（没有库文件可写）。 */ sink: ((handlers: TickSinkHandlers) => TickSink) | null;
  log?: (line: string) => void; maxPending?: number;
}

export function createTickRecorder({ sink: makeSink, log = () => {}, maxPending = TICK_MAX_PENDING }: TickRecorderOptions) {
  const legs = new Map<string, LegState>();
  let ticks: TickRow[] = [], signals: SignalRow[] = [];
  const unacked = new Map<number, number>();
  let seq = 0, pending = 0, logAt = -Infinity, clock = 0, closed = false;
  const stats: RecordStats = { on: makeSink !== null, legs: 0, written: 0, signals: 0, dropped: 0, pending: 0, lastWriteAt: null, bytes: null, full: false, error: null };
  const note = (line: string, error: string): void => {
    stats.error = error;
    if (clock - logAt < LOG_MS) return;
    logAt = clock; log(line);
  };
  const handlers: TickSinkHandlers = {
    ack(ack) {
      const size = unacked.get(ack.seq);
      if (size === undefined) return;
      unacked.delete(ack.seq); pending -= size;
      stats.written += ack.written; stats.signals += ack.signals; stats.dropped += Math.max(0, ack.rows - ack.written);
      stats.bytes = ack.bytes; stats.full = ack.full;
      if (ack.written || ack.signals) stats.lastWriteAt = clock;
      if (ack.error) note(`varlighter: 逐笔录制写库失败：${ack.error}`, ack.error); else stats.error = null;
    },
    lost() {
      for (const size of unacked.values()) stats.dropped += size;
      unacked.clear(); pending = 0;
      stats.error = '录制线程退出';
    },
    log,
  };
  let sink: TickSink | null = null;
  try { sink = makeSink ? makeSink(handlers) : null; }
  catch (error) { stats.on = false; stats.error = text(error); log(`varlighter: 逐笔录制没有启动：${text(error)}`); }

  /** 追加一行并更新这条腿的游标；缓冲已满时丢弃。 */
  function push(key: string, state: LegState, t: number, bid: number | null, ask: number | null): void {
    // 同一毫秒内按序号区分；时钟回拨时沿用上一条的毫秒，保证同一条腿的 k 单调递增。
    if (state.seen && t <= state.ms) state.n++; else { state.ms = t; state.n = 0; }
    state.seen = true; state.bid = bid; state.ask = ask; state.at = t;
    if (state.n >= TICK_SEQ || ticks.length + pending >= maxPending) { stats.dropped++; return; }
    ticks.push([key, state.ms * TICK_SEQ + state.n, bid, ask]);
  }

  return {
    /** 要录的腿：腿键 → 读当前一档的函数。不在新表里的腿停止录制，新加的腿等下一次核对补第一条。 */
    setLegs(next: ReadonlyMap<string, () => TopQuote | null>): void {
      try {
        for (const key of [...legs.keys()]) if (!next.has(key)) legs.delete(key);
        for (const [key, read] of next) {
          const state = legs.get(key);
          if (state) state.read = read; else legs.set(key, { read, ms: 0, n: 0, bid: null, ask: null, at: -Infinity, seen: false });
        }
        stats.legs = legs.size;
      } catch { /* 录制不影响调用方 */ }
    },
    /** 行情流通知一档变化时调用。 */
    tick(key: string, bid: number, ask: number, t: number): void {
      if (!sink || closed) return;
      try { const state = legs.get(key); if (state && bid > 0 && ask >= bid) push(key, state, t, bid, ask); }
      catch { stats.dropped++; }
    },
    signal(row: SignalRow): void {
      if (!sink || closed) return;
      if (signals.length < MAX_SIGNALS) signals.push(row);
    },
    /** 主循环每秒调用：核对每条腿（补点、断点、关键帧），再把缓冲交给写入端。 */
    flush(t: number): void {
      if (!sink || closed) return;
      try {
        clock = t;
        for (const [key, state] of legs) {
          let top: TopQuote | null = null;
          try { top = state.read(); } catch { top = null; }
          if (top && !(top.bid > 0 && top.ask >= top.bid)) top = null;
          if (!top) { if (state.bid !== null) push(key, state, t, null, null); continue; }
          if (state.bid !== top.bid || state.ask !== top.ask || t - state.at >= TICK_KEYFRAME_MS) push(key, state, t, top.bid, top.ask);
        }
        if (!ticks.length && !signals.length) return;
        const batch: TickBatch = { seq: ++seq, ticks, signals }, size = ticks.length;
        ticks = []; signals = [];
        unacked.set(batch.seq, size); pending += size;
        // 进程内写入会在 post 里同步应答，这时批次已经从 unacked 里拿走。
        let posted = false;
        try { posted = sink.post(batch); } catch (error) { note(`varlighter: 逐笔录制交批失败：${text(error)}`, text(error)); }
        if (!posted && unacked.delete(batch.seq)) { pending -= size; stats.dropped += size; }
      } catch (error) { note(`varlighter: 逐笔录制交批失败：${text(error)}`, text(error)); }
    },
    status: (): RecordStats => ({ ...stats, pending: pending + ticks.length }),
    /** 把缓冲交出去后关闭写入端。 */
    async close(t: number): Promise<void> {
      if (closed) return;
      clock = t;
      try {
        if (sink && (ticks.length || signals.length)) { const batch: TickBatch = { seq: ++seq, ticks, signals }; ticks = []; signals = []; sink.post(batch); }
      } catch { /* 正在停止 */ }
      closed = true;
      try { await sink?.close(); } catch (error) { log(`varlighter: 逐笔录制关闭失败：${text(error)}`); }
    },
  };
}
export type TickRecorder = ReturnType<typeof createTickRecorder>;
