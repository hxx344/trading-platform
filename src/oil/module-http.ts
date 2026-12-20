import { ContractError } from '../contracts.ts';
import type { ModuleHttp } from '../module-routes.ts';
import { PNL_RANGES } from './pnl.ts';

export interface OilHttpViews {
  market(): unknown;
  state(): unknown;
  rules?: {
    view(): unknown;
    create(body: unknown): unknown;
    update(id: string, body: unknown): unknown;
    act(id: string, action: string, body: unknown, session?: string): unknown;
  };
  pnl?(range: string, page: number): unknown;
}

const rulePath = '/api/oil/rules';
const ruleAction = /^\/api\/oil\/rules\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/(update|start|stop|delete|live|enable|disable|observe|reset)$/;
const noOil = { status: 404, body: { code: 'not_found', message: '本服务没有配置原油执行' } };
const ok = (body: unknown) => ({ status: 200, body });

export function oilHttp(oil: OilHttpViews | undefined): ModuleHttp {
  const rules = oil?.rules;
  const notFound = { status: 404, body: { code: 'not_found', message: '不存在' } };
  return {
    key: 'oil',
    enabled: () => oil !== undefined,
    routes: [
      { method: 'GET', path: '/api/oil/market', handle: () => oil ? ok(oil.market()) : noOil },
      { method: 'GET', path: '/api/oil/state', handle: () => oil ? ok(oil.state()) : noOil },
      { method: 'GET', path: '/api/oil/pnl', handle: ({ url }) => {
        if (!oil?.pnl) return noOil;
        const range = url.searchParams.get('range') ?? '7d';
        if (!Object.hasOwn(PNL_RANGES, range)) {
          return { status: 400, body: { code: 'invalid_query', message: '区间或页码无效' } };
        }
        const page = Number(url.searchParams.get('page') ?? '0');
        const result = Number.isSafeInteger(page) && page >= 0 && page <= 100_000 ? oil.pnl(range, page) : null;
        if (result === null) return { status: 400, body: { code: 'invalid_query', message: '区间或页码无效' } };
        return ok(result);
      } },
      { method: 'GET', path: rulePath, handle: () => rules ? ok(rules.view()) : noOil },
      { method: 'POST', path: rulePath, handle: async request => {
        if (!rules) return noOil;
        if (request.access !== 'session') throw new ContractError(401, 'session', '需要登录');
        return ok(rules.create(await request.readJson()));
      } },
      { method: 'POST', path: ruleAction, handle: async request => {
        if (!rules) return noOil;
        const [id, action] = request.params;
        const body = await request.readJson();
        if (request.access !== 'session') throw new ContractError(401, 'session', '需要登录');
        return ok(action === 'update' ? rules.update(id!, body) : rules.act(id!, action!, body, request.sessionId));
      } },
    ],
    fallbacks: [{ prefix: '/api/oil/', handle: ({ url }) =>
      !rules && (url.pathname === rulePath || url.pathname.startsWith(rulePath + '/')) ? noOil : notFound }],
  };
}
