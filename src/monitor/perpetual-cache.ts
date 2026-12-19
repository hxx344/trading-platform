// Monitor M-5b1: the perpetual collector's recoverable public-data cache, in a file of its own (perpetual-cache.sqlite).
// The tables and their writes are the workbench's publicCache (modules/monitor/server/perpetual-store.mjs, c84ba27): one gzip
// JSON entry per contract, the newest 5000 kept, a corrupt entry read as a miss. Kept apart from monitor.sqlite so the
// frequent cache writes never wait on (or hold up) the alert, switch and import writes there; busy_timeout is the
// workbench's 100 ms, a busy write fails quickly and the service retries its dirty entry. Only the service process writes
// it; losing the file loses only cached public figures, which the venues serve again. M-5b2 adds funding_history_cache (the
// settled-funding histories), M-5c price_history_cache (hourly trade closes for the pair chart), M-5d2 quality_samples (the
// quality service's minute samples: one gzip JSON row per minute bucket, the last 24 hours and at most 1440 rows kept, read
// back one minute at a time; the workbench's loadQualitySamples / saveQualitySample).
import { DatabaseSync } from 'node:sqlite';
import { gunzipSync, gzipSync } from 'node:zlib';
import type { PerpetualContractCacheEntry } from '../vendor/perpetual-market-metrics-service.mjs';
import type { QualitySample } from '../vendor/perpetual-quality-service.mjs';

export const PERPETUAL_CACHE_FILE = 'perpetual-cache.sqlite';
const MAX_ROWS = 5000, MAX_ENTRY_BYTES = 1_000_000;
/** The workbench's quality-sample bounds: 24 hours, one bucket a minute, 2 MB decoded per bucket. */
const QUALITY_WINDOW_MS = 86_400_000, QUALITY_MAX_ROWS = 1440, QUALITY_MAX_BYTES = 2_000_000;

export interface PerpetualCacheTable {
  /** One entry by key, or the newest `limit` (at most 5000) without one. */
  load(key?: string, limit?: number): PerpetualContractCacheEntry[];
  save(entry: PerpetualContractCacheEntry): void;
}
export interface PerpetualCache {
  loadContractMetrics: PerpetualCacheTable['load'];
  saveContractMetrics: PerpetualCacheTable['save'];
  loadFundingHistory: PerpetualCacheTable['load'];
  saveFundingHistory: PerpetualCacheTable['save'];
  loadPriceHistory: PerpetualCacheTable['load'];
  savePriceHistory: PerpetualCacheTable['save'];
  /** M-5d2: the samples of the 24 hours before `now`, oldest first, decoded one bucket at a time; a corrupt bucket is skipped. */
  loadQualitySamples(now: number): Generator<QualitySample>;
  /** M-5d2: inserts one minute's rows (an existing bucket is kept) and prunes to 24 hours and 1440 rows. */
  saveQualitySample(bucket: number, rows: unknown[]): void;
  close(): void;
}

export function openPerpetualCache(file: string): PerpetualCache {
  const db = new DatabaseSync(file);
  try {
    db.exec('PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL; PRAGMA busy_timeout=100; PRAGMA cache_size=-1024; PRAGMA temp_store=FILE; PRAGMA wal_autocheckpoint=1000; PRAGMA journal_size_limit=4194304;');
    db.exec('CREATE TABLE IF NOT EXISTS contract_metrics_cache (id TEXT PRIMARY KEY, updated_at INTEGER NOT NULL, payload BLOB NOT NULL); CREATE TABLE IF NOT EXISTS funding_history_cache (id TEXT PRIMARY KEY, updated_at INTEGER NOT NULL, payload BLOB NOT NULL); CREATE TABLE IF NOT EXISTS price_history_cache (id TEXT PRIMARY KEY, updated_at INTEGER NOT NULL, payload BLOB NOT NULL); CREATE TABLE IF NOT EXISTS quality_samples (bucket INTEGER PRIMARY KEY, payload BLOB NOT NULL);');
    const insertSample = db.prepare('INSERT INTO quality_samples(bucket,payload) VALUES (?,?) ON CONFLICT(bucket) DO NOTHING');
    const pruneSamples = db.prepare(`DELETE FROM quality_samples WHERE bucket<=? OR bucket NOT IN (SELECT bucket FROM quality_samples ORDER BY bucket DESC LIMIT ${QUALITY_MAX_ROWS})`);
    function publicCache(table: string): PerpetualCacheTable {
      const TRIM_HYSTERESIS = 64;
      db.exec(`CREATE INDEX IF NOT EXISTS ${table}_updated_at ON ${table}(updated_at DESC)`);
      const selectOne = db.prepare(`SELECT payload FROM ${table} WHERE id=?`);
      const selectRecent = db.prepare(`SELECT payload FROM ${table} ORDER BY updated_at DESC LIMIT ?`);
      const write = db.prepare(`INSERT INTO ${table}(id,updated_at,payload) VALUES (?,?,?) ON CONFLICT(id) DO UPDATE SET updated_at=excluded.updated_at,payload=excluded.payload`);
      const trim = db.prepare(`DELETE FROM ${table} WHERE id NOT IN (SELECT id FROM ${table} ORDER BY updated_at DESC LIMIT ${MAX_ROWS})`);
      const size = db.prepare(`SELECT COUNT(*) AS count FROM ${table}`);
      let knownRows = Number((size.get() as { count: number }).count);
      let writesSinceCheck = 0;
      return {
        load(key, limit = 500) {
          const rows = key === undefined ? selectRecent.all(Math.max(1, Math.min(MAX_ROWS, Math.trunc(limit) || 500))) : selectOne.all(key);
          return rows.flatMap(row => {
            try { return [JSON.parse(gunzipSync(row.payload as Uint8Array, { maxOutputLength: MAX_ENTRY_BYTES }).toString()) as PerpetualContractCacheEntry]; }
            catch { return []; } // A corrupt recoverable cache is a miss, never invented data.
          });
        },
        save(entry) {
          if (!entry || typeof entry.key !== 'string' || !entry.key || entry.key.length > 200 || !Number.isSafeInteger(entry.lastAccessAt) || entry.lastAccessAt < 0) throw new Error('Invalid contract cache entry');
          const json = JSON.stringify(entry);
          if (Buffer.byteLength(json) > MAX_ENTRY_BYTES) throw new Error('Contract cache entry exceeds size limit');
          const payload = gzipSync(json, { level: 1 });
          db.exec('BEGIN IMMEDIATE');
          try {
            write.run(entry.key, entry.lastAccessAt, payload);
            let nextKnownRows = knownRows;
            let nextWritesSinceCheck = writesSinceCheck + 1;
            if (nextKnownRows + nextWritesSinceCheck > MAX_ROWS + TRIM_HYSTERESIS) {
              nextWritesSinceCheck = 0;
              nextKnownRows = Number((size.get() as { count: number }).count);
              if (nextKnownRows > MAX_ROWS + TRIM_HYSTERESIS) {
                trim.run();
                nextKnownRows = MAX_ROWS;
              }
            }
            db.exec('COMMIT');
            knownRows = nextKnownRows;
            writesSinceCheck = nextWritesSinceCheck;
          } catch (error) {
            try { db.exec('ROLLBACK'); } catch { /* SQLite may have auto-rolled back */ }
            throw error;
          }
        },
      };
    }
    const metrics = publicCache('contract_metrics_cache'), funding = publicCache('funding_history_cache'), price = publicCache('price_history_cache');
    let closed = false;
    const checkpointTimer = file !== ':memory:' ? setInterval(() => {
      if (closed) return;
      try {
        const row = db.prepare('PRAGMA wal_checkpoint(PASSIVE)').get() as { busy?: number; log?: number; checkpointed?: number } | undefined;
        if (row && Number(row.busy) === 0 && Number(row.log) > 0 && Number(row.checkpointed) === Number(row.log)) {
          try { db.exec('PRAGMA busy_timeout = 0; PRAGMA wal_checkpoint(TRUNCATE);'); }
          finally { db.exec('PRAGMA busy_timeout = 100;'); }
        }
      } catch { /* best effort */ }
    }, 10 * 60_000) : null;
    checkpointTimer?.unref?.();
    return {
      loadContractMetrics: metrics.load,
      saveContractMetrics: metrics.save,
      loadFundingHistory: funding.load,
      saveFundingHistory: funding.save,
      loadPriceHistory: price.load,
      savePriceHistory: price.save,
      *loadQualitySamples(now) {
        // Its own statement per iterator (interleaved readers stay independent), decoded one minute at a time.
        for (const row of db.prepare(`SELECT bucket,payload FROM quality_samples WHERE bucket>? AND bucket<=? ORDER BY bucket LIMIT ${QUALITY_MAX_ROWS}`).iterate(now - QUALITY_WINDOW_MS, now)) {
          try { yield { bucket: Number(row.bucket), rows: JSON.parse(gunzipSync(row.payload as Uint8Array, { maxOutputLength: QUALITY_MAX_BYTES }).toString()) as unknown[] }; }
          catch { /* A corrupt public-history bucket stays a gap, never invented data. */ }
        }
      },
      saveQualitySample(bucket, rows) {
        const payload = gzipSync(JSON.stringify(rows), { level: 1 });
        db.exec('BEGIN IMMEDIATE');
        try { insertSample.run(bucket, payload); pruneSamples.run(bucket - QUALITY_WINDOW_MS); db.exec('COMMIT'); }
        catch (error) {
          try { db.exec('ROLLBACK'); } catch { /* SQLite may have auto-rolled back */ }
          throw error;
        }
      },
      close() { if (!closed) { closed = true; if (checkpointTimer) clearInterval(checkpointTimer); db.close(); } },
    };
  } catch (error) { db.close(); throw error; }
}
