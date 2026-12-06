// 独立大样本验证。仅生成本机临时 SQLite，与正常吞吐测量分开运行。
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { mock } from 'node:test';
import { createVarLighterEngine } from '../src/varlighter/engine.ts';
import { SCALP_ROWS_MAX } from '../src/varlighter/scalp.ts';
import { openVarLighterStore } from '../src/varlighter/store.ts';
import { openTickStore, TICK_SEQ } from '../src/varlighter/tick-store.ts';

const dir = mkdtempSync(join(tmpdir(), 'dex-replay-limits-')), tickFile = join(dir, 'ticks.sqlite');
const at = Date.parse('2026-12-01T15:00:00Z'), total = SCALP_ROWS_MAX + 1;
let engine;
try {
  const seed = openTickStore(tickFile);
  try {
    for (const key of ['binance:MSFTUSDT', 'entropy:MSFT']) {
      seed.appendTicks(Array.from({ length: 16 }, (_, i) => [key, (at - 1600 + i * 100) * TICK_SEQ, 100, 100.02]));
    }
  } finally { seed.close(); }
  const writer = new DatabaseSync(tickFile);
  try {
    writer.exec('PRAGMA synchronous=NORMAL; BEGIN');
    const insert = writer.prepare('INSERT INTO legs(key) VALUES (?) RETURNING id');
    const series = writer.prepare(`WITH RECURSIVE seq(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM seq WHERE n<?)
      INSERT INTO ticks(leg,k,bid,ask) SELECT ?, (? + n) * ?, 100, 100.02 FROM seq`);
    const half = Math.floor(total / 2);
    for (const [leg, count] of [['binance:NVDAUSDT', half], ['entropy:NVDA', total - half]]) {
      series.run(count, insert.get(leg).id, at - count, TICK_SEQ);
    }
    writer.exec('COMMIT');
  } finally { writer.close(); }
  engine = createVarLighterEngine({ store: openVarLighterStore(join(dir, 'varlighter.sqlite')), tickStoreFile: tickFile,
    now: () => at, connect: () => { throw Error('未预期的连接'); }, fetchImpl: async () => { throw Error('未预期的请求'); } });
  const replay = symbol => engine.views.scalpBacktest({ symbol: 'binance:' + symbol + 'USDT|entropy:' + symbol, hours: 72, params: { feeBps: 0 } });
  const started = performance.now();
  const huge = replay('NVDA');
  await assert.rejects(replay('MSFT'), { code: 'backtest_busy', status: 429 });
  await assert.rejects(huge, { code: 'range_too_large', status: 400 });
  const rejectMs = performance.now() - started;
  // 让生产 110 秒定时器到期，实际终止 Worker；外层计时与其他负载数据均用物理时间。
  mock.timers.enable({ apis: ['setTimeout'] });
  try {
    const interrupted = replay('NVDA');
    mock.timers.tick(110_000);
    await assert.rejects(interrupted, /回测未完成/);
  } finally { mock.timers.reset(); }
  const resumed = await replay('MSFT');
  assert.deepEqual([resumed.lead.rows, resumed.entropy.rows], [16, 16]);
  console.log(JSON.stringify({ rows: total, cap: SCALP_ROWS_MAX, sqliteBytes: statSync(tickFile).size, rejectMs: +rejectMs.toFixed(2),
    busy: 429, tooLarge: 'range_too_large', advancedTimerMs: 110_000, resumedRows: [resumed.lead.rows, resumed.entropy.rows] }));
} finally { engine?.close(); rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); }
