// ADL 触发侧的公开数据：各腿合约对应的保险基金池、同池持仓与主要合约的压力。只读展示，不参与核仓、下单和 ADL 保护。
import { setTimeout as sleep } from 'node:timers/promises';
import { anySignal } from '../any-signal.mjs';
import { readJsonResponse } from '../vendor/response.mjs';
import { bybitNative } from './market.ts';
import { parseSymbolInfo, type ParsedSymbol } from './pair.ts';
import type { AdlPool, AdlPoolContract } from './types.ts';

const GATE = 'https://api.gateio.ws/api/v4/futures/usdt';
const BINANCE = 'https://fapi.binance.com/fapi/v1';
const OKX = 'https://www.okx.com/api/v5/public';
const BYBIT = 'https://api.bybit.com/v5/market';
const MB = 1024 * 1024;
const MINUTE = 60_000, DAY = 24 * 60 * MINUTE;
const LIVE_TTL = 55_000, BALANCE_TTL = 5 * MINUTE;
const SCAN_RETRY = 10 * MINUTE, SCAN_EXPIRY = 2 * DAY;
const SCAN_DAYS = 5, SCAN_WORKERS = 4;
const TOP = 3;

type Row = Record<string, unknown>;
type Day = { at: number; amount: number };
type Ticker = { name: string; multiplier: number; notional: number; change: number | null };

class HttpError extends Error {
  readonly status: number;
  constructor(status: number) { super('HTTP ' + status); this.status = status; }
}

const isRow = (v: unknown): v is Row => Boolean(v) && typeof v === 'object' && !Array.isArray(v);
const list = (v: unknown): Row[] => {
  if (!Array.isArray(v) || !v.every(isRow)) throw new Error('格式无效');
  return v;
};
const first = (v: unknown): Row => {
  const [row] = list(v);
  if (!row) throw new Error('没有数据');
  return row;
};
function finite(v: unknown): number {
  const n = typeof v === 'number' ? v : typeof v === 'string' && v.trim() ? Number(v) : NaN;
  if (!Number.isFinite(n)) throw new Error('数值无效');
  return n;
}
function amount(v: unknown): number {
  const n = finite(v);
  if (n < 0) throw new Error('数值无效');
  return n;
}
const orNull = async <T>(value: Promise<T>): Promise<T | null> => value.catch(() => null);

export function parseGateHistory(raw: unknown): Day[] {
  const days = list(raw).map(r => ({ at: amount(r.t) * 1000, amount: finite(r.b) })).sort((a, b) => b.at - a.at);
  if (!days.length) throw new Error('没有数据');
  return days;
}

// Gate 不公布分组。各池余额每天独立变动，连续多天逐日完全相等才当作同一个池。
// 任一天不等即为不同池，天数不足或余额全为零时无法判断，返回 null。
export function samePool(target: Day[], other: Day[]): boolean | null {
  const byDay = new Map(target.map(d => [d.at, d.amount]));
  const common = other.filter(d => byDay.has(d.at));
  if (common.some(d => byDay.get(d.at) !== d.amount)) return false;
  return common.length >= 3 && common.some(d => d.amount !== 0) ? true : null;
}

export function parseGateTickers(raw: unknown): { rows: Map<string, Ticker>; skipped: string[] } {
  const rows = new Map<string, Ticker>(), skipped: string[] = [];
  for (const row of list(raw)) {
    if (typeof row.contract !== 'string') continue;
    try {
      const multiplier = amount(row.quanto_multiplier);
      const change = typeof row.change_percentage === 'number' ? row.change_percentage : Number(row.change_percentage || NaN);
      rows.set(row.contract, {
        name: row.contract, multiplier, change: Number.isFinite(change) ? change : null,
        // total_size 把多空两边都计入，是合约接口 position_size 的两倍。
        notional: amount(row.total_size) / 2 * multiplier * amount(row.mark_price),
      });
    } catch { skipped.push(row.contract); }
  }
  if (!rows.size) throw new Error('没有数据');
  return { rows, skipped };
}

export function parseGateLiquidations(raw: unknown): { long: number; short: number } {
  return list(raw).reduce<{ long: number; short: number }>((sum, r) => ({
    long: sum.long + amount(r.long_liq_usd), short: sum.short + amount(r.short_liq_usd),
  }), { long: 0, short: 0 });
}

export function parseGateDepth(raw: unknown, multiplier: number) {
  if (!isRow(raw)) throw new Error('格式无效');
  const side = (value: unknown) => {
    const levels = list(value).map(r => ({ price: amount(r.p), size: amount(r.s) }));
    const best = levels[0]?.price;
    if (!best) throw new Error('盘口为空');
    const within = levels.filter(l => Math.abs(l.price - best) <= best * 0.01);
    return {
      usd: within.reduce((sum, l) => sum + l.price * l.size * multiplier, 0),
      capped: within.length === levels.length,
    };
  };
  const bid = side(raw.bids), ask = side(raw.asks);
  return { bid: bid.usd, ask: ask.usd, capped: bid.capped || ask.capped };
}

export interface AdlPoolsOptions {
  fetchImpl?: typeof fetch;
  now?: () => number;
  /** 核对分组时相邻两次请求的间隔，避免占用同一出口 IP 的行情额度。 */
  paceMs?: number;
}

export function createAdlPools({ fetchImpl = fetch, now = Date.now, paceMs = 100 }: AdlPoolsOptions = {}) {
  const stop = new AbortController();
  const cache = new Map<string, { at: number; value: unknown }>();
  const pending = new Map<string, Promise<unknown>>();
  let scan: { at: number; days: Map<string, Day[]> } | null = null;
  let scanning = false, scanFailedAt: number | null = null;

  async function getJson(url: string, maxBytes = MB): Promise<unknown> {
    const signal = anySignal([stop.signal], 8000);
    const headers: Record<string, string> = {
      Accept: 'application/json',
      ...(url.startsWith(GATE) ? { 'X-Gate-Size-Decimal': '1' } : {}),
    };
    const res = await fetchImpl(url, { redirect: 'error', cache: 'no-store', signal, headers });
    if (!res.ok) {
      void res.body?.cancel().catch(() => {});
      throw new HttpError(res.status);
    }
    return readJsonResponse(res, { maxBytes, signal });
  }

  function load<T>(url: string, ttl: number, parse: (raw: unknown) => T, maxBytes?: number): Promise<T> {
    const hit = cache.get(url);
    if (hit && now() >= hit.at && now() - hit.at < ttl) return Promise.resolve(hit.value as T);
    const running = pending.get(url);
    if (running) return running as Promise<T>;
    const next = getJson(url, maxBytes).then(raw => {
      const value = parse(raw);
      cache.delete(url);
      cache.set(url, { at: now(), value });
      if (cache.size > 200) cache.delete(cache.keys().next().value!);
      return value;
    }).finally(() => { pending.delete(url); });
    pending.set(url, next);
    return next;
  }

  const gateHistory = (contract: string) => load(`${GATE}/insurance/${encodeURIComponent(contract)}`, BALANCE_TTL, parseGateHistory);

  async function runScan(names: string[]) {
    const days = new Map<string, Day[]>();
    let slot = 0;
    async function pass(queue: string[]) {
      const failed: string[] = [];
      let index = 0;
      await Promise.all(Array.from({ length: SCAN_WORKERS }, async () => {
        while (index < queue.length) {
          const name = queue[index++];
          const wait = Math.max(0, slot - now());
          slot = Math.max(slot, now()) + paceMs;
          if (wait) await sleep(wait, undefined, { signal: stop.signal, ref: false });
          try {
            days.set(name, parseGateHistory(await getJson(`${GATE}/insurance/${encodeURIComponent(name)}`)).slice(0, SCAN_DAYS));
          } catch (error) {
            if (stop.signal.aborted || (error instanceof HttpError && (error.status === 429 || error.status === 403))) {
              index = queue.length;
              throw error;
            }
            failed.push(name);
          }
        }
      }));
      return failed;
    }
    const failed = await pass(names);
    if (failed.length > names.length * 0.1) throw new Error('核对失败过多');
    if (failed.length) await pass(failed);
    scan = { at: now(), days };
  }

  function ensureScan(names: string[]) {
    if (scanning || stop.signal.aborted) return;
    if (scan && now() - scan.at < DAY) return;
    if (scanFailedAt !== null && now() - scanFailedAt < SCAN_RETRY) return;
    scanning = true;
    void runScan(names).then(() => { scanFailedAt = null; }, () => { scanFailedAt = now(); }).finally(() => { scanning = false; });
  }

  async function contractPressure(ticker: Ticker): Promise<AdlPoolContract> {
    const name = encodeURIComponent(ticker.name);
    const [liquidated, depth] = await Promise.all([
      orNull(load(`${GATE}/contract_stats?contract=${name}&interval=1h&limit=24`, LIVE_TTL, parseGateLiquidations)),
      orNull(load(`${GATE}/order_book?contract=${name}&limit=300`, LIVE_TTL, raw => parseGateDepth(raw, ticker.multiplier))),
    ]);
    return { contract: ticker.name, notional: ticker.notional, change24h: ticker.change, liquidated24h: liquidated, depth1pct: depth };
  }

  async function gate(info: ParsedSymbol): Promise<Partial<AdlPool>> {
    const contract = `${info.base}_${info.quote}`;
    const [history, tickers] = await Promise.all([
      orNull(gateHistory(contract)),
      orNull(load(`${GATE}/tickers`, LIVE_TTL, parseGateTickers, 4 * MB)),
    ]);
    const own = tickers?.rows.get(contract);
    if (tickers) ensureScan([...tickers.rows.keys(), ...tickers.skipped]);
    const ready = scan && now() - scan.at < SCAN_EXPIRY ? scan : null;
    const same = (name: string) => name === contract || samePool(history ?? [], ready?.days.get(name) ?? []);
    const members = history && tickers && ready
      ? [...tickers.rows.values()].filter(t => same(t.name))
        .sort((a, b) => b.notional - a.notional)
      : null;
    const watched = members ? members.slice(0, TOP) : [];
    if (own && !watched.includes(own)) watched.push(own);
    const latest = history?.[0], past = latest && history?.find(d => d.at <= latest.at - 7 * DAY);
    return {
      balance: latest ? {
        amount: latest.amount, currency: 'USDT', at: latest.at, stale: now() - latest.at > 1.5 * DAY,
        ...(past ? { past } : {}),
      } : null,
      contractNotional: own?.notional ?? null,
      grouping: ready ? 'ready' : scanning ? 'scanning' : 'failed',
      ...(members && tickers && ready ? {
        group: {
          count: members.length, notional: members.reduce((sum, t) => sum + t.notional, 0),
          // 持仓数据无效的合约，只有确认属于其他池时才不影响本池合计。
          unchecked: [...tickers.rows.keys()].filter(name => same(name) === null).length
            + tickers.skipped.filter(name => same(name) !== false).length,
          checkedAt: ready.at,
        },
      } : {}),
      contracts: await Promise.all(watched.map(contractPressure)),
    };
  }

  async function binance(info: ParsedSymbol): Promise<Partial<AdlPool>> {
    const native = encodeURIComponent(info.base + info.quote);
    const [pool, notional, rating] = await Promise.all([
      orNull(load(`${BINANCE}/insuranceBalance?symbol=${native}`, BALANCE_TTL, raw => {
        // 按合约查询返回对象，不带合约时才是数组。
        if (!isRow(raw) || !Array.isArray(raw.symbols) || !raw.symbols.includes(info.base + info.quote)) throw new Error('格式无效');
        const asset = list(raw.assets).find(a => a.asset === info.quote);
        if (!asset) throw new Error('没有数据');
        return { amount: finite(asset.marginBalance), at: amount(asset.updateTime), count: raw.symbols.length };
      })),
      orNull(Promise.all([
        load(`${BINANCE}/openInterest?symbol=${native}`, LIVE_TTL, raw => amount((raw as Row).openInterest)),
        load(`${BINANCE}/premiumIndex?symbol=${native}`, LIVE_TTL, raw => amount((raw as Row).markPrice)),
      ]).then(([size, mark]) => size * mark)),
      orNull(load(`${BINANCE}/symbolAdlRisk?symbol=${native}`, LIVE_TTL, raw => {
        if (!isRow(raw) || typeof raw.adlRisk !== 'string' || !/^[A-Za-z_]{1,20}$/.test(raw.adlRisk)) throw new Error('格式无效');
        return { level: raw.adlRisk.toUpperCase(), at: amount(raw.updateTime) };
      })),
    ]);
    return {
      balance: pool && { amount: pool.amount, currency: info.quote, at: pool.at, stale: now() - pool.at > 1.5 * DAY },
      contractNotional: notional, ...(pool ? { sharedBy: pool.count } : {}), ...(rating ? { rating } : {}),
    };
  }

  async function okx(info: ParsedSymbol): Promise<Partial<AdlPool>> {
    const family = encodeURIComponent(`${info.base}-${info.quote}`);
    const data = (raw: unknown) => {
      if (!isRow(raw) || raw.code !== '0') throw new Error('格式无效');
      return first(raw.data);
    };
    const [fund, notional] = await Promise.all([
      orNull(load(`${OKX}/insurance-fund?instType=SWAP&instFamily=${family}&limit=100`, BALANCE_TTL, raw => {
        const days = list(data(raw).details).filter(d => d.ccy === info.quote)
          .map(d => ({ at: amount(d.ts), amount: finite(d.balance) })).sort((a, b) => b.at - a.at);
        if (!days.length) throw new Error('没有数据');
        return days;
      })),
      orNull(load(`${OKX}/open-interest?instType=SWAP&instId=${family}-SWAP`, LIVE_TTL, raw => amount(data(raw).oiUsd))),
    ]);
    const past = fund?.find(d => d.at <= fund[0].at - 7 * DAY);
    return {
      // OKX 只在余额变动时追加记录，时间较早不代表读取过期。
      balance: fund && { ...fund[0], currency: info.quote, stale: false, ...(past ? { past } : {}) },
      contractNotional: notional,
    };
  }

  async function bybit(info: ParsedSymbol): Promise<Partial<AdlPool>> {
    const native = bybitNative(info.base, info.quote), query = encodeURIComponent(native);
    const result = (raw: unknown) => {
      if (!isRow(raw) || raw.retCode !== 0 || !isRow(raw.result)) throw new Error('格式无效');
      const row = first(raw.result.list);
      if (row.symbol !== native) throw new Error('合约不符');
      return { row, result: raw.result };
    };
    const [alert, notional] = await Promise.all([
      orNull(load(`${BYBIT}/adlAlert?symbol=${query}`, LIVE_TTL, raw => {
        const { row, result: body } = result(raw);
        return {
          amount: finite(row.balance), currency: String(row.coin),
          drawdown: { ratio: finite(row.pnlRatio), trigger: finite(row.insurancePnlRatio), at: amount(body.updatedTime) },
        };
      })),
      orNull(load(`${BYBIT}/tickers?category=linear&symbol=${query}`, LIVE_TTL, raw => amount(result(raw).row.openInterestValue))),
    ]);
    return {
      balance: alert && { amount: alert.amount, currency: alert.currency, at: null, stale: false },
      contractNotional: notional, ...(alert ? { drawdown: alert.drawdown } : {}),
    };
  }

  async function pool(symbol: string): Promise<AdlPool> {
    const info = parseSymbolInfo(symbol);
    const usdt = info?.quote === 'USDT', stable = usdt || info?.quote === 'USDC';
    const reader = !info ? null
      : info.venue === 'GATE' && usdt ? gate
        : info.venue === 'BINANCE' && stable ? binance
          : info.venue === 'OKX' && usdt ? okx
            : info.venue === 'BYBIT' && stable ? bybit : null;
    const base: AdlPool = { symbol, supported: Boolean(reader), balance: null, contractNotional: null };
    return reader && info ? { ...base, ...await reader(info) } : base;
  }

  return {
    async read(symbols: string[]) { return { at: now(), pools: await Promise.all(symbols.map(pool)) }; },
    stop() { stop.abort(); },
  };
}

export type AdlPools = ReturnType<typeof createAdlPools>;
