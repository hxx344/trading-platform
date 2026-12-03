import { ContractError } from '../contracts.ts';
import type { ModuleHttp, ModuleMethod, ModuleRequest, ModuleRoute } from '../module-routes.ts';
import type { FundingBookViews } from '../service/fundingbook.ts';

export function fundingBookHttp(fundingBook: FundingBookViews | undefined): ModuleHttp {
  const missing = () => ({ status: 404, body: { code: 'not_found', message: fundingBook ? '不存在' : '本服务没有资金费组合模块' } });
  function route(method: ModuleMethod, path: string, run: (book: FundingBookViews, request: ModuleRequest) => unknown): ModuleRoute {
    return {
      method, path: `/api/fundingbook/${path}`,
      async handle(request) {
        if (!fundingBook) return missing();
        try { return { status: 200, body: await run(fundingBook, request) }; }
        catch (error) {
          if (error instanceof ContractError) throw error;
          const failure = fundingBook.failure(error);
          if (failure.internal) process.stderr.write(`资金费组合接口 ${path} 出错：${error instanceof Error ? error.message.slice(0, 200) : '未知错误'}\n`);
          return { status: failure.status, body: failure.body };
        }
      },
    };
  }
  return {
    key: 'fundingbook', enabled: () => fundingBook !== undefined,
    routes: [
      route('GET', 'state', book => book.state()),
      route('GET', 'round', (book, request) => book.round(Number(request.url.searchParams.get('id')))),
      route('POST', 'settings', async (book, request) => book.settings(await request.readJson())),
      route('POST', 'plan', async (book, request) => { await request.readJson(); return book.plan(); }),
      route('POST', 'paper/reset', async (book, request) => book.reset(await request.readJson())),
    ],
    fallbacks: [{ prefix: '/api/fundingbook/', handle: missing }],
  };
}
