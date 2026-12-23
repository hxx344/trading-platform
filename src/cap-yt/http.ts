// Cap Pendle YT-stcUSD HTTP 路由（docs/cap-yt.md、docs/mcp.md）。
// - GET /api/cap-yt、GET /api/cap-yt/history 允许 portfolio 只读令牌访问（touch: false / noFetch: true，0 外网请求，钱包原名与地址经白名单投影与脱敏）；
// - /api/cap-yt/alerts* 与全部写路由仅限已登录网页会话（只读令牌一律返回 403 read_only）。
import { ContractError, exactKeys } from '../contracts.ts';
import type { ModuleHttp, ModuleJsonReply, ModuleRequest } from '../module-routes.ts';
import { readTokenCapYtHistoryView, readTokenCapYtView } from '../read-token.ts';
import type { CapYtAlertsView } from './alerts.ts';
import { sanitizeCapYtError } from './contracts.ts';
import type { CapYtRefreshResult } from './feed.ts';
import { validCapYtHistoryRange, type CapYtHistoryRange, type CapYtHistoryView, type CapYtSnapshotView } from './model.ts';

export interface CapYtViews {
  view(options?: { touch?: boolean }): CapYtSnapshotView;
  overviewStatus?(): { stale: boolean; storage: { degraded: boolean; error: string | null }; wallets: readonly { walletId: string }[] };
  history(range: CapYtHistoryRange, signal?: AbortSignal, options?: { noFetch?: boolean }): Promise<CapYtHistoryView>;
  refresh(signal?: AbortSignal): Promise<CapYtRefreshResult>;
  saveCostBasis(walletId: string, costUsd: number | null | undefined, claimedYieldOverrideUsd?: number | null): CapYtSnapshotView;
  saveManualHedge(input: { id?: string; venue: string; qty: number; entryPriceUsd: number | null; note: string }): CapYtSnapshotView;
  deleteManualHedge(id: string): CapYtSnapshotView;
  alertsView?: () => CapYtAlertsView;
  saveAlerts?: (body: unknown) => CapYtAlertsView;
  testAlert?: () => Promise<{ ok: true; robot: string; sentAt: number }>;
}

const UUID_RE = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;
const HEDGE_ID_RE = /^[0-9a-zA-Z_-]{1,64}$/;
const ETH_ADDR_RE = /0x[0-9a-fA-F]{40}/;

function requireSession(request: ModuleRequest): void {
  if (request.access !== 'session') {
    throw new ContractError(403, 'read_only', 'Cap YT 监控接口包含个人钱包与对冲信息，不对只读令牌开放，请通过网页会话访问');
  }
}

function parseCostBasisBody(raw: unknown) {
  const body = exactKeys(raw, ['walletId'], ['costUsd', 'claimedYieldOverrideUsd']);
  if (typeof body.walletId !== 'string' || !UUID_RE.test(body.walletId)) {
    throw new ContractError(400, 'invalid_input', 'walletId 须为有效的资产钱包编号');
  }
  if (body.costUsd === undefined && body.claimedYieldOverrideUsd === undefined) {
    throw new ContractError(400, 'invalid_input', '请填写投入成本或已领底息');
  }
  function amount(v: unknown) {
    if (v === null || v === undefined) return v;
    if (typeof v !== 'number' || !Number.isFinite(v) || v < 0 || v > 1e9) {
      throw new ContractError(400, 'invalid_input', '成本与底息须为 0 至 10 亿之间的有限数值或 null');
    }
    return Math.round(v * 100) / 100;
  }
  return { walletId: body.walletId, costUsd: amount(body.costUsd), claimedYieldOverrideUsd: amount(body.claimedYieldOverrideUsd) };
}

function parseSaveHedgeBody(raw: unknown): { id?: string; venue: string; qty: number; entryPriceUsd: number | null; note: string } {
  const body = exactKeys(raw, ['venue', 'qty', 'entryPriceUsd', 'note'], ['id']);
  let id: string | undefined;
  if (body.id !== undefined) {
    if (typeof body.id !== 'string' || !HEDGE_ID_RE.test(body.id.trim())) {
      throw new ContractError(400, 'invalid_input', '对冲记录编号无效');
    }
    id = body.id.trim();
  }
  if (typeof body.venue !== 'string') {
    throw new ContractError(400, 'invalid_input', '请填写交易所名称');
  }
  const venue = body.venue.trim();
  if (!venue || venue.length > 40 || ETH_ADDR_RE.test(venue)) {
    throw new ContractError(400, 'invalid_input', '交易所名称长度须为 1–40 字符且不含以太坊地址');
  }
  if (typeof body.qty !== 'number' || !Number.isFinite(body.qty) || body.qty <= 0 || body.qty > 1e10) {
    throw new ContractError(400, 'invalid_input', '对冲数量须为大于 0 且不超过 100 亿的有限数');
  }
  const roundedQty = Math.round(body.qty * 10_000) / 10_000;
  if (roundedQty <= 0) {
    throw new ContractError(400, 'invalid_input', '对冲数量至少为 0.0001 CAP');
  }
  let entryPriceUsd: number | null = null;
  if (body.entryPriceUsd !== null) {
    if (typeof body.entryPriceUsd !== 'number' || !Number.isFinite(body.entryPriceUsd) || body.entryPriceUsd <= 0 || body.entryPriceUsd > 1e6) {
      throw new ContractError(400, 'invalid_input', '空单均价须为正数或 null');
    }
    const roundedPrice = Math.round(body.entryPriceUsd * 1_000_000) / 1_000_000;
    if (roundedPrice <= 0) {
      throw new ContractError(400, 'invalid_input', '空单均价至少为 $0.000001');
    }
    entryPriceUsd = roundedPrice;
  }
  if (typeof body.note !== 'string') {
    throw new ContractError(400, 'invalid_input', '备注须为文本');
  }
  const note = body.note.trim();
  if (note.length > 120 || ETH_ADDR_RE.test(note)) {
    throw new ContractError(400, 'invalid_input', '备注最长 120 字符且不可包含完整以太坊地址');
  }
  return {
    ...(id ? { id } : {}),
    venue,
    qty: roundedQty,
    entryPriceUsd,
    note,
  };
}

function parseDeleteHedgeBody(raw: unknown): { id: string } {
  const body = exactKeys(raw, ['id']);
  if (typeof body.id !== 'string' || !HEDGE_ID_RE.test(body.id.trim())) {
    throw new ContractError(400, 'invalid_input', '对冲记录编号无效');
  }
  return { id: body.id.trim() };
}

export function capYtHttp(views: CapYtViews | undefined): ModuleHttp {
  const missing = (): ModuleJsonReply => ({
    status: 404,
    body: { code: 'not_found', message: views ? '不存在' : '本服务未启用 Cap YT 监控模块' },
  });

  const handleStorageWrite = (fn: () => CapYtSnapshotView): ModuleJsonReply => {
    try {
      return { status: 200, body: fn() };
    } catch (error) {
      if (error instanceof ContractError) throw error;
      const msg = sanitizeCapYtError(error, '保存失败');
      if (msg.includes('最多保存')) {
        return { status: 400, body: { code: 'limit_reached', message: msg } };
      }
      return { status: 503, body: { code: 'storage_unavailable', message: msg } };
    }
  };

  return {
    key: 'capYt',
    enabled: () => views !== undefined,
    routes: [
      {
        method: 'GET',
        path: '/api/cap-yt',
        handle(request) {
          if (!views) return missing();
          if (request.access === 'read-token') {
            return { status: 200, body: readTokenCapYtView(views.view({ touch: false })) };
          }
          return { status: 200, body: views.view({ touch: true }) };
        },
      },
      {
        method: 'GET',
        path: '/api/cap-yt/history',
        async handle(request) {
          if (!views) return missing();
          const all = request.url.searchParams.getAll('range');
          if (all.length > 1) {
            return { status: 400, body: { code: 'invalid_range', message: 'range 参数重复' } };
          }
          const raw = all[0] ?? '';
          if (raw !== '' && !validCapYtHistoryRange(raw)) {
            return { status: 400, body: { code: 'invalid_range', message: '无效的时间区间，支持 7d、30d、all' } };
          }
          const range: CapYtHistoryRange = raw === '' ? 'all' : raw;
          if (request.access === 'read-token') {
            const hist = await views.history(range, request.signal, { noFetch: true });
            return { status: 200, body: readTokenCapYtHistoryView(hist) };
          }
          return { status: 200, body: await views.history(range, request.signal) };
        },
      },
      {
        method: 'POST',
        path: '/api/cap-yt/refresh',
        timeoutMs: 25_000,
        async handle(request) {
          requireSession(request);
          if (!views) return missing();
          try {
            exactKeys(await request.readJson(), []);
            return { status: 200, body: await views.refresh(request.signal) };
          } catch (error) {
            if (error instanceof ContractError) throw error;
            if (request.signal.aborted) {
              return { status: 504, body: { code: 'timeout', message: 'Cap YT 手动刷新超时或已取消' } };
            }
            return { status: 500, body: { code: 'internal', message: 'Cap YT 手动刷新失败' } };
          }
        },
      },
      {
        method: 'POST',
        path: '/api/cap-yt/cost-basis',
        async handle(request) {
          requireSession(request);
          if (!views) return missing();
          const parsed = parseCostBasisBody(await request.readJson());
          return handleStorageWrite(() => views.saveCostBasis(parsed.walletId, parsed.costUsd, parsed.claimedYieldOverrideUsd));
        },
      },
      {
        method: 'POST',
        path: '/api/cap-yt/hedges/save',
        async handle(request) {
          requireSession(request);
          if (!views) return missing();
          const parsed = parseSaveHedgeBody(await request.readJson());
          return handleStorageWrite(() => views.saveManualHedge(parsed));
        },
      },
      {
        method: 'POST',
        path: '/api/cap-yt/hedges/delete',
        async handle(request) {
          requireSession(request);
          if (!views) return missing();
          const parsed = parseDeleteHedgeBody(await request.readJson());
          return handleStorageWrite(() => views.deleteManualHedge(parsed.id));
        },
      },
      {
        method: 'GET',
        path: '/api/cap-yt/alerts',
        handle(request) {
          requireSession(request);
          if (!views?.alertsView) return missing();
          return { status: 200, body: views.alertsView() };
        },
      },
      {
        method: 'POST',
        path: '/api/cap-yt/alerts/config',
        async handle(request) {
          requireSession(request);
          if (!views?.saveAlerts) return missing();
          return { status: 200, body: views.saveAlerts(await request.readJson()) };
        },
      },
      {
        method: 'POST',
        path: '/api/cap-yt/alerts/test',
        timeoutMs: 15_000,
        async handle(request) {
          requireSession(request);
          if (!views?.testAlert) return missing();
          exactKeys(await request.readJson(), []);
          return { status: 200, body: await views.testAlert() };
        },
      },
    ],
    fallbacks: [
      { prefix: '/api/cap-yt/', handle: missing },
    ],
  };
}
