// 全平台总览驾驶舱与一键全局急停 HTTP 路由（docs/global-risk.md）：
// - 所有 /api/risk/* 接口均为登录页面会话专属（不在 READ_TOKEN_ROUTES，处理器内二次校验 access === 'session'）
// - POST /api/risk/kill-switch 由 src/http.ts 强制校验登录会话 + x-pa-executor: 1 + application/json
import { ContractError, exactKeys } from '../contracts.ts';
import type { ModuleHttp, ModuleJsonReply, ModuleRequest } from '../module-routes.ts';
import type { CredentialReuseView } from './credential-reuse.ts';
import type { GlobalRiskOverview } from './global-risk.ts';
import type { KillSwitchEvent, KillSwitchTriggerInput } from './kill-switch.ts';
import { lossBreakerRoutes } from './loss-breaker-http.ts';
import type { LossBreaker } from './loss-breaker.ts';

export interface CockpitHttpViews {
  overview(signal: AbortSignal): Promise<GlobalRiskOverview>;
  killSwitch(input: KillSwitchTriggerInput, sessionId: string): Promise<KillSwitchEvent>;
  killSwitchHistory(limit: number): { items: KillSwitchEvent[]; storeError: string | null };
  credentialReuseView?(): CredentialReuseView;
  credentialReuseUpdate?(body: unknown): CredentialReuseView;
  lossBreaker?: Pick<LossBreaker, 'view' | 'configure' | 'release'>;
}

const MAX_KILL_SWITCH_BYTES = 8 * 1024;
const ok = (body: unknown): ModuleJsonReply => ({ status: 200, body });

function requireSession(request: ModuleRequest, message: string): string {
  if (request.access !== 'session') {
    throw new ContractError(403, 'read_only', message);
  }
  return request.sessionId;
}

export function cockpitHttp(views: CockpitHttpViews | undefined): ModuleHttp {
  const unavailable = (): ModuleJsonReply => ({
    status: 503,
    body: { code: 'cockpit_unavailable', message: '总览驾驶舱服务暂不可用' },
  });
  return {
    key: 'cockpit',
    enabled: () => views !== undefined,
    routes: [
      {
        method: 'GET',
        path: '/api/risk/overview',
        timeoutMs: 10_000,
        async handle(request) {
          requireSession(request, '全平台风险总览仅对登录的页面会话开放');
          if (request.url.search) {
            return { status: 400, body: { code: 'invalid_query', message: '不接受查询参数' } };
          }
          if (!views) return unavailable();
          return ok(await views.overview(request.signal));
        },
      },
      {
        method: 'POST',
        path: '/api/risk/kill-switch',
        timeoutMs: 25_000,
        async handle(request) {
          const sessionId = requireSession(request, '一键全局急停仅对登录的页面会话开放');
          if (!views) return unavailable();
          const body = exactKeys(
            await request.readJson({ maxBytes: MAX_KILL_SWITCH_BYTES }),
            ['confirmPhrase', 'requestId'],
            ['reason', 'modules'],
          );
          return ok(await views.killSwitch({
            confirmPhrase: body.confirmPhrase,
            requestId: body.requestId,
            reason: body.reason,
            modules: body.modules,
          }, sessionId));
        },
      },
      {
        method: 'GET',
        path: '/api/risk/kill-switch/history',
        timeoutMs: 5_000,
        handle(request) {
          requireSession(request, '急停记录仅对登录的页面会话开放');
          if (!views) return unavailable();
          for (const key of request.url.searchParams.keys()) {
            if (key !== 'limit') {
              return { status: 400, body: { code: 'invalid_query', message: `不支持的查询参数：${key}` } };
            }
          }
          const rawLimit = request.url.searchParams.get('limit');
          let limit = 20;
          if (rawLimit !== null) {
            if (!/^\d{1,2}$/.test(rawLimit) || Number(rawLimit) < 1 || Number(rawLimit) > 50) {
              return { status: 400, body: { code: 'invalid_limit', message: 'limit 须为 1–50 的整数' } };
            }
            limit = Number(rawLimit);
          }
          return ok(views.killSwitchHistory(limit));
        },
      },
      {
        method: 'GET',
        path: '/api/credential-reuse',
        timeoutMs: 5_000,
        handle(request) {
          requireSession(request, '跨模块 API 复用配置仅对登录的页面会话开放');
          if (request.url.search) {
            return { status: 400, body: { code: 'invalid_query', message: '不接受查询参数' } };
          }
          if (!views?.credentialReuseView) return unavailable();
          return ok(views.credentialReuseView());
        },
      },
      {
        method: 'POST',
        path: '/api/credential-reuse',
        timeoutMs: 5_000,
        async handle(request) {
          requireSession(request, '跨模块 API 复用配置仅对登录的页面会话开放');
          if (!views?.credentialReuseUpdate) return unavailable();
          const body = await request.readJson({ maxBytes: MAX_KILL_SWITCH_BYTES });
          return ok(views.credentialReuseUpdate(body));
        },
      },
      ...lossBreakerRoutes(() => views?.lossBreaker),
    ],
  };
}
