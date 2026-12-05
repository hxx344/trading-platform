// Apyx 独立监控模块 HTTP 路由（docs/apyx.md）。
// GET /api/apyx、GET /api/apyx/history 允许公开只读令牌访问（且令牌访问不唤醒 30s 活跃轮询）；
// POST /api/apyx/refresh 仅允许已登录页面会话（带 x-pa-executor: 1）。
import { ContractError } from '../contracts.ts';
import type { ModuleHttp, ModuleRequest } from '../module-routes.ts';
import type { ApyxRefreshResult } from './feed.ts';
import { validHistoryRange, type ApyxHistoryRange, type ApyxHistoryView, type ApyxSnapshotView } from './model.ts';

export interface ApyxViews {
  view(options?: { touch?: boolean }): ApyxSnapshotView;
  history(range: ApyxHistoryRange): ApyxHistoryView;
  refresh(signal?: AbortSignal): Promise<ApyxRefreshResult>;
}

export function apyxHttp(apyx: ApyxViews | undefined): ModuleHttp {
  const missing = () => ({
    status: 404,
    body: { code: 'not_found', message: apyx ? '不存在' : '本服务未启用 Apyx 监控模块' },
  });

  return {
    key: 'apyx',
    enabled: () => apyx !== undefined,
    routes: [
      {
        method: 'GET',
        path: '/api/apyx',
        handle(request: ModuleRequest) {
          if (!apyx) return missing();
          return {
            status: 200,
            body: apyx.view({ touch: request.access !== 'read-token' }),
          };
        },
      },
      {
        method: 'GET',
        path: '/api/apyx/history',
        handle(request: ModuleRequest) {
          if (!apyx) return missing();
          const all = request.url.searchParams.getAll('range');
          if (all.length > 1) {
            return { status: 400, body: { code: 'invalid_range', message: 'range 参数重复' } };
          }
          const raw = all[0] ?? '';
          const range: ApyxHistoryRange = raw === '' ? '7d' : (validHistoryRange(raw) ? raw : '7d');
          if (raw !== '' && !validHistoryRange(raw)) {
            return { status: 400, body: { code: 'invalid_range', message: '无效的时间区间，支持 24h、7d、30d、90d、all' } };
          }
          return { status: 200, body: apyx.history(range) };
        },
      },
      {
        method: 'POST',
        path: '/api/apyx/refresh',
        timeoutMs: 25_000,
        async handle(request: ModuleRequest) {
          if (!apyx) return missing();
          try {
            await request.readJson();
            return { status: 200, body: await apyx.refresh(request.signal) };
          } catch (error) {
            if (error instanceof ContractError) throw error;
            if (request.signal.aborted) {
              return { status: 504, body: { code: 'timeout', message: 'Apyx 手动刷新超时或已取消' } };
            }
            return { status: 500, body: { code: 'internal', message: 'Apyx 手动刷新失败' } };
          }
        },
      },
    ],
    fallbacks: [{ prefix: '/api/apyx/', handle: missing }],
  };
}
