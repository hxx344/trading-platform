// 高危写操作后端分级二次校验（Step-Up Auth，docs/security-audit.md）：
// - 开启 2FA 后对高危写接口强制二次校验（同时覆盖 /api/trade-requests/v1/write/* 规范路径）；
// - 各档令牌严格绑定会话和用途，交易模式与系统更新使用各自独立的浏览器证明；
// - 未开启 2FA 时默认平滑兼容，可在设置页显式开启「未开 2FA 时要求密码二次校验」（需已设置登录密码防自锁）。
import { createHash, randomBytes } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { ContractError } from '../contracts.ts';
import { tradeRequestOriginalWritePath } from '../trade-request.ts';
import type { PersistentLoginThrottle } from './login-throttle.ts';
import type { TotpManager } from './totp.ts';
import type { StepUpBrowser } from '../module-routes.ts';
import { isStrategyConfigPath, singleUse, stepUpScope, UPDATE_LABEL, UPDATE_PATH, type StepUpScope, type StepUpTokenScope } from './step-up-scope.ts';
import { RISK_TTL_MS, STEP_UP_TTL_MS, TRADING_MODE_MS, UPDATE_TTL_MS, type SecurityHttpBridge, type StepUpIssueReply, type StepUpMethod, type StepUpStatusView } from './types.ts';
import { createTradingGrants, createUpdateGrants } from './update-grants.ts';

const SETTING_REQUIRE_WITHOUT_2FA = 'step_up_require_without_2fa';
const UPDATE_FACTOR_EPOCH = 'update_factor_epoch';
const MAX_ACTIVE_TOKENS = 128;
const MAX_CONCURRENT_STEP_UP = 4;
const TOKEN_PATTERN = /^tps_[A-Za-z0-9_-]{43}$/;

/** 在因子文件变更前持久推进标记。即使旧行清理失败，先开启再关闭 2FA 也不能恢复旧授权。 */
export function advanceUpdateFactorEpoch(db: DatabaseSync, at: number): void {
  try {
    db.prepare(`
      INSERT INTO security_settings (key, value, updated_at) VALUES (?, ?, ?)
      ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
    `).run(UPDATE_FACTOR_EPOCH, randomBytes(16).toString('hex'), at);
  } catch {
    throw new ContractError(503, 'update_epoch_failed', '未能撤销原持久化二次校验授权，验证方式未变更，请稍后重试');
  }
}

export interface HighRiskRule {
  readonly id: string;
  readonly label: string;
  readonly requireTotpWhen2fa?: boolean;
  match(pathname: string): boolean;
}

const SYSTEM_UPDATE = { id: 'system_update', label: UPDATE_LABEL };
export const HIGH_RISK_CATEGORIES: readonly { id: string; label: string }[] = [
  SYSTEM_UPDATE,
  { id: 'live_start', label: '开实盘 / 确认实盘下单' },
  { id: 'leverage', label: '调整杠杆' },
  { id: 'force_unwind', label: '人工强平 / 平仓减险' },
  { id: 'emergency_stop', label: '急停 / 紧急撤单 / 紧急暂停' },
  { id: 'risk_quota', label: '修改跨策略账户保证金配额（L205）与当日亏损熔断' },
  { id: 'wallet_credential', label: '钱包、私钥或交易所凭据导入与移除' },
  { id: 'vault_deploy_approve', label: '金库授权与部署' },
  { id: 'security_policy', label: '绑定/关闭 2FA、重置恢复码或修改二次校验策略' },
  { id: 'alert_fallback', label: '修改或移除备用告警通道' },
];

const EXACT_LIVE_START = new Set<string>([
  '/api/confirm',
  '/api/four-leg/confirm',
  '/api/native-spread/start',
  '/api/native-spread/rule-preview',
  '/api/native-spread/rule-control',
  '/api/apyx/reset-vault-rate-peak',
  '/api/apyx/exec/start',
  '/api/apyx/exec/config',
  '/api/apyx/exec/reset-supply-baseline',
  '/api/apyx/flash-loop/start',
  '/api/apyx/flash-loop/config',
  '/api/apyx/flash-loop/trigger',
  '/api/apyx/flash-loop/live-test/open',
  '/api/apyx/flash-loop/reset-reverts',
  '/api/mev/live/start',
  '/api/mev/settings',
  '/api/mev/tokens',
  '/api/crossex/start',
  '/api/crossex/rebalance',
  '/api/crossex/rebalance-config',
  '/api/crossex/portfolio',
  '/api/exdiv-arb/open',
  '/api/exdiv-arb/rebalance',
  '/api/exdiv-arb/settings',
  '/api/exdiv-arb/events',
  '/api/exdiv-arb/auto-rules',
  '/api/exdiv-arb/koru-rebalance/config',
  '/api/exdiv-arb/bitget-koru/config',
  '/api/exdiv-arb/bitget-koru/open',
  '/api/exdiv-arb/bitget-koru/rebalance',
  '/api/options/tasks',
  '/api/options/auto-open',
  '/api/options/rfq',
  '/api/options/rfq/execute',
  // Var/Lighter DEX 实盘配置与启动（src/dex/trade-commands.ts：commands/v1/* 与直连兼容路径）
  '/api/varlighter/commands/v1/settings',
  '/api/varlighter/settings',
  '/api/varlighter/commands/v1/live-settings',
  '/api/varlighter/live/settings',
  '/api/varlighter/commands/v1/live-resume',
  '/api/varlighter/live/resume',
  '/api/varlighter/commands/v1/scalp-config',
  '/api/varlighter/scalp/config',
  '/api/varlighter/commands/v1/scalp-resume',
  '/api/varlighter/scalp/resume',
  '/api/varlighter/commands/v1/maker-config',
  '/api/varlighter/maker/config',
  '/api/varlighter/commands/v1/double-maker-config',
  '/api/varlighter/double-maker/config',
  '/api/varlighter/commands/v1/arb-config',
  '/api/varlighter/arb/config',
  '/api/varlighter/commands/v1/pair-mode',
  '/api/varlighter/pair-mode',
  '/api/varlighter/commands/v1/order-bench-start',
  '/api/varlighter/order-bench/start',
]);

const EXACT_LEVERAGE = new Set<string>([
  '/api/crossex/leverage',
  '/api/crossex/settle-leverage',
]);

const EXACT_FORCE_UNWIND = new Set<string>([
  '/api/options/review',
  '/api/apyx/exec/review-strc',
  '/api/apyx/flash-loop/review-strc',
  '/api/jobs/review-handoff',
  '/api/jobs/review-login',
  '/api/apyx/flash-loop/deloop',
  '/api/crossex/balance',
  '/api/native-spread/manual-position',
  '/api/native-spread/adl/acknowledge',
  '/api/exdiv-arb/close',
  '/api/exdiv-arb/bitget-koru/close',
  '/api/exdiv-arb/bitget-koru/reconcile',
  '/api/exdiv-arb/bitget-koru/repair',
  '/api/exdiv-arb/bitget-koru/handoff',
  '/api/varlighter/commands/v1/live-close',
  '/api/varlighter/live/close',
  '/api/varlighter/commands/v1/live-dismiss',
  '/api/varlighter/live/dismiss',
  '/api/varlighter/commands/v1/scalp-close',
  '/api/varlighter/scalp/close',
  '/api/varlighter/commands/v1/scalp-dismiss',
  '/api/varlighter/scalp/dismiss',
  '/api/varlighter/commands/v1/maker-close',
  '/api/varlighter/maker/close',
  '/api/varlighter/commands/v1/maker-clear-attention',
  '/api/varlighter/maker/clear-attention',
  '/api/varlighter/commands/v1/double-maker-acknowledge',
  '/api/varlighter/double-maker/acknowledge',
  '/api/varlighter/commands/v1/order-bench-reconcile',
  '/api/varlighter/order-bench/reconcile',
  '/api/varlighter/commands/v1/order-bench-settle',
  '/api/varlighter/order-bench/settle',
]);

const EXACT_EMERGENCY_STOP = new Set<string>([
  '/api/native-spread/stop',
  '/api/native-spread/pause',
  '/api/options/rfq/cancel',
  '/api/apyx/exec/pause',
  '/api/apyx/exec/stop',
  '/api/apyx/exec/emergency-cancel',
  '/api/apyx/exec/vault/emergency-pause',
  '/api/apyx/exec/vault/invalidate-orders',
  '/api/apyx/exec/cancel-kyber-orders',
  '/api/apyx/exec/advance-kyber-nonce',
  '/api/apyx/flash-loop/pause',
  '/api/apyx/flash-loop/stop',
  '/api/apyx/flash-loop/vault/emergency-pause',
  '/api/mev/live/stop',
  '/api/crossex/control',
  '/api/exdiv-arb/bitget-koru/stop',
  '/api/varlighter/commands/v1/maker-stop',
  '/api/varlighter/maker/stop',
  '/api/varlighter/commands/v1/order-bench-stop',
  '/api/varlighter/order-bench/stop',
]);

const EXACT_WALLET_CREDENTIAL = new Set<string>([
  '/api/apyx/exec/wallet/setup',
  '/api/apyx/exec/wallet/rpc',
  '/api/apyx/exec/wallet/rotate-operator',
  '/api/apyx/exec/wallet/reset',
  '/api/apyx/flash-loop/wallet/setup',
  '/api/apyx/flash-loop/wallet/rpc',
  '/api/apyx/flash-loop/wallet/rotate-operator',
  '/api/apyx/flash-loop/wallet/reset',
  '/api/mev/setup',
  '/api/mev/setup/rpc',
  '/api/mev/setup/reset',
  '/api/varlighter/live/keys',
  '/api/varlighter/live/keys/remove',
  '/api/crossex/setup',
  '/api/exdiv-arb/accounts/binance',
  '/api/exdiv-arb/accounts/binance/reset',
  '/api/exdiv-arb/accounts/hl',
  '/api/exdiv-arb/accounts/hl/reset',
  '/api/exdiv-arb/bitget-koru/accounts/bitget',
  '/api/exdiv-arb/bitget-koru/accounts/binance',
  '/api/exdiv-arb/bitget-koru/accounts/okx/add',
  '/api/exdiv-arb/bitget-koru/accounts/okx/credentials',
  '/api/exdiv-arb/bitget-koru/accounts/okx/update',
  '/api/exdiv-arb/bitget-koru/accounts/okx/remove',
  '/api/native-spread/var-session',
  '/api/native-spread/var-session/refresh',
  '/api/native-spread/var-session/remove',
  '/api/monitor/oil/exchanges/variational/session',
  '/api/monitor/oil/exchanges/variational/session/refresh',
  // 资产账本真实交易所凭据与钱包管理路径（src/asset/http.ts）
  '/api/asset/connections',
  '/api/asset/connections/delete',
  '/api/asset/aster-accounts/add',
  '/api/asset/aster-accounts/edit',
  '/api/asset/aster-accounts/delete',
  '/api/asset/evm-wallets/key',
  '/api/asset/evm-wallets/key/delete',
  '/api/asset/evm-wallets/add',
  '/api/asset/evm-wallets/edit',
  '/api/asset/evm-wallets/delete',
  '/api/asset/variational/session',
  '/api/asset/variational/session/refresh',
  '/api/asset/variational/session/remove',
  // 外部与链上套利观察地址管理（src/service/analytics/http.ts）
  '/api/analytics/external-arb/wallets',
  '/api/analytics/external-arb/wallets/update',
  '/api/analytics/external-arb/wallets/delete',
  '/api/import',
  '/api/read-token/generate',
  '/api/credential-reuse',
]);

const EXACT_VAULT_DEPLOY_APPROVE = new Set<string>([
  '/api/apyx/exec/wallet/approve',
  '/api/apyx/exec/vault/owner-calldata',
  '/api/apyx/flash-loop/vault/owner-calldata',
  '/api/mev/setup/deploy',
]);

const EXACT_SECURITY_TOTP_PROTECTED = new Set<string>([
  '/api/security/totp/disable',
  '/api/security/totp/regenerate-recovery',
]);

// 启用「未开 2FA 要求密码二次校验」后，绑定 2FA 同样须先通过登录密码 Step-Up，
// 防止被劫持会话无密码绑定攻击者 2FA 并绕过全部高危操作二次校验；未启用任一策略时 isActive()===false 不阻塞首次绑定。
const EXACT_SECURITY_POLICY = new Set<string>([
  '/api/security/settings',
  '/api/security/totp/setup',
  '/api/security/totp/confirm',
]);

const EXACT_ALERT_FALLBACK = new Set<string>([
  '/api/feishu-alerts',
  '/api/feishu-alerts/policy',
  '/api/feishu-alerts/fallback',
  '/api/feishu-alerts/fallback/remove',
  '/api/daily-report/robot',
  '/api/daily-report/robot/remove',
]);

export interface HighRiskPolicyEntry {
  readonly id: string;
  readonly category: string;
  readonly path: string | RegExp;
}

const ROUTE_PATTERN_WALLET_CREDENTIAL: readonly HighRiskPolicyEntry[] = [
  { id: 'pattern:native_spread_venue_accounts', category: 'wallet_credential', path: /^\/api\/native-spread\/[a-z0-9-]+-account(?:\/remove)?$/ },
];

const ROUTE_PATTERN_FORCE_UNWIND: readonly HighRiskPolicyEntry[] = [
  { id: 'pattern:mev_transaction_review', category: 'force_unwind', path: /^\/api\/mev\/transactions\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\/review$/ },
  { id: 'pattern:apyx_exec_position_unwind', category: 'force_unwind', path: /^\/api\/apyx\/exec\/positions\/[^/]+\/unwind$/ },
  { id: 'pattern:apyx_exec_position_dismiss', category: 'force_unwind', path: /^\/api\/apyx\/exec\/positions\/[^/]+\/dismiss$/ },
  { id: 'pattern:apyx_flash_loop_position_dismiss', category: 'force_unwind', path: /^\/api\/apyx\/flash-loop\/positions\/[^/]+\/dismiss$/ },
  { id: 'pattern:exdiv_position_reconcile', category: 'force_unwind', path: /^\/api\/exdiv-arb\/positions\/[^/]+\/reconcile$/ },
  { id: 'pattern:exdiv_position_dismiss', category: 'force_unwind', path: /^\/api\/exdiv-arb\/positions\/[^/]+\/dismiss$/ },
  { id: 'pattern:exdiv_position_sync_remote', category: 'force_unwind', path: /^\/api\/exdiv-arb\/positions\/[^/]+\/sync-remote$/ },
  { id: 'pattern:jobs_release_strategy', category: 'force_unwind', path: /^\/api\/jobs\/[0-9a-f-]{36}\/release-strategy$/i },
  { id: 'pattern:jobs_confirm_not_created', category: 'force_unwind', path: /^\/api\/jobs\/[0-9a-f-]{36}\/confirm-not-created$/i },
  { id: 'pattern:jobs_acknowledge', category: 'force_unwind', path: /^\/api\/jobs\/[0-9a-f-]{36}\/acknowledge$/i },
  { id: 'pattern:oil_rules_reset', category: 'force_unwind', path: /^\/api\/oil\/rules\/[0-9a-f-]{36}\/reset$/i },
];

const ROUTE_PATTERN_EMERGENCY_STOP: readonly HighRiskPolicyEntry[] = [
  { id: 'pattern:jobs_stop', category: 'emergency_stop', path: /^\/api\/jobs\/[0-9a-f-]{36}\/stop$/i },
  { id: 'pattern:kill_switch', category: 'emergency_stop', path: /^\/api\/(?:risk\/)?kill-switch(?:\/|$)/ },
  { id: 'pattern:options_task_stop', category: 'emergency_stop', path: /^\/api\/options\/tasks\/[^/]+\/stop$/ },
  { id: 'pattern:oil_rules_disable', category: 'emergency_stop', path: /^\/api\/oil\/rules\/[0-9a-f-]{36}\/disable$/i },
];

const ROUTE_PATTERN_RISK_QUOTA: readonly HighRiskPolicyEntry[] = [
  { id: 'pattern:l205_quotas', category: 'risk_quota', path: /^\/api\/risk\/l205\/quotas(?:\/|$)/ },
  { id: 'pattern:loss_breaker', category: 'risk_quota', path: /^\/api\/risk\/loss-breaker\/(?:config|release)$/ },
];

const ROUTE_PATTERN_LIVE_START: readonly HighRiskPolicyEntry[] = [
  { id: 'pattern:jobs_adopt_strategy', category: 'live_start', path: /^\/api\/jobs\/[0-9a-f-]{36}\/adopt-strategy$/i },
  { id: 'pattern:oil_rules_update', category: 'live_start', path: /^\/api\/oil\/rules\/[0-9a-f-]{36}\/update$/i },
  { id: 'pattern:oil_rules_live', category: 'live_start', path: /^\/api\/oil\/rules\/[0-9a-f-]{36}\/live$/i },
  { id: 'pattern:oil_rules_start', category: 'live_start', path: /^\/api\/oil\/rules\/[0-9a-f-]{36}\/start$/i },
  { id: 'pattern:oil_rules_enable', category: 'live_start', path: /^\/api\/oil\/rules\/[0-9a-f-]{36}\/enable$/i },
  { id: 'pattern:oil_rules_delete', category: 'live_start', path: /^\/api\/oil\/rules\/[0-9a-f-]{36}\/delete$/i },
  { id: 'pattern:exdiv_events_delete', category: 'live_start', path: /^\/api\/exdiv-arb\/events\/[^/]+\/delete$/ },
  { id: 'pattern:exdiv_auto_rules_delete', category: 'live_start', path: /^\/api\/exdiv-arb\/auto-rules\/[^/]+\/delete$/ },
];

/** 供可执行覆盖审计校验死条目：每一条精确路径和路由绑定模式都必须命中至少一条真实服务端写路由。 */
export const HIGH_RISK_POLICY_ENTRIES: readonly HighRiskPolicyEntry[] = [
  { id: `exact:system_update:${UPDATE_PATH}`, category: 'system_update', path: UPDATE_PATH },
  ...[...EXACT_SECURITY_TOTP_PROTECTED].map(path => ({ id: `exact:security_policy:${path}`, category: 'security_policy', path })),
  ...[...EXACT_SECURITY_POLICY].map(path => ({ id: `exact:security_policy:${path}`, category: 'security_policy', path })),
  ...[...EXACT_ALERT_FALLBACK].map(path => ({ id: `exact:alert_fallback:${path}`, category: 'alert_fallback', path })),
  ...[...EXACT_VAULT_DEPLOY_APPROVE].map(path => ({ id: `exact:vault_deploy_approve:${path}`, category: 'vault_deploy_approve', path })),
  ...[...EXACT_WALLET_CREDENTIAL].map(path => ({ id: `exact:wallet_credential:${path}`, category: 'wallet_credential', path })),
  ...ROUTE_PATTERN_WALLET_CREDENTIAL,
  ...[...EXACT_LEVERAGE].map(path => ({ id: `exact:leverage:${path}`, category: 'leverage', path })),
  ...[...EXACT_FORCE_UNWIND].map(path => ({ id: `exact:force_unwind:${path}`, category: 'force_unwind', path })),
  ...ROUTE_PATTERN_FORCE_UNWIND,
  ...[...EXACT_EMERGENCY_STOP].map(path => ({ id: `exact:emergency_stop:${path}`, category: 'emergency_stop', path })),
  ...ROUTE_PATTERN_EMERGENCY_STOP,
  ...ROUTE_PATTERN_RISK_QUOTA,
  ...[...EXACT_LIVE_START].map(path => ({ id: `exact:live_start:${path}`, category: 'live_start', path })),
  ...ROUTE_PATTERN_LIVE_START,
];

const matchesPatternList = (list: readonly HighRiskPolicyEntry[], path: string): boolean =>
  list.some(entry => entry.path instanceof RegExp && entry.path.test(path));

const HIGH_RISK_RULES: readonly HighRiskRule[] = [
  { ...SYSTEM_UPDATE, match: p => p === UPDATE_PATH },
  {
    id: 'security_policy',
    label: '关闭 2FA 或重置恢复码',
    requireTotpWhen2fa: true,
    match: p => EXACT_SECURITY_TOTP_PROTECTED.has(p),
  },
  {
    id: 'security_policy',
    label: '修改二次校验策略或绑定 2FA',
    match: p => EXACT_SECURITY_POLICY.has(p),
  },
  {
    id: 'alert_fallback',
    label: '修改或移除备用告警通道',
    match: p => EXACT_ALERT_FALLBACK.has(p),
  },
  {
    id: 'vault_deploy_approve',
    label: '金库授权与部署',
    match: p => EXACT_VAULT_DEPLOY_APPROVE.has(p),
  },
  {
    id: 'wallet_credential',
    label: '钱包、私钥或交易所凭据导入与移除',
    match: p => EXACT_WALLET_CREDENTIAL.has(p) || matchesPatternList(ROUTE_PATTERN_WALLET_CREDENTIAL, p),
  },
  {
    id: 'leverage',
    label: '调整杠杆',
    // 保留 /leverage 兜底后缀，防未来新增调杠杆路径漏配。
    match: p => EXACT_LEVERAGE.has(p) || /\/leverage(?:\/|$)/.test(p),
  },
  {
    id: 'force_unwind',
    label: '人工强平 / 平仓减险',
    // 保留通用强平/清仓后缀兜底，防未来新增强平路径漏配。
    match: p => EXACT_FORCE_UNWIND.has(p)
      || matchesPatternList(ROUTE_PATTERN_FORCE_UNWIND, p)
      || /\/(?:force-unwind|force-close|liquidate)(?:\/|$)/.test(p),
  },
  {
    id: 'emergency_stop',
    label: '急停 / 紧急撤单 / 紧急暂停',
    match: p => EXACT_EMERGENCY_STOP.has(p) || matchesPatternList(ROUTE_PATTERN_EMERGENCY_STOP, p),
  },
  {
    id: 'risk_quota',
    label: '修改跨策略账户保证金配额（L205）与当日亏损熔断',
    match: p => matchesPatternList(ROUTE_PATTERN_RISK_QUOTA, p),
  },
  {
    id: 'live_start',
    label: '开实盘 / 确认实盘下单',
    match: p => EXACT_LIVE_START.has(p) || matchesPatternList(ROUTE_PATTERN_LIVE_START, p),
  },
];

export interface HighRiskMatch {
  category: string;
  label: string;
  canonicalPath: string;
  requireTotpWhen2fa: boolean;
}

/** 剥离查询串与锚点、解析点段并将 `/api/trade-requests/v1/write/*` 还原为规范原路径。 */
export function normalizeWritePath(rawPath: string): string {
  const stripped = rawPath.split(/[?#]/, 1)[0] ?? '/';
  let normalized = stripped;
  if (stripped.startsWith('/') && !stripped.startsWith('//') && !stripped.includes('\\')) {
    try {
      normalized = new URL(stripped, 'http://policy.invalid').pathname;
    } catch {
      normalized = stripped;
    }
  }
  return tradeRequestOriginalWritePath(normalized) ?? normalized;
}

/** 识别需要高危二次校验的写操作（对版本化与含点段写入口先还原规范路径，防止绕过）。 */
export function classifyHighRiskWrite(method: string, rawPath: string): HighRiskMatch | null {
  const upper = method.toUpperCase();
  if (upper === 'GET' || upper === 'HEAD' || upper === 'OPTIONS') return null;
  const canonicalPath = normalizeWritePath(rawPath);
  for (const rule of HIGH_RISK_RULES) {
    if (rule.match(canonicalPath)) {
      return {
        category: rule.id,
        label: rule.label,
        canonicalPath,
        requireTotpWhen2fa: Boolean(rule.requireTotpWhen2fa),
      };
    }
  }
  return null;
}

type ClockSample = { wall: number; steady: number };
type Deadline = { issuedAt: number; expiresAt: number; steadyEnd: number };

function deadline(at: ClockSample, ttl: number): Deadline {
  return { issuedAt: at.wall, expiresAt: at.wall + ttl, steadyEnd: at.steady + ttl };
}

function remaining(end: Deadline, at: ClockSample): number {
  return at.wall < end.issuedAt ? 0 : Math.min(end.expiresAt - at.wall, end.steadyEnd - at.steady);
}

interface ActiveStepUpToken extends Deadline {
  scope: StepUpTokenScope;
  sessionId: string;
  method: StepUpMethod;
}

type BrowserProof = { userAgent?: string; proof?: string };

const digestToken = (token: string) => createHash('sha256').update(`stepup:${token}`).digest('hex');

export interface StepUpManagerOptions {
  db: DatabaseSync;
  totp: TotpManager;
  throttle: PersistentLoginThrottle;
  verifyLoginPassword?: (password: string) => Promise<boolean>;
  hasLoginPassword?: () => boolean;
  /** 单向登录密码代次指纹：修改、设置或移除登录密码后立即使持久化授权失效。 */
  passwordEpoch?: () => string;
  now?: () => number;
  monotonicNow?: () => number;
  log?: (line: string) => void;
  ttlMs?: number;
}

export interface StepUpManager extends NonNullable<SecurityHttpBridge['stepUp']> {
  clearVolatile(): void;
  policyChanged(): void;
  beginIssueRead(sessionId: string): () => void;
  status(sessionId: string, browser?: BrowserProof): StepUpStatusView;
  isActive(): boolean;
  setRequireWithout2fa(enabled: boolean): StepUpStatusView;
  issue(input: {
    sessionId: string; ipKey: string; code?: string; password?: string; scope?: StepUpScope;
    tradingMode?: boolean; browser?: StepUpBrowser;
  }): Promise<StepUpIssueReply>;
}

export function createStepUpManager({
  db,
  totp,
  throttle,
  verifyLoginPassword,
  hasLoginPassword = () => Boolean(verifyLoginPassword),
  passwordEpoch,
  now = Date.now,
  monotonicNow = () => performance.now(),
  log = line => process.stderr.write(`${line}\n`),
  ttlMs = STEP_UP_TTL_MS,
}: StepUpManagerOptions): StepUpManager {
  db.exec(`
    CREATE TABLE IF NOT EXISTS security_settings (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL,
      updated_at INTEGER NOT NULL
    );
  `);

  const selectSetting = db.prepare('SELECT value, updated_at FROM security_settings WHERE key = ?');
  const upsertSetting = db.prepare(`
    INSERT INTO security_settings (key, value, updated_at)
    VALUES (?, ?, ?)
    ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = MAX(updated_at + 1, excluded.updated_at)
  `);

  const readPasswordEpoch = passwordEpoch ?? (() => hasLoginPassword() ? 'configured' : 'none');
  const factorEpoch = (): string | null => {
    const factor = totp.authorizationEpoch();
    const setting = selectSetting.get(SETTING_REQUIRE_WITHOUT_2FA);
    if (factor === null || (factor === 'disabled' && setting?.value !== '1')) return null;
    const generation = selectSetting.get(UPDATE_FACTOR_EPOCH)?.value;
    return digestToken(JSON.stringify([factor, generation, setting?.value, setting?.updated_at, readPasswordEpoch()]));
  };

  const boot = { wall: now(), steady: monotonicNow() };
  const tokens = new Map<string, ActiveStepUpToken>();
  const updates = createUpdateGrants(db, boot, factorEpoch, log);
  const tradingGrants = createTradingGrants(db, boot, factorEpoch, log);
  // 撤销同时使尚在异步核验中的请求失效，迟到结果不得重建授权。
  const pending = new Set<{ sessionId: string }>();
  function clearSessionVolatile(sessionId: string): void {
    for (const attempt of pending) if (attempt.sessionId === sessionId) pending.delete(attempt);
    for (const [key, entry] of tokens) if (entry.sessionId === sessionId) tokens.delete(key);
  }
  function revokeTradingSession(sessionId: string): void {
    clearSessionVolatile(sessionId);
    try { tradingGrants.revoke(sessionId); } catch { /* 内存 steadyEnds 已先撤销 */ }
  }
  function revokeSession(sessionId: string): void {
    clearSessionVolatile(sessionId);
    let firstError: unknown = null;
    try { tradingGrants.revoke(sessionId); } catch (error) { firstError = error; }
    try { updates.revoke(sessionId); } catch (error) { firstError ??= error; }
    if (firstError !== null) throw firstError;
  }
  function clearVolatile(): void {
    pending.clear();
    tokens.clear();
  }
  function revokeAll(): void {
    clearVolatile();
    let firstError: unknown = null;
    try { tradingGrants.revokeAll(); } catch (error) { firstError = error; }
    try { updates.revokeAll(); } catch (error) { firstError ??= error; }
    if (firstError !== null) throw firstError;
  }

  let factorRevision = totp.authorizationRevision();
  // 因子或策略已落盘，旧授权的标记已失效。清理失败不能丢失一次性恢复码的响应。
  function policyChanged(): void {
    factorRevision = totp.authorizationRevision();
    try { revokeAll(); }
    catch { log('安全设置已生效，旧持久化二次校验授权已失效，但未能清理安全库中的旧记录'); }
  }
  function syncFactor(): void {
    if (factorRevision !== totp.authorizationRevision()) policyChanged();
  }

  function readRequireWithout2fa(): boolean {
    const row = selectSetting.get(SETTING_REQUIRE_WITHOUT_2FA);
    return row ? String(row.value) === '1' : false;
  }

  function pruneExpired(): ClockSample {
    const at = { wall: now(), steady: monotonicNow() };
    for (const [key, entry] of tokens) {
      if (remaining(entry, at) <= 0) tokens.delete(key);
    }
    return at;
  }

  function checkTradingGrant(sessionId: string, browser?: BrowserProof): { at: ClockSample; remainingMs: number | null } {
    syncFactor();
    const at = pruneExpired();
    if (!browser || !tradingGrants.has(sessionId)) return { at, remainingMs: null };
    if (totp.loadError() !== null || !isActive()) {
      revokeTradingSession(sessionId);
      return { at, remainingMs: null };
    }
    const checked = tradingGrants.check(sessionId, browser.userAgent, browser.proof, at, { revokeOnMismatch: true });
    if (!checked.ok) {
      // 仅在 Cookie/设备失配或策略/校时异常时清空同会话短时令牌与在途验证；自然满 24 小时到期不得误杀同会话 risk/standard 令牌或在途验证。
      if (checked.reason === 'mismatch' || checked.reason === 'revoked') {
        clearSessionVolatile(sessionId);
      }
      return { at, remainingMs: null };
    }
    return { at, remainingMs: checked.remainingMs };
  }

  function availableMethods(requireTotpOnly = false): ('totp' | 'password')[] {
    const list: ('totp' | 'password')[] = [];
    if (totp.isEnabled()) list.push('totp');
    if (!requireTotpOnly && hasLoginPassword()) list.push('password');
    return list;
  }

  function isActive(): boolean {
    return totp.isEnabled() || totp.loadError() !== null || readRequireWithout2fa();
  }

  function latestForSession(sessionId: string): ActiveStepUpToken | null {
    let best: ActiveStepUpToken | null = null;
    for (const entry of tokens.values()) {
      if (entry.sessionId !== sessionId || entry.scope !== 'standard') continue;
      if (!best || entry.expiresAt > best.expiresAt) best = entry;
    }
    return best;
  }

  function status(sessionId: string, browser?: BrowserProof): StepUpStatusView {
    const { remainingMs } = checkTradingGrant(sessionId, browser);
    const latest = latestForSession(sessionId);
    const requireWithout2fa = readRequireWithout2fa();
    return {
      active: totp.isEnabled() || totp.loadError() !== null || requireWithout2fa,
      requireWithout2fa,
      hasPassword: hasLoginPassword(),
      sessionStepUpExpiresAt: latest?.expiresAt ?? null,
      sessionStepUpMethod: latest?.method ?? null,
      tradingMode: remainingMs !== null ? { remainingMs } : null,
      ttlMs,
      highRiskCategories: HIGH_RISK_CATEGORIES,
    };
  }

  const verifyingIps = new Set<string>();

  return {
    status,
    isActive,
    clearVolatile,
    policyChanged,
    beginIssueRead(sessionId) {
      syncFactor();
      const reading = { sessionId };
      pending.add(reading);
      return () => {
        syncFactor();
        if (!pending.delete(reading)) throw new ContractError(403, 'step_up_revoked', '会话或安全设置已变化，请重新验证');
      };
    },

    setRequireWithout2fa(enabled: boolean): StepUpStatusView {
      const totpErr = totp.loadError();
      if (totpErr !== null) {
        throw new ContractError(500, 'totp_file_invalid', `totp.json 状态异常（${totpErr}），暂禁止修改二次校验策略`);
      }
      if (enabled && !totp.isEnabled() && !hasLoginPassword()) {
        throw new ContractError(400, 'step_up_no_factor', '当前未设置登录密码且未开启 2FA，请先设置登录密码或启用 2FA 后再开启高危二次校验');
      }
      upsertSetting.run(SETTING_REQUIRE_WITHOUT_2FA, enabled ? '1' : '0', now());
      policyChanged();
      return status('');
    },

    async issue({ sessionId, ipKey, code, password, scope = 'standard', tradingMode = false, browser }) {
      syncFactor();
      const waitMs = throttle.stepUpWaitMs(ipKey);
      if (waitMs > 0) {
        throw new ContractError(429, 'step_up_locked', `二次校验失败次数过多，请 ${Math.max(1, Math.ceil(waitMs / 1000))} 秒后再试`);
      }

      const totpErr = totp.loadError();
      if (totpErr !== null) {
        throw new ContractError(500, 'totp_file_invalid', `totp.json 状态异常（${totpErr}），请先在服务器核查文件权限或移除损坏文件`);
      }

      const hasCode = typeof code === 'string' && code.trim().length > 0;
      const hasPass = typeof password === 'string' && password.length > 0;
      if (tradingMode && (scope !== 'trade' || !browser?.userAgent || !isActive())) {
        throw new ContractError(400, 'trading_mode_unavailable', '请先启用二次校验并在当前浏览器验证交易模式');
      }
      if (scope === 'update' && (!browser?.userAgent || !browser.setUpdateProof || !isActive())) {
        throw new ContractError(400, 'update_auth_unavailable', '当前会话无法保存系统更新验证');
      }
      if (singleUse(scope) && (!hasCode || !totp.isEnabled())) {
        throw new ContractError(400, 'step_up_totp_required', '本次操作须使用动态验证码或一次性恢复码');
      }
      if (!hasCode && !hasPass) {
        throw new ContractError(400, 'step_up_input', '请提供 6 位 TOTP 验证码 / 恢复码，或当前登录密码');
      }

      if (hasCode && !totp.isEnabled()) {
        throw new ContractError(400, 'totp_not_enabled', '两步验证尚未开启，请改用登录密码进行二次校验');
      }
      if (!hasCode && hasPass && (!verifyLoginPassword || !hasLoginPassword())) {
        throw new ContractError(400, 'step_up_no_password', '当前服务未设置登录密码，请使用 TOTP 验证码或恢复码');
      }
      if (verifyingIps.has(ipKey) || verifyingIps.size >= MAX_CONCURRENT_STEP_UP) {
        throw new ContractError(429, 'step_up_locked', '二次校验正在处理中，请稍后再试');
      }

      verifyingIps.add(ipKey);
      const attempt = { sessionId };
      pending.add(attempt);
      let verifiedMethod: StepUpMethod | null = null;
      try {
        const latestWaitMs = throttle.stepUpWaitMs(ipKey);
        if (latestWaitMs > 0) {
          throw new ContractError(429, 'step_up_locked', `二次校验失败次数过多，请 ${Math.max(1, Math.ceil(latestWaitMs / 1000))} 秒后再试`);
        }
        if (hasCode) {
          const check = await totp.verify(code!);
          if (!check.ok) {
            throttle.stepUpFailed(ipKey);
            const locked = throttle.stepUpWaitMs(ipKey);
            const detail = check.reason === 'replayed'
              ? '该 6 位验证码已使用过，请等待下一周期新验证码'
              : check.reason === 'load_error'
                ? 'totp.json 状态异常，请检查文件权限与内容'
                : 'TOTP 验证码或恢复码无效';
            throw new ContractError(401, 'step_up_failed', locked > 0 ? `${detail}，已锁定 ${Math.ceil(locked / 1000)} 秒` : detail);
          }
          verifiedMethod = check.method;
        } else if (hasPass) {
          const ok = await verifyLoginPassword!(password!);
          if (!ok) {
            throttle.stepUpFailed(ipKey);
            const locked = throttle.stepUpWaitMs(ipKey);
            throw new ContractError(401, 'step_up_failed', locked > 0 ? `登录密码错误，已锁定 ${Math.ceil(locked / 1000)} 秒` : '登录密码错误');
          }
          verifiedMethod = 'password';
        }
        syncFactor();
        if (!pending.has(attempt) || (browser && !browser.isCurrent()) || totp.loadError() !== null) {
          throw new ContractError(403, 'step_up_revoked', '会话或安全设置已变化，请重新验证');
        }
      } finally {
        pending.delete(attempt);
        verifyingIps.delete(ipKey);
      }

      if (!verifiedMethod) {
        throw new ContractError(401, 'step_up_failed', '二次校验失败');
      }

      throttle.stepUpSucceeded(ipKey);
      const at = pruneExpired();
      if (scope === 'update') {
        if (!browser?.setUpdateProof) throw new ContractError(403, 'update_auth_unavailable', '无法保存系统更新验证');
        const proof = updates.issue(sessionId, browser.userAgent, at);
        browser.setUpdateProof(proof, UPDATE_TTL_MS / 1000);
        return { token: '', expiresAt: at.wall + UPDATE_TTL_MS, ttlMs: UPDATE_TTL_MS, method: verifiedMethod };
      }
      if (tradingMode && browser) {
        const proof = tradingGrants.issue(sessionId, browser.userAgent, at);
        browser.setProof(proof, TRADING_MODE_MS / 1000);
        return { token: '', tradingMode: true, expiresAt: at.wall + TRADING_MODE_MS, ttlMs: TRADING_MODE_MS, method: verifiedMethod };
      }
      const mint = (purpose: StepUpTokenScope, duration: number) => {
        const token = `tps_${randomBytes(32).toString('base64url')}`;
        const end = deadline(at, duration);
        if (tokens.size >= MAX_ACTIVE_TOKENS) tokens.delete(tokens.keys().next().value!);
        tokens.set(digestToken(token), { sessionId, scope: purpose, method: verifiedMethod, ...end });
        return { token, expiresAt: end.expiresAt, ttlMs: duration };
      };
      const duration = scope === 'risk' ? RISK_TTL_MS : singleUse(scope) ? Math.min(ttlMs, 60_000) : ttlMs;
      return { ...mint(scope, duration), method: verifiedMethod };
    },

    checkWrite({ method, path, sessionId, token, userAgent, proof, updateProof, controlAction }) {
      const matched = classifyHighRiskWrite(method, path);
      if (!matched) return { ok: true as const };
      const scope = stepUpScope(matched.canonicalPath, controlAction);
      const label = isStrategyConfigPath(matched.canonicalPath, controlAction)
        ? '修改策略参数'
        : matched.canonicalPath === '/api/crossex/control'
          ? scope === 'trade' ? 'CrossEx 任务控制' : 'CrossEx 计划变更或人工处理'
          : matched.label;
      // Fail-closed（D4）：totp.json 存在但损坏/权限过宽/为符号链接时，拒绝放行任何高危写接口（含关闭 2FA）。
      const totpErr = totp.loadError();
      if (totpErr !== null) {
        try { revokeAll(); } catch { /* 内存授权已清空 */ }
        return {
          ok: false as const,
          scope,
          category: matched.category,
          label,
          methods: [] as const,
          message: `高危操作「${label}」已被拒绝：totp.json 状态异常（${totpErr}），请先在服务器核查文件权限或移除损坏文件`,
        };
      }
      if (!isActive()) return { ok: true as const };

      if (scope === 'trade') {
        const { remainingMs } = checkTradingGrant(sessionId, { userAgent, proof });
        if (remainingMs !== null) return { ok: true as const };
      } else {
        syncFactor();
        const at = pruneExpired();
        if (scope === 'update' && method === 'POST' && updates.valid(sessionId, userAgent, updateProof, at)) {
          return { ok: true as const };
        }
      }
      const requireTotpOnly = matched.requireTotpWhen2fa && totp.isEnabled();
      const methods = availableMethods(requireTotpOnly);
      if (scope !== 'update' && typeof token === 'string' && TOKEN_PATTERN.test(token)) {
        const entry = tokens.get(digestToken(token));
        if (entry && entry.sessionId === sessionId && entry.scope === scope) {
          if (!requireTotpOnly || entry.method === 'totp' || entry.method === 'recovery') {
            if (singleUse(scope)) tokens.delete(digestToken(token));
            return { ok: true as const };
          }
          return {
            ok: false as const,
            scope,
            category: matched.category,
            label,
            methods,
            message: `${label}须通过 TOTP 验证码或一次性恢复码完成二次校验`,
          };
        }
      }

      const hint = requireTotpOnly
        ? '请先输入 6 位 TOTP 验证码或一次性恢复码获取二次校验令牌'
        : totp.isEnabled()
          ? '请先输入 6 位 TOTP 验证码或当前登录密码获取二次校验令牌'
          : '请先输入当前登录密码获取二次校验令牌';
      return {
        ok: false as const,
        scope,
        category: matched.category,
        label,
        methods,
        message: `高危操作「${label}」需要二次校验，${hint}`,
      };
    },

    revokeSession,
    revokeAll,
  };
}
