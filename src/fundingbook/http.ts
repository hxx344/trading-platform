import { ContractError } from '../contracts.ts';
import type { PositionsReadOptions } from '../asset/positions-service.ts';
import type { HubPositions } from '../asset/positions-types.ts';
import type { ModuleHttp, ModuleMethod, ModuleRequest, ModuleRoute } from '../module-routes.ts';
import type { FundingBookViews } from '../service/fundingbook.ts';
import { compareHoldings, HOLDINGS_EXCHANGES, type RealSnapshot } from './holdings.ts';
import type { StateView } from './views.ts';

/** 资产账本的只读持仓读取（store.positions）；资产账本未启用时不传。 */
export interface FundingBookHoldingsSource { positions?: (options: PositionsReadOptions) => Promise<HubPositions>; now?: () => number }

export function fundingBookHttp(fundingBook: FundingBookViews | undefined, holdings: FundingBookHoldingsSource = {}): ModuleHttp {
  const missing = () => ({ status: 404, body: { code: 'not_found', message: fundingBook ? '不存在' : '本服务没有资金费组合模块' } });
  const failed = (book: FundingBookViews, path: string, error: unknown) => {
    if (error instanceof ContractError) throw error;
    const failure = book.failure(error);
    if (failure.internal) process.stderr.write(`资金费组合接口 ${path} 出错：${error instanceof Error ? error.message.slice(0, 200) : '未知错误'}\n`);
    return { status: failure.status, body: failure.body };
  };
  function route(method: ModuleMethod, path: string, run: (book: FundingBookViews, request: ModuleRequest) => unknown): ModuleRoute {
    return {
      method, path: `/api/fundingbook/${path}`,
      async handle(request) {
        if (!fundingBook) return missing();
        try { return { status: 200, body: await run(fundingBook, request) }; }
        catch (error) { return failed(fundingBook, path, error); }
      },
    };
  }
  const holdingsRoute: ModuleRoute = {
    method: 'GET', path: '/api/fundingbook/holdings',
    async handle(request) {
      if (!fundingBook) return missing();
      // 不在只读令牌白名单里，宿主已先拒绝；这里再拦一次，真实账户的读取只对登录会话开放。
      if (request.access !== 'session') return { status: 403, body: { code: 'read_only', message: '真实持仓对照只对登录会话开放' } };
      let state: StateView;
      try { state = fundingBook.state() as StateView; }
      catch (error) { return failed(fundingBook, 'holdings', error); }
      let snapshot: RealSnapshot;
      if (!holdings.positions) snapshot = { error: '资产账本未启用，读不到真实持仓' };
      else {
        // 只按交易所读对照用得到的三家：不带 exchange 的读取会驱动全部已配置来源刷新。不等待，用已有缓存并按原 TTL 触发刷新。
        const read = holdings.positions;
        const results = await Promise.allSettled(HOLDINGS_EXCHANGES.map(exchange => read({ exchange, wait: false, signal: request.signal })));
        const ok = results.flatMap(result => result.status === 'fulfilled' ? [result.value] : []);
        snapshot = ok.length ? {
          data: { schemaVersion: 1, generatedAt: ok.map(item => item.generatedAt).sort()[0]!, exchanges: ok.flatMap(item => item.exchanges.filter(exchange => (HOLDINGS_EXCHANGES as readonly string[]).includes(exchange.id))) },
          failedExchanges: HOLDINGS_EXCHANGES.filter((_, index) => results[index]!.status === 'rejected'),
        } : { error: '资产持仓暂不可用，请稍后重试' };
      }
      if (request.signal.aborted) return { kind: 'disconnect' };
      return { status: 200, body: compareHoldings(state, snapshot, (holdings.now ?? Date.now)()) };
    },
  };
  return {
    key: 'fundingbook', enabled: () => fundingBook !== undefined,
    routes: [
      route('GET', 'state', book => book.state()),
      route('GET', 'round', (book, request) => book.round(Number(request.url.searchParams.get('id')))),
      holdingsRoute,
      route('POST', 'settings', async (book, request) => book.settings(await request.readJson())),
      route('POST', 'plan', async (book, request) => { await request.readJson(); return book.plan(); }),
      route('POST', 'paper/reset', async (book, request) => book.reset(await request.readJson())),
    ],
    fallbacks: [{ prefix: '/api/fundingbook/', handle: missing }],
  };
}
