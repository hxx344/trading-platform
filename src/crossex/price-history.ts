import { anySignal } from '../any-signal.mjs';
import { untilAborted } from '../until-aborted.ts';
import { createHistoryRequestSpacing } from '../vendor/perpetual-request-spacing.ts';
import { readJsonResponse } from '../vendor/response.mjs';
import { priceContract, tradeCloses, USDC_SPOT, verifyPriceMarket, type PriceMarket, type PriceRequest, type PriceSource } from './price-history-source.ts';
import { historyIdentity } from './price-identity.ts';
import { PRICE_WINDOWS, priceStepMs, type PriceChart, type PriceLeg, type PriceWindow } from './price-window.ts';
import type { LegSpec, PairConfig } from './types.ts';

type Range = Pick<PriceChart, 'from' | 'to' | 'intervalMs' | 'at'>;
type Series = { from: number; to: number; fetchedAt: number; points: Map<number, number> };
type Flight = { controller: AbortController; done: Promise<void>; users: number };
type Entry = {
  market?: PriceMarket; checkedAt: number; series: Map<number, Series>; flight?: Flight;
  retryAt: number; failures: number; error?: string;
};
const MAX_CONTRACTS = 48, MAX_ACTIVE = 6, MAX_WAITERS = 32, CHECK_TTL = 45_000;
const BUSY = '历史行情请求繁忙，请稍后重试';
const UNSUPPORTED = '暂不支持该合约，无法确认原生市场或上市信息';
class HistoryError extends Error {}

// 同一合约的不同窗口串行更新。最后一个等待读取的页面离开时，中止正在进行的公开请求。
function wait(flight: Flight, signal?: AbortSignal) {
  return new Promise<void>((resolve, reject) => {
    flight.users++;
    const abort = () => {
      if (!--flight.users) flight.controller.abort();
      reject(signal!.reason);
    };
    signal?.addEventListener('abort', abort, { once: true });
    flight.done.then(() => {
      if (signal?.aborted) return;
      signal?.removeEventListener('abort', abort);
      flight.users--;
      resolve();
    });
  });
}

function startOf(market: PriceMarket, { from, intervalMs }: Range) {
  return market.listedAt === null ? from : Math.max(from, Math.ceil(market.listedAt / intervalMs) * intervalMs);
}

function covered(entry: Entry, range: Range) {
  const { at, intervalMs, to } = range;
  if (!entry.market || entry.checkedAt < to || entry.checkedAt > at || at - entry.checkedAt >= CHECK_TTL) return false;
  const series = entry.series.get(intervalMs);
  return series && series.from <= startOf(entry.market, range) && series.to === to
    && (series.points.has(to) || at - series.fetchedAt < 15_000);
}

async function extend(market: PriceMarket, old: Series | undefined, range: Range, request: PriceRequest): Promise<Series> {
  const { to, intervalMs: step, at } = range;
  const from = Math.min(startOf(market, range), to);
  // 同步长的 15 分、1 小时和 4 小时共用已扫描区间。仅补左右缺段和迟到的最后一根。
  if (!old || old.to < from || old.to > to || old.fetchedAt > at) {
    return { from, to, fetchedAt: at, points: await tradeCloses(market, request, step, from, to) };
  }
  const limit = to - (step === 60_000 ? 240 : 720) * step;
  const points = new Map([...old.points].filter(([time]) => time > limit));
  const tail = Math.max(from, old.points.has(old.to) ? old.to : old.to - step);
  for (const [time, price] of await tradeCloses(market, request, step, tail, to)) points.set(time, price);
  for (const [time, price] of await tradeCloses(market, request, step, from, old.from)) points.set(time, price);
  return { from: Math.max(limit, Math.min(from, old.from)), to, fetchedAt: at, points };
}

export function createPriceHistory(fetchImpl: typeof fetch = fetch, clock: () => number = Date.now) {
  const entries = new Map<string, Entry>();
  const hostRetry = new Map<string, number>();
  const space = createHistoryRequestSpacing(150);
  let active = 0;

  async function refresh(entry: Entry, contract: PriceSource, range: Range, stop: AbortSignal) {
    const { at, intervalMs, to } = range;
    const signal = anySignal([stop], 8_000);
    let checking = true;
    const request: PriceRequest = async (url, body) => {
      const host = new URL(url).host;
      await space(url, signal);
      signal.throwIfAborted();
      if ((hostRetry.get(host) ?? 0) > clock()) throw new HistoryError('交易所限流，请稍后重试');
      const res = await untilAborted(fetchImpl(url, {
        signal, redirect: 'error', credentials: 'omit', cache: 'no-store',
        ...(host === 'api.gateio.ws' ? { headers: { 'X-Gate-Size-Decimal': '1' } } : {}),
        ...(body ? { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) } : {}),
      }), signal).catch(() => { throw new HistoryError('交易所历史行情请求失败'); });
      signal.throwIfAborted();
      const age = Number(res.headers.get('age') ?? 0) * 1000;
      const date = Date.parse(res.headers.get('date') ?? '');
      const issuedAt = Math.min(Number.isFinite(date) ? date + 999 : Infinity, clock() - age);
      if (!res.ok || !Number.isFinite(age) || age < 0 || issuedAt < to || (checking && issuedAt < at - CHECK_TTL)) {
        void res.body?.cancel().catch(() => {});
        if (res.status === 429 || res.status === 418) {
          const retry = res.headers.get('retry-after') ?? '';
          const delay = /^\d+$/.test(retry) ? Number(retry) * 1000 : Date.parse(retry) - clock();
          const retryAt = clock() + Math.min(3_600_000, Math.max(30_000, delay || 0));
          hostRetry.set(host, Math.max(hostRetry.get(host) ?? 0, retryAt));
          throw new HistoryError('交易所限流，请稍后重试');
        }
        throw new HistoryError(res.ok ? '交易所历史行情响应已过期' : '交易所历史行情请求失败');
      }
      const data = await readJsonResponse(res, { signal, maxBytes: (checking ? 8 : 1) * 1024 * 1024 });
      signal.throwIfAborted();
      return data;
    };
    try {
      let market = entry.market;
      if (!market || entry.checkedAt < to || entry.checkedAt > at || at - entry.checkedAt >= CHECK_TTL) {
        market = await verifyPriceMarket(contract, request, at);
        signal.throwIfAborted();
        if (!entry.market || entry.market.native !== market.native || entry.market.listedAt !== market.listedAt
          || entry.market.marketId !== market.marketId || entry.checkedAt > at) entry.series.clear();
        entry.market = market;
        entry.checkedAt = at;
      }
      checking = false;
      const next = await extend(market, entry.series.get(intervalMs), range, request);
      signal.throwIfAborted();
      entry.series.set(intervalMs, next);
      entry.retryAt = entry.failures = 0;
      entry.error = undefined;
    } catch (error) {
      if (stop.aborted) return;
      if (checking) {
        entry.market = undefined;
        entry.series.clear();
      }
      entry.error = signal.aborted ? '读取历史行情超时' : error instanceof HistoryError ? error.message
        : checking ? (contract === USDC_SPOT ? '无法核实 USDC/USDT 现货市场' : UNSUPPORTED) : '交易所历史成交记录无效或不可用';
      entry.retryAt = clock() + Math.min(60_000, 5000 * 2 ** Math.min(4, entry.failures++));
    }
  }

  async function leg(spec: LegSpec | typeof USDC_SPOT, range: Range, signal?: AbortSignal): Promise<PriceLeg> {
    const { symbol } = spec;
    const failed = (error: string): PriceLeg => ({ symbol, points: [], error });
    const contract = spec.venue === 'BINANCE_SPOT' ? USDC_SPOT : priceContract(spec);
    if (!contract) return failed(UNSUPPORTED);
    let entry = entries.get(symbol);
    if (entry) entries.delete(symbol);
    else {
      if (active >= MAX_ACTIVE) return failed(BUSY);
      if (entries.size === MAX_CONTRACTS) {
        for (const [key, value] of entries) if (!value.flight) { entries.delete(key); break; }
      }
      entry = { checkedAt: 0, series: new Map(), retryAt: 0, failures: 0 };
    }
    entries.set(symbol, entry);
    // 最多等一个同合约的既有窗口，再启动本次增量，避免轮询堆积。
    for (let attempt = 0; attempt < 2; attempt++) {
      signal?.throwIfAborted();
      if (entry.error && clock() < entry.retryAt) return failed(entry.error);
      if (covered(entry, range)) break;
      let flight = entry.flight;
      if (!flight || flight.controller.signal.aborted) {
        if (active >= MAX_ACTIVE) return failed(BUSY);
        const controller = new AbortController();
        active++;
        const done = refresh(entry, contract, range, controller.signal).finally(() => {
          active--;
          if (entry.flight?.controller === controller) entry.flight = undefined;
        });
        flight = entry.flight = { controller, done, users: 0 };
      }
      if (flight.users >= MAX_WAITERS) return failed(BUSY);
      await wait(flight, signal);
    }
    signal?.throwIfAborted();
    if (!covered(entry, range)) return failed(entry.error ?? BUSY);
    const points = [...entry.series.get(range.intervalMs)!.points]
      .filter(([time]) => time > range.from && time <= range.to).sort(([a], [b]) => a - b)
      .map(([time, close]) => ({ time, close }));
    return points.length ? { symbol, points } : failed('该时段暂无已收盘的成交记录');
  }

  return {
    async read(pair: PairConfig, minutes: PriceWindow, signal?: AbortSignal): Promise<PriceChart> {
      signal?.throwIfAborted();
      const at = clock();
      if (!PRICE_WINDOWS.includes(minutes) || !Number.isSafeInteger(at) || at < 1e12) throw new Error('历史行情时间范围无效');
      const intervalMs = priceStepMs(minutes);
      const to = Math.floor(at / intervalMs) * intervalMs;
      const range = { at, intervalMs, from: to - minutes * 60_000, to };
      const [a, b, fx] = await Promise.all([
        leg(pair.legA, range, signal), leg(pair.legB, range, signal),
        historyIdentity(pair)?.fxSide ? leg(USDC_SPOT, range, signal) : undefined,
      ]);
      signal?.throwIfAborted();
      return { minutes, ...range, a, b, ...(fx && { fx }) };
    },
  };
}
