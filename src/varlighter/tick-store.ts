// 实盘逐笔一档录制库（docs/dexspread.md 第 30 节）：独立文件 ticks.sqlite，只加不改，写入方只有录制工作线程。
import { statfsSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

export const TICK_DB_FILE = 'ticks.sqlite';
/** 默认保留天数：旧设置没有 retentionDays 时按它清理。页面可设的上下界见 TICK_RETENTION_MIN_DAYS / TICK_RETENTION_MAX_DAYS。 */
export const TICK_RETENTION_DAYS = 7;
export const TICK_RETENTION_MIN_DAYS = 1;
export const TICK_RETENTION_MAX_DAYS = 30;
export const DAY_MS = 86_400_000;
/** 缩短保留期的预览在主线程只读连接上计数，逐笔与信号各数到这么多行就停，超出时只报「至少」。 */
export const TICK_PREVIEW_COUNT_MAX = 100_000;
export const TICK_MAINTENANCE_MS = 60_000;
/** 单次分批删除的最大行数，避免缩短保留期时单条 DELETE 长时间锁库与 WAL 暴涨。 */
export const TICK_PRUNE_BATCH_SIZE = 5_000;
/** 单轮维护周期最多清理的行数，超大规模积压跨周期渐进消化。 */
export const TICK_PRUNE_MAX_PER_MAINTAIN = 100_000;
/** 库的在用页超过这个字节数就停止写入逐笔一档，降到 90% 以下恢复。 */
export const TICK_MAX_BYTES = 20 * 1024 ** 3;
/** 库所在磁盘的剩余空间低于这个字节数也停止写入（同盘还有交易状态要落盘），回到 1.1 倍以上恢复。 */
export const TICK_MIN_FREE_BYTES = 2 * 1024 ** 3;
/** 游标 k = 本机接收毫秒 × TICK_SEQ + 同一毫秒内的序号。 */
export const TICK_SEQ = 1000;

/** 一条逐笔一档：腿键「场所:代码」、游标 k、买一、卖一；买卖价为 null 是断点（一档不可用）。src 是这一行所依据的推送自带的交易所毫秒时间（第 63 节），没有为 null。 */
export type TickRow = [leg: string, k: number, bid: number | null, ask: number | null, bidQty?: number | null, askQty?: number | null, src?: number | null];
export type SignalOutcome = 'opened' | 'blocked' | 'unsent';
/** 一次到线信号的判断结果。 */
export interface SignalRow {
  t: number; pair: string; direction: string; outcome: SignalOutcome; reason: string | null;
  deviation: number | null; baseline: number | null; entryBps: number | null;
  aBid: number | null; aAsk: number | null; bBid: number | null; bAsk: number | null;
}
export interface SignalRecord extends SignalRow { id: number }

/** 库文件所在磁盘的剩余字节数；读不到为 null。 */
export function freeBytesOf(file: string): number | null {
  try { const stat = statfsSync(dirname(file)); return Number(stat.bavail) * Number(stat.bsize); } catch { return null; }
}

const num = (value: unknown): number | null => typeof value === 'number' && Number.isFinite(value) ? value : null;
const qtyNum = (value: unknown): number | null => typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null;
const srcNum = (value: unknown): number | null => typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : null;

// 旧库没有记录已删除的最大 id。为升级后的新行保留独立编号段，保留旧行及客户端手里的游标。
// 旧录制器每秒至多交 1 万个信号，发到这个编号需要 890 多年；新编号仍是 JS 安全整数。
const LEGACY_SIGNAL_CURSOR_FLOOR = 2 ** 48;

/** 写入端：建表、追加、清理。file 可以是 ':memory:'（测试）。 */
export function openTickStore(file: string) {
  const db = new DatabaseSync(file);
  try {
    db.exec(`
      PRAGMA journal_mode=WAL;
      PRAGMA synchronous=NORMAL;
      PRAGMA busy_timeout=2000;
      PRAGMA journal_size_limit=16777216;
      PRAGMA cache_size=-1024;
      PRAGMA temp_store=FILE;
      BEGIN IMMEDIATE;
    `);
    const hadSignals = db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'signals'").get();
    db.exec(`
      CREATE TABLE IF NOT EXISTS legs (id INTEGER PRIMARY KEY, key TEXT NOT NULL UNIQUE);
      CREATE TABLE IF NOT EXISTS ticks (leg INTEGER NOT NULL, k INTEGER NOT NULL, bid REAL, ask REAL, bid_qty REAL, ask_qty REAL, src_ms INTEGER, PRIMARY KEY (leg, k)) WITHOUT ROWID;
      CREATE TABLE IF NOT EXISTS signals (
        id INTEGER PRIMARY KEY, t INTEGER NOT NULL, pair TEXT NOT NULL, direction TEXT NOT NULL, outcome TEXT NOT NULL, reason TEXT,
        deviation REAL, baseline REAL, entry_bps REAL, a_bid REAL, a_ask REAL, b_bid REAL, b_ask REAL
      );
      CREATE INDEX IF NOT EXISTS signals_t ON signals (t);
      CREATE TABLE IF NOT EXISTS pair_refs (pair TEXT PRIMARY KEY, leg TEXT NOT NULL, at INTEGER NOT NULL) WITHOUT ROWID;
      CREATE TABLE IF NOT EXISTS pair_ref_sources (
        pair TEXT NOT NULL,
        source TEXT NOT NULL,
        leg TEXT NOT NULL,
        at INTEGER NOT NULL,
        PRIMARY KEY (pair, source)
      ) WITHOUT ROWID;
      CREATE TABLE IF NOT EXISTS signal_cursor (singleton INTEGER PRIMARY KEY CHECK (singleton = 1), floor INTEGER NOT NULL);
    `);
    const tickCols = new Set((db.prepare('PRAGMA table_info(ticks)').all() as { name: string }[]).map(col => col.name));
    if (!tickCols.has('bid_qty')) db.exec('ALTER TABLE ticks ADD COLUMN bid_qty REAL;');
    if (!tickCols.has('ask_qty')) db.exec('ALTER TABLE ticks ADD COLUMN ask_qty REAL;');
    // 可空列只改表定义，不重写已有行；旧版本的读写都显式列出列名，回退不受影响（第 63 节）。
    if (!tickCols.has('src_ms')) db.exec('ALTER TABLE ticks ADD COLUMN src_ms INTEGER;');
    db.prepare('INSERT OR IGNORE INTO signal_cursor (singleton, floor) VALUES (1, ?)').run(hadSignals ? LEGACY_SIGNAL_CURSOR_FLOOR : 0);
    // 仅在清理抬高水位或 SQLite 要复用编号时写额外数据。触发器随库保留，回退后的旧写入程序同样遵守。
    db.exec(`
      CREATE TRIGGER IF NOT EXISTS signal_cursor_delete AFTER DELETE ON signals
      WHEN OLD.id > (SELECT floor FROM signal_cursor WHERE singleton = 1) BEGIN
        UPDATE signal_cursor SET floor = OLD.id WHERE singleton = 1;
      END;
      CREATE TRIGGER IF NOT EXISTS signal_cursor_insert AFTER INSERT ON signals
      WHEN NEW.id <= (SELECT floor FROM signal_cursor WHERE singleton = 1) BEGIN
        UPDATE signals SET id = (SELECT floor + 1 FROM signal_cursor WHERE singleton = 1) WHERE id = NEW.id;
      END;
      COMMIT;
    `);
  } catch (error) { db.close(); throw error; }
  const legIds = new Map<string, number>();
  const addLeg = db.prepare('INSERT OR IGNORE INTO legs (key) VALUES (?)'), legId = db.prepare('SELECT id FROM legs WHERE key = ?');
  const allLegs = db.prepare('SELECT id FROM legs');
  const addTick = db.prepare('INSERT OR IGNORE INTO ticks (leg, k, bid, ask, bid_qty, ask_qty, src_ms) VALUES (?, ?, ?, ?, ?, ?, ?)');
  const tail = db.prepare('SELECT max(k) AS k FROM ticks WHERE leg = ?');
  const addSignal = db.prepare('INSERT INTO signals (t, pair, direction, outcome, reason, deviation, baseline, entry_bps, a_bid, a_ask, b_bid, b_ask) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)');
  const pruneTicksBatch = db.prepare('DELETE FROM ticks WHERE leg = ? AND k IN (SELECT k FROM ticks WHERE leg = ? AND k < ? ORDER BY k LIMIT ?)');
  const pruneSignalsBatch = db.prepare('DELETE FROM signals WHERE id IN (SELECT id FROM signals WHERE t < ? ORDER BY t LIMIT ?)');
  const addRef = db.prepare('INSERT INTO pair_refs (pair, leg, at) VALUES (?, ?, ?) ON CONFLICT(pair) DO UPDATE SET leg = excluded.leg, at = excluded.at');
  const pruneRefs = db.prepare('DELETE FROM pair_refs WHERE at < ?');
  const addSourceRef = db.prepare('INSERT INTO pair_ref_sources (pair, source, leg, at) VALUES (?, ?, ?, ?) ON CONFLICT(pair, source) DO UPDATE SET leg = excluded.leg, at = excluded.at');
  const pruneSourceRefs = db.prepare('DELETE FROM pair_ref_sources WHERE at < ?');
  const pages = db.prepare('PRAGMA page_count'), freePages = db.prepare('PRAGMA freelist_count'), pageSize = db.prepare('PRAGMA page_size');
  const idOf = (key: string): number => {
    const known = legIds.get(key);
    if (known !== undefined) return known;
    addLeg.run(key);
    const id = Number((legId.get(key) as { id: number }).id);
    legIds.set(key, id);
    return id;
  };
  const transaction = <T>(work: () => T): T => {
    db.exec('BEGIN');
    try { const result = work(); db.exec('COMMIT'); return result; }
    catch (error) { try { db.exec('ROLLBACK'); } catch { /* 保留原始错误 */ } legIds.clear(); throw error; }
  };
  return {
    /** 逐腿按主键取最后一行，供 DEX 进程重启后恢复 Var 源时间游标。 */
    varCursors(): Map<string, number> {
      const rows = db.prepare(`SELECT key,
        (SELECT max(k) FROM ticks WHERE leg = legs.id) AS k FROM legs WHERE key GLOB 'var:*'`).all();
      const cursors = new Map<string, number>();
      for (const { key, k } of rows) if (typeof key === 'string' && typeof k === 'number') cursors.set(key.slice(4), Math.floor(k / TICK_SEQ));
      return cursors;
    },
    /** 一批一个事务；返回实际写入的行数（主键重复的被忽略）。 */
    appendTicks(rows: readonly TickRow[], continueReceiveOrder = false, losses = { dropped: 0, gapLegs: new Set<string>() }): number {
      if (!rows.length) return 0;
      return transaction(() => {
        let written = 0;
        // 新录制按接收顺序续写。每批每腿只查一次主键尾行；旧格式导入和 Var 来源时间仍使用原游标去重。
        const cursors = new Map<string, number>();
        for (const [leg, k, bid, ask, bidQty, askQty, src] of rows) {
          if (typeof leg !== 'string' || !Number.isSafeInteger(k) || k < 0) {
            losses.dropped++;
            if (typeof leg === 'string') losses.gapLegs.add(leg);
            continue;
          }
          const id = idOf(leg);
          const b = num(bid), a = num(ask);
          let cursor = k;
          if (continueReceiveOrder && !leg.startsWith('var:')) {
            const last = cursors.get(leg) ?? (tail.get(id) as { k: number | null }).k ?? -1;
            // 同批恢复的首条有效价前补断点。两行须能放进实际接收或回拨时沿用的毫秒。
            const gapAt = losses.gapLegs.has(leg) && b !== null && a !== null ? Math.max(last + 1, k - k % TICK_SEQ) : null;
            cursor = Math.max(k, gapAt === null ? last + 1 : gapAt + 1);
            if (cursor > k && (!Number.isSafeInteger(cursor) || Math.floor(cursor / TICK_SEQ) > Math.floor(Math.max(k, last) / TICK_SEQ))) {
              cursors.set(leg, last);
              losses.dropped++;
              losses.gapLegs.add(leg);
              continue;
            }
            if (gapAt !== null) written += Number(addTick.run(id, gapAt, null, null, null, null, null).changes);
            losses.gapLegs.delete(leg);
            cursors.set(leg, cursor);
          }
          const bq = b === null || a === null ? null : qtyNum(bidQty);
          const aq = b === null || a === null ? null : qtyNum(askQty);
          const inserted = Number(addTick.run(id, cursor, b, a, bq, aq, b === null || a === null ? null : srcNum(src)).changes);
          written += inserted;
          if (!inserted) { losses.dropped++; losses.gapLegs.add(leg); }
          else if (b === null || a === null) losses.gapLegs.delete(leg);
        }
        return written;
      });
    },
    appendSignals(rows: readonly SignalRow[]): number {
      if (!rows.length) return 0;
      return transaction(() => {
        for (const row of rows) addSignal.run(Math.trunc(row.t), String(row.pair), String(row.direction), String(row.outcome), row.reason === null ? null : String(row.reason).slice(0, 200),
          num(row.deviation), num(row.baseline), num(row.entryBps), num(row.aBid), num(row.aAsk), num(row.bBid), num(row.bAsk));
        return rows.length;
      });
    },
    /** 配对对应的参考腿（第 36 节）：同一配对只留最新的一条，at 是最近一次确认的时刻。 */
    saveRefs(rows: readonly { pair: string; leg: string }[], t: number): void {
      if (!rows.length) return;
      transaction(() => { for (const row of rows) addRef.run(String(row.pair), String(row.leg), Math.trunc(t)); });
    },
    /** 按参考源分别保存配对到参考腿的映射（第 48 节）：Binance 仍写原 pair_refs 保持兼容与可回滚。 */
    saveSourceRefs(source: string, rows: readonly { pair: string; leg: string }[], t: number): void {
      if (!rows.length) return;
      if (source === 'binance') {
        transaction(() => { for (const row of rows) addRef.run(String(row.pair), String(row.leg), Math.trunc(t)); });
        return;
      }
      const refSource = String(source);
      transaction(() => { for (const row of rows) addSourceRef.run(String(row.pair), refSource, String(row.leg), Math.trunc(t)); });
    },
    /** 按有界批次删掉 cutoff（毫秒）之前的行，避免单次大删除长期锁库；返回删除的逐笔与信号行数。 */
    prune(cutoff: number, options?: { batchSize?: number; maxDeleted?: number }): number {
      const batchSize = Math.max(1, Math.trunc(options?.batchSize ?? TICK_PRUNE_BATCH_SIZE));
      const maxDeleted = options?.maxDeleted !== undefined ? Math.max(1, Math.trunc(options.maxDeleted)) : Infinity;
      pruneRefs.run(cutoff);
      pruneSourceRefs.run(cutoff);
      let deleted = 0;
      while (deleted < maxDeleted) {
        const limit = Math.min(batchSize, maxDeleted - deleted);
        const removed = Number(pruneSignalsBatch.run(cutoff, limit).changes);
        deleted += removed;
        if (removed < limit) break;
      }
      const bound = cutoff * TICK_SEQ;
      for (const row of allLegs.all() as { id: number }[]) {
        while (deleted < maxDeleted) {
          const limit = Math.min(batchSize, maxDeleted - deleted);
          const removed = Number(pruneTicksBatch.run(row.id, row.id, bound, limit).changes);
          deleted += removed;
          if (removed < limit) break;
        }
        if (deleted >= maxDeleted) break;
      }
      return deleted;
    },
    /** 在用页的字节数（删除后空出来的页不计）。 */
    bytes(): number {
      const count = Number((pages.get() as { page_count: number }).page_count), free = Number((freePages.get() as { freelist_count: number }).freelist_count);
      return Math.max(0, count - free) * Number((pageSize.get() as { page_size: number }).page_size);
    },
    close(): void { db.close(); },
  };
}
export type TickStore = ReturnType<typeof openTickStore>;

/** 只读端（主线程的只读视图用）：文件必须已经存在。 */
export function openTickReader(file: string) {
  const db = new DatabaseSync(file, { readOnly: true });
  const prepared = (() => {
    try {
      db.exec('PRAGMA busy_timeout=2000; PRAGMA query_only=ON; PRAGMA cache_size=-512; PRAGMA temp_store=FILE');
      const tableInfo = db.prepare('PRAGMA table_info(ticks)');
      // 写入端迁移之前旧库缺后加的列：缺的按 NULL 读，每次读取时再看一眼，补齐后换成带列的语句。
      const columns = (): { qty: boolean; src: boolean } => {
        const tickCols = new Set((tableInfo.all() as { name: string }[]).map(col => col.name));
        return { qty: tickCols.has('bid_qty') && tickCols.has('ask_qty'), src: tickCols.has('src_ms') };
      };
      const pageOf = (has: { qty: boolean; src: boolean }) => db.prepare(
        `SELECT k, bid, ask, ${has.qty ? 'bid_qty, ask_qty' : 'NULL AS bid_qty, NULL AS ask_qty'}, ${has.src ? 'src_ms' : 'NULL AS src_ms'} FROM ticks WHERE leg = ? AND k > ? ORDER BY k LIMIT ?`);
      const has = columns();
      return {
        legId: db.prepare('SELECT id FROM legs WHERE key = ?'),
        columns, pageOf, has,
        page: pageOf(has),
        first: db.prepare('SELECT min(k) AS k FROM ticks WHERE leg = ?'), last: db.prepare('SELECT max(k) AS k FROM ticks WHERE leg = ?'),
        signalsAll: db.prepare('SELECT * FROM signals WHERE id > ? ORDER BY id LIMIT ?'), signalsPair: db.prepare('SELECT * FROM signals WHERE pair = ? AND id > ? ORDER BY id LIMIT ?'),
      };
    } catch (error) { db.close(); throw error; }
  })();
  const { legId, columns, pageOf, first, last, signalsAll, signalsPair } = prepared;
  let { has, page } = prepared;
  const idOf = (leg: string): number | null => { const row = legId.get(leg) as { id: number } | undefined; return row ? Number(row.id) : null; };
  let refStatement: typeof first | null = null;
  let sourceRefStatement: typeof first | null = null;
  let previewStatements: { legs: typeof first; ticks: typeof first; signalsFirst: typeof first; signals: typeof first } | null = null;
  const kOf = (statement: typeof first, id: number): number | null => { const k = (statement.get(id) as { k: number | null } | undefined)?.k; return k === null || k === undefined ? null : Number(k); };
  return {
    /** src 只在这一行有交易所时间时才有这个属性（第 63 节）。 */
    ticksAfter(leg: string, after: number, limit: number): { k: number; bid: number | null; ask: number | null; bidQty: number | null; askQty: number | null; src?: number }[] {
      const id = idOf(leg);
      if (id === null) return [];
      if (!has.qty || !has.src) {
        const now = columns();
        if (now.qty !== has.qty || now.src !== has.src) { has = now; page = pageOf(has); }
      }
      return (page.all(id, after, limit) as { k: number; bid: number | null; ask: number | null; bid_qty: number | null; ask_qty: number | null; src_ms: number | null }[]).map(row => {
        const src = srcNum(row.src_ms);
        return { k: Number(row.k), bid: num(row.bid), ask: num(row.ask), bidQty: qtyNum(row.bid_qty), askQty: qtyNum(row.ask_qty), ...(src !== null ? { src } : {}) };
      });
    },
    /** 这条腿最早与最晚一行的毫秒时刻；没有记录为 null。 */
    range(leg: string): { firstAt: number | null; lastAt: number | null } {
      const id = idOf(leg);
      if (id === null) return { firstAt: null, lastAt: null };
      const a = kOf(first, id), b = kOf(last, id);
      return { firstAt: a === null ? null : Math.floor(a / TICK_SEQ), lastAt: b === null ? null : Math.floor(b / TICK_SEQ) };
    },
    /** 配对对应的参考腿腿键（第 36 / 48 节）；没有对应、或库是还没有这张表的旧版本建的，为 null。 */
    refOf(pair: string, source: 'binance' | 'arcus' = 'binance'): string | null {
      try {
        if (source === 'binance') {
          refStatement ??= db.prepare('SELECT leg FROM pair_refs WHERE pair = ?');
          const row = refStatement.get(pair) as { leg: unknown } | undefined;
          return row && typeof row.leg === 'string' ? row.leg : null;
        }
        sourceRefStatement ??= db.prepare('SELECT leg FROM pair_ref_sources WHERE pair = ? AND source = ?');
        const row = sourceRefStatement.get(pair, source) as { leg: unknown } | undefined;
        return row && typeof row.leg === 'string' ? row.leg : null;
      } catch (error) {
        if (error instanceof Error && /no such table/i.test(error.message)) return null;
        throw error;
      }
    },
    /**
     * 按保留期截到 cutoff（毫秒）时会删掉的范围：逐腿取最早一行（主键定位），再按主键区间计数，合计到 cap 行就停。
     * 不扫全表，也不碰写入端；oldestAt 是早于 cutoff 的最早一行的时刻，没有为 null。
     */
    retentionScan(cutoff: number, cap = TICK_PREVIEW_COUNT_MAX): { legs: number; affectedLegs: number; oldestAt: number | null; ticks: number; ticksCapped: boolean; signals: number; signalsCapped: boolean } {
      previewStatements ??= {
        legs: db.prepare('SELECT id FROM legs'),
        ticks: db.prepare('SELECT count(*) AS k FROM (SELECT 1 FROM ticks WHERE leg = ? AND k < ? LIMIT ?)'),
        signalsFirst: db.prepare('SELECT min(t) AS k FROM signals'),
        signals: db.prepare('SELECT count(*) AS k FROM (SELECT 1 FROM signals WHERE t < ? LIMIT ?)'),
      };
      const s = previewStatements, bound = Math.floor(cutoff) * TICK_SEQ;
      let legs = 0, affectedLegs = 0, oldest: number | null = null, ticks = 0, ticksCapped = false;
      for (const row of s.legs.all() as { id: number }[]) {
        legs++;
        const id = Number(row.id), firstK = kOf(first, id);
        if (firstK === null || firstK >= bound) continue;
        affectedLegs++;
        const at = Math.floor(firstK / TICK_SEQ);
        if (oldest === null || at < oldest) oldest = at;
        if (ticksCapped) continue;
        const left = cap - ticks;
        const n = Number((s.ticks.get(id, bound, left + 1) as { k: number }).k);
        if (n > left) { ticks = cap; ticksCapped = true; } else ticks += n;
      }
      const signalFirst = (s.signalsFirst.get() as { k: number | null } | undefined)?.k;
      let signals = 0, signalsCapped = false;
      if (typeof signalFirst === 'number' && signalFirst < cutoff) {
        if (oldest === null || signalFirst < oldest) oldest = signalFirst;
        const n = Number((s.signals.get(Math.floor(cutoff), cap + 1) as { k: number }).k);
        if (n > cap) { signals = cap; signalsCapped = true; } else signals = n;
      }
      return { legs, affectedLegs, oldestAt: oldest, ticks, ticksCapped, signals, signalsCapped };
    },
    signalsAfter(pair: string | null, after: number, limit: number): SignalRecord[] {
      const rows = (pair === null ? signalsAll.all(after, limit) : signalsPair.all(pair, after, limit)) as Record<string, unknown>[];
      return rows.map(row => ({
        id: Number(row.id), t: Number(row.t), pair: String(row.pair), direction: String(row.direction), outcome: String(row.outcome) as SignalOutcome,
        reason: row.reason === null ? null : String(row.reason), deviation: num(row.deviation), baseline: num(row.baseline), entryBps: num(row.entry_bps),
        aBid: num(row.a_bid), aAsk: num(row.a_ask), bBid: num(row.b_bid), bAsk: num(row.b_ask),
      }));
    },
    close(): void { db.close(); },
  };
}
export type TickReader = ReturnType<typeof openTickReader>;

export interface TickBatch {
  seq: number; ticks: TickRow[]; signals: SignalRow[];
  /** 新的接收时间行携带暂编号，写入端按已提交的尾行续编。Var 来源时间行与历史重放保留原游标。 */
  freshTicks?: true;
}
/** 一批的写入结果：rows 是交来的逐笔行数，written 是实际写入的；bytes 是最近一次清理时量的在用字节数。 */
export interface TickAck {
  seq: number; rows: number; written: number; signals: number; bytes: number | null; full: boolean; error: string | null;
  /** 丢弃的输入行数、到本批末仍待补断点的腿。written 包含在本批补写的断点。 */
  tickLoss?: { dropped: number; gapLegs: string[] };
}
/** 本线程最近一次成功维护的读数。维护失败仍保留原时刻与读数，error 对应本次尝试。retentionMs 是那次成功清理实际用的保留期，旧线程没有这一项。 */
export interface TickStorageStatus { checkedAt: number | null; bytes: number | null; freeBytes: number | null; full: boolean | null; error: string | null; retentionMs?: number | null }

const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error)).slice(0, 200);

/** 写入与清理的共同逻辑：工作线程与进程内写入（测试）都用它。任何一步出错只体现在应答与日志里，不抛出。 */
export const validRetentionMs = (ms: unknown): ms is number => typeof ms === 'number' && Number.isSafeInteger(ms) && ms >= TICK_RETENTION_MIN_DAYS * DAY_MS && ms <= TICK_RETENTION_MAX_DAYS * DAY_MS;

export function createTickWriter(store: TickStore, log: (line: string) => void, maxBytes = TICK_MAX_BYTES, retentionMs = TICK_RETENTION_DAYS * DAY_MS,
  /** 库所在磁盘的剩余字节数；读不到返回 null（这时只按库的大小判断）。 */ freeBytes: () => number | null = () => null, minFreeBytes = TICK_MIN_FREE_BYTES) {
  let full = false, tooBig = false, diskLow = false, bytes: number | null = null, fullLogAt = -Infinity;
  let checkedAt: number | null = null, lastFree: number | null = null, retention = retentionMs, appliedRetention: number | null = null;
  function write(batch: TickBatch, continueReceiveOrder = false): TickAck {
    let written = 0, signals = 0, error: string | null = null;
    let tickLoss: TickAck['tickLoss'];
    // 停写时逐笔一档与信号都不写：磁盘留给同目录的交易状态。
    if (!full) {
      try {
        const losses = { dropped: 0, gapLegs: new Set<string>() };
        written = store.appendTicks(batch.ticks, continueReceiveOrder, losses);
        if (continueReceiveOrder && losses.dropped) tickLoss = { dropped: losses.dropped, gapLegs: [...losses.gapLegs] };
      } catch (failure) { error = errorText(failure); }
      try { signals = store.appendSignals(batch.signals); } catch (failure) { error ??= errorText(failure); }
    }
    return { seq: batch.seq, rows: batch.ticks.length, written, signals, bytes, full, error, ...(tickLoss && { tickLoss }) };
  }
  return {
    write,
    /** 每个生产者有独立的批号。重复交批复用应答，线程丢失未确认批次后由录制器标断点。 */
    recordingStream(): (batch: TickBatch) => TickAck {
      let last: TickAck | null = null;
      return batch => {
        if (!batch.freshTicks) return write(batch);
        if (last && batch.seq === last.seq) return last;
        if (last && batch.seq < last.seq) return { seq: batch.seq, rows: batch.ticks.length, written: 0, signals: 0, bytes: last.bytes, full: last.full, error: '过期的录制批号' };
        return last = write(batch, true);
      };
    },
    /** 页面改了保留期：下一次维护起按新值清理。越界的值不接受，返回 false。 */
    setRetentionMs(ms: number): boolean {
      if (!validRetentionMs(ms)) return false;
      retention = ms;
      return true;
    },
    maintain(t: number): TickStorageStatus {
      let error: string | null = null;
      try {
        const using = retention;
        store.prune(t - using, { batchSize: TICK_PRUNE_BATCH_SIZE, maxDeleted: TICK_PRUNE_MAX_PER_MAINTAIN });
        appliedRetention = using;
        bytes = store.bytes();
        let free: number | null = null;
        try { free = freeBytes(); } catch { free = null; }
        // 两个条件各有各的回差，互不影响。
        tooBig = bytes > (tooBig ? maxBytes * 0.9 : maxBytes);
        diskLow = free !== null && free < (diskLow ? minFreeBytes * 1.1 : minFreeBytes);
        full = tooBig || diskLow;
        checkedAt = t; lastFree = free;
        if (full && t - fullLogAt >= 600_000) {
          fullLogAt = t;
          log(tooBig ? `varlighter: 逐笔录制库已到 ${Math.round(bytes / 1024 ** 2)} MiB 上限，暂停写入` : `varlighter: 磁盘剩余 ${Math.round((free ?? 0) / 1024 ** 2)} MiB，暂停写入逐笔录制库`);
        }
      } catch (failure) { error = errorText(failure); log(`varlighter: 逐笔录制库清理失败：${error}`); }
      return { checkedAt, bytes, freeBytes: lastFree, full: checkedAt === null ? null : full, error, retentionMs: appliedRetention };
    },
  };
}
