// 全局高危写操作二次校验客户端（Step-Up Auth，docs/security-audit.md）：
// - 仅在 JS 内存中保存短期 x-pa-stepup-token 与过期时间（严禁写入 localStorage / sessionStorage / cookie）；
// - 单飞弹窗协调：多个并发写请求同时命中 403 step_up_required 时只弹出一个验证窗，验证成功后统一唤醒原号重放；
// - 用户取消抛出 StepUpCancelledError（无数字 status，不继承 ApiError），使 RequestIds 保留原 requestId（L229 幂等红线）。
import type { StepUpIssueReply, StepUpMethod, StepUpTokenReply } from '../../../src/security/types.ts';
import { isStepUpScope, singleUse, type StepUpScope, type StepUpTokenScope, type TradingSetupScope } from '../../../src/security/step-up-scope.ts';

export type StepUpFactor = 'totp' | 'password';

export interface StepUpTokenRecord {
  readonly token: string;
  readonly expiresAt: number;
  readonly method: StepUpMethod;
}

export interface StepUpChallenge {
  readonly scope?: StepUpScope;
  readonly setupScope?: TradingSetupScope;
  readonly category?: string;
  readonly label?: string;
  readonly methods: readonly StepUpFactor[];
  readonly message?: string;
}

export interface ActiveStepUpPrompt {
  readonly scope: StepUpScope;
  readonly setupScope?: TradingSetupScope;
  readonly id: number;
  readonly category: string | null;
  readonly labels: readonly string[];
  readonly methods: readonly StepUpFactor[];
  readonly message: string;
  readonly pendingCount: number;
}

export type ParsedStepUpChallenge =
  | { readonly kind: 'challenge'; readonly challenge: StepUpChallenge }
  | { readonly kind: 'unrecoverable' };

/**
 * 用户主动取消全局二次校验弹窗时抛出的错误。
 * 刻意不继承 ApiError 且不带数字 status，确保 RequestIds.run() 等幂等容器保留原 requestId（L229）。
 */
export class StepUpCancelledError extends Error {
  readonly code = 'step_up_cancelled' as const;
  constructor(message = '已取消高危操作二次校验，未重发请求') {
    super(message);
    this.name = 'StepUpCancelledError';
  }
}

/**
 * 全局二次校验弹窗不可用或渲染异常时抛出的具名错误（前置门禁已拦截，零副作用）。
 * 刻意不继承 ApiError 且不带数字 status，确保 RequestIds.run() 等幂等容器保留原 requestId（L229），
 * 同时纳入 isPreDispatchAuthRejection() 立即释放待核对槽位，防止自锁（#85 P1-4）。
 */
export class StepUpUnavailableError extends Error {
  readonly code = 'step_up_unavailable' as const;
  constructor(message = '二次校验弹窗暂不可用，请刷新页面后重试') {
    super(message);
    this.name = 'StepUpUnavailableError';
  }
}

/** 校验已签发的 step-up 令牌方式是否满足目标接口允许的方式集合。 */
export function methodSatisfies(method: StepUpMethod, allowed: readonly StepUpFactor[]): boolean {
  if (method === 'totp' || method === 'recovery') return allowed.includes('totp');
  return allowed.includes('password');
}

function isStepUpFactor(value: unknown): value is StepUpFactor {
  return value === 'totp' || value === 'password';
}

/**
 * 解析后端 403 step_up_required 响应体：
 * - 当后端显式返回空 methods 数组（如 totp.json 异常 fail-closed 或无可用因子）时返回 unrecoverable，禁止弹窗循环。
 * - 当未携带 methods 字段时保守回退为 ['totp', 'password']。
 */
export function parseStepUpChallenge(body: unknown, fallbackMessage: string): ParsedStepUpChallenge {
  const obj = body !== null && typeof body === 'object' ? body as {
    scope?: unknown;
    category?: unknown;
    label?: unknown;
    methods?: unknown;
    message?: unknown;
  } : null;

  const category = typeof obj?.category === 'string' && obj.category.trim() ? obj.category.trim() : undefined;
  const label = typeof obj?.label === 'string' && obj.label.trim() ? obj.label.trim() : undefined;
  const message = typeof obj?.message === 'string' && obj.message.trim() ? obj.message.trim() : fallbackMessage;
  if (obj?.scope !== undefined && !isStepUpScope(obj.scope)) return { kind: 'unrecoverable' };
  const scope = obj?.scope;

  if (obj && 'methods' in obj && obj.methods !== undefined) {
    if (!Array.isArray(obj.methods)) return { kind: 'unrecoverable' };
    const methods: StepUpFactor[] = [];
    for (const item of obj.methods) {
      if (isStepUpFactor(item) && !methods.includes(item)) methods.push(item);
    }
    if (methods.length === 0) return { kind: 'unrecoverable' };
    return { kind: 'challenge', challenge: { category, label, methods, message, scope } };
  }

  return {
    kind: 'challenge',
    challenge: { category, label, methods: ['totp', 'password'], message, scope },
  };
}

/** 从后端 429 / 401 限流提示中提取退避秒数（如「请 30 秒后再试」「已锁定 60 秒」）。 */
export function parseStepUpLockSeconds(message: string, status?: number): number {
  const matched = /(?:请|已锁定)\s*(\d{1,5})\s*秒/.exec(message);
  if (matched) {
    const sec = Number(matched[1]);
    if (Number.isFinite(sec) && sec > 0) return sec;
  }
  return status === 429 ? 30 : 0;
}

/** 优先以服务端返回的相对 ttlMs 折算本地过期时刻，避免浏览器与服务端时钟偏差导致新令牌误判过期。 */
export function resolveStepUpExpiresAt(issued: { expiresAt: number; ttlMs?: number }, nowMs = Date.now()): number {
  if (typeof issued.ttlMs === 'number' && Number.isFinite(issued.ttlMs) && issued.ttlMs > 0) {
    return nowMs + issued.ttlMs;
  }
  return issued.expiresAt;
}

interface StepUpWaiter {
  readonly requiredMethods: readonly StepUpFactor[];
  readonly resolve: (record: StepUpTokenRecord) => void;
  readonly reject: (error: unknown) => void;
  cleanup: () => void;
}

interface ActiveFlight {
  readonly id: number;
  readonly scope: StepUpScope;
  readonly setupScope?: TradingSetupScope;
  category: string | null;
  labels: string[];
  methods: StepUpFactor[];
  message: string;
  readonly waiters: Set<StepUpWaiter>;
}

export interface StepUpClientOptions {
  readonly now?: () => number;
  readonly hasDocument?: () => boolean;
}

export function createStepUpClient(options: StepUpClientOptions = {}) {
  const now = options.now ?? (() => Date.now());
  const hasDocument = options.hasDocument ?? (() => typeof (globalThis as { document?: unknown }).document !== 'undefined');

  // 严格仅驻留 JS 内存：严禁读写 localStorage / sessionStorage / document.cookie。
  const cache = new Map<StepUpTokenScope, StepUpTokenRecord>();
  const tokenListeners = new Set<(record: StepUpTokenRecord | null) => void>();

  let hostListener: ((prompt: ActiveStepUpPrompt | null) => void) | null = null;
  let activeFlight: ActiveFlight | null = null;
  let nextFlightId = 0;

  function notifyTokenListeners(): void {
    for (const listener of tokenListeners) listener(cache.get('standard') ?? null);
  }

  function snapshotPrompt(flight: ActiveFlight | null): ActiveStepUpPrompt | null {
    if (!flight) return null;
    return {
      id: flight.id,
      scope: flight.scope,
      setupScope: flight.setupScope,
      category: flight.category,
      labels: [...flight.labels],
      methods: [...flight.methods],
      message: flight.message,
      pendingCount: flight.waiters.size,
    };
  }

  function emitHost(): void {
    hostListener?.(snapshotPrompt(activeFlight));
  }

  function getStepUpToken(at = now(), scope: StepUpTokenScope = 'standard'): StepUpTokenRecord | null {
    const cachedToken = cache.get(scope);
    if (!cachedToken) return null;
    if (at >= cachedToken.expiresAt) {
      cache.delete(scope);
      notifyTokenListeners();
      return null;
    }
    return cachedToken;
  }

  function setStepUpToken(token: string, expiresAt: number, method: StepUpMethod, scope: StepUpScope = 'standard'): void {
    if (!token || singleUse(scope)) return;
    cache.set(scope, { token, expiresAt, method });
    notifyTokenListeners();
  }

  function clearStepUpToken(): void {
    if (!cache.size) return;
    cache.clear();
    notifyTokenListeners();
  }

  function clearStepUpTokenIfMatches(token: string): void {
    for (const [scope, record] of cache) {
      if (record.token !== token) continue;
      cache.delete(scope);
      notifyTokenListeners();
    }
  }

  function subscribeStepUpToken(listener: (record: StepUpTokenRecord | null) => void): () => void {
    tokenListeners.add(listener);
    return () => { tokenListeners.delete(listener); };
  }

  function attachStepUpHost(listener: (prompt: ActiveStepUpPrompt | null) => void): () => void {
    hostListener = listener;
    if (activeFlight) listener(snapshotPrompt(activeFlight));
    return () => {
      if (hostListener === listener) hostListener = null;
    };
  }

  function settleAll(flight: ActiveFlight, outcome: { ok: true; record: StepUpTokenRecord } | { ok: false; error: unknown }): void {
    for (const waiter of flight.waiters) {
      waiter.cleanup();
      if (outcome.ok) {
        if (methodSatisfies(outcome.record.method, waiter.requiredMethods)) {
          waiter.resolve(outcome.record);
        } else {
          const onlyPassword = waiter.requiredMethods.includes('password') && !waiter.requiredMethods.includes('totp');
          waiter.reject(new StepUpUnavailableError(
            onlyPassword
              ? '当前校验方式不满足该高危操作要求，请使用登录密码重试'
              : '当前校验方式不满足该高危操作要求，请使用 TOTP 动态码或恢复码重试',
          ));
        }
      } else {
        waiter.reject(outcome.error);
      }
    }
    flight.waiters.clear();
  }

  function requestStepUp(challenge: StepUpChallenge, signal?: AbortSignal): Promise<StepUpTokenRecord> {
    if (signal?.aborted) {
      const reason = signal.reason instanceof Error ? signal.reason : new DOMException('请求已取消', 'AbortError');
      return Promise.reject(reason);
    }
    if (!hostListener && !hasDocument()) {
      return Promise.reject(new StepUpUnavailableError(challenge.message ?? '当前环境无法打开高危二次校验弹窗'));
    }

    const requiredMethods: StepUpFactor[] = challenge.methods.length > 0 ? [...challenge.methods] : ['totp', 'password'];
    const scope = challenge.scope ?? 'standard';
    if (activeFlight && (scope !== activeFlight.scope || challenge.setupScope !== activeFlight.setupScope || singleUse(scope))) {
      return Promise.reject(new StepUpUnavailableError('另一项操作正在验证，本次请求未发送。请完成验证后重新操作。'));
    }

    return new Promise<StepUpTokenRecord>((resolve, reject) => {
      const waiter: StepUpWaiter = {
        requiredMethods,
        resolve,
        reject,
        cleanup: () => {},
      };

      if (activeFlight) {
        if (challenge.label && !activeFlight.labels.includes(challenge.label)) {
          activeFlight.labels.push(challenge.label);
        }
        // 并发请求若存在更严格要求（如 totp 专属），收窄弹窗允许方式，一次验证覆盖全部挂起请求。
        const narrowed = activeFlight.methods.filter(method => requiredMethods.includes(method));
        if (narrowed.length > 0) activeFlight.methods = narrowed;
        activeFlight.waiters.add(waiter);
      } else {
        activeFlight = {
          id: ++nextFlightId,
          scope,
          setupScope: challenge.setupScope,
          category: challenge.category ?? null,
          labels: challenge.label ? [challenge.label] : [],
          methods: requiredMethods,
          message: challenge.message ?? '该高危写操作需要二次校验。',
          waiters: new Set([waiter]),
        };
      }

      const ownerFlight = activeFlight;
      if (signal) {
        const onAbort = () => {
          if (!ownerFlight.waiters.delete(waiter)) return;
          waiter.cleanup = () => {};
          const reason = signal.reason instanceof Error ? signal.reason : new DOMException('请求已取消', 'AbortError');
          waiter.reject(reason);
          if (activeFlight === ownerFlight) {
            if (ownerFlight.waiters.size === 0) activeFlight = null;
            emitHost();
          }
        };
        signal.addEventListener('abort', onAbort, { once: true });
        waiter.cleanup = () => signal.removeEventListener('abort', onAbort);
      }

      emitHost();
    });
  }

  function completeStepUp(record: StepUpTokenRecord, expectedFlightId?: number): boolean {
    if (expectedFlightId !== undefined && (!activeFlight || activeFlight.id !== expectedFlightId)) {
      return false;
    }
    setStepUpToken(record.token, record.expiresAt, record.method, activeFlight?.scope);
    const flight = activeFlight;
    activeFlight = null;
    emitHost();
    if (flight) settleAll(flight, { ok: true, record });
    return true;
  }

  function completeTradingSetup(issued: StepUpIssueReply, expectedFlightId: number, tradingMode: boolean): boolean {
    const flight = activeFlight;
    if (!flight || flight.id !== expectedFlightId || !flight.setupScope) return false;
    const extra = issued.tradingSetup;
    const valid = (item: StepUpTokenReply, cookie = false) =>
      (cookie ? item?.token === '' : typeof item?.token === 'string' && item.token.length > 0) &&
      Number.isFinite(item.ttlMs) && item.ttlMs > 0;
    if (!extra || !valid(issued, tradingMode) || (issued.tradingMode === true) !== tradingMode ||
        !valid(extra.leverage) || !valid(extra.strategy) ||
        new Set([issued.token, extra.leverage.token, extra.strategy.token]).size !== 3 ||
        !['totp', 'recovery', 'password'].includes(issued.method) || !methodSatisfies(issued.method, flight.methods)) {
      failStepUp(new StepUpUnavailableError('交易验证结果不完整，未重发请求，请重新验证'), expectedFlightId);
      return false;
    }
    const at = now();
    const record = (item: StepUpTokenReply): StepUpTokenRecord =>
      ({ token: item.token, expiresAt: resolveStepUpExpiresAt(item, at), method: issued.method });
    const records = { trade: record(issued), leverage: record(extra.leverage), strategy: record(extra.strategy) };
    // 不能把当前操作的定向令牌写入 standard/risk，也不能让迟到的签发结果唤醒新弹窗。
    if (tradingMode) cache.delete('trade');
    else cache.set('trade', records.trade);
    cache.set('leverage', records.leverage);
    cache.set('strategy', records.strategy);
    activeFlight = null;
    emitHost();
    settleAll(flight, { ok: true, record: records[flight.setupScope] });
    return true;
  }

  function cancelStepUp(message?: string, expectedFlightId?: number): void {
    if (expectedFlightId !== undefined && (!activeFlight || activeFlight.id !== expectedFlightId)) {
      return;
    }
    const flight = activeFlight;
    activeFlight = null;
    emitHost();
    if (flight) settleAll(flight, { ok: false, error: new StepUpCancelledError(message) });
  }

  function failStepUp(error: unknown, expectedFlightId?: number): void {
    if (expectedFlightId !== undefined && (!activeFlight || activeFlight.id !== expectedFlightId)) {
      return;
    }
    const flight = activeFlight;
    activeFlight = null;
    emitHost();
    if (flight) settleAll(flight, { ok: false, error });
  }

  function invalidateStepUpSession(error?: unknown): void {
    clearStepUpToken();
    const flight = activeFlight;
    if (!flight) return;
    activeFlight = null;
    emitHost();
    settleAll(flight, {
      ok: false,
      error: error ?? new StepUpCancelledError('登录会话已失效，请重新登录后再操作'),
    });
  }

  return {
    getStepUpToken,
    setStepUpToken,
    clearStepUpToken,
    clearStepUpTokenIfMatches,
    subscribeStepUpToken,
    attachStepUpHost,
    requestStepUp,
    completeStepUp,
    completeTradingSetup,
    cancelStepUp,
    failStepUp,
    invalidateStepUpSession,
  };
}

const defaultClient = createStepUpClient();

export const getStepUpToken = defaultClient.getStepUpToken;
export const setStepUpToken = defaultClient.setStepUpToken;
export const clearStepUpToken = defaultClient.clearStepUpToken;
export const clearStepUpTokenIfMatches = defaultClient.clearStepUpTokenIfMatches;
export const subscribeStepUpToken = defaultClient.subscribeStepUpToken;
export const attachStepUpHost = defaultClient.attachStepUpHost;
export const requestStepUp = defaultClient.requestStepUp;
export const completeStepUp = defaultClient.completeStepUp;
export const completeTradingSetup = defaultClient.completeTradingSetup;
export const cancelStepUp = defaultClient.cancelStepUp;
export const failStepUp = defaultClient.failStepUp;
export const invalidateStepUpSession = defaultClient.invalidateStepUpSession;
