import { tradeRequestOriginalWritePath, tradeRequestWritePath } from '../../src/trade-request.ts';
import { isDisplayRead, READ_CACHE } from '../../src/read-view.ts';
import { notifyReadSessionExpired } from './read-cache-events.ts';
import { invalidateMutationReads, invalidateReadViews, readDisplayView } from './read-view-client.ts';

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

// A write is a POST unless the route takes another method (e.g. PUT); either way it carries x-pa-executor.
export async function api<T>(path: string, { body, signal, timeoutMs = 15_000, method = 'POST', stepUpToken }: { body?: unknown; signal?: AbortSignal; timeoutMs?: number; method?: 'POST' | 'PUT'; stepUpToken?: string } = {}): Promise<T> {
  const controller = new AbortController();
  const verb = body === undefined ? 'GET' : method;
  const requestPathname = path.split('?', 1)[0];
  const originalWritePath = tradeRequestOriginalWritePath(requestPathname);
  const pathname = originalWritePath ?? requestPathname;
  const numberedWrite = verb !== 'GET' && originalWritePath !== undefined;
  const display = !numberedWrite && isDisplayRead(verb, pathname);
  const payload = body === undefined ? undefined : JSON.stringify(body);
  // Preview and apply share the same route. Only an explicit preview in the submitted JSON is read-only.
  const importPreview = verb === 'POST' && pathname === '/api/asset/import' && payload !== undefined && JSON.parse(payload)?.apply === false;
  const query = verb === 'POST' && /^\/api\/(?:preview|crossex\/preview|four-leg\/preview|native-spread\/(?:preview|request-status|refresh)|exdiv-arb\/(?:preview\/open|preview\/close|preview\/rebalance|refresh)|options\/(?:plans|custom-preview)|read-token\/lookup|var-screener\/watch|apyx\/refresh|cap-yt\/refresh|funding-arb\/refresh|varlighter\/(?:backtest|arb\/backtest|lead\/analyze|recording\/retention-preview)|monitor\/perpetual\/(?:price-history|depth|exit))$/.test(pathname);
  const writing = numberedWrite || (verb !== 'GET' && !display && !query && !importPreview);
  const key = display ? path + '\n' + verb + '\n' + (payload ?? '') : undefined;
  const readTimeout = importPreview ? '原表预览超时，请重新选择文件' : '数据读取超时，稍后自动重试';
  const timeout = () => new DOMException(writing ? '请求超时，结果未知；请刷新核对后再操作' : readTimeout, 'TimeoutError');
  const abort = () => controller.abort(signal?.reason);
  if (signal?.aborted) abort();
  else signal?.addEventListener('abort', abort, { once: true });
  const timer = setTimeout(() => controller.abort(timeout()), timeoutMs);
  async function request(known?: string): Promise<Response> {
    const headers: Record<string, string> = {};
    if (verb !== 'GET') {
      headers['content-type'] = 'application/json';
      headers['x-pa-executor'] = '1';
      if (stepUpToken) headers['x-pa-stepup-token'] = stepUpToken;
    }
    if (known) headers[READ_CACHE] = known;
    const response = await fetch(path, { method: verb === 'GET' ? undefined : verb, credentials: 'same-origin', signal: controller.signal, headers, body: payload });
    if (response.ok) return response;
    if (response.status === 401) {
      invalidateReadViews();
      notifyReadSessionExpired();
    } else if (key && [403, 404, 409, 423].includes(response.status)) invalidateReadViews(key);
    const data = await response.json().catch(() => null) as { message?: unknown; code?: unknown } | null;
    controller.signal.throwIfAborted();
    throw new ApiError(typeof data?.message === 'string' && data.message ? data.message : `请求失败（HTTP ${response.status}）`, response.status, typeof data?.code === 'string' ? data.code : undefined, data);
  }
  if (writing) invalidateMutationReads(pathname, false);
  try {
    if (key) return await readDisplayView<T>(key, request, controller.signal);
    const response = await request();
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
    return data as T;
  } catch (error) {
    if (controller.signal.aborted && controller.signal.reason instanceof Error) throw controller.signal.reason;
    throw error instanceof Error ? error : new Error(String(error));
  } finally {
    if (writing) invalidateMutationReads(pathname, true);
    clearTimeout(timer);
    signal?.removeEventListener('abort', abort);
  }
}

/** Submits the numbered request through the v1 route and keeps the original endpoint's response. */
export function writeTradeRequest<T>(path: `/api/${string}`, body: Record<string, unknown> & { requestId: string }, options: { timeoutMs?: number; signal?: AbortSignal } = {}) {
  return api<T>(tradeRequestWritePath(path), { ...options, body });
}
