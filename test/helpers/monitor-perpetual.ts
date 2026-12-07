// Shared fixtures for monitor-perpetual-{funding,metrics,price}.test.ts.
import assert from 'node:assert/strict';
import { PerpetualInspectionError, type PerpetualOptions } from '../../src/monitor/perpetual.ts';
import type { PerpetualUpdate } from '../../src/vendor/perpetual-stream.mjs';
import { parseServiceConfig } from '../../src/service/config.ts';
import { closeMonitor, monitorViews, openMonitor, settleMonitor } from '../../src/service/monitor.ts';
import { createExecutorServer } from '../executor-http-fixture.ts';
import { createHarness } from '../harness.ts';
import { closeServer, listenServer, loginCookie } from './http-server.ts';
import { makeTempDir, removeTempDir } from './temp-dir.ts';

export const HOUR = 3_600_000;
export const BTC_PAIR = { base: 'BTC', longKey: 'binance:BTCUSDT', shortKey: 'bybit:BTCUSDT' };
export const BTC_PAIRS = { pairs: [BTC_PAIR] };

export const sleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));
export async function until(check: () => boolean | Promise<boolean>, what: string, maxAttempts = 1500): Promise<void> {
  for (let i = 0; i < maxAttempts; i++) { if (await check()) return; await sleep(4); }
  assert.fail(`等待超时：${what}`);
}

export const jsonResponse = (value: unknown) => new Response(JSON.stringify(value), { status: 200, headers: { 'content-type': 'application/json' } });
export const offlineFetch = async (): Promise<Response> => { throw new Error('offline'); };
export const hangFetch = (_url: unknown, init?: { signal?: AbortSignal }) => new Promise<never>((_, reject) => {
  init?.signal?.addEventListener('abort', () => reject(init.signal!.reason));
});

export async function expectInspectionRefused(promise: Promise<unknown>): Promise<[number, string]> {
  try { await promise; } catch (error) { assert.ok(error instanceof PerpetualInspectionError); return [error.status, error.message]; }
  assert.fail('应当拒绝');
}

export class FakePerpetualSocket {
  readyState = 0;
  binaryType = 'blob';
  readonly listeners = new Map<string, ((event: { data: unknown }) => void)[]>();
  constructor(url: string) {
    setTimeout(() => {
      this.readyState = 1;
      this.emit('open');
      const exchange = url.includes('binance') ? 'binance' : 'bybit', mid = exchange === 'binance' ? 100.5 : 102.5;
      this.emit('message', JSON.stringify({ updates: [{ exchange, symbol: 'BTCUSDT', base: 'BTC', quoteCurrency: 'USDT', bid: mid - 0.5, ask: mid + 0.5, mark: mid, fundingRate: 0.0001, fundingIntervalHours: 8 }] }));
    }, 0);
  }
  addEventListener(type: string, listener: (event: { data: unknown }) => void): void { this.listeners.set(type, [...this.listeners.get(type) ?? [], listener]); }
  emit(type: string, data?: unknown): void { for (const listener of this.listeners.get(type) ?? []) listener({ data }); }
  send(): void { /* Subscriptions are not checked here. */ }
  close(): void { this.readyState = 3; }
}

export const createMetricsFetch = (requests?: string[]) => async (url: string) => {
  requests?.push(url);
  const now = Date.now();
  if (url.startsWith('https://fapi.binance.com/fapi/v1/ticker/24hr')) return jsonResponse([{ symbol: 'BTCUSDT', quoteVolume: '1234567', closeTime: now }]);
  if (url.startsWith('https://fapi.binance.com/futures/data/openInterestHist')) return jsonResponse([{ symbol: 'BTCUSDT', sumOpenInterestValue: '890000', timestamp: now }]);
  if (url.startsWith('https://api.bybit.com/v5/market/tickers')) return jsonResponse({ retCode: 0, time: now, result: { list: [{ symbol: 'BTCUSDT', turnover24h: '765432', singleOpenInterestValue: '345678' }] } });
  throw new Error('offline');
};

export function createPerpetualOptions(overrides: Partial<PerpetualOptions> = {}): PerpetualOptions {
  return {
    exchanges: [{ id: 'binance', name: 'Binance', kind: 'cex' }, { id: 'bybit', name: 'Bybit', kind: 'cex' }],
    discover: async exchange => [{ id: `${exchange}:BTCUSDT`, exchange, symbol: 'BTCUSDT', base: 'BTC', quoteCurrency: 'USDT', multiplier: 1, delisting: false, delistingAt: null }],
    subscriptions: (exchange, markets) => [{ url: `wss://${exchange}.test/ws`, markets, subscribe: [], sendIntervalMs: 1 }],
    parse: ((_exchange: string, payload: unknown) => (payload as { updates?: PerpetualUpdate[] }).updates ?? []) as PerpetualOptions['parse'],
    control: (() => null) as PerpetualOptions['control'],
    WebSocketImpl: FakePerpetualSocket, fetchImpl: offlineFetch,
    retryMs: 20, observationIntervalMs: 5, broadcastIntervalMs: 15, log: () => undefined,
    ...overrides,
  };
}

export interface PerpetualHttpPairContext {
  runtime: ReturnType<typeof openMonitor>;
  urls: [string, string];
  cookies: [string, string];
  call(index: number, route: string, payload?: unknown, marker?: boolean): Promise<{ status: number; body: Record<string, any> }>;
}

export async function withPerpetualHttpPair(
  prefix: string,
  perpetualOptions: PerpetualOptions,
  run: (ctx: PerpetualHttpPairContext) => Promise<void>,
  extra?: { log?: (line: string) => void; env?: NodeJS.ProcessEnv },
): Promise<void> {
  const dir = makeTempDir(prefix), bareDir = makeTempDir(`${prefix}bare-`);
  const config = parseServiceConfig({ secretsFile: '/etc/tp/secrets.json', monitor: { hynix: {}, perpetual: {} } }).monitor!;
  const runtime = openMonitor(config, dir, { fetchImpl: offlineFetch, log: extra?.log ?? (() => undefined), perpetualOptions, ...(extra?.env ? { env: extra.env } : {}) });
  const bare = openMonitor(parseServiceConfig({ secretsFile: '/etc/tp/secrets.json', monitor: { hynix: {} } }).monitor!, bareDir, { fetchImpl: offlineFetch, log: () => undefined, ...(extra?.env ? { env: extra.env } : {}) });
  const h = createHarness();
  const token = 'perpetual-token-0001';
  const servers = [runtime, bare].map(item => createExecutorServer({ executor: h.ex, accessToken: token, views: { monitor: monitorViews(item) } }));
  try {
    const started = await Promise.all(servers.map(listenServer));
    const urls: [string, string] = [started[0]!.base, started[1]!.base];
    const cookies: [string, string] = [await loginCookie(urls[0], token), await loginCookie(urls[1], token)];
    const call: PerpetualHttpPairContext['call'] = async (index, route, payload, marker = true) => {
      const response = await fetch(`${urls[index]}/api/monitor/perpetual/${route}`, payload === undefined
        ? { headers: { cookie: cookies[index]! } }
        : { method: 'POST', headers: { cookie: cookies[index]!, ...(marker ? { 'x-pa-executor': '1' } : {}), 'content-type': 'application/json' }, body: JSON.stringify(payload) });
      return { status: response.status, body: await response.json() as Record<string, any> };
    };
    await run({ runtime, urls, cookies, call });
  } finally {
    runtime.perpetual?.stop();
    await Promise.all(servers.map(closeServer));
    await settleMonitor(runtime);
    closeMonitor(runtime);
    closeMonitor(bare);
    h.dispose();
    removeTempDir(dir);
    removeTempDir(bareDir);
  }
}
