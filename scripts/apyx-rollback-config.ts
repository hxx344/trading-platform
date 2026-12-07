// Apyx v0.206.0 -> v0.205.0 回滚前配置清理工具（docs/apyx.md §11.1，遵循 L063）：
// 1) 在修改任意 SQLite 前先以 0600 权限冷备份原库（含可选 -wal / -shm）；存在未提交回滚日志 (-journal) 时拒绝修改；
// 2) 从 apyx-flash-loop.sqlite (fl_config) 剥离 10 个 v0.206.0 新增字段，并将 v0.206.0 新增路由枚举 (curve_ng / adapter)
//    归一化为 auto、将超出 v0.205.0 上限 (8 个) 的 builderEndpoints 截断为前 8 个；
// 3) 从 apyx.sqlite (apyx_alert_config) 剥离 6 个 v0.206.0 新增前兆告警键，完整保留全部 15 个 v0.205.0 键与飞书告警开关；
// 4) 严格幂等：重复执行若无需修改则不重写库、不生成多余备份；写后执行 WAL TRUNCATE checkpoint 便于旧版直接冷启。
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { parseArgs } from 'node:util';
import { APYX_ALERT_V0206_ONLY_KEYS } from '../src/apyx/alerts.ts';
import {
  FLASH_LOOP_V0205_MAX_BUILDERS,
  FLASH_LOOP_V0205_ROUTERS,
  FLASH_LOOP_V0206_ONLY_KEYS,
} from '../src/apyx/flash-loop-types.ts';
import { APYX_DB_FILE } from '../src/apyx/store.ts';

const FLASH_LOOP_DB_FILE = 'apyx-flash-loop.sqlite';

export interface RollbackDbOutcome {
  dbPath: string;
  found: boolean;
  hasConfigRow: boolean;
  changed: boolean;
  strippedKeys: string[];
  normalizedFields: string[];
  backupFiles: string[];
}

export interface ApyxRollbackConfigOptions {
  dataDir: string;
  dryRun?: boolean;
  backupDir?: string;
  /** 允许在存在 -shm（疑似服务仍在运行）时强制继续；默认 false，遵循 L063 要求先停服再改库。 */
  allowActiveShm?: boolean;
  now?: () => number;
}

export interface ApyxRollbackConfigResult {
  dataDir: string;
  dryRun: boolean;
  backupDir: string | null;
  flashLoop: RollbackDbOutcome;
  alerts: RollbackDbOutcome;
}

function formatStamp(ms: number): string {
  return new Date(ms).toISOString().replace(/[:.]/g, '-');
}

function ensureSafeForOfflineEdit(dbPath: string, allowActiveShm: boolean): void {
  if (existsSync(`${dbPath}-journal`)) {
    throw new Error(`检测到未提交的 SQLite 回滚日志 ${dbPath}-journal，请先确认服务已正常退出后再重试`);
  }
  if (!allowActiveShm && existsSync(`${dbPath}-shm`)) {
    throw new Error(`检测到 ${dbPath}-shm（服务可能仍在运行），请先停止 trading-platform 服务再执行回滚清理（若已停服确认残留可加 --allow-active-shm）`);
  }
}

function backupSqliteFiles(dbPath: string, baseName: string, backupDir: string, stamp: string): string[] {
  mkdirSync(backupDir, { recursive: true, mode: 0o700 });
  const copied: string[] = [];
  for (const suffix of ['', '-wal', '-shm']) {
    const src = `${dbPath}${suffix}`;
    if (!existsSync(src)) continue;
    const dst = join(backupDir, `${baseName}.${stamp}${suffix}.bak`);
    copyFileSync(src, dst);
    try { chmodSync(dst, 0o600); } catch { /* Windows ignores POSIX mode */ }
    copied.push(dst);
  }
  return copied;
}

function hasTable(db: DatabaseSync, tableName: string): boolean {
  const row = db.prepare("SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = ?").get(tableName) as { ok?: number } | undefined;
  return Boolean(row?.ok);
}

/** L063 安全只读检查：始终复制到临时目录再读取（含可选 -wal/-shm 重放），绝不向原数据目录写入或创建 -shm。 */
function inspectSqliteSafely<T>(dbPath: string, baseName: string, fn: (db: DatabaseSync) => T): T {
  const scratch = mkdtempSync(join(tmpdir(), 'apyx-rollback-inspect-'));
  try {
    const copyPath = join(scratch, baseName);
    for (const suffix of ['', '-wal', '-shm']) {
      const src = `${dbPath}${suffix}`;
      if (existsSync(src)) copyFileSync(src, `${copyPath}${suffix}`);
    }
    const copyDb = new DatabaseSync(copyPath);
    try {
      return fn(copyDb);
    } finally {
      copyDb.close();
    }
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

function rollbackFlashLoopDb(
  dataDir: string,
  backupDir: string,
  stamp: string,
  dryRun: boolean,
  allowActiveShm: boolean,
): RollbackDbOutcome {
  const dbPath = join(dataDir, FLASH_LOOP_DB_FILE);
  const outcome: RollbackDbOutcome = {
    dbPath,
    found: existsSync(dbPath),
    hasConfigRow: false,
    changed: false,
    strippedKeys: [],
    normalizedFields: [],
    backupFiles: [],
  };
  if (!outcome.found) return outcome;
  ensureSafeForOfflineEdit(dbPath, allowActiveShm);

  // 先只读检查是否需要改动，幂等场景零写盘、零多余备份（含非空 WAL 安全重放）
  const parsedObj = inspectSqliteSafely(dbPath, FLASH_LOOP_DB_FILE, ro => {
    if (!hasTable(ro, 'fl_config')) return null;
    const row = ro.prepare('SELECT config_json FROM fl_config WHERE id = 1').get() as { config_json?: string } | undefined;
    if (!row?.config_json) return null;
    outcome.hasConfigRow = true;
    const parsed: unknown = JSON.parse(row.config_json);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error(`${FLASH_LOOP_DB_FILE} 中 fl_config.config_json 不是合法 JSON 对象`);
    }
    return { ...(parsed as Record<string, unknown>) };
  });
  if (!parsedObj) return outcome;

  for (const key of FLASH_LOOP_V0206_ONLY_KEYS) {
    if (Object.prototype.hasOwnProperty.call(parsedObj, key)) {
      delete parsedObj[key];
      outcome.strippedKeys.push(key);
    }
  }
  const v205Routers = new Set<string>(FLASH_LOOP_V0205_ROUTERS);
  if (typeof parsedObj.routerPreference === 'string' && !v205Routers.has(parsedObj.routerPreference)) {
    const prev = parsedObj.routerPreference;
    parsedObj.routerPreference = 'auto';
    outcome.normalizedFields.push(`routerPreference:${prev}->auto`);
  }
  if (Array.isArray(parsedObj.builderEndpoints) && parsedObj.builderEndpoints.length > FLASH_LOOP_V0205_MAX_BUILDERS) {
    const prevLen = parsedObj.builderEndpoints.length;
    parsedObj.builderEndpoints = parsedObj.builderEndpoints.slice(0, FLASH_LOOP_V0205_MAX_BUILDERS);
    outcome.normalizedFields.push(`builderEndpoints:${prevLen}->${FLASH_LOOP_V0205_MAX_BUILDERS}`);
  }

  outcome.changed = outcome.strippedKeys.length > 0 || outcome.normalizedFields.length > 0;
  if (!outcome.changed || dryRun) return outcome;

  outcome.backupFiles = backupSqliteFiles(dbPath, FLASH_LOOP_DB_FILE, backupDir, stamp);
  const rw = new DatabaseSync(dbPath);
  try {
    rw.exec('PRAGMA busy_timeout=5000;');
    rw.exec('BEGIN IMMEDIATE');
    try {
      rw.prepare('UPDATE fl_config SET config_json = ? WHERE id = 1').run(JSON.stringify(parsedObj));
      rw.exec('COMMIT');
    } catch (error) {
      try { rw.exec('ROLLBACK'); } catch { /* ignore */ }
      throw error;
    }
    rw.exec('PRAGMA wal_checkpoint(TRUNCATE);');
  } finally {
    rw.close();
  }
  return outcome;
}

function rollbackAlertsDb(
  dataDir: string,
  backupDir: string,
  stamp: string,
  dryRun: boolean,
  allowActiveShm: boolean,
): RollbackDbOutcome {
  const dbPath = join(dataDir, APYX_DB_FILE);
  const outcome: RollbackDbOutcome = {
    dbPath,
    found: existsSync(dbPath),
    hasConfigRow: false,
    changed: false,
    strippedKeys: [],
    normalizedFields: [],
    backupFiles: [],
  };
  if (!outcome.found) return outcome;
  ensureSafeForOfflineEdit(dbPath, allowActiveShm);

  const parsedObj = inspectSqliteSafely(dbPath, APYX_DB_FILE, ro => {
    if (!hasTable(ro, 'apyx_alert_config')) return null;
    const row = ro.prepare('SELECT json FROM apyx_alert_config WHERE id = 1').get() as { json?: string } | undefined;
    if (!row?.json) return null;
    outcome.hasConfigRow = true;
    const parsed: unknown = JSON.parse(row.json);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error(`${APYX_DB_FILE} 中 apyx_alert_config.json 不是合法 JSON 对象`);
    }
    return { ...(parsed as Record<string, unknown>) };
  });
  if (!parsedObj) return outcome;

  for (const key of APYX_ALERT_V0206_ONLY_KEYS) {
    if (Object.prototype.hasOwnProperty.call(parsedObj, key)) {
      delete parsedObj[key];
      outcome.strippedKeys.push(key);
    }
  }

  outcome.changed = outcome.strippedKeys.length > 0;
  if (!outcome.changed || dryRun) return outcome;

  outcome.backupFiles = backupSqliteFiles(dbPath, APYX_DB_FILE, backupDir, stamp);
  const rw = new DatabaseSync(dbPath);
  try {
    rw.exec('PRAGMA busy_timeout=5000;');
    rw.exec('BEGIN IMMEDIATE');
    try {
      rw.prepare('UPDATE apyx_alert_config SET json = ? WHERE id = 1').run(JSON.stringify(parsedObj));
      rw.exec('COMMIT');
    } catch (error) {
      try { rw.exec('ROLLBACK'); } catch { /* ignore */ }
      throw error;
    }
    rw.exec('PRAGMA wal_checkpoint(TRUNCATE);');
  } finally {
    rw.close();
  }
  return outcome;
}

export function rollbackApyxConfigToV0205(options: ApyxRollbackConfigOptions): ApyxRollbackConfigResult {
  const dataDir = resolve(options.dataDir);
  if (!existsSync(dataDir)) {
    throw new Error(`数据目录不存在：${dataDir}`);
  }
  const dryRun = options.dryRun === true;
  const allowActiveShm = options.allowActiveShm === true;
  const stamp = formatStamp((options.now ?? Date.now)());
  const backupDir = resolve(options.backupDir ?? join(dataDir, 'apyx-rollback-backups'));

  const flashLoop = rollbackFlashLoopDb(dataDir, backupDir, stamp, dryRun, allowActiveShm);
  const alerts = rollbackAlertsDb(dataDir, backupDir, stamp, dryRun, allowActiveShm);
  const anyBackedUp = flashLoop.backupFiles.length > 0 || alerts.backupFiles.length > 0;

  return {
    dataDir,
    dryRun,
    backupDir: anyBackedUp ? backupDir : null,
    flashLoop,
    alerts,
  };
}

function usage(): string {
  return [
    '用法：node scripts/apyx-rollback-config.ts --data-dir <服务数据目录> [--dry-run] [--backup-dir <备份目录>] [--allow-active-shm]',
    '',
    '说明：在从 v0.206.0 回退到 v0.205.0 前，先冷备份 SQLite，再剥离 v0.206.0 新增的',
    '      10 个循环贷配置键（fl_config）与 6 个飞书前兆告警键（apyx_alert_config），',
    '      并归一化 routerPreference / builderEndpoints，确保 v0.205.0 干净启动且保留飞书告警设置。',
    '      脚本严格幂等，重复运行无副作用。请先停止 trading-platform 服务再执行。',
  ].join('\n');
}

function main(): void {
  const { values } = parseArgs({
    options: {
      'data-dir': { type: 'string' },
      'backup-dir': { type: 'string' },
      'dry-run': { type: 'boolean', default: false },
      'allow-active-shm': { type: 'boolean', default: false },
      help: { type: 'boolean', short: 'h', default: false },
    },
  });
  if (values.help || !values['data-dir']) {
    process.stdout.write(`${usage()}\n`);
    if (!values.help) process.exitCode = 1;
    return;
  }

  const res = rollbackApyxConfigToV0205({
    dataDir: values['data-dir'],
    backupDir: values['backup-dir'],
    dryRun: values['dry-run'],
    allowActiveShm: values['allow-active-shm'],
  });
  const modeTag = res.dryRun ? '[dry-run] ' : '';
  const describe = (name: string, o: RollbackDbOutcome): string => {
    if (!o.found) return `${modeTag}${name}: 未找到 ${o.dbPath}，跳过`;
    if (!o.hasConfigRow) return `${modeTag}${name}: 无配置记录，跳过`;
    if (!o.changed) return `${modeTag}${name}: 已兼容 v0.205.0（无需改动）`;
    const parts: string[] = [];
    if (o.strippedKeys.length > 0) parts.push(`剥离字段 ${o.strippedKeys.length} 项 (${o.strippedKeys.join(', ')})`);
    if (o.normalizedFields.length > 0) parts.push(`归一化 (${o.normalizedFields.join(', ')})`);
    if (o.backupFiles.length > 0) parts.push(`已备份至 ${o.backupFiles.join(', ')}`);
    return `${modeTag}${name}: ${parts.join('；')}`;
  };
  process.stdout.write(`${describe('apyx-flash-loop.sqlite', res.flashLoop)}\n`);
  process.stdout.write(`${describe('apyx.sqlite', res.alerts)}\n`);
}

if (import.meta.main) {
  try {
    main();
  } catch (error) {
    process.stderr.write(`apyx-rollback-config 失败：${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  }
}
