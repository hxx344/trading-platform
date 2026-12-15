import type { ExecutorModule } from '../executor-module.ts';
import type { MarketClient } from '../market/ipc.ts';
import { bindObserverCapabilities, observerDescriptors } from '../market/observer-capabilities.ts';
import type { VarFundingStatsQuery, VarViewQuery } from '../market/observer-protocol.ts';
import type { FlashView, MovesView, NewsFeed, NewsOptions } from '../news/feed.ts';
import { openStatsCooldown } from '../var-screener/cooldown.ts';
import type { VarScreenerFeed, VarScreenerOptions } from '../var-screener/feed.ts';
import type {
  FundingHistoryHours,
  VarScreenerFundingStatsView,
  VarScreenerHistoryView,
  VarScreenerView,
} from '../var-screener/model.ts';
import { filterVarScreenerView } from '../var-screener/view.ts';
import type { ServiceConfig } from './config.ts';
import { createObserverBridge } from './observer-bridge.ts';
import { newsHttp, varScreenerHttp, type ObserverRequest, type VarWatchView } from './observer-http.ts';
import { createVarScreenerDirectory } from './var-screener-directory.ts';

interface ObserverOptions {
  config: Pick<ServiceConfig, 'news' | 'varScreener'>;
  dir: string;
  news?: NewsOptions;
  varScreener?: VarScreenerOptions;
  marketClient?: MarketClient;
  externalFunding: NonNullable<VarScreenerOptions['externalFunding']>;
}

/** The bridges receive module switches and public data only. The executor still mounts the HTTP routes. */
export function prepareObserverModules({ config, dir, news, varScreener, marketClient, externalFunding }: ObserverOptions) {
  const newsBridge = config.news !== false && news ? createObserverBridge<NewsFeed>('news', async () => {
    const { createNewsFeed } = await import('../news/feed.ts');
    return () => createNewsFeed(news);
  }, marketClient) : undefined;
  const newsUnit = newsBridge && bindObserverCapabilities('executor', observerDescriptors.newsExecutor, {
    flash: (request?: ObserverRequest) => newsBridge.local(request)?.flash() ?? newsBridge.read<FlashView>('flash', {}, request),
    moves: (request?: ObserverRequest) => newsBridge.local(request)?.moves() ?? newsBridge.read<MovesView>('moves', {}, request),
    run: newsBridge.run, beginStop: newsBridge.beginStop,
  });

  const now = varScreener?.now ?? Date.now;
  const directory = createVarScreenerDirectory(now);
  let cooldown: ReturnType<typeof openStatsCooldown> | undefined;
  const varBridge = config.varScreener !== false && varScreener ? createObserverBridge<VarScreenerFeed>('varScreener', async () => {
    const { createVarScreenerFeed } = await import('../var-screener/feed.ts');
    return () => createVarScreenerFeed({ dir, externalFunding, ...varScreener }, openStatsCooldown(dir, now, varScreener.log));
  }, marketClient, {
    claim() {
      cooldown = openStatsCooldown(dir, now, varScreener.log);
      return { retryAt: cooldown.until };
    },
    retryAt(value) { if (typeof value === 'number') cooldown?.save(value); },
    frame: directory.apply,
    clear: directory.clear,
  }) : undefined;
  const varUnit = varBridge && bindObserverCapabilities('executor', observerDescriptors.varExecutor, {
    view(query?: Partial<VarViewQuery>, request?: ObserverRequest) {
      const local = varBridge.local(request);
      if (local) return filterVarScreenerView(local.view(query), query);
      const { touch = true, compact = false, onlyOpen = false } = query ?? {};
      return varBridge.read<VarScreenerView>('view', { touch, compact, onlyOpen }, request);
    },
    watch: (symbols: readonly string[], request?: ObserverRequest) => varBridge.local(request)?.setWatch(symbols)
      ?? varBridge.read<VarWatchView>('watch', { symbols }, request),
    fundingStats: (query: VarFundingStatsQuery, request?: ObserverRequest) => {
      const local = varBridge.local(request);
      if (local) return local.fundingStats(query.window, { venue: query.venue, sufficientOnly: query.sufficientOnly });
      return varBridge.read<VarScreenerFundingStatsView>('fundingStats', {
        window: query.window,
        ...(query.venue !== undefined ? { venue: query.venue } : {}),
        ...(query.sufficientOnly !== undefined ? { sufficientOnly: query.sufficientOnly } : {}),
      }, request, { reportUnsupported: true });
    },
    fundingHistory: (symbol: string, venue: string, hours: FundingHistoryHours, request?: ObserverRequest) =>
      varBridge.local(request)?.fundingHistory(symbol, venue, hours)
      ?? varBridge.read<VarScreenerHistoryView>('history', { symbol, venue, hours }, request, { reportUnsupported: true }),
    listingDetail: (base: string) => varBridge.ready() ? directory.listingDetail(base) : varBridge.local()?.listingDetail(base) ?? null,
    nativeBases: () => varBridge.ready() ? directory.nativeBases() : varBridge.local()?.nativeBases() ?? null,
    run: varBridge.run, beginStop: varBridge.beginStop,
  });
  const newsRoutes = newsHttp(() => newsUnit);
  const screenerRoutes = varScreenerHttp(() => varUnit && {
    view: varUnit.view,
    setWatch: varUnit.watch,
    fundingStats: varUnit.fundingStats,
    fundingHistory: varUnit.fundingHistory,
    listingDetail: varUnit.listingDetail,
  });
  const modules = {
    news: {
      configKey: 'news', switchKey: 'news',
      http: newsRoutes,
      shell: { key: 'news', enabled: () => newsRoutes.enabled() },
      run: newsUnit?.run, beginStop: newsUnit?.beginStop,
    },
    varScreener: {
      configKey: 'varScreener', switchKey: 'varScreener',
      http: screenerRoutes,
      shell: { key: 'varScreener', enabled: () => screenerRoutes.enabled() || undefined },
      run: varUnit?.run, beginStop: varUnit?.beginStop,
    },
  } satisfies Record<string, ExecutorModule>;
  const varDirectory = varUnit && {
    listingDetail: varUnit.listingDetail,
    nativeBases: varUnit.nativeBases,
    allDetails: () => {
      if (varBridge.ready()) return directory.allDetails();
      const localDir = varBridge.local()?.directory();
      return localDir ? { fetchedAt: localDir.fetchedAt, rows: localDir.rows } : null;
    },
  };
  const readNewsFlash = newsUnit ? async (): Promise<FlashView | null> => {
    try { return await newsUnit.flash(); } catch { return null; }
  } : undefined;
  const readVarScreener = varUnit ? async (signal?: AbortSignal): Promise<VarScreenerView | null> => {
    try { return await varUnit.view({ touch: false, compact: true, onlyOpen: true }, signal ? { signal, guardReply: () => undefined } : undefined); } catch { return null; }
  } : undefined;
  return { modules, varDirectory, readNewsFlash, readVarScreener };
}
