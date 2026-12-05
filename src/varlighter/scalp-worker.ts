// 剥头皮回测的工作线程（docs/dexspread.md 第 35 节）：只读打开逐笔录制库，读两条腿所选时段的逐笔，跑 scalp.ts。
import { DatabaseSync } from 'node:sqlite';
import { parentPort, workerData } from 'node:worker_threads';
import { chartEquity } from './backtest.ts';
import { exchangeAxis, runScalp, SCALP_ROWS_MAX, SCALP_STALE_MS, SCALP_TRADES_SHOWN, type ScalpLeg, type ScalpParams } from './scalp.ts';
import { TICK_SEQ } from './tick-store.ts';

export interface ScalpJob { file: string; symbol: string; leadLeg: string; entropyLeg: string; from: number; to: number; params: ScalpParams }
/** 工作线程按约定拒绝（不是故障）：主线程转成带状态码的接口错误。 */
export interface ScalpRejected { rejected: { code: string; message: string; status: number } }

const PAGE = 50_000;

/** [from, to] 毫秒内这条腿的逐笔行数；没有这条腿时为 0。 */
export function legRows(db: DatabaseSync, key: string, from: number, to: number): number {
  const row = db.prepare('SELECT id FROM legs WHERE key = ?').get(key) as { id: number } | undefined;
  if (!row) return 0;
  return Number((db.prepare('SELECT count(*) AS n FROM ticks WHERE leg = ? AND k > ? AND k <= ?').get(Number(row.id), from * TICK_SEQ - 1, to * TICK_SEQ + TICK_SEQ - 1) as { n: number }).n);
}

/**
 * [from, to] 毫秒内这条腿的逐笔（两端各多读一点，供窗口起点与撮合时刻取价）。
 * withSrc 时连同行情的交易所时间一起读，算出交易所时间轴（第 64 节）；库还没有 src_ms 列或一行都没有时不带时间轴。
 */
export function readLeg(db: DatabaseSync, key: string, from: number, to: number, withSrc = false): ScalpLeg {
  const row = db.prepare('SELECT id FROM legs WHERE key = ?').get(key) as { id: number } | undefined;
  const empty: ScalpLeg = { t: new Float64Array(0), bid: new Float64Array(0), ask: new Float64Array(0), n: 0 };
  if (!row) return empty;
  const id = Number(row.id), low = from * TICK_SEQ - 1, high = to * TICK_SEQ + TICK_SEQ - 1;
  const total = legRows(db, key, from, to);
  const leg: ScalpLeg = { t: new Float64Array(total), bid: new Float64Array(total), ask: new Float64Array(total), n: 0 };
  const hasSrc = withSrc && (db.prepare('PRAGMA table_info(ticks)').all() as { name: string }[]).some(column => column.name === 'src_ms');
  const src = hasSrc ? new Float64Array(total) : null;
  const page = db.prepare(`SELECT k, bid, ask${hasSrc ? ', src_ms AS src' : ''} FROM ticks WHERE leg = ? AND k > ? AND k <= ? ORDER BY k LIMIT ?`);
  let after = low;
  while (leg.n < total) {
    const rows = page.all(id, after, high, PAGE) as { k: number; bid: number | null; ask: number | null; src?: number | null }[];
    if (!rows.length) break;
    for (const item of rows) {
      if (leg.n >= total) break;
      const k = Number(item.k);
      leg.t[leg.n] = Math.floor(k / TICK_SEQ);
      leg.bid[leg.n] = item.bid ?? Number.NaN; leg.ask[leg.n] = item.ask ?? Number.NaN;
      if (src) src[leg.n] = item.src === null || item.src === undefined ? Number.NaN : Number(item.src);
      leg.n++; after = k;
    }
  }
  if (withSrc) {
    const axis = src ? exchangeAxis(leg.t, src, leg.n) : null;
    leg.srcRows = axis?.srcRows ?? 0; leg.lagMs = axis?.lagMs ?? null;
    if (axis?.x) leg.x = axis.x;
  }
  return leg;
}

/** 读两条腿并回放；按约定拒绝时返回 ScalpRejected。工作线程里调用，单测直接调用。 */
export function scalpJob(job: ScalpJob, rowsMax = SCALP_ROWS_MAX): object {
  const db = new DatabaseSync(job.file, { readOnly: true });
  try {
    db.exec('PRAGMA busy_timeout=2000; PRAGMA query_only=ON; BEGIN');
    // Entropy 腿按本机时刻多读 latencyMs + 65 秒：按交易所时间取价要用到本机更晚才收到的行，行情滞后实测不到 1 秒，余量足够。
    const margin = job.params.windowMs + SCALP_STALE_MS;
    const leadFrom = job.from - margin, entTo = job.to + job.params.latencyMs + SCALP_STALE_MS;
    const rows = legRows(db, job.leadLeg, leadFrom, job.to) + legRows(db, job.entropyLeg, leadFrom, entTo);
    if (rows > rowsMax) {
      db.exec('COMMIT');
      const rejected: ScalpRejected = { rejected: { code: 'range_too_large', message: `所选时段两条腿共 ${Math.ceil(rows / 10_000)} 万行逐笔，超过 ${rowsMax / 10_000} 万行上限，请缩短小时数`, status: 400 } };
      return rejected;
    }
    const lead = readLeg(db, job.leadLeg, leadFrom, job.to);
    const ent = readLeg(db, job.entropyLeg, leadFrom, entTo, job.params.fillClock === 'exchange');
    db.exec('COMMIT');
    const result = runScalp(job.symbol, { lead: job.leadLeg, entropy: job.entropyLeg }, lead, ent, job.from, job.to, job.params);
    return { ...result, mode: 'scalp', trades: result.trades.slice(-SCALP_TRADES_SHOWN), equity: chartEquity(result.equity), truncated: result.trades.length > SCALP_TRADES_SHOWN };
  } catch (error) {
    if (db.isTransaction) {
      try { db.exec('ROLLBACK'); } catch { /* 保留原始错误 */ }
    }
    // 录制线程刚建好文件、还没建表：同第 30.4 节，按暂时读不了答 503。
    if (/no such table/.test(String((error as Error | undefined)?.message))) {
      const rejected: ScalpRejected = { rejected: { code: 'ticks_unavailable', message: '逐笔录制库还没建好，稍后重试', status: 503 } };
      return rejected;
    }
    throw error;
  } finally { db.close(); }
}

if (parentPort && workerData) parentPort.postMessage(scalpJob(workerData as ScalpJob));
