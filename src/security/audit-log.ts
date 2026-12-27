// 只追加、SHA-256 哈希链不可篡改操作审计流水（security-audit.sqlite / audit_log，docs/security-audit.md）：
// - 逐行链式哈希 prev_hash -> entry_hash（含 seq 与全字段），提供 verifyChain() 全量防篡改核验；
// - 落库前强制清洗密码、API Key、私钥、Webhook、Token、otpauth:// 与 URL 凭据；
// - 支持多维筛选查询、游标分页与防公式注入的 CSV / JSON 导出。
import { createHash } from 'node:crypto';
import type { DatabaseSync, SQLInputValue, StatementSync } from 'node:sqlite';
import { sanitizeCsvCell } from '../core/log-ring.ts';
import { withImmediateTransaction } from '../core/sqlite-base.ts';
import { redactDiagnostic } from '../redact-diagnostic.ts';
import type {
  AuditChainVerification,
  AuditExportResult,
  AuditLogEntry,
  AuditOutcome,
  AuditQueryParams,
  AuditQueryResult,
} from './types.ts';

export const AUDIT_GENESIS_HASH = '0'.repeat(64);
export const AUDIT_MAX_QUERY_LIMIT = 200;
export const AUDIT_DEFAULT_QUERY_LIMIT = 50;
export const AUDIT_MAX_EXPORT_LIMIT = 2_000;
export const AUDIT_DEFAULT_EXPORT_LIMIT = 1_000;
export const AUDIT_VERIFY_SLICE_LIMIT = 2_000;

const SENSITIVE_KEY_NAMES = 'password|passwd|secret(?:Base32)?|api[_-]?key|api[_-]?secret|passphrase|private[_-]?key|operatorPrivateKey|flashbotsIdentityKey|bot[_-]?token|control[_-]?token|access[_-]?token|step[_-]?up[_-]?token|token|webhook(?:Url)?|rpc[_-]?urls?|ws[_-]?rpc[_-]?url|send[_-]?rpc[_-]?url|totp(?:Secret|Code)?|recovery[_-]?codes?|mnemonic|cookie|authorization|x-pa-stepup-token';
const SENSITIVE_KV_RE = new RegExp(
  `(["']?)(${SENSITIVE_KEY_NAMES})\\1(\\s*[:=]\\s*)(?:\\[[^\\]]*\\]|"(?:\\\\.|[^"])*"|'(?:\\\\.|[^'])*'|[^\\s,;&}]+)`,
  'gi',
);

export function hashAuditSessionId(sessionId: string | null | undefined): string {
  if (!sessionId) return 'anonymous';
  if (sessionId === 'read-token') return 'read-token';
  return createHash('sha256').update(`audit-session:${sessionId}`).digest('hex').slice(0, 16);
}

/** 强制清洗自由文本中的所有密钥、私钥、密码、Token、Webhook 与 URL 凭据。 */
export function redactAuditText(raw: string, maxLen = 360): string {
  let out = raw.replace(/[\u0000-\u001f\u007f]+/g, ' ');
  out = out.replace(/otpauth:\/\/[^\s<>"'`]+/gi, '[REDACTED_OTPAUTH]');
  out = out.replace(/\bBearer\s+[^\s,;]+/gi, 'Bearer [REDACTED]');
  out = out.replace(/\bBasic\s+[^\s,;]+/gi, 'Basic [REDACTED]');
  out = out.replace(/\btpr_[A-Za-z0-9_-]{12,}/g, '[REDACTED_TOKEN]');
  out = out.replace(/\btps_[A-Za-z0-9_-]{12,}/g, '[REDACTED_STEPUP]');
  out = out.replace(/\bbot\d{5,16}:[A-Za-z0-9_-]{8,}/gi, 'bot[REDACTED]');
  out = out.replace(/\b\d{5,16}:[A-Za-z0-9_-]{20,100}\b/g, '[REDACTED_BOT_TOKEN]');
  out = out.replace(/\b0x[0-9a-fA-F]{64}\b/g, '[REDACTED_HEX64]');
  out = out.replace(SENSITIVE_KV_RE, '$1$2$1$3[REDACTED]');
  out = redactDiagnostic(out);
  out = out.trim();
  if (out.length > maxLen) out = `${out.slice(0, Math.max(0, maxLen - 1))}…`;
  return out;
}

/** 路径落库前剥离查询串与片段并清洗潜在敏感值。 */
export function sanitizeAuditPath(rawPath: string): string {
  const withoutQuery = rawPath.split(/[?#]/, 1)[0] ?? '/';
  return redactAuditText(withoutQuery || '/', 200);
}

const EXACT_ACTIONS: Readonly<Record<string, string>> = {
  'POST /login': 'auth.login_password',
  'GET /login': 'auth.login_access_url',
  'POST /api/session/logout': 'session.logout',
  'POST /api/session/logout-all': 'session.logout_all',
  'POST /api/read-token/generate': 'read_token.generate',
  'POST /api/read-token/revoke': 'read_token.revoke',
  'POST /api/read-token/lookup': 'read_token.lookup',
  'POST /api/security/totp/setup': 'security.totp_setup',
  'POST /api/security/totp/confirm': 'security.totp_confirm',
  'POST /api/security/totp/disable': 'security.totp_disable',
  'POST /api/security/totp/regenerate-recovery': 'security.totp_regenerate_recovery',
  'POST /api/security/step-up': 'security.step_up',
  'POST /api/security/settings': 'security.settings',
  'POST /api/security/key-rotation/mark-rotated': 'security.key_rotation_mark',
  'POST /api/security/key-rotation/register': 'security.key_rotation_register',
  'POST /api/security/key-rotation/remove': 'security.key_rotation_remove',
  'POST /api/security/key-rotation/defaults': 'security.key_rotation_defaults',
  'POST /api/security/audit/verify': 'security.audit_verify',
  'POST /api/feishu-alerts/fallback': 'alert.fallback_save',
  'POST /api/feishu-alerts/fallback/remove': 'alert.fallback_remove',
  'POST /api/feishu-alerts/fallback/test': 'alert.fallback_test',
  'POST /api/confirm': 'trade.confirm',
  'POST /api/four-leg/confirm': 'trade.four_leg_confirm',
  'POST /api/import': 'system.import',
  'POST /api/update/apply': 'system.update_apply',
};

export function deriveAuditAction(method: string, cleanPath: string): string {
  const upper = method.toUpperCase();
  const exact = EXACT_ACTIONS[`${upper} ${cleanPath}`];
  if (exact) return exact;
  const parts = cleanPath.replace(/^\/api\//, '').split('/').filter(Boolean);
  if (!parts.length) return `${upper.toLowerCase()}.root`;
  const normalized = parts
    .slice(0, 3)
    .map(seg => (/^[0-9a-f-]{16,}$/i.test(seg) ? ':id' : seg.replace(/[^a-zA-Z0-9_-]/g, '_')))
    .join('.');
  return normalized || `${upper.toLowerCase()}.api`;
}

export function deriveAuditTarget(cleanPath: string): string {
  const parts = cleanPath.replace(/^\/api\//, '').split('/').filter(Boolean);
  if (!parts.length) return cleanPath;
  return redactAuditText(parts.slice(0, 2).join('/'), 100);
}

export function computeAuditEntryHash(entry: Omit<AuditLogEntry, 'entryHash'>): string {
  const canonical = JSON.stringify([
    entry.seq,
    entry.ts,
    entry.sessionIdHash,
    entry.ip,
    entry.method,
    entry.path,
    entry.action,
    entry.target,
    entry.summaryRedacted,
    entry.outcome,
    entry.statusCode,
    entry.prevHash,
  ]);
  return createHash('sha256').update(canonical).digest('hex');
}

function mapAuditRow(row: Record<string, unknown>): AuditLogEntry {
  const outcomeRaw = String(row.outcome);
  const outcome: AuditOutcome = outcomeRaw === 'ok' || outcomeRaw === 'denied' || outcomeRaw === 'error'
    ? outcomeRaw
    : 'error';
  return {
    seq: Number(row.seq),
    ts: Number(row.ts),
    sessionIdHash: String(row.session_id_hash),
    ip: String(row.ip),
    method: String(row.method),
    path: String(row.path),
    action: String(row.action),
    target: String(row.target),
    summaryRedacted: String(row.summary_redacted),
    outcome,
    statusCode: Number(row.status_code),
    prevHash: String(row.prev_hash),
    entryHash: String(row.entry_hash),
  };
}

function escapeLike(raw: string): string {
  return raw.replace(/[\\%_]/g, ch => `\\${ch}`);
}

/** CSV 单元格转义并中和公式注入（复用 log-ring 的前导空白公式拦截与换行折叠）。 */
function csvCell(value: string | number): string {
  return sanitizeCsvCell(value);
}

export interface AppendAuditInput {
  ts?: number;
  sessionId: string | null;
  ip: string;
  method: string;
  path: string;
  action?: string;
  target?: string;
  summary?: string;
  outcome?: AuditOutcome;
  statusCode: number;
}

export interface AuditLogStore {
  append(input: AppendAuditInput): AuditLogEntry;
  verifyChain(): AuditChainVerification;
  /** 供高频状态轮询使用的短缓存链校验（链头变化或过期时自动回退全量 verifyChain）。 */
  cachedChainStatus(maxAgeMs?: number): AuditChainVerification;
  query(params?: AuditQueryParams): AuditQueryResult;
  exportEntries(params: AuditQueryParams, format: 'json' | 'csv'): AuditExportResult;
  head(): { totalEntries: number; lastSeq: number | null; lastTs: number | null; headHash: string | null };
}

export function createAuditLogStore(
  db: DatabaseSync,
  options: { now?: () => number } = {},
): AuditLogStore {
  const now = options.now ?? Date.now;

  db.exec(`
    CREATE TABLE IF NOT EXISTS audit_log (
      seq INTEGER PRIMARY KEY,
      ts INTEGER NOT NULL,
      session_id_hash TEXT NOT NULL,
      ip TEXT NOT NULL,
      method TEXT NOT NULL,
      path TEXT NOT NULL,
      action TEXT NOT NULL,
      target TEXT NOT NULL,
      summary_redacted TEXT NOT NULL,
      outcome TEXT NOT NULL,
      status_code INTEGER NOT NULL,
      prev_hash TEXT NOT NULL,
      entry_hash TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_audit_log_ts ON audit_log(ts DESC, seq DESC);
    CREATE INDEX IF NOT EXISTS idx_audit_log_action ON audit_log(action, seq DESC);
    CREATE INDEX IF NOT EXISTS idx_audit_log_outcome ON audit_log(outcome, seq DESC);
  `);

  const selectTail = db.prepare('SELECT seq, ts, entry_hash FROM audit_log ORDER BY seq DESC LIMIT 1');
  const selectCount = db.prepare('SELECT COUNT(*) AS cnt FROM audit_log');
  const insertRow = db.prepare(`
    INSERT INTO audit_log (
      seq, ts, session_id_hash, ip, method, path, action, target,
      summary_redacted, outcome, status_code, prev_hash, entry_hash
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  const selectAllAsc = db.prepare(`
    SELECT seq, ts, session_id_hash, ip, method, path, action, target,
           summary_redacted, outcome, status_code, prev_hash, entry_hash
    FROM audit_log
    ORDER BY seq ASC
  `);
  const selectFromSeqAsc = db.prepare(`
    SELECT seq, ts, session_id_hash, ip, method, path, action, target,
           summary_redacted, outcome, status_code, prev_hash, entry_hash
    FROM audit_log
    WHERE seq >= ?
    ORDER BY seq ASC
  `);
  const selectRangeAsc = db.prepare(`
    SELECT seq, ts, session_id_hash, ip, method, path, action, target,
           summary_redacted, outcome, status_code, prev_hash, entry_hash
    FROM audit_log
    WHERE seq >= ? AND seq <= ?
    ORDER BY seq ASC
  `);
  const selectHashAtSeq = db.prepare('SELECT seq, entry_hash FROM audit_log WHERE seq = ?');

  function buildWhere(params: AuditQueryParams): { whereSql: string; bindings: SQLInputValue[] } {
    const clauses: string[] = [];
    const bindings: SQLInputValue[] = [];
    if (params.action && params.action.trim()) {
      const action = params.action.trim();
      clauses.push('(action = ? OR action LIKE ? ESCAPE \'\\\')');
      bindings.push(action, `${escapeLike(action)}.%`);
    }
    if (params.outcome) {
      clauses.push('outcome = ?');
      bindings.push(params.outcome);
    }
    if (params.from !== undefined && Number.isFinite(params.from)) {
      clauses.push('ts >= ?');
      bindings.push(Math.floor(params.from));
    }
    if (params.to !== undefined && Number.isFinite(params.to)) {
      clauses.push('ts <= ?');
      bindings.push(Math.floor(params.to));
    }
    if (params.before !== undefined && Number.isSafeInteger(params.before) && params.before > 0) {
      clauses.push('seq < ?');
      bindings.push(params.before);
    }
    if (params.q && params.q.trim()) {
      const needle = `%${escapeLike(params.q.trim())}%`;
      clauses.push('(path LIKE ? ESCAPE \'\\\' OR action LIKE ? ESCAPE \'\\\' OR target LIKE ? ESCAPE \'\\\' OR summary_redacted LIKE ? ESCAPE \'\\\' OR ip LIKE ? ESCAPE \'\\\' OR session_id_hash LIKE ? ESCAPE \'\\\')');
      bindings.push(needle, needle, needle, needle, needle, needle);
    }
    return {
      whereSql: clauses.length ? `WHERE ${clauses.join(' AND ')}` : '',
      bindings,
    };
  }

  const stmtCache = new Map<string, StatementSync>();
  const prepareCached = (sql: string): StatementSync => {
    let stmt = stmtCache.get(sql);
    if (!stmt) {
      stmt = db.prepare(sql);
      if (stmtCache.size < 64) stmtCache.set(sql, stmt);
    }
    return stmt;
  };

  interface VerifiedAnchor {
    totalEntries: number;
    firstSeq: number | null;
    lastSeq: number | null;
    headHash: string | null;
    fullVerifiedAt: number;
    rollingNextSeq: number;
    result: AuditChainVerification;
  }

  let verifiedAnchor: VerifiedAnchor | null = null;

  function validateChainRow(
    raw: Record<string, unknown>,
    expectedSeq: number,
    expectedPrev: string,
  ): { ok: true; seq: number; entryHash: string } | { ok: false; brokenAtSeq: number; lastSeq: number; headHash: string; reason: string } {
    const rawSeq = Number(raw.seq);
    const rawTs = Number(raw.ts);
    const rawStatus = Number(raw.status_code);
    const rawOutcome = String(raw.outcome ?? '');
    const rawPrevHash = String(raw.prev_hash ?? '');
    const rawEntryHash = String(raw.entry_hash ?? '');
    if (!Number.isSafeInteger(rawSeq) || rawSeq !== expectedSeq) {
      return {
        ok: false,
        brokenAtSeq: rawSeq,
        lastSeq: rawSeq,
        headHash: rawEntryHash,
        reason: `序号不连续：期望 #${expectedSeq}，实际 #${rawSeq}（疑似删行或篡改序号）`,
      };
    }
    if (rawOutcome !== 'ok' && rawOutcome !== 'denied' && rawOutcome !== 'error') {
      return {
        ok: false,
        brokenAtSeq: rawSeq,
        lastSeq: rawSeq,
        headHash: rawEntryHash,
        reason: `第 #${rawSeq} 条 outcome 字段非法（疑似记录已被篡改）`,
      };
    }
    if (rawPrevHash !== expectedPrev) {
      return {
        ok: false,
        brokenAtSeq: rawSeq,
        lastSeq: rawSeq,
        headHash: rawEntryHash,
        reason: `第 #${rawSeq} 条 prev_hash 与前序链头不匹配`,
      };
    }
    const recomputed = computeAuditEntryHash({
      seq: rawSeq,
      ts: rawTs,
      sessionIdHash: String(raw.session_id_hash ?? ''),
      ip: String(raw.ip ?? ''),
      method: String(raw.method ?? ''),
      path: String(raw.path ?? ''),
      action: String(raw.action ?? ''),
      target: String(raw.target ?? ''),
      summaryRedacted: String(raw.summary_redacted ?? ''),
      outcome: rawOutcome,
      statusCode: rawStatus,
      prevHash: rawPrevHash,
    });
    if (recomputed !== rawEntryHash) {
      return {
        ok: false,
        brokenAtSeq: rawSeq,
        lastSeq: rawSeq,
        headHash: rawEntryHash,
        reason: `第 #${rawSeq} 条 entry_hash 校验失败（记录内容已被篡改）`,
      };
    }
    return { ok: true, seq: rawSeq, entryHash: rawEntryHash };
  }

  function validateAnchorRow(raw: Record<string, unknown>, expectedSeq: number, expectedHash: string): boolean {
    const rawSeq = Number(raw.seq);
    const rawOutcome = String(raw.outcome ?? '');
    const rawEntryHash = String(raw.entry_hash ?? '');
    if (!Number.isSafeInteger(rawSeq) || rawSeq !== expectedSeq || rawEntryHash !== expectedHash) return false;
    if (rawOutcome !== 'ok' && rawOutcome !== 'denied' && rawOutcome !== 'error') return false;
    const recomputed = computeAuditEntryHash({
      seq: rawSeq,
      ts: Number(raw.ts),
      sessionIdHash: String(raw.session_id_hash ?? ''),
      ip: String(raw.ip ?? ''),
      method: String(raw.method ?? ''),
      path: String(raw.path ?? ''),
      action: String(raw.action ?? ''),
      target: String(raw.target ?? ''),
      summaryRedacted: String(raw.summary_redacted ?? ''),
      outcome: rawOutcome,
      statusCode: Number(raw.status_code),
      prevHash: String(raw.prev_hash ?? ''),
    });
    return recomputed === expectedHash;
  }

  function verifyChain(): AuditChainVerification {
    const verifiedAt = now();
    let expectedSeq = 1;
    let expectedPrev = AUDIT_GENESIS_HASH;
    let checkedCount = 0;
    let firstSeq: number | null = null;
    let lastSeq: number | null = null;
    let headHash: string | null = null;

    for (const raw of selectAllAsc.iterate()) {
      checkedCount += 1;
      const rawSeq = Number(raw.seq);
      if (firstSeq === null) firstSeq = rawSeq;
      const checked = validateChainRow(raw, expectedSeq, expectedPrev);
      if (!checked.ok) {
        const result: AuditChainVerification = {
          ok: false,
          checkedCount,
          firstSeq,
          lastSeq: checked.lastSeq,
          headHash: checked.headHash,
          brokenAtSeq: checked.brokenAtSeq,
          reason: checked.reason,
          verifiedAt,
        };
        verifiedAnchor = null;
        return result;
      }
      expectedSeq += 1;
      expectedPrev = checked.entryHash;
      lastSeq = checked.seq;
      headHash = checked.entryHash;
    }

    const result: AuditChainVerification = {
      ok: true,
      checkedCount,
      firstSeq,
      lastSeq,
      headHash,
      brokenAtSeq: null,
      reason: null,
      verifiedAt,
    };
    verifiedAnchor = {
      totalEntries: checkedCount,
      firstSeq,
      lastSeq,
      headHash,
      fullVerifiedAt: verifiedAt,
      rollingNextSeq: 1,
      result,
    };
    return result;
  }

  function readHead() {
    const totalEntries = Number(selectCount.get()?.cnt ?? 0);
    const tail = selectTail.get();
    return {
      totalEntries,
      lastSeq: tail ? Number(tail.seq) : null,
      lastTs: tail ? Number(tail.ts) : null,
      headHash: tail ? String(tail.entry_hash) : null,
    };
  }

  function verifyFromAnchor(scrubIfOlderThanMs?: number): AuditChainVerification {
    if (!verifiedAnchor || !verifiedAnchor.result.ok) {
      return verifyChain();
    }
    const cur = readHead();
    if (cur.totalEntries === 0) {
      if (verifiedAnchor.totalEntries !== 0) {
        verifiedAnchor = null;
        return verifyChain();
      }
    } else {
      if (cur.lastSeq === null || cur.lastSeq !== cur.totalEntries) {
        verifiedAnchor = null;
        return verifyChain();
      }
      if (verifiedAnchor.lastSeq !== null && cur.lastSeq < verifiedAnchor.lastSeq) {
        verifiedAnchor = null;
        return verifyChain();
      }
    }

    // 1. 增量追赶锚点水位之后的新增尾部记录（O(Δ)，不重扫已验证历史前缀）。
    if (
      cur.totalEntries !== verifiedAnchor.totalEntries
      || cur.lastSeq !== verifiedAnchor.lastSeq
      || cur.headHash !== verifiedAnchor.headHash
    ) {
      if (verifiedAnchor.lastSeq === null) {
        let expectedSeq = 1;
        let expectedPrev = AUDIT_GENESIS_HASH;
        let count = 0;
        let lastSeq: number | null = null;
        let headHash: string | null = null;
        for (const raw of selectFromSeqAsc.iterate(1)) {
          count += 1;
          const checked = validateChainRow(raw, expectedSeq, expectedPrev);
          if (!checked.ok) {
            verifiedAnchor = null;
            return verifyChain();
          }
          expectedSeq += 1;
          expectedPrev = checked.entryHash;
          lastSeq = checked.seq;
          headHash = checked.entryHash;
        }
        if (count !== cur.totalEntries || lastSeq !== cur.lastSeq || headHash !== cur.headHash) {
          verifiedAnchor = null;
          return verifyChain();
        }
        verifiedAnchor = {
          ...verifiedAnchor,
          totalEntries: count,
          firstSeq: count > 0 ? 1 : null,
          lastSeq,
          headHash,
          result: {
            ok: true,
            checkedCount: count,
            firstSeq: count > 0 ? 1 : null,
            lastSeq,
            headHash,
            brokenAtSeq: null,
            reason: null,
            verifiedAt: verifiedAnchor.fullVerifiedAt,
          },
        };
      } else {
        const anchorSeq = verifiedAnchor.lastSeq;
        const anchorHash = verifiedAnchor.headHash ?? '';
        let seenAnchor = false;
        let expectedSeq = anchorSeq + 1;
        let expectedPrev = anchorHash;
        let deltaCount = 0;
        let lastSeq = anchorSeq;
        let headHash = anchorHash;
        for (const raw of selectFromSeqAsc.iterate(anchorSeq)) {
          if (!seenAnchor) {
            if (!validateAnchorRow(raw, anchorSeq, anchorHash)) {
              verifiedAnchor = null;
              return verifyChain();
            }
            seenAnchor = true;
            continue;
          }
          deltaCount += 1;
          const checked = validateChainRow(raw, expectedSeq, expectedPrev);
          if (!checked.ok) {
            verifiedAnchor = null;
            return verifyChain();
          }
          expectedSeq += 1;
          expectedPrev = checked.entryHash;
          lastSeq = checked.seq;
          headHash = checked.entryHash;
        }
        const nextTotal = verifiedAnchor.totalEntries + deltaCount;
        if (!seenAnchor || nextTotal !== cur.totalEntries || lastSeq !== cur.lastSeq || headHash !== cur.headHash) {
          verifiedAnchor = null;
          return verifyChain();
        }
        verifiedAnchor = {
          ...verifiedAnchor,
          totalEntries: nextTotal,
          firstSeq: 1,
          lastSeq,
          headHash,
          result: {
            ok: true,
            checkedCount: nextTotal,
            firstSeq: 1,
            lastSeq,
            headHash,
            brokenAtSeq: null,
            reason: null,
            verifiedAt: verifiedAnchor.fullVerifiedAt,
          },
        };
      }
    }

    // 2. 周期到期时按有界窗口（单次最多 AUDIT_VERIFY_SLICE_LIMIT 行）滚动复核历史区段，避免大表全量阻塞事件循环。
    if (scrubIfOlderThanMs !== undefined) {
      const currentAt = now();
      const age = currentAt - verifiedAnchor.fullVerifiedAt;
      if (age < 0 || age >= scrubIfOlderThanMs) {
        if (verifiedAnchor.totalEntries === 0 || verifiedAnchor.lastSeq === null) {
          verifiedAnchor = {
            ...verifiedAnchor,
            fullVerifiedAt: currentAt,
            rollingNextSeq: 1,
            result: { ...verifiedAnchor.result, verifiedAt: currentAt },
          };
        } else {
          const sliceStart = verifiedAnchor.rollingNextSeq >= 1 && verifiedAnchor.rollingNextSeq <= verifiedAnchor.lastSeq
            ? verifiedAnchor.rollingNextSeq
            : 1;
          const sliceEnd = Math.min(verifiedAnchor.lastSeq, sliceStart + AUDIT_VERIFY_SLICE_LIMIT - 1);
          let expectedPrev = AUDIT_GENESIS_HASH;
          if (sliceStart > 1) {
            const prevRow = selectHashAtSeq.get(sliceStart - 1);
            if (!prevRow || Number(prevRow.seq) !== sliceStart - 1) {
              verifiedAnchor = null;
              return verifyChain();
            }
            expectedPrev = String(prevRow.entry_hash ?? '');
          }
          let expectedSeq = sliceStart;
          let sliceChecked = 0;
          for (const raw of selectRangeAsc.iterate(sliceStart, sliceEnd)) {
            sliceChecked += 1;
            const checked = validateChainRow(raw, expectedSeq, expectedPrev);
            if (!checked.ok) {
              verifiedAnchor = null;
              return verifyChain();
            }
            expectedSeq += 1;
            expectedPrev = checked.entryHash;
          }
          if (sliceChecked !== sliceEnd - sliceStart + 1) {
            verifiedAnchor = null;
            return verifyChain();
          }
          const nextCursor = sliceEnd >= verifiedAnchor.lastSeq ? 1 : sliceEnd + 1;
          verifiedAnchor = {
            ...verifiedAnchor,
            fullVerifiedAt: currentAt,
            rollingNextSeq: nextCursor,
            result: { ...verifiedAnchor.result, verifiedAt: currentAt },
          };
        }
      }
    }

    return verifiedAnchor.result;
  }

  function cachedChainStatus(maxAgeMs = 30_000): AuditChainVerification {
    return verifyFromAnchor(maxAgeMs);
  }

  return {
    append(input: AppendAuditInput): AuditLogEntry {
      const ts = input.ts ?? now();
      const method = input.method.toUpperCase().slice(0, 12);
      const path = sanitizeAuditPath(input.path);
      const action = redactAuditText(input.action ?? deriveAuditAction(method, path), 80);
      const target = redactAuditText(input.target ?? deriveAuditTarget(path), 100);
      const summaryRedacted = redactAuditText(input.summary ?? `${method} ${path} (${input.statusCode})`, 360);
      const statusCode = Number.isInteger(input.statusCode) ? input.statusCode : 0;
      const outcome: AuditOutcome = input.outcome ?? (
        statusCode >= 200 && statusCode < 400
          ? 'ok'
          : (statusCode === 401 || statusCode === 403 || statusCode === 429) ? 'denied' : 'error'
      );
      const sessionIdHash = hashAuditSessionId(input.sessionId);
      const ip = redactAuditText(input.ip || '未知地址', 64);

      const committed = withImmediateTransaction(db, () => {
        const tail = selectTail.get();
        const nextSeq = tail ? Number(tail.seq) + 1 : 1;
        const prevHash = tail ? String(tail.entry_hash) : AUDIT_GENESIS_HASH;
        const entryHash = computeAuditEntryHash({
          seq: nextSeq,
          ts,
          sessionIdHash,
          ip,
          method,
          path,
          action,
          target,
          summaryRedacted,
          outcome,
          statusCode,
          prevHash,
        });
        insertRow.run(
          nextSeq, ts, sessionIdHash, ip, method, path, action, target,
          summaryRedacted, outcome, statusCode, prevHash, entryHash,
        );
        return {
          seq: nextSeq,
          ts,
          sessionIdHash,
          ip,
          method,
          path,
          action,
          target,
          summaryRedacted,
          outcome,
          statusCode,
          prevHash,
          entryHash,
        };
      });
      if (
        verifiedAnchor?.result.ok
        && verifiedAnchor.lastSeq === (committed.seq === 1 ? null : committed.seq - 1)
        && (verifiedAnchor.headHash ?? AUDIT_GENESIS_HASH) === committed.prevHash
      ) {
        const nextChecked = verifiedAnchor.totalEntries + 1;
        verifiedAnchor = {
          totalEntries: nextChecked,
          firstSeq: verifiedAnchor.firstSeq ?? committed.seq,
          lastSeq: committed.seq,
          headHash: committed.entryHash,
          fullVerifiedAt: verifiedAnchor.fullVerifiedAt,
          rollingNextSeq: verifiedAnchor.rollingNextSeq,
          result: {
            ok: true,
            checkedCount: nextChecked,
            firstSeq: verifiedAnchor.firstSeq ?? committed.seq,
            lastSeq: committed.seq,
            headHash: committed.entryHash,
            brokenAtSeq: null,
            reason: null,
            // 保留最近一次周期复核的时间戳，确保持续写入不会无限延后定期复核。
            verifiedAt: verifiedAnchor.fullVerifiedAt,
          },
        };
      }
      return committed;
    },

    verifyChain,
    cachedChainStatus,

    query(params: AuditQueryParams = {}): AuditQueryResult {
      const limit = Math.max(1, Math.min(AUDIT_MAX_QUERY_LIMIT, Math.floor(params.limit ?? AUDIT_DEFAULT_QUERY_LIMIT)));
      const { whereSql, bindings } = buildWhere(params);
      const countWhere = buildWhere({ ...params, before: undefined });
      const totalMatched = Number(
        (prepareCached(`SELECT COUNT(*) AS cnt FROM audit_log ${countWhere.whereSql}`).get(...countWhere.bindings)?.cnt) ?? 0,
      );
      const rows = prepareCached(`
        SELECT seq, ts, session_id_hash, ip, method, path, action, target,
               summary_redacted, outcome, status_code, prev_hash, entry_hash
        FROM audit_log
        ${whereSql}
        ORDER BY seq DESC
        LIMIT ?
      `).all(...bindings, limit + 1);
      const hasMore = rows.length > limit;
      const items = (hasMore ? rows.slice(0, limit) : rows).map(mapAuditRow);
      const nextBefore = hasMore && items.length ? items[items.length - 1]!.seq : null;
      return {
        items,
        nextBefore,
        totalMatched,
        chain: verifyFromAnchor(30_000),
      };
    },

    exportEntries(params: AuditQueryParams, format: 'json' | 'csv'): AuditExportResult {
      const limit = Math.max(1, Math.min(AUDIT_MAX_EXPORT_LIMIT, Math.floor(params.limit ?? AUDIT_DEFAULT_EXPORT_LIMIT)));
      const { whereSql, bindings } = buildWhere({ ...params, before: undefined });
      const rows = prepareCached(`
        SELECT seq, ts, session_id_hash, ip, method, path, action, target,
               summary_redacted, outcome, status_code, prev_hash, entry_hash
        FROM audit_log
        ${whereSql}
        ORDER BY seq DESC
        LIMIT ?
      `).all(...bindings, limit);
      const items = rows.map(mapAuditRow);
      const chain = verifyChain();
      const stamp = new Date(now()).toISOString().replace(/[:.]/g, '-').slice(0, 19);
      if (format === 'csv') {
        const header = [
          'seq', 'ts_iso', 'ts_ms', 'session_id_hash', 'ip', 'method', 'path',
          'action', 'target', 'summary_redacted', 'outcome', 'status_code', 'prev_hash', 'entry_hash',
        ];
        const lines = [header.join(',')];
        for (const row of items) {
          lines.push([
            csvCell(row.seq),
            csvCell(new Date(row.ts).toISOString()),
            csvCell(row.ts),
            csvCell(row.sessionIdHash),
            csvCell(row.ip),
            csvCell(row.method),
            csvCell(row.path),
            csvCell(row.action),
            csvCell(row.target),
            csvCell(row.summaryRedacted),
            csvCell(row.outcome),
            csvCell(row.statusCode),
            csvCell(row.prevHash),
            csvCell(row.entryHash),
          ].join(','));
        }
        return {
          format: 'csv',
          filename: `audit-log-${stamp}.csv`,
          mimeType: 'text/csv; charset=utf-8',
          content: `\uFEFF${lines.join('\r\n')}\r\n`,
          count: items.length,
          chain,
        };
      }
      return {
        format: 'json',
        filename: `audit-log-${stamp}.json`,
        mimeType: 'application/json; charset=utf-8',
        content: `${JSON.stringify({ exportedAt: now(), count: items.length, chain, items }, null, 2)}\n`,
        count: items.length,
        chain,
      };
    },

    head: readHead,
  };
}
