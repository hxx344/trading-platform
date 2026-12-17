import { exactKeys } from './contracts.ts';
import type { ModuleHttp, ModuleJsonReply, ModuleRequest } from './module-routes.ts';
import { readTokenCrowdSecView } from './read-token.ts';

export interface OperationsViews {
  crowdsec?(): Promise<import('./service/crowdsec.ts').CrowdSecView>;
  xyzLab?(): Promise<import('./service/xyz-lab.ts').XyzLabView>;
  logs?(filter: 'all' | 'problems', before: number | null, limit: number): unknown;
  summary?: { setInterval(minutes: number): unknown; sendNow(): unknown };
  feishuAlerts?: {
    view(): unknown;
    save(body: unknown): unknown;
    console?(): unknown;
    policyView?(): unknown;
    savePolicy?(body: unknown): unknown;
    unacked?(query: { limit?: number; severity?: 'P0' | 'P1' | 'P2' | null; includeAcked?: boolean }): unknown;
    ack?(body: unknown, sessionId: string): unknown;
    fallbackView?(): unknown;
    saveFallback?(body: unknown): unknown;
    testFallback?(body: unknown, signal: AbortSignal): Promise<unknown>;
    removeFallback?(body: unknown): unknown;
  };
  /** The dependency incidents across restarts (src/service/dependency-history.ts); page sessions only, never a read-only token. */
  dependencyHistory?(query: { key: string | null; range: string | null; from: number | null; to: number | null; before: string | null; limit: number }): unknown;
  /** Read-only target-version compatibility report; page sessions only, never a read-only token. */
  rollbackPreview?(target: string, signal: AbortSignal): unknown | Promise<unknown>;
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
  const dependencyHistory = ({ url, access }: ModuleRequest): ModuleJsonReply => {
    // Not on the read-only token's list (src/read-token.ts) either; refused here as well should it ever be added there.
    if (access !== 'session') return { status: 403, body: { code: 'read_only', message: '依赖故障时间线只对登录的页面会话开放' } };
    if (!views?.dependencyHistory) return missing('本服务没有依赖故障时间线');
    const get = (name: string) => url.searchParams.get(name);
    const key = get('key'), range = get('range'), from = get('from'), to = get('to'), before = get('before'), limit = get('limit');
    const bad = (code: string, message: string): ModuleJsonReply => ({ status: 400, body: { code, message } });
    if (key !== null && !/^[0-9A-Za-z:_.*-]{1,80}$/.test(key)) return bad('invalid_key', '依赖键无效');
    if (range !== null && !['1h', '6h', '24h', '7d'].includes(range)) return bad('invalid_range', '时间范围须为 1h、6h、24h 或 7d');
    for (const value of [from, to]) if (value !== null && !/^\d{1,15}$/.test(value)) return bad('invalid_time', '起止时间须为毫秒时间戳');
    if (from !== null && to !== null && Number(from) > Number(to)) return bad('invalid_time', '起始时间不能晚于结束时间');
    if (before !== null && !/^\d{1,15}-[0-9a-f]{16}$/.test(before)) return bad('invalid_cursor', '翻页位置无效');
    if (limit !== null && (!/^\d{1,3}$/.test(limit) || Number(limit) < 1 || Number(limit) > 100)) return bad('invalid_limit', '每页条数须为 1–100');
    return ok(views.dependencyHistory({ key, range, from: from === null ? null : Number(from), to: to === null ? null : Number(to), before, limit: limit === null ? 50 : Number(limit) }));
  };
  const rollbackPreview = async ({ url, access, signal }: ModuleRequest): Promise<ModuleJsonReply> => {
    // Deliberately absent from READ_TOKEN_ROUTES: configuration and credential field names stay in the page session.
    if (access !== 'session') return { status: 403, body: { code: 'read_only', message: '回退兼容性预览只对登录的页面会话开放' } };
    if (!views?.rollbackPreview) return missing('本服务没有回退兼容性预览');
    const targets = url.searchParams.getAll('target');
    if (targets.length !== 1 || [...url.searchParams.keys()].some(key => key !== 'target')) {
      return { status: 400, body: { code: 'invalid_target', message: '请只提供一个 target 目标版本' } };
    }
    const timedOut = { status: 504, body: { code: 'timeout', message: '回退兼容性预览读取超时' } } as const;
    if (signal.aborted) return timedOut;
    // The route timeout only aborts the signal; the reply must not wait for a read that ignores it.
    let stop!: () => void;
    const aborted = new Promise<ModuleJsonReply>(resolve => { stop = () => resolve(timedOut); signal.addEventListener('abort', stop, { once: true }); });
    try {
      return await Promise.race([Promise.resolve(views.rollbackPreview(targets[0]!, signal)).then(ok), aborted]);
    } finally { signal.removeEventListener('abort', stop); }
  };
  return {
    key: 'operations',
    enabled: () => true,
    routes: [
      { method: 'GET', path: '/api/logs', handle: logs('all') },
      { method: 'GET', path: '/api/logs/problems', handle: logs('problems') },
      { method: 'GET', path: '/api/crowdsec', async handle({ access }) {
        if (!views?.crowdsec) return missing('本服务没有拦截统计');
        const view = await views.crowdsec();
        return ok(access === 'read-token' ? readTokenCrowdSecView(view) : view);
      } },
      { method: 'GET', path: '/api/xyz-lab', async handle({ access, url }) {
        if (access !== 'session') return { status: 403, body: { code: 'read_only', message: '研究进度仅向登录页面开放' } };
        if (url.search) return { status: 400, body: { code: 'invalid_query', message: '研究进度不接受查询参数' } };
        return views?.xyzLab ? ok(await views.xyzLab()) : missing('本服务没有研究进度');
      } },
      { method: 'GET', path: '/api/dependencies/history', handle: dependencyHistory },
      { method: 'GET', path: '/api/update/rollback-preview', timeoutMs: 15_000, handle: rollbackPreview },
      { method: 'GET', path: '/api/feishu-alerts', handle: () =>
        views?.feishuAlerts ? ok(views.feishuAlerts.view()) : missing('本服务没有飞书告警设置') },
      { method: 'POST', path: '/api/feishu-alerts', async handle(request) {
        return views?.feishuAlerts ? ok(views.feishuAlerts.save(await request.readJson())) : missing('本服务没有飞书告警设置');
      } },
      // 以下告警治理接口全部为页面登录会话专属（不在 READ_TOKEN_ROUTES，且处理器内二次校验 access === 'session'）。
      { method: 'GET', path: '/api/feishu-alerts/console', handle({ access, url }) {
        if (access !== 'session') return { status: 403, body: { code: 'read_only', message: '告警治理控制台仅对登录的页面会话开放' } };
        if (url.search) return { status: 400, body: { code: 'invalid_query', message: '不接受查询参数' } };
        return views?.feishuAlerts?.console ? ok(views.feishuAlerts.console()) : missing('本服务没有告警治理控制台');
      } },
      { method: 'GET', path: '/api/feishu-alerts/policy', handle({ access, url }) {
        if (access !== 'session') return { status: 403, body: { code: 'read_only', message: '告警静默与折叠策略仅对登录的页面会话开放' } };
        if (url.search) return { status: 400, body: { code: 'invalid_query', message: '不接受查询参数' } };
        return views?.feishuAlerts?.policyView ? ok(views.feishuAlerts.policyView()) : missing('本服务没有告警策略配置');
      } },
      { method: 'POST', path: '/api/feishu-alerts/policy', async handle(request) {
        if (request.access !== 'session') return { status: 403, body: { code: 'read_only', message: '告警静默与折叠策略仅对登录的页面会话开放' } };
        return views?.feishuAlerts?.savePolicy ? ok(views.feishuAlerts.savePolicy(await request.readJson())) : missing('本服务没有告警策略配置');
      } },
      { method: 'GET', path: '/api/feishu-alerts/unacked', handle({ access, url }) {
        if (access !== 'session') return { status: 403, body: { code: 'read_only', message: '待确认告警列表仅对登录的页面会话开放' } };
        if (!views?.feishuAlerts?.unacked) return missing('本服务没有待确认告警记录');
        const allowed = new Set(['limit', 'severity', 'includeAcked']);
        for (const key of url.searchParams.keys()) {
          if (!allowed.has(key)) return { status: 400, body: { code: 'invalid_query', message: `不支持的查询参数：${key}` } };
        }
        const limitRaw = url.searchParams.get('limit');
        let limit: number | undefined;
        if (limitRaw !== null) {
          if (!/^\d{1,3}$/.test(limitRaw) || Number(limitRaw) < 1 || Number(limitRaw) > 100) {
            return { status: 400, body: { code: 'invalid_limit', message: 'limit 须为 1–100 的整数' } };
          }
          limit = Number(limitRaw);
        }
        const sevRaw = url.searchParams.get('severity');
        let severity: 'P0' | 'P1' | 'P2' | null = null;
        if (sevRaw !== null) {
          if (sevRaw !== 'P0' && sevRaw !== 'P1' && sevRaw !== 'P2') {
            return { status: 400, body: { code: 'invalid_severity', message: 'severity 须为 P0、P1 或 P2' } };
          }
          severity = sevRaw;
        }
        const incRaw = url.searchParams.get('includeAcked');
        let includeAcked = false;
        if (incRaw !== null) {
          if (incRaw !== '0' && incRaw !== '1') {
            return { status: 400, body: { code: 'invalid_query', message: 'includeAcked 须为 0 或 1' } };
          }
          includeAcked = incRaw === '1';
        }
        return ok(views.feishuAlerts.unacked({ limit, severity, includeAcked }));
      } },
      { method: 'POST', path: '/api/feishu-alerts/ack', async handle(request) {
        if (request.access !== 'session') return { status: 403, body: { code: 'read_only', message: '告警确认仅对登录的页面会话开放' } };
        return views?.feishuAlerts?.ack ? ok(views.feishuAlerts.ack(await request.readJson(), request.sessionId ?? '')) : missing('本服务没有告警确认能力');
      } },
      { method: 'GET', path: '/api/feishu-alerts/fallback', handle({ access, url }) {
        if (access !== 'session') return { status: 403, body: { code: 'read_only', message: '备用告警通道仅对登录的页面会话开放' } };
        if (url.search) return { status: 400, body: { code: 'invalid_query', message: '不接受查询参数' } };
        return views?.feishuAlerts?.fallbackView ? ok(views.feishuAlerts.fallbackView()) : missing('本服务没有备用告警通道');
      } },
      { method: 'POST', path: '/api/feishu-alerts/fallback', async handle(request) {
        if (request.access !== 'session') return { status: 403, body: { code: 'read_only', message: '备用告警通道仅对登录的页面会话开放' } };
        return views?.feishuAlerts?.saveFallback ? ok(views.feishuAlerts.saveFallback(await request.readJson())) : missing('本服务没有备用告警通道');
      } },
      { method: 'POST', path: '/api/feishu-alerts/fallback/test', timeoutMs: 12_000, async handle(request) {
        if (request.access !== 'session') return { status: 403, body: { code: 'read_only', message: '备用告警通道测试仅对登录的页面会话开放' } };
        return views?.feishuAlerts?.testFallback ? ok(await views.feishuAlerts.testFallback(await request.readJson(), request.signal)) : missing('本服务没有备用告警通道');
      } },
      { method: 'POST', path: '/api/feishu-alerts/fallback/remove', async handle(request) {
        if (request.access !== 'session') return { status: 403, body: { code: 'read_only', message: '备用告警通道移除仅对登录的页面会话开放' } };
        return views?.feishuAlerts?.removeFallback ? ok(views.feishuAlerts.removeFallback(await request.readJson())) : missing('本服务没有备用告警通道');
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
