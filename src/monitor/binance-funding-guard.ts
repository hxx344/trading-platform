// Binance USDS-M 永续资金费共享防护（/fapi/v1/fundingRate 与 /fapi/v1/fundingInfo）：
// Binance 官方对这两个接口共享独立 IP 限流桶：limit <= 200 为 500 次/5 分钟，limit > 200 骤降至 100 次/5 分钟，
// 超限后触发 WAF HTTP 403 且持续请求会延长封禁窗口。
// 本防护与全局 429/418 gate 隔离：403 仅冷却资金费端点，不影响 premiumIndex / klines 等价格与 K 线读取。
import { createBlockedResponse, createHttpGuard } from '../core/http-guard.ts';
import { boundedReply, BinanceCooldown } from './market-contract.ts';

/** Binance /fapi/v1/fundingRate 处于 500/5min 桶内的最大单页条数（>200 会落入 100/5min 严格限流）。 */
export const BINANCE_FUNDING_SAFE_LIMIT = 200;
/** Binance 资金费限流滚动窗口（5 分钟）。 */
export const BINANCE_FUNDING_WINDOW_MS = 300_000;
/** 触发 HTTP 403 后的最低冷却时长（5 分钟，给 WAF 滚动窗口自然清空）。 */
export const BINANCE_FUNDING_403_COOLDOWN_MS = 300_000;
/** 冷却上限（15 分钟），防止异常 Retry-After 或时钟回拨永久冻结。 */
export const BINANCE_FUNDING_MAX_COOLDOWN_MS = 900_000;
/** 后台全市场归档在 5 分钟窗口内最多使用的请求配额，为原油资金费与 fundingInfo 留出 200 次余量。 */
export const BINANCE_FUNDING_BACKGROUND_BUDGET = 300;
/** 全进程 5 分钟总请求护栏（低于 Binance 500/5min 上限）。 */
export const BINANCE_FUNDING_TOTAL_BUDGET = 460;

const BINANCE_HOST = 'fapi.binance.com';
const FUNDING_RATE_PATH = '/fapi/v1/fundingRate';
const FUNDING_INFO_PATH = '/fapi/v1/fundingInfo';
const BINANCE_FUNDING_SCOPE = 'fapi.binance.com:/fapi/v1/funding';
const MIN_QUOTA_WAIT_MS = 5_000;

export type BinanceFundingPriority = 'high' | 'background';
export type BinanceFundingBlockedMode = 'throw' | 'response';
export type FetchLike = (url: string, init: RequestInit) => Promise<Response>;

export interface BinanceFundingGuardOptions {
  now?: () => number;
  safeLimit?: number;
  windowMs?: number;
  cooldown403Ms?: number;
  maxCooldownMs?: number;
  backgroundBudget?: number;
  totalBudget?: number;
}

export interface BinanceFundingWrapOptions {
  priority?: BinanceFundingPriority;
  mode?: BinanceFundingBlockedMode;
}

export function isBinanceFundingUrl(raw: string): boolean {
  try {
    const parsed = new URL(raw);
    return parsed.hostname === BINANCE_HOST && (parsed.pathname === FUNDING_RATE_PATH || parsed.pathname === FUNDING_INFO_PATH);
  } catch {
    return false;
  }
}

export function createBinanceFundingGuard({
  now = Date.now,
  safeLimit = BINANCE_FUNDING_SAFE_LIMIT,
  windowMs = BINANCE_FUNDING_WINDOW_MS,
  cooldown403Ms = BINANCE_FUNDING_403_COOLDOWN_MS,
  maxCooldownMs = BINANCE_FUNDING_MAX_COOLDOWN_MS,
  backgroundBudget = BINANCE_FUNDING_BACKGROUND_BUDGET,
  totalBudget = BINANCE_FUNDING_TOTAL_BUDGET,
}: BinanceFundingGuardOptions = {}) {
  const guard = createHttpGuard({
    now,
    windowMs,
    minQuotaWaitMs: MIN_QUOTA_WAIT_MS,
    maxCooldownMs,
    cooldownStatuses: [403],
    cooldownByStatus: { 403: cooldown403Ms },
    backoffFactor: 1,
    cooldownJitterRatio: 0,
  });

  function cooldownRemainingMs(at = now()): number {
    return guard.cooldownRemainingMs(BINANCE_FUNDING_SCOPE, at);
  }

  function blockReason(at: number, priority: BinanceFundingPriority): { status: 403 | 429; waitMs: number } | null {
    const cap = priority === 'background' ? backgroundBudget : totalBudget;
    const blocked = guard.checkBlocked(BINANCE_FUNDING_SCOPE, { cap, at });
    if (!blocked) return null;
    return {
      status: blocked.status === 403 ? 403 : 429,
      waitMs: blocked.waitMs,
    };
  }

  function recordRequest(at = now()): void {
    guard.recordRequest(BINANCE_FUNDING_SCOPE, at);
  }

  function noteResponse(response: Response, at = now()): void {
    if (response.status !== 403) return;
    guard.noteResponse(BINANCE_FUNDING_SCOPE, response, at);
  }

  function wrapFetch(fetchImpl: FetchLike, { priority = 'high', mode = 'response' }: BinanceFundingWrapOptions = {}): FetchLike {
    return async (rawUrl: string, init: RequestInit = {}): Promise<Response> => {
      let parsed: URL;
      try { parsed = new URL(rawUrl); } catch { return fetchImpl(rawUrl, init); }
      if (parsed.hostname !== BINANCE_HOST || (parsed.pathname !== FUNDING_RATE_PATH && parsed.pathname !== FUNDING_INFO_PATH)) {
        return fetchImpl(rawUrl, init);
      }

      const failBlocked = (blocked: { status: 403 | 429; waitMs: number }): Response => {
        if (mode === 'throw') throw new BinanceCooldown(blocked.status);
        return createBlockedResponse(blocked.status, blocked.waitMs);
      };

      const rawLimit = parsed.pathname === FUNDING_RATE_PATH ? Number(parsed.searchParams.get('limit')) : NaN;
      const needsSplit = parsed.pathname === FUNDING_RATE_PATH && Number.isSafeInteger(rawLimit) && rawLimit > safeLimit;

      const sendOnce = async (targetUrl: string): Promise<Response> => {
        init.signal?.throwIfAborted();
        const at = now();
        const blocked = blockReason(at, priority);
        if (blocked) return failBlocked(blocked);
        recordRequest(at);
        const response = await fetchImpl(targetUrl, init);
        noteResponse(response, now());
        if (!response.ok) void response.body?.cancel().catch(() => undefined);
        return response;
      };

      if (!needsSplit) return sendOnce(rawUrl);

      const hasStart = parsed.searchParams.has('startTime');
      const startParam = hasStart ? Number(parsed.searchParams.get('startTime')) : NaN;
      const hasEnd = parsed.searchParams.has('endTime');
      const endParam = hasEnd ? Number(parsed.searchParams.get('endTime')) : NaN;
      const canPaginate = hasStart && Number.isSafeInteger(startParam) && (!hasEnd || Number.isSafeInteger(endParam));

      const pageUrl = new URL(parsed.href);
      pageUrl.searchParams.set('limit', String(safeLimit));
      const firstResponse = await sendOnce(pageUrl.href);
      if (!firstResponse.ok) return firstResponse;

      const firstRows: unknown = await boundedReply(firstResponse).json();
      if (!Array.isArray(firstRows) || firstRows.length < safeLimit) {
        return Response.json(firstRows, { status: firstResponse.status });
      }
      if (!canPaginate) {
        throw new Error('Binance funding pagination requires startTime when limit exceeds safeLimit');
      }

      // 首页恰好满 safeLimit 且调用方请求了更大 limit：向前续页凑齐原请求的页大小，任一续页失败立即报错不返回残页（L093）。
      const merged: unknown[] = [...firstRows];
      const maxPages = Math.ceil(rawLimit / safeLimit);
      let cursor = startParam;

      for (let page = 1; page < maxPages && merged.length < rawLimit; page++) {
        const last = merged[merged.length - 1] as { fundingTime?: unknown } | undefined;
        const lastTime = Number(last?.fundingTime);
        if (!Number.isSafeInteger(lastTime) || lastTime < cursor) {
          throw new Error('Binance funding pagination did not advance');
        }
        const nextCursor = lastTime + 1;
        if (hasEnd && nextCursor > endParam) break;
        cursor = nextCursor;

        const pageLimit = Math.min(safeLimit, rawLimit - merged.length);
        pageUrl.searchParams.set('startTime', String(cursor));
        pageUrl.searchParams.set('limit', String(pageLimit));

        const nextResponse = await sendOnce(pageUrl.href);
        if (!nextResponse.ok) return nextResponse;

        const nextRows: unknown = await boundedReply(nextResponse).json();
        if (!Array.isArray(nextRows)) throw new Error('Invalid Binance funding page');
        if (!nextRows.length) break;
        let prevRowTime = cursor;
        for (const item of nextRows) {
          const rowTime = Number((item as { fundingTime?: unknown } | null)?.fundingTime);
          if (!Number.isSafeInteger(rowTime) || rowTime < prevRowTime) {
            throw new Error('Binance funding pagination did not advance');
          }
          prevRowTime = rowTime;
        }
        merged.push(...nextRows);
        if (nextRows.length < pageLimit) break;
      }

      return Response.json(merged, { status: firstResponse.status });
    };
  }

  return {
    get cooldownUntil(): number { return guard.cooldownUntil(BINANCE_FUNDING_SCOPE); },
    cooldownRemainingMs,
    windowCount: () => guard.windowCount(BINANCE_FUNDING_SCOPE, now()),
    /** 在共享请求路径（如 shared-reads / exchanges）调用前检查冷却与预算；命中的话直接抛出 BinanceCooldown。 */
    beforeRequest(priority: BinanceFundingPriority = 'high'): void {
      const at = now();
      const blocked = blockReason(at, priority);
      if (blocked) throw new BinanceCooldown(blocked.status);
      recordRequest(at);
    },
    noteResponse,
    wrapFetch,
  };
}

export type BinanceFundingGuard = ReturnType<typeof createBinanceFundingGuard>;
