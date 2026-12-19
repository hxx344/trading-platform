// Apyx v0.206.x -> v0.205.0 回滚前配置与钱包清理工具（docs/apyx.md §11.1，遵循 L063）：
// 1) 统一预检全部目标 SQLite（apyx-flash-loop.sqlite / apyx.sqlite）与两份热钱包 JSON（apyx-wallet.json / apyx-flash-loop-wallet.json），
//    校验 -journal / -shm 及 apyusd-apxusd 市场约束，全部预检通过后再执行任何写操作（防半回滚）；
// 2) 冷备目录强制 0700、冷备文件改用 openSync('wx', 0o600) + fsyncSync（防 0644 权限窗口与符号链接覆盖）；
// 3) 从 apyx-flash-loop.sqlite (fl_config) 剥离 v0.206.x 新增字段、归一化 routerPreference 与 builderEndpoints；
// 4) 从 apyx.sqlite (apyx_alert_config) 剥离 v0.206.x 新增前兆告警键，完整保留全部 v0.205.0 键与飞书告警开关；
// 5) 从 apyx-wallet.json 剥离 rpcUrls、从 apyx-flash-loop-wallet.json 剥离 rpcUrls / adapterAddress（若缺 rpcUrl 则用 rpcUrls[0] 补回），
//    以 0600 临时文件 + fsync + 原子 rename 写回；严格幂等，--dry-run 全程只读不写盘。
import { randomBytes } from 'node:crypto';
import {
  chmodSync,
  closeSync,
  copyFileSync,
  existsSync,
  fchownSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  readSync,
  renameSync,
  rmSync,
  writeSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { parseArgs } from 'node:util';
import { APYX_ALERT_V0206_ONLY_KEYS } from '../src/apyx/alerts.ts';
import { APYX_EXEC_DB_FILE, APYX_WALLET_FILE } from '../src/apyx/contracts.ts';
import { APYX_EXEC_V0210_ONLY_KEYS } from '../src/apyx/exec-types.ts';
import { KYBER_FILL_SCAN_CURSOR_KEY } from '../src/apyx/kyber-engine.ts';
import {
  findFlashLoopMarketById,
  FLASH_LOOP_CONTRACTS,
  FLASH_LOOP_DB_FILE,
  FLASH_LOOP_V0205_MAX_BUILDERS,
  FLASH_LOOP_V0205_ROUTERS,
  FLASH_LOOP_V0206_ONLY_KEYS,
  FLASH_LOOP_WALLET_FILE,
} from '../src/apyx/flash-loop-types.ts';
import { APYX_DB_FILE } from '../src/apyx/store.ts';

export interface RollbackDbOutcome {
  dbPath: string;
  found: boolean;
  hasConfigRow: boolean;
  changed: boolean;
  strippedKeys: string[];
  normalizedFields: string[];
  backupFiles: string[];
}

export interface RollbackWalletOutcome {
  filePath: string;
  found: boolean;
  changed: boolean;
  strippedKeys: string[];
  normalizedFields: string[];
  backupFiles: string[];
}

export type ApyxRollbackTarget = 'v0.205.0' | 'v0.231.0';

export const APYX_ROLLBACK_MIN_CAPPED_CR_LEGACY = 0.5;
export const APYX_ROLLBACK_FLASH_LOOP_MAX_SPREAD_BPS_LEGACY = 300;

export interface ApyxRollbackConfigOptions {
  dataDir: string;
  target?: ApyxRollbackTarget;
  dryRun?: boolean;
  backupDir?: string;
  /** 允许在存在 -shm（疑似服务仍在运行）时强制继续；默认 false，遵循 L063 要求先停服再改库。 */
  allowActiveShm?: boolean;
  /** 仅用于测试或明确确认非特权场景；默认禁止以 root（uid=0）直接改写服务数据目录。 */
  allowRoot?: boolean;
  /** 可选注入当前 UID（供跨平台单测覆盖 root 误跑保护，默认 process.getuid?.()）。 */
  currentUid?: number;
  now?: () => number;
}

export interface ApyxRollbackConfigResult {
  dataDir: string;
  target: ApyxRollbackTarget;
  dryRun: boolean;
  backupDir: string | null;
  flashLoop: RollbackDbOutcome;
  alerts: RollbackDbOutcome;
  exec?: RollbackDbOutcome;
  execWallet: RollbackWalletOutcome;
  flashLoopWallet: RollbackWalletOutcome;
}

interface DbPlan {
  outcome: RollbackDbOutcome;
  baseName: string;
  tableName: 'fl_config' | 'apyx_alert_config' | 'apyx_exec_config';
  columnName: 'config_json' | 'json';
  nextObj: Record<string, unknown> | null;
  deleteMetaKeys?: readonly string[];
}

interface WalletPlan {
  outcome: RollbackWalletOutcome;
  baseName: string;
  nextObj: Record<string, unknown> | null;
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

function ensureBackupDir(backupDir: string): void {
  mkdirSync(backupDir, { recursive: true, mode: 0o700 });
  try { chmodSync(backupDir, 0o700); } catch { /* Windows ignores POSIX mode */ }
}

function copyFileExclusive0600(src: string, dst: string): void {
  const srcFd = openSync(src, 'r');
  try {
    const dstFd = openSync(dst, 'wx', 0o600);
    try {
      const buf = Buffer.allocUnsafe(64 * 1024);
      while (true) {
        const bytesRead = readSync(srcFd, buf, 0, buf.length, null);
        if (bytesRead <= 0) break;
        let written = 0;
        while (written < bytesRead) {
          written += writeSync(dstFd, buf, written, bytesRead - written);
        }
      }
      fsyncSync(dstFd);
    } catch (error) {
      try { closeSync(dstFd); } catch { /* ignore */ }
      try { rmSync(dst, { force: true }); } catch { /* ignore */ }
      throw error;
    }
    closeSync(dstFd);
  } finally {
    closeSync(srcFd);
  }
  try { chmodSync(dst, 0o600); } catch { /* Windows ignores POSIX mode */ }
}

export function writeJsonAtomic0600(
  filePath: string,
  payload: Record<string, unknown>,
  ops: { chmod?: typeof chmodSync; rename?: typeof renameSync; fchown?: typeof fchownSync; lstat?: typeof lstatSync; currentUid?: number } = {},
): void {
  const lstatFn = ops.lstat ?? lstatSync;
  let origOwner: { uid: number; gid: number } | null = null;
  try {
    const st = lstatFn(filePath);
    if (st.isSymbolicLink()) {
      throw new Error(`拒绝覆盖符号链接：${filePath}`);
    }
    origOwner = { uid: st.uid, gid: st.gid };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  const tmpPath = `${filePath}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`;
  const content = Buffer.from(`${JSON.stringify(payload, null, 2)}\n`, 'utf8');
  let fd: number | null = openSync(tmpPath, 'wx', 0o600);
  try {
    let offset = 0;
    while (offset < content.length) {
      offset += writeSync(fd, content, offset, content.length - offset);
    }
    if (origOwner && (ops.fchown || process.platform !== 'win32')) {
      const uid = ops.currentUid ?? process.getuid?.();
      const gid = process.getgid?.();
      if (ops.fchown || uid === 0 || (uid !== undefined && gid !== undefined && origOwner.uid === uid && origOwner.gid === gid)) {
        (ops.fchown ?? fchownSync)(fd, origOwner.uid, origOwner.gid);
      }
    }
    fsyncSync(fd);
    closeSync(fd);
    fd = null;
    if (process.platform !== 'win32' || ops.chmod) {
      (ops.chmod ?? chmodSync)(tmpPath, 0o600);
    }
    (ops.rename ?? renameSync)(tmpPath, filePath);
  } catch (error) {
    if (fd !== null) {
      try { closeSync(fd); } catch { /* ignore */ }
    }
    try { rmSync(tmpPath, { force: true }); } catch { /* ignore */ }
    throw error;
  }
}

function backupSqliteFiles(dbPath: string, baseName: string, backupDir: string, stamp: string): string[] {
  ensureBackupDir(backupDir);
  const copied: string[] = [];
  for (const suffix of ['', '-wal', '-shm']) {
    const src = `${dbPath}${suffix}`;
    if (!existsSync(src)) continue;
    const dst = join(backupDir, `${baseName}.${stamp}${suffix}.bak`);
    copyFileExclusive0600(src, dst);
    copied.push(dst);
  }
  return copied;
}

function backupSingleFile(filePath: string, baseName: string, backupDir: string, stamp: string): string[] {
  ensureBackupDir(backupDir);
  const dst = join(backupDir, `${baseName}.${stamp}.bak`);
  copyFileExclusive0600(filePath, dst);
  return [dst];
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

function planFlashLoopDb(dataDir: string, allowActiveShm: boolean, target: ApyxRollbackTarget): DbPlan {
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
  if (!outcome.found) {
    return { outcome, baseName: FLASH_LOOP_DB_FILE, tableName: 'fl_config', columnName: 'config_json', nextObj: null };
  }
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
  if (!parsedObj) {
    return { outcome, baseName: FLASH_LOOP_DB_FILE, tableName: 'fl_config', columnName: 'config_json', nextObj: null };
  }

  if (target === 'v0.205.0') {
    for (const key of [...FLASH_LOOP_V0206_ONLY_KEYS, 'discountLadderEnabled', 'discountLadder']) {
      if (Object.prototype.hasOwnProperty.call(parsedObj, key)) {
        delete parsedObj[key];
        outcome.strippedKeys.push(key);
      }
    }
    if (typeof parsedObj.minDiscountPct === 'number' && Number.isFinite(parsedObj.minDiscountPct) && parsedObj.minDiscountPct < 4) {
      const prev = parsedObj.minDiscountPct;
      parsedObj.minDiscountPct = 4;
      outcome.normalizedFields.push(`minDiscountPct:${prev}->4`);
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
  } else {
    if (typeof parsedObj.minCappedCr === 'number' && Number.isFinite(parsedObj.minCappedCr) && parsedObj.minCappedCr < APYX_ROLLBACK_MIN_CAPPED_CR_LEGACY) {
      const prev = parsedObj.minCappedCr;
      parsedObj.minCappedCr = APYX_ROLLBACK_MIN_CAPPED_CR_LEGACY;
      outcome.normalizedFields.push(`minCappedCr:${prev}->${APYX_ROLLBACK_MIN_CAPPED_CR_LEGACY}`);
    }
  }
  if (
    typeof parsedObj.hedgeMaxSpreadBps === 'number'
    && Number.isFinite(parsedObj.hedgeMaxSpreadBps)
    && parsedObj.hedgeMaxSpreadBps > APYX_ROLLBACK_FLASH_LOOP_MAX_SPREAD_BPS_LEGACY
  ) {
    const prev = parsedObj.hedgeMaxSpreadBps;
    parsedObj.hedgeMaxSpreadBps = APYX_ROLLBACK_FLASH_LOOP_MAX_SPREAD_BPS_LEGACY;
    outcome.normalizedFields.push(`hedgeMaxSpreadBps:${prev}->${APYX_ROLLBACK_FLASH_LOOP_MAX_SPREAD_BPS_LEGACY}`);
  }

  outcome.changed = outcome.strippedKeys.length > 0 || outcome.normalizedFields.length > 0;
  return {
    outcome,
    baseName: FLASH_LOOP_DB_FILE,
    tableName: 'fl_config',
    columnName: 'config_json',
    nextObj: outcome.changed ? parsedObj : null,
  };
}

function planAlertsDb(dataDir: string, allowActiveShm: boolean): DbPlan {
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
  if (!outcome.found) {
    return { outcome, baseName: APYX_DB_FILE, tableName: 'apyx_alert_config', columnName: 'json', nextObj: null };
  }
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
  if (!parsedObj) {
    return { outcome, baseName: APYX_DB_FILE, tableName: 'apyx_alert_config', columnName: 'json', nextObj: null };
  }

  for (const key of APYX_ALERT_V0206_ONLY_KEYS) {
    if (Object.prototype.hasOwnProperty.call(parsedObj, key)) {
      delete parsedObj[key];
      outcome.strippedKeys.push(key);
    }
  }

  outcome.changed = outcome.strippedKeys.length > 0;
  return {
    outcome,
    baseName: APYX_DB_FILE,
    tableName: 'apyx_alert_config',
    columnName: 'json',
    nextObj: outcome.changed ? parsedObj : null,
  };
}

function planExecDb(dataDir: string, allowActiveShm: boolean, target: ApyxRollbackTarget): DbPlan {
  const dbPath = join(dataDir, APYX_EXEC_DB_FILE);
  const outcome: RollbackDbOutcome = {
    dbPath,
    found: existsSync(dbPath),
    hasConfigRow: false,
    changed: false,
    strippedKeys: [],
    normalizedFields: [],
    backupFiles: [],
  };
  if (!outcome.found) {
    return { outcome, baseName: APYX_EXEC_DB_FILE, tableName: 'apyx_exec_config', columnName: 'config_json', nextObj: null };
  }
  ensureSafeForOfflineEdit(dbPath, allowActiveShm);

  let hasScanCursor = false;
  const activeV0213Blockers: string[] = [];
  const parsedObj = inspectSqliteSafely(dbPath, APYX_EXEC_DB_FILE, ro => {
    if (target === 'v0.205.0') {
      // P1-8：存在未结清的实盘 Kyber 挂单、待终局成交、碎单缓冲或 Kyber/apyUSD 活跃持仓/挂单时拒绝静默降级，避免回退旧版后孤儿化
      if (hasTable(ro, 'apyx_kyber_orders')) {
        const c = ro.prepare(
          `SELECT COUNT(*) AS cnt FROM apyx_kyber_orders WHERE mode = 'live' AND status IN ('prepared','open','partial','canceling','unknown','attention')`,
        ).get() as { cnt?: number } | undefined;
        if ((c?.cnt ?? 0) > 0) activeV0213Blockers.push(`${c!.cnt} 笔未结清实盘 KyberSwap 挂单`);
      }
      if (hasTable(ro, 'apyx_kyber_fill_events')) {
        const c = ro.prepare(
          `SELECT COUNT(*) AS cnt FROM apyx_kyber_fill_events WHERE state IN ('provisional_hedging','provisional_hedged')`,
        ).get() as { cnt?: number } | undefined;
        if ((c?.cnt ?? 0) > 0) activeV0213Blockers.push(`${c!.cnt} 笔待终局 Kyber 成交事件`);
      }
      if (hasTable(ro, 'apyx_kyber_dust_buffer')) {
        const c = ro.prepare(
          `SELECT COUNT(*) AS cnt FROM apyx_kyber_dust_buffer WHERE accumulated_usdc_raw != '0' OR accumulated_qty_raw != '0'`,
        ).get() as { cnt?: number } | undefined;
        if ((c?.cnt ?? 0) > 0) activeV0213Blockers.push(`${c!.cnt} 条非零 Kyber 碎单缓冲余额`);
      }
      if (hasTable(ro, 'apyx_positions')) {
        const cols = ro.prepare('PRAGMA table_info(apyx_positions)').all() as Array<{ name: string }>;
        const colNames = new Set(cols.map(c => c.name));
        if (colNames.has('venue') || colNames.has('base_asset')) {
          const conds: string[] = [];
          if (colNames.has('venue')) conds.push(`venue = 'kyber'`);
          if (colNames.has('base_asset')) conds.push(`base_asset = 'apyUSD'`);
          const c = ro.prepare(
            `SELECT COUNT(*) AS cnt FROM apyx_positions WHERE status != 'closed' AND (${conds.join(' OR ')})`,
          ).get() as { cnt?: number } | undefined;
          if ((c?.cnt ?? 0) > 0) activeV0213Blockers.push(`${c!.cnt} 笔未平仓 Kyber/apyUSD 持仓`);
        }
      }
      if (hasTable(ro, 'apyx_cow_orders')) {
        const cols = ro.prepare('PRAGMA table_info(apyx_cow_orders)').all() as Array<{ name: string }>;
        if (cols.some(c => c.name === 'base_asset')) {
          const c = ro.prepare(
            `SELECT COUNT(*) AS cnt FROM apyx_cow_orders WHERE mode = 'live' AND base_asset = 'apyUSD' AND status IN ('prepared','open','canceling','unknown','attention')`,
          ).get() as { cnt?: number } | undefined;
          if ((c?.cnt ?? 0) > 0) activeV0213Blockers.push(`${c!.cnt} 笔未结清实盘 apyUSD CoW 挂单`);
        }
      }
      if (hasTable(ro, 'apyx_exec_meta')) {
        const m = ro.prepare('SELECT value FROM apyx_exec_meta WHERE key = ?').get(KYBER_FILL_SCAN_CURSOR_KEY) as { value?: string } | undefined;
        if (m?.value !== undefined) hasScanCursor = true;
      }
    }
    if (!hasTable(ro, 'apyx_exec_config')) return null;
    const row = ro.prepare('SELECT config_json FROM apyx_exec_config WHERE id = 1').get() as { config_json?: string } | undefined;
    if (!row?.config_json) return null;
    outcome.hasConfigRow = true;
    const parsed: unknown = JSON.parse(row.config_json);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error(`${APYX_EXEC_DB_FILE} 中 apyx_exec_config.config_json 不是合法 JSON 对象`);
    }
    return { ...(parsed as Record<string, unknown>) };
  });
  if (activeV0213Blockers.length > 0) {
    throw new Error(
      `拒绝回滚 ${APYX_EXEC_DB_FILE}：检测到尚未结清的 v0.213.0 资产/订单（${activeV0213Blockers.join('、')}），请先在当前版本硬撤/平清后再降级`,
    );
  }

  const deleteMetaKeys: string[] = [];
  if (target === 'v0.205.0' && hasScanCursor) {
    deleteMetaKeys.push(KYBER_FILL_SCAN_CURSOR_KEY);
    outcome.normalizedFields.push(`meta:${KYBER_FILL_SCAN_CURSOR_KEY}->deleted`);
  }
  let configNormalized = false;
  if (parsedObj) {
    if (target === 'v0.205.0') {
      for (const key of APYX_EXEC_V0210_ONLY_KEYS) {
        if (Object.prototype.hasOwnProperty.call(parsedObj, key)) {
          delete parsedObj[key];
          outcome.strippedKeys.push(key);
        }
      }
    }
    if (typeof parsedObj.minCappedCr === 'number' && Number.isFinite(parsedObj.minCappedCr) && parsedObj.minCappedCr < APYX_ROLLBACK_MIN_CAPPED_CR_LEGACY) {
      const prev = parsedObj.minCappedCr;
      parsedObj.minCappedCr = APYX_ROLLBACK_MIN_CAPPED_CR_LEGACY;
      outcome.normalizedFields.push(`minCappedCr:${prev}->${APYX_ROLLBACK_MIN_CAPPED_CR_LEGACY}`);
      configNormalized = true;
    }
  }
  outcome.changed = outcome.strippedKeys.length > 0 || deleteMetaKeys.length > 0 || configNormalized;
  return {
    outcome,
    baseName: APYX_EXEC_DB_FILE,
    tableName: 'apyx_exec_config',
    columnName: 'config_json',
    nextObj: (outcome.strippedKeys.length > 0 || configNormalized) ? parsedObj : null,
    deleteMetaKeys,
  };
}

function readWalletJsonObject(filePath: string, baseName: string): Record<string, unknown> {
  let raw: string;
  try {
    raw = readFileSync(filePath, 'utf8');
  } catch (error) {
    throw new Error(`读取 ${baseName} 失败：${error instanceof Error ? error.message : String(error)}`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    throw new Error(`${baseName} 不是合法 JSON：${error instanceof Error ? error.message : String(error)}`);
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`${baseName} 根节点不是合法 JSON 对象`);
  }
  return { ...(parsed as Record<string, unknown>) };
}

function firstValidRpcUrl(raw: unknown): string | null {
  if (!Array.isArray(raw)) return null;
  for (const item of raw) {
    if (typeof item === 'string' && item.trim().length > 0) return item.trim();
  }
  return null;
}

function planExecWallet(dataDir: string): WalletPlan {
  const filePath = join(dataDir, APYX_WALLET_FILE);
  const outcome: RollbackWalletOutcome = {
    filePath,
    found: existsSync(filePath),
    changed: false,
    strippedKeys: [],
    normalizedFields: [],
    backupFiles: [],
  };
  if (!outcome.found) return { outcome, baseName: APYX_WALLET_FILE, nextObj: null };

  const obj = readWalletJsonObject(filePath, APYX_WALLET_FILE);
  const hasRpcUrl = typeof obj.rpcUrl === 'string' && obj.rpcUrl.trim().length > 0;
  if (Object.prototype.hasOwnProperty.call(obj, 'rpcUrls')) {
    if (!hasRpcUrl) {
      const firstUrl = firstValidRpcUrl(obj.rpcUrls);
      if (firstUrl) {
        obj.rpcUrl = firstUrl;
        outcome.normalizedFields.push('rpcUrl<-rpcUrls[0]');
      }
    }
    delete obj.rpcUrls;
    outcome.strippedKeys.push('rpcUrls');
  }
  outcome.changed = outcome.strippedKeys.length > 0 || outcome.normalizedFields.length > 0;
  return { outcome, baseName: APYX_WALLET_FILE, nextObj: outcome.changed ? obj : null };
}

function planFlashLoopWallet(dataDir: string): WalletPlan {
  const filePath = join(dataDir, FLASH_LOOP_WALLET_FILE);
  const outcome: RollbackWalletOutcome = {
    filePath,
    found: existsSync(filePath),
    changed: false,
    strippedKeys: [],
    normalizedFields: [],
    backupFiles: [],
  };
  if (!outcome.found) return { outcome, baseName: FLASH_LOOP_WALLET_FILE, nextObj: null };

  const obj = readWalletJsonObject(filePath, FLASH_LOOP_WALLET_FILE);
  const rawMarketId = typeof obj.marketId === 'string' ? obj.marketId.trim().toLowerCase() : '';
  const marketSpec = rawMarketId ? findFlashLoopMarketById(rawMarketId) : null;
  if (
    rawMarketId === 'apyusd-apxusd'
    || marketSpec?.key === 'apyusd-apxusd'
    || rawMarketId === FLASH_LOOP_CONTRACTS.morphoApyApxMarketId.toLowerCase()
  ) {
    throw new Error(
      `检测到 ${FLASH_LOOP_WALLET_FILE} 绑定了 v0.206.x 新增市场 apyusd-apxusd（v0.205.0 不支持），拒绝静默降级；请先彻底平仓并解绑该循环贷金库后再回滚`,
    );
  }

  const hasRpcUrl = typeof obj.rpcUrl === 'string' && obj.rpcUrl.trim().length > 0;
  if (Object.prototype.hasOwnProperty.call(obj, 'rpcUrls')) {
    if (!hasRpcUrl) {
      const firstUrl = firstValidRpcUrl(obj.rpcUrls);
      if (firstUrl) {
        obj.rpcUrl = firstUrl;
        outcome.normalizedFields.push('rpcUrl<-rpcUrls[0]');
      }
    }
    delete obj.rpcUrls;
    outcome.strippedKeys.push('rpcUrls');
  }
  if (Object.prototype.hasOwnProperty.call(obj, 'adapterAddress')) {
    delete obj.adapterAddress;
    outcome.strippedKeys.push('adapterAddress');
  }
  outcome.changed = outcome.strippedKeys.length > 0 || outcome.normalizedFields.length > 0;
  return { outcome, baseName: FLASH_LOOP_WALLET_FILE, nextObj: outcome.changed ? obj : null };
}

function applyDbPlan(plan: DbPlan, backupDir: string, stamp: string): void {
  if (!plan.outcome.changed || (!plan.nextObj && (!plan.deleteMetaKeys || plan.deleteMetaKeys.length === 0))) return;
  plan.outcome.backupFiles = backupSqliteFiles(plan.outcome.dbPath, plan.baseName, backupDir, stamp);
  const rw = new DatabaseSync(plan.outcome.dbPath);
  try {
    rw.exec('PRAGMA busy_timeout=5000;');
    rw.exec('BEGIN IMMEDIATE');
    try {
      if (plan.nextObj) {
        rw.prepare(`UPDATE ${plan.tableName} SET ${plan.columnName} = ? WHERE id = 1`).run(JSON.stringify(plan.nextObj));
      }
      if (plan.deleteMetaKeys && plan.deleteMetaKeys.length > 0) {
        const del = rw.prepare('DELETE FROM apyx_exec_meta WHERE key = ?');
        for (const k of plan.deleteMetaKeys) del.run(k);
      }
      rw.exec('COMMIT');
    } catch (error) {
      try { rw.exec('ROLLBACK'); } catch { /* ignore */ }
      throw error;
    }
    rw.exec('PRAGMA wal_checkpoint(TRUNCATE);');
  } finally {
    rw.close();
  }
}

function applyWalletPlan(plan: WalletPlan, backupDir: string, stamp: string): void {
  if (!plan.outcome.changed || !plan.nextObj) return;
  plan.outcome.backupFiles = backupSingleFile(plan.outcome.filePath, plan.baseName, backupDir, stamp);
  writeJsonAtomic0600(plan.outcome.filePath, plan.nextObj);
}

function noopDbPlan(dbPath: string, baseName: string, tableName: DbPlan['tableName'], columnName: DbPlan['columnName']): DbPlan {
  return {
    outcome: {
      dbPath,
      found: existsSync(dbPath),
      hasConfigRow: false,
      changed: false,
      strippedKeys: [],
      normalizedFields: [],
      backupFiles: [],
    },
    baseName,
    tableName,
    columnName,
    nextObj: null,
  };
}

function noopWalletPlan(filePath: string, baseName: string): WalletPlan {
  return {
    outcome: {
      filePath,
      found: existsSync(filePath),
      changed: false,
      strippedKeys: [],
      normalizedFields: [],
      backupFiles: [],
    },
    baseName,
    nextObj: null,
  };
}

export function rollbackApyxConfigForTarget(options: ApyxRollbackConfigOptions): ApyxRollbackConfigResult {
  const dataDir = resolve(options.dataDir);
  if (!existsSync(dataDir)) {
    throw new Error(`数据目录不存在：${dataDir}`);
  }
  const dirStat = lstatSync(dataDir);
  if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
    throw new Error(`数据目录不能是符号链接且须为普通目录：${dataDir}`);
  }
  const target: ApyxRollbackTarget = options.target ?? 'v0.205.0';
  const dryRun = options.dryRun === true;
  const currentUid = options.currentUid ?? process.getuid?.();
  if (currentUid === 0 && !dryRun && options.allowRoot !== true) {
    throw new Error(
      '禁止以 root（uid=0）直接执行离线回滚写入（会把钱包与 SQLite 属主改写为 root:root 导致服务无法启动）；请切换为数据目录属主后执行（如 sudo -u trading-platform node scripts/apyx-rollback-config.ts ...）',
    );
  }
  const allowActiveShm = options.allowActiveShm === true;
  const stamp = formatStamp((options.now ?? Date.now)());
  const backupDir = resolve(options.backupDir ?? join(dataDir, 'apyx-rollback-backups'));

  // Phase 1：对全部目标 SQLite 与（仅 v0.205.0 回退需检查的）热钱包 JSON 统一只读预检，任一不满足条件即刻报错退出，防止半回滚
  const flashLoopPlan = planFlashLoopDb(dataDir, allowActiveShm, target);
  const execPlan = planExecDb(dataDir, allowActiveShm, target);
  const alertsPlan = target === 'v0.205.0'
    ? planAlertsDb(dataDir, allowActiveShm)
    : noopDbPlan(join(dataDir, APYX_DB_FILE), APYX_DB_FILE, 'apyx_alert_config', 'json');
  const execWalletPlan = target === 'v0.205.0'
    ? planExecWallet(dataDir)
    : noopWalletPlan(join(dataDir, APYX_WALLET_FILE), APYX_WALLET_FILE);
  const flashLoopWalletPlan = target === 'v0.205.0'
    ? planFlashLoopWallet(dataDir)
    : noopWalletPlan(join(dataDir, FLASH_LOOP_WALLET_FILE), FLASH_LOOP_WALLET_FILE);

  // Phase 2：全部预检通过且非 dry-run 时，先 0600 独占冷备再落盘清理
  if (!dryRun) {
    applyDbPlan(flashLoopPlan, backupDir, stamp);
    applyDbPlan(alertsPlan, backupDir, stamp);
    applyDbPlan(execPlan, backupDir, stamp);
    applyWalletPlan(execWalletPlan, backupDir, stamp);
    applyWalletPlan(flashLoopWalletPlan, backupDir, stamp);
  }

  const anyBackedUp = flashLoopPlan.outcome.backupFiles.length > 0
    || alertsPlan.outcome.backupFiles.length > 0
    || execPlan.outcome.backupFiles.length > 0
    || execWalletPlan.outcome.backupFiles.length > 0
    || flashLoopWalletPlan.outcome.backupFiles.length > 0;

  return {
    dataDir,
    target,
    dryRun,
    backupDir: anyBackedUp ? backupDir : null,
    flashLoop: flashLoopPlan.outcome,
    alerts: alertsPlan.outcome,
    exec: execPlan.outcome,
    execWallet: execWalletPlan.outcome,
    flashLoopWallet: flashLoopWalletPlan.outcome,
  };
}

export function rollbackApyxConfigToV0205(options: Omit<ApyxRollbackConfigOptions, 'target'>): ApyxRollbackConfigResult {
  return rollbackApyxConfigForTarget({ ...options, target: 'v0.205.0' });
}

function usage(): string {
  return [
    '用法：node scripts/apyx-rollback-config.ts --data-dir <服务数据目录> [--target v0.205.0|v0.231.0] [--dry-run] [--backup-dir <备份目录>] [--allow-active-shm]',
    '',
    '说明：离线安全预检并收敛超出历史版本启动校验上限/下限的 Apyx SQLite 配置与钱包（遵循 L063，请先停止 trading-platform 服务再执行）：',
    '  - --target v0.231.0：仅以 0600 冷备后将 apyx-exec.sqlite / apyx-flash-loop.sqlite 中越界 minCappedCr (<0.5) 夹回 0.5、',
    '    hedgeMaxSpreadBps (>300) 夹回 300，完整保留 Kyber / apyusd-apxusd / 钱包文件与运行状态；',
    '  - --target v0.205.0（默认）：另执行 v0.206+/v0.210+/v0.213+ 字段剥离、钱包清理与 apyusd-apxusd/在途 Kyber 拒绝降级预检。',
  ].join('\n');
}

function main(): void {
  const { values } = parseArgs({
    options: {
      'data-dir': { type: 'string' },
      target: { type: 'string', default: 'v0.205.0' },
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

  const rawTarget = (values.target ?? 'v0.205.0').trim();
  if (rawTarget !== 'v0.205.0' && rawTarget !== 'v0.231.0') {
    throw new Error(`不支持的 --target 值：${rawTarget}（仅支持 v0.205.0 或 v0.231.0）`);
  }

  const res = rollbackApyxConfigForTarget({
    dataDir: values['data-dir'],
    target: rawTarget,
    backupDir: values['backup-dir'],
    dryRun: values['dry-run'],
    allowActiveShm: values['allow-active-shm'],
  });
  const modeTag = res.dryRun ? '[dry-run] ' : '';
  const describeDb = (name: string, o: RollbackDbOutcome): string => {
    if (!o.found) return `${modeTag}${name}: 未找到 ${o.dbPath}，跳过`;
    if (!o.hasConfigRow && !o.changed) return `${modeTag}${name}: ${res.target === 'v0.231.0' ? `已兼容 ${res.target}（无需改动）` : '无配置记录，跳过'}`;
    if (!o.changed) return `${modeTag}${name}: 已兼容 ${res.target}（无需改动）`;
    const parts: string[] = [];
    if (o.strippedKeys.length > 0) parts.push(`剥离字段 ${o.strippedKeys.length} 项 (${o.strippedKeys.join(', ')})`);
    if (o.normalizedFields.length > 0) parts.push(`归一化 (${o.normalizedFields.join(', ')})`);
    if (o.backupFiles.length > 0) parts.push(`已备份至 ${o.backupFiles.join(', ')}`);
    return `${modeTag}${name}: ${parts.join('；')}`;
  };
  const describeWallet = (name: string, o: RollbackWalletOutcome): string => {
    if (!o.found) return `${modeTag}${name}: 未找到 ${o.filePath}，跳过`;
    if (!o.changed) return `${modeTag}${name}: 已兼容 ${res.target}（无需改动）`;
    const parts: string[] = [];
    if (o.strippedKeys.length > 0) parts.push(`剥离字段 ${o.strippedKeys.length} 项 (${o.strippedKeys.join(', ')})`);
    if (o.normalizedFields.length > 0) parts.push(`归一化 (${o.normalizedFields.join(', ')})`);
    if (o.backupFiles.length > 0) parts.push(`已备份至 ${o.backupFiles.join(', ')}`);
    return `${modeTag}${name}: ${parts.join('；')}`;
  };
  process.stdout.write(`${describeDb(FLASH_LOOP_DB_FILE, res.flashLoop)}\n`);
  process.stdout.write(`${describeDb(APYX_DB_FILE, res.alerts)}\n`);
  if (res.exec) process.stdout.write(`${describeDb(APYX_EXEC_DB_FILE, res.exec)}\n`);
  process.stdout.write(`${describeWallet(APYX_WALLET_FILE, res.execWallet)}\n`);
  process.stdout.write(`${describeWallet(FLASH_LOOP_WALLET_FILE, res.flashLoopWallet)}\n`);
}

if (import.meta.main) {
  try {
    main();
  } catch (error) {
    process.stderr.write(`apyx-rollback-config 失败：${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  }
}
