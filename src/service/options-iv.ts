// Service wiring for the Deribit IV monitor: prefers market-service IPC in split deployments,
// gracefully reports an outdated market process (HTTP 404 on deribitIv.*), and falls back to
// local public REST reads only when running without a market socket (single-process / tests / dev).
import { join } from 'node:path';
import type { FetchLike } from '../live/http.ts';
import { MarketError, type MarketClient } from '../market/ipc.ts';
import { readDeribitIvData, type DeribitBookSummaryReply, type DeribitDvolReply, type DeribitInstrumentsReply, type DeribitRvReply } from '../market/deribit-iv-data.ts';
import { createOptionsIvMonitor, type DeribitIvSource, type OptionsIvMonitor } from '../options/iv-monitor.ts';
import type { OptionsIvHttpViews } from '../options/iv-http.ts';
import { openIvStore, OPTIONS_IV_DATABASE, type IvStore } from '../options/iv-store.ts';

export interface OptionsIvServiceOptions {
  fetchImpl?: FetchLike;
  host?: string;
  pollMs?: number;
  staleMs?: number;
  dailyRefreshMs?: number;
  instrumentsRefreshMs?: number;
  requestTimeoutMs?: number;
  now?: () => number;
}

export interface OptionsIvService {
  monitor: OptionsIvMonitor;
  views: OptionsIvHttpViews;
  loop(context: { stopped(): boolean; pause(ms: number): Promise<void> }): Promise<void>;
  abort(): void;
  close(): void;
}

const MARKET_UNSUPPORTED = '当前行情服务版本暂不支持 Deribit IV，请更新或重启行情服务';

function createDeribitSource(
  marketClient: MarketClient | undefined,
  options: OptionsIvServiceOptions,
): DeribitIvSource {
  if (marketClient && !options.fetchImpl) {
    const call = async <T>(op: string, input: unknown, signal: AbortSignal): Promise<T> => {
      try {
        return await marketClient.call<T>(op, input, signal);
      } catch (error) {
        if (error instanceof MarketError && error.status === 404) {
          throw new MarketError(MARKET_UNSUPPORTED, 404);
        }
        throw error;
      }
    };
    return {
      dvol: (input, signal) => call<DeribitDvolReply>('deribitIv.dvol', input, signal),
      rv: (currency, signal) => call<DeribitRvReply>('deribitIv.rv', { currency }, signal),
      bookSummary: (currency, signal) => call<DeribitBookSummaryReply>('deribitIv.bookSummary', { currency }, signal),
      instruments: (currency, signal) => call<DeribitInstrumentsReply>('deribitIv.instruments', { currency }, signal),
    };
  }
  const readOptions = {
    ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
    ...(options.host ? { host: options.host } : {}),
    ...(options.now ? { now: options.now } : {}),
    ...(options.requestTimeoutMs !== undefined ? { timeoutMs: options.requestTimeoutMs } : {}),
  };
  return {
    dvol: (input, signal) => readDeribitIvData('dvol', input, signal, readOptions) as Promise<DeribitDvolReply>,
    rv: (currency, signal) => readDeribitIvData('rv', { currency }, signal, readOptions) as Promise<DeribitRvReply>,
    bookSummary: (currency, signal) => readDeribitIvData('bookSummary', { currency }, signal, readOptions) as Promise<DeribitBookSummaryReply>,
    instruments: (currency, signal) => readDeribitIvData('instruments', { currency }, signal, readOptions) as Promise<DeribitInstrumentsReply>,
  };
}

export function createOptionsIvService(params: {
  dir?: string;
  marketClient?: MarketClient;
  options?: OptionsIvServiceOptions;
  notify?: (text: string) => boolean;
  robotName?: string | null;
  sendTest?: (text: string) => Promise<void>;
  log?: (line: string) => void;
}): OptionsIvService {
  const log = params.log ?? (line => process.stderr.write(`${line}\n`));
  const opts = params.options ?? {};
  let store: IvStore | null = null;
  let storageError: string | null = null;
  if (params.dir) {
    try {
      store = openIvStore(join(params.dir, OPTIONS_IV_DATABASE));
    } catch (error) {
      storageError = `options-iv.sqlite 无法打开，告警设置与历史暂不可保存：${error instanceof Error ? error.message.slice(0, 180) : String(error)}`;
      log(storageError);
    }
  }
  const aborter = new AbortController();
  const monitor = createOptionsIvMonitor({
    source: createDeribitSource(params.marketClient, opts),
    store,
    storageError,
    pollMs: opts.pollMs,
    staleMs: opts.staleMs,
    dailyRefreshMs: opts.dailyRefreshMs,
    instrumentsRefreshMs: opts.instrumentsRefreshMs,
    requestTimeoutMs: opts.requestTimeoutMs,
    now: opts.now,
    log,
    notify: params.notify,
    robotName: params.robotName ?? null,
    sendTest: params.sendTest,
  });

  let closed = false;
  return {
    monitor,
    views: {
      view: (currency, window) => monitor.view(currency, window),
      alerts: () => monitor.alertsView(),
      saveAlerts: body => monitor.saveAlerts(body),
      testAlert: () => monitor.testAlert(),
    },
    loop: context => monitor.loop(context, aborter.signal),
    abort: () => aborter.abort(),
    close: () => {
      if (closed) return;
      closed = true;
      aborter.abort();
      store?.close();
      store = null;
    },
  };
}
