import { ContractError, exactSecretKeys } from '../contracts.ts';
import type { ExecutorModule } from '../executor-module.ts';
import type { ModuleHttp, ModuleRequest } from '../module-routes.ts';
import { readTokenCrossExLocalHistoryView, readTokenCrossExStateView } from '../read-token.ts';
import type { TradeRequestStatusReader } from '../trade-request.ts';
import { parseShort } from './guards.ts';
import { createBookStream } from './books.ts';
import { PRICE_WINDOWS, type PriceWindow, type PriceChart } from './price-window.ts';
export { createPriceHistory } from './price-history.ts';
import type { AdlPools } from './adl-pools.ts';
import { isValidCrossExSymbol, isVenue, PAIR_PRESETS, parsePairConfig } from './pair.ts';
import { CROSSEX_LOCAL_HISTORY_STATUSES, CROSSEX_LOCAL_HISTORY_VIEWS, type CrossExLocalHistoryStatus, type CrossExLocalHistoryViewMode, type CrossExService, type Operation } from './service.ts';
import type { HistoryVenueFilter, HistoryView, PairConfig } from './types.ts';

const PAIR_KEY_PARAM_RE = /^[A-Za-z0-9_:|.-]{1,180}$/;

const operations: Operation[] = ['setup', 'leverage', 'settle-leverage', 'start', 'control', 'balance', 'rebalance', 'rebalance-config', 'portfolio'];
const path = (operation: Operation) => `/api/crossex/${operation}` as const;

function parsePairParam(raw: string | null): PairConfig | undefined {
  if (!raw) return undefined;
  const preset = PAIR_PRESETS.find(p => p.id === raw);
  if (preset) return preset;
  try { return parsePairConfig(JSON.parse(raw)); }
  catch (err) { throw new ContractError(400, 'invalid_pair', (err as Error).message); }
}

export function crossExTradeRequests(service?: CrossExService): TradeRequestStatusReader {
  return {
    operations,
    writePaths: operations.map(path),
    read({ operation, requestId }, { subject }) {
      return service?.status(operation, requestId, subject) ?? { state: 'unavailable' };
    },
  };
}

type PriceHistory = { read(pair: PairConfig, minutes: PriceWindow, signal?: AbortSignal): Promise<PriceChart> };

export function crossExModule(service?: CrossExService, books = createBookStream(), pools?: AdlPools, prices?: PriceHistory): ExecutorModule {
  function session(request: ModuleRequest) {
    if (request.access !== 'session') throw new ContractError(403, 'read_only', '仅限已登录的页面会话');
    if (!service) throw new ContractError(404, 'not_configured', 'CrossEx 已关闭');
    return { service, subject: request.sessionId };
  }
  const http: ModuleHttp = {
    key: 'crossExKoru', enabled: () => Boolean(service),
    routes: [
      {
        method: 'GET', path: '/api/crossex/catalog', timeoutMs: 20_000,
        async handle(request) {
          const { service: active } = session(request);
          const params = request.url.searchParams;
          const rawQ = params.get('q');
          if (rawQ !== null && rawQ.length > 128) {
            throw new ContractError(400, 'invalid_param', 'q 参数长度不能超过 128 个字符');
          }
          const q = rawQ ?? undefined;
          const rawVenue = params.get('venue');
          const venue = !rawVenue || rawVenue === 'ALL'
            ? 'ALL'
            : isVenue(rawVenue) ? rawVenue : (() => { throw new ContractError(400, 'invalid_param', 'venue 参数无效'); })();
          const rawSymbols = params.get('symbols');
          let symbols: string[] | undefined;
          if (rawSymbols !== null) {
            const parts = rawSymbols.split(',');
            if (!rawSymbols || rawSymbols.length > 256 || parts.length > 4 || parts.some(part => part.length > 80 || !isValidCrossExSymbol(part))) {
              throw new ContractError(400, 'invalid_param', 'symbols 须为 1 至 4 个有效 CrossEx 合约代码');
            }
            if ((rawQ !== null && rawQ.trim() !== '') || venue !== 'ALL') {
              throw new ContractError(400, 'invalid_param', 'symbols 不能与 q 或 venue 同时使用');
            }
            symbols = [...new Set(parts)];
          }
          const rawLimit = params.get('limit');
          if (rawLimit !== null && (!/^[1-9]\d{0,2}$/.test(rawLimit) || Number(rawLimit) > 200)) {
            throw new ContractError(400, 'invalid_param', 'limit 须为 1 至 200 的整数');
          }
          const limit = rawLimit !== null ? Number(rawLimit) : 80;
          const refresh = params.get('refresh') === '1';
          try {
            return { status: 200, body: await active.catalog({ q, venue, symbols, limit, refresh }, request.signal) };
          } catch (error) {
            if (error instanceof ContractError) throw error;
            if (request.signal?.aborted) throw new ContractError(504, 'catalog_timeout', 'CrossEx 合约目录读取超时，请稍后重试');
            throw new ContractError(503, 'catalog_unavailable', 'CrossEx 合约目录暂不可用，请稍后重试');
          }
        },
      },
      {
        method: 'GET', path: '/api/crossex/adl-pools', timeoutMs: 20_000,
        async handle(request) {
          session(request);
          const symbols = [...new Set((request.url.searchParams.get('symbols') ?? '').split(','))];
          if (symbols.length > 4 || !symbols.every(isValidCrossExSymbol)) {
            throw new ContractError(400, 'invalid_param', 'symbols 须为 1 至 4 个有效 CrossEx 合约代码');
          }
          return { status: 200, body: pools ? await pools.read(symbols) : { at: Date.now(), pools: [] } };
        },
      },
      {
        method: 'GET', path: '/api/crossex/price-history', timeoutMs: 20_000,
        async handle(request) {
          session(request);
          const params = request.url.searchParams;
          const raw = params.get('pair');
          const minutes = PRICE_WINDOWS.find(n => String(n) === params.get('minutes'));
          if (!minutes || !raw || raw.length > 1024 || params.size !== 2) {
            throw new ContractError(400, 'invalid_param', '请选择有效的 CrossEx 组合和时间范围');
          }
          const pair = parsePairParam(raw);
          if (!pair) throw new ContractError(400, 'invalid_pair', '缺少双腿合约');
          if (!prices) throw new ContractError(503, 'history_unavailable', '历史行情暂不可用');
          try {
            return { status: 200, body: await prices.read(pair, minutes, request.signal) };
          } catch {
            if (request.signal?.aborted) throw new ContractError(504, 'history_timeout', '读取历史行情超时');
            throw new ContractError(503, 'history_unavailable', '历史行情暂不可用，请稍后重试');
          }
        },
      },
      {
        method: 'GET', path: '/api/crossex/books',
        handle(request) {
          session(request);
          const short = parseShort(request.url.searchParams.get('short') ?? 'BINANCE');
          const legA = request.url.searchParams.get('legA');
          const legB = request.url.searchParams.get('legB');
          if ((legA !== null || legB !== null) && (!legA || !legB || !isValidCrossExSymbol(legA) || !isValidCrossExSymbol(legB))) {
            throw new ContractError(400, 'invalid_param', 'legA 与 legB 须同时为有效 CrossEx 合约代码');
          }
          const pair = legA && legB ? { legASymbol: legA, legBSymbol: legB } : undefined;
          return { kind: 'sse', start: stream => books.start(short, stream, pair) };
        },
      },
      {
        method: 'GET', path: '/api/crossex/state', timeoutMs: 20_000,
        async handle(request) {
          if (request.access === 'read-token') {
            if (!service) throw new ContractError(404, 'not_configured', 'CrossEx 已关闭');
            const rawPair = request.url.searchParams.get('pair');
            if (rawPair !== null && !PAIR_KEY_PARAM_RE.test(rawPair)) {
              throw new ContractError(400, 'invalid_param', 'pair 参数格式无效');
            }
            const snap = rawPair !== null ? service.readonlyStateForPair(rawPair) : service.readonlyState();
            if (!snap) throw new ContractError(404, 'pair_not_found', '未找到指定 CrossEx 组合');
            return { status: 200, body: readTokenCrossExStateView(snap) };
          }
          const { service: active, subject } = session(request);
          const short = parseShort(request.url.searchParams.get('short') ?? 'BINANCE');
          const pair = parsePairParam(request.url.searchParams.get('pair'));
          const rawHistory = request.url.searchParams.get('history');
          if (rawHistory !== null && rawHistory !== '0' && rawHistory !== '1') {
            throw new ContractError(400, 'invalid_param', 'history 仅支持 0 或 1');
          }
          return { status: 200, body: await active.state(short, subject, { history: rawHistory !== '0', ...(pair ? { pair } : {}) }) };
        },
      },
      {
        method: 'GET', path: '/api/crossex/local-history', timeoutMs: 15_000,
        async handle(request) {
          if (request.access !== 'read-token' && request.access !== 'session') {
            throw new ContractError(403, 'read_only', '未授权访问');
          }
          if (!service) throw new ContractError(404, 'not_configured', 'CrossEx 已关闭');
          const params = request.url.searchParams;
          const rawPair = params.get('pair');
          if (rawPair !== null && !PAIR_KEY_PARAM_RE.test(rawPair)) {
            throw new ContractError(400, 'invalid_param', 'pair 参数格式无效');
          }
          const rawView = params.get('view') ?? 'failures';
          if (!CROSSEX_LOCAL_HISTORY_VIEWS.includes(rawView as CrossExLocalHistoryViewMode)) {
            throw new ContractError(400, 'invalid_param', 'view 仅支持 failures、orders、pairs 或 all');
          }
          const rawStatus = params.get('status');
          if (rawStatus !== null && !(CROSSEX_LOCAL_HISTORY_STATUSES as readonly string[]).includes(rawStatus)) {
            throw new ContractError(400, 'invalid_param', 'status 参数无效');
          }
          const rawLimit = params.get('limit') ?? '30';
          if (!/^[1-9]\d{0,2}$/.test(rawLimit) || Number(rawLimit) > 100) {
            throw new ContractError(400, 'invalid_param', 'limit 须为 1 至 100 的整数');
          }
          const rawPage = params.get('page') ?? '1';
          if (!/^[1-9]\d{0,3}$/.test(rawPage) || Number(rawPage) > 1000) {
            throw new ContractError(400, 'invalid_param', 'page 须为 1 至 1000 的整数');
          }
          const snap = service.readonlyLocalHistory({
            ...(rawPair !== null ? { pair: rawPair } : {}),
            view: rawView as CrossExLocalHistoryViewMode,
            ...(rawStatus !== null ? { status: rawStatus as CrossExLocalHistoryStatus } : {}),
            limit: Number(rawLimit),
            page: Number(rawPage),
          });
          if (!snap) throw new ContractError(404, 'pair_not_found', '未找到指定 CrossEx 组合');
          return { status: 200, body: readTokenCrossExLocalHistoryView(snap) };
        },
      },
      {
        method: 'GET', path: '/api/crossex/funding-history', timeoutMs: 25_000,
        async handle(request) {
          const { service: active } = session(request);
          const params = request.url.searchParams;
          const key = params.get('pairKey'), binding = params.get('bindingVersion');
          const days = params.get('days') ?? '30', before = params.get('before');
          if (!binding || !key || !/^(7|30|90)$/.test(days) || (before !== null && !/^[1-9]\d{12}$/.test(before))) {
            throw new ContractError(400, 'invalid_param', '配对资金费查询参数无效');
          }
          return { status: 200, body: await active.fundingHistory(key, binding, Number(days), before ? Number(before) : undefined) };
        },
      },
      {
        method: 'GET', path: '/api/crossex/opening-history', timeoutMs: 25_000,
        async handle(request) {
          const { service: active } = session(request);
          const params = request.url.searchParams;
          const jobId = params.get('jobId'), binding = params.get('bindingVersion');
          const page = params.get('page') ?? '1', refresh = params.get('refresh') ?? '0';
          if (!jobId || !binding || !/^[1-9]\d{0,2}$/.test(page) || Number(page) > 200 || !/^[01]$/.test(refresh)) {
            throw new ContractError(400, 'invalid_param', '开仓成交查询参数无效');
          }
          return { status: 200, body: await active.openingHistory(jobId, binding, Number(page), refresh === '1') };
        },
      },
      {
        method: 'GET', path: '/api/crossex/history', timeoutMs: 25_000,
        async handle(request) {
          const { service: active, subject } = session(request);
          const params = request.url.searchParams;
          const rawView = params.get('view') ?? 'trades';
          if (rawView !== 'trades' && rawView !== 'pairs' && rawView !== 'unmatched') {
            throw new ContractError(400, 'invalid_param', 'view 仅支持 trades、pairs 或 unmatched');
          }
          const rawVenue = params.get('venue') ?? 'ALL';
          if (rawVenue !== 'ALL' && !isVenue(rawVenue)) {
            throw new ContractError(400, 'invalid_param', 'venue 参数无效');
          }
          const rawPage = params.get('page') ?? '1';
          if (!/^[1-9]\d{0,4}$/.test(rawPage) || Number(rawPage) > 10_000) {
            throw new ContractError(400, 'invalid_param', 'page 须为 1 至 10000 的整数');
          }
          const rawPageSize = params.get('pageSize') ?? '50';
          if (rawPageSize !== '20' && rawPageSize !== '50' && rawPageSize !== '100') {
            throw new ContractError(400, 'invalid_param', 'pageSize 仅支持 20、50 或 100');
          }
          const rawRefresh = params.get('refresh') ?? '0';
          if (rawRefresh !== '0' && rawRefresh !== '1') {
            throw new ContractError(400, 'invalid_param', 'refresh 仅支持 0 或 1');
          }
          const rawLoadMore = params.get('loadMore') ?? '0';
          if (rawLoadMore !== '0' && rawLoadMore !== '1') {
            throw new ContractError(400, 'invalid_param', 'loadMore 仅支持 0 或 1');
          }
          if (rawRefresh === '1' && rawLoadMore === '1') {
            throw new ContractError(400, 'invalid_param', 'refresh 与 loadMore 不能同时开启');
          }
          const bindingVersion = params.get('bindingVersion');
          if (bindingVersion !== null && !bindingVersion.trim()) {
            throw new ContractError(400, 'invalid_param', 'bindingVersion 无效');
          }
          return {
            status: 200,
            body: await active.history({
              view: rawView as HistoryView,
              venue: rawVenue as HistoryVenueFilter,
              page: Number(rawPage),
              pageSize: Number(rawPageSize) as 20 | 50 | 100,
              refresh: rawRefresh === '1',
              loadMore: rawLoadMore === '1',
              ...(bindingVersion !== null ? { bindingVersion } : {}),
            }, subject),
          };
        },
      },
      {
        method: 'POST', path: '/api/crossex/preview', timeoutMs: 20_000,
        async handle(request) {
          const { service, subject } = session(request);
          const { plan } = exactSecretKeys(await request.readJson(), ['plan']);
          try { return { status: 200, body: await service.preview(plan, subject) }; }
          catch (error) {
            if (error instanceof ContractError) throw error;
            throw new ContractError(409, 'preview_failed', '无法核实 CrossEx 账户或市场数据，请检查页面状态');
          }
        },
      },
      {
        method: 'POST', path: '/api/crossex/balance-preview', timeoutMs: 20_000,
        async handle(request) {
          const { service, subject } = session(request);
          try { return { status: 200, body: await service.balancePreview(await request.readJson(), subject) }; }
          catch (error) {
            if (error instanceof ContractError) throw error;
            throw new ContractError(409, 'balance_preview_failed', '无法核实 CrossEx 账户或盘口数据，请检查页面状态');
          }
        },
      },
      {
        method: 'POST', path: '/api/crossex/rebalance-preview', timeoutMs: 20_000,
        async handle(request) {
          const { service, subject } = session(request);
          try { return { status: 200, body: await service.rebalancePreview(await request.readJson(), subject) }; }
          catch (error) {
            if (error instanceof ContractError) throw error;
            throw new ContractError(409, 'rebalance_preview_failed', '无法核实 CrossEx 账户或调仓行情数据，请检查页面状态');
          }
        },
      },
      {
        method: 'POST', path: '/api/crossex/seal',
        async handle(request) {
          const { service, subject } = session(request);
          return { status: 200, body: service.seal(await request.readJson(), subject) };
        },
      },
      ...operations.map(operation => ({
        method: 'POST' as const, path: path(operation), timeoutMs: 35_000,
        async handle(request: ModuleRequest) {
          const { service, subject } = session(request);
          if (!request.numberedTradeWrite) throw new ContractError(400, 'request_id', '请使用带原编号的交易入口');
          return { status: 200, body: await service.command(operation, await request.readJson(), subject) };
        },
      })),
    ],
  };
  return {
    http, shell: { key: 'crossExKoru', enabled: () => Boolean(service) || undefined },
    configKey: 'crossExKoru', switchKey: 'crossExKoru',
    ...(service && { run: service.run, beginStop() { service.beginStop(); books.stop(); pools?.stop(); }, busy: service.busy }),
  };
}
