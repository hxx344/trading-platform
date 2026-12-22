// OKX 公开行情读取器（instruments / market/books / market/index-tickers / public/funding-rate）。
// 遵循 L100 保守判龄（effectiveAt = min(startedAt, receivedAt, sourceTs)）、L206（使用 anySignal）与单腿故障隔离。
import { anySignal } from '../../any-signal.mjs';
import { cmp, isZero, mul } from '../../decimal.ts';
import { exchange, isRecord, type FetchLike } from '../../live/http.ts';
import { ShapeError, amount, list, millis, optionalMillis, record } from '../../live/values.ts';
import { sanitizeErrorText } from '../types.ts';
import {
  OKX_EWY_INST_ID,
  OKX_EWY_ULY,
  OKX_KORU_INST_ID,
  OKX_KORU_ULY,
  OKX_KORU_VERIFIED_SPECS,
  type OkxBookLevel,
  type OkxInstrumentSpec,
  type OkxKoruInstId,
  type OkxKoruLegQuote,
} from './types.ts';

const DEFAULT_BASE_URL = 'https://www.okx.com';
const DEFAULT_TIMEOUT_MS = 8_000;
const BOOK_DEPTH = '20';

export interface OkxKoruMarketOptions {
  baseUrl?: string;
  fetchImpl?: FetchLike;
  now?: () => number;
  timeoutMs?: number;
}

export interface OkxKoruMarket {
  fetchAll(signal: AbortSignal): Promise<{ ewy: OkxKoruLegQuote; koru: OkxKoruLegQuote }>;
  fetchLeg(instId: OkxKoruInstId, signal: AbortSignal): Promise<OkxKoruLegQuote>;
  emptyLegQuote(instId: OkxKoruInstId): OkxKoruLegQuote;
}

const ULY_OF: Record<OkxKoruInstId, string> = {
  [OKX_EWY_INST_ID]: OKX_EWY_ULY,
  [OKX_KORU_INST_ID]: OKX_KORU_ULY,
};

export function emptyOkxKoruLegQuote(instId: OkxKoruInstId): OkxKoruLegQuote {
  return {
    instId,
    uly: ULY_OF[instId],
    spec: null,
    bids: [],
    asks: [],
    bestBid: null,
    bestAsk: null,
    mid: null,
    bookSourceTs: null,
    bookReceivedAt: null,
    indexPrice: null,
    indexSourceTs: null,
    indexReceivedAt: null,
    fundingRate: null,
    nextFundingRate: null,
    fundingTime: null,
    nextFundingTime: null,
    fundingIntervalHours: null,
    fundingReceivedAt: null,
    effectiveBookAt: null,
    effectiveIndexAt: null,
    error: null,
  };
}

function parseOkxPublicData(reply: { status: number; data: unknown }, label: string): unknown[] {
  const root = isRecord(reply.data) ? reply.data : null;
  const code = typeof root?.code === 'string' ? root.code : null;
  if (reply.status < 200 || reply.status >= 300 || code !== '0') {
    const msg = typeof root?.msg === 'string' && root.msg ? `：${root.msg.slice(0, 120)}` : '';
    throw new Error(`${label}读取失败（HTTP ${reply.status}${code ? `，code=${code}` : ''}${msg}）`);
  }
  return list(root?.data, label, 100);
}

function parseBookSide(raw: unknown, side: 'bids' | 'asks'): OkxBookLevel[] {
  const rows = list(raw, side === 'bids' ? '买盘' : '卖盘', 200);
  if (rows.length === 0) throw new ShapeError(side === 'bids' ? '买盘为空' : '卖盘为空');
  const out: OkxBookLevel[] = [];
  for (let i = 0; i < rows.length; i++) {
    const entry = rows[i];
    if (!Array.isArray(entry) || entry.length < 2) {
      throw new ShapeError(`${side} 档位格式无效`);
    }
    const price = amount(entry[0], `${side} 价格`, 'positive');
    const size = amount(entry[1], `${side} 数量`, 'positive');
    if (i > 0) {
      const prev = out[i - 1]!.price;
      if (side === 'bids' && cmp(price, prev) >= 0) {
        throw new ShapeError('买盘价格未严格降序排列');
      }
      if (side === 'asks' && cmp(price, prev) <= 0) {
        throw new ShapeError('卖盘价格未严格升序排列');
      }
    }
    out.push({ price, size });
  }
  return out;
}

function optionalFiniteNumber(value: unknown): number | null {
  if (value === undefined || value === null || value === '') return null;
  const num = typeof value === 'number' ? value : typeof value === 'string' ? Number(value.trim()) : NaN;
  return Number.isFinite(num) ? num : null;
}

export function createOkxKoruMarket(options: OkxKoruMarketOptions = {}): OkxKoruMarket {
  const baseUrl = (options.baseUrl ?? DEFAULT_BASE_URL).replace(/\/+$/, '');
  const fetchImpl: FetchLike = options.fetchImpl ?? ((url, init) => fetch(url, init));
  const now = options.now ?? Date.now;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;

  async function publicGet(path: string, params: Record<string, string>, label: string, signal: AbortSignal): Promise<unknown[]> {
    const qs = new URLSearchParams(params).toString();
    const url = `${baseUrl}${path}${qs ? `?${qs}` : ''}`;
    const combined = anySignal([signal], timeoutMs);
    const reply = await exchange(fetchImpl, timeoutMs, { url, method: 'GET' }, { signal: combined });
    return parseOkxPublicData(reply, label);
  }

  async function fetchInstrument(instId: OkxKoruInstId, signal: AbortSignal): Promise<OkxInstrumentSpec> {
    const data = await publicGet('/api/v5/public/instruments', { instType: 'SWAP', instId }, `${instId} 合约规格`, signal);
    if (data.length !== 1) throw new ShapeError(`合约目录未返回唯一的 ${instId}`);
    const row = record(data[0], '合约规格');
    if (row.instId !== instId || row.instType !== 'SWAP') {
      throw new ShapeError(`合约标识与请求 ${instId} 不一致`);
    }
    if (row.state !== 'live') {
      throw new ShapeError(`${instId} 合约状态为 ${String(row.state ?? '未知')}，非可交易 live`);
    }
    if (row.ctType !== undefined && row.ctType !== '' && row.ctType !== 'linear') {
      throw new ShapeError(`${instId} 不是线性合约（ctType=${String(row.ctType)}）`);
    }
    const baseCcy = instId.split('-')[0]!;
    if (row.settleCcy !== 'USDT') {
      throw new ShapeError(`${instId} 结算币种不是 USDT`);
    }
    if (row.ctValCcy !== undefined && row.ctValCcy !== '' && row.ctValCcy !== baseCcy) {
      throw new ShapeError(`${instId} 合约面值币种异常（期望 ${baseCcy}，实为 ${String(row.ctValCcy)}）`);
    }
    const ctVal = amount(row.ctVal, 'ctVal', 'positive');
    const ctMult = amount(row.ctMult, 'ctMult', 'positive');
    const contractSize = mul(ctVal, ctMult);
    if (isZero(contractSize) || cmp(contractSize, '1') !== 0) {
      throw new ShapeError(`${instId} 合约面值乘数 contractSize=${contractSize} 不等于 1（ctVal=${ctVal}, ctMult=${ctMult}），fail-closed 拒接`);
    }

    const lotSz = amount(row.lotSz, 'lotSz', 'positive');
    const minSz = amount(row.minSz, 'minSz', 'positive');
    const tickSz = amount(row.tickSz, 'tickSz', 'positive');
    const lever = amount(row.lever, 'lever', 'positive');
    const maxMktSz = amount(row.maxMktSz, 'maxMktSz', 'positive');
    const maxLmtAmt = amount(row.maxLmtAmt, 'maxLmtAmt', 'positive');
    const maxLmtSz = typeof row.maxLmtSz === 'string' && row.maxLmtSz.trim() !== ''
      ? amount(row.maxLmtSz, 'maxLmtSz', 'positive')
      : null;
    const uly = typeof row.uly === 'string' && row.uly.trim() ? row.uly.trim() : ULY_OF[instId];
    const groupId = row.groupId === undefined || row.groupId === null || row.groupId === '' ? null : String(row.groupId);
    const instCategory = row.instCategory === undefined || row.instCategory === null || row.instCategory === '' ? null : String(row.instCategory);

    return {
      instId,
      uly,
      ctVal,
      ctMult,
      contractSize,
      lotSz,
      minSz,
      tickSz,
      lever,
      maxMktSz,
      maxLmtSz,
      maxLmtAmt,
      groupId,
      instCategory,
      state: row.state,
      fetchedAt: now(),
    };
  }

  async function fetchBook(instId: OkxKoruInstId, signal: AbortSignal): Promise<{
    bids: OkxBookLevel[];
    asks: OkxBookLevel[];
    bestBid: string;
    bestAsk: string;
    mid: number;
    bookSourceTs: number;
    bookReceivedAt: number;
    effectiveBookAt: number;
  }> {
    const startedAt = now();
    const data = await publicGet('/api/v5/market/books', { instId, sz: BOOK_DEPTH }, `${instId} 深度盘口`, signal);
    const receivedAt = now();
    if (data.length !== 1) throw new ShapeError(`${instId} 盘口应答不是单条记录`);
    const row = record(data[0], '深度盘口');
    const bids = parseBookSide(row.bids, 'bids');
    const asks = parseBookSide(row.asks, 'asks');
    const bestBid = bids[0]!.price;
    const bestAsk = asks[0]!.price;
    if (cmp(bestBid, bestAsk) >= 0) {
      throw new ShapeError(`${instId} 盘口倒挂（bestBid=${bestBid} >= bestAsk=${bestAsk}）`);
    }
    const bookSourceTs = millis(row.ts, '盘口时间戳');
    const effectiveBookAt = Math.min(startedAt, receivedAt, bookSourceTs);
    const mid = (Number(bestBid) + Number(bestAsk)) / 2;
    return {
      bids,
      asks,
      bestBid,
      bestAsk,
      mid,
      bookSourceTs,
      bookReceivedAt: receivedAt,
      effectiveBookAt,
    };
  }

  async function fetchIndexTicker(uly: string, signal: AbortSignal): Promise<{
    indexPrice: string;
    indexSourceTs: number;
    indexReceivedAt: number;
    effectiveIndexAt: number;
  }> {
    const startedAt = now();
    const data = await publicGet('/api/v5/market/index-tickers', { instId: uly }, `${uly} 指数价`, signal);
    const receivedAt = now();
    if (data.length !== 1) throw new ShapeError(`${uly} 指数价应答不是单条记录`);
    const row = record(data[0], '指数价');
    if (row.instId !== undefined && row.instId !== uly) {
      throw new ShapeError(`指数价标的与请求 ${uly} 不一致`);
    }
    amount(row.idxPx, '指数价', 'positive');
    const indexPrice = (row.idxPx as string).trim();
    const indexSourceTs = millis(row.ts, '指数时间戳');
    const effectiveIndexAt = Math.min(startedAt, receivedAt, indexSourceTs);
    return {
      indexPrice,
      indexSourceTs,
      indexReceivedAt: receivedAt,
      effectiveIndexAt,
    };
  }

  async function fetchFundingRate(instId: OkxKoruInstId, signal: AbortSignal): Promise<{
    fundingRate: number | null;
    nextFundingRate: number | null;
    fundingTime: number | null;
    nextFundingTime: number | null;
    fundingIntervalHours: number | null;
    fundingReceivedAt: number;
  }> {
    const data = await publicGet('/api/v5/public/funding-rate', { instId }, `${instId} 资金费率`, signal);
    const receivedAt = now();
    if (data.length !== 1) throw new ShapeError(`${instId} 资金费率应答不是单条记录`);
    const row = record(data[0], '资金费率');
    if (row.instId !== undefined && row.instId !== instId) {
      throw new ShapeError(`资金费率合约与请求 ${instId} 不一致`);
    }
    const fundingRate = optionalFiniteNumber(row.fundingRate);
    const nextFundingRate = optionalFiniteNumber(row.nextFundingRate);
    const fundingTime = optionalMillis(row.fundingTime, '资金费时间');
    const nextFundingTime = optionalMillis(row.nextFundingTime, '下次资金费时间');
    let fundingIntervalHours: number | null = null;
    if (fundingTime !== null && nextFundingTime !== null && nextFundingTime > fundingTime) {
      const hours = Math.round(((nextFundingTime - fundingTime) / 3_600_000) * 100) / 100;
      if (hours > 0 && hours <= 48) fundingIntervalHours = hours;
    }
    if (fundingIntervalHours === null && fundingRate !== null) {
      fundingIntervalHours = OKX_KORU_VERIFIED_SPECS[instId].fundingIntervalHours ?? 8;
    }
    return {
      fundingRate,
      nextFundingRate,
      fundingTime,
      nextFundingTime,
      fundingIntervalHours,
      fundingReceivedAt: receivedAt,
    };
  }

  async function fetchLeg(instId: OkxKoruInstId, signal: AbortSignal): Promise<OkxKoruLegQuote> {
    const quote = emptyOkxKoruLegQuote(instId);
    const uly = ULY_OF[instId];
    const [specRes, bookRes, indexRes, fundingRes] = await Promise.allSettled([
      fetchInstrument(instId, signal),
      fetchBook(instId, signal),
      fetchIndexTicker(uly, signal),
      fetchFundingRate(instId, signal),
    ]);

    const errors: string[] = [];

    if (specRes.status === 'fulfilled') {
      quote.spec = specRes.value;
      quote.uly = specRes.value.uly;
    } else {
      errors.push(sanitizeErrorText(specRes.reason));
    }

    if (bookRes.status === 'fulfilled') {
      const b = bookRes.value;
      quote.bids = b.bids;
      quote.asks = b.asks;
      quote.bestBid = b.bestBid;
      quote.bestAsk = b.bestAsk;
      quote.mid = b.mid;
      quote.bookSourceTs = b.bookSourceTs;
      quote.bookReceivedAt = b.bookReceivedAt;
      quote.effectiveBookAt = b.effectiveBookAt;
    } else {
      errors.push(sanitizeErrorText(bookRes.reason));
    }

    if (indexRes.status === 'fulfilled') {
      const idx = indexRes.value;
      quote.indexPrice = idx.indexPrice;
      quote.indexSourceTs = idx.indexSourceTs;
      quote.indexReceivedAt = idx.indexReceivedAt;
      quote.effectiveIndexAt = idx.effectiveIndexAt;
    }

    if (fundingRes.status === 'fulfilled') {
      const f = fundingRes.value;
      quote.fundingRate = f.fundingRate;
      quote.nextFundingRate = f.nextFundingRate;
      quote.fundingTime = f.fundingTime;
      quote.nextFundingTime = f.nextFundingTime;
      quote.fundingIntervalHours = f.fundingIntervalHours;
      quote.fundingReceivedAt = f.fundingReceivedAt;
    }

    if (errors.length > 0) {
      quote.error = sanitizeErrorText(errors.join('；'));
    }

    return quote;
  }

  async function fetchAll(signal: AbortSignal): Promise<{ ewy: OkxKoruLegQuote; koru: OkxKoruLegQuote }> {
    const [ewy, koru] = await Promise.all([
      fetchLeg(OKX_EWY_INST_ID, signal),
      fetchLeg(OKX_KORU_INST_ID, signal),
    ]);
    return { ewy, koru };
  }

  return {
    fetchAll,
    fetchLeg,
    emptyLegQuote: emptyOkxKoruLegQuote,
  };
}
