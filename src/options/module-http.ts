import type { TradeRequestResolution, TradeRequestStatusReader } from '../trade-request.ts';
import { moduleRouteIdentity, type ModuleHandler, type ModuleHttp, type ModuleHttpContract, type ModuleRequest, type ModuleRoute } from '../module-routes.ts';

export interface OptionsHttpViews {
  market(expiry: string | null): unknown;
  preview(quantity: string | null, mode: string | null, signal?: string | null): unknown;
  customPreview(body: unknown): unknown;
  state(): unknown;
  performance(): unknown;
  plan(body: unknown): Promise<unknown>;
  start(body: unknown, subject?: string): Promise<unknown>;
  stop(taskId: string, body: unknown, subject?: string): unknown;
  review?(body: unknown, subject?: string): Promise<unknown>;
  autoOpen(body: unknown, subject?: string): unknown;
  rfq(): unknown;
  rfqCreate(body: unknown, subject?: string): Promise<unknown>;
  rfqExecute(body: unknown, subject?: string): Promise<unknown>;
  rfqCancel(body: unknown, subject?: string): Promise<unknown>;
  ai?(): unknown;
  aiNotice?(): unknown;
  aiRefresh?(): unknown;
  aiCancel?(body: unknown): unknown;
  aiSettings?(body: unknown): unknown;
  aiIgnore?(proposalId: string): unknown;
  tradeRequestStatus?(operation: string, requestId: string, subject: string): TradeRequestResolution;
}

const prefix = '/api/options/';
const stopTask = /^\/api\/options\/tasks\/([0-9a-f]{16})\/stop$/;
const ignoreProposal = /^\/api\/options\/ai\/proposals\/([0-9a-f]{16})\/ignore$/;
const unavailable = { status: 404, body: { code: 'not_found', message: '本服务没有配置期权模块' } };
const aiUnavailable = { status: 404, body: { code: 'not_found', message: '未启用期权 AI 提案' } };
const ok = (body: unknown) => ({ status: 200, body });

const subject = (request: ModuleRequest): string | undefined => request.access === 'session' ? request.sessionId : undefined;

export function optionsTradeRequests(view: OptionsHttpViews | undefined): TradeRequestStatusReader {
  return {
    operations: ['task-start', 'task-stop', 'auto-open', 'rfq-create', 'rfq-execute', 'rfq-cancel', 'evidence-review'],
    writePaths: [`${prefix}tasks`, stopTask, `${prefix}auto-open`, `${prefix}rfq`, `${prefix}rfq/execute`, `${prefix}rfq/cancel`],
    read({ operation, requestId }, context) {
      return view?.tradeRequestStatus?.(operation, requestId, context.subject) ?? { state: 'unavailable' };
    },
  };
}

type OptionsRoute = Pick<ModuleRoute, 'method' | 'path'> & {
  handle(view: OptionsHttpViews, request: ModuleRequest): ReturnType<ModuleHandler>;
};

const route = (method: OptionsRoute['method'], path: OptionsRoute['path'], handle: OptionsRoute['handle']): OptionsRoute => ({ method, path, handle });
const routes = [
  route('GET', `${prefix}market`, (view, { url }) => ok(view.market(url.searchParams.get('expiry')))),
  route('GET', `${prefix}preview`, (view, { url }) => ok(view.preview(url.searchParams.get('quantity'), url.searchParams.get('mode'), url.searchParams.get('signal')))),
  route('POST', `${prefix}custom-preview`, async (view, request) => ok(await view.customPreview(await request.readJson()))),
  route('GET', `${prefix}state`, view => ok(view.state())),
  route('GET', `${prefix}performance`, view => ok(view.performance())),
  route('POST', `${prefix}plans`, async (view, request) => ok(await view.plan(await request.readJson()))),
  route('POST', `${prefix}tasks`, async (view, request) => ok(await view.start(await request.readJson(), subject(request)))),
  route('POST', stopTask, async (view, request) => ok(await view.stop(request.params[0]!, await request.readJson(), subject(request)))),
  route('POST', `${prefix}review`, async (view, request) => view.review ? ok(await view.review(await request.readJson(), subject(request))) : unavailable),
  route('POST', `${prefix}auto-open`, async (view, request) => ok(await view.autoOpen(await request.readJson(), subject(request)))),
  route('GET', `${prefix}rfq`, view => ok(view.rfq())),
  route('POST', `${prefix}rfq`, async (view, request) => ok(await view.rfqCreate(await request.readJson(), subject(request)))),
  route('POST', `${prefix}rfq/execute`, async (view, request) => ok(await view.rfqExecute(await request.readJson(), subject(request)))),
  route('POST', `${prefix}rfq/cancel`, async (view, request) => ok(await view.rfqCancel(await request.readJson(), subject(request)))),
  route('GET', `${prefix}ai`, view => view.ai ? ok(view.ai()) : aiUnavailable),
  route('GET', `${prefix}ai/notice`, view => ok(view.aiNotice ? view.aiNotice() : { pending: null })),
  route('POST', `${prefix}ai/refresh`, view => view.aiRefresh ? ok(view.aiRefresh()) : aiUnavailable),
  route('POST', `${prefix}ai/cancel`, async (view, request) => view.aiCancel ? ok(view.aiCancel(await request.readJson())) : aiUnavailable),
  route('POST', `${prefix}ai/settings`, async (view, request) => view.aiSettings ? ok(view.aiSettings(await request.readJson())) : aiUnavailable),
  route('POST', ignoreProposal, (view, request) => view.aiIgnore ? ok(view.aiIgnore(request.params[0]!)) : aiUnavailable),
];

export const OPTIONS_HTTP_CONTRACT: ModuleHttpContract = {
  key: 'options',
  routeIdentities: routes.map(({ method, path }) => moduleRouteIdentity(method, path)),
  fallbackPrefixes: [prefix],
};

export function optionsHttp(options: OptionsHttpViews | undefined): ModuleHttp {
  return {
    key: OPTIONS_HTTP_CONTRACT.key,
    enabled: () => options !== undefined,
    routes: routes.map(({ method, path, handle }) => ({
      method, path, handle: request => options ? handle(options, request) : unavailable,
    })),
    fallbacks: [{
      prefix,
      handle: () => options ? { status: 404, body: { code: 'not_found', message: '不存在' } } : unavailable,
    }],
  };
}
