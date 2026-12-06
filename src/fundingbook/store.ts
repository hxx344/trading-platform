// 资金费组合自己的数据库（fundingbook.sqlite，docs/fundingbook.md 第 7 节）：已结算资金费、小时收盘价、
// 各序列已查询的范围、参数、模拟盘与每轮规划。只有本模块写。丢掉这个文件丢的是模拟盘与规划记录，行情历史会重新回补。
import { DatabaseSync } from 'node:sqlite';
import { StateFormatError, storedSettings } from './model.ts';
import { storedBook, type PaperBook } from './paper.ts';
import type { FundingRecord, PricePoint } from './stats.ts';

export const FUNDINGBOOK_FILE = 'fundingbook.sqlite';
export const ROUND_RETENTION = 500;

/** 一条序列已查询的范围；`from`、`to` 为 null 表示还没成功读过。`retryAt` 之前不再读（失败后的退避）。 */
export interface Coverage { from: number | null; to: number | null; error: string | null; retryAt: number }
export interface FundingGap { from: number; to: number }
interface ContractHistory { identity: string; since: number; seen: number }
export interface StoredRound { id: number; at: number; summary: unknown }
export type FundingBookStore = ReturnType<typeof openFundingBookStore>;
type StoredState<T> = { status: 'missing' } | { status: 'invalid'; reason: string } | { status: 'valid'; value: T };
const PENDING_SETTINGS = 'settings-recovery';
const REPLAN = 'history-replan';

export function openFundingBookStore(file: string) {
  const db = new DatabaseSync(file);
  try {
    db.exec(`PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL; PRAGMA busy_timeout=2000;
    CREATE TABLE IF NOT EXISTS funding (leg TEXT NOT NULL, time INTEGER NOT NULL, rate REAL NOT NULL, PRIMARY KEY (leg, time)) WITHOUT ROWID;
    CREATE TABLE IF NOT EXISTS prices (base TEXT NOT NULL, time INTEGER NOT NULL, close REAL NOT NULL, PRIMARY KEY (base, time)) WITHOUT ROWID;
    CREATE TABLE IF NOT EXISTS coverage (key TEXT PRIMARY KEY, from_ms INTEGER, to_ms INTEGER, error TEXT, retry_at INTEGER NOT NULL DEFAULT 0);
    CREATE TABLE IF NOT EXISTS history_contracts (leg TEXT PRIMARY KEY, identity TEXT NOT NULL, since INTEGER NOT NULL, seen INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS price_sources (base TEXT PRIMARY KEY, leg TEXT NOT NULL);
    CREATE INDEX IF NOT EXISTS price_sources_leg ON price_sources(leg);
    CREATE TABLE IF NOT EXISTS funding_gaps (leg TEXT NOT NULL, day INTEGER NOT NULL, start INTEGER NOT NULL, end INTEGER NOT NULL, retry INTEGER NOT NULL, PRIMARY KEY (leg, day)) WITHOUT ROWID;
    CREATE TABLE IF NOT EXISTS rounds (id INTEGER PRIMARY KEY AUTOINCREMENT, at INTEGER NOT NULL, summary TEXT NOT NULL, detail TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS state (key TEXT PRIMARY KEY, json TEXT NOT NULL, updated_at INTEGER NOT NULL);`);
  } catch (error) { db.close(); throw error; }

  const transaction = <T>(work: () => T): T => {
    db.exec('BEGIN IMMEDIATE');
    try { const result = work(); db.exec('COMMIT'); return result; } catch (error) { db.exec('ROLLBACK'); throw error; }
  };
  // 旧版的查询进度没有身份。它在回滚期间也可能重新写入同一批价格与费率。
  // 保留这些进度作为「已有匿名序列」的标记，由首次绑定清理。每批旧写入只在打开库时处理一次。
  try {
    if (db.prepare("SELECT 1 FROM coverage WHERE key GLOB 'funding:*' OR key GLOB 'price:*' LIMIT 1").get()) {
      transaction(() => db.exec(`DELETE FROM history_contracts; DELETE FROM price_sources; DELETE FROM funding_gaps;
        UPDATE OR REPLACE coverage SET key = 'history:' || key WHERE key GLOB 'funding:*' OR key GLOB 'price:*';
        INSERT OR REPLACE INTO state(key, json, updated_at) SELECT 'history-replan', 'true', at FROM rounds ORDER BY id DESC LIMIT 1`));
    }
  } catch (error) { db.close(); throw error; }
  const putFunding = db.prepare('INSERT INTO funding(leg, time, rate) VALUES (?, ?, ?) ON CONFLICT(leg, time) DO UPDATE SET rate = excluded.rate');
  const readFunding = db.prepare('SELECT time, rate FROM funding WHERE leg = ? AND time > ? ORDER BY time');
  const rangeFunding = db.prepare('SELECT time, rate FROM funding WHERE leg = ? AND time BETWEEN ? AND ? ORDER BY time');
  const recentFunding = db.prepare('SELECT time, rate FROM funding WHERE leg = ? AND time <= ? ORDER BY time DESC LIMIT 4');
  const nextFunding = db.prepare('SELECT time, rate FROM funding WHERE leg = ? AND time > ? ORDER BY time LIMIT 4');
  const putPrice = db.prepare('INSERT INTO prices(base, time, close) VALUES (?, ?, ?) ON CONFLICT(base, time) DO UPDATE SET close = excluded.close');
  const readPrices = db.prepare('SELECT time, close FROM prices WHERE base = ? AND time > ? ORDER BY time');
  const hasPrice = db.prepare('SELECT 1 FROM prices WHERE base = ? LIMIT 1');
  const readCoverage = db.prepare("SELECT from_ms, to_ms, error, retry_at FROM coverage WHERE key = 'history:' || ?");
  const putCoverage = db.prepare(`INSERT INTO coverage(key, from_ms, to_ms, error, retry_at) VALUES ('history:' || ?, ?, ?, ?, ?)
    ON CONFLICT(key) DO UPDATE SET from_ms = excluded.from_ms, to_ms = excluded.to_ms, error = excluded.error, retry_at = excluded.retry_at`);
  const readState = db.prepare('SELECT json FROM state WHERE key = ?');
  const putState = db.prepare('INSERT INTO state(key, json, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET json = excluded.json, updated_at = excluded.updated_at');
  const dropState = db.prepare('DELETE FROM state WHERE key = ?');
  const insertRound = db.prepare('INSERT INTO rounds(at, summary, detail) VALUES (?, ?, ?)');
  const pruneRounds = db.prepare('DELETE FROM rounds WHERE id <= (SELECT MAX(id) FROM rounds) - ?');
  const listRounds = db.prepare('SELECT id, at, summary FROM rounds ORDER BY id DESC LIMIT ?');
  const readRound = db.prepare('SELECT detail FROM rounds WHERE id = ?');
  const latestRound = db.prepare('SELECT id, at, detail FROM rounds ORDER BY id DESC LIMIT 1');
  const clearRounds = db.prepare('DELETE FROM rounds');
  const pruneFunding = db.prepare('DELETE FROM funding WHERE time < ?');
  const prunePrices = db.prepare('DELETE FROM prices WHERE time < ?');
  const contract = db.prepare('SELECT identity, since, seen FROM history_contracts WHERE leg = ?');
  const putContract = db.prepare('INSERT OR REPLACE INTO history_contracts(leg, identity, since, seen) VALUES (?, ?, ?, ?)');
  const touchContract = db.prepare('UPDATE history_contracts SET seen = ? WHERE leg = ?');
  const priceSource = db.prepare('SELECT leg FROM price_sources WHERE base = ?');
  const priceBases = db.prepare('SELECT base FROM price_sources WHERE leg = ?');
  const putSource = db.prepare('INSERT OR REPLACE INTO price_sources(base, leg) VALUES (?, ?)');
  const clearPrices = db.prepare('DELETE FROM prices WHERE base = ?');
  const clearFunding = db.prepare('DELETE FROM funding WHERE leg = ?');
  const clearCoverage = db.prepare("DELETE FROM coverage WHERE key = 'history:' || ?");
  const clearGaps = db.prepare('DELETE FROM funding_gaps WHERE leg = ?');
  const addGap = db.prepare(`INSERT INTO funding_gaps(leg, day, start, end, retry) VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(leg, day) DO UPDATE SET start = MIN(start, excluded.start), end = MAX(end, excluded.end)`);
  const dueGap = db.prepare('SELECT start AS "from", end AS "to" FROM funding_gaps WHERE leg = ? AND end > ? AND retry <= ? ORDER BY retry, day LIMIT 1');
  const lastGap = db.prepare('SELECT MAX(end) AS end FROM funding_gaps WHERE leg = ? AND end > ?');
  const resolveGap = db.prepare('DELETE FROM funding_gaps WHERE leg = ? AND start >= ? AND end <= ?');
  const deferGap = db.prepare('UPDATE funding_gaps SET retry = ? WHERE leg = ? AND day = ?');
  const expireGaps = db.prepare('DELETE FROM funding_gaps WHERE end < ?');
  const expireSources = db.prepare('DELETE FROM price_sources WHERE leg IN (SELECT leg FROM history_contracts WHERE seen < ?)');
  const expireContracts = db.prepare('DELETE FROM history_contracts WHERE seen < ?');
  const expireCoverage = db.prepare('DELETE FROM coverage WHERE COALESCE(to_ms, retry_at) < ?');
  const dayOf = (time: number) => Math.floor(time / 86_400_000);

  function forgetPrices(base: string, leg: string): void {
    clearPrices.run(base);
    clearCoverage.run(`price:${base}:${leg}`);
  }

  function state<T>(key: string, parse: (raw: unknown) => T): StoredState<T> {
    const row = readState.get(key) as { json: string } | undefined;
    if (!row) return { status: 'missing' };
    let raw: unknown;
    try { raw = JSON.parse(row.json); } catch { return { status: 'invalid', reason: 'JSON 损坏' }; }
    try { return { status: 'valid', value: parse(raw) }; }
    catch (error) {
      if (!(error instanceof StateFormatError)) throw error;
      return { status: 'invalid', reason: error.reason === 'unsupported' ? '含当前版本不支持的字段' : '记录结构或数值无效' };
    }
  }
  return {
    settings: () => state('settings', storedSettings),
    settingsRecoveryPending: () => !!readState.get(PENDING_SETTINGS),
    saveSettings(value: unknown, now: number): void {
      transaction(() => { putState.run('settings', JSON.stringify(value), now); dropState.run(PENDING_SETTINGS); });
    },
    book: () => state('book', storedBook),
    /** 模拟盘与这一轮规划一起落库：只落一半会让下一轮从对不上的仓位出发。 */
    commitRound(book: PaperBook, at: number, summary: unknown, detail: unknown): number {
      return transaction(() => {
        putState.run('book', JSON.stringify(book), at);
        dropState.run(REPLAN);
        const id = Number(insertRound.run(at, JSON.stringify(summary), JSON.stringify(detail)).lastInsertRowid);
        pruneRounds.run(ROUND_RETENTION);
        return id;
      });
    },
    /** 清账本和历史会抹去「缺少参数」的旁证；同一事务保留尚未确认恢复的参数状态。 */
    resetPaper(pendingSettings = false, now = Date.now()): void {
      transaction(() => {
        if (pendingSettings) putState.run(PENDING_SETTINGS, 'true', now);
        dropState.run('book'); dropState.run(REPLAN); clearRounds.run();
      });
    },
    coverage(key: string): Coverage | null {
      const row = readCoverage.get(key) as { from_ms: number | null; to_ms: number | null; error: string | null; retry_at: number } | undefined;
      return row ? { from: row.from_ms, to: row.to_ms, error: row.error, retryAt: row.retry_at } : null;
    },
    setCoverage(key: string, value: Coverage): void { putCoverage.run(key, value.from, value.to, value.error, value.retryAt); },
    contract: (leg: string): ContractHistory | undefined => contract.get(leg) as ContractHistory | undefined,
    priceSource: (base: string): string | undefined => priceSource.get(base)?.leg as string | undefined,
    historyReplanPending: (): boolean => !!readState.get(REPLAN),
    bindContract(leg: string, identity: string, at: number, base: string): number {
      const previous = contract.get(leg) as ContractHistory | undefined;
      if (previous?.identity === identity) {
        if (dayOf(at) > dayOf(previous.seen)) touchContract.run(at, leg);
        return previous.since;
      }
      return transaction(() => {
        const anonymous = !previous && (readCoverage.get(`funding:${leg}`) || recentFunding.get(leg, at) || readCoverage.get(`price:${base}:${leg}`));
        clearFunding.run(leg); clearCoverage.run(`funding:${leg}`); clearGaps.run(leg);
        for (const row of priceBases.all(leg)) forgetPrices(row.base as string, leg);
        // 旧库的匿名序列也可能跨过倍率变化。从发现时刻开始收集能归属的结算与完整小时。
        const since = previous || anonymous ? at : 0;
        if (since && latestRound.get()) putState.run(REPLAN, 'true', at);
        putContract.run(leg, identity, since, at);
        return since;
      });
    },
    bindPrice(base: string, leg: string, at: number): void {
      const previous = priceSource.get(base)?.leg as string | undefined;
      if (previous === leg) return;
      transaction(() => {
        if ((previous || hasPrice.get(base)) && latestRound.get()) putState.run(REPLAN, 'true', at);
        forgetPrices(base, leg);
        if (previous) clearCoverage.run(`price:${base}:${previous}`);
        putSource.run(base, leg);
      });
    },
    nextGap: (leg: string, after: number, at: number): FundingGap | undefined => dueGap.get(leg, after, at) as FundingGap | undefined,
    gapEnd: (leg: string, after: number): number | null => lastGap.get(leg, after)!.end as number | null,
    deferGap(leg: string, gap: FundingGap, retry: number): void { deferGap.run(retry, leg, dayOf(gap.from)); },
    addFunding(leg: string, records: readonly FundingRecord[], coverageKey: string, coverage: Coverage,
      gaps: readonly FundingGap[] = [], retry = 0, checked?: FundingGap): void {
      transaction(() => {
        for (const { time, rate } of records) putFunding.run(leg, time, rate);
        putCoverage.run(coverageKey, coverage.from, coverage.to, coverage.error, coverage.retryAt);
        if (checked) resolveGap.run(leg, checked.from, checked.to);
        for (const gap of gaps) addGap.run(leg, dayOf(gap.from), gap.from, gap.to, retry);
      });
    },
    funding: (leg: string, after: number): FundingRecord[] => readFunding.all(leg, after) as unknown as FundingRecord[],
    fundingRange: (leg: string, from: number, to: number): FundingRecord[] => rangeFunding.all(leg, from, to) as unknown as FundingRecord[],
    recentFunding: (leg: string, until: number): FundingRecord[] => recentFunding.all(leg, until).reverse() as unknown as FundingRecord[],
    nextFunding: (leg: string, after: number): FundingRecord[] => nextFunding.all(leg, after) as unknown as FundingRecord[],
    addPrices(base: string, points: readonly PricePoint[], coverageKey: string, coverage: Coverage): void {
      transaction(() => { for (const { time, close } of points) putPrice.run(base, time, close); putCoverage.run(coverageKey, coverage.from, coverage.to, coverage.error, coverage.retryAt); });
    },
    prices: (base: string, after: number): PricePoint[] => readPrices.all(base, after) as unknown as PricePoint[],
    hasPrices: (base: string): boolean => !!hasPrice.get(base),
    rounds(limit: number): StoredRound[] {
      return (listRounds.all(limit) as { id: number; at: number; summary: string }[]).map(row => ({ id: row.id, at: row.at, summary: JSON.parse(row.summary) as unknown }));
    },
    round(id: number): unknown {
      const row = readRound.get(id) as { detail: string } | undefined;
      return row ? JSON.parse(row.detail) as unknown : null;
    },
    latestRound(): { id: number; at: number; detail: unknown } | null {
      const row = latestRound.get() as { id: number; at: number; detail: string } | undefined;
      return row ? { id: row.id, at: row.at, detail: JSON.parse(row.detail) as unknown } : null;
    },
    prune(before: number): void {
      transaction(() => {
        pruneFunding.run(before); prunePrices.run(before); expireGaps.run(before); expireSources.run(before);
        expireContracts.run(before); expireCoverage.run(before);
      });
    },
    close(): void { db.close(); },
  };
}
