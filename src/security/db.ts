// 独立安全与审计库（<dataDir>/security-audit.sqlite）：
// 仅承载持久化登录限速、不可篡改审计哈希链、安全策略开关与脱敏密钥轮换元数据；
// 绝不存放密码明文、TOTP 密钥、API 密钥或私钥（docs/security-audit.md）。
import { chmodSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { SECURITY_AUDIT_DB_FILE } from './types.ts';

export const SECURITY_DB_JOURNAL_LIMIT = 4_194_304;

export interface SecurityDatabase {
  readonly db: DatabaseSync;
  readonly path: string;
  close(): void;
}

export function openSecurityDatabase(dir: string, filename = SECURITY_AUDIT_DB_FILE): SecurityDatabase {
  const dbPath = join(dir, filename);
  mkdirSync(dirname(dbPath), { recursive: true });
  const db = new DatabaseSync(dbPath);
  try {
    db.exec('PRAGMA journal_mode = WAL;');
    db.exec('PRAGMA synchronous = FULL;');
    db.exec('PRAGMA busy_timeout = 5000;');
    db.exec(`PRAGMA journal_size_limit = ${SECURITY_DB_JOURNAL_LIMIT};`);
    if (process.platform !== 'win32') {
      try { chmodSync(dbPath, 0o600); } catch { /* best effort on non-POSIX fs */ }
    }
  } catch (error) {
    try { db.close(); } catch { /* ignore */ }
    throw error;
  }
  let closed = false;
  return {
    db,
    path: dbPath,
    close() {
      if (closed) return;
      closed = true;
      try { db.exec('PRAGMA wal_checkpoint(TRUNCATE);'); } catch { /* best effort */ }
      db.close();
    },
  };
}
