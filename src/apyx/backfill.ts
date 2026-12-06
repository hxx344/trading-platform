import { setImmediate as nextTurn, setTimeout as pause } from 'node:timers/promises';
import type { ApyxRpcClient } from './rpc.ts';
import type { ApyxStore } from './store.ts';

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
}

/** 游标两端之间的每一轮都已入库。先接新增轮次，再向下补旧洞。 */
export async function advanceOracleBackfill(options: BackfillOptions) {
  const { head, store, rpc, signal, batchSize, maxBatches, pauseMs, scanBudget } = options;
  const phase = String(head >> 64n), base = (head >> 64n) << 64n, target = head & ROUND_MASK;
  const stopped = () => signal.aborted || options.stopped();
  let range = store.oracleCoverage(phase);
  if (range && target < range.low) range = null; // 节点回到尚未核实的旧 head，先核实该范围。
  let scanned = 0, requests = 0;
  let scanLimitReached = false;
  const covered = () => target > 0n && range !== null && range.low === 1n && range.high >= target;
  while (target > 0n && !covered() && scanned < scanBudget && !stopped()) {
    const descending = !range || range.high >= target;
    const step = descending ? -1n : 1n;
    const first = range ? (descending ? range.low - 1n : range.high + 1n) : target;
    const end = descending ? 1n : target;
    let last = first - step;
    const missing: bigint[] = [];
    let deadline = performance.now() + SLICE_MS;
    const sliceEnd = Math.min(scanBudget, scanned + SLICE_ROUNDS);
    for (let n = first; scanned < sliceEnd; n += step) {
      const id = base + n;
      scanned++;
      if (!store.hasOracleRound(String(id))) {
        if (requests >= maxBatches) break;
        missing.push(id);
      }
      last = n;
      if (n === end || missing.length >= batchSize) break;
      if (performance.now() >= deadline) {
        await nextTurn();
        if (stopped()) return { complete: false, scanned, requests, scanLimitReached: false };
        deadline = performance.now() + SLICE_MS;
      }
    }
    if (last === first - step) break;
    let partial = false;
    if (missing.length) {
      requests++;
      const rows = await rpc.fetchOracleRoundsBatch(missing, signal);
      if (stopped()) break;
      const requested = new Set(missing.map(String));
      store.upsertOracleRounds(rows.filter(row => requested.has(row.roundId)));
      // 以实际存下的行为准。部分成功可以保留，但游标最多推进到第一个洞之前。
      const hole = missing.find(id => !store.hasOracleRound(String(id)));
      if (hole !== undefined) { last = hole - base - step; partial = true; }
    }
    if (last !== first - step) {
      const next = descending ? { low: last, high: range?.high ?? first } : { low: range!.low, high: last };
      if (!store.saveOracleCoverage(phase, next)) break;
      range = next;
    }
    if (partial || covered() || stopped()) break;
    if (scanned >= scanBudget) { scanLimitReached = true; break; }
    if (missing.length && pauseMs > 0) await pause(pauseMs, undefined, { signal });
    else await nextTurn();
  }
  return { complete: covered() && !stopped(), scanned, requests, scanLimitReached };
}
