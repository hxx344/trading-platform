// 逐笔一档录制的写库工作线程（docs/dexspread.md 第 30 节）：主线程每秒交来一批，这里一批一个事务写进 ticks.sqlite，并每分钟清理过期行。
// 有在录的配对时另连 Binance 合约的公开行情，把参考腿的一档直接写进同一个库（第 36 节）。
// 环境变量只有代理项（主线程以 proxyEnvOnly() 启动，L211），不带任何凭据。
import { isMainThread, parentPort, workerData } from 'node:worker_threads';
import type { ArcusTickFeed, ArcusTickStats } from './arcus-ticks.ts';
import type { BinanceRefPair, BinanceTickFeed, BinanceTickStats } from './binance-ticks.ts';
import type { Connect } from './feeds.ts';
import { createLowLatencyWs } from './low-latency-ws.ts';
import { hostArcusFeed, hostBinanceFeed } from './recorder.ts';
import { TICK_MAINTENANCE_MS, createTickWriter, freeBytesOf, openTickStore, validRetentionMs, type TickAck, type TickBatch, type TickStorageStatus } from './tick-store.ts';

/** retentionMs 是启动时已保存的保留期：线程一起来就清理一次，必须先用对值。 */
export interface TickWorkerData { tickFile: string; retentionMs?: number }
export type TickWorkerRequest = { type: 'batch'; batch: TickBatch } | { type: 'refs'; pairs: BinanceRefPair[] } | { type: 'arcusRefs'; pairs: BinanceRefPair[] } | { type: 'varCursors'; id: number }
  | { type: 'retention'; ms: number } | { type: 'close' };
export type TickWorkerReply = { type: 'ack'; ack: TickAck } | { type: 'log'; line: string } | { type: 'binance'; stats: BinanceTickStats } | { type: 'arcus'; stats: ArcusTickStats } | { type: 'storage'; status: TickStorageStatus }
  | { type: 'varCursors'; id: number; cursors: Map<string, number> } | { type: 'varCursors'; id: number; error: string };

const FEED_MS = 1_000;
const isJob = (data: unknown): data is TickWorkerData => data !== null && typeof data === 'object' && typeof (data as TickWorkerData).tickFile === 'string';

/** 启动与每分钟维护都独立回报，包括两腿没有批次、只有参考腿在写的时候。 */
export function startTickMaintenance(maintain: (at: number) => TickStorageStatus, report: (status: TickStorageStatus) => void) {
  const run = () => report(maintain(Date.now()));
  run();
  return setInterval(run, TICK_MAINTENANCE_MS);
}

if (!isMainThread && parentPort && isJob(workerData)) {
  const port = parentPort, reply = (message: TickWorkerReply) => port.postMessage(message);
  const store = openTickStore(workerData.tickFile);
  const tickFile = workerData.tickFile;
  const log = (line: string) => reply({ type: 'log', line });
  const writer = createTickWriter(store, log, undefined, validRetentionMs(workerData.retentionMs) ? workerData.retentionMs : undefined, () => freeBytesOf(tickFile));
  const writeMain = writer.recordingStream();
  const timer = startTickMaintenance(writer.maintain, status => reply({ type: 'storage', status }));
  let feed: BinanceTickFeed | null = null, sentStats = '', reportedAt = -Infinity;
  let arcusFeed: ArcusTickFeed | null = null, sentArcusStats = '', arcusReportedAt = -Infinity;
  const refDeps = () => ({ connect: (url: string) => createLowLatencyWs(url) as unknown as ReturnType<Connect>, fetchImpl: fetch, now: Date.now, monoNow: () => performance.now(), log });
  const feedTimer = setInterval(() => {
    const now = Date.now();
    if (feed) {
      feed.tick();
      const stats = feed.status(), encoded = JSON.stringify(stats);
      if (encoded !== sentStats || now < reportedAt || now - reportedAt >= TICK_MAINTENANCE_MS) {
        sentStats = encoded; reportedAt = now; reply({ type: 'binance', stats: { ...stats, reportedAt } });
      }
    }
    if (arcusFeed) {
      arcusFeed.tick();
      const stats = arcusFeed.status(), encoded = JSON.stringify(stats);
      if (encoded !== sentArcusStats || now < arcusReportedAt || now - arcusReportedAt >= TICK_MAINTENANCE_MS) {
        sentArcusStats = encoded; arcusReportedAt = now; reply({ type: 'arcus', stats: { ...stats, reportedAt: now } });
      }
    }
  }, FEED_MS);
  port.on('message', (message: TickWorkerRequest) => {
    if (message.type === 'varCursors') {
      try { reply({ type: 'varCursors', id: message.id, cursors: store.varCursors() }); }
      catch (error) { reply({ type: 'varCursors', id: message.id, error: String(error instanceof Error ? error.message : error).slice(0, 200) }); }
      return;
    }
    if (message.type === 'batch') { reply({ type: 'ack', ack: writeMain(message.batch) }); return; }
    // 立即按新值维护一次并回报，页面据 storage.retentionMs 判断新保留期是否已在写入端生效。
    if (message.type === 'retention') { if (writer.setRetentionMs(message.ms)) reply({ type: 'storage', status: writer.maintain(Date.now()) }); return; }
    if (message.type === 'refs') {
      if (!feed && message.pairs.length) {
        feed = hostBinanceFeed(refDeps(), writer.recordingStream(), (rows, t) => store.saveRefs(rows, t));
      }
      feed?.setPairs(message.pairs);
      return;
    }
    if (message.type === 'arcusRefs') {
      if (!arcusFeed && message.pairs.length) {
        arcusFeed = hostArcusFeed(refDeps(), writer.recordingStream(), (rows, t) => store.saveSourceRefs('arcus', rows, t));
      }
      arcusFeed?.setPairs(message.pairs);
      return;
    }
    if (message.type === 'close') {
      clearInterval(timer); clearInterval(feedTimer);
      try { feed?.close(); } catch { /* 正在退出 */ }
      try { arcusFeed?.close(); } catch { /* 正在退出 */ }
      try { store.close(); } catch { /* 正在退出 */ }
      port.close();
      process.exit(0);
    }
  });
}
