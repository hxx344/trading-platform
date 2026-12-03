import type { ModuleHandler, ModuleHttp, ModuleRequest, ModuleRoute } from '../module-routes.ts';

export interface OptionsHttpViews {
  market(expiry: string | null): unknown;
  preview(quantity: string | null, mode: string | null): unknown;
  state(): unknown;
  performance(): unknown;
  plan(body: unknown): Promise<unknown>;
  start(body: unknown): Promise<unknown>;
  stop(taskId: string, body: unknown): unknown;
  autoOpen(body: unknown): unknown;
  rfq(): unknown;
  rfqCreate(body: unknown): Promise<unknown>;
  rfqExecute(body: unknown): Promise<unknown>;
  rfqCancel(body: unknown): Promise<unknown>;
}

const prefix = '/api/options/';
const stopTask = /^\/api\/options\/tasks\/([0-9a-f]{16})\/stop$/;
const unavailable = { status: 404, body: { code: 'not_found', message: '本服务没有配置期权模块' } };
const ok = (body: unknown) => ({ status: 200, body });

export function optionsHttp(options: OptionsHttpViews | undefined): ModuleHttp {
  const route = (method: ModuleRoute['method'], path: ModuleRoute['path'], handle: (view: OptionsHttpViews, request: ModuleRequest) => ReturnType<ModuleHandler>): ModuleRoute => ({
    method, path, handle: request => options ? handle(options, request) : unavailable,
  });
  return {
    key: 'options',
    enabled: () => options !== undefined,
    routes: [
      route('GET', `${prefix}market`, (view, { url }) => ok(view.market(url.searchParams.get('expiry')))),
      route('GET', `${prefix}preview`, (view, { url }) => ok(view.preview(url.searchParams.get('quantity'), url.searchParams.get('mode')))),
      route('GET', `${prefix}state`, view => ok(view.state())),
      route('GET', `${prefix}performance`, view => ok(view.performance())),
      route('POST', `${prefix}plans`, async (view, request) => ok(await view.plan(await request.readJson()))),
      route('POST', `${prefix}tasks`, async (view, request) => ok(await view.start(await request.readJson()))),
      route('POST', stopTask, async (view, request) => ok(view.stop(request.params[0]!, await request.readJson()))),
      route('POST', `${prefix}auto-open`, async (view, request) => ok(view.autoOpen(await request.readJson()))),
      route('GET', `${prefix}rfq`, view => ok(view.rfq())),
      route('POST', `${prefix}rfq`, async (view, request) => ok(await view.rfqCreate(await request.readJson()))),
      route('POST', `${prefix}rfq/execute`, async (view, request) => ok(await view.rfqExecute(await request.readJson()))),
      route('POST', `${prefix}rfq/cancel`, async (view, request) => ok(await view.rfqCancel(await request.readJson()))),
    ],
    fallbacks: [{ prefix, handle: () => options ? { status: 404, body: { code: 'not_found', message: '不存在' } } : unavailable }],
  };
}
