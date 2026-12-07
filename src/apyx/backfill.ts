import { setImmediate as nextTurn, setTimeout as pause } from 'node:timers/promises';
import type { ApyxRpcClient } from './rpc.ts';
import type { ApyxStore, OracleScan } from './store.ts';

export const APYX_BACKFILL_SCAN_BUDGET = 4_096;
const SLICE_ROUNDS = 256;
const SLICE_MS = 4;
const ROUND_MASK = (1n << 64n) - 1n;

interface BackfillOptions {
  head: bigint;
  store: ApyxStore;
  rpc: Pick<ApyxRpcClient, 'fetchOracleRoundsBatch'>;
  stopped(): boolean;
  signal: AbortSignal;
  batchSize: number;
  maxBatches: number;
  pauseMs: number;
  scanBudget: number;
  /** 同一轮采集跨扫描分段共享，只记本轮请求过且尚未入库的完整轮号。 */
  deferredRounds?: Set<bigint>;
}

const workOrder = ['newer', 'retry', 'older'] as const;

/** 两端之间的每个编号要么已入库，要么在待补队列。三类工作轮转，单批配额与重启时也能继续向旧轮扫描。 */
export async function advanceOracleBackfill(options: BackfillOptions) {
  const { head, store, rpc, signal, batchSize, maxBatches, pauseMs, scanBudget } = options;
  const phase = String(head >> 64n), base = (head >> 64n) << 64n, target = head & ROUND_MASK;
  const stopped = () => signal.aborted || options.stopped();
  let range: OracleScan | null;
  if (typeof store.tryOracleScan === 'function') {
    const scanRes = store.tryOracleScan(phase);
    if (!scanRes.ok) return { complete: false, scanned: 0, requests: 0, scanLimitReached: false };
    range = scanRes.scan;
  } else {
    try {
      range = store.oracleScan(phase);
    } catch {
      return { complete: false, scanned: 0, requests: 0, scanLimitReached: false };
    }
  }
  if (range && target < range.low) range = null; // 节点回退到扫描区间以外；旧轮次和未解决的空洞仍在库里。
  // 只取本次配额能处理的旧洞。新发现或本次仍不可读的编号进入队尾，留给后续轮询。
  const deferred = options.deferredRounds ?? new Set<bigint>();
  const limit = Math.min(scanBudget, batchSize * maxBatches);
  const queued = store.oracleRetries(phase, target, limit > 0 ? limit + deferred.size : 0);
  if (!queued) return { complete: false, scanned: 0, requests: 0, scanLimitReached: false };
  const retries = queued.filter(n => !deferred.has(base + n)).slice(0, limit);
  let retryIndex = 0;
  let scanned = 0, requests = 0;
  let blocked = false;
  while (target > 0n && scanned < scanBudget && !stopped()) {
    const start = workOrder.indexOf(range?.next ?? 'newer');
    const work = [...workOrder.slice(start), ...workOrder.slice(0, start)].find(lane => {
      if (lane === 'newer') return range && range.high < target;
      if (lane === 'retry') return range && retryIndex < retries.length && requests < maxBatches;
      return !range || range.low > 1n;
    });
    if (!work) break;
    const step = work === 'newer' ? 1n : -1n;
    const first = !range ? target : work === 'newer' ? range.high + 1n : range.low - 1n;
    const slice = Math.min(scanBudget - scanned, SLICE_ROUNDS);
    const queuedBatch = work === 'retry' ? retries.slice(retryIndex, retryIndex + Math.min(slice, batchSize)) : [];
    retryIndex += queuedBatch.length;
    const retrying = queuedBatch.filter(n => !deferred.has(base + n));
    if (work === 'retry' && !retrying.length) continue; // head 回退后再前进时，扫描可能刚碰过队列里的旧洞。
    let last: bigint | null = null;
    const missing: bigint[] = []; // phase 内编号
    let deadline = performance.now() + SLICE_MS;
    for (let i = 0; i < (work === 'retry' ? retrying.length : slice); i++) {
      const n = work === 'retry' ? retrying[i]! : first + BigInt(i) * step;
      scanned++;
      const id = base + n;
      if (!deferred.has(id) && !store.hasOracleRound(String(id))) {
        if (requests >= maxBatches) { blocked = true; break; }
        missing.push(n);
      }
      last = n;
      if ((work !== 'retry' && n === (work === 'newer' ? target : 1n)) || missing.length >= batchSize) break;
      if (performance.now() >= deadline) {
        await nextTurn();
        if (stopped()) return { complete: false, scanned, requests, scanLimitReached: false };
        deadline = performance.now() + SLICE_MS;
      }
    }
    if (last === null || stopped()) break;
    let failure: { cause: unknown } | undefined;
    let gaps: bigint[] = [];
    if (missing.length) {
      requests++;
      const ids = missing.map(n => base + n);
      try {
        const rows = await rpc.fetchOracleRoundsBatch(ids, signal);
        if (stopped()) break;
        const requested = new Set(ids.map(String));
        store.upsertOracleRounds(rows.filter(row => requested.has(row.roundId)));
      } catch (cause) { failure = { cause }; }
      if (stopped()) break;
      gaps = missing.filter(n => !store.hasOracleRound(String(base + n)));
    }
    const next: OracleScan = {
      low: work === 'older' ? last : range!.low,
      high: work === 'newer' ? last : range?.high ?? first,
      next: workOrder[(workOrder.indexOf(work) + 1) % workOrder.length]!,
    };
    // 游标和空洞一起提交。即使在此前轮次已写入后崩溃，重启也只会多核实这批主键。
    if (!store.checkpointOracleScan(phase, next, retrying, gaps)) { blocked = true; break; }
    for (const n of gaps) deferred.add(base + n);
    range = next;
    if (failure) throw failure.cause;
    if (blocked || stopped() || (range.low === 1n && range.high >= target && retryIndex === retries.length)) break;
    if (missing.length && requests < maxBatches && pauseMs > 0) await pause(pauseMs, undefined, { signal });
    else await nextTurn();
  }
  const scannedAll = target > 0n && range?.low === 1n && range.high >= target;
  const remainingRetries = scannedAll && !blocked && !stopped() ? store.oracleRetries(phase, target, 1) : null;
  const complete = remainingRetries !== null && remainingRetries.length === 0;
  return { complete, scanned, requests, scanLimitReached: !scannedAll && !blocked && !stopped() && scanBudget > 0 && scanned >= scanBudget };
}
