import { tradeRequestOriginalWritePath, tradeRequestWritePath } from '../../src/trade-request.ts';
import { expireTradeSession, observeTradeSession, tradeSession } from './shared/trade-session.ts';
import { stepUpScope } from '../../src/security/step-up-scope.ts';
import type { StepUpIssueReply } from '../../src/security/types.ts';
import { isDisplayRead, READ_CACHE } from '../../src/read-view.ts';
import { notifyReadSessionExpired } from './shared/read-cache-events.ts';
import { invalidateMutationReads, invalidateReadViews, readDisplayView } from './shared/read-view-client.ts';
import {
  clearStepUpToken,
  clearStepUpTokenIfMatches,
  getStepUpToken,
  invalidateStepUpSession,
  methodSatisfies,
  parseStepUpChallenge,
  requestStepUp,
  resolveStepUpExpiresAt,
  StepUpCancelledError,
  StepUpUnavailableError,
} from './shared/step-up-client.ts';
import {
  getTradingModeRevision,
  notifyTradingModeCleared,
  notifyTradingModeClearedIfUnchanged,
  notifyTradingModeIssued,
} from './shared/trading-mode-state.ts';

// Requests to this service. Every write carries the x-pa-executor header the server requires, besides the session cookie;
// ApiError carries any HTTP status and error body. Numbered writes look up ambiguous results using the original number.

export class ApiError extends Error {
  status: number;
  code: string | undefined;
  /** The parsed error body, for callers that read fields besides code and message. */
  body: unknown;
  constructor(message: string, status: number, code?: string, body?: unknown) { super(message); this.status = status; this.code = code; this.body = body; }
}

const hasId = (value: unknown): value is string => typeof value === 'string' && value.trim() !== '';
// 仅标记本页已成功开启过新一轮交易模式，不能用来授权。迟到的旧挑战仍须由服务端复核。
let tradingVerification: object | null = null;

export function isJobConfirmation(value: unknown): boolean {
  const reply = value as { accepted?: unknown; job?: { id?: unknown } } | null;
  return reply?.accepted === true && hasId(reply.job?.id);
}

export function isFourLegConfirmation(value: unknown): boolean {
  const reply = value as { accepted?: unknown; group?: unknown; jobs?: { id?: unknown }[] } | null;
  if (reply?.accepted !== true || !hasId(reply.group) || !Array.isArray(reply.jobs) || reply.jobs.length !== 2) return false;
  const [first, second] = reply.jobs;
  return hasId(first?.id) && hasId(second?.id) && first.id !== second.id;
}

type WriteOptions = { signal?: AbortSignal; timeoutMs?: number; canReplay?: () => boolean };

// A write is a POST unless the route takes another method (e.g. PUT); either way it carries x-pa-executor.
export async function api<T>(path: string, { body, signal, timeoutMs = 15_000, method = 'POST', stepUpToken, canReplay }:
  WriteOptions & { body?: unknown; method?: 'POST' | 'PUT'; stepUpToken?: string } = {}): Promise<T> {
  const verb = body === undefined ? 'GET' : method;
  const requestPathname = path.split('?', 1)[0];
  const originalWritePath = tradeRequestOriginalWritePath(requestPathname);
  const pathname = originalWritePath ?? requestPathname;
  const numberedWrite = verb !== 'GET' && originalWritePath !== undefined;
  // Capture before any asynchronous Step-Up. The server also checks the active cookie on replay.
  const session = numberedWrite || pathname === '/api/security/step-up' || pathname === '/api/trade-requests/v1/status'
    || pathname.startsWith('/api/varlighter/commands/v1/') || pathname === '/api/jobs/review-handoff'
    || pathname.startsWith('/api/mev/transactions/') || pathname === '/api/options/review' || pathname === '/api/jobs/handoffs' || pathname === '/api/jobs/review-login'
    ? tradeSession() : undefined;
  const display = !numberedWrite && isDisplayRead(verb, pathname);
  const payload = body === undefined ? undefined : JSON.stringify(body);
  // Preview and apply share the same route. Only an explicit preview in the submitted JSON is read-only.
  const importPreview = verb === 'POST' && pathname === '/api/asset/import' && payload !== undefined && JSON.parse(payload)?.apply === false;
  const query = verb === 'POST' && /^\/api\/(?:preview|crossex\/(?:preview|balance-preview|rebalance-preview)|four-leg\/preview|native-spread\/(?:preview|request-status|refresh)|exdiv-arb\/(?:preview\/cross|preview\/open|preview\/close|preview\/rebalance|refresh|bitget-koru\/(?:refresh|preview\/(?:open|close|rebalance|repair)))|options\/(?:plans|custom-preview)|read-token\/lookup|var-screener\/watch|apyx\/refresh|cap-yt\/refresh|funding-arb\/refresh|onchain-discount\/refresh|analytics\/external-arb\/sync|varlighter\/(?:backtest|arb\/backtest|lead\/analyze|recording\/retention-preview)|monitor\/perpetual\/(?:price-history|depth|exit)|security\/audit\/verify|update\/check)$/.test(pathname);
  const writing = numberedWrite || (verb !== 'GET' && !display && !query && !importPreview);
  const key = display ? path + '\n' + verb + '\n' + (payload ?? '') : undefined;
  const readTimeout = importPreview ? '原表预览超时，请重新选择文件' : '数据读取超时，稍后自动重试';
  const timeout = () => new DOMException(writing ? '请求超时，结果未知；请刷新核对后再操作' : readTimeout, 'TimeoutError');

  const isApiWrite = verb !== 'GET' && pathname.startsWith('/api/');
  const isStepUpEndpoint = pathname === '/api/security/step-up';
  const isLogoutEndpoint = pathname === '/api/session/logout' || pathname === '/api/session/logout-all';
  const isTradingExitEndpoint = pathname === '/api/security/trading-mode/exit';
  const isPolicyRevokeEndpoint = ['/api/security/totp/disable', '/api/security/totp/confirm',
    '/api/security/totp/regenerate-recovery', '/api/security/settings'].includes(pathname);
  const revokesStepUp = isTradingExitEndpoint || isPolicyRevokeEndpoint;

  async function sendOnce(controller: AbortController, known?: string, token?: string): Promise<Response> {
    const attemptRev = getTradingModeRevision();
    const headers: Record<string, string> = {};
    if (verb !== 'GET') {
      headers['content-type'] = 'application/json';
      headers['x-pa-executor'] = '1';
      if (token) headers['x-pa-stepup-token'] = token;
    }
    if (session) headers['x-pa-trade-session'] = session;
    if (known) headers[READ_CACHE] = known;
    const response = await fetch(path, { method: verb === 'GET' ? undefined : verb, credentials: 'same-origin', signal: controller.signal, headers, body: payload });
    if (pathname === '/api/shell' && (response.ok || response.status === 304)) observeTradeSession(response.headers.get('x-pa-trade-session'));
    if (response.ok) {
      if (isLogoutEndpoint || isPolicyRevokeEndpoint) {
        tradingVerification = null;
        notifyTradingModeCleared();
      } else if (isTradingExitEndpoint) {
        tradingVerification = null;
        notifyTradingModeClearedIfUnchanged(attemptRev);
      }
      if (isLogoutEndpoint) invalidateStepUpSession();
      else if (revokesStepUp) clearStepUpToken();
      return response;
    }
    const data = await response.json().catch(() => null) as { message?: unknown; code?: unknown } | null;
    controller.signal.throwIfAborted();
    const errorCode = typeof data?.code === 'string' ? data.code : undefined;
    const errorMessage = typeof data?.message === 'string' && data.message ? data.message : `请求失败（HTTP ${response.status}）`;
    const apiError = new ApiError(errorMessage, response.status, errorCode, data);
    if (response.status === 403 && errorCode === 'trade_session_changed') {
      tradingVerification = null;
      notifyTradingModeCleared();
      invalidateReadViews();
      invalidateStepUpSession(apiError);
      expireTradeSession();
    } else if (response.status === 401) {
      // POST /api/security/step-up 验证码/密码输入错误返回 401 step_up_failed，会话仍有效，不得误判会话过期。
      if (!(isStepUpEndpoint && errorCode === 'step_up_failed')) {
        tradingVerification = null;
        notifyTradingModeCleared();
        invalidateReadViews();
        notifyReadSessionExpired();
        invalidateStepUpSession(apiError);
      }
    } else if (isLogoutEndpoint && errorCode === 'session_not_persisted') {
      tradingVerification = null;
      notifyTradingModeCleared();
      invalidateStepUpSession();
    } else if (isTradingExitEndpoint && errorCode === 'trading_mode_exit_not_persisted') {
      tradingVerification = null;
      clearStepUpToken();
      notifyTradingModeClearedIfUnchanged(attemptRev);
    } else if (key && [403, 404, 409, 423].includes(response.status)) {
      invalidateReadViews(key);
    }
    throw apiError;
  }

  async function executeAttempt(token?: string): Promise<T> {
    const controller = new AbortController();
    const abort = () => controller.abort(signal?.reason);
    if (signal?.aborted) abort();
    else signal?.addEventListener('abort', abort, { once: true });
    const timer = setTimeout(() => controller.abort(timeout()), timeoutMs);
    try {
      const response = await sendOnce(controller, undefined, token);
      const data = await response.json().catch(() => null);
      controller.signal.throwIfAborted();
      // A numbered write needs a readable business reply. An ambiguous response is checked by the caller using the original ID.
      if (numberedWrite && (response.status !== 200 || data === null || typeof data !== 'object' ||
          Array.isArray(data) || Object.keys(data).length === 0 ||
          (pathname === '/api/confirm' && !isJobConfirmation(data)) ||
          (pathname === '/api/four-leg/confirm' && !isFourLegConfirmation(data)))) {
        throw new Error('响应无法解析，结果未知；请刷新核对后再操作');
      }
      // Legacy writes also allow explicit empty answers (204 or content-length: 0).
      if (data === null) {
        if (writing && (response.status === 204 || response.headers.get('content-length') === '0')) return {} as T;
        if (writing) throw new Error('响应无法解析，结果未知；请刷新核对后再操作');
        throw new Error(importPreview ? '未收到预览结果，请重新选择文件' : '响应无法解析，稍后自动重试');
      }
      if (isStepUpEndpoint && (data as { tradingMode?: unknown }).tradingMode === true) {
        tradingVerification = {};
        notifyTradingModeIssued(resolveStepUpExpiresAt(data as StepUpIssueReply));
      }
      return data as T;
    } catch (error) {
      if (controller.signal.aborted && controller.signal.reason instanceof Error) throw controller.signal.reason;
      throw error instanceof Error ? error : new Error(String(error));
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener('abort', abort);
    }
  }

  if (writing) invalidateMutationReads(pathname, false);
  try {
    if (key) {
      const controller = new AbortController();
      const abort = () => controller.abort(signal?.reason);
      if (signal?.aborted) abort();
      else signal?.addEventListener('abort', abort, { once: true });
      const timer = setTimeout(() => controller.abort(timeout()), timeoutMs);
      try {
        return await readDisplayView<T>(key, known => sendOnce(controller, known), controller.signal);
      } catch (error) {
        if (controller.signal.aborted && controller.signal.reason instanceof Error) throw controller.signal.reason;
        throw error instanceof Error ? error : new Error(String(error));
      } finally {
        clearTimeout(timer);
        signal?.removeEventListener('abort', abort);
      }
    }

    const action = pathname === '/api/crossex/control' && payload ? JSON.parse(payload)?.action : undefined;
    const scope = stepUpScope(pathname, action);
    const modeAtStart = tradingVerification;
    const tradingRevAtAttempt = getTradingModeRevision();
    const useToken = isApiWrite && !isStepUpEndpoint;
    const cachedAtStart = useToken ? getStepUpToken(undefined, scope) : null;
    const initialToken = useToken ? (stepUpToken ?? cachedAtStart?.token) : undefined;
    try {
      return await executeAttempt(initialToken);
    } catch (error) {
      const canStepUp = isApiWrite
        && !isStepUpEndpoint
        && error instanceof ApiError
        && error.status === 403
        && error.code === 'step_up_required';
      if (!canStepUp) throw error;

      const parsed = parseStepUpChallenge(error.body, error.message);
      if (parsed.kind === 'unrecoverable') {
        if (initialToken) clearStepUpTokenIfMatches(initialToken);
        throw error;
      }

      // 若本次已携带内存令牌且其方式在允许列表中却仍遭拒，说明服务端已过期/吊销，立即清理内存缓存。
      if (initialToken && (!cachedAtStart || stepUpToken !== undefined || methodSatisfies(cachedAtStart.method, parsed.challenge.methods))) {
        clearStepUpTokenIfMatches(initialToken);
      }

      const challengeScope = parsed.challenge.scope ?? scope;
      if (challengeScope === 'trade' && tradingVerification === modeAtStart) {
        notifyTradingModeClearedIfUnchanged(tradingRevAtAttempt);
      }

      // 只复用并发验证刚写入的令牌或新一轮交易模式，避免旧令牌耗掉唯一重放机会。
      const freshCached = getStepUpToken(undefined, challengeScope);
      let replayToken: string;
      if (scope === 'trade' && parsed.challenge.scope === 'trade' && tradingVerification && tradingVerification !== modeAtStart) {
        replayToken = '';
      } else if (freshCached && freshCached.token !== initialToken && freshCached !== cachedAtStart &&
          methodSatisfies(freshCached.method, parsed.challenge.methods)) {
        replayToken = freshCached.token;
      } else {
        try {
          const verified = await requestStepUp({
            ...parsed.challenge, scope: challengeScope,
          }, signal);
          replayToken = verified.token;
        } catch (stepUpError) {
          if (
            signal?.aborted
            && !(stepUpError instanceof StepUpCancelledError)
            && !(stepUpError instanceof StepUpUnavailableError)
            && !(stepUpError instanceof ApiError)
          ) {
            throw new StepUpCancelledError('请求已取消，未重发高危写请求');
          }
          throw stepUpError;
        }
      }

      if (signal?.aborted) {
        throw new StepUpCancelledError('请求已取消，未重发高危写请求');
      }
      if (canReplay && canReplay() !== true) {
        throw new StepUpCancelledError('操作现场已过期或变化，未重发请求，请刷新后重新确认');
      }

      // 原号重放（最多 1 次）：严格保留完全相同的 path / method / payload（含 requestId）/ headers / signal。
      try {
        return await executeAttempt(replayToken);
      } catch (replayError) {
        if (replayError instanceof ApiError && replayError.status === 403 && replayError.code === 'step_up_required') {
          clearStepUpTokenIfMatches(replayToken);
        }
        throw replayError;
      }
    }
  } finally {
    if (writing) invalidateMutationReads(pathname, true);
  }
}

/** Submits the numbered request through the v1 route and keeps the original endpoint's response. */
export function writeTradeRequest<T>(path: `/api/${string}`, body: Record<string, unknown> & { requestId: string }, options: WriteOptions = {}) {
  return api<T>(tradeRequestWritePath(path), { ...options, body });
}
