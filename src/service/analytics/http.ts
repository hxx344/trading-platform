// 策略级归因分析、组合绩效与执行质量 HTTP 路由（docs/analytics.md）：
// - 全部 /api/analytics/* 接口仅为已登录页面会话开放（不在 READ_TOKEN_ROUTES，处理器二次校验 access === 'session'，全 scope 只读令牌一律 403）
// - 严格查询参数白名单与值域校验；导出路由强制 CSV 公式注入中和与 2,000 行 / 2 MiB 双上限
import { ContractError } from '../../contracts.ts';
import type { ModuleHttp, ModuleJsonReply, ModuleRequest, ModuleTextReply } from '../../module-routes.ts';
import { markImmutableView } from '../../read-view-server.ts';
import { formatAnalyticsExport } from './export.ts';
import type { ExternalArbRange, ExternalArbReport } from './external-arb/types.ts';
import {
  isAnalyticsExportFormat,
  isAnalyticsExportKind,
  isAnalyticsModuleKey,
  isAnalyticsRange,
  type AnalyticsExportFormat,
  type AnalyticsExportKind,
  type AnalyticsModuleKey,
  type AnalyticsOverviewReport,
  type AnalyticsRange,
  type AttributionReport,
  type ExecutionQualityReport,
} from './types.ts';

export interface AnalyticsHttpViews {
  overview(range: AnalyticsRange, signal: AbortSignal): Promise<AnalyticsOverviewReport>;
  attribution(range: AnalyticsRange, signal: AbortSignal): Promise<AttributionReport>;
  execution(range: AnalyticsRange, signal: AbortSignal): Promise<ExecutionQualityReport>;
  externalArb?(range: ExternalArbRange, signal: AbortSignal): Promise<ExternalArbReport>;
  triggerExternalArbSync?(body: unknown): Promise<unknown>;
  addExternalArbWatchWallet?(body: unknown): Promise<unknown>;
  updateExternalArbWatchWallet?(body: unknown): Promise<unknown>;
  deleteExternalArbWatchWallet?(body: unknown): Promise<unknown>;
}

const ok = (body: unknown): ModuleJsonReply => ({ status: 200, body });

function requireSession(request: ModuleRequest, message: string): void {
  if (request.access !== 'session') {
    throw new ContractError(403, 'read_only', message);
  }
}

function assertAllowedParams(searchParams: URLSearchParams, allowed: readonly string[]): void {
  const allowSet = new Set(allowed);
  const seen = new Set<string>();
  for (const key of searchParams.keys()) {
    if (!allowSet.has(key)) {
      throw new ContractError(400, 'invalid_query', `不支持的查询参数：${key.slice(0, 40)}`);
    }
    if (seen.has(key)) {
      throw new ContractError(400, 'invalid_query', `查询参数重复：${key}`);
    }
    seen.add(key);
  }
}

function parseRangeParam(searchParams: URLSearchParams): AnalyticsRange {
  const raw = searchParams.get('range');
  if (raw === null || raw === '') return '30d';
  if (!isAnalyticsRange(raw)) {
    throw new ContractError(400, 'invalid_range', 'range 须为 7d、30d、90d 或 all');
  }
  return raw;
}

function parseExternalRange(searchParams: URLSearchParams): ExternalArbRange {
  const raw = searchParams.get('range');
  if (!raw) return '30d';
  if (raw === '180d' || raw === '365d' || isAnalyticsRange(raw)) return raw;
  throw new ContractError(400, 'invalid_range', '套利统计范围须为 7d、30d、90d、180d、365d 或 all');
}

function parseModuleParam(searchParams: URLSearchParams): AnalyticsModuleKey | null {
  const raw = searchParams.get('module');
  if (raw === null || raw === '') return null;
  if (!isAnalyticsModuleKey(raw)) {
    throw new ContractError(400, 'invalid_module', '不支持的策略模块筛选键');
  }
  return raw;
}

function parseExportKind(searchParams: URLSearchParams): AnalyticsExportKind {
  const raw = searchParams.get('kind');
  if (!raw || !isAnalyticsExportKind(raw)) {
    throw new ContractError(400, 'invalid_kind', 'kind 须为 attribution、daily、execution、positions 或 external-arb');
  }
  return raw;
}

function parseExportFormat(searchParams: URLSearchParams): AnalyticsExportFormat {
  const raw = searchParams.get('format');
  if (raw === null || raw === '') return 'csv';
  if (!isAnalyticsExportFormat(raw)) {
    throw new ContractError(400, 'invalid_format', 'format 须为 csv 或 json');
  }
  return raw;
}

export function analyticsHttp(views: AnalyticsHttpViews | undefined): ModuleHttp {
  const unavailable = (): ModuleJsonReply => ({
    status: 503,
    body: { code: 'analytics_unavailable', message: '策略归因与组合绩效服务暂不可用' },
  });

  return {
    key: 'analytics',
    enabled: () => views !== undefined,
    routes: [
      {
        method: 'GET',
        path: '/api/analytics/overview',
        timeoutMs: 10_000,
        async handle(request) {
          requireSession(request, '组合绩效与归因总览仅对登录的页面会话开放');
          assertAllowedParams(request.url.searchParams, ['range']);
          const range = parseRangeParam(request.url.searchParams);
          if (!views) return unavailable();
          return ok(await views.overview(range, request.signal));
        },
      },
      {
        method: 'GET',
        path: '/api/analytics/attribution',
        timeoutMs: 10_000,
        async handle(request) {
          requireSession(request, '策略级 PnL 归因仅对登录的页面会话开放');
          assertAllowedParams(request.url.searchParams, ['range', 'module']);
          const range = parseRangeParam(request.url.searchParams);
          const moduleKey = parseModuleParam(request.url.searchParams);
          if (!views) return unavailable();
          const report = await views.attribution(range, request.signal);
          if (!moduleKey) return ok(report);
          const matched = report.modules.find(item => item.module === moduleKey) ?? null;
          return ok(markImmutableView({
            ...report,
            module: moduleKey,
            selected: matched,
            modules: matched ? [matched] : [],
          }));
        },
      },
      {
        method: 'GET',
        path: '/api/analytics/execution',
        timeoutMs: 10_000,
        async handle(request) {
          requireSession(request, '跨策略执行质量汇总仅对登录的页面会话开放');
          assertAllowedParams(request.url.searchParams, ['range']);
          const range = parseRangeParam(request.url.searchParams);
          if (!views) return unavailable();
          return ok(await views.execution(range, request.signal));
        },
      },
      {
        method: 'GET',
        path: '/api/analytics/export',
        timeoutMs: 10_000,
        async handle(request): Promise<ModuleJsonReply | ModuleTextReply> {
          requireSession(request, '组合绩效与归因导出仅对登录的页面会话开放');
          assertAllowedParams(request.url.searchParams, ['kind', 'range', 'format']);
          const kind = parseExportKind(request.url.searchParams);
          const format = parseExportFormat(request.url.searchParams);
          if (!views) return unavailable();
          const report = kind === 'external-arb'
            ? await views.externalArb?.(parseExternalRange(request.url.searchParams), request.signal)
            : await views.overview(parseRangeParam(request.url.searchParams), request.signal);
          if (!report) return unavailable();
          const exported = formatAnalyticsExport(report, kind, format);
          return {
            kind: 'text',
            status: 200,
            contentType: exported.contentType,
            body: exported.body,
            headers: {
              'content-disposition': `attachment; filename="${exported.filename}"`,
              'x-analytics-rows': String(exported.rowCount),
              'x-analytics-truncated': exported.truncated ? '1' : '0',
            },
          };
        },
      },
      {
        method: 'GET',
        path: '/api/analytics/external-arb',
        timeoutMs: 10_000,
        async handle(request) {
          requireSession(request, '外部与链上套利拆解仅对登录的页面会话开放');
          assertAllowedParams(request.url.searchParams, ['range']);
          const range = parseExternalRange(request.url.searchParams);
          if (!views || !views.externalArb) return unavailable();
          return ok(await views.externalArb(range, request.signal));
        },
      },
      {
        method: 'POST',
        path: '/api/analytics/external-arb/sync',
        timeoutMs: 10_000,
        async handle(request) {
          requireSession(request, '外部与链上套利同步仅对登录的页面会话开放');
          assertAllowedParams(request.url.searchParams, []);
          if (!views || !views.triggerExternalArbSync) return unavailable();
          const body = await request.readJson({ maxBytes: 8 * 1024 });
          if (body !== null && body !== undefined && (typeof body !== 'object' || Array.isArray(body))) {
            throw new ContractError(400, 'invalid_body', '请求体须为 JSON 对象');
          }
          const rec = (body ?? {}) as Record<string, unknown>;
          const allowed = new Set(['scope', 'lookbackDays']);
          for (const k of Object.keys(rec)) {
            if (!allowed.has(k)) throw new ContractError(400, 'invalid_body', `不支持的字段：${k.slice(0, 32)}`);
          }
          const reply = await views.triggerExternalArbSync(rec);
          return { status: 202, body: reply };
        },
      },
      {
        method: 'POST',
        path: '/api/analytics/external-arb/wallets',
        timeoutMs: 10_000,
        async handle(request) {
          requireSession(request, '管理只读观察地址仅对登录的页面会话开放');
          assertAllowedParams(request.url.searchParams, []);
          if (!views || !views.addExternalArbWatchWallet) return unavailable();
          const body = await request.readJson({ maxBytes: 8 * 1024 });
          return { status: 201, body: await views.addExternalArbWatchWallet(body) };
        },
      },
      {
        method: 'POST',
        path: '/api/analytics/external-arb/wallets/update',
        timeoutMs: 10_000,
        async handle(request) {
          requireSession(request, '管理只读观察地址仅对登录的页面会话开放');
          assertAllowedParams(request.url.searchParams, []);
          if (!views || !views.updateExternalArbWatchWallet) return unavailable();
          const body = await request.readJson({ maxBytes: 8 * 1024 });
          return ok(await views.updateExternalArbWatchWallet(body));
        },
      },
      {
        method: 'POST',
        path: '/api/analytics/external-arb/wallets/delete',
        timeoutMs: 10_000,
        async handle(request) {
          requireSession(request, '管理只读观察地址仅对登录的页面会话开放');
          assertAllowedParams(request.url.searchParams, []);
          if (!views || !views.deleteExternalArbWatchWallet) return unavailable();
          const body = await request.readJson({ maxBytes: 8 * 1024 });
          return ok(await views.deleteExternalArbWatchWallet(body));
        },
      },
    ],
  };
}
