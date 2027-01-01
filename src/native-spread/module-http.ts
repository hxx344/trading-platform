import { ContractError, UUID, VENUE_NAMES, exactKeys, isExecutionRequestId } from '../contracts.ts';
import { NATIVE_MANUAL_REFRESH_MIN_MS } from '../dual-leg/native-portfolio.ts';
import { NATIVE_SYMBOLS } from '../live/native-symbols.ts';
import type { ModuleHttp, ModuleRequest, ModuleRoute } from '../module-routes.ts';

/** 在「交易账户」页面录入下单账户的场所（Hyperliquid 主盘沿用原有的 hl-account 路由）。 */
export const NATIVE_ACCOUNT_VENUES = ['okx', 'aster', 'bitget', 'gate', 'lighter', 'rh-lighter', 'hl-xyz'] as const;
export type NativeAccountVenue = typeof NATIVE_ACCOUNT_VENUES[number];

export interface NativeSpreadHttpViews {
  varSession?: {
    view(): unknown;
    update(body: unknown): Promise<unknown>;
    refreshNow?(body: unknown): Promise<unknown>;
    remove?(body: unknown): Promise<unknown>;
  };
  /** Hyperliquid 下单账户：视图只含打码地址与状态，不含私钥。 */
  hlAccount?: {
    view(): unknown;
    update(body: unknown): Promise<unknown>;
    remove(body: unknown): Promise<unknown>;
  };
  /** OKX / Aster / Bitget / Gate / Lighter / Lighter RH / Hyperliquid XYZ 下单账户：视图只含打码标识与状态，不含密钥。 */
  venueAccounts?: Partial<Record<NativeAccountVenue, {
    view(): unknown;
    update(body: unknown): Promise<unknown>;
    remove(body: unknown): Promise<unknown>;
  }>>;
  /** Binance / Bybit / OKX 静态执行账户托管状态只读视图（仅返回打码 UID、模式与启用状态，不含密钥）。 */
  cexAccounts?(): unknown;
  symbols?(): unknown;
  details?(input: unknown, signal: AbortSignal): Promise<unknown>;
  funding?(input: unknown, signal: AbortSignal): Promise<unknown>;
}

export interface NativeSpreadHttpExecution {
  nativeConfigured(): boolean;
  nativeRequestStatus(input: unknown, session: string): unknown;
  nativeState(): unknown;
  refreshNativePortfolio(options: { minIntervalMs: number }): Promise<unknown>;
  markNativeManual(input: unknown, session: string): unknown;
  nativePreview(input: unknown, session: string, signal?: AbortSignal): Promise<unknown>;
  startNative(input: unknown, session: string): unknown;
  pauseNative(input: unknown, session: string): unknown;
  previewNativeControl(input: unknown, session: string): unknown;
  confirmNativeControl(input: unknown, session: string): unknown;
  stopNative(id: string, request?: { requestId: string; session: string; closeOnly?: true }): unknown;
  acknowledgeNativeAdl?(input: unknown, session: string): unknown;
}

const noSession = { status: 404, body: { code: 'not_found', message: '本服务未启用原生跨所 Variational 会话' } };
const noHyperliquid = { status: 404, body: { code: 'not_found', message: '本服务未启用原生跨所 Hyperliquid 账户' } };
const noNative = { status: 404, body: { code: 'not_found', message: '本服务未启用原生跨所交易' } };
const ok = (body: unknown) => ({ status: 200, body });

function session(request: ModuleRequest): string {
  if (request.access !== 'session') throw new ContractError(401, 'session', '需要登录');
  return request.sessionId;
}

export function nativeSpreadHttp(execution: NativeSpreadHttpExecution, views: NativeSpreadHttpViews | undefined): ModuleHttp {
  const variational = views?.varSession, hyperliquid = views?.hlAccount;
  return {
    key: 'nativeSpread',
    enabled: () => execution.nativeConfigured(),
    routes: [
      { method: 'GET', path: '/api/native-spread/var-session', handle: request => {
        session(request);
        return variational ? ok(variational.view()) : noSession;
      } },
      { method: 'POST', path: '/api/native-spread/var-session', handle: async request => {
        session(request);
        return variational ? ok(await variational.update(await request.readJson())) : noSession;
      } },
      { method: 'POST', path: '/api/native-spread/var-session/refresh', handle: async request => {
        session(request);
        return variational?.refreshNow ? ok(await variational.refreshNow(await request.readJson())) : noSession;
      } },
      { method: 'POST', path: '/api/native-spread/var-session/remove', handle: async request => {
        session(request);
        return variational?.remove ? ok(await variational.remove(await request.readJson())) : noSession;
      } },
      { method: 'GET', path: '/api/native-spread/hl-account', handle: request => {
        session(request);
        return hyperliquid ? ok(hyperliquid.view()) : noHyperliquid;
      } },
      { method: 'POST', path: '/api/native-spread/hl-account', handle: async request => {
        session(request);
        return hyperliquid ? ok(await hyperliquid.update(await request.readJson())) : noHyperliquid;
      } },
      { method: 'POST', path: '/api/native-spread/hl-account/remove', handle: async request => {
        session(request);
        return hyperliquid ? ok(await hyperliquid.remove(await request.readJson())) : noHyperliquid;
      } },
      ...NATIVE_ACCOUNT_VENUES.flatMap((venue): ModuleRoute[] => {
        const account = views?.venueAccounts?.[venue];
        const missing = { status: 404, body: { code: 'not_found', message: `本服务未启用原生跨所 ${VENUE_NAMES[venue]} 账户` } };
        const path = `/api/native-spread/${venue}-account` as const;
        return [
          { method: 'GET', path, handle: request => {
            session(request);
            return account ? ok(account.view()) : missing;
          } },
          { method: 'POST', path, handle: async request => {
            session(request);
            return account ? ok(await account.update(await request.readJson())) : missing;
          } },
          { method: 'POST', path: `${path}/remove`, handle: async request => {
            session(request);
            return account ? ok(await account.remove(await request.readJson())) : missing;
          } },
        ];
      }),
      { method: 'GET', path: '/api/native-spread/cex-accounts', handle: request => {
        session(request);
        return views?.cexAccounts
          ? ok(views.cexAccounts()) : { status: 404, body: { code: 'not_found', message: '本服务未提供主 CEX 执行账户托管视图' } };
      } },
      { method: 'GET', path: '/api/native-spread/symbols', handle: () => {
        if (!execution.nativeConfigured()) return noNative;
        return ok(views?.symbols ? views.symbols() : { symbols: [...NATIVE_SYMBOLS], core: [...NATIVE_SYMBOLS], source: 'static' });
      } },
      { method: 'GET', path: '/api/native-spread/details', timeoutMs: 20_000, handle: async request => {
        session(request);
        const { url, signal } = request;
        if (!execution.nativeConfigured()) return noNative;
        if (!views?.details) return { status: 503, body: { code: 'not_ready', message: '原生跨所详情尚未初始化' } };
        const query = Object.fromEntries(url.searchParams);
        if (Object.keys(query).length !== url.searchParams.size) return { status: 400, body: { code: 'invalid_query', message: '查询参数重复' } };
        return ok(await views.details(query, signal));
      } },
      { method: 'GET', path: '/api/native-spread/funding', timeoutMs: 20_000, handle: async request => {
        session(request);
        const { url, signal } = request;
        if (!execution.nativeConfigured()) return noNative;
        if (!views?.funding) return { status: 503, body: { code: 'not_ready', message: '原生跨所资金费读取尚未初始化' } };
        const query = Object.fromEntries(url.searchParams);
        if (Object.keys(query).length !== url.searchParams.size) return { status: 400, body: { code: 'invalid_query', message: '查询参数重复' } };
        return ok(await views.funding(query, signal));
      } },
      { method: 'POST', path: '/api/native-spread/request-status', handle: async request => {
        const sid = session(request);
        return ok(execution.nativeRequestStatus(await request.readJson(), sid));
      } },
      { method: 'GET', path: '/api/native-spread/state', handle: () => ok(execution.nativeState()) },
      { method: 'POST', path: '/api/native-spread/refresh', handle: async request => {
        session(request);
        exactKeys(await request.readJson(), []);
        return ok(await execution.refreshNativePortfolio({ minIntervalMs: NATIVE_MANUAL_REFRESH_MIN_MS }));
      } },
      { method: 'POST', path: '/api/native-spread/manual-position', handle: async request => {
        const sid = session(request);
        return ok(execution.markNativeManual(await request.readJson(), sid));
      } },
      { method: 'POST', path: '/api/native-spread/preview', handle: async request => {
        const sid = session(request);
        return ok(await execution.nativePreview(await request.readJson(), sid, request.signal));
      } },
      { method: 'POST', path: '/api/native-spread/start', handle: async request => {
        const sid = session(request);
        return ok(execution.startNative(await request.readJson(), sid));
      } },
      { method: 'POST', path: '/api/native-spread/pause', handle: async request => {
        const sid = session(request);
        return ok(execution.pauseNative(await request.readJson(), sid));
      } },
      { method: 'POST', path: '/api/native-spread/rule-preview', handle: async request => {
        const sid = session(request);
        return ok(execution.previewNativeControl(await request.readJson(), sid));
      } },
      { method: 'POST', path: '/api/native-spread/rule-control', handle: async request => {
        const sid = session(request);
        return ok(execution.confirmNativeControl(await request.readJson(), sid));
      } },
      { method: 'POST', path: '/api/native-spread/stop', handle: async request => {
        const sid = session(request);
        const body = exactKeys(await request.readJson(), ['id', 'requestId'], ['closeOnly']);
        if (typeof body.id !== 'string' || !UUID.test(body.id) || !isExecutionRequestId(body.requestId) ||
          (body.closeOnly !== undefined && body.closeOnly !== true)) {
          throw new ContractError(400, 'native_rule', '规则或请求编号无效');
        }
        return ok(execution.stopNative(body.id, { requestId: body.requestId, session: sid, ...(body.closeOnly ? { closeOnly: true } : {}) }));
      } },
      { method: 'POST', path: '/api/native-spread/adl/acknowledge', handle: async request => {
        const sid = session(request);
        if (!execution.nativeConfigured() || !execution.acknowledgeNativeAdl) return noNative;
        return ok(execution.acknowledgeNativeAdl(await request.readJson(), sid));
      } },
    ],
  };
}
