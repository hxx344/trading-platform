import { ContractError } from '../contracts.ts';
import type { ModuleHttp } from '../module-routes.ts';

export interface HynixHttpViews {
  market(): unknown;
  state(): unknown;
  saveBalanceSettings?(body: unknown): unknown;
}

const noHynix = { status: 404, body: { code: 'not_found', message: '本服务没有配置海力士执行（与原油共用执行账户）' } };

export function hynixHttp(hynix: HynixHttpViews | undefined): ModuleHttp {
  return {
    key: 'hynix',
    enabled: () => hynix !== undefined,
    routes: [
      { method: 'GET', path: '/api/hynix/market', handle: () => hynix ? { status: 200, body: hynix.market() } : noHynix },
      { method: 'GET', path: '/api/hynix/state', handle: () => hynix ? { status: 200, body: hynix.state() } : noHynix },
      { method: 'POST', path: '/api/hynix/balance/settings', handle: async request => {
        if (!hynix?.saveBalanceSettings) return noHynix;
        if (request.access !== 'session') throw new ContractError(401, 'session', '需要登录');
        return { status: 200, body: hynix.saveBalanceSettings(await request.readJson()) };
      } },
    ],
  };
}
