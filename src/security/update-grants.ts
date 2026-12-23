import { createHash, randomBytes } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { ContractError } from '../contracts.ts';
import { UPDATE_TTL_MS } from './types.ts';

type Clock = { wall: number; steady: number };
const MAX_GRANTS = 128;
const digest = (...values: (string | number)[]) => createHash('sha256').update(JSON.stringify(values)).digest('hex');

/** 正常更新会重启执行面。只恢复原截止时间，浏览器仍须另持有效的登录会话及更新证明。 */
export function createUpdateGrants(db: DatabaseSync, boot: Clock, epoch: () => string | null, log: (line: string) => void) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS update_grants (
      session_hash TEXT PRIMARY KEY,
      proof_hash TEXT NOT NULL,
      epoch TEXT NOT NULL,
      issued_at INTEGER NOT NULL
    );
  `);
  const save = db.prepare('INSERT OR REPLACE INTO update_grants (session_hash, proof_hash, epoch, issued_at) VALUES (?, ?, ?, ?)');
  const find = db.prepare('SELECT proof_hash, epoch, issued_at FROM update_grants WHERE session_hash = ?');
  const remove = db.prepare('DELETE FROM update_grants WHERE session_hash = ?');
  const clear = db.prepare('DELETE FROM update_grants');
  // 单调时钟只在本进程内可比较。每次启动都扣除已用时间，运行中校时不延长有效期。
  const steadyEnds = new Map<string, number>();
  const policy = epoch();
  // 即使过期记录暂时删不掉，也只载入当前策略下尚未到期的授权。
  const eligible = 'epoch = ? AND issued_at <= ? AND issued_at > ?';
  try {
    if (policy === null) clear.run();
    else db.prepare(`DELETE FROM update_grants WHERE NOT (${eligible})`)
      .run(policy, boot.wall, boot.wall - UPDATE_TTL_MS);
  } catch {
    log('启动时未能从安全库清理失效的系统更新授权，已排除失效记录');
  }
  if (policy !== null) {
    const rows = db.prepare(`SELECT session_hash, issued_at FROM update_grants WHERE ${eligible} ORDER BY rowid DESC LIMIT ?`)
      .all(policy, boot.wall, boot.wall - UPDATE_TTL_MS, MAX_GRANTS);
    for (const row of rows.reverse()) {
      if (typeof row.session_hash === 'string' && typeof row.issued_at === 'number' && Number.isSafeInteger(row.issued_at)) {
        steadyEnds.set(row.session_hash, boot.steady + (row.issued_at + UPDATE_TTL_MS - boot.wall));
      }
    }
  }

  function revoke(sessionId: string) {
    const key = digest(sessionId);
    // 持久化删除失败也先禁止当前进程继续使用该授权。
    steadyEnds.delete(key);
    remove.run(key);
  }

  return {
    revoke,
    revokeAll() {
      steadyEnds.clear();
      clear.run();
    },
    issue(sessionId: string, userAgent: string, at: Clock): string {
      const key = digest(sessionId);
      const proof = randomBytes(32).toString('base64url');
      const policy = epoch();
      if (policy === null) throw new ContractError(403, 'step_up_revoked', '安全设置已变化，请重新验证');
      try {
        if (!steadyEnds.has(key) && steadyEnds.size >= MAX_GRANTS) {
          const oldest = steadyEnds.keys().next().value!;
          remove.run(oldest);
          steadyEnds.delete(oldest);
        }
        save.run(key, digest(key, proof, userAgent, policy, at.wall), policy, at.wall);
      } catch {
        throw new ContractError(503, 'update_grant_failed', '无法保存系统更新验证，请稍后重试');
      }
      steadyEnds.delete(key);
      steadyEnds.set(key, at.steady + UPDATE_TTL_MS);
      return proof;
    },
    valid(sessionId: string, userAgent: string | undefined, proof: string | undefined, at: Clock): boolean {
      if (!userAgent || !proof || !/^[A-Za-z0-9_-]{43}$/.test(proof)) return false;
      const key = digest(sessionId);
      const steadyEnd = steadyEnds.get(key);
      if (steadyEnd === undefined) return false;
      const row = find.get(key);
      if (!row) return false;
      const issued = row.issued_at;
      if (typeof issued !== 'number' || !Number.isSafeInteger(issued) || at.wall < issued ||
          at.wall >= issued + UPDATE_TTL_MS || at.steady >= steadyEnd ||
          typeof row.epoch !== 'string' || row.epoch !== epoch()) {
        revoke(sessionId);
        return false;
      }
      return row.proof_hash === digest(key, proof, userAgent, row.epoch, issued);
    },
  };
}
