// HTTP route definitions for the Deribit IV monitor (/api/options/iv*), kept independent from
// src/options/module-http.ts so Bybit options 404/503 isolation and OPTIONS_HTTP_CONTRACT stay untouched.
import { moduleRouteIdentity, type ModuleHandler, type ModuleHttp, type ModuleHttpContract, type ModuleRequest, type ModuleRoute } from '../module-routes.ts';

export interface OptionsIvHttpViews {
  view(currency: string | null, window: string | null): unknown;
  alerts(): unknown;
  saveAlerts(body: unknown): unknown;
  testAlert(): Promise<unknown>;
}

const prefix = '/api/options/iv/';
const base = '/api/options/iv';
const unavailable = { status: 404, body: { code: 'not_found', message: '本服务没有启用期权 IV 监控' } };
const ok = (body: unknown) => ({ status: 200, body });

type OptionsIvRoute = Pick<ModuleRoute, 'method' | 'path'> & {
  handle(view: OptionsIvHttpViews, request: ModuleRequest): ReturnType<ModuleHandler>;
};

const route = (method: OptionsIvRoute['method'], path: OptionsIvRoute['path'], handle: OptionsIvRoute['handle']): OptionsIvRoute => ({ method, path, handle });
const routes = [
  route('GET', base, (view, { url }) => ok(view.view(url.searchParams.get('currency'), url.searchParams.get('window')))),
  route('GET', `${prefix}alerts`, view => ok(view.alerts())),
  route('POST', `${prefix}alerts`, async (view, request) => ok(view.saveAlerts(await request.readJson()))),
  route('POST', `${prefix}alerts/test`, async view => ok(await view.testAlert())),
];

export const OPTIONS_IV_HTTP_CONTRACT: ModuleHttpContract = {
  key: 'optionsIv',
  routeIdentities: routes.map(({ method, path }) => moduleRouteIdentity(method, path)),
  fallbackPrefixes: [prefix],
};

export function optionsIvHttp(views: OptionsIvHttpViews | undefined): ModuleHttp {
  return {
    key: OPTIONS_IV_HTTP_CONTRACT.key,
    enabled: () => views !== undefined,
    routes: routes.map(({ method, path, handle }) => ({
      method, path, handle: request => views ? handle(views, request) : unavailable,
    })),
    fallbacks: [{
      prefix,
      handle: () => views ? { status: 404, body: { code: 'not_found', message: '不存在' } } : unavailable,
    }],
  };
}
