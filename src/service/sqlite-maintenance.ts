// Explicit local maintenance only. Nothing imports this CLI from the running services or installer.
import { lstatSync, realpathSync, statfsSync, unlinkSync } from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { gunzipSync, gzipSync } from 'node:zlib';
import { convertFunding, validateRelations } from './funding-conversion.ts';

const RECORDINGS = ['aster-wick-recording.sqlite', 'cex-wick-recording.sqlite'];
const HISTORY = ['funding-settlements.sqlite', 'funding-arb.sqlite'];
const CACHE = 'perpetual-cache.sqlite';
const SIDES = ['-wal', '-shm', '-journal'];

function inspect(path: string) {
  const info = lstatSync(path, { throwIfNoEntry: false });
  if (info && (!info.isFile() || info.nlink !== 1 || (process.getuid && info.uid !== process.getuid()))) {
    throw Error('拒绝非普通文件、链接或属主不匹配的数据库');
  }
  return info;
}

function verify(db: DatabaseSync) {
  const checks = db.prepare('PRAGMA integrity_check(1)').all();
  if (checks.length !== 1 || checks[0]!.integrity_check !== 'ok' || db.prepare('PRAGMA foreign_key_check').get()) {
    throw Error('数据库完整性检查失败');
  }
}

function recording(db: DatabaseSync, cex: boolean) {
  const required = ['rec_symbols','rec_sessions','rec_books','rec_agg_trades','rec_universe_scans','rec_universe_items','rec_events'];
  const allowed = [...required, 'rec_chunks', 'rec_chunk_legs', 'sqlite_sequence'];
  const names = db.prepare("SELECT name FROM sqlite_schema WHERE type='table'").all().map(row => String(row.name));
  const venue = db.prepare("SELECT 1 FROM pragma_table_info('rec_events') WHERE name='venue'").get();
  if (db.prepare('PRAGMA user_version').get()!.user_version !== 1 || names.some(n => !allowed.includes(n)) ||
      required.some(n => !names.includes(n)) || !!venue !== cex ||
      db.prepare("SELECT 1 FROM sqlite_schema WHERE type IN ('trigger','view')").get()) throw Error('拒绝删除非预期的接针录制库');
  db.prepare('SELECT venue,sym_id,k,bid,ask FROM rec_books LIMIT 0');
  db.prepare('SELECT session_id,started_at FROM rec_sessions LIMIT 0');
  db.prepare('SELECT session_id,symbol,kind FROM rec_events LIMIT 0');
}

function compressCache(db: DatabaseSync) {
  validateRelations(db, false);
  let count = 0;
  for (const table of ['contract_metrics_cache', 'funding_history_cache', 'price_history_cache', 'quality_samples']) {
    const key = table === 'quality_samples' ? 'bucket' : 'id';
    const write = db.prepare(`UPDATE ${table} SET payload=? WHERE ${key}=?`);
    const maxOutputLength = key === 'bucket' ? 2_000_000 : 1_000_000;
    for (const row of db.prepare(`SELECT ${key} AS k,payload FROM ${table} ORDER BY ${key}`).iterate()) {
      if (!(row.payload instanceof Uint8Array)) throw Error('缓存格式错误');
      const raw = gunzipSync(row.payload, { maxOutputLength });
      const next = gzipSync(raw, { level: 9 });
      if (next.length < row.payload.length) {
        if (!gunzipSync(next, { maxOutputLength }).equals(raw) || write.run(next, row.k!).changes !== 1) throw Error('缓存校验失败');
      }
      count++;
    }
  }
  return count;
}

export function maintainSqlite(directory: string, flags: string[], report: (line: string) => void) {
  const pack = flags.includes('--pack'), unpack = flags.includes('--unpack'), remove = flags.includes('--delete-retired-recordings');
  if (!isAbsolute(directory) || flags.some(f => !['--pack','--unpack','--delete-retired-recordings'].includes(f))
      || (unpack && (pack || remove))) throw Error('用法：sqlite-maintenance.ts <数据目录绝对路径> [--pack] [--delete-retired-recordings] 或 [--unpack]');
  const dir = resolve(directory), info = lstatSync(dir);
  if (!info.isDirectory() || (process.getuid && (info.uid !== process.getuid() || process.getuid() === 0 || realpathSync(dir) !== dir))) {
    throw Error('请以数据目录的非 root 属主在真实目录运行');
  }
  const preview = !flags.length;
  const files = [...(remove || preview ? RECORDINGS : []), ...(pack || unpack || preview ? HISTORY : []), ...(pack || preview ? [CACHE] : [])];
  for (const name of files) {
    report(name);
    const path = join(dir, name), main = inspect(path);
    const sides = SIDES.map(s => inspect(path + s));
    const before = (main?.size ?? 0) + sides.reduce((sum, s) => sum + (s?.size ?? 0), 0);
    if (!main) {
      if (before || sides.some(Boolean)) throw Error('缺少主库，保留孤立的旁路文件');
      report('不存在，跳过');
      continue;
    }
    if (preview) { report(`预览：${before} 字节`); continue; }
    const retired = RECORDINGS.includes(name);
    const db = new DatabaseSync(path);
    try {
      db.exec('PRAGMA busy_timeout=0; PRAGMA trusted_schema=OFF; PRAGMA cache_size=-65536; PRAGMA synchronous=FULL; PRAGMA locking_mode=EXCLUSIVE; BEGIN EXCLUSIVE; COMMIT');
      if (retired) recording(db, name === RECORDINGS[1]);
      verify(db);
      if (!retired) {
        const table = name === HISTORY[0] ? 'settlements' : 'leg_funding_samples';
        const unchanged = unpack && !db.prepare("SELECT 1 FROM pragma_table_info(?) WHERE name='block_v1'").get(table);
        if (!unchanged) {
          const fs = statfsSync(dir);
          if (fs.bavail * fs.bsize < 3 * before + 128 * 1024 ** 2) throw Error('可用空间不足，未开始转换');
        }
        db.exec('BEGIN EXCLUSIVE');
        try {
          const rows = name === CACHE ? compressCache(db)
            : convertFunding(db, table, pack);
          verify(db);
          db.exec('COMMIT');
          if (unchanged) { report(`已是普通表，核对 ${rows} 行，跳过收缩`); continue; }
          report(`核对 ${rows} 行并提交，准备收缩文件`);
        } catch (error) {
          if (db.isTransaction) db.exec('ROLLBACK');
          throw error;
        }
        db.exec('PRAGMA wal_checkpoint(TRUNCATE); VACUUM; PRAGMA wal_checkpoint(TRUNCATE)');
        verify(db);
      }
    } finally { db.close(); }
    if (retired) {
      const current = inspect(path);
      if (!current || current.dev !== main.dev || current.ino !== main.ino || SIDES.some(s => inspect(path + s))) {
        throw Error('录制库已变更或仍有旁路文件，保留原库');
      }
      unlinkSync(path);
      report(`已删除退役录制，原占用 ${before} 字节`);
    } else {
      const after = inspect(path)!.size + SIDES.reduce((sum, s) => sum + (inspect(path + s)?.size ?? 0), 0);
      report(`${before} → ${after} 字节，${(before / after).toFixed(2)} 倍`);
    }
  }
}

if (import.meta.main) {
  try {
    process.umask(0o077);
    maintainSqlite(process.argv[2] ?? '', process.argv.slice(3), line => process.stdout.write(line + '\n'));
  } catch (error) {
    process.stderr.write(`维护停止：${(error as Error).message}\n`);
    process.exitCode = 1;
  }
}
