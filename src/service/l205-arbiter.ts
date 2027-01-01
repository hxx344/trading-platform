// 平台级 L205 账户/标的占用锁与跨策略保证金/名义配额仲裁器（docs/l205-arbiter.md）。
// 职责：
// 1) 统一归一化键 (venue, accountKey, symbol)，聚合 7 类执行域（oil/hynix/goldoil、native-spread、
//    apyx、exdiv-arb、crossex、options、fundingbook）的同步只读占用声明；
// 2) 确定性冲突仲裁（checkSymbolConflict / listBusySymbols），严格 fail-closed：任一已注册提供方抛错或处于
//    未知/降级未决态时拒绝放行并发新单，返回脱敏冲突来源与原因；
// 3) 跨策略名义配额仲裁：独立 SQLite（l205-arbiter.sqlite，CREATE TABLE IF NOT EXISTS，WAL +
//    journal_size_limit=4194304，回滚至 v0.307.1 无损），保存策略级/账户级上限（默认未设不拦截）与带 TTL 的
//    短时预留槽位，另按执行器的未结束和持锁任务实时合计在途额度；
// 4) 输出面向 GET /api/risk/l205 的全量脱敏视图，严禁泄露凭据、完整 UID 或明文私钥。
import { createHash, randomUUID } from 'node:crypto';
import { join } from 'node:path';
import type { DatabaseSync, StatementSync } from 'node:sqlite';
import { openManagedSqlite, type ManagedSqlite } from '../core/sqlite-base.ts';
import { ContractError, exactKeys } from '../contracts.ts';
import { redactDiagnostic } from '../redact-diagnostic.ts';

export const L205_ARBITER_DB_FILE = 'l205-arbiter.sqlite';
export const DEFAULT_QUOTA_TTL_MS = 60_000;
export const MAX_QUOTA_TTL_MS = 24 * 3_600_000;
export const MAX_QUOTA_NOTIONAL_USD = 1_000_000_000;
const BUSY_TIMEOUT_MS = 5_000;
const EPSILON_USD = 1e-9;

/** 7 类执行域的规范提供方键。 */
export const L205_DOMAIN_KEYS = [
  'oil',
  'native-spread',
  'apyx',
  'exdiv-arb',
  'crossex',
  'options',
  'fundingbook',
] as const;
export type L205DomainKey = (typeof L205_DOMAIN_KEYS)[number];

/** 合法模块键（含双腿执行子市场 hynix / goldoil）。 */
export const L205_MODULE_KEYS = [
  'oil',
  'hynix',
  'goldoil',
  'native-spread',
  'apyx',
  'exdiv-arb',
  'crossex',
  'options',
  'fundingbook',
] as const;
export type L205ModuleKey = (typeof L205_MODULE_KEYS)[number];

const MODULE_KEY_SET = new Set<string>(L205_MODULE_KEYS);
/** 已下线模块键：读取历史 SQLite 配额行时静默跳过，避免升级后误触 fail-closed，同时保留磁盘原行供回滚。 */
const RETIRED_L205_MODULES = new Set<string>(['cex-wick']);
const VENUE_RE = /^[a-z0-9][a-z0-9-]{0,31}$/;
const KNOWN_ACCOUNT_MODES = new Set([
  'standard',
  'portfolio-margin',
  'unified',
  'cross',
  'isolated',
  'one-way',
]);
const USD_PERP_NORMALIZE_VENUES = new Set([
  'lighter',
  'rh-lighter',
  'hyperliquid',
  'variational',
  'deribit',
]);
const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/;
const HEX_PRIVKEY_RE = /\b0x[0-9a-fA-F]{64}\b|\b[0-9a-fA-F]{64}\b/g;
const EVM_ADDRESS_RE = /\b0x[0-9a-fA-F]{40}\b/g;
const SECRET_KV_RE = /["']?\b(api[_-]?key|api[_-]?secret|secret(?:[_-]?base32)?|totp[_-]?secret|passphrase|private[_-]?key|step[_-]?up[_-]?token|token|authorization|bearer|uid|user[_-]?id)\b["']?\s*[:=]\s*(?:"[^"]*"|'[^']*'|[^\s,，；;}\])]+)/gi;
const BEARER_RE = /\bBearer\s+[^\s,，；;)]+/gi;
const ACCOUNT_KEY_IN_TEXT_RE = /\b([a-z][a-z0-9-]{1,20}):(mainnet|simulated):([A-Za-z0-9_-]{4,64})\b/g;

export type L205ClaimKind = 'lock' | 'rule' | 'position' | 'inflight' | 'order' | 'unknown' | 'degraded';
export type L205ProviderStatus = 'ok' | 'degraded' | 'unknown' | 'error';

export interface L205NormalizedKey {
  readonly venue: string;
  readonly accountKey: string;
  readonly symbol: string;
  readonly key: string;
}

export interface L205Claim {
  /** 可选子模块（如 oil 提供方内的 hynix / goldoil）；缺省沿用提供方 module。 */
  readonly module?: L205ModuleKey;
  /** 可选同域独立子账本标识（如 exdiv-arb 主库与 exdiv-bitget-koru 四腿子库双向互锁，禁止自豁免吞仓）。 */
  readonly subOwner?: string;
  readonly venue: string;
  /** 账户键或 '*'（通配同场所全部账户）。 */
  readonly accountKey: string;
  /** 合约标的或 '*'（通配同账户全部标的）。 */
  readonly symbol: string;
  readonly kind: L205ClaimKind;
  readonly reason: string;
}

export interface L205AffectedAccount {
  readonly venue: string;
  readonly accountKey: string;
}

export interface L205SubProviderStatus {
  readonly subOwner: string;
  readonly status: 'ok' | 'degraded' | 'unknown';
  readonly error?: string | null;
  readonly affectedAccounts?: readonly L205AffectedAccount[];
}

export interface L205ProviderReading {
  readonly status: 'ok' | 'degraded' | 'unknown';
  readonly claims: readonly L205Claim[];
  readonly error?: string | null;
  /**
   * 仅在 status 为 degraded/unknown 时用于收窄影响账户；
   * 省略或为空时按全局 fail-closed 拦截全部账户与标的。
   */
  readonly affectedAccounts?: readonly L205AffectedAccount[];
  /** 可选同域独立子账本健康度（用于在共享对外 module 时防止跨子库自豁免）。 */
  readonly subStatuses?: readonly L205SubProviderStatus[];
}

export interface L205ClaimProvider {
  readonly module: L205DomainKey;
  /** 本提供方一并覆盖的子模块（请求方命中自身覆盖集时不自阻断，如 oil 覆盖 hynix/goldoil）。 */
  readonly coversModules?: readonly L205ModuleKey[];
  /** 可选：本提供方可能涉及的账户范围，用于 L084 平仓路径区分“共享账户异常”与“无关模块故障”。 */
  readonly scopedAccounts?: () => readonly L205AffectedAccount[];
  read(): L205ProviderReading;
}

export interface L205ConflictCheckResult {
  readonly ok: boolean;
  readonly blocked: boolean;
  readonly failClosed: boolean;
  readonly blockerModule: L205DomainKey | null;
  readonly blockerKind: L205ClaimKind | 'error' | null;
  readonly reason: string | null;
}

export interface L205BusySymbolsResult {
  readonly symbols: Map<string, string>;
  readonly failClosed: boolean;
  readonly failClosedReason: string | null;
  readonly blockerModule: L205DomainKey | null;
}

export interface L205ProviderView {
  readonly module: L205DomainKey;
  readonly status: L205ProviderStatus;
  readonly claimCount: number;
  readonly error: string | null;
  readonly affectedAccounts: string[];
}

export interface L205ClaimView {
  readonly module: L205ModuleKey;
  readonly venue: string;
  readonly accountMasked: string;
  readonly accountRef: string;
  readonly symbol: string;
  readonly kind: L205ClaimKind;
  readonly reason: string;
}

export interface L205ConflictView {
  readonly kind: 'overlap' | 'provider_fault' | 'quota_exceeded';
  readonly venue: string;
  readonly accountMasked: string;
  readonly accountRef: string;
  readonly symbol: string;
  readonly modules: L205ModuleKey[];
  readonly reason: string;
}

export type L205QuotaScopeKind = 'module' | 'account' | 'module_account';

export interface L205QuotaView {
  readonly scopeId: string;
  readonly scopeKind: L205QuotaScopeKind;
  readonly module: L205ModuleKey | '*';
  readonly venue: string;
  readonly accountMasked: string;
  readonly accountRef: string;
  readonly maxNotionalUsd: number;
  readonly usedNotionalUsd: number;
  readonly remainingNotionalUsd: number;
  readonly activeReservations: number;
  readonly updatedAt: number;
}

export interface L205SnapshotView {
  readonly updatedAt: number;
  readonly failClosed: boolean;
  readonly storeAvailable: boolean;
  readonly storeError: string | null;
  readonly providers: L205ProviderView[];
  readonly claims: L205ClaimView[];
  readonly conflicts: L205ConflictView[];
  readonly quotas: L205QuotaView[];
  readonly activeReservationCount: number;
}

export interface L205SetQuotaInput {
  readonly module?: L205ModuleKey | '*';
  readonly venue?: string;
  readonly accountKey?: string;
  readonly scopeId?: string;
  readonly maxNotionalUsd: number | null;
}

export interface L205QuotaMutationResult {
  readonly updatedAt: number;
  readonly cleared: boolean;
  readonly quota: L205QuotaView | null;
  readonly quotas: L205QuotaView[];
}

export interface L205ReserveQuotaInput {
  readonly module: L205ModuleKey;
  readonly venue: string;
  readonly accountKey: string;
  readonly symbol: string;
  readonly notionalUsd: number;
  readonly ttlMs?: number;
  readonly reason?: string;
}

export interface L205OrderQuotaLeg {
  readonly venue: string;
  readonly accountKey: string;
  readonly symbol: string;
  readonly notionalUsd: number;
}

export interface L205CheckOrderQuotaInput {
  readonly module: L205ModuleKey;
  /** 计入策略级 module:<module> 上限的名义额；双腿/多腿对冲单传入单边名义额以避免随腿数重复累加。 */
  readonly moduleNotionalUsd?: number;
  readonly legs: readonly L205OrderQuotaLeg[];
  /** 校验时排除已持有的同组预留编号（如重验会话预算或调整预算时避免自重计）。 */
  readonly excludeReservationId?: string;
}

export interface L205ReserveOrderQuotaInput extends L205CheckOrderQuotaInput {
  readonly ttlMs?: number;
  readonly reason?: string;
  /** 在同一 BEGIN IMMEDIATE 事务中原子替换的旧预留编号（替换失败则原预留保持不变）。 */
  readonly replaceReservationId?: string;
}

export type L205QuotaReserveResult =
  | {
      readonly ok: true;
      readonly reservationId: string;
      readonly expiresAt: number;
      readonly remainingNotionalUsd: number | null;
      readonly appliedScopeId: string | null;
    }
  | {
      readonly ok: false;
      readonly code: 'l205_quota_exceeded' | 'l205_store_unavailable' | 'invalid_input';
      readonly scopeId: string | null;
      readonly module: L205ModuleKey | '*';
      readonly accountMasked: string;
      readonly maxNotionalUsd: number | null;
      readonly usedNotionalUsd: number | null;
      readonly requestedNotionalUsd: number;
      readonly remainingNotionalUsd: number | null;
      readonly reason: string;
    };

export type L205QuotaCheckResult =
  | {
      readonly ok: true;
      readonly remainingNotionalUsd: number | null;
      readonly appliedScopeId: string | null;
    }
  | {
      readonly ok: false;
      readonly code: 'l205_quota_exceeded' | 'l205_store_unavailable' | 'invalid_input';
      readonly scopeId: string | null;
      readonly module: L205ModuleKey | '*';
      readonly accountMasked: string;
      readonly maxNotionalUsd: number | null;
      readonly usedNotionalUsd: number | null;
      readonly requestedNotionalUsd: number;
      readonly remainingNotionalUsd: number | null;
      readonly reason: string;
    };

export interface L205ExecutorQuota {
  readonly reservationId?: string | undefined;
  readonly module: L205ModuleKey;
  readonly notionalUsd: number;
  readonly accounts: ReadonlySet<string>;
}

type ExecutorUsage = { count: number; byScope: Map<string, { used: number; count: number }> };

export interface L205ArbiterOptions {
  /** 数据目录（会在其下建 l205-arbiter.sqlite）；与 dbPath 二选一。 */
  readonly dir?: string;
  /** 显式 SQLite 路径（支持 ':memory:'，用于测试）。 */
  readonly dbPath?: string;
  readonly now?: () => number;
  readonly log?: (line: string) => void;
  /** 同步读取执行器库中仍须占额的开仓任务，每次准入重读，包括当前未提交的四腿子任务。 */
  readonly readExecutorQuotas?: () => readonly L205ExecutorQuota[];
}

export function isL205ModuleKey(value: unknown): value is L205ModuleKey {
  return typeof value === 'string' && MODULE_KEY_SET.has(value);
}

export function normalizeL205Venue(raw: string): string {
  const trimmed = raw.trim().toLowerCase();
  if (!trimmed || trimmed === '*') return '*';
  return trimmed;
}

function normalizeRawAccountId(id: string): string {
  const trimmed = id.trim();
  if (!trimmed || trimmed === '*') return '*';
  return /^0x[0-9a-fA-F]+$/.test(trimmed) ? trimmed.toLowerCase() : trimmed;
}

/**
 * 归一化账户键为 `<venue>:<env>:<accountId>` 或 `'*'`：
 * - 自动剥离 Apyx `hedgeAccountKey` 尾部的 `:standard` / `:portfolio-margin` 等模式后缀，
 *   确保 Apyx 与 oil/native-spread/exdiv-arb 在同一 Binance UID 上严格对齐；
 * - 统一小写 venue/env 与 EVM 地址，保留交易所 UID 原语义，不同账户绝不误合并。
 */
export function normalizeL205AccountKey(venue: string, rawAccountKey: string): string {
  const v = normalizeL205Venue(venue);
  const raw = rawAccountKey.trim();
  if (!raw || raw === '*' || raw === `${v}:*`) return '*';
  const rawParts = raw.split(':').map(part => part.trim());
  const parts = rawParts.length === 4 && KNOWN_ACCOUNT_MODES.has(rawParts[3]!.toLowerCase())
    ? rawParts.slice(0, 3)
    : rawParts;
  if (parts.length === 3) {
    const pVenue = normalizeL205Venue(parts[0]!);
    const pEnv = parts[1]!.toLowerCase() || 'mainnet';
    const pId = normalizeRawAccountId(parts[2]!);
    if (pId === '*') return '*';
    return `${pVenue === '*' ? v : pVenue}:${pEnv}:${pId}`;
  }
  if (parts.length === 2) {
    const pVenue = normalizeL205Venue(parts[0]!);
    const pId = normalizeRawAccountId(parts[1]!);
    if (pId === '*') return '*';
    return `${pVenue === '*' ? v : pVenue}:mainnet:${pId}`;
  }
  const id = normalizeRawAccountId(parts[0]!);
  if (id === '*') return '*';
  return v === '*' ? id : `${v}:mainnet:${id}`;
}

/**
 * 归一化合约标的：
 * - 剥离 CrossEx `GATE_FUTURE_` / `BINANCE_FUTURE_` / `OKX_FUTURE_` 前缀；
 * - 保留 HIP-3 带前缀标的（如 `XYZ:NVDA`）与期权合约（如 `BTC-25DEC26-100000-C`），不与永续混淆；
 * - 统一 `BTC_USDT` / `BTC-USDT-SWAP` / `BTC-PERP` / `BTC` 为 `BTCUSDT`，CEX `BTCUSDC` 保持独立。
 */
export function normalizeL205Symbol(rawSymbol: string, venue?: string): string {
  const trimmed = rawSymbol.trim().toUpperCase();
  if (!trimmed) return '';
  if (trimmed === '*') return '*';
  const unprefixed = trimmed.replace(/^(?:GATE|BINANCE|OKX)_FUTURE_/, '');
  if (/^[A-Z0-9-]+:[A-Z0-9.-]+$/.test(unprefixed)) return unprefixed;
  if (/^[A-Z0-9]+-\d{1,2}[A-Z]{3}\d{2}-\d+(?:\.\d+)?-[CP](?:-[A-Z]+)?$/.test(unprefixed)) {
    return unprefixed;
  }
  const noSuffix = unprefixed.replace(/(?:[-_/](?:SWAP|PERP|FUTURE))+$/, '');
  const v = venue ? normalizeL205Venue(venue) : '';
  if ((v === 'binance' || (!v && trimmed.startsWith('BINANCE_FUTURE_'))) && /^1000PEPE(?:[-_/]?USDT)?$/.test(noSuffix)) return 'PEPEUSDT';
  const sepMatch = /^([A-Z0-9]+)[-_/](USDT|USDC|USDG|USD)$/.exec(noSuffix);
  if (sepMatch) {
    const [, base, quote] = sepMatch;
    if (quote === 'USDT') return `${base}USDT`;
    if (quote === 'USD' || (quote === 'USDC' && USD_PERP_NORMALIZE_VENUES.has(v)) || (quote === 'USDG' && v === 'rh-lighter')) {
      return `${base}USDT`;
    }
    return `${base}${quote}`;
  }
  if (/^[A-Z0-9]+$/.test(noSuffix)) {
    if ((noSuffix.endsWith('USDT') || noSuffix.endsWith('USDC') || noSuffix.endsWith('USDG')) && noSuffix.length > 4) {
      if (
        (noSuffix.endsWith('USDC') && USD_PERP_NORMALIZE_VENUES.has(v))
        || (noSuffix.endsWith('USDG') && v === 'rh-lighter')
      ) {
        return `${noSuffix.slice(0, -4)}USDT`;
      }
      return noSuffix;
    }
    return `${noSuffix}USDT`;
  }
  return noSuffix;
}

export function buildL205Key(venue: string, accountKey: string, symbol: string): L205NormalizedKey {
  const v = normalizeL205Venue(venue);
  const a = normalizeL205AccountKey(v, accountKey);
  const s = normalizeL205Symbol(symbol, v);
  return { venue: v, accountKey: a, symbol: s, key: `${v}|${a}|${s}` };
}

export function maskL205AccountId(id: string): string {
  const trimmed = id.trim();
  if (!trimmed || trimmed === '*') return '*';
  if (/^0x[0-9a-fA-F]{12,}$/.test(trimmed)) {
    return `${trimmed.slice(0, 6)}...${trimmed.slice(-4)}`;
  }
  if (trimmed.length <= 4) return '***';
  if (trimmed.length <= 6) return `***${trimmed.slice(-2)}`;
  return `***${trimmed.slice(-4)}`;
}

export function maskL205AccountKey(accountKey: string): string {
  const trimmed = accountKey.trim();
  if (!trimmed || trimmed === '*') return '*';
  const parts = trimmed.split(':');
  if (parts.length >= 3) {
    return `${parts[0]}:${parts[1]}:${maskL205AccountId(parts[2]!)}`;
  }
  if (parts.length === 2) {
    return `${parts[0]}:${maskL205AccountId(parts[1]!)}`;
  }
  return maskL205AccountId(trimmed);
}

const ACCOUNT_REF_CACHE_MAX = 256;
const accountRefCache = new Map<string, string>();

export function accountRefOf(accountKey: string): string {
  const trimmed = accountKey.trim();
  if (!trimmed || trimmed === '*') return '*';
  const cached = accountRefCache.get(trimmed);
  if (cached !== undefined) return cached;
  const ref = `acct-${createHash('sha256').update(`l205:${trimmed}`).digest('hex').slice(0, 12)}`;
  if (accountRefCache.size >= ACCOUNT_REF_CACHE_MAX) accountRefCache.clear();
  accountRefCache.set(trimmed, ref);
  return ref;
}

export function sanitizeL205Reason(input: unknown, maxLen = 240): string {
  const raw = input instanceof Error ? input.message : String(input ?? '');
  const cleaned = redactDiagnostic(raw)
    .replace(HEX_PRIVKEY_RE, '[REDACTED_KEY]')
    .replace(EVM_ADDRESS_RE, addr => `${addr.slice(0, 6)}...${addr.slice(-4)}`)
    .replace(BEARER_RE, 'Bearer [REDACTED]')
    .replace(SECRET_KV_RE, (_m, k: string) => `${k}=[REDACTED]`)
    .replace(ACCOUNT_KEY_IN_TEXT_RE, (_m, venue: string, env: string, id: string) => `${venue}:${env}:${maskL205AccountId(id)}`)
    .replace(CONTROL_CHAR_RE, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return cleaned.length > maxLen ? `${cleaned.slice(0, maxLen)}…` : cleaned;
}

function fmtUsd(value: number): string {
  const rounded = Math.round(value * 100) / 100;
  return rounded.toLocaleString('en-US', { maximumFractionDigits: 2 });
}

function roundUsd(value: number): number {
  return Math.round(value * 100) / 100;
}

function matchesWildcard(a: string, b: string): boolean {
  return a === b || a === '*' || b === '*';
}

function matchesScope(a: { venue: string; accountKey: string; symbol: string }, b: { venue: string; accountKey: string; symbol: string }): boolean {
  return matchesWildcard(a.venue, b.venue)
    && matchesWildcard(a.accountKey, b.accountKey)
    && matchesWildcard(a.symbol, b.symbol);
}

interface QuotaRow {
  scopeKey: string;
  scopeId: string;
  scopeKind: L205QuotaScopeKind;
  moduleKey: L205ModuleKey | '*';
  venue: string;
  accountKey: string;
  maxNotionalUsd: number;
  updatedAt: number;
}

interface NormalizedClaimEntry {
  readonly providerModule: L205DomainKey;
  readonly covers: ReadonlySet<L205ModuleKey>;
  readonly module: L205ModuleKey;
  readonly subOwner?: string;
  readonly venue: string;
  readonly accountKey: string;
  readonly symbol: string;
  readonly kind: L205ClaimKind;
  readonly reason: string;
}

interface NormalizedSubProviderStatus {
  readonly subOwner: string;
  readonly status: 'ok' | 'degraded' | 'unknown';
  readonly error: string | null;
  readonly affectedAccounts: readonly L205AffectedAccount[];
}

interface EvaluatedProvider {
  readonly module: L205DomainKey;
  readonly covers: ReadonlySet<L205ModuleKey>;
  readonly status: L205ProviderStatus;
  readonly error: string | null;
  readonly affectedAccounts: readonly L205AffectedAccount[];
  readonly scopedAccounts: readonly L205AffectedAccount[];
  readonly subStatuses: readonly NormalizedSubProviderStatus[];
  readonly claims: readonly NormalizedClaimEntry[];
}

function rowStr(row: Record<string, unknown>, key: string): string {
  const value = row[key];
  return typeof value === 'string' ? value : '';
}

function rowNum(row: Record<string, unknown>, key: string): number {
  const value = row[key];
  return typeof value === 'number' ? value : Number(value ?? 0);
}

function buildScopeDescriptor(moduleKey: L205ModuleKey | '*', venue: string, accountKey: string): {
  scopeKey: string;
  scopeId: string;
  scopeKind: L205QuotaScopeKind;
  venue: string;
  accountKey: string;
} {
  if (accountKey === '*') {
    if (moduleKey === '*') {
      throw new ContractError(400, 'invalid_scope', '配额范围须指定合法模块键或具体账户');
    }
    return {
      scopeKey: `module:${moduleKey}`,
      scopeId: `module:${moduleKey}`,
      scopeKind: 'module',
      venue: '*',
      accountKey: '*',
    };
  }
  const ref = accountRefOf(accountKey);
  if (moduleKey === '*') {
    return {
      scopeKey: `account:${accountKey}`,
      scopeId: `account:${ref}`,
      scopeKind: 'account',
      venue,
      accountKey,
    };
  }
  return {
    scopeKey: `module_account:${moduleKey}:${accountKey}`,
    scopeId: `module_account:${moduleKey}:${ref}`,
    scopeKind: 'module_account',
    venue,
    accountKey,
  };
}

function decodeQuotaRow(row: Record<string, unknown>): QuotaRow {
  const rawModule = rowStr(row, 'module_key');
  if (rawModule !== '*' && !isL205ModuleKey(rawModule)) {
    throw new Error(`配额记录包含非法模块键（fail-closed）`);
  }
  const moduleKey: L205ModuleKey | '*' = rawModule;
  const rawKind = rowStr(row, 'scope_kind');
  if (rawKind !== 'module' && rawKind !== 'account' && rawKind !== 'module_account') {
    throw new Error(`配额记录包含非法作用域类型（fail-closed）`);
  }
  const scopeKind: L205QuotaScopeKind = rawKind;
  const maxNotionalUsd = rowNum(row, 'max_notional_usd');
  if (!Number.isFinite(maxNotionalUsd) || maxNotionalUsd <= 0) {
    throw new Error(`配额记录包含非法金额上限（fail-closed）`);
  }
  return {
    scopeKey: rowStr(row, 'scope_key'),
    scopeId: rowStr(row, 'scope_id'),
    scopeKind,
    moduleKey,
    venue: rowStr(row, 'venue'),
    accountKey: rowStr(row, 'account_key'),
    maxNotionalUsd,
    updatedAt: rowNum(row, 'updated_at'),
  };
}

interface QuotaStoreStatements {
  purgeExpired: StatementSync;
  upsertQuota: StatementSync;
  deleteQuotaByKey: StatementSync;
  deleteQuotaById: StatementSync;
  getQuotaByKey: StatementSync;
  getQuotaById: StatementSync;
  listQuotas: StatementSync;
  insertReservation: StatementSync;
  deleteReservation: StatementSync;
  extendReservation: StatementSync;
  sumByModule: StatementSync;
  sumByAccount: StatementSync;
  sumByModuleAccount: StatementSync;
  sumByModuleExcl: StatementSync;
  sumByAccountExcl: StatementSync;
  sumByModuleAccountExcl: StatementSync;
  countActiveReservations: StatementSync;
  liveCrossExGroup: StatementSync;
}

export class L205Arbiter {
  private readonly now: () => number;
  private readonly log: (line: string) => void;
  private readonly readExecutorQuotas: L205ArbiterOptions['readExecutorQuotas'];
  private readonly providers = new Map<L205DomainKey, L205ClaimProvider>();
  private managed: ManagedSqlite | null = null;
  private db: DatabaseSync | null = null;
  private stmts: QuotaStoreStatements | null = null;
  private storeError: string | null = null;
  private closed = false;

  constructor(options: L205ArbiterOptions = {}) {
    this.now = options.now ?? Date.now;
    this.log = options.log ?? (() => undefined);
    this.readExecutorQuotas = options.readExecutorQuotas;
    const filePath = options.dbPath ?? (options.dir ? join(options.dir, L205_ARBITER_DB_FILE) : ':memory:');
    let managed: ManagedSqlite | null = null;
    try {
      managed = openManagedSqlite(filePath, {
        busyTimeoutMs: BUSY_TIMEOUT_MS,
        cacheSize: -256,
        initSql: `
          CREATE TABLE IF NOT EXISTS l205_quotas (
            scope_key TEXT PRIMARY KEY,
            scope_id TEXT NOT NULL UNIQUE,
            scope_kind TEXT NOT NULL,
            module_key TEXT NOT NULL,
            venue TEXT NOT NULL,
            account_key TEXT NOT NULL,
            max_notional_usd REAL NOT NULL,
            updated_at INTEGER NOT NULL
          );
          CREATE TABLE IF NOT EXISTS l205_reservations (
            reservation_id TEXT PRIMARY KEY,
            group_id TEXT NOT NULL DEFAULT '',
            scope_key TEXT NOT NULL,
            module_key TEXT NOT NULL,
            venue TEXT NOT NULL,
            account_key TEXT NOT NULL,
            symbol TEXT NOT NULL,
            notional_usd REAL NOT NULL,
            module_notional_usd REAL NOT NULL DEFAULT 0,
            created_at INTEGER NOT NULL,
            expires_at INTEGER NOT NULL,
            reason TEXT NOT NULL DEFAULT ''
          );
          CREATE INDEX IF NOT EXISTS l205_reservations_module ON l205_reservations(module_key, expires_at);
          CREATE INDEX IF NOT EXISTS l205_reservations_account ON l205_reservations(account_key, expires_at);
          CREATE INDEX IF NOT EXISTS l205_reservations_expires ON l205_reservations(expires_at);
        `,
      });
      const db = managed.db;
      // 兼容升级已存在旧表结构（补充 group_id 与 module_notional_usd，幂等无损）
      const addedCols = managed.ensureColumns('l205_reservations', [
        { name: 'group_id', definition: "TEXT NOT NULL DEFAULT ''" },
        { name: 'module_notional_usd', definition: 'REAL NOT NULL DEFAULT 0' },
      ]);
      if (addedCols.includes('group_id')) {
        db.exec("UPDATE l205_reservations SET group_id = reservation_id WHERE group_id = ''");
      }
      if (addedCols.includes('module_notional_usd')) {
        db.exec('UPDATE l205_reservations SET module_notional_usd = notional_usd WHERE module_notional_usd = 0');
      }
      db.exec('CREATE INDEX IF NOT EXISTS l205_reservations_group ON l205_reservations(group_id)');
      // 旧版执行器确认组没有任务号，只能按旧接线的固定模块与备注识别。原行留给 TTL 回收。
      const reservations = this.readExecutorQuotas
        ? `(SELECT * FROM l205_reservations WHERE NOT (
            module_key IN ('oil', 'hynix', 'goldoil', 'native-spread') AND reason = module_key || ' confirm'
          ))`
        : 'l205_reservations';
      this.managed = managed;
      this.db = db;
      this.stmts = {
        purgeExpired: db.prepare('DELETE FROM l205_reservations WHERE expires_at <= ?'),
        upsertQuota: db.prepare(`
          INSERT INTO l205_quotas (scope_key, scope_id, scope_kind, module_key, venue, account_key, max_notional_usd, updated_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(scope_key) DO UPDATE SET
            max_notional_usd = excluded.max_notional_usd,
            updated_at = excluded.updated_at
        `),
        deleteQuotaByKey: db.prepare('DELETE FROM l205_quotas WHERE scope_key = ?'),
        deleteQuotaById: db.prepare('DELETE FROM l205_quotas WHERE scope_id = ?'),
        getQuotaByKey: db.prepare('SELECT scope_key, scope_id, scope_kind, module_key, venue, account_key, max_notional_usd, updated_at FROM l205_quotas WHERE scope_key = ?'),
        getQuotaById: db.prepare('SELECT scope_key, scope_id, scope_kind, module_key, venue, account_key, max_notional_usd, updated_at FROM l205_quotas WHERE scope_id = ?'),
        listQuotas: db.prepare('SELECT scope_key, scope_id, scope_kind, module_key, venue, account_key, max_notional_usd, updated_at FROM l205_quotas ORDER BY scope_kind, module_key, scope_id'),
        insertReservation: db.prepare(`
          INSERT INTO l205_reservations (reservation_id, group_id, scope_key, module_key, venue, account_key, symbol, notional_usd, module_notional_usd, created_at, expires_at, reason)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `),
        deleteReservation: db.prepare('DELETE FROM l205_reservations WHERE reservation_id = ? OR group_id = ?'),
        extendReservation: db.prepare('UPDATE l205_reservations SET expires_at = ? WHERE (reservation_id = ? OR group_id = ?) AND expires_at > ?'),
        sumByModule: db.prepare(`SELECT COALESCE(SUM(module_notional_usd), 0) AS total, COUNT(DISTINCT group_id) AS cnt FROM ${reservations} WHERE module_key = ? AND expires_at > ?`),
        sumByAccount: db.prepare(`SELECT COALESCE(SUM(notional_usd), 0) AS total, COUNT(DISTINCT group_id) AS cnt FROM ${reservations} WHERE account_key = ? AND expires_at > ?`),
        sumByModuleAccount: db.prepare(`SELECT COALESCE(SUM(notional_usd), 0) AS total, COUNT(DISTINCT group_id) AS cnt FROM ${reservations} WHERE module_key = ? AND account_key = ? AND expires_at > ?`),
        sumByModuleExcl: db.prepare(`SELECT COALESCE(SUM(module_notional_usd), 0) AS total, COUNT(DISTINCT group_id) AS cnt FROM ${reservations} WHERE module_key = ? AND expires_at > ? AND group_id != ? AND reservation_id != ?`),
        sumByAccountExcl: db.prepare(`SELECT COALESCE(SUM(notional_usd), 0) AS total, COUNT(DISTINCT group_id) AS cnt FROM ${reservations} WHERE account_key = ? AND expires_at > ? AND group_id != ? AND reservation_id != ?`),
        sumByModuleAccountExcl: db.prepare(`SELECT COALESCE(SUM(notional_usd), 0) AS total, COUNT(DISTINCT group_id) AS cnt FROM ${reservations} WHERE module_key = ? AND account_key = ? AND expires_at > ? AND group_id != ? AND reservation_id != ?`),
        countActiveReservations: db.prepare(`SELECT COUNT(DISTINCT group_id) AS cnt FROM ${reservations} WHERE expires_at > ?`),
        liveCrossExGroup: db.prepare("SELECT 1 FROM l205_reservations WHERE module_key = 'crossex' AND group_id = ? AND expires_at > ? LIMIT 1"),
      };
    } catch (error) {
      managed?.close();
      this.managed = null;
      this.db = null;
      this.stmts = null;
      this.storeError = sanitizeL205Reason(error);
      this.log(`l205-arbiter: 无法打开 ${L205_ARBITER_DB_FILE}（配额仲裁进入 fail-closed）：${this.storeError}`);
    }
  }

  registerProvider(provider: L205ClaimProvider): () => void {
    this.providers.set(provider.module, provider);
    return () => {
      if (this.providers.get(provider.module) === provider) {
        this.providers.delete(provider.module);
      }
    };
  }

  registeredModules(): L205DomainKey[] {
    return [...this.providers.keys()];
  }

  private readScopedAccounts(provider: L205ClaimProvider): L205AffectedAccount[] {
    if (!provider.scopedAccounts) return [];
    try {
      return (provider.scopedAccounts() ?? []).map(item => {
        const v = normalizeL205Venue(item.venue);
        const a = normalizeL205AccountKey(v, item.accountKey);
        return { venue: v, accountKey: a };
      });
    } catch {
      return [];
    }
  }

  private evaluateProviders(includeScopedAccounts = true): EvaluatedProvider[] {
    const evaluated: EvaluatedProvider[] = [];
    for (const provider of this.providers.values()) {
      const covers = new Set<L205ModuleKey>([provider.module, ...(provider.coversModules ?? [])]);
      const scopedAccounts = includeScopedAccounts ? this.readScopedAccounts(provider) : [];
      try {
        const reading = provider.read();
        if (!reading || (reading.status !== 'ok' && reading.status !== 'degraded' && reading.status !== 'unknown') || !Array.isArray(reading.claims)) {
          evaluated.push({
            module: provider.module,
            covers,
            status: 'error',
            error: `L205 提供方 ${provider.module} 返回结构无效（fail-closed）`,
            affectedAccounts: [],
            scopedAccounts,
            subStatuses: [],
            claims: [],
          });
          continue;
        }
        const affectedAccounts: L205AffectedAccount[] = (reading.affectedAccounts ?? []).map(item => {
          const v = normalizeL205Venue(item.venue);
          const a = normalizeL205AccountKey(v, item.accountKey);
          return { venue: v, accountKey: a };
        });
        const subStatuses: NormalizedSubProviderStatus[] = (reading.subStatuses ?? []).map(sub => ({
          subOwner: sub.subOwner,
          status: sub.status,
          error: sub.error ? sanitizeL205Reason(sub.error) : null,
          affectedAccounts: (sub.affectedAccounts ?? []).map(item => {
            const v = normalizeL205Venue(item.venue);
            const a = normalizeL205AccountKey(v, item.accountKey);
            return { venue: v, accountKey: a };
          }),
        }));
        const claims: NormalizedClaimEntry[] = [];
        for (const raw of reading.claims) {
          const v = normalizeL205Venue(raw.venue);
          const a = normalizeL205AccountKey(v, raw.accountKey);
          const s = normalizeL205Symbol(raw.symbol, v);
          if (!s) {
            // 畸形空标的不静默放行，按同账户通配 fail-closed
            claims.push({
              providerModule: provider.module,
              covers,
              module: raw.module && isL205ModuleKey(raw.module) ? raw.module : provider.module,
              ...(raw.subOwner ? { subOwner: raw.subOwner } : {}),
              venue: v,
              accountKey: a,
              symbol: '*',
              kind: 'unknown',
              reason: `L205 提供方 ${provider.module} 声明了空标的（fail-closed）`,
            });
            continue;
          }
          claims.push({
            providerModule: provider.module,
            covers,
            module: raw.module && isL205ModuleKey(raw.module) ? raw.module : provider.module,
            ...(raw.subOwner ? { subOwner: raw.subOwner } : {}),
            venue: v,
            accountKey: a,
            symbol: s,
            kind: raw.kind,
            reason: sanitizeL205Reason(raw.reason || `${provider.module} 占用 ${s}`),
          });
        }
        evaluated.push({
          module: provider.module,
          covers,
          status: reading.status,
          error: reading.error ? sanitizeL205Reason(reading.error) : null,
          affectedAccounts,
          scopedAccounts,
          subStatuses,
          claims,
        });
      } catch (cause) {
        evaluated.push({
          module: provider.module,
          covers,
          status: 'error',
          error: `L205 提供方 ${provider.module} 读取失败（fail-closed）：${sanitizeL205Reason(cause)}`,
          affectedAccounts: [],
          scopedAccounts,
          subStatuses: [],
          claims: [],
        });
      }
    }
    return evaluated;
  }

  private providerAffectsTarget(
    provider: EvaluatedProvider,
    venue: string,
    accountKey: string,
    action: 'open' | 'close' = 'open',
  ): boolean {
    if (provider.status === 'ok') return false;
    if (action === 'close') {
      // L084：平仓减险仅在故障提供方明确共享同一目标账户时拦截，绝不被无关模块的全局故障阻断
      const scopes = provider.affectedAccounts.length > 0
        ? provider.affectedAccounts
        : provider.scopedAccounts;
      return scopes.some(scope =>
        (scope.venue !== '*' || scope.accountKey !== '*')
        && matchesWildcard(scope.venue, venue)
        && matchesWildcard(scope.accountKey, accountKey),
      );
    }
    if (provider.status === 'error') return true;
    if (provider.affectedAccounts.length === 0) return true;
    return provider.affectedAccounts.some(scope =>
      matchesWildcard(scope.venue, venue) && matchesWildcard(scope.accountKey, accountKey),
    );
  }

  private subStatusAffectsTarget(
    sub: NormalizedSubProviderStatus,
    scopedFallback: readonly L205AffectedAccount[],
    venue: string,
    accountKey: string,
    action: 'open' | 'close' = 'open',
  ): boolean {
    if (sub.status === 'ok') return false;
    if (action === 'close') {
      const scopes = sub.affectedAccounts.length > 0 ? sub.affectedAccounts : scopedFallback;
      return scopes.some(scope =>
        (scope.venue !== '*' || scope.accountKey !== '*')
        && matchesWildcard(scope.venue, venue)
        && matchesWildcard(scope.accountKey, accountKey),
      );
    }
    if (sub.affectedAccounts.length === 0) return true;
    return sub.affectedAccounts.some(scope =>
      matchesWildcard(scope.venue, venue) && matchesWildcard(scope.accountKey, accountKey),
    );
  }

  /**
   * 确定性标的冲突仲裁（fail-closed）：
   * - 开仓（默认）：任一其他已注册提供方读取抛错，或对目标账户处于 degraded/unknown 态时直接拒单；
   * - 平仓（action='close'，L084）：仍拦截同账户实际占标与明确共享该账户的异常提供方，但不被无关模块的全局故障阻断；
   * - 任一其他提供方（或同域异 `subOwner` 子账本）在归一化键 `(venue, accountKey, symbol)`（含通配 `'*'`）存在占用时直接拒单。
   */
  checkSymbolConflict(
    requesterModule: L205ModuleKey,
    venue: string,
    accountKey: string,
    symbol: string,
    options?: { action?: 'open' | 'close'; subOwner?: string },
  ): L205ConflictCheckResult {
    const action = options?.action ?? 'open';
    const subOwner = options?.subOwner;
    const req = buildL205Key(venue, accountKey, symbol);
    if (!req.symbol) {
      return {
        ok: false,
        blocked: true,
        failClosed: true,
        blockerModule: null,
        blockerKind: 'error',
        reason: 'L205 冲突检查缺少有效合约标的（fail-closed）',
      };
    }
    const evaluated = this.evaluateProviders();
    // 先查故障 / 未知态（fail-closed 优先级最高）
    for (const provider of evaluated) {
      if (provider.covers.has(requesterModule)) {
        if (!subOwner) continue;
        if (provider.status === 'error') {
          return {
            ok: false,
            blocked: true,
            failClosed: true,
            blockerModule: provider.module,
            blockerKind: 'error',
            reason: provider.error ?? `L205 安全阻断：${provider.module} 处于 error 状态（fail-closed）`,
          };
        }
        for (const sub of provider.subStatuses) {
          if (sub.subOwner === subOwner) continue;
          if (this.subStatusAffectsTarget(sub, provider.scopedAccounts, req.venue, req.accountKey, action)) {
            return {
              ok: false,
              blocked: true,
              failClosed: true,
              blockerModule: provider.module,
              blockerKind: sub.status === 'degraded' ? 'degraded' : 'unknown',
              reason: sub.error ?? `L205 安全阻断：${provider.module} 子账本处于 ${sub.status} 状态（fail-closed）`,
            };
          }
        }
        continue;
      }
      if (this.providerAffectsTarget(provider, req.venue, req.accountKey, action)) {
        const kind: L205ClaimKind | 'error' = provider.status === 'degraded'
          ? 'degraded'
          : provider.status === 'unknown'
            ? 'unknown'
            : 'error';
        return {
          ok: false,
          blocked: true,
          failClosed: true,
          blockerModule: provider.module,
          blockerKind: kind,
          reason: provider.error ?? `L205 安全阻断：${provider.module} 处于 ${provider.status} 状态（fail-closed）`,
        };
      }
    }
    // 再查精确及通配占用声明（平仓路径对无具体账户定位的全局通配降级声明不误杀，仍严查具体占标）
    for (const provider of evaluated) {
      const sameProvider = provider.covers.has(requesterModule);
      if (sameProvider && !subOwner) continue;
      for (const claim of provider.claims) {
        if (sameProvider && (!claim.subOwner || claim.subOwner === subOwner)) continue;
        if (action === 'close' && claim.venue === '*' && claim.accountKey === '*' && claim.symbol === '*') {
          continue;
        }
        if (matchesScope(claim, req)) {
          const isUnknown = claim.kind === 'unknown' || claim.kind === 'degraded';
          return {
            ok: false,
            blocked: true,
            failClosed: isUnknown,
            blockerModule: provider.module,
            blockerKind: claim.kind,
            reason: claim.reason,
          };
        }
      }
    }
    return {
      ok: true,
      blocked: false,
      failClosed: false,
      blockerModule: null,
      blockerKind: null,
      reason: null,
    };
  }

  /**
   * 列出对指定请求方、场所（及可选账户）存在外部占用的全部标的。
   * 任一相关提供方异常或未知时返回 `failClosed: true` 与原因。
   */
  listBusySymbols(
    requesterModule: L205ModuleKey,
    venue: string,
    accountKey?: string,
  ): L205BusySymbolsResult {
    const reqVenue = normalizeL205Venue(venue);
    const reqAcc = accountKey === undefined ? '*' : normalizeL205AccountKey(reqVenue, accountKey);
    const symbols = new Map<string, string>();
    const evaluated = this.evaluateProviders();

    for (const provider of evaluated) {
      if (provider.covers.has(requesterModule)) continue;
      if (this.providerAffectsTarget(provider, reqVenue, reqAcc)) {
        return {
          symbols,
          failClosed: true,
          failClosedReason: provider.error ?? `L205 安全阻断：${provider.module} 处于 ${provider.status} 状态（fail-closed）`,
          blockerModule: provider.module,
        };
      }
    }
    for (const provider of evaluated) {
      if (provider.covers.has(requesterModule)) continue;
      for (const claim of provider.claims) {
        if (!matchesWildcard(claim.venue, reqVenue) || !matchesWildcard(claim.accountKey, reqAcc)) continue;
        if (claim.symbol === '*') {
          return {
            symbols,
            failClosed: true,
            failClosedReason: claim.reason,
            blockerModule: provider.module,
          };
        }
        if (!symbols.has(claim.symbol)) {
          symbols.set(claim.symbol, claim.reason);
        }
      }
    }
    return {
      symbols,
      failClosed: false,
      failClosedReason: null,
      blockerModule: null,
    };
  }

  private requireStore(): { managed: ManagedSqlite; db: DatabaseSync; stmts: QuotaStoreStatements } {
    if (this.closed || !this.managed || !this.db || !this.stmts) {
      throw new ContractError(
        503,
        'l205_store_unavailable',
        `L205 配额库不可用（fail-closed）：${this.storeError ?? '已关闭'}`,
      );
    }
    return { managed: this.managed, db: this.db, stmts: this.stmts };
  }

  private executorUsage(at = this.now()): ExecutorUsage {
    const byScope: ExecutorUsage['byScope'] = new Map();
    const jobs = this.readExecutorQuotas?.() ?? [];
    let count = 0;
    for (const job of jobs) {
      // CrossEx 先取短期预留再落原单。按同一时点去重，超时或重启仍由未决账本占额。
      if (job.module === 'crossex' && job.reservationId && this.stmts?.liveCrossExGroup.get(job.reservationId, at)) continue;
      count++;
      const add = (scope: string) => {
        const usage = byScope.get(scope) ?? { used: 0, count: 0 };
        usage.used += job.notionalUsd;
        usage.count++;
        byScope.set(scope, usage);
      };
      add(`module:${job.module}`);
      for (const account of job.accounts) {
        add(`account:${account}`);
        add(`module_account:${job.module}:${account}`);
      }
    }
    return { count, byScope };
  }

  private readScopeUsage(
    stmts: QuotaStoreStatements,
    quota: QuotaRow,
    at: number,
    jobs: ExecutorUsage,
    excludeReservationId?: string,
  ): { used: number; count: number } {
    let raw: Record<string, unknown> | undefined;
    if (excludeReservationId) {
      if (quota.scopeKind === 'module') {
        raw = stmts.sumByModuleExcl.get(quota.moduleKey, at, excludeReservationId, excludeReservationId) as Record<string, unknown> | undefined;
      } else if (quota.scopeKind === 'account') {
        raw = stmts.sumByAccountExcl.get(quota.accountKey, at, excludeReservationId, excludeReservationId) as Record<string, unknown> | undefined;
      } else {
        raw = stmts.sumByModuleAccountExcl.get(quota.moduleKey, quota.accountKey, at, excludeReservationId, excludeReservationId) as Record<string, unknown> | undefined;
      }
    } else if (quota.scopeKind === 'module') {
      raw = stmts.sumByModule.get(quota.moduleKey, at) as Record<string, unknown> | undefined;
    } else if (quota.scopeKind === 'account') {
      raw = stmts.sumByAccount.get(quota.accountKey, at) as Record<string, unknown> | undefined;
    } else {
      raw = stmts.sumByModuleAccount.get(quota.moduleKey, quota.accountKey, at) as Record<string, unknown> | undefined;
    }
    // 短时预留的替换或排除不得扣除执行器任务。按原值比较上限，只有展示值取整到美分。
    const active = jobs.byScope.get(quota.scopeKey);
    return {
      used: (raw ? Math.max(0, rowNum(raw, 'total')) : 0) + (active?.used ?? 0),
      count: (raw ? Math.max(0, Math.trunc(rowNum(raw, 'cnt'))) : 0) + (active?.count ?? 0),
    };
  }

  private toQuotaView(stmts: QuotaStoreStatements, quota: QuotaRow, at: number, jobs: ExecutorUsage, zeroUsage = false): L205QuotaView {
    const { used, count } = zeroUsage ? { used: 0, count: 0 } : this.readScopeUsage(stmts, quota, at, jobs);
    return {
      scopeId: quota.scopeId,
      scopeKind: quota.scopeKind,
      module: quota.moduleKey,
      venue: quota.venue,
      accountMasked: maskL205AccountKey(quota.accountKey),
      accountRef: accountRefOf(quota.accountKey),
      maxNotionalUsd: roundUsd(quota.maxNotionalUsd),
      usedNotionalUsd: roundUsd(used),
      remainingNotionalUsd: roundUsd(Math.max(0, quota.maxNotionalUsd - used)),
      activeReservations: count,
      updatedAt: quota.updatedAt,
    };
  }

  private applicableCaps(stmts: QuotaStoreStatements, module: L205ModuleKey, accountKey: string): QuotaRow[] {
    const keys: string[] = [`module:${module}`];
    if (accountKey !== '*') {
      keys.push(`account:${accountKey}`, `module_account:${module}:${accountKey}`);
    }
    const caps: QuotaRow[] = [];
    for (const scopeKey of keys) {
      const row = stmts.getQuotaByKey.get(scopeKey) as Record<string, unknown> | undefined;
      if (row) caps.push(decodeQuotaRow(row));
    }
    return caps;
  }

  private checkCapsForOrderInCurrentTxn(
    stmts: QuotaStoreStatements,
    module: L205ModuleKey,
    moduleNotionalUsd: number,
    legs: readonly { venue: string; accountKey: string; symbol: string; notionalUsd: number }[],
    at: number,
    excludeReservationId?: string,
  ):
    | { ok: true; remainingNotionalUsd: number | null; appliedScopeId: string | null }
    | {
        ok: false;
        scopeId: string;
        module: L205ModuleKey | '*';
        accountMasked: string;
        maxNotionalUsd: number;
        usedNotionalUsd: number;
        requestedNotionalUsd: number;
        remainingNotionalUsd: number;
        reason: string;
      } {
    let tightestRemaining: number | null = null;
    let tightestScopeId: string | null = null;
    const jobs = this.executorUsage(at);
    const checkOneCap = (cap: QuotaRow, requestedUsd: number) => {
      const { used } = this.readScopeUsage(stmts, cap, at, jobs, excludeReservationId);
      const remaining = Math.max(0, cap.maxNotionalUsd - used);
      if (used + requestedUsd > cap.maxNotionalUsd + EPSILON_USD) {
        const maskedAcc = maskL205AccountKey(cap.accountKey);
        const scopeLabel = cap.scopeKind === 'module'
          ? `策略 ${cap.moduleKey}`
          : cap.scopeKind === 'account'
            ? `账户 ${maskedAcc}`
            : `策略 ${cap.moduleKey} @ ${maskedAcc}`;
        return {
          ok: false as const,
          scopeId: cap.scopeId,
          module: cap.moduleKey,
          accountMasked: maskedAcc,
          maxNotionalUsd: roundUsd(cap.maxNotionalUsd),
          usedNotionalUsd: roundUsd(used),
          requestedNotionalUsd: roundUsd(requestedUsd),
          remainingNotionalUsd: roundUsd(remaining),
          reason: `L205 名义配额不足（${scopeLabel}）：上限 $${fmtUsd(cap.maxNotionalUsd)}，已占用 $${fmtUsd(used)}，剩余 $${fmtUsd(remaining)}，本次申请 $${fmtUsd(requestedUsd)}`,
        };
      }
      const remainingAfter = Math.max(0, cap.maxNotionalUsd - used - requestedUsd);
      if (tightestRemaining === null || remainingAfter < tightestRemaining) {
        tightestRemaining = roundUsd(remainingAfter);
        tightestScopeId = cap.scopeId;
      }
      return null;
    };

    // 1) 策略级上限只按单笔策略名义额计一次（双腿/四腿对冲不再按腿数倍增）
    const modRow = stmts.getQuotaByKey.get(`module:${module}`) as Record<string, unknown> | undefined;
    if (modRow) {
      const failure = checkOneCap(decodeQuotaRow(modRow), moduleNotionalUsd);
      if (failure) return failure;
    }

    // 2) 各账户级与「策略 + 账户」级上限按每个唯一账户的实际挂腿名义额合计校验
    const byAccount = new Map<string, number>();
    for (const leg of legs) {
      if (leg.accountKey === '*') continue;
      byAccount.set(leg.accountKey, (byAccount.get(leg.accountKey) ?? 0) + leg.notionalUsd);
    }
    for (const [acc, accNotional] of byAccount) {
      for (const scopeKey of [`account:${acc}`, `module_account:${module}:${acc}`]) {
        const row = stmts.getQuotaByKey.get(scopeKey) as Record<string, unknown> | undefined;
        if (!row) continue;
        const failure = checkOneCap(decodeQuotaRow(row), accNotional);
        if (failure) return failure;
      }
    }

    return {
      ok: true,
      remainingNotionalUsd: tightestRemaining,
      appliedScopeId: tightestScopeId,
    };
  }

  /** 只读检查配额库是否可用（fail-closed：用于无明确名义额但需拦截坏库的入口）。 */
  checkStoreHealth(): { ok: true } | { ok: false; code: 'l205_store_unavailable'; reason: string } {
    if (this.closed || !this.db || !this.stmts) {
      return {
        ok: false,
        code: 'l205_store_unavailable',
        reason: `L205 配额库不可用（fail-closed）：${this.storeError ?? '已关闭'}`,
      };
    }
    try {
      this.stmts.countActiveReservations.get(this.now());
      this.executorUsage();
      return { ok: true };
    } catch (error) {
      return {
        ok: false,
        code: 'l205_store_unavailable',
        reason: `L205 配额读取失败（fail-closed）：${sanitizeL205Reason(error)}`,
      };
    }
  }

  /** 只读检查单腿名义配额（不扣减预留槽位，适合预览阶段）。 */
  checkQuotaAvailable(input: {
    module: L205ModuleKey;
    venue: string;
    accountKey: string;
    notionalUsd: number;
    excludeReservationId?: string;
  }): L205QuotaCheckResult {
    return this.checkOrderQuota({
      module: input.module,
      moduleNotionalUsd: input.notionalUsd,
      legs: [{ venue: input.venue, accountKey: input.accountKey, symbol: '*', notionalUsd: input.notionalUsd }],
      ...(input.excludeReservationId ? { excludeReservationId: input.excludeReservationId } : {}),
    });
  }

  /**
   * 订单级（单腿或多腿）配额只读检查：
   * - `module:<module>` 按 `moduleNotionalUsd` 计一次（双腿对冲传单边名义额，绝不 2× 双扣）；
   * - `account:<acc>` 与 `module_account:<module>:<acc>` 按每账户实际腿名义额合计校验。
   */
  checkOrderQuota(input: L205CheckOrderQuotaInput): L205QuotaCheckResult {
    if (!isL205ModuleKey(input.module)) {
      return {
        ok: false,
        code: 'invalid_input',
        scopeId: null,
        module: '*',
        accountMasked: '*',
        maxNotionalUsd: null,
        usedNotionalUsd: null,
        requestedNotionalUsd: input.moduleNotionalUsd ?? 0,
        remainingNotionalUsd: null,
        reason: 'L205 配额检查模块键非法',
      };
    }
    const normalizedLegs: { venue: string; accountKey: string; symbol: string; notionalUsd: number }[] = [];
    let legSum = 0;
    for (const leg of input.legs) {
      if (typeof leg.notionalUsd !== 'number' || !Number.isFinite(leg.notionalUsd) || leg.notionalUsd <= 0 || leg.notionalUsd > MAX_QUOTA_NOTIONAL_USD) {
        return {
          ok: false,
          code: 'invalid_input',
          scopeId: null,
          module: input.module,
          accountMasked: maskL205AccountKey(normalizeL205AccountKey(leg.venue, leg.accountKey)),
          maxNotionalUsd: null,
          usedNotionalUsd: null,
          requestedNotionalUsd: leg.notionalUsd,
          remainingNotionalUsd: null,
          reason: 'L205 配额检查名义金额须为正有限数',
        };
      }
      const v = normalizeL205Venue(leg.venue);
      const acc = normalizeL205AccountKey(v, leg.accountKey);
      const sym = normalizeL205Symbol(leg.symbol, v) || '*';
      normalizedLegs.push({ venue: v, accountKey: acc, symbol: sym, notionalUsd: leg.notionalUsd });
      legSum += leg.notionalUsd;
    }
    const moduleNotionalUsd = input.moduleNotionalUsd ?? legSum;
    if (typeof moduleNotionalUsd !== 'number' || !Number.isFinite(moduleNotionalUsd) || moduleNotionalUsd <= 0 || moduleNotionalUsd > MAX_QUOTA_NOTIONAL_USD) {
      return {
        ok: false,
        code: 'invalid_input',
        scopeId: null,
        module: input.module,
        accountMasked: normalizedLegs[0] ? maskL205AccountKey(normalizedLegs[0].accountKey) : '*',
        maxNotionalUsd: null,
        usedNotionalUsd: null,
        requestedNotionalUsd: moduleNotionalUsd,
        remainingNotionalUsd: null,
        reason: 'L205 配额检查策略名义金额须为正有限数',
      };
    }
    const firstAcc = normalizedLegs[0]?.accountKey ?? '*';
    if (this.closed || !this.db || !this.stmts) {
      return {
        ok: false,
        code: 'l205_store_unavailable',
        scopeId: null,
        module: input.module,
        accountMasked: maskL205AccountKey(firstAcc),
        maxNotionalUsd: null,
        usedNotionalUsd: null,
        requestedNotionalUsd: moduleNotionalUsd,
        remainingNotionalUsd: null,
        reason: `L205 配额库不可用（fail-closed）：${this.storeError ?? '已关闭'}`,
      };
    }
    const at = this.now();
    try {
      const check = this.checkCapsForOrderInCurrentTxn(
        this.stmts,
        input.module,
        moduleNotionalUsd,
        normalizedLegs,
        at,
        input.excludeReservationId,
      );
      if (!check.ok) {
        return {
          ok: false,
          code: 'l205_quota_exceeded',
          scopeId: check.scopeId,
          module: check.module,
          accountMasked: check.accountMasked,
          maxNotionalUsd: check.maxNotionalUsd,
          usedNotionalUsd: check.usedNotionalUsd,
          requestedNotionalUsd: check.requestedNotionalUsd,
          remainingNotionalUsd: check.remainingNotionalUsd,
          reason: check.reason,
        };
      }
      return {
        ok: true,
        remainingNotionalUsd: check.remainingNotionalUsd,
        appliedScopeId: check.appliedScopeId,
      };
    } catch (error) {
      return {
        ok: false,
        code: 'l205_store_unavailable',
        scopeId: null,
        module: input.module,
        accountMasked: maskL205AccountKey(firstAcc),
        maxNotionalUsd: null,
        usedNotionalUsd: null,
        requestedNotionalUsd: moduleNotionalUsd,
        remainingNotionalUsd: null,
        reason: `L205 配额读取失败（fail-closed）：${sanitizeL205Reason(error)}`,
      };
    }
  }

  /** 多腿开仓预览累计配额只读校验（独立腿各自累加，适合资金费组合等多单独立调仓）。 */
  checkQuotasBatch(
    items: readonly { module: L205ModuleKey; venue: string; accountKey: string; notionalUsd: number }[],
  ): L205QuotaCheckResult {
    if (items.length === 0) return { ok: true, remainingNotionalUsd: null, appliedScopeId: null };
    if (this.closed || !this.db || !this.stmts) {
      const first = items[0]!;
      return {
        ok: false,
        code: 'l205_store_unavailable',
        scopeId: null,
        module: first.module,
        accountMasked: maskL205AccountKey(normalizeL205AccountKey(first.venue, first.accountKey)),
        maxNotionalUsd: null,
        usedNotionalUsd: null,
        requestedNotionalUsd: first.notionalUsd,
        remainingNotionalUsd: null,
        reason: `L205 配额库不可用（fail-closed）：${this.storeError ?? '已关闭'}`,
      };
    }
    const at = this.now();
    const addedByScope = new Map<string, number>();
    let tightestRemaining: number | null = null;
    let tightestScopeId: string | null = null;
    try {
      const jobs = this.executorUsage(at);
      for (const item of items) {
        if (!isL205ModuleKey(item.module) || typeof item.notionalUsd !== 'number' || !Number.isFinite(item.notionalUsd) || item.notionalUsd <= 0) {
          return {
            ok: false,
            code: 'invalid_input',
            scopeId: null,
            module: isL205ModuleKey(item.module) ? item.module : '*',
            accountMasked: '*',
            maxNotionalUsd: null,
            usedNotionalUsd: null,
            requestedNotionalUsd: item.notionalUsd,
            remainingNotionalUsd: null,
            reason: 'L205 批量配额检查参数无效',
          };
        }
        const v = normalizeL205Venue(item.venue);
        const acc = normalizeL205AccountKey(v, item.accountKey);
        const caps = this.applicableCaps(this.stmts, item.module, acc);
        for (const cap of caps) {
          const { used } = this.readScopeUsage(this.stmts, cap, at, jobs);
          const pending = addedByScope.get(cap.scopeKey) ?? 0;
          const effectiveUsed = used + pending;
          const remaining = Math.max(0, cap.maxNotionalUsd - effectiveUsed);
          if (effectiveUsed + item.notionalUsd > cap.maxNotionalUsd + EPSILON_USD) {
            const maskedAcc = maskL205AccountKey(cap.accountKey);
            const scopeLabel = cap.scopeKind === 'module'
              ? `策略 ${cap.moduleKey}`
              : cap.scopeKind === 'account'
                ? `账户 ${maskedAcc}`
                : `策略 ${cap.moduleKey} @ ${maskedAcc}`;
            return {
              ok: false,
              code: 'l205_quota_exceeded',
              scopeId: cap.scopeId,
              module: cap.moduleKey,
              accountMasked: maskedAcc,
              maxNotionalUsd: roundUsd(cap.maxNotionalUsd),
              usedNotionalUsd: roundUsd(effectiveUsed),
              requestedNotionalUsd: roundUsd(item.notionalUsd),
              remainingNotionalUsd: roundUsd(remaining),
              reason: `L205 名义配额不足（${scopeLabel}）：上限 $${fmtUsd(cap.maxNotionalUsd)}，已占用 $${fmtUsd(effectiveUsed)}，剩余 $${fmtUsd(remaining)}，本次申请 $${fmtUsd(item.notionalUsd)}`,
            };
          }
          addedByScope.set(cap.scopeKey, pending + item.notionalUsd);
          const remainingAfter = Math.max(0, cap.maxNotionalUsd - effectiveUsed - item.notionalUsd);
          if (tightestRemaining === null || remainingAfter < tightestRemaining) {
            tightestRemaining = roundUsd(remainingAfter);
            tightestScopeId = cap.scopeId;
          }
        }
      }
      return { ok: true, remainingNotionalUsd: tightestRemaining, appliedScopeId: tightestScopeId };
    } catch (error) {
      const first = items[0]!;
      return {
        ok: false,
        code: 'l205_store_unavailable',
        scopeId: null,
        module: first.module,
        accountMasked: maskL205AccountKey(normalizeL205AccountKey(first.venue, first.accountKey)),
        maxNotionalUsd: null,
        usedNotionalUsd: null,
        requestedNotionalUsd: first.notionalUsd,
        remainingNotionalUsd: null,
        reason: `L205 配额读取失败（fail-closed）：${sanitizeL205Reason(error)}`,
      };
    }
  }

  /**
   * 同步原子预留单腿配额槽位（BEGIN IMMEDIATE 串行防并发超扣 + TTL 过期自动回收）。
   */
  reserveQuota(input: L205ReserveQuotaInput): L205QuotaReserveResult {
    return this.reserveOrderQuota({
      module: input.module,
      moduleNotionalUsd: input.notionalUsd,
      legs: [{
        venue: input.venue,
        accountKey: input.accountKey,
        symbol: input.symbol,
        notionalUsd: input.notionalUsd,
      }],
      ...(input.ttlMs !== undefined ? { ttlMs: input.ttlMs } : {}),
      ...(input.reason !== undefined ? { reason: input.reason } : {}),
    });
  }

  /**
   * 同步原子预留单腿或多腿配额槽位：
   * - 在单次 BEGIN IMMEDIATE 事务中清理过期预留、按策略级一次计额 + 各账户分别计额核验全部上限；
   * - 任一档位超限即 ROLLBACK，绝无部分预留泄漏；
   * - 所有腿共享同一 group_id，调用 releaseQuota(reservationId) 一次性释放整笔任务预留。
   */
  reserveOrderQuota(input: L205ReserveOrderQuotaInput): L205QuotaReserveResult {
    if (!isL205ModuleKey(input.module)) {
      return {
        ok: false,
        code: 'invalid_input',
        scopeId: null,
        module: '*',
        accountMasked: '*',
        maxNotionalUsd: null,
        usedNotionalUsd: null,
        requestedNotionalUsd: input.moduleNotionalUsd ?? 0,
        remainingNotionalUsd: null,
        reason: 'L205 配额预留模块键非法',
      };
    }
    const normalizedLegs: { venue: string; accountKey: string; symbol: string; notionalUsd: number }[] = [];
    let legSum = 0;
    for (const leg of input.legs) {
      const v = normalizeL205Venue(leg.venue);
      const acc = normalizeL205AccountKey(v, leg.accountKey);
      const sym = normalizeL205Symbol(leg.symbol, v) || '*';
      if (typeof leg.notionalUsd !== 'number' || !Number.isFinite(leg.notionalUsd) || leg.notionalUsd <= 0 || leg.notionalUsd > MAX_QUOTA_NOTIONAL_USD) {
        return {
          ok: false,
          code: 'invalid_input',
          scopeId: null,
          module: input.module,
          accountMasked: maskL205AccountKey(acc),
          maxNotionalUsd: null,
          usedNotionalUsd: null,
          requestedNotionalUsd: leg.notionalUsd,
          remainingNotionalUsd: null,
          reason: 'L205 配额预留名义金额须为正有限数',
        };
      }
      normalizedLegs.push({ venue: v, accountKey: acc, symbol: sym, notionalUsd: leg.notionalUsd });
      legSum += leg.notionalUsd;
    }
    const moduleNotionalUsd = input.moduleNotionalUsd ?? legSum;
    const firstAcc = normalizedLegs[0]?.accountKey ?? '*';
    if (typeof moduleNotionalUsd !== 'number' || !Number.isFinite(moduleNotionalUsd) || moduleNotionalUsd <= 0 || moduleNotionalUsd > MAX_QUOTA_NOTIONAL_USD) {
      return {
        ok: false,
        code: 'invalid_input',
        scopeId: null,
        module: input.module,
        accountMasked: maskL205AccountKey(firstAcc),
        maxNotionalUsd: null,
        usedNotionalUsd: null,
        requestedNotionalUsd: moduleNotionalUsd,
        remainingNotionalUsd: null,
        reason: 'L205 配额预留策略名义金额须为正有限数',
      };
    }
    const ttlMs = input.ttlMs ?? DEFAULT_QUOTA_TTL_MS;
    if (typeof ttlMs !== 'number' || !Number.isFinite(ttlMs) || ttlMs < 1 || ttlMs > MAX_QUOTA_TTL_MS) {
      return {
        ok: false,
        code: 'invalid_input',
        scopeId: null,
        module: input.module,
        accountMasked: maskL205AccountKey(firstAcc),
        maxNotionalUsd: null,
        usedNotionalUsd: null,
        requestedNotionalUsd: moduleNotionalUsd,
        remainingNotionalUsd: null,
        reason: `L205 配额预留 TTL 须在 1 ms 至 ${MAX_QUOTA_TTL_MS} ms 之间`,
      };
    }
    if (this.closed || !this.managed || !this.db || !this.stmts) {
      return {
        ok: false,
        code: 'l205_store_unavailable',
        scopeId: null,
        module: input.module,
        accountMasked: maskL205AccountKey(firstAcc),
        maxNotionalUsd: null,
        usedNotionalUsd: null,
        requestedNotionalUsd: moduleNotionalUsd,
        remainingNotionalUsd: null,
        reason: `L205 配额库不可用（fail-closed）：${this.storeError ?? '已关闭'}`,
      };
    }

    const managed = this.managed;
    const stmts = this.stmts;
    const at = this.now();
    const expiresAt = at + Math.ceil(ttlMs);
    const groupId = randomUUID();
    const safeReason = sanitizeL205Reason(input.reason ?? '', 120);
    // 新短租约即使与升级前的执行器固定备注同名，重启后也必须继续计额。
    const storedReason = this.readExecutorQuotas && safeReason === `${input.module} confirm` ? `TTL ${safeReason}` : safeReason;
    const excludeId = input.replaceReservationId ?? input.excludeReservationId;

    const rowsToInsert = normalizedLegs.length > 0
      ? normalizedLegs
      : [{ venue: '*', accountKey: '*', symbol: '*', notionalUsd: 0 }];

    try {
      return managed.withImmediateTransaction((tx): L205QuotaReserveResult => {
        stmts.purgeExpired.run(at);
        const check = this.checkCapsForOrderInCurrentTxn(
          stmts,
          input.module,
          moduleNotionalUsd,
          normalizedLegs,
          at,
          excludeId,
        );
        if (!check.ok) {
          tx.rollback();
          return {
            ok: false,
            code: 'l205_quota_exceeded',
            scopeId: check.scopeId,
            module: check.module,
            accountMasked: check.accountMasked,
            maxNotionalUsd: check.maxNotionalUsd,
            usedNotionalUsd: check.usedNotionalUsd,
            requestedNotionalUsd: check.requestedNotionalUsd,
            remainingNotionalUsd: check.remainingNotionalUsd,
            reason: check.reason,
          };
        }
        if (input.replaceReservationId) {
          stmts.deleteReservation.run(input.replaceReservationId, input.replaceReservationId);
        }
        for (let i = 0; i < rowsToInsert.length; i++) {
          const row = rowsToInsert[i]!;
          const rowId = i === 0 ? groupId : `${groupId}#${i}`;
          const scopeKey = row.accountKey === '*' ? `module:${input.module}` : `module_account:${input.module}:${row.accountKey}`;
          const rowModuleUsd = i === 0 ? moduleNotionalUsd : 0;
          stmts.insertReservation.run(
            rowId,
            groupId,
            scopeKey,
            input.module,
            row.venue,
            row.accountKey,
            row.symbol,
            row.notionalUsd,
            rowModuleUsd,
            at,
            expiresAt,
            storedReason,
          );
        }
        return {
          ok: true,
          reservationId: groupId,
          expiresAt,
          remainingNotionalUsd: check.remainingNotionalUsd,
          appliedScopeId: check.appliedScopeId,
        };
      });
    } catch (error) {
      return {
        ok: false,
        code: 'l205_store_unavailable',
        scopeId: null,
        module: input.module,
        accountMasked: maskL205AccountKey(firstAcc),
        maxNotionalUsd: null,
        usedNotionalUsd: null,
        requestedNotionalUsd: moduleNotionalUsd,
        remainingNotionalUsd: null,
        reason: `L205 配额写入失败（fail-closed）：${sanitizeL205Reason(error)}`,
      };
    }
  }

  releaseQuota(reservationId: string): boolean {
    if (!reservationId || this.closed || !this.stmts) return false;
    try {
      const result = this.stmts.deleteReservation.run(reservationId, reservationId);
      return Number(result.changes) > 0;
    } catch (error) {
      this.log(`l205-arbiter: 释放预留 ${reservationId.slice(0, 8)} 失败：${sanitizeL205Reason(error)}`);
      return false;
    }
  }

  extendQuota(reservationId: string, ttlMs = DEFAULT_QUOTA_TTL_MS): boolean {
    if (!reservationId || this.closed || !this.stmts) return false;
    if (typeof ttlMs !== 'number' || !Number.isFinite(ttlMs) || ttlMs < 1 || ttlMs > MAX_QUOTA_TTL_MS) return false;
    try {
      const at = this.now();
      const result = this.stmts.extendReservation.run(at + Math.ceil(ttlMs), reservationId, reservationId, at);
      return Number(result.changes) > 0;
    } catch {
      return false;
    }
  }

  pruneExpiredReservations(): number {
    if (this.closed || !this.stmts) return 0;
    try {
      const result = this.stmts.purgeExpired.run(this.now());
      return Number(result.changes);
    } catch {
      return 0;
    }
  }

  setQuota(input: L205SetQuotaInput): L205QuotaMutationResult {
    const { managed, stmts } = this.requireStore();
    const at = this.now();
    const jobs = this.executorUsage(at);

    if (input.maxNotionalUsd !== null) {
      if (
        typeof input.maxNotionalUsd !== 'number'
        || !Number.isFinite(input.maxNotionalUsd)
        || input.maxNotionalUsd <= 0
        || input.maxNotionalUsd > MAX_QUOTA_NOTIONAL_USD
      ) {
        throw new ContractError(
          400,
          'invalid_notional',
          `maxNotionalUsd 须为正有限数（<= ${MAX_QUOTA_NOTIONAL_USD}）或 null（清除上限）`,
        );
      }
    }

    if (input.scopeId !== undefined) {
      if (input.module !== undefined || input.venue !== undefined || input.accountKey !== undefined) {
        throw new ContractError(400, 'invalid_scope', '使用 scopeId 时不能同时传入 module、venue 或 accountKey');
      }
      if (typeof input.scopeId !== 'string' || !input.scopeId.trim() || input.scopeId.length > 120 || CONTROL_CHAR_RE.test(input.scopeId)) {
        throw new ContractError(400, 'invalid_scope', 'scopeId 无效');
      }
      const existingRaw = stmts.getQuotaById.get(input.scopeId.trim()) as Record<string, unknown> | undefined;
      if (!existingRaw || RETIRED_L205_MODULES.has(rowStr(existingRaw, 'module_key'))) {
        if (input.maxNotionalUsd === null) {
          return { updatedAt: at, cleared: false, quota: null, quotas: this.getQuotas() };
        }
        throw new ContractError(404, 'quota_not_found', '未找到对应的配额项，请提供 module 或 venue + accountKey 创建');
      }
      const existing = decodeQuotaRow(existingRaw);
      const cleared = managed.withImmediateTransaction(() => {
        stmts.purgeExpired.run(at);
        if (input.maxNotionalUsd === null) {
          stmts.deleteQuotaById.run(existing.scopeId);
          return true;
        }
        stmts.upsertQuota.run(
          existing.scopeKey,
          existing.scopeId,
          existing.scopeKind,
          existing.moduleKey,
          existing.venue,
          existing.accountKey,
          input.maxNotionalUsd,
          at,
        );
        return false;
      });
      if (cleared) {
        return { updatedAt: at, cleared: true, quota: null, quotas: this.getQuotas() };
      }
      const updatedRaw = stmts.getQuotaByKey.get(existing.scopeKey) as Record<string, unknown>;
      return {
        updatedAt: at,
        cleared: false,
        quota: this.toQuotaView(stmts, decodeQuotaRow(updatedRaw), at, jobs),
        quotas: this.getQuotas(),
      };
    }

    let moduleKey: L205ModuleKey | '*' = '*';
    if (input.module !== undefined) {
      if (input.module === '*') {
        moduleKey = '*';
      } else if (isL205ModuleKey(input.module)) {
        moduleKey = input.module;
      } else {
        throw new ContractError(400, 'invalid_module', `非法的模块键（允许：${L205_MODULE_KEYS.join(' / ')}）`);
      }
    }

    let venue = '*';
    let accountKey = '*';
    const hasAccount = input.accountKey !== undefined && input.accountKey !== '*';
    if (hasAccount) {
      if (typeof input.accountKey !== 'string' || !input.accountKey.trim() || input.accountKey.length > 128 || CONTROL_CHAR_RE.test(input.accountKey)) {
        throw new ContractError(400, 'invalid_scope', 'accountKey 格式无效');
      }
      const rawAcc = input.accountKey.trim();
      const rawVenue = input.venue !== undefined ? input.venue : (rawAcc.includes(':') ? rawAcc.split(':')[0]! : '');
      if (typeof rawVenue !== 'string' || !rawVenue.trim()) {
        throw new ContractError(400, 'invalid_scope', '设置账户级配额须同时提供有效 venue 或含场所前缀的 accountKey');
      }
      const normVenue = normalizeL205Venue(rawVenue);
      if (normVenue === '*' || !VENUE_RE.test(normVenue)) {
        throw new ContractError(400, 'invalid_scope', 'venue 格式无效');
      }
      const normAcc = normalizeL205AccountKey(normVenue, rawAcc);
      if (normAcc === '*') {
        throw new ContractError(400, 'invalid_scope', 'accountKey 不能为通配符');
      }
      const accPrefixVenue = normAcc.split(':')[0]!;
      if (accPrefixVenue !== normVenue) {
        throw new ContractError(400, 'invalid_scope', `accountKey 所属场所（${accPrefixVenue}）与 venue（${normVenue}）不一致`);
      }
      venue = normVenue;
      accountKey = normAcc;
    } else if (input.venue !== undefined && input.venue !== '*') {
      throw new ContractError(400, 'invalid_scope', '提供 venue 时须同时指定具体 accountKey');
    }

    const descriptor = buildScopeDescriptor(moduleKey, venue, accountKey);
    const deleteResult = managed.withImmediateTransaction(() => {
      stmts.purgeExpired.run(at);
      if (input.maxNotionalUsd === null) {
        const res = stmts.deleteQuotaByKey.run(descriptor.scopeKey);
        return { deleted: true as const, cleared: Number(res.changes) > 0 };
      }
      stmts.upsertQuota.run(
        descriptor.scopeKey,
        descriptor.scopeId,
        descriptor.scopeKind,
        moduleKey,
        descriptor.venue,
        descriptor.accountKey,
        input.maxNotionalUsd,
        at,
      );
      return { deleted: false as const, cleared: false };
    });
    if (deleteResult.deleted) {
      return {
        updatedAt: at,
        cleared: deleteResult.cleared,
        quota: null,
        quotas: this.getQuotas(),
      };
    }
    const savedRaw = stmts.getQuotaByKey.get(descriptor.scopeKey) as Record<string, unknown>;
    return {
      updatedAt: at,
      cleared: false,
      quota: this.toQuotaView(stmts, decodeQuotaRow(savedRaw), at, jobs),
      quotas: this.getQuotas(),
    };
  }

  /** 受控 HTTP 入口 `POST /api/risk/l205/quotas` 解析与校验。 */
  updateQuotaFromHttp(body: unknown): L205QuotaMutationResult {
    const raw = exactKeys(body, ['maxNotionalUsd'], ['module', 'venue', 'accountKey', 'scopeId']);
    if (raw.module !== undefined && typeof raw.module !== 'string') {
      throw new ContractError(400, 'invalid_module', 'module 须为字符串');
    }
    if (raw.venue !== undefined && typeof raw.venue !== 'string') {
      throw new ContractError(400, 'invalid_scope', 'venue 须为字符串');
    }
    if (raw.accountKey !== undefined && typeof raw.accountKey !== 'string') {
      throw new ContractError(400, 'invalid_scope', 'accountKey 须为字符串');
    }
    if (raw.scopeId !== undefined && typeof raw.scopeId !== 'string') {
      throw new ContractError(400, 'invalid_scope', 'scopeId 须为字符串');
    }
    if (raw.maxNotionalUsd !== null && typeof raw.maxNotionalUsd !== 'number') {
      throw new ContractError(400, 'invalid_notional', 'maxNotionalUsd 须为正有限数或 null');
    }
    return this.setQuota({
      ...(raw.module !== undefined ? { module: raw.module as L205ModuleKey | '*' } : {}),
      ...(raw.venue !== undefined ? { venue: raw.venue } : {}),
      ...(raw.accountKey !== undefined ? { accountKey: raw.accountKey } : {}),
      ...(raw.scopeId !== undefined ? { scopeId: raw.scopeId } : {}),
      maxNotionalUsd: raw.maxNotionalUsd,
    });
  }

  getQuotas(): L205QuotaView[] {
    if (this.closed || !this.stmts) return [];
    const at = this.now();
    try {
      this.stmts.purgeExpired.run(at);
      const rows = (this.stmts.listQuotas.all() as Record<string, unknown>[])
        .filter(row => !RETIRED_L205_MODULES.has(rowStr(row, 'module_key')));
      const jobs = this.executorUsage(at);
      return rows.map(row => this.toQuotaView(this.stmts!, decodeQuotaRow(row), at, jobs));
    } catch (error) {
      this.log(`l205-arbiter: 读取配额列表失败：${sanitizeL205Reason(error)}`);
      return [];
    }
  }

  /**
   * 面向 `GET /api/risk/l205` 与驾驶舱总览的纯本地同步脱敏快照（0 外网请求、0 凭据/UID 明文）。
   */
  snapshot(): L205SnapshotView {
    const updatedAt = this.now();
    const evaluated = this.evaluateProviders(false);

    const providers: L205ProviderView[] = [];
    const allClaims: NormalizedClaimEntry[] = [];
    const claims: L205ClaimView[] = [];
    const conflicts: L205ConflictView[] = [];
    let failClosed = !this.db || !this.stmts || this.closed;

    for (const item of evaluated) {
      const maskedAffected = item.affectedAccounts.map(acc =>
        acc.accountKey === '*' ? `${acc.venue}:*` : maskL205AccountKey(acc.accountKey),
      );
      providers.push({
        module: item.module,
        status: item.status,
        claimCount: item.claims.length,
        error: item.error,
        affectedAccounts: maskedAffected,
      });
      if (item.status !== 'ok') {
        failClosed = true;
        const primary = item.affectedAccounts[0];
        conflicts.push({
          kind: 'provider_fault',
          venue: primary?.venue ?? '*',
          accountMasked: primary ? maskL205AccountKey(primary.accountKey) : '*',
          accountRef: primary ? accountRefOf(primary.accountKey) : '*',
          symbol: '*',
          modules: [item.module],
          reason: item.error ?? `L205 提供方 ${item.module} 处于 ${item.status} 状态（fail-closed）`,
        });
      }
      for (const claim of item.claims) {
        allClaims.push(claim);
        claims.push({
          module: claim.module,
          venue: claim.venue,
          accountMasked: maskL205AccountKey(claim.accountKey),
          accountRef: accountRefOf(claim.accountKey),
          symbol: claim.symbol,
          kind: claim.kind,
          reason: claim.reason,
        });
      }
    }

    // 计算跨执行域占用冲突（去重）
    const seenOverlaps = new Set<string>();
    for (let i = 0; i < allClaims.length; i++) {
      const a = allClaims[i]!;
      for (let j = i + 1; j < allClaims.length; j++) {
        const b = allClaims[j]!;
        if (a.providerModule === b.providerModule && !(a.subOwner && b.subOwner && a.subOwner !== b.subOwner)) continue;
        if (!matchesScope(a, b)) continue;
        const venue = a.venue !== '*' ? a.venue : b.venue;
        const acc = a.accountKey !== '*' ? a.accountKey : b.accountKey;
        const symbol = a.symbol !== '*' ? a.symbol : b.symbol;
        const mods = [a.module, b.module].sort();
        const dedup = `${mods.join('+')}|${venue}|${acc}|${symbol}`;
        if (seenOverlaps.has(dedup)) continue;
        seenOverlaps.add(dedup);
        conflicts.push({
          kind: 'overlap',
          venue,
          accountMasked: maskL205AccountKey(acc),
          accountRef: accountRefOf(acc),
          symbol,
          modules: mods,
          reason: `跨策略占用重叠（${mods.join(' / ')} @ ${venue} ${maskL205AccountKey(acc)} ${symbol}）：${a.reason}；${b.reason}`,
        });
      }
    }

    let quotas: L205QuotaView[] = [];
    let activeReservationCount = 0;
    let storeAvailable = !this.closed && this.db !== null && this.stmts !== null;
    let storeError = this.storeError;
    if (storeAvailable && this.stmts) {
      try {
        // 纯只读快照不执行 DELETE 写盘；countActiveReservations 与 readScopeUsage 均带 expires_at > ? 过滤。
        const cntRow = this.stmts.countActiveReservations.get(updatedAt) as Record<string, unknown> | undefined;
        const jobs = this.executorUsage(updatedAt);
        activeReservationCount = (cntRow ? Math.max(0, Math.trunc(rowNum(cntRow, 'cnt'))) : 0) + jobs.count;
        const rows = (this.stmts.listQuotas.all() as Record<string, unknown>[])
          .filter(row => !RETIRED_L205_MODULES.has(rowStr(row, 'module_key')));
        const zeroUsage = activeReservationCount === 0;
        quotas = rows.map(row => this.toQuotaView(this.stmts!, decodeQuotaRow(row), updatedAt, jobs, zeroUsage));
      } catch (error) {
        storeAvailable = false;
        failClosed = true;
        storeError = sanitizeL205Reason(error);
      }
    }

    return {
      updatedAt,
      failClosed,
      storeAvailable,
      storeError,
      providers,
      claims,
      conflicts,
      quotas,
      activeReservationCount,
    };
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    const managed = this.managed;
    this.managed = null;
    this.db = null;
    this.stmts = null;
    managed?.close();
  }
}

export function createL205Arbiter(options: L205ArbiterOptions = {}): L205Arbiter {
  return new L205Arbiter(options);
}
