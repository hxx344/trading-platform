// 安全加固共享契约类型（docs/security-audit.md）：
// 供 src/http.ts、src/runtime.ts 与前端以纯类型方式引用，避免运行时反向耦合（test/architecture.test.ts）。
import type { RegisteredModuleHttp } from '../module-routes.ts';
import type { StepUpScope } from './step-up-scope.ts';

export const STEP_UP_HEADER = 'x-pa-stepup-token';
export const STEP_UP_TTL_MS = 5 * 60_000;
export const UPDATE_TTL_MS = 24 * 3_600_000;
export const TRADING_MODE_MS = 6 * 3_600_000;
export const TRADING_IDLE_MS = 30 * 60_000;
export const RISK_TTL_MS = 30 * 60_000;
export const SECURITY_AUDIT_DB_FILE = 'security-audit.sqlite';
export const TOTP_FILE = 'totp.json';

export type StepUpMethod = 'totp' | 'recovery' | 'password';
export interface StepUpTokenReply {
  token: string;
  expiresAt: number;
  ttlMs: number;
}
export interface StepUpIssueReply extends StepUpTokenReply {
  method: StepUpMethod;
  tradingMode?: true;
  tradingSetup?: { leverage: StepUpTokenReply; strategy: StepUpTokenReply };
}

export type AuditOutcome = 'ok' | 'denied' | 'error';
export type KeyRotationKind = 'api_key' | 'hot_wallet';

export interface AuditLogEntry {
  seq: number;
  ts: number;
  sessionIdHash: string;
  ip: string;
  method: string;
  path: string;
  action: string;
  target: string;
  summaryRedacted: string;
  outcome: AuditOutcome;
  statusCode: number;
  prevHash: string;
  entryHash: string;
}

export interface AuditChainVerification {
  ok: boolean;
  checkedCount: number;
  firstSeq: number | null;
  lastSeq: number | null;
  headHash: string | null;
  brokenAtSeq: number | null;
  reason: string | null;
  verifiedAt: number;
}

export interface AuditQueryParams {
  action?: string;
  outcome?: AuditOutcome;
  q?: string;
  from?: number;
  to?: number;
  before?: number;
  limit?: number;
}

export interface AuditQueryResult {
  items: AuditLogEntry[];
  nextBefore: number | null;
  totalMatched: number;
  chain: AuditChainVerification;
}

export interface AuditExportResult {
  format: 'json' | 'csv';
  filename: string;
  mimeType: string;
  content: string;
  count: number;
  chain: AuditChainVerification;
}

export interface TotpStatusView {
  enabled: boolean;
  loadError: string | null;
  enabledAt: number | null;
  recoveryRemaining: number;
  recoveryTotal: number;
  hasPendingSetup: boolean;
}

export interface TotpSetupPayload {
  secretBase32: string;
  otpauthUri: string;
  issuer: string;
  accountName: string;
  expiresAt: number;
}

export interface StepUpStatusView {
  tradingMode?: { remainingMs: number; idleRemainingMs: number } | null;
  active: boolean;
  requireWithout2fa: boolean;
  hasPassword: boolean;
  sessionStepUpExpiresAt: number | null;
  sessionStepUpMethod: StepUpMethod | null;
  ttlMs: number;
  highRiskCategories: readonly { id: string; label: string }[];
}

export interface KeyRotationItem {
  id: string;
  kind: KeyRotationKind;
  label: string;
  source: string;
  createdAt: number;
  lastRotatedAt: number;
  cycleDays: number;
  dueAt: number;
  ageDays: number;
  daysUntilDue: number;
  overdue: boolean;
  warnSoon: boolean;
  lastRemindedAt: number | null;
  note: string | null;
  manual: boolean;
}

export interface KeyRotationView {
  items: KeyRotationItem[];
  summary: {
    total: number;
    overdueCount: number;
    warnSoonCount: number;
    defaultApiKeyCycleDays: number;
    defaultWalletCycleDays: number;
  };
}

export interface SecurityStatusView {
  totp: TotpStatusView;
  stepUp: StepUpStatusView;
  throttle: {
    lockedBuckets: number;
    totalTracked: number;
    persistent: true;
  };
  audit: {
    totalEntries: number;
    lastSeq: number | null;
    lastTs: number | null;
    headHash: string | null;
    chain: AuditChainVerification;
  };
  keyRotation: KeyRotationView['summary'];
}

export interface SecurityHttpBridge {
  /** 持久化登录限速（提供时替代内存 LoginThrottle）。 */
  loginThrottle?: {
    waitMs(key: string): number;
    globalWaitMs(): number;
    failed(key: string): void;
    succeeded(key: string): void;
    clearAll(): void;
  };
  /** 登录阶段 TOTP / 恢复码核验。 */
  totp?: {
    isEnabled(): boolean;
    loadError(): string | null;
    verify(code: string): Promise<{ ok: true; method: 'totp' | 'recovery' } | { ok: false; reason: string }>;
  };
  /** 高危写接口二次校验守卫。 */
  stepUp?: {
    checkWrite(input: { method: string; path: string; sessionId: string; token: string | undefined; userAgent?: string; proof?: string; updateProof?: string; controlAction?: unknown }):
      | { ok: true }
      | { ok: false; category: string; label: string; scope: StepUpScope; methods: readonly ('totp' | 'password')[]; message: string };
    revokeSession(sessionId: string): void;
    revokeAll(): void;
  };
  /** 全写接口与登录事件不可篡改审计记录。 */
  audit?: {
    record(entry: {
      sessionId: string | null;
      ip: string;
      method: string;
      path: string;
      action?: string;
      target?: string;
      summary?: string;
      outcome?: AuditOutcome;
      statusCode: number;
    }): void;
  };
  /** 记录当前会话对应来源 IP（供 step-up 按真实来源限速）。 */
  observeClientIp?(sessionId: string, ip: string): void;
  /** 会话专属 `/api/security/*` 路由表。 */
  routes?: RegisteredModuleHttp;
}
