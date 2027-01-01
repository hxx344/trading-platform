import { ContractError, VENUES, exactKeys, type Venue } from './contracts.ts';
import type { Executor } from './executor.ts';
import type { ModuleHttp, ModuleJsonReply, ModuleRequest } from './module-routes.ts';

type ExecutionHttp = Pick<Executor, 'observe' | 'preview' | 'publicPreview' | 'confirm' | 'previewFourLeg' |
  'publicFourLegPreview' | 'confirmFourLeg' | 'jobView' | 'adoptStrategy' | 'confirmNotCreated' |
  'releaseStrategy' | 'requestStop' | 'acknowledge' | 'handoffs' | 'reviewHandoff' | 'reviewLogin'>;

const ok = (body: unknown): ModuleJsonReply => ({ status: 200, body });

function sessionId(request: ModuleRequest): string {
  if (request.access !== 'session') throw new ContractError(401, 'session', '需要登录');
  return request.sessionId;
}

/** Shared execution endpoints. Strategy-specific reads and commands are mounted separately. */
export function executionHttp(executor: ExecutionHttp): ModuleHttp {
  return {
    key: 'execution',
    enabled: () => true,
    routes: [
      { method: 'POST', path: '/api/jobs/review-login', async handle(request) {
        return ok(executor.reviewLogin(await request.readJson(), sessionId(request)));
      } },
      { method: 'GET', path: '/api/jobs/handoffs', handle(request) {
        sessionId(request);
        return ok(executor.handoffs(Number(request.url.searchParams.get('after') ?? 0)));
      } },
      { method: 'POST', path: '/api/jobs/review-handoff', async handle(request) {
        return ok(await executor.reviewHandoff(await request.readJson(), sessionId(request)));
      } },
      { method: 'GET', path: '/api/observe', async handle({ url }) {
        const venue = url.searchParams.get('venue') ?? '', symbol = url.searchParams.get('symbol') ?? '';
        if (!(VENUES as readonly string[]).includes(venue)) return { status: 400, body: { code: 'venue', message: '交易所无效' } };
        return ok(await executor.observe(venue as Venue, symbol));
      } },
      { method: 'POST', path: '/api/preview', async handle(request) {
        return ok(executor.publicPreview(await executor.preview(await request.readJson(), sessionId(request))));
      } },
      { method: 'POST', path: '/api/confirm', async handle(request) {
        return ok(executor.confirm(await request.readJson(), sessionId(request)));
      } },
      // Existing two-leg clients keep their own preview/receipt schema.
      { method: 'POST', path: '/api/four-leg/preview', async handle(request) {
        return ok(executor.publicFourLegPreview(await executor.previewFourLeg(await request.readJson(), sessionId(request))));
      } },
      { method: 'POST', path: '/api/four-leg/confirm', async handle(request) {
        return ok(executor.confirmFourLeg(await request.readJson(), sessionId(request)));
      } },
      { method: 'GET', path: /^\/api\/jobs\/([0-9a-f-]{36})$/i, handle({ params }) {
        return ok(executor.jobView(params[0]!));
      } },
      { method: 'POST', path: /^\/api\/jobs\/([0-9a-f-]{36})\/(stop|acknowledge|adopt-strategy|confirm-not-created|release-strategy)$/i,
        async handle(request) {
          const jobId = request.params[0]!;
          // The old job paths accept uppercase action names as well.
          const action = request.params[1]!.toLowerCase();
          switch (action) {
            case 'adopt-strategy': {
              const body = exactKeys(await request.readJson(), ['requestId', 'strategyId']);
              return ok(await executor.adoptStrategy({ jobId, requestId: body.requestId, strategyId: body.strategyId }, sessionId(request)));
            }
            case 'confirm-not-created': {
              const body = exactKeys(await request.readJson(), ['requestId']);
              return ok(await executor.confirmNotCreated({ jobId, requestId: body.requestId }, sessionId(request)));
            }
            case 'release-strategy': {
              const body = exactKeys(await request.readJson(), ['requestId'], ['acknowledgeRisk']);
              return ok(executor.releaseStrategy({ jobId, requestId: body.requestId, acknowledgeRisk: body.acknowledgeRisk }, sessionId(request)));
            }
            case 'stop':
            case 'acknowledge': {
              const body = await request.readJson() as { requestId?: unknown; nativeReview?: unknown } | null;
              const requestId = typeof body?.requestId === 'string' ? body.requestId : '';
              return ok(action === 'stop' ? executor.requestStop(jobId, requestId, sessionId(request)) : executor.acknowledge(jobId, requestId, sessionId(request),
                typeof body?.nativeReview === 'string' ? body.nativeReview : undefined));
            }
            default: return { status: 404, body: { code: 'not_found', message: '不存在' } };
          }
        } },
    ],
  };
}
