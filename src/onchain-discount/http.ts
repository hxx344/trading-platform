// Top 100 链上折价与「砸盘 vs 超发」归因监控 HTTP 路由（docs/onchain-discount.md）。
// - GET /api/onchain-discount/{state,detail} 允许 public 只读令牌访问（零外网，走白名单投影）；
// - /api/onchain-discount/alerts 与全部 POST 写路由仅限已登录网页会话（只读令牌返回 403 read_only）。
import { ContractError, exactKeys } from '../contracts.ts';
import type { ModuleHttp, ModuleJsonReply, ModuleRequest } from '../module-routes.ts';
import {
  readTokenOnchainDiscountDetailView,
  readTokenOnchainDiscountStateView,
} from '../read-token.ts';
import {
  TARGET_ID_RE,
  isSupportedChainId,
  isValidAssetCategory,
  isValidDetailRange,
  isValidSymbol,
  isValidTokenAddress,
  normalizeSymbol,
  normalizeTokenAddress,
  sanitizeOnchainDiscountError,
} from './contracts.ts';
import type { SaveCustomTargetInput } from './store.ts';
import type {
  DetailTimeRange,
  OnchainDiscountAlertsView,
  OnchainDiscountDetailView,
  OnchainDiscountRefreshResult,
  OnchainDiscountStateView,
} from './types.ts';

export interface OnchainDiscountViews {
  state(): OnchainDiscountStateView;
  detail(id: string, range: DetailTimeRange): OnchainDiscountDetailView;
  refresh(targetId?: string | null, signal?: AbortSignal): Promise<OnchainDiscountRefreshResult>;
  setSampling(enabled: boolean): OnchainDiscountStateView;
  saveTarget(input: SaveCustomTargetInput): OnchainDiscountStateView;
  deleteTarget(id: string): OnchainDiscountStateView;
  alertsView(): OnchainDiscountAlertsView;
  saveAlerts(body: unknown): OnchainDiscountAlertsView;
  testAlert(): Promise<{ ok: true; robot: string; sentAt: number }>;
}

function requireSession(request: ModuleRequest): void {
  if (request.access !== 'session') {
    throw new ContractError(403, 'read_only', '链上折价监控写入与告警接口暂不对只读令牌开放，请通过已登录网页会话访问');
  }
}

function parseSaveTargetBody(raw: unknown): SaveCustomTargetInput {
  const body = exactKeys(
    raw,
    ['anchorSymbol', 'tokenSymbol', 'chainId', 'tokenAddress', 'category'],
    ['id', 'displayName', 'decimals', 'protocol', 'fixedCap', 'checkPaused', 'enabled', 'notes', 'requestId'],
  );
  if (body.requestId !== undefined && (typeof body.requestId !== 'string' || !TARGET_ID_RE.test(body.requestId))) {
    throw new ContractError(400, 'invalid_input', 'requestId 无效');
  }
  let id: string | undefined;
  if (body.id !== undefined && body.id !== null && body.id !== '') {
    if (typeof body.id !== 'string' || !TARGET_ID_RE.test(body.id.trim())) {
      throw new ContractError(400, 'invalid_input', '目标 ID 无效');
    }
    id = body.id.trim();
  }
  if (!isValidSymbol(body.anchorSymbol)) {
    throw new ContractError(400, 'invalid_input', '锚定现货币种代码须为 1–24 位字母、数字或连字符');
  }
  if (!isValidSymbol(body.tokenSymbol)) {
    throw new ContractError(400, 'invalid_input', '链上代币代码须为 1–24 位字母、数字或连字符');
  }
  const chainIdRaw = body.chainId === 'solana'
    ? 'solana'
    : (typeof body.chainId === 'number' ? body.chainId : NaN);
  if (!isSupportedChainId(chainIdRaw)) {
    throw new ContractError(400, 'invalid_input', '仅支持 Ethereum(1) / Arbitrum(42161) / Base(8453) / BSC(56) / Avalanche(43114) / Solana');
  }
  if (!isValidTokenAddress(chainIdRaw, body.tokenAddress)) {
    throw new ContractError(400, 'invalid_input', chainIdRaw === 'solana' ? 'Solana Mint 地址格式无效' : 'EVM 合约地址须为 0x 开头的 42 位十六进制地址');
  }
  if (!isValidAssetCategory(body.category)) {
    throw new ContractError(400, 'invalid_input', '资产类别无效');
  }
  let decimals = chainIdRaw === 'solana' ? 9 : 18;
  if (body.decimals !== undefined) {
    if (typeof body.decimals !== 'number' || !Number.isInteger(body.decimals) || body.decimals < 0 || body.decimals > 36) {
      throw new ContractError(400, 'invalid_input', '代币小数位须为 0–36 的整数');
    }
    decimals = body.decimals;
  }
  let displayName: string | undefined;
  if (body.displayName !== undefined && body.displayName !== null) {
    if (typeof body.displayName !== 'string' || body.displayName.trim().length > 60) {
      throw new ContractError(400, 'invalid_input', '展示名称最长 60 字符');
    }
    displayName = body.displayName.trim() || undefined;
  }
  let protocol: string | null = null;
  if (body.protocol !== undefined && body.protocol !== null && body.protocol !== '') {
    if (typeof body.protocol !== 'string' || body.protocol.trim().length > 48) {
      throw new ContractError(400, 'invalid_input', '协议/桥名称最长 48 字符');
    }
    protocol = body.protocol.trim();
  }
  let fixedCap: boolean | undefined;
  if (body.fixedCap !== undefined) {
    if (typeof body.fixedCap !== 'boolean') throw new ContractError(400, 'invalid_input', 'fixedCap 须为布尔值');
    fixedCap = body.fixedCap;
  }
  let checkPaused = false;
  if (body.checkPaused !== undefined) {
    if (typeof body.checkPaused !== 'boolean') throw new ContractError(400, 'invalid_input', 'checkPaused 须为布尔值');
    checkPaused = body.checkPaused;
  }
  let enabled: boolean | undefined;
  if (body.enabled !== undefined) {
    if (typeof body.enabled !== 'boolean') throw new ContractError(400, 'invalid_input', 'enabled 须为布尔值');
    enabled = body.enabled;
  }
  let notes = '';
  if (body.notes !== undefined) {
    if (typeof body.notes !== 'string' || body.notes.trim().length > 200) {
      throw new ContractError(400, 'invalid_input', '备注最长 200 字符');
    }
    notes = body.notes.trim();
  }

  return {
    ...(id ? { id } : {}),
    anchorSymbol: normalizeSymbol(body.anchorSymbol),
    tokenSymbol: normalizeSymbol(body.tokenSymbol),
    displayName,
    chainId: chainIdRaw,
    tokenAddress: normalizeTokenAddress(chainIdRaw, body.tokenAddress),
    decimals,
    category: body.category,
    protocol,
    ...(fixedCap !== undefined ? { fixedCap } : {}),
    checkPaused,
    enabled,
    notes,
  };
}

export function onchainDiscountHttp(views: OnchainDiscountViews | undefined): ModuleHttp {
  const missing = (): ModuleJsonReply => ({
    status: 404,
    body: { code: 'not_found', message: views ? '不存在' : '本服务未启用链上折价与超发监控模块' },
  });

  const handleWrite = <T,>(fn: () => T): ModuleJsonReply => {
    try {
      return { status: 200, body: fn() };
    } catch (error) {
      if (error instanceof ContractError) throw error;
      return { status: 400, body: { code: 'invalid_operation', message: sanitizeOnchainDiscountError(error, '保存失败') } };
    }
  };

  return {
    key: 'onchainDiscount',
    enabled: () => views !== undefined,
    routes: [
      {
        method: 'GET',
        path: '/api/onchain-discount/state',
        handle(request) {
          if (!views) return missing();
          if (request.access === 'read-token') {
            return { status: 200, body: readTokenOnchainDiscountStateView(views.state()) };
          }
          return { status: 200, body: views.state() };
        },
      },
      {
        method: 'GET',
        path: '/api/onchain-discount/detail',
        handle(request) {
          if (!views) return missing();
          const id = request.url.searchParams.get('id')?.trim() ?? '';
          if (!id || !TARGET_ID_RE.test(id)) {
            return { status: 400, body: { code: 'invalid_input', message: '缺少或无效的监控标的 id' } };
          }
          const rawRange = request.url.searchParams.get('range') ?? '24h';
          if (!isValidDetailRange(rawRange)) {
            return { status: 400, body: { code: 'invalid_range', message: '无效的时间范围，支持 6h、24h、7d、14d' } };
          }
          if (request.access === 'read-token') {
            return { status: 200, body: readTokenOnchainDiscountDetailView(views.detail(id, rawRange)) };
          }
          return { status: 200, body: views.detail(id, rawRange) };
        },
      },
      {
        method: 'GET',
        path: '/api/onchain-discount/alerts',
        handle(request) {
          requireSession(request);
          if (!views) return missing();
          return { status: 200, body: views.alertsView() };
        },
      },
      {
        method: 'POST',
        path: '/api/onchain-discount/refresh',
        timeoutMs: 30_000,
        async handle(request) {
          requireSession(request);
          if (!views) return missing();
          const body = exactKeys(await request.readJson(), [], ['targetId', 'requestId']);
          if (body.requestId !== undefined && (typeof body.requestId !== 'string' || !TARGET_ID_RE.test(body.requestId))) {
            throw new ContractError(400, 'invalid_input', 'requestId 无效');
          }
          let targetId: string | null = null;
          if (body.targetId !== undefined && body.targetId !== null && body.targetId !== '') {
            if (typeof body.targetId !== 'string' || !TARGET_ID_RE.test(body.targetId.trim())) {
              throw new ContractError(400, 'invalid_input', 'targetId 无效');
            }
            targetId = body.targetId.trim();
          }
          try {
            return { status: 200, body: await views.refresh(targetId, request.signal) };
          } catch (error) {
            if (error instanceof ContractError) throw error;
            if (request.signal.aborted) {
              return { status: 504, body: { code: 'timeout', message: '手动刷新超时或已取消' } };
            }
            return { status: 500, body: { code: 'internal', message: sanitizeOnchainDiscountError(error, '手动刷新失败') } };
          }
        },
      },
      {
        method: 'POST',
        path: '/api/onchain-discount/sampling',
        async handle(request) {
          requireSession(request);
          if (!views) return missing();
          const body = exactKeys(await request.readJson(), ['enabled'], ['requestId']);
          if (typeof body.enabled !== 'boolean'
            || (body.requestId !== undefined && (typeof body.requestId !== 'string' || !TARGET_ID_RE.test(body.requestId)))) {
            throw new ContractError(400, 'invalid_input', '采样开关参数无效');
          }
          return handleWrite(() => views.setSampling(body.enabled as boolean));
        },
      },
      {
        method: 'POST',
        path: '/api/onchain-discount/targets/save',
        async handle(request) {
          requireSession(request);
          if (!views) return missing();
          const parsed = parseSaveTargetBody(await request.readJson());
          return handleWrite(() => views.saveTarget(parsed));
        },
      },
      {
        method: 'POST',
        path: '/api/onchain-discount/targets/delete',
        async handle(request) {
          requireSession(request);
          if (!views) return missing();
          const body = exactKeys(await request.readJson(), ['id'], ['requestId']);
          if (body.requestId !== undefined && (typeof body.requestId !== 'string' || !TARGET_ID_RE.test(body.requestId))) {
            throw new ContractError(400, 'invalid_input', 'requestId 无效');
          }
          if (typeof body.id !== 'string' || !TARGET_ID_RE.test(body.id.trim())) {
            throw new ContractError(400, 'invalid_input', '目标 ID 无效');
          }
          const targetId = body.id.trim();
          return handleWrite(() => views.deleteTarget(targetId));
        },
      },
      {
        method: 'POST',
        path: '/api/onchain-discount/alerts/config',
        async handle(request) {
          requireSession(request);
          if (!views) return missing();
          const raw = await request.readJson();
          return handleWrite(() => views.saveAlerts(raw));
        },
      },
      {
        method: 'POST',
        path: '/api/onchain-discount/alerts/test',
        timeoutMs: 15_000,
        async handle(request) {
          requireSession(request);
          if (!views) return missing();
          const body = exactKeys(await request.readJson(), [], ['requestId']);
          if (body.requestId !== undefined && (typeof body.requestId !== 'string' || !TARGET_ID_RE.test(body.requestId))) {
            throw new ContractError(400, 'invalid_input', 'requestId 无效');
          }
          return { status: 200, body: await views.testAlert() };
        },
      },
    ],
    fallbacks: [
      { prefix: '/api/onchain-discount/', handle: missing },
    ],
  };
}
