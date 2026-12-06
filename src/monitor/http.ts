import { randomBytes } from 'node:crypto';
import { encodeCandleBlocks } from '../candle-blocks-server.ts';
import { ContractError, exactKeys } from '../contracts.ts';
import type { ModuleHttp, ModuleJsonReply, ModuleReply, ModuleRequest, ModuleSse } from '../module-routes.ts';
import { isDisplayRead } from '../read-view.ts';
import { ANTHROPIC_RETENTION_DAYS } from '../vendor/anthropic-market.mjs';
import { supportsExchange, type Exchange } from '../vendor/exchange-comparison.mjs';
import { supportsFundingHistory } from '../vendor/exchange-funding-history.mjs';
import { MONITOR_CANDLE_BLOCK_MS, monitorCandleField, type MonitorCandleUpdate } from './candle-window.ts';

const MONITOR_PATHS = new Set(['/api/monitor/state', '/api/monitor/anthropic/quote', '/api/monitor/anthropic/candles', '/api/monitor/oil/quote', '/api/monitor/oil/candles', '/api/monitor/goldoil/quote', '/api/monitor/goldoil/candles', '/api/monitor/hynix/quote', '/api/monitor/hynix/candles']);
const MONITOR_NAMES = { anthropic: 'Anthropic', oil: '原油', goldoil: '金油比', hynix: '海力士', perpetual: '合约价差' } as const;
type CandleMarket = Exclude<keyof typeof MONITOR_NAMES, 'perpetual'>;
const MONITOR_MAX_DAYS = ANTHROPIC_RETENTION_DAYS;
type MonitorMarket = keyof typeof MONITOR_NAMES;
const answer = (status: number, body: unknown): ModuleJsonReply => ({ status, body });

export interface MonitorHttpViews {
  state(): { markets: readonly string[]; controls?: Partial<Record<keyof typeof MONITOR_NAMES, { enabled: boolean; revision: number }>> }; quote(market: CandleMarket): unknown; candles(market: CandleMarket, days: number | null): unknown;
  /** The settled funding history of oil or Hynix (M-2d); before any settlement `{ notReady: <reason> | null }`. */
  funding?(market: 'oil' | 'hynix'): unknown;
  /** M-2c: one exchange's comparison row, read on demand; undefined when the market is not configured; rejects with the page's reason. */
  exchange?(market: 'oil' | 'hynix', exchange: Exchange): Promise<unknown> | undefined;
  /** M-2d-3: one exchange's settled funding history (60 days, both legs); undefined when the market is not configured; rejects with the page's reason. */
  fundingHistory?(market: 'oil' | 'hynix', exchange: Exchange): Promise<unknown> | undefined;
  /** M-3a: the market's threshold alerts; undefined when the market is not configured (or the service runs without alerts). */
  alerts?(market: 'oil' | 'goldoil' | 'hynix'): { view(): unknown; update(body: unknown): unknown; test(): Promise<unknown> } | undefined;
  /** M-3c: false for a configured market switched off (its reads answer 423); the page's switch. */
  enabled?(market: keyof typeof MONITOR_NAMES): boolean;
  chainArb?(input: unknown, signal: AbortSignal): Promise<unknown>;
  scanChainArb?(input: unknown, scope: string, signal: AbortSignal): Promise<unknown>;
  chainArbBackground?: { view(): unknown; update(body: unknown): unknown; enabled(): boolean };
  setControl?(market: keyof typeof MONITOR_NAMES, body: unknown): unknown;
  /** M-3d: the saved Variational token (state without the token, and the page's save / refresh); undefined when oil is not configured. */
  variationalSession?(): { view(): unknown; update(body: unknown): Promise<unknown>; refreshNow?(body: unknown): Promise<unknown> } | undefined;
  /** M-4a: the perpetual collector's table, summary and SSE stream; undefined when it is not configured. */
  perpetual?(): {
    snapshot(): unknown; summary(): unknown; streamSse?(stream: ModuleSse): void;
    /** M-5a: one-shot public depth, the close estimate and the FX rates; refusals carry an HTTP `status`. */
    depth?(input: unknown): Promise<unknown>; exit?(input: unknown): Promise<unknown>; fx?(): Promise<unknown>; marketMetrics?(input: unknown): Promise<unknown>;
    fundingHistory?(input: unknown): Promise<unknown>; scannerData?(input: unknown): Promise<unknown>; priceHistory?(input: unknown): Promise<unknown>;
    quality?(input: unknown): Promise<unknown>;
    diagnostics?(): unknown; opportunities?(version: 1 | 2): unknown;
    crossExSettings?(): unknown; updateCrossExSettings?(input: unknown): Promise<unknown>;
    alerts?(): unknown; alertsUpdate?(input: unknown): Promise<unknown>; alertsReview?(input: unknown): Promise<unknown>;
    /** M-5e1: the paper positions' view, and a create / update / close / delete answering the new view; refusals carry an HTTP `status`. */
    paperView?(): unknown; paperUpdate?(input: unknown): Promise<unknown>;
  } | undefined;
}

export type MonitorControlReader = Pick<MonitorHttpViews, 'state' | 'enabled'>;

export function disabledMonitor(monitor: MonitorControlReader, market: MonitorMarket): ModuleJsonReply | undefined {
  if (monitor.enabled?.(market) !== false) return undefined;
  return answer(423, { code: 'monitor_disabled', message: market === 'perpetual' ? '合约价差监控已关闭，行情采集已暂停；开启后重新采集' : `${MONITOR_NAMES[market]}监控已关闭，行情采集与自动告警已暂停；开启后恢复` });
}

export function guardMonitorReply(request: ModuleRequest, monitor: MonitorControlReader, market: MonitorMarket, revision: number | undefined): void {
  request.guardReply(() => {
    const state = monitor.state(), control = state.controls?.[market];
    if (!state.markets.includes(market)) return answer(404, { code: 'not_found', message: '该行情监控未配置' });
    if (control?.enabled === false || monitor.enabled?.(market) === false) return answer(423, { code: 'monitor_disabled', message: '行情监控已关闭' });
    if (revision !== control?.revision) return answer(409, { code: 'monitor_changed', message: '行情监控已重新开启，请重新读取' });
    return undefined;
  });
}

export function monitorHttp(monitor: MonitorHttpViews | undefined): ModuleHttp {
  const scanInstance = randomBytes(12).toString('hex');

  async function handle(request: ModuleRequest): Promise<ModuleReply> {
    const { url } = request;
    // M-3c: the market's switch, and the reads of a market switched off (its data is kept, nothing is collected).
    const monitorControl = request.method === 'POST' ? /^\/api\/monitor\/(anthropic|oil|goldoil|hynix|perpetual)\/control$/.exec(url.pathname) : null;
    if (monitorControl) {
      const market = monitorControl[1] as keyof typeof MONITOR_NAMES;
      if (!monitor?.setControl) return answer(404, { code: 'not_found', message: '本服务没有配置行情监控' });
      if (!monitor.state().markets.includes(market)) return answer(404, { code: 'not_found', message: `本服务没有配置${MONITOR_NAMES[market]}行情监控` });
      return answer(200, monitor.setControl(market, await request.readJson()));
    }
    const marketRead = /^\/api\/monitor\/(anthropic|oil|goldoil|hynix|perpetual)\//.exec(url.pathname)?.[1] as keyof typeof MONITOR_NAMES | undefined;
    if (marketRead && monitor) {
      const state = monitor.state();
      if (state.markets.includes(marketRead)) {
        const disabled = disabledMonitor(monitor, marketRead);
        if (disabled) return disabled;
        if (isDisplayRead(request.method, url.pathname)) guardMonitorReply(request, monitor, marketRead, state.controls?.[marketRead]?.revision);
      }
    }
    const scanChainArb = url.pathname === '/api/monitor/perpetual/chain-arb-scan';
    if (url.pathname === '/api/monitor/perpetual/chain-arb-background' && (request.method === 'GET' || request.method === 'POST')) {
      const background = monitor?.chainArbBackground;
      if (!background || !monitor?.state().markets.includes('perpetual')) return answer(404, { code: 'not_found', message: '请先在设置中启用行情监控的合约价差' });
      return answer(200, request.method === 'POST' ? background.update(await request.readJson()) : background.view());
    }
    if (request.method === 'GET' && (scanChainArb || url.pathname === '/api/monitor/perpetual/chain-arb')) {
      const state = monitor?.state();
      if (!state?.markets.includes('perpetual') || !(scanChainArb ? monitor?.scanChainArb : monitor?.chainArb)) return answer(404, { code: 'not_found', message: '请先在设置中启用行情监控的合约价差' });
      if (scanChainArb && monitor?.chainArbBackground?.enabled()) return answer(409, { code: 'background_enabled', message: '后台扫描已开启，请刷新页面查看后台榜单' });
      guardMonitorReply(request, monitor!, 'perpetual', state.controls?.perpetual?.revision);
      const query = Object.fromEntries(url.searchParams);
      if (Object.keys(query).length !== url.searchParams.size) return answer(400, { code: 'invalid_query', message: '查询参数重复' });
      try {
        return answer(200, scanChainArb
          ? await monitor!.scanChainArb!(query, scanInstance + ':' + (state.controls?.perpetual?.revision ?? 0), request.signal)
          : await monitor!.chainArb!(query, request.signal));
      } catch (error) {
        const status = (error as { status?: number })?.status;
        const code = status === 400 ? 'invalid_query' : status === 429 ? 'rate_limited' : 'quote_unavailable';
        return answer(status === 400 || status === 429 || status === 503 ? status : 502, {
          code, message: error instanceof Error ? error.message.slice(0, 200) : '链上价差暂时不可用',
        });
      }
    }
    // M-4a: the perpetual table (whole), its summary, and the SSE stream of patches (frames as the workbench's).
    const perpetualRoute = request.method === 'GET' ? /^\/api\/monitor\/perpetual\/(quote|summary|stream)$/.exec(url.pathname)?.[1] : undefined;
    if (perpetualRoute) {
      if (!monitor) return answer(404, { code: 'not_found', message: '本服务没有配置行情监控' });
      const state = monitor.state();
      const perpetual = state.markets.includes('perpetual') ? monitor.perpetual?.() : undefined;
      if (!perpetual) return answer(404, { code: 'not_found', message: '本服务没有配置合约价差行情监控' });
      if (perpetualRoute === 'stream') {
        const streamSse = perpetual.streamSse;
        if (!streamSse) return answer(404, { code: 'not_found', message: '本服务没有配置合约价差行情监控' });
        guardMonitorReply(request, monitor, 'perpetual', state.controls?.perpetual?.revision);
        return { kind: 'sse', start: stream => streamSse.call(perpetual, stream) };
      }
      if (perpetualRoute === 'quote') {
        const snap = perpetual.snapshot();
        const rawBase = url.searchParams.get('base');
        if (rawBase === null) return answer(200, snap);
        const base = rawBase.trim().toUpperCase();
        if (!/^[A-Z0-9._:-]{1,32}$/.test(base)) return answer(400, { code: 'invalid_query', message: 'base 须为有效的标的代码' });
        const quotes = Array.isArray((snap as { quotes?: unknown }).quotes)
          ? (snap as { quotes: { base?: unknown; symbol?: unknown }[] }).quotes
          : [];
        const filtered = quotes.filter(q =>
          (typeof q.base === 'string' && q.base.toUpperCase() === base)
          || (typeof q.symbol === 'string' && q.symbol.toUpperCase() === base));
        return answer(200, { ...(snap as Record<string, unknown>), base, totalQuotes: quotes.length, quotes: filtered });
      }
      return answer(200, perpetual.summary());
    }
    // M-5a: the workbench's depth / exit (POST) and fx (GET) actions — one public read each, refused with the venue's reason.
    // M-5b1: metrics (POST) — the cached 24h volume and open interest of up to 30 pairs, registered for the 30 s refresh.
    // M-5b2: funding-history and scanner-data (POST) — the cached settled-funding histories, and the range filters' and full
    // sorting's summary (metrics plus net window totals), of up to 30 pairs each.
    // M-5c: price-history (POST) — the cached hourly trade closes of one pair's two legs for the pair chart.
    // M-5d2: quality (POST) — the collected quality evidence (stability, convergence, fundamentals, long/short) of up to 30 pairs.
    const inspection = /^\/api\/monitor\/perpetual\/(depth|exit|fx|metrics|funding-history|scanner-data|price-history|quality)$/.exec(url.pathname)?.[1];
    if (inspection && request.method === (inspection === 'fx' ? 'GET' : 'POST')) {
      if (!monitor) return answer(404, { code: 'not_found', message: '本服务没有配置行情监控' });
      const perpetual = monitor.state().markets.includes('perpetual') ? monitor.perpetual?.() : undefined;
      const read = inspection === 'fx' ? perpetual?.fx?.bind(perpetual) : inspection === 'depth' ? perpetual?.depth?.bind(perpetual) : inspection === 'metrics' ? perpetual?.marketMetrics?.bind(perpetual)
        : inspection === 'funding-history' ? perpetual?.fundingHistory?.bind(perpetual) : inspection === 'scanner-data' ? perpetual?.scannerData?.bind(perpetual)
        : inspection === 'price-history' ? perpetual?.priceHistory?.bind(perpetual) : inspection === 'quality' ? perpetual?.quality?.bind(perpetual) : perpetual?.exit?.bind(perpetual);
      if (!read) return answer(404, { code: 'not_found', message: '本服务没有配置合约价差行情监控' });
      const body = inspection === 'fx' ? undefined : await request.readJson();
      try { return answer(200, await read(body)); }
      catch (error) {
        const status = (error as { status?: unknown })?.status;
        const code = status === 429 ? 'rate_limited' : status === 409 ? 'identity_changed' : status === 400 ? 'invalid_request' : status === 503 ? 'unavailable' : status === 500 ? 'internal_error' : 'upstream_error';
        return answer(typeof status === 'number' && status >= 400 && status < 600 ? status : 502, { code, message: error instanceof Error ? error.message : inspection === 'metrics' ? '市场指标读取失败' : inspection === 'funding-history' ? '历史资金费读取失败' : inspection === 'scanner-data' ? '筛选数据读取失败' : inspection === 'price-history' ? '成交价历史读取失败' : inspection === 'quality' ? '质量资料读取失败' : '盘口查询失败' });
      }
    }
    const perpetualAction = /^\/api\/monitor\/perpetual\/(diagnostics|opportunities(?:-v2)?|crossex-settings|alerts(?:\/reviews)?)$/.exec(url.pathname)?.[1];
    if (perpetualAction) {
      const market = monitor;
      const collector = market?.state().markets.includes('perpetual') ? market.perpetual?.() : undefined;
      if (!collector) return answer(404, { code: 'not_found', message: '本服务没有配置合约价差行情监控' });
      const actions: Record<string, (() => unknown) | undefined> = {
        'GET diagnostics': collector.diagnostics, 'GET opportunities': collector.opportunities && (() => collector.opportunities!(1)),
        'GET opportunities-v2': collector.opportunities && (() => {
          const rawQuotes = url.searchParams.get('quotes');
          const rawLimit = url.searchParams.get('limit');
          if (rawQuotes !== null && rawQuotes !== '0' && rawQuotes !== '1') {
            throw new ContractError(400, 'invalid_query', 'quotes 须为 0 或 1');
          }
          let limit: number | undefined;
          if (rawLimit !== null) {
            if (!/^\d{1,3}$/.test(rawLimit) || Number(rawLimit) > 200) {
              throw new ContractError(400, 'invalid_query', 'limit 须为 0–200 的整数');
            }
            limit = Number(rawLimit);
          }
          const view = collector.opportunities!(2);
          if (!view || typeof view !== 'object' || Array.isArray(view)) throw new Error('合约价差机会视图无效');
          const snapshot = view as Record<string, unknown>;
          const allQuotes = Array.isArray(snapshot.quotes) ? snapshot.quotes : [];
          const allSignals = Array.isArray(snapshot.signals) ? snapshot.signals : [];
          const signals = limit === undefined ? allSignals : allSignals.slice(0, limit);
          // CrossEx also consumes this snapshot. Only its market data belongs in a public-scope response.
          const obj = request.access === 'read-token'
            ? {
              schemaVersion: snapshot.schemaVersion, mode: snapshot.mode, source: snapshot.source, monitorId: snapshot.monitorId,
              generatedAt: snapshot.generatedAt, status: snapshot.status, staleAfterMs: snapshot.staleAfterMs,
              exchanges: snapshot.exchanges, fx: snapshot.fx, quotes: snapshot.quotes,
              signals: signals.map(({ id, pairKey, base, quoteCurrency, long, short, grossSpreadPercent,
                referenceBuyPrice, referenceSellPrice, observedAt, expiresAt }) => ({
                id, pairKey, base, quoteCurrency, long, short, grossSpreadPercent, referenceBuyPrice, referenceSellPrice, observedAt, expiresAt,
              })),
              errorCode: snapshot.errorCode, error: snapshot.error,
            }
            : limit === undefined ? snapshot : { ...snapshot, signals };
          if (rawQuotes === null && limit === undefined) return obj;
          return {
            ...obj,
            ...(rawQuotes === '0' ? { quotes: [], quoteCount: allQuotes.length } : {}),
            ...(limit !== undefined ? { totalSignals: allSignals.length } : {}),
          };
        }),
        'GET crossex-settings': collector.crossExSettings, 'GET alerts': collector.alerts,
        'PUT crossex-settings': collector.updateCrossExSettings && (async () => collector.updateCrossExSettings!(await request.readJson())),
        'PUT alerts': collector.alertsUpdate && (async () => collector.alertsUpdate!(await request.readJson())),
        'POST alerts/reviews': collector.alertsReview && (async () => collector.alertsReview!(await request.readJson())),
      };
      const action = actions[`${request.method} ${perpetualAction}`];
      if (!action) return answer(405, { code: 'method', message: '不支持的操作' });
      try { return answer(200, await action()); }
      catch (error) {
        if (error instanceof ContractError) throw error;
        const { status } = (error ?? {}) as { status?: number };
        const codes: Record<number, string> = { 400: 'invalid_request', 404: 'not_found', 409: 'conflict', 413: 'too_large', 503: 'unavailable' };
        if (status && Object.hasOwn(codes, status) && error instanceof Error) return answer(status, { code: codes[status], message: error.message });
        return answer(500, { code: 'internal_error', message: '合约价差服务处理失败' });
      }
    }
    // M-5e1: the paper positions (the workbench's paper action): GET the view, POST create / update / close / delete at a
    // revision, answering the new view. The service's 400 / 404 / 409 / 503 as they are; the exit calculator's input checks
    // (plain Errors) 400 as the workbench answers them; anything else 500. This relies on the service wrapping its own failures
    // (save errors become 503): when the vendored service is updated, check it throws no plain Error for an internal fault.
    if (url.pathname === '/api/monitor/perpetual/paper' && (request.method === 'GET' || request.method === 'POST')) {
      if (!monitor) return answer(404, { code: 'not_found', message: '本服务没有配置行情监控' });
      const perpetual = monitor.state().markets.includes('perpetual') ? monitor.perpetual?.() : undefined;
      if (!perpetual?.paperView || !perpetual.paperUpdate) return answer(404, { code: 'not_found', message: '本服务没有配置合约价差行情监控' });
      if (request.method === 'GET') return answer(200, perpetual.paperView());
      const body = await request.readJson();
      try { return answer(200, await perpetual.paperUpdate(body)); }
      catch (error) {
        const raw = (error as { status?: unknown })?.status;
        const status = raw === 400 || raw === 404 || raw === 409 || raw === 503 ? raw : raw === undefined && error instanceof Error && error.constructor === Error ? 400 : 500;
        const code = status === 400 ? 'invalid_request' : status === 404 ? 'not_found' : status === 409 ? 'conflict' : status === 503 ? 'unavailable' : 'internal_error';
        return answer(status, { code, message: status === 500 ? '持仓记录处理失败' : error instanceof Error ? error.message : '持仓记录处理失败' });
      }
    }
    const alertRoute = /^\/api\/monitor\/(oil|goldoil|hynix)\/alerts(\/test)?$/.exec(url.pathname);
    if (alertRoute && (request.method === 'GET' ? !alertRoute[2] : request.method === 'POST')) {
      const market = alertRoute[1] as 'oil' | 'goldoil' | 'hynix', name = MONITOR_NAMES[market];
      if (!monitor) return answer(404, { code: 'not_found', message: '本服务没有配置行情监控' });
      const alerts = monitor.state().markets.includes(market) ? monitor.alerts?.(market) : undefined;
      if (!alerts) return answer(404, { code: 'not_found', message: `本服务没有配置${name}行情监控` });
      if (request.method === 'GET') return answer(200, alerts.view());
      const body = await request.readJson();
      if (!alertRoute[2]) return answer(200, alerts.update(body));
      exactKeys(body, []);
      return answer(200, await alerts.test());
    }
    // M-3d: the Variational token. The state never carries the token; a save is checked with Variational before it replaces the old one.
    if (url.pathname === '/api/monitor/oil/exchanges/variational/session' && (request.method === 'GET' || request.method === 'POST')) {
      if (!monitor) return answer(404, { code: 'not_found', message: '本服务没有配置行情监控' });
      const session = monitor.state().markets.includes('oil') ? monitor.variationalSession?.() : undefined;
      if (!session) return answer(404, { code: 'not_found', message: '本服务没有配置原油行情监控' });
      if (request.method === 'GET') return answer(200, session.view());
      return answer(200, await session.update(await request.readJson()));
    }
    if (url.pathname === '/api/monitor/oil/exchanges/variational/session/refresh' && request.method === 'POST') {
      if (!monitor) return answer(404, { code: 'not_found', message: '本服务没有配置行情监控' });
      const session = monitor.state().markets.includes('oil') ? monitor.variationalSession?.() : undefined;
      if (!session?.refreshNow) return answer(404, { code: 'not_found', message: '本服务没有配置原油行情监控' });
      return answer(200, await session.refreshNow(await request.readJson()));
    }
    const exchangeRoute = request.method === 'GET' ? /^\/api\/monitor\/(oil|hynix)\/exchanges\/([a-z]{1,20})$/.exec(url.pathname) : null;
    if (exchangeRoute) {
      const market = exchangeRoute[1] as 'oil' | 'hynix', exchange = exchangeRoute[2]!, name = MONITOR_NAMES[market];
      if (!monitor) return answer(404, { code: 'not_found', message: '本服务没有配置行情监控' });
      if (!monitor.state().markets.includes(market)) return answer(404, { code: 'not_found', message: `本服务没有配置${name}行情监控` });
      if (!supportsExchange(market, exchange)) return answer(404, { code: 'not_found', message: `${name}交易所对比不支持 ${exchange}` });
      const read = monitor.exchange?.(market, exchange as Exchange);
      if (read === undefined) return answer(404, { code: 'not_found', message: `本服务没有配置${name}行情监控` });
      try { return answer(200, await read); }
      // The reader's reasons are short Chinese texts that never carry upstream content.
      catch (error) { return answer(503, { code: 'exchange_unavailable', message: error instanceof Error ? error.message : '交易所行情暂不可用' }); }
    }
    const historyRoute = request.method === 'GET' ? /^\/api\/monitor\/(oil|hynix)\/exchanges\/([a-z]{1,20})\/funding-history$/.exec(url.pathname) : null;
    if (historyRoute) {
      const market = historyRoute[1] as 'oil' | 'hynix', exchange = historyRoute[2]!, name = MONITOR_NAMES[market];
      if (!monitor) return answer(404, { code: 'not_found', message: '本服务没有配置行情监控' });
      if (!monitor.state().markets.includes(market)) return answer(404, { code: 'not_found', message: `本服务没有配置${name}行情监控` });
      if (!supportsFundingHistory(market, exchange)) return answer(404, { code: 'not_found', message: `${name}结算历史不支持 ${exchange}` });
      const read = monitor.fundingHistory?.(market, exchange as Exchange);
      if (read === undefined) return answer(404, { code: 'not_found', message: `本服务没有配置${name}行情监控` });
      try { return answer(200, await read); }
      // The reader's reasons are short Chinese texts that never carry upstream content.
      catch (error) { return answer(503, { code: 'funding_history_unavailable', message: error instanceof Error ? error.message : '历史结算暂不可用' }); }
    }
    const fundingRoute = request.method === 'GET' ? /^\/api\/monitor\/(oil|hynix)\/funding$/.exec(url.pathname) : null;
    if (fundingRoute) {
      const market = fundingRoute[1] as 'oil' | 'hynix', name = MONITOR_NAMES[market];
      if (!monitor) return answer(404, { code: 'not_found', message: '本服务没有配置行情监控' });
      const funding = monitor.state().markets.includes(market) ? monitor.funding?.(market) : undefined;
      if (funding === undefined) return answer(404, { code: 'not_found', message: `本服务没有配置${name}行情监控` });
      const notReady = funding === null ? null : (funding as { notReady?: unknown }).notReady;
      if (funding !== null && notReady === undefined) return answer(200, funding);
      // The reason is the collector's short Chinese text, never upstream content.
      return typeof notReady === 'string'
        ? answer(503, { code: 'funding_unavailable', message: `尚未取得${name}历史资金费（${notReady}），下一轮自动重试` })
        : answer(503, { code: 'not_ready', message: `尚未取得${name}历史资金费，后台正在回补` });
    }
    if (request.method === 'GET' && MONITOR_PATHS.has(url.pathname)) {
      if (!monitor) return answer(404, { code: 'not_found', message: '本服务没有配置行情监控' });
      if (url.pathname === '/api/monitor/state') return answer(200, monitor.state());
      const [, , , market, read] = url.pathname.split('/') as [string, string, string, CandleMarket, 'quote' | 'candles'];
      const name = MONITOR_NAMES[market];
      // A market this service does not run answers 404 before its parameters are checked.
      if (!monitor.state().markets.includes(market)) return answer(404, { code: 'not_found', message: `本服务没有配置${name}行情监控` });
      if (read === 'quote') {
        const quote = monitor.quote(market);
        if (quote === undefined) return answer(404, { code: 'not_found', message: `本服务没有配置${name}行情监控` });
        return quote === null ? answer(503, { code: 'not_ready', message: `尚未取得${name}报价，后台正在采集` }) : answer(200, quote);
      }
      const days = url.searchParams.get('days');
      if (days !== null && (!/^[1-9]\d{0,2}$/.test(days) || Number(days) > MONITOR_MAX_DAYS)) return answer(400, { code: 'invalid_days', message: `days 须为 1–${MONITOR_MAX_DAYS} 的整数` });
      const candles = monitor.candles(market, days === null ? null : Number(days));
      if (candles === undefined) return answer(404, { code: 'not_found', message: `本服务没有配置${name}行情监控` });
      if (candles === null) return answer(503, { code: 'not_ready', message: `尚未取得${name} K 线，后台正在采集` });
      const known = url.searchParams.get('known');
      if (known === null) return answer(200, candles);
      const field = monitorCandleField(market);
      type History = Record<typeof field, { time: number }[]> & { windowDays?: number };
      const { [field]: selected, ...header } = candles as History;
      // Use complete UTC blocks, including the start of the first week. Its content tag survives
      // moving the visible boundary and widening the window to include the preceding weeks.
      const full = header.windowDays === undefined ? selected : (monitor.candles(market, null) as History)[field];
      const first = selected[0]!.time;
      const update: MonitorCandleUpdate = { first, header, candles: encodeCandleBlocks(full, MONITOR_CANDLE_BLOCK_MS, known, first) };
      return answer(200, update);
    }
    return answer(404, { code: 'not_found', message: '不存在' });
  }

  return {
    key: 'monitor', enabled: () => monitor !== undefined, routes: [],
    fallbacks: [{ prefix: '/api/monitor/', handle }],
  };
}
