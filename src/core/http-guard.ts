// 公共交易所 HTTP 限流、熔断冷却与安全退避底座（Layer 0，docs/shared-primitives.md）：
// - 按 host / scope 隔离的滑动窗口限流配额（支持分级预算与时钟回拨保护）
// - 429 / 403 / 418 Retry-After（支持秒数与 HTTP-date）解析与带抖动指数退避
// - host / endpoint 级熔断冷却隔离（严格防止单接口 403/429 污染其他端点或场所）
// - 基于 src/any-signal.mjs 的有界超时与退避等待（严格遵守 L206，不引入泄漏风险）
// - 响应体字节上限流式拦截与脱敏错误格式化（L207 / L215）
import { anySignal } from '../any-signal.mjs';
import { redactClientAddresses, redactDiagnostic } from '../redact-diagnostic.ts';

export const DEFAULT_HTTP_TIMEOUT_MS = 10_000;
export const DEFAULT_MAX_RESPONSE_BYTES = 8 * 1024 * 1024;
export const DEFAULT_HTTP_WINDOW_MS = 60_000;
export const DEFAULT_MIN_QUOTA_WAIT_MS = 1_000;
export const DEFAULT_MAX_COOLDOWN_MS = 900_000;
export const DEFAULT_BACKOFF_BASE_MS = 1_000;
export const DEFAULT_BACKOFF_MAX_MS = 60_000;
export const DEFAULT_BACKOFF_FACTOR = 2;
export const DEFAULT_BACKOFF_JITTER_RATIO = 0.2;
const DEFAULT_MAX_SCOPES = 256;

const AUTHORIZATION_HEADER_RE = /\b(Authorization\s*[:=]\s*)(?:(?:Bearer|Basic|Digest|Token|ApiKey|API-Key|HMAC[^\s]*|AWS4[^\s]*|OAuth|[A-Za-z][A-Za-z0-9._-]{0,24})\s+)?(?:"[^"]*"|'[^']*'|[^\s,，；;'"`}]+)/gi;
const AUTH_SCHEME_RE = /\b(Bearer|Basic)\s+[^\s,，；;'"`]+/gi;
const COOKIE_HEADER_RE = /\b((?:Set-)?Cookie\s*[:=]\s*)(?:"[^"]*"|'[^']*'|[^\s,，；;'"`}]+(?:\s*;\s*[^\s,，；;'"`}]+)*)/gi;
const OTPAUTH_RE = /otpauth:\/\/[^\s<>"'`]+/gi;
const PLATFORM_TOKEN_RE = /\b(?:tpr|tps)_[A-Za-z0-9_-]{12,}\b/g;
const BOT_TOKEN_RE = /\bbot\d{5,16}:[A-Za-z0-9_-]{8,}|\b\d{5,16}:[A-Za-z0-9_-]{20,100}\b/gi;
const SECRET_KV_RE = /(["']?\b(?:[a-z0-9_-]*(?:api[_-]?key|api[_-]?secret|secret(?:[_-]?key|[_-]?base32)?|access[_-]?token|refresh[_-]?token|step[_-]?up[_-]?token|id[_-]?token|auth[_-]?token|session[_-]?token|session[_-]?id|bot[_-]?token|control[_-]?token|token|passphrase|password|passwd|private[_-]?key|mnemonic|recovery[_-]?codes?|totp(?:[_-]?secret|[_-]?code)?|signature|webhook(?:[_-]?url)?)|x-mbx-apikey|x-api-key|x-bapi-sign|x-bapi-api-key|ok-access-sign|ok-access-key|ok-access-passphrase|access-sign|access-key|access-passphrase|session|sign)\b["']?\s*[:=]\s*)(?:"[^"]*"|'[^']*'|[^\s,，；;&}'"]+)/gi;
const HEX_64_RE = /\b(?:0x)?[0-9a-fA-F]{64}\b/g;
const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/g;

export type HttpFetchLike = (url: string, init: RequestInit) => Promise<Response>;
export type HttpScopeMode = 'host' | 'host_path';
export type HttpBlockedMode = 'throw' | 'response';

export type HttpGuardErrorCode =
  | 'cooldown_active'
  | 'quota_exceeded'
  | 'response_too_large'
  | 'request_timeout'
  | 'request_aborted'
  | 'upstream_error';

export class HttpGuardError extends Error {
  readonly code: HttpGuardErrorCode;
  readonly scopeKey: string | undefined;
  readonly status: number | undefined;
  readonly waitMs: number | undefined;

  constructor(
    code: HttpGuardErrorCode,
    message: string,
    meta: { scopeKey?: string; status?: number; waitMs?: number; cause?: unknown } = {},
  ) {
    super(message, meta.cause !== undefined ? { cause: meta.cause } : undefined);
    this.name = 'HttpGuardError';
    this.code = code;
    this.scopeKey = meta.scopeKey;
    this.status = meta.status;
    this.waitMs = meta.waitMs;
  }
}

export interface BackoffOptions {
  readonly baseMs?: number;
  readonly maxMs?: number;
  readonly factor?: number;
  /** 抖动比例 [0, 1]；0 表示确定性无抖动，默认 0.2（±20%）。 */
  readonly jitterRatio?: number;
  readonly retryAfterMs?: number | null;
  readonly random?: () => number;
}

export interface HttpGuardOptions {
  readonly now?: () => number;
  readonly random?: () => number;
  readonly windowMs?: number;
  /** 默认单窗口上限（可选；未设置时不限额，调用方也可按次覆盖 cap）。 */
  readonly defaultQuota?: number;
  /** 触发本地限流时的最小建议等待时长（ms）。 */
  readonly minQuotaWaitMs?: number;
  readonly maxCooldownMs?: number;
  /** 触发冷却的 HTTP 状态码列表，默认 [403, 429, 418]。 */
  readonly cooldownStatuses?: readonly number[];
  /** 按状态码配置的最低冷却基线（ms）。 */
  readonly cooldownByStatus?: Readonly<Record<number, number>>;
  /** 连续命中冷却时的退避倍率，默认 2（设为 1 表示固定窗口冷却）。 */
  readonly backoffFactor?: number;
  /** 冷却抖动比例 [0, 1]，默认 0（冷却时间默认确定性；重试退避可单独设 jitterRatio）。 */
  readonly cooldownJitterRatio?: number;
  readonly backoffBaseMs?: number;
  readonly backoffMaxMs?: number;
  readonly backoffJitterRatio?: number;
  readonly defaultTimeoutMs?: number;
  readonly maxResponseBytes?: number;
  readonly maxScopes?: number;
  readonly signal?: AbortSignal;
  /** 可注入等待实现（默认 sleepWithSignal，方便确定性单测推进时钟）。 */
  readonly sleep?: (ms: number, signal?: AbortSignal | null) => Promise<void>;
}

export interface HttpBlockDecision {
  readonly status: number;
  readonly reason: 'cooldown' | 'quota';
  readonly waitMs: number;
}

export interface GuardedFetchOptions {
  readonly scopeKey?: string;
  readonly scopeMode?: HttpScopeMode;
  readonly quotaCap?: number;
  readonly blockedMode?: HttpBlockedMode;
  readonly timeoutMs?: number;
  readonly maxResponseBytes?: number;
  readonly enforceMaxBytes?: boolean;
  readonly maxRetries?: number;
  readonly retryOnStatuses?: readonly number[];
  readonly maxRetryWaitMs?: number;
  readonly signal?: AbortSignal;
}

export interface HttpGuardScopeSnapshot {
  readonly scopeKey: string;
  readonly windowCount: number;
  readonly cooldownStatus: number | null;
  readonly cooldownUntil: number;
  readonly cooldownRemainingMs: number;
  readonly consecutiveCooldownHits: number;
}

export interface HttpGuardSnapshot {
  readonly at: number;
  readonly scopes: HttpGuardScopeSnapshot[];
}

interface ScopeBucket {
  timestamps: number[];
  head: number;
  cooldownUntil: number;
  cooldownStatus: number | null;
  consecutiveCooldownHits: number;
  lastTouchedAt: number;
}

/**
 * 解析 HTTP `Retry-After` 头（同时支持正秒数与 HTTP-date）。
 * 无效、非正或已过期日期返回 null；指定 maxMs 时做上界钳制。
 */
export function parseRetryAfterMs(
  header: string | null | undefined,
  nowMs = Date.now(),
  maxMs?: number,
): number | null {
  if (!header) return null;
  const trimmed = header.trim();
  if (!trimmed) return null;
  let parsedMs: number | null = null;
  if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
    const seconds = Number(trimmed);
    if (Number.isFinite(seconds) && seconds > 0) {
      parsedMs = Math.round(seconds * 1_000);
    }
  } else {
    const dateMs = Date.parse(trimmed);
    if (Number.isFinite(dateMs) && dateMs > nowMs) {
      parsedMs = dateMs - nowMs;
    }
  }
  if (parsedMs === null || !Number.isFinite(parsedMs) || parsedMs <= 0) return null;
  if (maxMs !== undefined && Number.isFinite(maxMs) && maxMs > 0) {
    return Math.min(parsedMs, Math.floor(maxMs));
  }
  return parsedMs;
}

/**
 * 计算带抖动的有界指数退避时长（ms）；若存在服务端 `retryAfterMs`，取两者较大值并受 `maxMs` 硬限。
 */
export function computeBackoffMs(attempt: number, opts: BackoffOptions = {}): number {
  const safeAttempt = Number.isFinite(attempt) ? Math.max(0, Math.min(20, Math.floor(attempt))) : 0;
  const baseMs = opts.baseMs !== undefined && Number.isFinite(opts.baseMs) && opts.baseMs >= 0
    ? opts.baseMs
    : DEFAULT_BACKOFF_BASE_MS;
  const maxMs = opts.maxMs !== undefined && Number.isFinite(opts.maxMs) && opts.maxMs >= 0
    ? opts.maxMs
    : DEFAULT_BACKOFF_MAX_MS;
  const factor = opts.factor !== undefined && Number.isFinite(opts.factor) && opts.factor >= 1
    ? opts.factor
    : DEFAULT_BACKOFF_FACTOR;
  const jitterRatio = opts.jitterRatio !== undefined && Number.isFinite(opts.jitterRatio)
    ? Math.max(0, Math.min(1, opts.jitterRatio))
    : DEFAULT_BACKOFF_JITTER_RATIO;
  const random = opts.random ?? Math.random;

  const rawExp = Math.min(maxMs, baseMs * (factor ** safeAttempt));
  const randUnit = Math.max(0, Math.min(1, Number(random())));
  const jitterScale = jitterRatio > 0 ? (1 - jitterRatio + randUnit * 2 * jitterRatio) : 1;
  const jittered = Math.max(0, Math.min(maxMs, Math.round(rawExp * jitterScale)));
  const retryAfter = opts.retryAfterMs !== undefined && opts.retryAfterMs !== null && Number.isFinite(opts.retryAfterMs) && opts.retryAfterMs > 0
    ? Math.round(opts.retryAfterMs)
    : 0;
  return Math.max(0, Math.min(maxMs, Math.max(jittered, retryAfter)));
}

function sanitizeFragment(raw: string): string {
  let cleaned = redactDiagnostic(raw);
  cleaned = redactClientAddresses(cleaned);
  return cleaned
    .replace(OTPAUTH_RE, '[REDACTED_OTPAUTH]')
    .replace(AUTHORIZATION_HEADER_RE, '$1[REDACTED]')
    .replace(COOKIE_HEADER_RE, '$1[REDACTED]')
    .replace(AUTH_SCHEME_RE, '$1 [REDACTED]')
    .replace(PLATFORM_TOKEN_RE, '[REDACTED_TOKEN]')
    .replace(BOT_TOKEN_RE, '[REDACTED_BOT_TOKEN]')
    .replace(HEX_64_RE, '[REDACTED_KEY]')
    .replace(SECRET_KV_RE, '$1[REDACTED]')
    .replace(CONTROL_CHAR_RE, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * 脱敏格式化 HTTP 错误（L207 / L215）：剥离完整 URL、查询串凭据、任意 Authorization 方案、整段 Cookie/Set-Cookie、
 * 各类复合与交易所 API Key/Secret/Token/Sign、64 位十六进制私钥与 IP 地址，同时脱敏 scope 标签。
 */
export function formatSanitizedHttpError(
  error: unknown,
  opts: { maxLen?: number; scope?: string } = {},
): string {
  const maxLen = opts.maxLen !== undefined && Number.isInteger(opts.maxLen) && opts.maxLen >= 16
    ? opts.maxLen
    : 240;
  const raw = error instanceof Error
    ? (error.message || error.name)
    : typeof error === 'string'
      ? error
      : String(error ?? '未知网络错误');
  let cleaned = sanitizeFragment(raw);
  if (!cleaned) cleaned = 'HTTP 请求失败';
  const safeScope = opts.scope ? sanitizeFragment(opts.scope).slice(0, 64) : '';
  const prefixed = safeScope ? `[${safeScope}] ${cleaned}` : cleaned;
  return prefixed.length > maxLen ? `${prefixed.slice(0, maxLen - 1)}…` : prefixed;
}

/**
 * 响应体流式字节上限守卫：在读取阶段即按块计数，超过 `maxBytes` 立刻中止流并抛出 `HttpGuardError('response_too_large')`。
 */
export function boundedResponseStream(
  response: Response,
  maxBytes = DEFAULT_MAX_RESPONSE_BYTES,
): Response {
  const limit = Number.isInteger(maxBytes) && maxBytes > 0 ? maxBytes : DEFAULT_MAX_RESPONSE_BYTES;
  const lengthHeader = response.headers.get('content-length');
  if (lengthHeader !== null && lengthHeader.trim() !== '') {
    const declared = Number(lengthHeader);
    if (Number.isFinite(declared) && declared > limit) {
      void response.body?.cancel().catch(() => undefined);
      throw new HttpGuardError('response_too_large', `HTTP 响应体超出字节上限（>${limit} bytes）`, {
        status: response.status,
      });
    }
  }
  if (!response.body) return response;
  let seenBytes = 0;
  const counted = response.body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      seenBytes += chunk.byteLength;
      if (seenBytes > limit) {
        controller.error(new HttpGuardError('response_too_large', `HTTP 响应体超出字节上限（>${limit} bytes）`, {
          status: response.status,
        }));
        return;
      }
      controller.enqueue(chunk);
    },
  }));
  return new Response(counted, {
    status: response.status,
    statusText: response.statusText,
    headers: response.headers,
  });
}

export async function readBoundedText(
  response: Response,
  maxBytes = DEFAULT_MAX_RESPONSE_BYTES,
): Promise<string> {
  return boundedResponseStream(response, maxBytes).text();
}

export async function readBoundedJson<T = unknown>(
  response: Response,
  maxBytes = DEFAULT_MAX_RESPONSE_BYTES,
): Promise<T> {
  const text = await readBoundedText(response, maxBytes);
  return JSON.parse(text) as T;
}

/** 基于 src/any-signal.mjs 组合多个中止信号并附加有界超时（遵循 L206）。 */
export function createBoundedSignal(
  sources: readonly (AbortSignal | null | undefined)[],
  timeoutMs?: number,
): AbortSignal {
  if (timeoutMs !== undefined && (!Number.isFinite(timeoutMs) || timeoutMs < 0)) {
    throw new TypeError('timeoutMs 须为非负有限数');
  }
  return anySignal(sources, timeoutMs);
}

/**
 * 可中止等待：成功结束或中止时均显式移除 abort 监听器，避免在长期来源信号上残留强引用（L206）。
 */
export function sleepWithSignal(ms: number, signal?: AbortSignal | null): Promise<void> {
  if (signal?.aborted) {
    return Promise.reject(signal.reason ?? new DOMException('Aborted', 'AbortError'));
  }
  const delay = Number.isFinite(ms) && ms > 0 ? Math.ceil(ms) : 0;
  if (delay === 0) return Promise.resolve();
  return new Promise<void>((resolve, reject) => {
    let timer: ReturnType<typeof setTimeout> | null = null;
    const onAbort = (): void => {
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
      reject(signal?.reason ?? new DOMException('Aborted', 'AbortError'));
    };
    if (signal) {
      signal.addEventListener('abort', onAbort, { once: true });
    }
    timer = setTimeout(() => {
      timer = null;
      if (signal) signal.removeEventListener('abort', onAbort);
      resolve();
    }, delay);
    timer.unref?.();
  });
}

export function deriveScopeKey(rawUrl: string, mode: HttpScopeMode = 'host'): string {
  try {
    const parsed = new URL(rawUrl);
    const host = parsed.hostname.toLowerCase() || 'unknown';
    if (mode === 'host_path') {
      return `${host}:${parsed.pathname || '/'}`;
    }
    return host;
  } catch {
    return 'unknown';
  }
}

export function createBlockedResponse(status: number, waitMs: number): Response {
  const seconds = Math.max(1, Math.ceil(waitMs / 1_000));
  return new Response(null, { status, headers: { 'retry-after': String(seconds) } });
}

export function createHttpGuard(options: HttpGuardOptions = {}) {
  const now = options.now ?? Date.now;
  const random = options.random ?? Math.random;
  const windowMs = options.windowMs !== undefined && Number.isFinite(options.windowMs) && options.windowMs > 0
    ? Math.floor(options.windowMs)
    : DEFAULT_HTTP_WINDOW_MS;
  const defaultQuota = options.defaultQuota !== undefined && Number.isFinite(options.defaultQuota) && options.defaultQuota > 0
    ? Math.floor(options.defaultQuota)
    : null;
  const minQuotaWaitMs = options.minQuotaWaitMs !== undefined && Number.isFinite(options.minQuotaWaitMs) && options.minQuotaWaitMs >= 0
    ? Math.floor(options.minQuotaWaitMs)
    : DEFAULT_MIN_QUOTA_WAIT_MS;
  const maxCooldownMs = options.maxCooldownMs !== undefined && Number.isFinite(options.maxCooldownMs) && options.maxCooldownMs > 0
    ? Math.floor(options.maxCooldownMs)
    : DEFAULT_MAX_COOLDOWN_MS;
  const cooldownStatusSet = new Set<number>(options.cooldownStatuses ?? [403, 429, 418]);
  const cooldownByStatus: Readonly<Record<number, number>> = {
    403: 60_000,
    429: 5_000,
    418: 120_000,
    ...(options.cooldownByStatus ?? {}),
  };
  const backoffFactor = options.backoffFactor !== undefined && Number.isFinite(options.backoffFactor) && options.backoffFactor >= 1
    ? options.backoffFactor
    : DEFAULT_BACKOFF_FACTOR;
  const cooldownJitterRatio = options.cooldownJitterRatio !== undefined && Number.isFinite(options.cooldownJitterRatio)
    ? Math.max(0, Math.min(1, options.cooldownJitterRatio))
    : 0;
  const backoffBaseMs = options.backoffBaseMs ?? DEFAULT_BACKOFF_BASE_MS;
  const backoffMaxMs = options.backoffMaxMs ?? DEFAULT_BACKOFF_MAX_MS;
  const backoffJitterRatio = options.backoffJitterRatio ?? DEFAULT_BACKOFF_JITTER_RATIO;
  const defaultTimeoutMs = options.defaultTimeoutMs ?? DEFAULT_HTTP_TIMEOUT_MS;
  const defaultMaxResponseBytes = options.maxResponseBytes ?? DEFAULT_MAX_RESPONSE_BYTES;
  const maxScopes = options.maxScopes !== undefined && Number.isInteger(options.maxScopes) && options.maxScopes > 0
    ? options.maxScopes
    : DEFAULT_MAX_SCOPES;
  const lifetimeSignal = options.signal;
  const sleep = options.sleep ?? sleepWithSignal;

  const scopes = new Map<string, ScopeBucket>();

  function getOrCreateBucket(scopeKey: string, at: number): ScopeBucket {
    let bucket = scopes.get(scopeKey);
    if (bucket) {
      bucket.lastTouchedAt = at;
      // 刷新 LRU 顺序
      scopes.delete(scopeKey);
      scopes.set(scopeKey, bucket);
      return bucket;
    }
    if (scopes.size >= maxScopes) {
      // 优先清理过期窗口后淘汰无活跃冷却且窗口为空的最老键，避免过期闲置桶挤掉活跃冷却桶
      let evictKey: string | undefined;
      for (const [key, item] of scopes) {
        pruneBucket(item, at);
        if (item.cooldownUntil <= at && item.timestamps.length - item.head === 0) {
          evictKey = key;
          break;
        }
      }
      if (evictKey === undefined) evictKey = scopes.keys().next().value;
      if (evictKey !== undefined) scopes.delete(evictKey);
    }
    bucket = {
      timestamps: [],
      head: 0,
      cooldownUntil: 0,
      cooldownStatus: null,
      consecutiveCooldownHits: 0,
      lastTouchedAt: at,
    };
    scopes.set(scopeKey, bucket);
    return bucket;
  }

  function pruneBucket(bucket: ScopeBucket, at: number): void {
    if (bucket.head < bucket.timestamps.length) {
      const last = bucket.timestamps[bucket.timestamps.length - 1]!;
      if (last > at) {
        // 大幅墙钟回拨（>= windowMs）时清空未来时间戳，避免窗口假满锁死；
        // 窗口内并发乱序或毫秒级微调则钳制到当前时刻，避免整桶配额计数被清零绕过。
        if (last - at >= windowMs) {
          bucket.timestamps.length = 0;
          bucket.head = 0;
          return;
        }
        for (let i = bucket.timestamps.length - 1; i >= bucket.head && bucket.timestamps[i]! > at; i--) {
          bucket.timestamps[i] = at;
        }
      }
    }
    while (bucket.head < bucket.timestamps.length && at - bucket.timestamps[bucket.head]! >= windowMs) {
      bucket.head += 1;
    }
    if (bucket.head > 64 && bucket.head * 2 >= bucket.timestamps.length) {
      bucket.timestamps.splice(0, bucket.head);
      bucket.head = 0;
    }
  }

  function cooldownRemainingMs(scopeKey: string, at = now()): number {
    const bucket = scopes.get(scopeKey);
    if (!bucket || bucket.cooldownUntil <= at) return 0;
    // 防时钟大幅回拨导致永久冷却
    if (bucket.cooldownUntil - at > maxCooldownMs) {
      bucket.cooldownUntil = at + maxCooldownMs;
    }
    return bucket.cooldownUntil - at;
  }

  function cooldownUntil(scopeKey: string, at = now()): number {
    const remaining = cooldownRemainingMs(scopeKey, at);
    return remaining > 0 ? at + remaining : 0;
  }

  function windowCount(scopeKey: string, at = now()): number {
    const bucket = scopes.get(scopeKey);
    if (!bucket) return 0;
    pruneBucket(bucket, at);
    return bucket.timestamps.length - bucket.head;
  }

  function quotaWaitMs(scopeKey: string, cap = defaultQuota, at = now()): number {
    if (cap === null || cap === undefined || !Number.isFinite(cap) || cap <= 0) return 0;
    const bucket = scopes.get(scopeKey);
    if (!bucket) return 0;
    pruneBucket(bucket, at);
    if (bucket.timestamps.length - bucket.head < cap) return 0;
    const oldest = bucket.timestamps[bucket.head]!;
    return Math.max(minQuotaWaitMs, Math.min(windowMs, oldest + windowMs - at));
  }

  function checkBlocked(
    scopeKey: string,
    opts: { cap?: number | null; at?: number } = {},
  ): HttpBlockDecision | null {
    const at = opts.at ?? now();
    const cdMs = cooldownRemainingMs(scopeKey, at);
    if (cdMs > 0) {
      const bucket = scopes.get(scopeKey);
      return {
        status: bucket?.cooldownStatus ?? 429,
        reason: 'cooldown',
        waitMs: cdMs,
      };
    }
    const effectiveCap = opts.cap !== undefined ? opts.cap : defaultQuota;
    const qWait = quotaWaitMs(scopeKey, effectiveCap, at);
    if (qWait > 0) {
      return {
        status: 429,
        reason: 'quota',
        waitMs: qWait,
      };
    }
    return null;
  }

  function recordRequest(scopeKey: string, at = now()): void {
    const bucket = getOrCreateBucket(scopeKey, at);
    pruneBucket(bucket, at);
    bucket.timestamps.push(at);
  }

  function recordCooldown(
    scopeKey: string,
    status: number,
    opts: { retryAfterHeader?: string | null; retryAfterMs?: number | null; floorMs?: number; at?: number } = {},
  ): number {
    const at = opts.at ?? now();
    const bucket = getOrCreateBucket(scopeKey, at);
    const floorMs = opts.floorMs ?? cooldownByStatus[status] ?? backoffBaseMs;
    const headerRetryAfter = opts.retryAfterHeader !== undefined
      ? parseRetryAfterMs(opts.retryAfterHeader, at, maxCooldownMs)
      : null;
    const explicitRetryAfter = opts.retryAfterMs !== undefined && opts.retryAfterMs !== null && Number.isFinite(opts.retryAfterMs) && opts.retryAfterMs > 0
      ? Math.min(maxCooldownMs, Math.round(opts.retryAfterMs))
      : null;
    const retryAfter = headerRetryAfter ?? explicitRetryAfter;

    const expWait = computeBackoffMs(bucket.consecutiveCooldownHits, {
      baseMs: floorMs,
      maxMs: maxCooldownMs,
      factor: backoffFactor,
      jitterRatio: cooldownJitterRatio,
      retryAfterMs: retryAfter,
      random,
    });
    const waitMs = Math.max(floorMs, Math.min(maxCooldownMs, expWait));
    bucket.consecutiveCooldownHits += 1;
    bucket.cooldownStatus = status;
    bucket.cooldownUntil = Math.max(bucket.cooldownUntil, at + waitMs);
    if (bucket.cooldownUntil - at > maxCooldownMs) {
      bucket.cooldownUntil = at + maxCooldownMs;
    }
    return bucket.cooldownUntil - at;
  }

  function noteSuccess(scopeKey: string, at = now()): void {
    const bucket = scopes.get(scopeKey);
    if (!bucket) return;
    bucket.lastTouchedAt = at;
    bucket.consecutiveCooldownHits = 0;
    if (bucket.cooldownUntil <= at) {
      bucket.cooldownStatus = null;
    }
  }

  function clearCooldown(scopeKey: string): void {
    const bucket = scopes.get(scopeKey);
    if (!bucket) return;
    bucket.cooldownUntil = 0;
    bucket.cooldownStatus = null;
    bucket.consecutiveCooldownHits = 0;
  }

  function noteResponse(
    scopeKey: string,
    response: Response,
    at = now(),
  ): { triggered: boolean; cooldownMs: number } {
    if (cooldownStatusSet.has(response.status)) {
      const cooldownMs = recordCooldown(scopeKey, response.status, {
        retryAfterHeader: response.headers.get('retry-after'),
        at,
      });
      return { triggered: true, cooldownMs };
    }
    if (response.ok) {
      noteSuccess(scopeKey, at);
    }
    return { triggered: false, cooldownMs: 0 };
  }

  async function guardedFetch(
    fetchImpl: HttpFetchLike,
    rawUrl: string,
    init: RequestInit = {},
    opts: GuardedFetchOptions = {},
  ): Promise<Response> {
    const scopeKey = opts.scopeKey ?? deriveScopeKey(rawUrl, opts.scopeMode ?? 'host');
    const blockedMode = opts.blockedMode ?? 'throw';
    const timeoutMs = opts.timeoutMs ?? defaultTimeoutMs;
    const maxBytes = opts.maxResponseBytes ?? defaultMaxResponseBytes;
    const enforceMaxBytes = opts.enforceMaxBytes ?? true;
    const maxRetries = opts.maxRetries !== undefined && Number.isInteger(opts.maxRetries) && opts.maxRetries > 0
      ? opts.maxRetries
      : 0;
    const retryStatusSet = new Set<number>(opts.retryOnStatuses ?? [429, 500, 502, 503, 504]);
    const maxRetryWaitMs = opts.maxRetryWaitMs ?? backoffMaxMs;

    const initSignal = init.signal ?? null;
    const optSignal = opts.signal ?? null;
    const parentSignals = [initSignal, optSignal, lifetimeSignal];
    const compositeParent = initSignal || optSignal || lifetimeSignal
      ? createBoundedSignal(parentSignals)
      : null;
    const anyParentAborted = (): boolean => Boolean(
      initSignal?.aborted || optSignal?.aborted || lifetimeSignal?.aborted,
    );

    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      if (compositeParent?.aborted) {
        throw new HttpGuardError('request_aborted', formatSanitizedHttpError(compositeParent.reason, { scope: scopeKey }), {
          scopeKey,
          cause: compositeParent.reason,
        });
      }

      const at = now();
      const blocked = checkBlocked(scopeKey, { cap: opts.quotaCap, at });
      if (blocked) {
        if (blockedMode === 'response') {
          return createBlockedResponse(blocked.status, blocked.waitMs);
        }
        throw new HttpGuardError(
          blocked.reason === 'cooldown' ? 'cooldown_active' : 'quota_exceeded',
          `[${scopeKey}] ${blocked.reason === 'cooldown' ? `熔断冷却中（HTTP ${blocked.status}）` : '超出本地滑动窗口配额'}，需等待 ${Math.ceil(blocked.waitMs / 1_000)}s`,
          { scopeKey, status: blocked.status, waitMs: blocked.waitMs },
        );
      }

      recordRequest(scopeKey, at);
      const attemptSignal = createBoundedSignal(parentSignals, timeoutMs);
      let response: Response;
      try {
        response = await fetchImpl(rawUrl, { ...init, signal: attemptSignal });
      } catch (cause) {
        const isAborted = anyParentAborted();
        const isTimeout = attemptSignal.aborted
          && !isAborted
          && attemptSignal.reason instanceof DOMException
          && attemptSignal.reason.name === 'TimeoutError';
        if (isAborted) {
          throw new HttpGuardError('request_aborted', formatSanitizedHttpError(cause, { scope: scopeKey }), {
            scopeKey,
            cause,
          });
        }
        if (attempt < maxRetries) {
          const waitMs = computeBackoffMs(attempt, {
            baseMs: backoffBaseMs,
            maxMs: maxRetryWaitMs,
            factor: backoffFactor,
            jitterRatio: backoffJitterRatio,
            random,
          });
          try {
            await sleep(waitMs, compositeParent);
          } catch (sleepErr) {
            throw new HttpGuardError('request_aborted', formatSanitizedHttpError(sleepErr, { scope: scopeKey }), {
              scopeKey,
              cause: sleepErr,
            });
          }
          continue;
        }
        throw new HttpGuardError(
          isTimeout ? 'request_timeout' : 'upstream_error',
          formatSanitizedHttpError(cause, { scope: scopeKey }),
          { scopeKey, cause },
        );
      }

      const noted = noteResponse(scopeKey, response, now());
      const canRetryStatus = attempt < maxRetries && retryStatusSet.has(response.status);
      if (canRetryStatus) {
        // 先读未截断的原始 Retry-After，若服务端要求的等待时长超过 maxRetryWaitMs 则直接返回响应，不截短强重
        const rawRetryAfterMs = parseRetryAfterMs(response.headers.get('retry-after'), now());
        const waitMs = noted.triggered
          ? noted.cooldownMs
          : rawRetryAfterMs !== null && rawRetryAfterMs > maxRetryWaitMs
            ? rawRetryAfterMs
            : computeBackoffMs(attempt, {
                baseMs: backoffBaseMs,
                maxMs: maxRetryWaitMs,
                factor: backoffFactor,
                jitterRatio: backoffJitterRatio,
                retryAfterMs: rawRetryAfterMs,
                random,
              });
        if (waitMs <= maxRetryWaitMs) {
          void response.body?.cancel().catch(() => undefined);
          try {
            await sleep(waitMs, compositeParent);
            // 防操作系统定时器提前 1–2ms 唤醒导致紧接着的下轮 checkBlocked 误触发冷却拒绝
            if (noted.triggered && !options.sleep) {
              const residual = cooldownRemainingMs(scopeKey, now());
              if (residual > 0 && residual <= 50) {
                await sleep(residual, compositeParent);
              }
            }
          } catch (sleepErr) {
            throw new HttpGuardError('request_aborted', formatSanitizedHttpError(sleepErr, { scope: scopeKey }), {
              scopeKey,
              cause: sleepErr,
            });
          }
          continue;
        }
      }

      if (enforceMaxBytes) {
        return boundedResponseStream(response, maxBytes);
      }
      return response;
    }

    throw new HttpGuardError('upstream_error', `[${scopeKey}] 请求重试次数已耗尽`, { scopeKey });
  }

  function snapshot(at = now()): HttpGuardSnapshot {
    const out: HttpGuardScopeSnapshot[] = [];
    for (const [scopeKey, bucket] of scopes) {
      pruneBucket(bucket, at);
      const remaining = cooldownRemainingMs(scopeKey, at);
      out.push({
        scopeKey,
        windowCount: bucket.timestamps.length - bucket.head,
        cooldownStatus: remaining > 0 ? bucket.cooldownStatus : null,
        cooldownUntil: remaining > 0 ? bucket.cooldownUntil : 0,
        cooldownRemainingMs: remaining,
        consecutiveCooldownHits: bucket.consecutiveCooldownHits,
      });
    }
    return { at, scopes: out };
  }

  return {
    scopeKeyForUrl: deriveScopeKey,
    windowCount,
    quotaWaitMs,
    cooldownUntil,
    cooldownRemainingMs,
    checkBlocked,
    recordRequest,
    recordCooldown,
    noteSuccess,
    clearCooldown,
    noteResponse,
    guardedFetch,
    snapshot,
  };
}

export type HttpGuard = ReturnType<typeof createHttpGuard>;
