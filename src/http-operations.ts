import { exactKeys } from './contracts.ts';
import {
  LOG_EXPORT_MAX_ROWS,
  LOG_SOURCES,
  formatLogsCsv,
  formatLogsJson,
  isLogSource,
  type CsvLogRow,
  type LogLevel,
  type LogSource,
} from './core/log-ring.ts';
import { CONTROL_HEADER } from './http-public.ts';
import type { ModuleHttp, ModuleJsonReply, ModuleReply, ModuleRequest } from './module-routes.ts';
import { readTokenCrowdSecView } from './read-token.ts';

export interface LogsQueryViewParams {
  filter: 'all' | 'problems';
  before: number | null;
  limit: number;
  q: string | null;
  source: LogSource | null;
  from: number | null;
  to: number | null;
  traceId: string | null;
  format: 'json' | 'csv' | null;
  access: 'session' | 'read-token';
}

export interface OperationsViews {
  crowdsec?(): Promise<import('./service/crowdsec.ts').CrowdSecView>;
  logs?(filter: 'all' | 'problems', before: number | null, limit: number): unknown;
  /** Upgraded cross-process log query & trace stitching (src/service/log-aggregator.ts). */
  logsQuery?(params: LogsQueryViewParams, signal: AbortSignal): unknown | Promise<unknown>;
  /** Persistent time-series metrics & trend warnings (src/service/metrics-history.ts); page sessions only. */
  metricsHistory?(range: '1h' | '6h' | '24h' | '7d'): unknown;
  runtimeMetrics?(before: number | null): unknown;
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
  /** Platform-wide L205 arbiter snapshot and quota settings; page sessions only, never a read-only token. */
  l205?: {
    snapshot(): unknown;
    updateQuota(body: unknown): unknown;
  };
  /** Read-only in-memory market ticker tape for the workbench footer; page sessions only, never a read-only token. */
  tickerTape?(): import('./ticker-tape.ts').TickerTapeView;
  /** Workbench footer ticker tape settings; page sessions only, never a read-only token. */
  tickerTapeConfig?: {
    view(): import('./ticker-tape.ts').TickerTapeConfigView;
    save(body: unknown): { conflict: boolean; view: import('./ticker-tape.ts').TickerTapeConfigView };
  };
}

const ok = (body: unknown): ModuleJsonReply => ({ status: 200, body });
const missing = (message: string): ModuleJsonReply => ({ status: 404, body: { code: 'not_found', message } });
const bad = (code: string, message: string): ModuleJsonReply => ({ status: 400, body: { code, message } });

const SESSION_LOG_KEYS = new Set(['before', 'limit', 'filter', 'q', 'source', 'from', 'to', 'traceId', 'format']);
const TOKEN_LOG_KEYS = new Set(['before', 'limit']);
const METRICS_RANGES = new Set(['1h', '6h', '24h', '7d']);
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;
const TRACE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,95}$/;

function extractLogItems(page: unknown): CsvLogRow[] {
  if (!page || typeof page !== 'object' || Array.isArray(page)) return [];
  const raw = (page as { items?: unknown }).items;
  if (!Array.isArray(raw)) return [];
  const rows: CsvLogRow[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const rec = item as Record<string, unknown>;
    const id = typeof rec.id === 'string' || typeof rec.id === 'number' ? String(rec.id) : '';
    const at = typeof rec.at === 'number' && Number.isFinite(rec.at) ? rec.at : 0;
    const level: LogLevel = rec.level === 'alert' || rec.level === 'problem' ? rec.level : 'info';
    const source: LogSource = isLogSource(rec.source) ? rec.source : 'executor';
    const traceId = typeof rec.traceId === 'string' && rec.traceId ? rec.traceId : null;
    const text = typeof rec.text === 'string' ? rec.text : '';
    rows.push({ id, at, level, source, traceId, text });
  }
  return rows;
}

function projectTokenLogsReply(reply: unknown): unknown {
  if (!reply || typeof reply !== 'object' || Array.isArray(reply)) return reply;
  const rec = reply as Record<string, unknown>;
  if (!Array.isArray(rec.items)) return reply;
  const items = rec.items.map(item => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return item;
    const row = item as Record<string, unknown>;
    return { id: row.id, at: row.at, level: row.level, text: row.text };
  });
  return {
    items,
    next: rec.next ?? null,
    ...(rec.pendingWrites !== undefined ? { pendingWrites: rec.pendingWrites } : {}),
  };
}

/** Shared operator commands and service logs, behind the same HTTP permissions as the execution routes. */
export function operationsHttp(views: OperationsViews | undefined): ModuleHttp {
  const logs = (defaultFilter: 'all' | 'problems') => async ({ url, access, signal }: ModuleRequest): Promise<ModuleReply> => {
    if (!views?.logs && !views?.logsQuery) return missing('本服务没有页面日志');
    const isSession = access === 'session';
    for (const key of url.searchParams.keys()) {
      if (!isSession && !TOKEN_LOG_KEYS.has(key)) {
        return { status: 403, body: { code: 'read_only', message: '只读令牌仅支持使用 before 和 limit 读取日志' } };
      }
      if (isSession && !SESSION_LOG_KEYS.has(key)) {
        return bad('invalid_query', `不支持的日志查询参数：${key}`);
      }
    }
    const get = (name: string) => url.searchParams.get(name);
    const beforeRaw = get('before');
    const limitRaw = get('limit');
    const filterRaw = get('filter');
    const qRaw = get('q');
    const sourceRaw = get('source');
    const fromRaw = get('from');
    const toRaw = get('to');
    const traceRaw = get('traceId');
    const formatRaw = get('format');

    if (beforeRaw !== null && !/^[1-9]\d{0,14}$/.test(beforeRaw)) {
      return bad('invalid_cursor', '翻页位置无效');
    }
    let filter: 'all' | 'problems' = defaultFilter;
    if (filterRaw !== null) {
      if (filterRaw !== 'all' && filterRaw !== 'problems') return bad('invalid_filter', 'filter 须为 all 或 problems');
      filter = filterRaw;
    }
    let format: 'json' | 'csv' | null = null;
    if (formatRaw !== null) {
      if (formatRaw !== 'json' && formatRaw !== 'csv') return bad('invalid_format', 'format 须为 json 或 csv');
      format = formatRaw;
    }
    const maxLimit = format ? LOG_EXPORT_MAX_ROWS : 200;
    const defaultLimit = format ? 500 : 100;
    if (limitRaw !== null && (!/^\d{1,4}$/.test(limitRaw) || Number(limitRaw) < 1 || Number(limitRaw) > maxLimit)) {
      return bad('invalid_limit', `每页条数须为 1–${maxLimit}`);
    }
    let q: string | null = null;
    if (qRaw !== null && qRaw.trim() !== '') {
      const trimmed = qRaw.trim();
      if (trimmed.length > 120 || CONTROL_CHAR_RE.test(trimmed)) return bad('invalid_query', '搜索关键词须不超过 120 字且不含控制字符');
      q = trimmed;
    }
    let source: LogSource | null = null;
    if (sourceRaw !== null && sourceRaw !== '' && sourceRaw !== 'all') {
      if (!isLogSource(sourceRaw)) return bad('invalid_source', `source 须为 ${LOG_SOURCES.join('、')}`);
      source = sourceRaw;
    }
    for (const value of [fromRaw, toRaw]) {
      if (value !== null && !/^\d{1,15}$/.test(value)) return bad('invalid_time', '起止时间须为毫秒时间戳');
    }
    const from = fromRaw === null ? null : Number(fromRaw);
    const to = toRaw === null ? null : Number(toRaw);
    if (from !== null && to !== null && from > to) return bad('invalid_time', '起始时间不能晚于结束时间');
    let traceId: string | null = null;
    if (traceRaw !== null && traceRaw.trim() !== '') {
      const trimmed = traceRaw.trim();
      if (!TRACE_ID_RE.test(trimmed)) return bad('invalid_trace_id', 'traceId 格式无效（须为 1–96 位字母数字或 _ . : -）');
      traceId = trimmed;
    }

    const before = beforeRaw === null ? null : Number(beforeRaw);
    const limit = limitRaw === null ? defaultLimit : Number(limitRaw);

    let reply: unknown;
    if (views.logsQuery) {
      reply = await views.logsQuery({ filter, before, limit, q, source, from, to, traceId, format, access }, signal);
    } else {
      reply = await views.logs!(filter, before, Math.min(200, limit));
    }

    if (!isSession) {
      return ok(projectTokenLogsReply(reply));
    }
    if (format === 'csv') {
      const items = extractLogItems(reply);
      const { csv } = formatLogsCsv(items, { maxRows: limit });
      return {
        kind: 'text',
        status: 200,
        contentType: 'text/csv; charset=utf-8',
        headers: { 'content-disposition': 'attachment; filename="service-logs.csv"' },
        body: csv,
      };
    }
    if (format === 'json') {
      const items = extractLogItems(reply);
      const rawNext = reply && typeof reply === 'object' && !Array.isArray(reply) ? (reply as { next?: unknown }).next : null;
      const next = typeof rawNext === 'string' ? rawNext : null;
      const { json } = formatLogsJson(items, {
        exportedAt: Date.now(),
        filter,
        query: { q, source, from, to, traceId },
        next,
      }, { maxRows: limit });
      return {
        kind: 'text',
        status: 200,
        contentType: 'application/json; charset=utf-8',
        headers: { 'content-disposition': 'attachment; filename="service-logs.json"' },
        body: json,
      };
    }
    return ok(reply);
  };

  const metricsHistory = ({ url, access }: ModuleRequest): ModuleJsonReply => {
    // Deliberately absent from READ_TOKEN_ROUTES; refused here as well as defense-in-depth.
    if (access !== 'session') return { status: 403, body: { code: 'read_only', message: '时序指标趋势只对登录的页面会话开放' } };
    if (!views?.metricsHistory) return missing('本服务没有时序指标趋势');
    for (const key of url.searchParams.keys()) {
      if (key !== 'range') return bad('invalid_query', `不支持的查询参数：${key}`);
    }
    const rangeRaw = url.searchParams.get('range') ?? '24h';
    if (!METRICS_RANGES.has(rangeRaw)) return bad('invalid_range', '时间范围须为 1h、6h、24h 或 7d');
    return ok(views.metricsHistory(rangeRaw as '1h' | '6h' | '24h' | '7d'));
  };

  const controlLogs = ({ url, access }: ModuleRequest): ModuleReply => {
    if (access !== 'session') return { status: 403, body: { code: 'read_only', message: '控制面日志只对登录的页面会话开放' } };
    for (const key of url.searchParams.keys()) {
      if (key !== 'limit' && key !== 'since') return bad('invalid_query', `不支持的查询参数：${key}`);
    }
    const limitRaw = url.searchParams.get('limit');
    if (limitRaw !== null && (!/^\d{1,3}$/.test(limitRaw) || Number(limitRaw) < 1 || Number(limitRaw) > 300)) {
      return bad('invalid_limit', '每页条数须为 1–300');
    }
    const sinceRaw = url.searchParams.get('since');
    if (sinceRaw !== null && !/^\d{1,12}$/.test(sinceRaw)) {
      return bad('invalid_cursor', 'since 参数无效');
    }
    // Hand-off marker tells the split control plane that executor verified the host, execution build and page session.
    // In standalone mode (no control proxy), clients receive available: false and keep control logs unconfigured.
    return {
      kind: 'text',
      status: 200,
      contentType: 'application/json; charset=utf-8',
      headers: { [CONTROL_HEADER]: '1' },
      body: JSON.stringify({ source: 'control', available: false, items: [] }),
    };
  };

  const dependencyHistory = ({ url, access }: ModuleRequest): ModuleJsonReply => {
    // Not on the read-only token's list (src/read-token.ts) either; refused here as well should it ever be added there.
    if (access !== 'session') return { status: 403, body: { code: 'read_only', message: '依赖故障时间线只对登录的页面会话开放' } };
    if (!views?.dependencyHistory) return missing('本服务没有依赖故障时间线');
    const get = (name: string) => url.searchParams.get(name);
    const key = get('key'), range = get('range'), from = get('from'), to = get('to'), before = get('before'), limit = get('limit');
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
      { method: 'GET', path: '/api/logs', timeoutMs: 8_000, handle: logs('all') },
      { method: 'GET', path: '/api/logs/problems', timeoutMs: 8_000, handle: logs('problems') },
      { method: 'GET', path: '/api/logs/control', handle: controlLogs },
      { method: 'GET', path: '/api/metrics/history', handle: metricsHistory },
      { method: 'GET', path: '/api/metrics/runtime', handle({ url }) {
        if (!views?.runtimeMetrics) return missing('本服务没有执行器运行采样');
        const params = url.searchParams, before = params.get('before');
        if (params.size !== (before === null ? 0 : 1)
          || (before !== null && (!/^[1-9]\d{0,15}$/.test(before) || !Number.isSafeInteger(Number(before))))) {
          return bad('invalid_cursor', '仅支持 before 毫秒时间戳');
        }
        return ok(views.runtimeMetrics(before === null ? null : Number(before)));
      } },
      { method: 'GET', path: '/api/crowdsec', async handle({ access }) {
        if (!views?.crowdsec) return missing('本服务没有拦截统计');
        const view = await views.crowdsec();
        return ok(access === 'read-token' ? readTokenCrowdSecView(view) : view);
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
      // 平台级 L205 账户/标的占用与配额仲裁接口：仅页面登录会话开放，只读令牌一律 403。
      { method: 'GET', path: '/api/risk/l205', handle({ access, url }) {
        if (access !== 'session') return { status: 403, body: { code: 'read_only', message: 'L205 仲裁状态仅对登录的页面会话开放' } };
        if (url.search) return { status: 400, body: { code: 'invalid_query', message: '不接受查询参数' } };
        return views?.l205 ? ok(views.l205.snapshot()) : missing('本服务没有 L205 仲裁器');
      } },
      { method: 'POST', path: '/api/risk/l205/quotas', async handle(request) {
        if (request.access !== 'session') return { status: 403, body: { code: 'read_only', message: 'L205 配额管理仅对登录的页面会话开放' } };
        return views?.l205 ? ok(views.l205.updateQuota(await request.readJson())) : missing('本服务没有 L205 仲裁器');
      } },
      // 工作台底部行情滚动条只读聚合：仅页面登录会话开放，只读令牌一律 403，不接受查询参数。
      { method: 'GET', path: '/api/ticker-tape', handle({ access, url }) {
        if (access !== 'session') return { status: 403, body: { code: 'read_only', message: '底部行情滚动条仅对登录的页面会话开放' } };
        if (url.search) return { status: 400, body: { code: 'invalid_query', message: '底部行情滚动条不接受查询参数' } };
        return views?.tickerTape ? ok(views.tickerTape()) : missing('本服务没有底部行情滚动条');
      } },
      // 工作台底部行情滚动条设置与持仓关注配置：仅页面登录会话开放，只读令牌一律 403。
      { method: 'GET', path: '/api/ticker-tape/config', handle({ access, url }) {
        if (access !== 'session') return { status: 403, body: { code: 'read_only', message: '底栏行情设置仅对登录的页面会话开放' } };
        if (url.search) return { status: 400, body: { code: 'invalid_query', message: '底栏行情设置不接受查询参数' } };
        return views?.tickerTapeConfig ? ok(views.tickerTapeConfig.view()) : missing('本服务没有底栏行情设置');
      } },
      { method: 'PUT', path: '/api/ticker-tape/config', async handle(request) {
        if (request.access !== 'session') return { status: 403, body: { code: 'read_only', message: '底栏行情设置仅对登录的页面会话开放' } };
        if (request.url.search) return { status: 400, body: { code: 'invalid_query', message: '底栏行情设置不接受查询参数' } };
        if (!views?.tickerTapeConfig) return missing('本服务没有底栏行情设置');
        const saved = views.tickerTapeConfig.save(await request.readJson());
        if (saved.conflict) {
          return {
            status: 409,
            body: { code: 'config_changed', message: '底栏设置已被其他窗口修改，请先载入最新配置', current: saved.view },
          };
        }
        return ok(saved.view);
      } },
    ],
  };
}
