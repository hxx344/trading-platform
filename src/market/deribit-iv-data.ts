// Public Deribit REST reader for BTC / ETH volatility monitoring (docs/options.md).
// Runs in the market process (or directly in single-process / test runs). Keep free of src/options/* imports.
import { ContractError, exactKeys } from '../contracts.ts';
import { exchange, isRecord, type FetchLike } from '../live/http.ts';
import { MarketError, type MarketOperations } from './protocol.ts';

export const DERIBIT_HOST = 'https://www.deribit.com';
export const DERIBIT_CURRENCIES = ['BTC', 'ETH'] as const;
export type DeribitCurrency = (typeof DERIBIT_CURRENCIES)[number];
export type DeribitDvolResolution = '3600' | '1D';
export type DeribitIvOp = 'dvol' | 'rv' | 'bookSummary' | 'instruments';

const MAX_CHAIN_BYTES = 4 * 1024 * 1024;
const MAX_DVOL_PAGES = 5;
const MAX_DAY_SPAN_MS = 400 * 86_400_000;
const MAX_HOUR_SPAN_MS = 60 * 86_400_000;

export interface DeribitDvolCandle {
  time: number;
  open: number;
  high: number;
  low: number;
  close: number;
}

export interface DeribitRvPoint {
  time: number;
  value: number;
}

export interface DeribitBookSummaryRow {
  instrumentName: string;
  markIv: number | null;
  bidPrice: number | null;
  askPrice: number | null;
  midPrice: number | null;
  markPrice: number | null;
  underlyingPrice: number | null;
  underlyingIndex: string | null;
  openInterest: number | null;
  volume: number | null;
  volumeUsd: number | null;
  creationTimestamp: number | null;
}

export interface DeribitInstrumentRow {
  instrumentName: string;
  strike: number;
  optionType: 'call' | 'put';
  expirationTimestamp: number;
  isActive: boolean;
  tickSize: number | null;
  minTradeAmount: number | null;
}

export interface DeribitDvolReply {
  currency: DeribitCurrency;
  resolution: DeribitDvolResolution;
  candles: DeribitDvolCandle[];
  complete: boolean;
  sourceAt: number | null;
  receivedAt: number;
}

export interface DeribitRvReply {
  currency: DeribitCurrency;
  points: DeribitRvPoint[];
  sourceAt: number | null;
  receivedAt: number;
}

export interface DeribitBookSummaryReply {
  currency: DeribitCurrency;
  rows: DeribitBookSummaryRow[];
  sourceAt: number | null;
  receivedAt: number;
}

export interface DeribitInstrumentsReply {
  currency: DeribitCurrency;
  rows: DeribitInstrumentRow[];
  sourceAt: number | null;
  receivedAt: number;
}

export type DeribitIvReply = DeribitDvolReply | DeribitRvReply | DeribitBookSummaryReply | DeribitInstrumentsReply;

export interface DeribitReadOptions {
  fetchImpl?: FetchLike;
  now?: () => number;
  timeoutMs?: number;
  host?: string;
}

const finiteNumber = (value: unknown): number | null => typeof value === 'number' && Number.isFinite(value) ? value : null;
const nonNegativeNumber = (value: unknown): number | null => typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null;
const positiveNumber = (value: unknown): number | null => typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : null;

function parseCurrency(value: unknown): DeribitCurrency {
  if (value === 'BTC' || value === 'ETH') return value;
  throw new MarketError('Deribit 币种须为 BTC 或 ETH', 400);
}

function parseDvolInput(input: unknown): { currency: DeribitCurrency; startMs: number; endMs: number; resolution: DeribitDvolResolution } {
  let raw: Record<string, unknown>;
  try { raw = exactKeys(input, ['currency', 'startMs', 'endMs', 'resolution']); }
  catch (error) { throw new MarketError(error instanceof ContractError ? error.message : 'Deribit DVOL 参数无效', 400); }
  const currency = parseCurrency(raw.currency);
  const resolution = raw.resolution === '3600' || raw.resolution === '1D' ? raw.resolution : null;
  if (!resolution) throw new MarketError('Deribit DVOL 分辨率须为 3600 或 1D', 400);
  const startMs = raw.startMs, endMs = raw.endMs;
  if (typeof startMs !== 'number' || typeof endMs !== 'number' || !Number.isSafeInteger(startMs) || !Number.isSafeInteger(endMs) || startMs <= 0 || endMs <= startMs) {
    throw new MarketError('Deribit DVOL 时间范围无效', 400);
  }
  const maxSpan = resolution === '1D' ? MAX_DAY_SPAN_MS : MAX_HOUR_SPAN_MS;
  if (endMs - startMs > maxSpan) throw new MarketError('Deribit DVOL 时间跨度超出上限', 400);
  return { currency, startMs, endMs, resolution };
}

function extractUsOutMs(body: Record<string, unknown>): number | null {
  const usOut = finiteNumber(body.usOut);
  if (usOut === null || usOut <= 0) return null;
  return Math.floor(usOut / 1000);
}

async function deribitGet(
  path: string,
  params: Record<string, string>,
  signal: AbortSignal,
  { fetchImpl = fetch, timeoutMs = 10_000, host = DERIBIT_HOST, maxBytes }: DeribitReadOptions & { maxBytes?: number },
): Promise<{ result: unknown; sourceAt: number | null }> {
  const url = `${host}${path}?${new URLSearchParams(params)}`;
  let reply: { status: number; data: unknown };
  try {
    reply = await exchange(fetchImpl, timeoutMs, { method: 'GET', url, ...(maxBytes ? { maxBytes } : {}) }, { signal });
  } catch (error) {
    const detail = error instanceof Error ? error.message.slice(0, 160) : '网络错误';
    throw new MarketError(`Deribit 公开行情读取失败：${detail}`, 503);
  }
  const body = reply.data;
  if (reply.status !== 200 || !isRecord(body) || body.error !== undefined || body.result === undefined) {
    const reason = isRecord(body) && isRecord(body.error) && typeof body.error.message === 'string'
      ? body.error.message.slice(0, 120)
      : `HTTP ${reply.status}`;
    throw new MarketError(`Deribit 公开行情暂不可用（${reason}）`, 503);
  }
  return { result: body.result, sourceAt: extractUsOutMs(body) };
}

export async function readDeribitDvol(
  input: { currency: DeribitCurrency; startMs: number; endMs: number; resolution: DeribitDvolResolution },
  signal: AbortSignal,
  options: DeribitReadOptions = {},
): Promise<DeribitDvolReply> {
  const now = options.now ?? Date.now;
  // Capture the read start before the first uncached request so transport/paging can only age the snapshot (L049).
  const started = now();
  const byTime = new Map<number, DeribitDvolCandle>();
  let cursorEnd = input.endMs;
  let sourceAt: number | null = null;
  let complete = true;

  for (let page = 0; page < MAX_DVOL_PAGES; page++) {
    const reply = await deribitGet('/api/v2/public/get_volatility_index_data', {
      currency: input.currency,
      start_timestamp: String(input.startMs),
      end_timestamp: String(cursorEnd),
      resolution: input.resolution,
    }, signal, options);
    if (reply.sourceAt !== null) sourceAt = Math.min(sourceAt ?? Infinity, reply.sourceAt);
    if (!isRecord(reply.result) || !Array.isArray(reply.result.data)) {
      throw new MarketError('Deribit DVOL 返回格式无效', 503);
    }
    const rows = reply.result.data;
    for (const item of rows) {
      if (!Array.isArray(item) || item.length < 5) continue;
      const time = finiteNumber(item[0]);
      const open = nonNegativeNumber(item[1]);
      const high = nonNegativeNumber(item[2]);
      const low = nonNegativeNumber(item[3]);
      const close = nonNegativeNumber(item[4]);
      if (time === null || open === null || high === null || low === null || close === null) continue;
      if (time < input.startMs || time > input.endMs) continue;
      byTime.set(Math.trunc(time), { time: Math.trunc(time), open, high, low, close });
    }
    const next = reply.result.continuation;
    if (next === null || next === undefined) break;
    if (typeof next !== 'number' || !Number.isSafeInteger(next) || next >= cursorEnd) {
      // Stalled or non-decreasing continuation cannot prove complete coverage (L093).
      complete = false;
      break;
    }
    if (next < input.startMs) break;
    if (page === MAX_DVOL_PAGES - 1) {
      complete = false;
      break;
    }
    cursorEnd = next;
  }

  const candles = [...byTime.values()].sort((a, b) => a.time - b.time);
  const lastTime = candles.at(-1)?.time ?? null;
  return {
    currency: input.currency,
    resolution: input.resolution,
    candles,
    complete,
    sourceAt: sourceAt ?? lastTime,
    receivedAt: started,
  };
}

export async function readDeribitRv(
  currency: DeribitCurrency,
  signal: AbortSignal,
  options: DeribitReadOptions = {},
): Promise<DeribitRvReply> {
  const now = options.now ?? Date.now;
  const started = now();
  const reply = await deribitGet('/api/v2/public/get_historical_volatility', { currency }, signal, options);
  if (!Array.isArray(reply.result)) throw new MarketError('Deribit RV 返回格式无效', 503);
  const byTime = new Map<number, number>();
  for (const item of reply.result) {
    if (!Array.isArray(item) || item.length < 2) continue;
    const time = finiteNumber(item[0]);
    const value = nonNegativeNumber(item[1]);
    if (time === null || value === null) continue;
    byTime.set(Math.trunc(time), value);
  }
  const points = [...byTime.entries()].sort((a, b) => a[0] - b[0]).map(([time, value]) => ({ time, value }));
  return {
    currency,
    points,
    sourceAt: reply.sourceAt ?? points.at(-1)?.time ?? null,
    receivedAt: started,
  };
}

export async function readDeribitBookSummary(
  currency: DeribitCurrency,
  signal: AbortSignal,
  options: DeribitReadOptions = {},
): Promise<DeribitBookSummaryReply> {
  const now = options.now ?? Date.now;
  const started = now();
  const reply = await deribitGet('/api/v2/public/get_book_summary_by_currency', { currency, kind: 'option' }, signal, {
    ...options,
    maxBytes: MAX_CHAIN_BYTES,
  });
  if (!Array.isArray(reply.result)) throw new MarketError('Deribit 期权链摘要返回格式无效', 503);
  const rows: DeribitBookSummaryRow[] = [];
  let maxCreated = 0;
  for (const item of reply.result) {
    if (!isRecord(item) || typeof item.instrument_name !== 'string' || !item.instrument_name) continue;
    const creationTimestamp = positiveNumber(item.creation_timestamp);
    if (creationTimestamp !== null && creationTimestamp > maxCreated) maxCreated = creationTimestamp;
    rows.push({
      instrumentName: item.instrument_name,
      markIv: positiveNumber(item.mark_iv),
      bidPrice: nonNegativeNumber(item.bid_price),
      askPrice: nonNegativeNumber(item.ask_price),
      midPrice: nonNegativeNumber(item.mid_price),
      markPrice: nonNegativeNumber(item.mark_price),
      underlyingPrice: positiveNumber(item.underlying_price),
      underlyingIndex: typeof item.underlying_index === 'string' ? item.underlying_index : null,
      openInterest: nonNegativeNumber(item.open_interest),
      volume: nonNegativeNumber(item.volume),
      volumeUsd: nonNegativeNumber(item.volume_usd),
      creationTimestamp: creationTimestamp === null ? null : Math.trunc(creationTimestamp),
    });
  }
  return {
    currency,
    rows,
    sourceAt: reply.sourceAt ?? (maxCreated > 0 ? Math.trunc(maxCreated) : null),
    receivedAt: started,
  };
}

export async function readDeribitInstruments(
  currency: DeribitCurrency,
  signal: AbortSignal,
  options: DeribitReadOptions = {},
): Promise<DeribitInstrumentsReply> {
  const now = options.now ?? Date.now;
  const started = now();
  const reply = await deribitGet('/api/v2/public/get_instruments', { currency, kind: 'option', expired: 'false' }, signal, {
    ...options,
    maxBytes: MAX_CHAIN_BYTES,
  });
  if (!Array.isArray(reply.result)) throw new MarketError('Deribit 期权合约目录返回格式无效', 503);
  const rows: DeribitInstrumentRow[] = [];
  for (const item of reply.result) {
    if (!isRecord(item) || typeof item.instrument_name !== 'string' || !item.instrument_name) continue;
    const strike = positiveNumber(item.strike);
    const expirationTimestamp = positiveNumber(item.expiration_timestamp);
    const optionType = item.option_type === 'call' || item.option_type === 'put' ? item.option_type : null;
    if (strike === null || expirationTimestamp === null || !optionType) continue;
    rows.push({
      instrumentName: item.instrument_name,
      strike,
      optionType,
      expirationTimestamp: Math.trunc(expirationTimestamp),
      isActive: item.is_active !== false,
      tickSize: positiveNumber(item.tick_size),
      minTradeAmount: positiveNumber(item.min_trade_amount),
    });
  }
  return {
    currency,
    rows,
    sourceAt: reply.sourceAt,
    receivedAt: started,
  };
}

export async function readDeribitIvData(
  op: DeribitIvOp,
  input: unknown,
  signal: AbortSignal,
  options: DeribitReadOptions = {},
): Promise<DeribitIvReply> {
  if (op === 'dvol') return readDeribitDvol(parseDvolInput(input), signal, options);
  let raw: Record<string, unknown>;
  try { raw = exactKeys(input, ['currency']); }
  catch (error) { throw new MarketError(error instanceof ContractError ? error.message : 'Deribit 参数无效', 400); }
  const currency = parseCurrency(raw.currency);
  if (op === 'rv') return readDeribitRv(currency, signal, options);
  if (op === 'bookSummary') return readDeribitBookSummary(currency, signal, options);
  return readDeribitInstruments(currency, signal, options);
}

export function createDeribitIvData(options: DeribitReadOptions = {}): MarketOperations {
  return {
    async call(op, input, signal) {
      if (!['deribitIv.dvol', 'deribitIv.rv', 'deribitIv.bookSummary', 'deribitIv.instruments'].includes(op)) {
        throw new MarketError('未知 Deribit IV 行情操作', 404);
      }
      const kind = op.slice('deribitIv.'.length) as DeribitIvOp;
      return readDeribitIvData(kind, input, signal, options);
    },
  };
}
