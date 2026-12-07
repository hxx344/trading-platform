// HTTP routes for the platform-wide daily AI report (docs/daily-report.md).
// Session-only by design: never listed in READ_TOKEN_ROUTES because reports include asset ledger net-worth daily changes.
import { ContractError } from '../contracts.ts';
import type { ModuleHttp, ModuleRequest, ModuleRoute } from '../module-routes.ts';
import type { DailyReportService } from './service.ts';

const REPORT_ID_RE = /^\/api\/daily-report\/reports\/([0-9A-Za-z_-]{8,64})$/;
const REPORT_RESEND_RE = /^\/api\/daily-report\/reports\/([0-9A-Za-z_-]{8,64})\/resend$/;

function requireSession(request: ModuleRequest): void {
  if (request.access !== 'session') {
    throw new ContractError(403, 'read_only', '只读令牌不能访问 AI 每日汇报接口');
  }
}

export function dailyReportHttp(service: DailyReportService): ModuleHttp {
  const routes: ModuleRoute[] = [
    {
      method: 'GET',
      path: '/api/daily-report',
      handle(request) {
        requireSession(request);
        return { status: 200, body: service.view() };
      },
    },
    {
      method: 'GET',
      path: REPORT_ID_RE,
      handle(request) {
        requireSession(request);
        const id = request.params[0] ?? '';
        return { status: 200, body: service.getReport(id) };
      },
    },
    {
      method: 'POST',
      path: '/api/daily-report/run',
      async handle(request) {
        requireSession(request);
        await request.readJson().catch(() => ({}));
        return { status: 202, body: service.refresh() };
      },
    },
    {
      method: 'POST',
      path: '/api/daily-report/cancel',
      async handle(request) {
        requireSession(request);
        const body = await request.readJson();
        return { status: 200, body: service.cancel(body) };
      },
    },
    {
      method: 'POST',
      path: '/api/daily-report/settings',
      async handle(request) {
        requireSession(request);
        const body = await request.readJson();
        return { status: 200, body: service.saveSettings(body) };
      },
    },
    {
      method: 'POST',
      path: '/api/daily-report/robot',
      async handle(request) {
        requireSession(request);
        const body = await request.readJson();
        return { status: 200, body: await service.saveRobot(body) };
      },
    },
    {
      method: 'POST',
      path: '/api/daily-report/robot/test',
      async handle(request) {
        requireSession(request);
        await request.readJson().catch(() => ({}));
        return { status: 200, body: await service.testRobot() };
      },
    },
    {
      method: 'POST',
      path: '/api/daily-report/robot/remove',
      async handle(request) {
        requireSession(request);
        await request.readJson().catch(() => ({}));
        return { status: 200, body: await service.removeRobot() };
      },
    },
    {
      method: 'POST',
      path: REPORT_RESEND_RE,
      async handle(request) {
        requireSession(request);
        await request.readJson().catch(() => ({}));
        const id = request.params[0] ?? '';
        return { status: 200, body: await service.resendReport(id) };
      },
    },
  ];

  return {
    key: 'dailyReport',
    enabled: () => true,
    routes,
    fallbacks: [
      {
        prefix: '/api/daily-report/',
        handle(request) {
          requireSession(request);
          return { status: 404, body: { code: 'not_found', message: '接口不存在' } };
        },
      },
    ],
  };
}
