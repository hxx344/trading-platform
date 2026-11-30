// 剥头皮回测的工作线程（docs/dexspread.md 第 35 节）：只读打开逐笔录制库，读两条腿所选时段的逐笔，跑 scalp.ts。
import { DatabaseSync } from 'node:sqlite';
import { parentPort, workerData } from 'node:worker_threads';
import { chartEquity } from './backtest.ts';
import { runScalp, SCALP_STALE_MS, SCALP_TRADES_SHOWN, type ScalpLeg, type ScalpParams } from './scalp.ts';
import { TICK_SEQ } from './tick-store.ts';

export interface ScalpJob { file: string; symbol: string; leadLeg: string; entropyLeg: string; from: number; to: number; params: ScalpParams }

const PAGE = 50_000;

/** [from, to] 毫秒内这条腿的逐笔（两端各多读一点，供窗口起点与撮合时刻取价）。 */
export function readLeg(db: DatabaseSync, key: string, from: number, to: number): ScalpLeg {
  const row = db.prepare('SELECT id FROM legs WHERE key = ?').get(key) as { id: number } | undefined;
  const empty: ScalpLeg = { t: new Float64Array(0), bid: new Float64Array(0), ask: new Float64Array(0), n: 0 };
  if (!row) return empty;
  const id = Number(row.id), low = from * TICK_SEQ - 1, high = to * TICK_SEQ + TICK_SEQ - 1;
  const total = Number((db.prepare('SELECT count(*) AS n FROM ticks WHERE leg = ? AND k > ? AND k <= ?').get(id, low, high) as { n: number }).n);
  const leg: ScalpLeg = { t: new Float64Array(total), bid: new Float64Array(total), ask: new Float64Array(total), n: 0 };
  const page = db.prepare('SELECT k, bid, ask FROM ticks WHERE leg = ? AND k > ? AND k <= ? ORDER BY k LIMIT ?');
  let after = low;
  while (leg.n < total) {
    const rows = page.all(id, after, high, PAGE) as { k: number; bid: number | null; ask: number | null }[];
    if (!rows.length) break;
    for (const item of rows) {
      if (leg.n >= total) break;
      const k = Number(item.k);
      leg.t[leg.n] = Math.floor(k / TICK_SEQ);
      leg.bid[leg.n] = item.bid ?? Number.NaN; leg.ask[leg.n] = item.ask ?? Number.NaN;
      leg.n++; after = k;
    }
  }
  return leg;
}

if (parentPort && workerData) {
  const job = workerData as ScalpJob;
  const db = new DatabaseSync(job.file, { readOnly: true });
  try {
    db.exec('PRAGMA busy_timeout=2000; PRAGMA query_only=ON; BEGIN');
    const margin = job.params.windowMs + SCALP_STALE_MS;
    const lead = readLeg(db, job.leadLeg, job.from - margin, job.to);
    const ent = readLeg(db, job.entropyLeg, job.from - margin, job.to + job.params.latencyMs + SCALP_STALE_MS);
    db.exec('COMMIT');
    const result = runScalp(job.symbol, { lead: job.leadLeg, entropy: job.entropyLeg }, lead, ent, job.from, job.to, job.params);
    parentPort.postMessage({ ...result, mode: 'scalp', trades: result.trades.slice(-SCALP_TRADES_SHOWN), equity: chartEquity(result.equity), truncated: result.trades.length > SCALP_TRADES_SHOWN });
  } catch (error) {
    if (db.isTransaction) {
      try { db.exec('ROLLBACK'); } catch { /* 保留原始错误 */ }
    }
    throw error;
  } finally { db.close(); }
}
