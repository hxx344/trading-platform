// 币种阶段与见顶见底研判（tokenRegime）HTTP 路由（docs/token-regime.md 第 7.2 节、docs/mcp.md）。
// - GET /api/token-regime/{state,detail} 允许 public 只读令牌访问（touch: false，0 外网请求，经白名单短地址投影防别名表污染）；
// - /api/token-regime/search（联网）、/api/token-regime/alerts* 与全部写操作仅限已登录网页会话（只读令牌返回 403 read_only）。
import { ContractError, exactKeys } from '../contracts.ts';
import type { ModuleHttp, ModuleJsonReply, ModuleRequest } from '../module-routes.ts';
import {
  readTokenTokenRegimeAlphaControlView,
  readTokenTokenRegimeDetailView,
  readTokenTokenRegimeStateView,
} from '../read-token.ts';
import type { TokenRegimeAlertsView } from './alerts.ts';
import {
  ALPHA_CONTROL_VERDICTS,
  type AlphaControlRefreshResult,
  type AlphaControlStateView,
  type AlphaControlVerdict,
} from './alpha-control-rules.ts';
import type { AlphaControlStateQuery } from './alpha-control-scanner.ts';
import {
  isSupportedChainId,
  isValidAddressTagType,
  isValidEvmAddress,
  isValidSymbol,
  isValidUnlockCategory,
  normalizeEvmAddress,
  normalizeSymbol,
  sanitizeTokenRegimeError,
  validBlockscoutUrl,
  type AddressTagType,
  type TokenRegimeChainId,
  type UnlockCategory,
} from './contracts.ts';
import type { SaveAddressTagInput, SaveUnlockEventInput, SaveWatchedTokenInput } from './store.ts';
import {
  validDetailRange,
  validPerpInterval,
  type DetailTimeRange,
  type PerpHistoryInterval,
  type SearchCandidateResult,
  type TokenChainBinding,
  type TokenRegimeDetailView,
  type TokenRegimeRefreshResult,
  type TokenRegimeSamplingChange,
  type TokenRegimeStateView,
} from './types.ts';

export interface TokenRegimeViews {
  state(options?: { touch?: boolean }): TokenRegimeStateView;
  overviewStatus?(): { storageAvailable: boolean; samplingEnabled: boolean; kpis: { watchedCount: number } };
  detail(id: string, range: DetailTimeRange, interval: PerpHistoryInterval, options?: { touch?: boolean }): TokenRegimeDetailView;
  alphaControl?(query?: AlphaControlStateQuery, options?: { touch?: boolean }): AlphaControlStateView;
  refreshAlphaControl?(input?: { alphaKey?: string | null }, signal?: AbortSignal): Promise<AlphaControlRefreshResult>;
  search(query: string, signal?: AbortSignal): Promise<SearchCandidateResult>;
  refresh(target?: string | null | TokenRegimeSamplingChange, signal?: AbortSignal): Promise<TokenRegimeRefreshResult>;
  saveWatchedToken(input: SaveWatchedTokenInput): TokenRegimeStateView;
  deleteWatchedToken(id: string): TokenRegimeStateView;
  saveAddressTag(input: SaveAddressTagInput): TokenRegimeStateView;
  deleteAddressTag(chainId: TokenRegimeChainId, address: string, tokenId: string | null): TokenRegimeStateView;
  saveUnlockEvent(input: SaveUnlockEventInput): TokenRegimeStateView;
  deleteUnlockEvent(id: string): TokenRegimeStateView;
  alertsView(): TokenRegimeAlertsView;
  saveAlerts(body: unknown): TokenRegimeAlertsView;
  testAlert(): Promise<{ ok: true; robot: string; sentAt: number }>;
}

const ID_RE = /^[a-zA-Z0-9_-]{1,64}$/;
const SLUG_RE = /^[a-z0-9-]{1,80}$/;
const ALPHA_KEY_RE = /^[a-zA-Z0-9_:.-]{1,160}$/;

function parseOptionalAgeDays(raw: string | null): { ok: true; value: number | null } | { ok: false } {
  if (raw === null || raw.trim() === '') return { ok: true, value: null };
  const num = Number(raw.trim());
  if (!Number.isFinite(num) || num < 0 || num > 3650) return { ok: false };
  return { ok: true, value: num };
}

function requireSession(request: ModuleRequest): void {
  if (request.access !== 'session') {
    throw new ContractError(403, 'read_only', '币种阶段研判接口暂不对只读令牌开放，请通过已登录网页会话访问');
  }
}

function parseSaveWatchlistBody(raw: unknown): SaveWatchedTokenInput {
  const body = exactKeys(
    raw,
    ['symbol', 'chains'],
    ['id', 'displayName', 'llamaSlug', 'totalSupply', 'notes', 'enabled'],
  );
  if (!isValidSymbol(body.symbol)) {
    throw new ContractError(400, 'invalid_input', '币种符号须为 1–24 位字母、数字、连字符或下划线');
  }
  const symbol = normalizeSymbol(body.symbol);
  let id: string | undefined;
  if (body.id !== undefined) {
    if (typeof body.id !== 'string' || !ID_RE.test(body.id.trim())) {
      throw new ContractError(400, 'invalid_input', '观察币 ID 无效');
    }
    id = body.id.trim();
  }
  let displayName: string | undefined;
  if (body.displayName !== undefined) {
    if (typeof body.displayName !== 'string' || body.displayName.trim().length > 48) {
      throw new ContractError(400, 'invalid_input', '展示名称最长 48 字符');
    }
    displayName = body.displayName.trim();
  }
  let llamaSlug: string | null | undefined;
  if (body.llamaSlug !== undefined && body.llamaSlug !== null && body.llamaSlug !== '') {
    if (typeof body.llamaSlug !== 'string' || !SLUG_RE.test(body.llamaSlug.trim().toLowerCase())) {
      throw new ContractError(400, 'invalid_input', 'DefiLlama slug 仅支持小写字母、数字和连字符');
    }
    llamaSlug = body.llamaSlug.trim().toLowerCase();
  } else {
    llamaSlug = null;
  }
  let totalSupply: number | null = null;
  if (body.totalSupply !== undefined && body.totalSupply !== null) {
    if (typeof body.totalSupply !== 'number' || !Number.isFinite(body.totalSupply) || body.totalSupply <= 0 || body.totalSupply > 1e18) {
      throw new ContractError(400, 'invalid_input', '总供应量须为正有限数或 null');
    }
    totalSupply = body.totalSupply;
  }
  let notes = '';
  if (body.notes !== undefined) {
    if (typeof body.notes !== 'string' || body.notes.trim().length > 200) {
      throw new ContractError(400, 'invalid_input', '备注最长 200 字符');
    }
    notes = body.notes.trim();
  }
  let enabled: boolean | undefined;
  if (body.enabled !== undefined) {
    if (typeof body.enabled !== 'boolean') {
      throw new ContractError(400, 'invalid_input', 'enabled 须为布尔值');
    }
    enabled = body.enabled;
  }
  if (!Array.isArray(body.chains) || body.chains.length > 6) {
    throw new ContractError(400, 'invalid_input', 'chains 须为长度不超过 6 的数组');
  }
  const chains: TokenChainBinding[] = [];
  for (const rawCh of body.chains) {
    const ch = exactKeys(rawCh, ['chainId', 'tokenAddress'], ['decimals', 'blockscoutBaseUrl']);
    if (!isSupportedChainId(ch.chainId)) {
      throw new ContractError(400, 'invalid_input', '仅支持 EVM 链 ID 1 (ETH) / 56 (BSC) / 8453 (Base)');
    }
    if (!isValidEvmAddress(ch.tokenAddress)) {
      throw new ContractError(400, 'invalid_input', '合约地址须为 0x 开头的 42 位十六进制 EVM 地址');
    }
    let decimals = 18;
    if (ch.decimals !== undefined) {
      if (typeof ch.decimals !== 'number' || !Number.isInteger(ch.decimals) || ch.decimals < 0 || ch.decimals > 36) {
        throw new ContractError(400, 'invalid_input', '代币小数位须为 0–36 的整数');
      }
      decimals = ch.decimals;
    }
    let blockscoutBaseUrl: string | null = null;
    if (ch.blockscoutBaseUrl !== undefined && ch.blockscoutBaseUrl !== null && ch.blockscoutBaseUrl !== '') {
      if (!validBlockscoutUrl(ch.blockscoutBaseUrl)) {
        throw new ContractError(400, 'invalid_input', '自定义 Blockscout 地址须为合法的 https:// URL');
      }
      blockscoutBaseUrl = ch.blockscoutBaseUrl.trim();
    }
    chains.push({
      chainId: ch.chainId,
      tokenAddress: normalizeEvmAddress(ch.tokenAddress),
      decimals,
      blockscoutBaseUrl,
    });
  }
  return { ...(id ? { id } : {}), symbol, displayName, llamaSlug, totalSupply, notes, enabled, chains };
}

function parseDeleteIdBody(raw: unknown): { id: string } {
  const body = exactKeys(raw, ['id']);
  if (typeof body.id !== 'string' || !ID_RE.test(body.id.trim())) {
    throw new ContractError(400, 'invalid_input', '记录 ID 无效');
  }
  return { id: body.id.trim() };
}

function parseSaveTagBody(raw: unknown): SaveAddressTagInput {
  const body = exactKeys(raw, ['chainId', 'address', 'tagType', 'label'], ['tokenId', 'exchangeName']);
  if (!isSupportedChainId(body.chainId)) {
    throw new ContractError(400, 'invalid_input', '链 ID 须为 1 / 56 / 8453');
  }
  if (!isValidEvmAddress(body.address)) {
    throw new ContractError(400, 'invalid_input', '地址须为 0x 开头的 42 位 EVM 地址');
  }
  if (!isValidAddressTagType(body.tagType)) {
    throw new ContractError(400, 'invalid_input', '无效的地址标签类型');
  }
  if (typeof body.label !== 'string' || !body.label.trim() || body.label.trim().length > 60) {
    throw new ContractError(400, 'invalid_input', '地址备注名称须为 1–60 字符');
  }
  let tokenId: string | null = null;
  if (body.tokenId !== undefined && body.tokenId !== null && body.tokenId !== '') {
    if (typeof body.tokenId !== 'string' || !ID_RE.test(body.tokenId.trim())) {
      throw new ContractError(400, 'invalid_input', 'tokenId 无效');
    }
    tokenId = body.tokenId.trim();
  }
  let exchangeName: string | null = null;
  if (body.exchangeName !== undefined && body.exchangeName !== null && body.exchangeName !== '') {
    if (typeof body.exchangeName !== 'string' || body.exchangeName.trim().length > 32) {
      throw new ContractError(400, 'invalid_input', '交易所名称最长 32 字符');
    }
    exchangeName = body.exchangeName.trim();
  }
  return {
    chainId: body.chainId,
    address: normalizeEvmAddress(body.address),
    tokenId,
    tagType: body.tagType as AddressTagType,
    label: body.label.trim(),
    exchangeName,
  };
}

function parseDeleteTagBody(raw: unknown): { chainId: TokenRegimeChainId; address: string; tokenId: string | null } {
  const body = exactKeys(raw, ['chainId', 'address'], ['tokenId']);
  if (!isSupportedChainId(body.chainId)) throw new ContractError(400, 'invalid_input', '链 ID 无效');
  if (!isValidEvmAddress(body.address)) throw new ContractError(400, 'invalid_input', '地址无效');
  let tokenId: string | null = null;
  if (body.tokenId !== undefined && body.tokenId !== null && body.tokenId !== '') {
    if (typeof body.tokenId !== 'string' || !ID_RE.test(body.tokenId.trim())) {
      throw new ContractError(400, 'invalid_input', 'tokenId 无效');
    }
    tokenId = body.tokenId.trim();
  }
  return { chainId: body.chainId, address: normalizeEvmAddress(body.address), tokenId };
}

function parseSaveUnlockBody(raw: unknown): SaveUnlockEventInput {
  const body = exactKeys(
    raw,
    ['tokenId', 'unlockAt', 'amountTokens', 'category'],
    ['id', 'pctCirculating', 'recipientAddress', 'note'],
  );
  let id: string | undefined;
  if (body.id !== undefined) {
    if (typeof body.id !== 'string' || !ID_RE.test(body.id.trim())) {
      throw new ContractError(400, 'invalid_input', '解锁事件 ID 无效');
    }
    id = body.id.trim();
  }
  if (typeof body.tokenId !== 'string' || !ID_RE.test(body.tokenId.trim())) {
    throw new ContractError(400, 'invalid_input', 'tokenId 无效');
  }
  if (typeof body.unlockAt !== 'number' || !Number.isFinite(body.unlockAt) || body.unlockAt <= 0) {
    throw new ContractError(400, 'invalid_input', '解锁时间戳无效');
  }
  if (typeof body.amountTokens !== 'number' || !Number.isFinite(body.amountTokens) || body.amountTokens <= 0 || body.amountTokens > 1e18) {
    throw new ContractError(400, 'invalid_input', '解锁数量须为大于 0 的有限数');
  }
  if (!isValidUnlockCategory(body.category)) {
    throw new ContractError(400, 'invalid_input', '解锁类别无效');
  }
  let pctCirculating: number | null = null;
  if (body.pctCirculating !== undefined && body.pctCirculating !== null) {
    if (typeof body.pctCirculating !== 'number' || !Number.isFinite(body.pctCirculating) || body.pctCirculating < 0 || body.pctCirculating > 100) {
      throw new ContractError(400, 'invalid_input', '占流通比例须在 0–100 之间或 null');
    }
    pctCirculating = Math.round(body.pctCirculating * 1000) / 1000;
  }
  let recipientAddress: string | null = null;
  if (body.recipientAddress !== undefined && body.recipientAddress !== null && body.recipientAddress !== '') {
    if (!isValidEvmAddress(body.recipientAddress)) {
      throw new ContractError(400, 'invalid_input', '接收/监控地址须为有效的 42 位 EVM 地址');
    }
    recipientAddress = normalizeEvmAddress(body.recipientAddress);
  }
  let note = '';
  if (body.note !== undefined) {
    if (typeof body.note !== 'string' || body.note.trim().length > 160) {
      throw new ContractError(400, 'invalid_input', '备注最长 160 字符');
    }
    note = body.note.trim();
  }
  return {
    ...(id ? { id } : {}),
    tokenId: body.tokenId.trim(),
    unlockAt: Math.trunc(body.unlockAt),
    amountTokens: body.amountTokens,
    pctCirculating,
    category: body.category as UnlockCategory,
    recipientAddress,
    note,
  };
}

export function tokenRegimeHttp(views: TokenRegimeViews | undefined): ModuleHttp {
  const missing = (): ModuleJsonReply => ({
    status: 404,
    body: { code: 'not_found', message: views ? '不存在' : '本服务未启用币种阶段研判模块' },
  });

  const handleWrite = <T,>(fn: () => T): ModuleJsonReply => {
    try {
      return { status: 200, body: fn() };
    } catch (error) {
      if (error instanceof ContractError) throw error;
      return { status: 503, body: { code: 'storage_unavailable', message: sanitizeTokenRegimeError(error, '保存失败') } };
    }
  };

  return {
    key: 'tokenRegime',
    enabled: () => views !== undefined,
    routes: [
      {
        method: 'GET',
        path: '/api/token-regime/state',
        handle(request) {
          if (!views) return missing();
          if (request.access === 'read-token') {
            return { status: 200, body: readTokenTokenRegimeStateView(views.state({ touch: false })) };
          }
          return { status: 200, body: views.state({ touch: true }) };
        },
      },
      {
        method: 'GET',
        path: '/api/token-regime/detail',
        handle(request) {
          if (!views) return missing();
          const id = request.url.searchParams.get('id')?.trim() ?? '';
          if (!id || !ID_RE.test(id)) {
            return { status: 400, body: { code: 'invalid_input', message: '缺少或无效的观察币 id' } };
          }
          const rawRange = request.url.searchParams.get('range') ?? '7d';
          if (!validDetailRange(rawRange)) {
            return { status: 400, body: { code: 'invalid_range', message: '无效的时间范围，支持 24h、3d、7d、30d' } };
          }
          const rawInterval = request.url.searchParams.get('interval') ?? '1h';
          if (!validPerpInterval(rawInterval)) {
            return { status: 400, body: { code: 'invalid_interval', message: '无效的粒度，支持 5m、15m、1h、4h' } };
          }
          if (request.access === 'read-token') {
            return { status: 200, body: readTokenTokenRegimeDetailView(views.detail(id, rawRange, rawInterval, { touch: false })) };
          }
          return { status: 200, body: views.detail(id, rawRange, rawInterval, { touch: true }) };
        },
      },
      {
        method: 'GET',
        path: '/api/token-regime/alpha-control',
        handle(request) {
          if (!views?.alphaControl) return missing();
          const minAge = parseOptionalAgeDays(request.url.searchParams.get('minAgeDays'));
          if (!minAge.ok) {
            return { status: 400, body: { code: 'invalid_input', message: 'minAgeDays 须为 0–3650 之间的有限数字' } };
          }
          const maxAge = parseOptionalAgeDays(request.url.searchParams.get('maxAgeDays'));
          if (!maxAge.ok) {
            return { status: 400, body: { code: 'invalid_input', message: 'maxAgeDays 须为 0–3650 之间的有限数字' } };
          }
          if (minAge.value !== null && maxAge.value !== null && minAge.value > maxAge.value) {
            return { status: 400, body: { code: 'invalid_input', message: 'minAgeDays 不能大于 maxAgeDays' } };
          }
          const rawVerdict = request.url.searchParams.get('verdict')?.trim() ?? '';
          let verdict: AlphaControlVerdict | null = null;
          if (rawVerdict) {
            if (!(ALPHA_CONTROL_VERDICTS as readonly string[]).includes(rawVerdict)) {
              return { status: 400, body: { code: 'invalid_input', message: 'verdict 仅支持 candidate、watch、rejected' } };
            }
            verdict = rawVerdict as AlphaControlVerdict;
          }
          const query: AlphaControlStateQuery = {
            ...(minAge.value !== null ? { minAgeDays: minAge.value } : {}),
            ...(maxAge.value !== null ? { maxAgeDays: maxAge.value } : {}),
            ...(verdict !== null ? { verdict } : {}),
          };
          if (request.access === 'read-token') {
            return { status: 200, body: readTokenTokenRegimeAlphaControlView(views.alphaControl(query, { touch: false })) };
          }
          return { status: 200, body: views.alphaControl(query, { touch: true }) };
        },
      },
      {
        method: 'POST',
        path: '/api/token-regime/alpha-control/refresh',
        timeoutMs: 30_000,
        async handle(request) {
          requireSession(request);
          if (!views?.refreshAlphaControl) return missing();
          const body = exactKeys(await request.readJson(), [], ['alphaKey', 'requestId']);
          if (body.requestId !== undefined && (typeof body.requestId !== 'string' || !ID_RE.test(body.requestId))) {
            throw new ContractError(400, 'invalid_input', 'requestId 无效');
          }
          let alphaKey: string | null = null;
          if (body.alphaKey !== undefined && body.alphaKey !== null && body.alphaKey !== '') {
            if (typeof body.alphaKey !== 'string' || !ALPHA_KEY_RE.test(body.alphaKey.trim())) {
              throw new ContractError(400, 'invalid_input', 'alphaKey 无效');
            }
            alphaKey = body.alphaKey.trim();
          }
          try {
            return { status: 200, body: await views.refreshAlphaControl({ alphaKey }, request.signal) };
          } catch (error) {
            if (error instanceof ContractError) throw error;
            if (request.signal.aborted) {
              return { status: 504, body: { code: 'timeout', message: 'Alpha 高控盘手动刷新超时或已取消' } };
            }
            return { status: 500, body: { code: 'internal', message: sanitizeTokenRegimeError(error, 'Alpha 高控盘手动刷新失败') } };
          }
        },
      },
      {
        method: 'GET',
        path: '/api/token-regime/search',
        timeoutMs: 15_000,
        async handle(request) {
          requireSession(request);
          if (!views) return missing();
          const q = (request.url.searchParams.get('q') ?? '').trim();
          if (!q || q.length > 64) {
            return { status: 400, body: { code: 'invalid_input', message: '搜索关键字长度须为 1–64 字符' } };
          }
          return { status: 200, body: await views.search(q, request.signal) };
        },
      },
      {
        method: 'POST',
        path: '/api/token-regime/sampling',
        async handle(request) {
          requireSession(request);
          if (!views) return missing();
          const body = exactKeys(await request.readJson(), ['enabled'], ['tokenId', 'requestId']);
          if (typeof body.enabled !== 'boolean'
            || (body.requestId !== undefined && (typeof body.requestId !== 'string' || !ID_RE.test(body.requestId)))
            || (body.tokenId !== undefined && (typeof body.tokenId !== 'string' || !ID_RE.test(body.tokenId)))) {
            throw new ContractError(400, 'invalid_input', '采样开关或记录 ID 无效');
          }
          try {
            const result = await views.refresh({ samplingEnabled: body.enabled, tokenId: body.tokenId }, request.signal);
            return { status: 200, body: result.state };
          } catch (error) {
            if (error instanceof ContractError) throw error;
            return { status: 503, body: { code: 'storage_unavailable', message: sanitizeTokenRegimeError(error, '采样设置保存失败') } };
          }
        },
      },
      {
        method: 'POST',
        path: '/api/token-regime/refresh',
        timeoutMs: 30_000,
        async handle(request) {
          requireSession(request);
          if (!views) return missing();
          const body = exactKeys(await request.readJson(), [], ['tokenId']);
          let tokenId: string | null = null;
          if (body.tokenId !== undefined && body.tokenId !== null && body.tokenId !== '') {
            if (typeof body.tokenId !== 'string' || !ID_RE.test(body.tokenId.trim())) {
              throw new ContractError(400, 'invalid_input', 'tokenId 无效');
            }
            tokenId = body.tokenId.trim();
          }
          try {
            return { status: 200, body: await views.refresh(tokenId, request.signal) };
          } catch (error) {
            if (error instanceof ContractError) throw error;
            if (request.signal.aborted) {
              return { status: 504, body: { code: 'timeout', message: '手动刷新超时或已取消' } };
            }
            return { status: 500, body: { code: 'internal', message: sanitizeTokenRegimeError(error, '手动刷新失败') } };
          }
        },
      },
      {
        method: 'POST',
        path: '/api/token-regime/watchlist/save',
        async handle(request) {
          requireSession(request);
          if (!views) return missing();
          const parsed = parseSaveWatchlistBody(await request.readJson());
          return handleWrite(() => views.saveWatchedToken(parsed));
        },
      },
      {
        method: 'POST',
        path: '/api/token-regime/watchlist/delete',
        async handle(request) {
          requireSession(request);
          if (!views) return missing();
          const parsed = parseDeleteIdBody(await request.readJson());
          return handleWrite(() => views.deleteWatchedToken(parsed.id));
        },
      },
      {
        method: 'POST',
        path: '/api/token-regime/tags/save',
        async handle(request) {
          requireSession(request);
          if (!views) return missing();
          const parsed = parseSaveTagBody(await request.readJson());
          return handleWrite(() => views.saveAddressTag(parsed));
        },
      },
      {
        method: 'POST',
        path: '/api/token-regime/tags/delete',
        async handle(request) {
          requireSession(request);
          if (!views) return missing();
          const parsed = parseDeleteTagBody(await request.readJson());
          return handleWrite(() => views.deleteAddressTag(parsed.chainId, parsed.address, parsed.tokenId));
        },
      },
      {
        method: 'POST',
        path: '/api/token-regime/unlocks/save',
        async handle(request) {
          requireSession(request);
          if (!views) return missing();
          const parsed = parseSaveUnlockBody(await request.readJson());
          return handleWrite(() => views.saveUnlockEvent(parsed));
        },
      },
      {
        method: 'POST',
        path: '/api/token-regime/unlocks/delete',
        async handle(request) {
          requireSession(request);
          if (!views) return missing();
          const parsed = parseDeleteIdBody(await request.readJson());
          return handleWrite(() => views.deleteUnlockEvent(parsed.id));
        },
      },
      {
        method: 'GET',
        path: '/api/token-regime/alerts',
        handle(request) {
          requireSession(request);
          if (!views) return missing();
          return { status: 200, body: views.alertsView() };
        },
      },
      {
        method: 'POST',
        path: '/api/token-regime/alerts/config',
        async handle(request) {
          requireSession(request);
          if (!views) return missing();
          const raw = await request.readJson();
          return handleWrite(() => views.saveAlerts(raw));
        },
      },
      {
        method: 'POST',
        path: '/api/token-regime/alerts/test',
        timeoutMs: 15_000,
        async handle(request) {
          requireSession(request);
          if (!views) return missing();
          exactKeys(await request.readJson(), []);
          return { status: 200, body: await views.testAlert() };
        },
      },
    ],
    fallbacks: [
      { prefix: '/api/token-regime/', handle: missing },
    ],
  };
}
