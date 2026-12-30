import { ContractError } from '../contracts.ts';
import type { ModuleHttp, ModuleRequest, ModuleRoute } from '../module-routes.ts';
import { readTokenAssetPositionsView } from '../read-token.ts';
import { fillsQueryMarket } from './fills-service.ts';
import { isPositionsExchangeId, type PositionsExchangeId } from './positions-catalog.ts';
import { PositionsPermissionError } from './positions-values.ts';
import { AssetBackupError } from './source-import.ts';
import { IMPORT_MAX_BYTES } from './source-ledger.ts';
import { BitgetReadThrottle } from './sources/bitget-deposit.ts';
import { emptySpotShieldView } from './spot-shield-guardian.ts';
import type { AssetStore } from './store.ts';
import { AssetConflict } from './sync-lock.ts';
import { AssetInputError, INPUT_INVALID } from './validation.ts';

const UNAVAILABLE = /D1_|SQLITE|database disk image is malformed|decrypt|OperationError|fetch failed|network|aborted|timeout/i;
const PERIOD_ID = /^[0-9A-Za-z-]{1,80}$/;
const POSITIONS_QUERY_KEYS = new Set(['schemaVersion', 'exchange', 'wait']);
const SPOT_SHIELD_QUERY_KEYS = new Set(['refresh']);
const notConfigured = () => ({ status: 404, body: { code: 'not_found', message: '本服务没有配置资产账本' } });
const noSession = () => ({ status: 404, body: { code: 'not_found', message: '本服务未启用共享 Variational 会话' } });

function isUnavailable(error: unknown): boolean {
  return error instanceof Error && ((error as NodeJS.ErrnoException).code === 'ERR_SQLITE_ERROR' || UNAVAILABLE.test(error.message));
}

function writeError(error: unknown): ContractError {
  if (error instanceof AssetInputError) return new ContractError(400, 'invalid_input', INPUT_INVALID);
  if (error instanceof PositionsPermissionError) return new ContractError(400, 'asset_rejected', error.message.slice(0, 200));
  if (error instanceof BitgetReadThrottle) return new ContractError(429, 'rate_limited', error.message.slice(0, 200));
  if (error instanceof AssetBackupError) return new ContractError(503, 'backup_failed', error.message);
  if (error instanceof AssetConflict) return new ContractError(409, error.code, error.message);
  if (isUnavailable(error)) return new ContractError(503, 'asset_unavailable', '服务暂时不可用，已保留上次数据，请稍后重试');
  if (error instanceof SyntaxError) return new ContractError(500, 'asset_unreadable', '资产账本读取失败：库里有一项数据格式无效，请重新导入');
  if (error instanceof Error && error.constructor === Error) return new ContractError(400, 'asset_rejected', error.message.slice(0, 200));
  return new ContractError(500, 'internal', '执行器内部错误');
}

async function read<T>(run: () => Promise<T>): Promise<T> {
  try { return await run(); }
  catch (error) {
    if (error instanceof AssetConflict || isUnavailable(error)) throw writeError(error);
    throw new ContractError(500, 'asset_unreadable', error instanceof SyntaxError ? '资产账本读取失败：库里有一项数据格式无效，请重新导入' : '资产账本读取失败，请查看服务状态');
  }
}

export type AssetHttpViews = Pick<AssetStore,
  'state' | 'ledger' | 'history' | 'dailyChanges' | 'withdrawals' | 'cashFlows' | 'period' | 'positions' | 'fills'
  | 'editAsset' | 'editFx' | 'saveWithdrawal' | 'deleteWithdrawal' | 'saveCashFlow' | 'importSource' | 'sync'
  | 'connect' | 'disconnect' | 'saveAsterAccount' | 'deleteAsterAccount'
  | 'saveEvmKey' | 'deleteEvmKey' | 'addEvmWallet' | 'editEvmWallet' | 'deleteEvmWallet' | 'refreshEvmWallets'
> & {
  spotShield?: AssetStore['spotShield'];
  variationalSession?: Pick<NonNullable<AssetStore['variationalSession']>, 'view' | 'update' | 'refreshNow' | 'remove'>;
};

export function assetHttp(asset: AssetHttpViews | undefined): ModuleHttp {
  const reads = {
    state: 'state', ledger: 'ledger', history: 'history', 'daily-changes': 'dailyChanges', withdrawals: 'withdrawals', 'cash-flows': 'cashFlows',
  } as const;
  const writes: Record<string, (asset: AssetHttpViews, body: unknown, generation: string, signal?: AbortSignal) => unknown> = {
    'assets/edit': (ledger, body, generation) => ledger.editAsset(body, generation),
    fx: (ledger, body, generation) => ledger.editFx(body, generation),
    'withdrawals/add': (ledger, body, generation) => ledger.saveWithdrawal(body, false, generation),
    'withdrawals/edit': (ledger, body, generation) => ledger.saveWithdrawal(body, true, generation),
    'withdrawals/delete': (ledger, body, generation) => ledger.deleteWithdrawal(body, generation),
    'cash-flows': (ledger, body, generation) => ledger.saveCashFlow(body, generation),
    sync: (ledger, body, _generation, signal) => ledger.sync(body, signal ? { signal } : undefined),
    connections: (ledger, body, generation) => ledger.connect(body, generation),
    'connections/delete': (ledger, body, generation) => ledger.disconnect(body, generation),
    'aster-accounts/add': (ledger, body, generation) => ledger.saveAsterAccount(body, false, generation),
    'aster-accounts/edit': (ledger, body, generation) => ledger.saveAsterAccount(body, true, generation),
    'aster-accounts/delete': (ledger, body, generation) => ledger.deleteAsterAccount(body, generation),
    'evm-wallets/key': (ledger, body, generation) => ledger.saveEvmKey(body, generation),
    'evm-wallets/key/delete': (ledger, body, generation) => ledger.deleteEvmKey(body, generation),
    'evm-wallets/add': (ledger, body, generation) => ledger.addEvmWallet(body, generation),
    'evm-wallets/edit': (ledger, body, generation) => ledger.editEvmWallet(body, generation),
    'evm-wallets/delete': (ledger, body, generation) => ledger.deleteEvmWallet(body, generation),
    'evm-wallets/refresh': (ledger, body, generation) => ledger.refreshEvmWallets(body, generation),
    import: (ledger, body, generation) => ledger.importSource(body, generation),
  };
  const routes: ModuleRoute[] = [
    ...Object.entries(reads).map(([path, view]): ModuleRoute => ({
      method: 'GET', path: `/api/asset/${path}`,
      handle: async () => asset ? { status: 200, body: await read<unknown>(() => asset[view]()) } : notConfigured(),
    })),
    ...Object.entries(writes).map(([path, run]): ModuleRoute => ({
      method: 'POST', path: `/api/asset/${path}`,
      async handle(request) {
        if (!asset) return notConfigured();
        if (path === 'sync' && request.signal.aborted) return { kind: 'disconnect' };
        const body = await request.readJson(path === 'import' ? { maxBytes: IMPORT_MAX_BYTES, tooLarge: '导入文件不能超过 5 MB' } : undefined);
        // Background sync has no draft. All form paths require the version from the page, even
        // for old clients: an absent/malformed generation can never match the stored digest.
        const form = body && typeof body === 'object' && !Array.isArray(body) ? body as Record<string, unknown> : null;
        const { generation, ...input } = form ?? {};
        const payload = form ? input : body;
        try {
          const result = await run(asset, payload, typeof generation === 'string' ? generation : '', request.signal);
          if (path === 'sync' && request.signal.aborted) return { kind: 'disconnect' };
          return { status: 200, body: result };
        }
        catch (error) {
          if (path === 'sync' && request.signal.aborted) return { kind: 'disconnect' };
          throw writeError(error);
        }
      },
    })),
    {
      method: 'GET', path: '/api/asset/positions',
      async handle({ url, access, signal }) {
        if (!asset) return notConfigured();
        if (signal.aborted) return { kind: 'disconnect' };
        for (const key of url.searchParams.keys()) {
          if (!POSITIONS_QUERY_KEYS.has(key)) {
            return { status: 400, body: { code: 'invalid_query', message: '不支持的仓位查询参数' } };
          }
        }
        const versions = url.searchParams.getAll('schemaVersion');
        if (versions.length > 1 || (versions.length === 1 && versions[0] !== '1')) {
          return { status: 400, body: { code: 'invalid_version', message: '不支持的仓位版本' } };
        }
        const exchanges = url.searchParams.getAll('exchange');
        if (exchanges.length > 1 || (exchanges.length === 1 && !isPositionsExchangeId(exchanges[0]!))) {
          return { status: 400, body: { code: 'invalid_query', message: '不支持的交易所筛选参数' } };
        }
        const waits = url.searchParams.getAll('wait');
        if (waits.length > 1 || (waits.length === 1 && waits[0] !== '0' && waits[0] !== '1')) {
          return { status: 400, body: { code: 'invalid_query', message: 'wait 须为 0 或 1' } };
        }
        const exchange = exchanges[0] as PositionsExchangeId | undefined;
        const wait = waits.length === 1 ? waits[0] === '1' : access === 'read-token';
        try {
          const data = await asset.positions({ exchange, wait, signal });
          if (signal.aborted) return { kind: 'disconnect' };
          return { status: 200, body: access === 'read-token' ? readTokenAssetPositionsView(data) : data };
        }
        catch { return { status: 503, body: { code: 'unavailable', message: '仓位服务暂不可用，请稍后重试' } }; }
      },
    },
    {
      method: 'GET', path: '/api/asset/fills',
      async handle({ url }) {
        if (!asset) return notConfigured();
        const market = fillsQueryMarket(url.searchParams);
        if (!market) return { status: 400, body: { code: 'invalid_query', message: '不支持的成交查询参数' } };
        try { return { status: 200, body: await asset.fills(market) }; }
        catch { return { status: 503, body: { code: 'unavailable', message: '成交服务暂不可用，请稍后重试' } }; }
      },
    },
    {
      method: 'GET', path: '/api/asset/spot-shield',
      async handle({ url, access, signal }) {
        if (!asset) return notConfigured();
        // D4：仅限登录会话访问（未登录由上层 HTTP 宿主拦截 401，只读 API 令牌显式拒绝 403）
        if (access !== 'session') {
          return { status: 403, body: { code: 'forbidden', message: '跨链借贷与热备盾视图仅限登录会话访问' } };
        }
        if (signal.aborted) return { kind: 'disconnect' };
        for (const key of url.searchParams.keys()) {
          if (!SPOT_SHIELD_QUERY_KEYS.has(key)) {
            return { status: 400, body: { code: 'invalid_query', message: '不支持的热备盾查询参数' } };
          }
        }
        const refreshes = url.searchParams.getAll('refresh');
        if (refreshes.length > 1 || (refreshes.length === 1 && refreshes[0] !== '0' && refreshes[0] !== '1')) {
          return { status: 400, body: { code: 'invalid_query', message: 'refresh 须为 0 或 1' } };
        }
        const refresh = refreshes[0] === '1';
        const data = await read(async () => {
          if (asset.spotShield) return await asset.spotShield({ refresh, signal });
          const ledgerData = await asset.ledger();
          return ledgerData.spotShield ?? emptySpotShieldView({
            imported: ledgerData.imported,
            generation: ledgerData.generation,
          });
        });
        if (signal.aborted) return { kind: 'disconnect' };
        return { status: 200, body: data };
      },
    },
    {
      method: 'GET', path: '/api/asset/period',
      async handle({ url }) {
        if (!asset) return notConfigured();
        const id = url.searchParams.get('id') ?? '';
        if (!PERIOD_ID.test(id)) return { status: 400, body: { code: 'invalid_id', message: '记录编号无效' } };
        const versions = url.searchParams.getAll('generation');
        const period = await read(() => asset.period(id, versions.length === 1 ? versions[0] : ''));
        return period ? { status: 200, body: period } : { status: 404, body: { code: 'not_found', message: '未找到记录' } };
      },
    },
    { method: 'GET', path: '/api/asset/variational/session', handle: () => !asset ? notConfigured() : asset.variationalSession ? { status: 200, body: asset.variationalSession.view() } : noSession() },
    ...(['update', 'refreshNow', 'remove'] as const).map((action, index): ModuleRoute => ({
      method: 'POST', path: `/api/asset/variational/session${['', '/refresh', '/remove'][index]}`,
      async handle(request) {
        if (!asset) return notConfigured();
        if (!asset.variationalSession) return noSession();
        return { status: 200, body: await asset.variationalSession[action](await request.readJson()) };
      },
    })),
  ];
  const fallback = ({ method }: ModuleRequest) => method === 'GET' && !asset ? notConfigured() : { status: 404, body: { code: 'not_found', message: '不存在' } };
  return { key: 'asset', enabled: () => asset !== undefined, routes, fallbacks: [{ prefix: '/api/asset/', handle: fallback }] };
}
