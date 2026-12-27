import { ContractError } from '../contracts.ts';
import type { ModuleJsonReply, ModuleRequest, ModuleRoute } from '../module-routes.ts';
import type { LossBreaker } from './loss-breaker.ts';

const MAX_BODY_BYTES = 4 * 1024;

function requireSession(request: ModuleRequest): void {
  if (request.access !== 'session') throw new ContractError(403, 'read_only', '当日亏损熔断仅对登录的页面会话开放');
  if (request.url.search) throw new ContractError(400, 'invalid_query', '不接受查询参数');
}

export function lossBreakerRoutes(breaker: () => Pick<LossBreaker, 'view' | 'configure' | 'release'> | undefined): ModuleRoute[] {
  const ok = (body: unknown): ModuleJsonReply => ({ status: 200, body });
  const required = () => {
    const current = breaker();
    if (!current) throw new ContractError(503, 'loss_breaker_unavailable', '当日亏损熔断服务暂不可用');
    return current;
  };
  return [
    { method: 'GET', path: '/api/risk/loss-breaker', timeoutMs: 5_000, handle(request) {
      requireSession(request);
      return ok(required().view());
    } },
    { method: 'POST', path: '/api/risk/loss-breaker/config', timeoutMs: 10_000, async handle(request) {
      requireSession(request);
      return ok(required().configure(await request.readJson({ maxBytes: MAX_BODY_BYTES })));
    } },
    { method: 'POST', path: '/api/risk/loss-breaker/release', timeoutMs: 10_000, async handle(request) {
      requireSession(request);
      return ok(required().release(await request.readJson({ maxBytes: MAX_BODY_BYTES })));
    } },
  ];
}
