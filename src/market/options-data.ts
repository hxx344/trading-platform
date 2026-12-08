import { MarketError, type MarketOperations } from './protocol.ts';
import { exchange, isRecord, type FetchLike } from '../live/http.ts';
import { bybitPages } from '../options/listing.ts';
import type { Row } from '../options/client.ts';
import { exactKeys } from '../contracts.ts';

export type OptionRead = 'instruments' | 'tickers' | 'ticker' | 'underlying' | 'indexKline';
export interface OptionReply { value: Row | Row[] | null; sourceAt: number | null; receivedAt: number }

const OPTION_RETRY_DELAY_MS = 400;
/** Transient Bybit retCodes eligible for one quick retry (timeout, rate limit, service restart/unavailable). */
const RETRYABLE_BYBIT_RETCODES = new Set([10000, 10006, 10016, 10018]);

async function sleepAbortable(ms: number, signal: AbortSignal): Promise<void> {
  if (ms <= 0 || signal.aborted) return;
  await new Promise<void>(resolve => {
    const timer = setTimeout(() => { signal.removeEventListener('abort', onAbort); resolve(); }, ms);
    const onAbort = () => { clearTimeout(timer); resolve(); };
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

export async function readOptionData(op: OptionRead, symbol: string | undefined, signal: AbortSignal,
  { fetchImpl = fetch, now = Date.now, timeoutMs = 10000, host = 'https://api.bybit.com', retryDelayMs = OPTION_RETRY_DELAY_MS }: { fetchImpl?: FetchLike; now?: () => number; timeoutMs?: number; host?: string; retryDelayMs?: number } = {}): Promise<OptionReply> {
  const started = now();
  let sourceAt: number | null = null;
  async function get(path: string, params: Record<string, string>) {
    const url = host + path + '?' + new URLSearchParams(params);
    const maxAttempts = op === 'indexKline' ? 1 : 2;
    let lastReason = '';
    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      let reply;
      try {
        reply = await exchange(fetchImpl, timeoutMs, { method: 'GET', url }, { signal });
      } catch (error) {
        if (attempt + 1 < maxAttempts && !signal.aborted) {
          await sleepAbortable(retryDelayMs, signal);
          if (!signal.aborted) continue;
        }
        throw error;
      }
      const body = reply.data;
      if (reply.status === 200 && isRecord(body) && body.retCode === 0 && isRecord(body.result)) {
        if (Number.isSafeInteger(body.time) && (body.time as number) > 0) sourceAt = Math.min(sourceAt ?? Infinity, body.time as number);
        return body.result;
      }
      const code = isRecord(body) && body.retCode !== undefined ? `retCode ${String(body.retCode)}` : `HTTP ${reply.status}`;
      lastReason = code;
      const retCodeNum = isRecord(body) && body.retCode !== undefined ? Number(body.retCode) : NaN;
      const retryable = reply.status >= 500
        || reply.status === 429
        || reply.status === 408
        || (reply.status === 200 && (!isRecord(body) || (body.retCode === 0 ? !isRecord(body.result) : RETRYABLE_BYBIT_RETCODES.has(retCodeNum))));
      if (attempt + 1 < maxAttempts && retryable && !signal.aborted) {
        await sleepAbortable(retryDelayMs, signal);
        if (!signal.aborted) continue;
      }
      break;
    }
    throw new MarketError(lastReason ? `Bybit 期权公开行情暂不可用（${lastReason}）` : 'Bybit 期权公开行情暂不可用');
  }
  let value: OptionReply['value'];
  if (op === 'indexKline') {
    // M50 (docs/options.md): the BTCUSDT index's last 60 UTC daily candles, newest first as Bybit lists them.
    const result = await get('/v5/market/index-price-kline', { category: 'linear', symbol: 'BTCUSDT', interval: 'D', limit: '60' });
    if (!Array.isArray(result.list) || result.list.some(row => !Array.isArray(row))) throw new MarketError('Bybit 指数日线格式无效');
    value = { symbol: 'BTCUSDT', list: result.list };
  } else if (op === 'instruments') {
    value = await bybitPages(cursor => get('/v5/market/instruments-info', { category: 'option', baseCoin: 'BTC', limit: '1000', ...(cursor ? { cursor } : {}) }), ['symbol']);
  } else {
    const params: Record<string, string> = op === 'underlying' ? { category: 'linear', symbol: 'BTCUSDT' }
      : op === 'ticker' && symbol ? { category: 'option', symbol } : { category: 'option', baseCoin: 'BTC' };
    const result = await get('/v5/market/tickers', params);
    if (!Array.isArray(result.list) || result.list.some(row => !isRecord(row))) throw new MarketError('Bybit 期权行情格式无效');
    const list: Row[] = result.list;
    value = op === 'tickers' ? list : list.find(row => row.symbol === params.symbol) ?? null;
    if (op === 'underlying' && !value) throw new MarketError('Bybit 没有返回 BTCUSDT 报价');
  }
  // Take the beginning of the uncached read, so transport, paging and IPC can only age a snapshot.
  return { value, sourceAt, receivedAt: started };
}

export function createOptionData(): MarketOperations {
  return {
    async call(op, input, signal) {
      if (!['options.instruments', 'options.tickers', 'options.ticker', 'options.underlying', 'options.indexKline'].includes(op)) throw new MarketError('未知期权行情操作', 404);
      const kind = op.slice('options.'.length) as OptionRead;
      const { symbol } = exactKeys(input, kind === 'ticker' ? ['symbol'] : []);
      if (kind === 'ticker' && (typeof symbol !== 'string' || !/^BTC-\d{1,2}[A-Z]{3}\d{2}-\d+(?:\.\d+)?-[CP](?:-USDT|-USDC)?$/.test(symbol) || symbol.length > 80)) throw new MarketError('期权合约无效', 400);
      return readOptionData(kind, typeof symbol === 'string' ? symbol : undefined, signal);
    },
  };
}
