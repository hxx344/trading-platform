// 独立安全与审计库（<dataDir>/security-audit.sqlite）：
// 仅承载持久化登录限速、不可篡改审计哈希链、安全策略开关、更新授权摘要与脱敏密钥轮换元数据；
// 绝不存放密码明文、TOTP 密钥、API 密钥或私钥（docs/security-audit.md）。
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { DEFAULT_SQLITE_JOURNAL_SIZE_LIMIT, openManagedSqlite } from '../core/sqlite-base.ts';
import { SECURITY_AUDIT_DB_FILE } from './types.ts';

export const SECURITY_DB_JOURNAL_LIMIT = DEFAULT_SQLITE_JOURNAL_SIZE_LIMIT;

export interface SecurityDatabase {
  readonly db: DatabaseSync;
  readonly path: string;
  close(): void;
}

export function openSecurityDatabase(dir: string, filename = SECURITY_AUDIT_DB_FILE): SecurityDatabase {
  const dbPath = join(dir, filename);
  const managed = openManagedSqlite(dbPath, {
    synchronous: 'FULL',
    busyTimeoutMs: 5_000,
    journalSizeLimitBytes: SECURITY_DB_JOURNAL_LIMIT,
    mkdirParent: true,
    fileMode: 0o600,
    checkpointOnClose: 'TRUNCATE',
  });
  return {
    db: managed.db,
    path: dbPath,
    close() {
      managed.close();
    },
  };
}
