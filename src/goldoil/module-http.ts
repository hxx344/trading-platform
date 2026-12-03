import type { ModuleHttp } from '../module-routes.ts';

export interface GoldoilHttpViews {
  market(): unknown;
  state(): unknown;
}

const noGoldoil = { status: 404, body: { code: 'not_found', message: '本服务没有配置金油执行（与原油共用执行账户）' } };

export function goldoilHttp(goldoil: GoldoilHttpViews | undefined): ModuleHttp {
  return {
    key: 'goldoil',
    enabled: () => goldoil !== undefined,
    routes: [
      { method: 'GET', path: '/api/goldoil/market', handle: () => goldoil ? { status: 200, body: goldoil.market() } : noGoldoil },
      { method: 'GET', path: '/api/goldoil/state', handle: () => goldoil ? { status: 200, body: goldoil.state() } : noGoldoil },
    ],
  };
}
