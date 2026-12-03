import { exactKeys } from './contracts.ts';
import type { ModuleHttp, ModuleJsonReply, ModuleRequest } from './module-routes.ts';

export interface OperationsViews {
  logs?(filter: 'all' | 'problems', before: number | null, limit: number): unknown;
  summary?: { setInterval(minutes: number): unknown; sendNow(): unknown };
  feishuAlerts?: { view(): unknown; save(body: unknown): unknown };
}

const ok = (body: unknown): ModuleJsonReply => ({ status: 200, body });
const missing = (message: string): ModuleJsonReply => ({ status: 404, body: { code: 'not_found', message } });

/** Shared operator commands and service logs, behind the same HTTP permissions as the execution routes. */
export function operationsHttp(views: OperationsViews | undefined): ModuleHttp {
  const logs = (filter: 'all' | 'problems') => ({ url }: ModuleRequest): ModuleJsonReply => {
    if (!views?.logs) return missing('本服务没有页面日志');
    const before = url.searchParams.get('before'), limit = url.searchParams.get('limit');
    if (before !== null && !/^[1-9]\d{0,14}$/.test(before)) {
      return { status: 400, body: { code: 'invalid_cursor', message: '翻页位置无效' } };
    }
    if (limit !== null && (!/^\d{1,3}$/.test(limit) || Number(limit) < 1 || Number(limit) > 200)) {
      return { status: 400, body: { code: 'invalid_limit', message: '每页条数须为 1–200' } };
    }
    return ok(views.logs(filter, before === null ? null : Number(before), limit === null ? 100 : Number(limit)));
  };
  return {
    key: 'operations',
    enabled: () => true,
    routes: [
      { method: 'GET', path: '/api/logs', handle: logs('all') },
      { method: 'GET', path: '/api/logs/problems', handle: logs('problems') },
      { method: 'GET', path: '/api/feishu-alerts', handle: () =>
        views?.feishuAlerts ? ok(views.feishuAlerts.view()) : missing('本服务没有飞书告警设置') },
      { method: 'POST', path: '/api/feishu-alerts', async handle(request) {
        return views?.feishuAlerts ? ok(views.feishuAlerts.save(await request.readJson())) : missing('本服务没有飞书告警设置');
      } },
      { method: 'POST', path: '/api/summary/interval', async handle(request) {
        if (!views?.summary) return missing('本服务没有定时运行摘要');
        const { intervalMinutes } = exactKeys(await request.readJson(), ['intervalMinutes']);
        if (typeof intervalMinutes !== 'number') return { status: 400, body: { code: 'summary_interval', message: '间隔须为整数分钟' } };
        return ok(views.summary.setInterval(intervalMinutes));
      } },
      { method: 'POST', path: '/api/summary/send', async handle(request) {
        if (!views?.summary) return missing('本服务没有定时运行摘要');
        exactKeys(await request.readJson(), []);
        return ok(views.summary.sendNow());
      } },
    ],
  };
}
