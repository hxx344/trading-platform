// Replays locally pulled Var/Lighter samples (tools/varlighter/pull.ts) with the repository's current backtest
// (src/varlighter/backtest.ts), so a strategy change can be checked against real samples before it is released
// (docs/mcp.md 8.3). Every run is a fresh process: edit the strategy, run again, compare.
//
//   node tools/varlighter/backtest.ts --symbol 'var:AAPL|rh:AAPL' --hours 168 --params '{"entryBps":25}'
//   node tools/varlighter/backtest.ts --symbol 'var:AAPL|rh:AAPL' --grid '{"entryBps":[15,20,25,30],"exitBps":[-5,0,5]}'
//   node tools/varlighter/backtest.ts --request '{"symbol":"lighter:BTC|entropy:BTC","grid":{"entryBps":[20,30]}}'
//   node tools/varlighter/backtest.ts --check --request '{…}'   (checks the request only, reads no sample)
//
// Missing parameters are filled from the platform's saved ones (state.json), checked like the page's backtest request.
import { existsSync, readFileSync, statSync } from 'node:fs';
import { runBacktest, type BacktestSummary } from '../../src/varlighter/backtest.ts';
import {
  bothLive,
  isLive,
  isRegime,
  parsePairKey,
  spreadOf,
  targetSpread,
  upgradeKey,
  type AssetKind,
  type Regime,
  type Sample,
  type Spread,
  type VarPriceSource,
} from '../../src/varlighter/model.ts';
import { BaselineTracker, LIVE_BASELINE_GAP_MS } from '../../src/varlighter/stats.ts';
import {
  COST_BLOCK,
  DECAYED,
  DEFAULT_GLOBAL,
  DEFAULT_SYMBOL,
  EXIT_DECAY_END_RATIO,
  EXIT_DECAY_START_RATIO,
  FALLBACK_BLOCK,
  FEE_BLOCK,
  LOSS_BLOCK,
  NO_LIVE_TOP,
  NO_QUOTE_TIME,
  STALE_QUOTE,
  THIN_BLOCK,
  closePosition,
  closeSpread,
  fundingEstimate,
  legFeeBps,
  readGlobalParams,
  readSymbolParams,
  type CloseReason,
  type GlobalParams,
  type LegFees,
  type Position,
  type SymbolParams,
} from '../../src/varlighter/strategy.ts';
import { cacheRoot, checkSampleSymbol, readLocalState, replayDir, sampleFile } from './cache.ts';

export const MAX_COMBOS = 200;
/** A hole between two local samples longer than this is listed in the output (the service was down, or pulled too late). */
export const GAP_MS = 30 * 60_000;
const MAX_HOURS = 24 * 365;
const KINDS: readonly AssetKind[] = ['equity', 'etf', 'crypto', 'metal', 'commodity', 'private', 'other'];

export class RequestError extends Error {}

export interface BacktestRequest {
  symbol: string;
  /** Hours replayed up to the last local sample; omitted: everything after the first baseline window. */
  hours?: number;
  params?: Record<string, unknown>; global?: Record<string, unknown>;
  /** Candidate values per parameter (symbol or global field names); every combination is run. */
  grid?: Record<string, unknown[]>;
  /** Trades listed for a single run: a count (default 50) or 'all'. */
  trades?: number | 'all';
  /** Needed only for a pair no longer listed in state.json. */
  kind?: AssetKind;
}

const isObject = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value);

function tradeLimit(value: unknown): number | 'all' {
  if (value === undefined) return 50;
  if (value === 'all') return value;
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0 || value > 10_000) throw new RequestError('trades 须为 0–10000 的整数或 all');
  return value;
}

export function readRequest(raw: unknown): BacktestRequest {
  if (!isObject(raw)) throw new RequestError('回测请求须为对象');
  const unknown = Object.keys(raw).find(key => !['symbol', 'hours', 'params', 'global', 'grid', 'trades', 'kind'].includes(key));
  if (unknown) throw new RequestError(`回测请求包含未知字段 ${unknown}`);
  const symbol = typeof raw.symbol === 'string' ? upgradeKey(raw.symbol) : null;
  if (!symbol) throw new RequestError('symbol 须为配对键（如 var:AAPL|rh:AAPL；旧写法 rh:AAPL 也认）');
  const result: BacktestRequest = { symbol };
  if (raw.hours !== undefined) {
    if (typeof raw.hours !== 'number' || !Number.isInteger(raw.hours) || raw.hours < 1 || raw.hours > MAX_HOURS) {
      throw new RequestError(`hours 须为 1–${MAX_HOURS} 的整数`);
    }
    result.hours = raw.hours;
  }
  if (raw.params !== undefined) {
    if (!isObject(raw.params)) throw new RequestError('params 须为对象');
    result.params = raw.params;
  }
  if (raw.global !== undefined) {
    if (!isObject(raw.global)) throw new RequestError('global 须为对象');
    result.global = raw.global;
  }
  if (raw.grid !== undefined) {
    if (!isObject(raw.grid) || !Object.keys(raw.grid).length) throw new RequestError('grid 须为非空对象，每个字段给出候选值数组');
    const grid: Record<string, unknown[]> = {};
    let combos = 1;
    for (const [name, values] of Object.entries(raw.grid)) {
      if (!(name in DEFAULT_SYMBOL) && !(name in DEFAULT_GLOBAL)) throw new RequestError(`grid 里的 ${name} 不是标的参数或全局参数`);
      if (name === 'enabled' || name === 'paused') throw new RequestError(`grid 不能扫 ${name}`);
      if (!Array.isArray(values) || !values.length) throw new RequestError(`grid.${name} 须为非空数组`);
      grid[name] = values;
      combos *= values.length;
    }
    if (combos > MAX_COMBOS) throw new RequestError(`grid 组合 ${combos} 个，超过上限 ${MAX_COMBOS}`);
    result.grid = grid;
  }
  if (raw.trades !== undefined) result.trades = tradeLimit(raw.trades);
  if (raw.kind !== undefined) {
    const matched = KINDS.find(k => k === raw.kind);
    if (!matched) throw new RequestError(`kind 须为 ${KINDS.join('、')} 之一`);
    result.kind = matched;
  }
  return result;
}

export interface LoadedSamples { samples: Sample[]; skipped: number; gaps: { from: number; to: number }[] }

const REGIME_BIT: Record<Regime, number> = { rth: 1, ext: 2, overnight: 4, weekend: 8, weekday: 16, all: 32 };
const VAR_SOURCES: readonly (VarPriceSource | undefined)[] = [undefined, 'token', '0', '1k', '100k', 'interpolated', 'mixed'];
const VAR_SOURCE_CODE: Record<VarPriceSource, number> = { token: 1, '0': 2, '1k': 3, '100k': 4, interpolated: 5, mixed: 6 };
const MISSING_DEPTH_BLOCK = '目标数量缺少可成交盘口';
const SAMPLE_CACHE_MAX = 8;

const optNum = (v: unknown): number | null => (typeof v === 'number' ? v : null);
const reqSparseNum = (v: unknown, field: string, fallback: number): number => {
  if (typeof v === 'number') return v;
  if (v === null || v === undefined) return fallback;
  throw new TypeError(`样本字段 ${field} 预期为 number`);
};

function decodeSampleFast(raw: Record<string, unknown>): Sample {
  const rawRegime = raw.regime;
  let regime: Regime;
  if (isRegime(rawRegime)) regime = rawRegime;
  else if (rawRegime === null || rawRegime === undefined) regime = 'all';
  else throw new TypeError(`样本字段 regime 非法：${String(rawRegime)}`);
  const t = raw.t;
  if (typeof t !== 'number') throw new TypeError('样本字段 t 预期为 number');
  const symbol = raw.symbol;
  if (typeof symbol !== 'string') throw new TypeError('样本字段 symbol 预期为 string');
  const rawKind = raw.captureKind;
  const captureKind: Sample['captureKind'] = rawKind === 'decision' || rawKind === 'aligned' ? rawKind : null;
  return {
    symbol,
    t,
    receivedAt: reqSparseNum(raw.receivedAt, 'receivedAt', t),
    regime,
    ratio: reqSparseNum(raw.ratio, 'ratio', 1),
    aAt: reqSparseNum(raw.aAt, 'aAt', 0),
    aMark: optNum(raw.aMark),
    aIndex: optNum(raw.aIndex),
    aFunding: optNum(raw.aFunding),
    aBid0: reqSparseNum(raw.aBid0, 'aBid0', 0),
    aAsk0: reqSparseNum(raw.aAsk0, 'aAsk0', 0),
    aBid1k: optNum(raw.aBid1k),
    aAsk1k: optNum(raw.aAsk1k),
    aBid100k: optNum(raw.aBid100k),
    aAsk100k: optNum(raw.aAsk100k),
    aBidRx: optNum(raw.aBidRx),
    aAskRx: optNum(raw.aAskRx),
    aBidTk: optNum(raw.aBidTk),
    aAskTk: optNum(raw.aAskTk),
    aTkAt: optNum(raw.aTkAt),
    bAt: reqSparseNum(raw.bAt, 'bAt', 0),
    bMark: optNum(raw.bMark),
    bIndex: optNum(raw.bIndex),
    bFunding: optNum(raw.bFunding),
    bBid0: reqSparseNum(raw.bBid0, 'bBid0', 0),
    bAsk0: reqSparseNum(raw.bAsk0, 'bAsk0', 0),
    bBid1k: optNum(raw.bBid1k),
    bAsk1k: optNum(raw.bAsk1k),
    bBid100k: optNum(raw.bBid100k),
    bAsk100k: optNum(raw.bAsk100k),
    bBidRx: optNum(raw.bBidRx),
    bAskRx: optNum(raw.bAskRx),
    bBidTk: optNum(raw.bBidTk),
    bAskTk: optNum(raw.bAskTk),
    bTkAt: optNum(raw.bTkAt),
    decisionAt: optNum(raw.decisionAt),
    aRxAt: optNum(raw.aRxAt),
    bRxAt: optNum(raw.bRxAt),
    aTkQty: optNum(raw.aTkQty),
    bTkQty: optNum(raw.bTkQty),
    aTkReceivedAt: optNum(raw.aTkReceivedAt),
    bTkReceivedAt: optNum(raw.bTkReceivedAt),
    captureKind,
  };
}

interface BaselineVectors {
  fromIdx: number;
  counted: number;
  evaluated: number;
  alignedSamples: number;
  unknownDecisionSamples: number;
  baseState: Uint8Array;
  baseMedian: Float64Array;
}

interface NotionalVectors {
  openStatus: Uint8Array;
  quoteAgeMs: Float64Array;
  fillSellA: Float64Array;
  fillBuyA: Float64Array;
  fillABid: Float64Array;
  fillAAsk: Float64Array;
  fillBBid: Float64Array;
  fillBAsk: Float64Array;
  fillBMid: Float64Array;
  fillQty: Float64Array;
  fillEst: Uint8Array;
  fillVarSrc: Uint8Array;
}

interface CompiledDataset {
  symbol: string;
  samples: readonly Sample[];
  pairValid: boolean;
  pairRatio: number;
  livePair: boolean;
  t: Float64Array;
  ratio: Float64Array;
  day: Int32Array;
  regimeBit: Uint8Array;
  captureCode: Uint8Array;
  unknownDecision: Uint8Array;
  missingTop: Uint8Array;
  sig1kOk: Uint8Array;
  sig1kSellA: Float64Array;
  sig1kBuyA: Float64Array;
  sig100kOk: Uint8Array;
  sig100kSellA: Float64Array;
  sig100kBuyA: Float64Array;
  aBid0: Float64Array;
  aAsk0: Float64Array;
  aMid0: Float64Array;
  bBid0: Float64Array;
  bAsk0: Float64Array;
  bMid0: Float64Array;
  topABid1k: Float64Array;
  topAAsk1k: Float64Array;
  topABid100k: Float64Array;
  topAAsk100k: Float64Array;
  topBBid1k: Float64Array;
  topBAsk1k: Float64Array;
  topBBid100k: Float64Array;
  topBAsk100k: Float64Array;
  hasTokenQuote: Uint8Array;
  aFunding: Float64Array;
  bFunding: Float64Array;
  execABid0: Float64Array;
  execAAsk0: Float64Array;
  execAMid0: Float64Array;
  execTopABid1k: Float64Array;
  execTopAAsk1k: Float64Array;
  execTopABid100k: Float64Array;
  execTopAAsk100k: Float64Array;
  execBBid0: Float64Array;
  execBAsk0: Float64Array;
  execBMid0: Float64Array;
  execTopBBid1k: Float64Array;
  execTopBAsk1k: Float64Array;
  execTopBBid100k: Float64Array;
  execTopBAsk100k: Float64Array;
  baselineCache: Map<string, BaselineVectors>;
  notionalCache: Map<number, NotionalVectors>;
}

interface CachedSampleFile {
  mtimeNs: bigint;
  ctimeNs: bigint;
  size: bigint;
  samples: Sample[];
  skipped: number;
  gaps: { from: number; to: number }[];
  compiled?: CompiledDataset;
}

const sampleFileCache = new Map<string, CachedSampleFile>();

function loadSamplesCached(file: string, symbol?: string): CachedSampleFile {
  if (!existsSync(file)) throw new RequestError(`本机没有这个配对的样本（${file}）：先运行 tools/varlighter/pull.ts`);
  const st = statSync(file, { bigint: true });
  const cacheKey = `${file}\0${symbol ?? ''}`;
  const hit = sampleFileCache.get(cacheKey);
  if (hit && hit.size === st.size && hit.mtimeNs === st.mtimeNs && hit.ctimeNs === st.ctimeNs) {
    sampleFileCache.delete(cacheKey);
    sampleFileCache.set(cacheKey, hit);
    return hit;
  }
  const rawBuf = readFileSync(file);
  const samples: Sample[] = [];
  const gaps: LoadedSamples['gaps'] = [];
  let skipped = 0;
  const lastNl = rawBuf.lastIndexOf(0x0a);
  if (lastNl >= 0) {
    const text = rawBuf.toString('utf8', 0, lastNl + 1);
    let pos = 0;
    let prevT = -Infinity;
    let hasPrev = false;
    while (pos < text.length) {
      const nl = text.indexOf('\n', pos);
      const end = nl < 0 ? text.length : nl;
      let s = pos;
      let e = end;
      while (s < e && text.charCodeAt(s) <= 32) s++;
      while (e > s && text.charCodeAt(e - 1) <= 32) e--;
      pos = end + 1;
      if (s === e) continue;
      const raw = JSON.parse(text.slice(s, e)) as Record<string, unknown>;
      if (symbol !== undefined) checkSampleSymbol(raw.symbol, symbol);
      const sample = decodeSampleFast(raw);
      if (hasPrev && !(sample.t > prevT)) {
        skipped++;
        continue;
      }
      if (hasPrev && sample.t - prevT > GAP_MS) gaps.push({ from: prevT, to: sample.t });
      samples.push(sample);
      prevT = sample.t;
      hasPrev = true;
    }
  }
  const entry: CachedSampleFile = { mtimeNs: st.mtimeNs, ctimeNs: st.ctimeNs, size: st.size, samples, skipped, gaps };
  sampleFileCache.set(cacheKey, entry);
  if (sampleFileCache.size > SAMPLE_CACHE_MAX) {
    const oldest = sampleFileCache.keys().next().value;
    if (oldest !== undefined) sampleFileCache.delete(oldest);
  }
  return entry;
}

/**
 * One pair's local samples, oldest first; fields a newer server added are dropped, missing ones become null. A sample not
 * after the one before it (a file written twice over) is skipped and counted, so a damaged file never replays a minute
 * twice without saying so; holes longer than GAP_MS are listed. A last line without its newline is a pull still
 * appending (or killed while it did), so it is left for that pull to finish or cut off.
 */
export function loadSamples(file: string, symbol?: string): LoadedSamples {
  const entry = loadSamplesCached(file, symbol);
  return { samples: entry.samples.slice(), skipped: entry.skipped, gaps: entry.gaps.slice() };
}

function lowerBoundSampleTime(samples: readonly Sample[], targetT: number): number {
  let lo = 0;
  let hi = samples.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (samples[mid]!.t < targetT) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

function quoteAtAlignedTop(aligned: number, price: number | null, isBid: boolean): number {
  if (price === null) return NaN;
  const filled = isBid ? aligned - Math.max(0, aligned - price) : aligned + Math.max(0, price - aligned);
  return filled > 0 && Number.isFinite(filled) ? filled : NaN;
}

function quoteAtTopFromAligned(top: number, aligned: number, price: number | null, isBid: boolean): number {
  if (price === null) return NaN;
  const filled = isBid ? top - Math.max(0, aligned - price) : top + Math.max(0, price - aligned);
  return filled > 0 && Number.isFinite(filled) ? filled : NaN;
}

function compileSamples(symbol: string, samples: readonly Sample[]): CompiledDataset {
  const n = samples.length;
  const parsed = parsePairKey(symbol);
  const aLive = parsed ? isLive(parsed.a.venue) : false;
  const bLive = parsed ? isLive(parsed.b.venue) : false;
  const aVar = parsed?.a.venue === 'var';
  const bVar = parsed?.b.venue === 'var';
  const t = new Float64Array(n);
  const ratio = new Float64Array(n);
  const day = new Int32Array(n);
  const regimeBit = new Uint8Array(n);
  const captureCode = new Uint8Array(n);
  const unknownDecision = new Uint8Array(n);
  const missingTop = new Uint8Array(n);
  const sig1kOk = new Uint8Array(n);
  const sig1kSellA = new Float64Array(n);
  const sig1kBuyA = new Float64Array(n);
  const sig100kOk = new Uint8Array(n);
  const sig100kSellA = new Float64Array(n);
  const sig100kBuyA = new Float64Array(n);
  const aBid0 = new Float64Array(n);
  const aAsk0 = new Float64Array(n);
  const aMid0 = new Float64Array(n);
  const bBid0 = new Float64Array(n);
  const bAsk0 = new Float64Array(n);
  const bMid0 = new Float64Array(n);
  const topABid1k = new Float64Array(n);
  const topAAsk1k = new Float64Array(n);
  const topABid100k = new Float64Array(n);
  const topAAsk100k = new Float64Array(n);
  const topBBid1k = new Float64Array(n);
  const topBAsk1k = new Float64Array(n);
  const topBBid100k = new Float64Array(n);
  const topBAsk100k = new Float64Array(n);
  const hasTokenQuote = new Uint8Array(n);
  const aFunding = new Float64Array(n);
  const bFunding = new Float64Array(n);
  const execABid0 = new Float64Array(n);
  const execAAsk0 = new Float64Array(n);
  const execAMid0 = new Float64Array(n);
  const execTopABid1k = new Float64Array(n);
  const execTopAAsk1k = new Float64Array(n);
  const execTopABid100k = new Float64Array(n);
  const execTopAAsk100k = new Float64Array(n);
  const execBBid0 = new Float64Array(n);
  const execBAsk0 = new Float64Array(n);
  const execBMid0 = new Float64Array(n);
  const execTopBBid1k = new Float64Array(n);
  const execTopBAsk1k = new Float64Array(n);
  const execTopBBid100k = new Float64Array(n);
  const execTopBAsk100k = new Float64Array(n);

  for (let i = 0; i < n; i++) {
    const s = samples[i]!;
    t[i] = s.t;
    ratio[i] = s.ratio;
    day[i] = Math.floor(s.t / 86_400_000);
    regimeBit[i] = REGIME_BIT[s.regime];
    captureCode[i] = s.captureKind === 'aligned' ? 1 : s.captureKind === 'decision' ? 2 : 0;
    unknownDecision[i] = s.captureKind !== 'aligned' && s.decisionAt == null ? 1 : 0;
    const validRxA = s.aBidRx !== null && s.aAskRx !== null && s.aBidRx > 0 && s.aAskRx >= s.aBidRx;
    const validRxB = s.bBidRx !== null && s.bAskRx !== null && s.bBidRx > 0 && s.bAskRx >= s.bBidRx;
    const missA = aLive && !validRxA;
    const missB = bLive && !validRxB;
    missingTop[i] = parsed && (missA || missB) ? 1 : 0;

    const tkA = aVar && s.aTkQty !== null && s.aBidTk !== null && s.aAskTk !== null;
    const tkB = bVar && s.bTkQty !== null && s.bBidTk !== null && s.bAskTk !== null;
    hasTokenQuote[i] = tkA || tkB ? 1 : 0;
    aFunding[i] = s.aFunding === null ? NaN : s.aFunding;
    bFunding[i] = s.bFunding === null ? NaN : s.bFunding;

    const s1 = spreadOf(s, '1k');
    if (s1) {
      sig1kOk[i] = 1;
      sig1kSellA[i] = s1.sellA;
      sig1kBuyA[i] = s1.buyA;
    }
    const s100 = spreadOf(s, '100k');
    if (s100) {
      sig100kOk[i] = 1;
      sig100kSellA[i] = s100.sellA;
      sig100kBuyA[i] = s100.buyA;
    }

    const ab0 = s.aBid0, aa0 = s.aAsk0, bb0 = s.bBid0, ba0 = s.bAsk0;
    aBid0[i] = ab0;
    aAsk0[i] = aa0;
    aMid0[i] = (ab0 + aa0) / 2;
    bBid0[i] = bb0;
    bAsk0[i] = ba0;
    bMid0[i] = (bb0 + ba0) / 2;

    topABid1k[i] = quoteAtAlignedTop(ab0, s.aBid1k, true);
    topAAsk1k[i] = quoteAtAlignedTop(aa0, s.aAsk1k, false);
    topABid100k[i] = quoteAtAlignedTop(ab0, s.aBid100k, true);
    topAAsk100k[i] = quoteAtAlignedTop(aa0, s.aAsk100k, false);
    topBBid1k[i] = quoteAtAlignedTop(bb0, s.bBid1k, true);
    topBAsk1k[i] = quoteAtAlignedTop(ba0, s.bAsk1k, false);
    topBBid100k[i] = quoteAtAlignedTop(bb0, s.bBid100k, true);
    topBAsk100k[i] = quoteAtAlignedTop(ba0, s.bAsk100k, false);

    const eab = aLive && validRxA ? s.aBidRx! : ab0;
    const eaa = aLive && validRxA ? s.aAskRx! : aa0;
    execABid0[i] = eab;
    execAAsk0[i] = eaa;
    execAMid0[i] = (eab + eaa) / 2;
    execTopABid1k[i] = quoteAtTopFromAligned(eab, ab0, s.aBid1k, true);
    execTopAAsk1k[i] = quoteAtTopFromAligned(eaa, aa0, s.aAsk1k, false);
    execTopABid100k[i] = quoteAtTopFromAligned(eab, ab0, s.aBid100k, true);
    execTopAAsk100k[i] = quoteAtTopFromAligned(eaa, aa0, s.aAsk100k, false);

    const ebb = bLive && validRxB ? s.bBidRx! : bb0;
    const eba = bLive && validRxB ? s.bAskRx! : ba0;
    execBBid0[i] = ebb;
    execBAsk0[i] = eba;
    execBMid0[i] = (ebb + eba) / 2;
    execTopBBid1k[i] = quoteAtTopFromAligned(ebb, bb0, s.bBid1k, true);
    execTopBAsk1k[i] = quoteAtTopFromAligned(eba, ba0, s.bAsk1k, false);
    execTopBBid100k[i] = quoteAtTopFromAligned(ebb, bb0, s.bBid100k, true);
    execTopBAsk100k[i] = quoteAtTopFromAligned(eba, ba0, s.bAsk100k, false);
  }

  return {
    symbol,
    samples,
    pairValid: parsed !== null,
    pairRatio: parsed?.ratio ?? 1,
    livePair: bothLive(symbol),
    t,
    ratio,
    day,
    regimeBit,
    captureCode,
    unknownDecision,
    missingTop,
    sig1kOk,
    sig1kSellA,
    sig1kBuyA,
    sig100kOk,
    sig100kSellA,
    sig100kBuyA,
    aBid0,
    aAsk0,
    aMid0,
    bBid0,
    bAsk0,
    bMid0,
    topABid1k,
    topAAsk1k,
    topABid100k,
    topAAsk100k,
    topBBid1k,
    topBAsk1k,
    topBBid100k,
    topBAsk100k,
    hasTokenQuote,
    aFunding,
    bFunding,
    execABid0,
    execAAsk0,
    execAMid0,
    execTopABid1k,
    execTopAAsk1k,
    execTopABid100k,
    execTopAAsk100k,
    execBBid0,
    execBAsk0,
    execBMid0,
    execTopBBid1k,
    execTopBAsk1k,
    execTopBBid100k,
    execTopBAsk100k,
    baselineCache: new Map(),
    notionalCache: new Map(),
  };
}

function getBaselineVectors(
  ds: CompiledDataset,
  kind: AssetKind,
  warm: number,
  from: number,
  windowHours: number,
  minSamples: number,
): BaselineVectors {
  const key = `${kind}:${warm}:${from}:${windowHours}:${minSamples}`;
  const cached = ds.baselineCache.get(key);
  if (cached) return cached;
  const samples = ds.samples;
  const n = samples.length;
  const warmIdx = lowerBoundSampleTime(samples, warm);
  const fromIdx = lowerBoundSampleTime(samples, from);
  const len = Math.max(0, n - fromIdx);
  const baseState = new Uint8Array(len);
  const baseMedian = new Float64Array(len);
  const gapMs = ds.livePair ? LIVE_BASELINE_GAP_MS : 0;
  const tracker = new BaselineTracker(kind, windowHours * 3_600_000, minSamples, gapMs);

  for (let i = warmIdx; i < fromIdx; i++) {
    tracker.push(samples[i]!);
  }
  let evaluated = 0;
  let alignedSamples = 0;
  let unknownDecisionSamples = 0;
  for (let i = fromIdx; i < n; i++) {
    const s = samples[i]!;
    const k = i - fromIdx;
    if (ds.captureCode[i] === 1) alignedSamples++;
    else if (ds.unknownDecision[i] === 1) unknownDecisionSamples++;
    const base = tracker.value(s.regime, s.t);
    if (base) {
      evaluated++;
      baseState[k] = base.fallback ? 2 : 1;
      baseMedian[k] = base.median;
    }
    tracker.push(s);
  }
  const vec: BaselineVectors = {
    fromIdx,
    counted: len,
    evaluated,
    alignedSamples,
    unknownDecisionSamples,
    baseState,
    baseMedian,
  };
  if (ds.baselineCache.size >= 16) {
    const oldest = ds.baselineCache.keys().next().value;
    if (oldest !== undefined) ds.baselineCache.delete(oldest);
  }
  ds.baselineCache.set(key, vec);
  return vec;
}

function getNotionalVectors(ds: CompiledDataset, notionalUsd: number): NotionalVectors {
  const cached = ds.notionalCache.get(notionalUsd);
  if (cached) return cached;
  const samples = ds.samples;
  const n = samples.length;
  const openStatus = new Uint8Array(n);
  const quoteAgeMs = new Float64Array(n);
  const fillSellA = new Float64Array(n);
  const fillBuyA = new Float64Array(n);
  const fillABid = new Float64Array(n);
  const fillAAsk = new Float64Array(n);
  const fillBBid = new Float64Array(n);
  const fillBAsk = new Float64Array(n);
  const fillBMid = new Float64Array(n);
  const fillQty = new Float64Array(n);
  const fillEst = new Uint8Array(n);
  const fillVarSrc = new Uint8Array(n);
  const target = { notionalUsd };

  for (let i = 0; i < n; i++) {
    const s = samples[i]!;
    const aligned = s.captureKind === 'aligned';
    const at = aligned ? s.receivedAt : s.decisionAt;
    if (at === null || !Number.isFinite(at) || at < s.receivedAt) {
      openStatus[i] = 0;
      continue;
    }
    const fill = targetSpread(s, target, !aligned);
    if (!fill) {
      openStatus[i] = ds.missingTop[i] === 1 ? 1 : 2;
      continue;
    }
    if (fill.oldestAt === null || !Number.isFinite(fill.oldestAt)) {
      openStatus[i] = 0;
      continue;
    }
    openStatus[i] = 3;
    quoteAgeMs[i] = at - fill.oldestAt;
    const sp = fill.spread;
    const pr = sp.prices;
    fillSellA[i] = sp.sellA;
    fillBuyA[i] = sp.buyA;
    fillABid[i] = pr.aBid;
    fillAAsk[i] = pr.aAsk;
    fillBBid[i] = pr.bBid;
    fillBAsk[i] = pr.bAsk;
    fillBMid[i] = pr.bMid;
    fillQty[i] = sp.varQtyA ?? notionalUsd / pr.bMid;
    fillEst[i] = aligned || sp.estimated ? 1 : 0;
    fillVarSrc[i] = sp.varSource ? VAR_SOURCE_CODE[sp.varSource] : 0;
  }
  const vec: NotionalVectors = {
    openStatus,
    quoteAgeMs,
    fillSellA,
    fillBuyA,
    fillABid,
    fillAAsk,
    fillBBid,
    fillBAsk,
    fillBMid,
    fillQty,
    fillEst,
    fillVarSrc,
  };
  if (ds.notionalCache.size >= 32) {
    const oldest = ds.notionalCache.keys().next().value;
    if (oldest !== undefined) ds.notionalCache.delete(oldest);
  }
  ds.notionalCache.set(notionalUsd, vec);
  return vec;
}

function runComboVectorized(
  ds: CompiledDataset,
  bv: BaselineVectors,
  nv: NotionalVectors,
  params: SymbolParams,
  global: GlobalParams,
  fees: LegFees | null,
): BacktestSummary {
  const n = ds.samples.length;
  const fromIdx = bv.fromIdx;
  const baseState = bv.baseState;
  const baseMedian = bv.baseMedian;
  const use1k = params.notionalUsd <= 1000;
  const sigOk = use1k ? ds.sig1kOk : ds.sig100kOk;
  const sigSellA = use1k ? ds.sig1kSellA : ds.sig100kSellA;
  const sigBuyA = use1k ? ds.sig1kBuyA : ds.sig100kBuyA;
  const openStatus = nv.openStatus;
  const quoteAgeMs = nv.quoteAgeMs;
  const fillSellA = nv.fillSellA;
  const fillBuyA = nv.fillBuyA;
  const fillABid = nv.fillABid;
  const fillAAsk = nv.fillAAsk;
  const fillBBid = nv.fillBBid;
  const fillBAsk = nv.fillBAsk;
  const fillQty = nv.fillQty;
  const fillEst = nv.fillEst;
  const fillVarSrc = nv.fillVarSrc;

  const tArr = ds.t;
  const ratioArr = ds.ratio;
  const dayArr = ds.day;
  const regimeBit = ds.regimeBit;
  const captureCode = ds.captureCode;
  const aBid0 = ds.aBid0, aAsk0 = ds.aAsk0, aMid0 = ds.aMid0;
  const bBid0 = ds.bBid0, bAsk0 = ds.bAsk0, bMid0 = ds.bMid0;
  const topABid1k = ds.topABid1k, topAAsk1k = ds.topAAsk1k, topABid100k = ds.topABid100k, topAAsk100k = ds.topAAsk100k;
  const topBBid1k = ds.topBBid1k, topBAsk1k = ds.topBAsk1k, topBBid100k = ds.topBBid100k, topBAsk100k = ds.topBAsk100k;
  const hasTokenQuote = ds.hasTokenQuote;
  const aFundingArr = ds.aFunding, bFundingArr = ds.bFunding;
  const execABid0 = ds.execABid0, execAAsk0 = ds.execAAsk0, execAMid0 = ds.execAMid0;
  const execTopABid1k = ds.execTopABid1k, execTopAAsk1k = ds.execTopAAsk1k, execTopABid100k = ds.execTopABid100k, execTopAAsk100k = ds.execTopAAsk100k;
  const execBBid0 = ds.execBBid0, execBAsk0 = ds.execBAsk0, execBMid0 = ds.execBMid0;
  const execTopBBid1k = ds.execTopBBid1k, execTopBAsk1k = ds.execTopBAsk1k, execTopBBid100k = ds.execTopBBid100k, execTopBAsk100k = ds.execTopBAsk100k;
  const pairValid = ds.pairValid, pairRatio = ds.pairRatio;

  const notionalUsd = params.notionalUsd;
  const entryBps = params.entryBps;
  const exitBps = params.exitBps;
  const stopBps = params.stopBps;
  const maxHoldMs = params.maxHoldMinutes * 60_000;
  const cooldownMs = params.cooldownMinutes * 60_000;
  const allowRich = params.directions.includes('a_rich');
  const allowCheap = params.directions.includes('a_cheap');
  let regimeMask = 0;
  for (const r of params.regimes) regimeMask |= REGIME_BIT[r];

  const slippageBps = global.slippageBps;
  const maxQuoteAgeMs = global.maxQuoteAgeSec * 1000;
  const minNetBps = global.minNetBps;
  const maxOpenPositions = global.maxOpenPositions;
  const maxTotalNotionalUsd = global.maxTotalNotionalUsd;
  const dailyLossLimitUsd = global.dailyLossLimitUsd;
  const feeUnknown = fees === null;
  const aFeeBps = fees?.aFeeBps ?? 0;
  const bFeeBps = fees?.bFeeBps ?? 0;
  const feeRtBps = 2 * (aFeeBps + bFeeBps);
  const settings = { ...global, paused: false };

  const blocked: Record<string, number> = {};
  const reasons: Record<string, number> = {};
  let tradesCount = 0;
  let wins = 0;
  let totalNetUsd = 0;
  let totalGrossUsd = 0;
  let totalCostUsd = 0;
  let totalFundingUsd = 0;
  let totalNetBps = 0;
  let totalHoldMs = 0;
  let cumulative = 0;
  let peak = 0;
  let maxDrawdown = 0;
  let curDay = -1;
  let dayNet = 0;
  let cooldownUntil = 0;
  let alignedOpens = 0;
  let sequence = 0;

  let posOpen = false;
  let posId = '';
  let posDir = 0; // 1: a_rich, -1: a_cheap
  let posOpenedAt = 0;
  let posQty = 0;
  let posEntrySpread = 0;
  let posEntryBaseline = 0;
  let posEntryRegime: Regime = 'all';
  let posAEntry = 0;
  let posBEntry = 0;
  let posEstimated = false;
  let posRatio = 1;
  let posEntryCostBps = 0;
  let posVarSrc: VarPriceSource | undefined;

  const buildPosition = (): Position => ({
    id: posId,
    symbol: ds.symbol,
    direction: posDir === 1 ? 'a_rich' : 'a_cheap',
    openedAt: posOpenedAt,
    qty: posQty,
    notionalUsd,
    entrySpread: posEntrySpread,
    entryBaseline: posEntryBaseline,
    entryRegime: posEntryRegime,
    aEntry: posAEntry,
    bEntry: posBEntry,
    estimated: posEstimated,
    ratio: posRatio,
    aFeeBps,
    bFeeBps,
    entryCostBps: posEntryCostBps,
    ...(posVarSrc !== undefined && { entryVarSource: posVarSrc }),
  });

  for (let i = fromIdx; i < n; i++) {
    const k = i - fromIdx;
    const d = dayArr[i]!;
    if (d !== curDay) {
      curDay = d;
      dayNet = 0;
    }
    if (!posOpen) {
      const bState = baseState[k]!;
      if (bState === 0 || sigOk[i] === 0) continue;
      const med = baseMedian[k]!;
      const sSell = sigSellA[i]!;
      const sBuy = sigBuyA[i]!;
      const rich = sSell - med;
      const cheap = med - sBuy;
      let dir = 0;
      if (allowRich && rich >= entryBps) dir = 1;
      else if (allowCheap && cheap >= entryBps) dir = -1;
      if (dir === 0) continue;

      const st = openStatus[i]!;
      if (st !== 3) {
        const reason = st === 0 ? NO_QUOTE_TIME : st === 1 ? NO_LIVE_TOP : MISSING_DEPTH_BLOCK;
        blocked[reason] = (blocked[reason] ?? 0) + 1;
        continue;
      }
      if (quoteAgeMs[i]! > maxQuoteAgeMs) {
        blocked[STALE_QUOTE] = (blocked[STALE_QUOTE] ?? 0) + 1;
        continue;
      }
      const fSell = fillSellA[i]!;
      const fBuy = fillBuyA[i]!;
      const fRich = fSell - med;
      const fCheap = med - fBuy;
      const againDir = allowRich && fRich >= entryBps ? 1 : allowCheap && fCheap >= entryBps ? -1 : 0;
      if (againDir !== dir) {
        blocked[DECAYED] = (blocked[DECAYED] ?? 0) + 1;
        continue;
      }
      const cDev = dir === 1 ? fRich : fCheap;
      if ((regimeMask & regimeBit[i]!) === 0) {
        blocked['当前时段不开仓'] = (blocked['当前时段不开仓'] ?? 0) + 1;
        continue;
      }
      if (bState === 2) {
        blocked[FALLBACK_BLOCK] = (blocked[FALLBACK_BLOCK] ?? 0) + 1;
        continue;
      }
      const ti = tArr[i]!;
      if (ti < cooldownUntil) {
        blocked['冷却中'] = (blocked['冷却中'] ?? 0) + 1;
        continue;
      }
      if (feeUnknown) {
        blocked[FEE_BLOCK] = (blocked[FEE_BLOCK] ?? 0) + 1;
        continue;
      }
      const fillCost = fBuy - fSell;
      const vSrcCode = fillVarSrc[i]!;
      const costBps = vSrcCode === 1 ? Math.max(fillCost, sBuy - sSell) : fillCost;
      const halfCost = fillCost / 2;
      const expNet = cDev - exitBps - halfCost - 4 * slippageBps - 2 * (aFeeBps + bFeeBps);
      if (costBps >= stopBps) {
        blocked[COST_BLOCK] = (blocked[COST_BLOCK] ?? 0) + 1;
        continue;
      }
      if (expNet < minNetBps) {
        blocked[THIN_BLOCK] = (blocked[THIN_BLOCK] ?? 0) + 1;
        continue;
      }
      if (0 >= maxOpenPositions) {
        blocked['持仓数已满'] = (blocked['持仓数已满'] ?? 0) + 1;
        continue;
      }
      if (notionalUsd > maxTotalNotionalUsd) {
        blocked['名义合计将超上限'] = (blocked['名义合计将超上限'] ?? 0) + 1;
        continue;
      }
      if (dayNet <= -dailyLossLimitUsd) {
        blocked[LOSS_BLOCK] = (blocked[LOSS_BLOCK] ?? 0) + 1;
        continue;
      }
      posOpen = true;
      posId = `bt-${++sequence}`;
      posDir = dir;
      posOpenedAt = ti;
      posQty = fillQty[i]!;
      posEntrySpread = dir === 1 ? fSell : fBuy;
      posEntryBaseline = med;
      posEntryRegime = ds.samples[i]!.regime;
      posAEntry = dir === 1 ? fillABid[i]! : fillAAsk[i]!;
      posBEntry = dir === 1 ? fillBAsk[i]! : fillBBid[i]!;
      posEstimated = fillEst[i] === 1;
      posRatio = ratioArr[i]!;
      posEntryCostBps = fillCost;
      posVarSrc = VAR_SOURCES[vSrcCode];
      if (captureCode[i] === 1) alignedOpens++;
      continue;
    }

    if (!pairValid || ratioArr[i] !== pairRatio || posRatio !== pairRatio) continue;
    const am0 = aMid0[i]!;
    const usdA = posQty * am0;
    if (!(usdA > 0 && Number.isFinite(usdA))) continue;
    let buyAPx: number;
    let estA = false;
    {
      const sm = topAAsk1k[i]!;
      const hasSm = !Number.isNaN(sm);
      const lowUsd = hasSm ? 1_000 : 0;
      const lowPx = hasSm ? sm : aAsk0[i]!;
      if (usdA <= lowUsd) {
        buyAPx = lowPx;
      } else {
        const lg = topAAsk100k[i]!;
        if (Number.isNaN(lg)) {
          buyAPx = lowPx;
          estA = true;
        } else if (usdA >= 100_000) {
          buyAPx = lg;
          if (usdA > 100_000) estA = true;
        } else {
          buyAPx = lowPx + ((usdA - lowUsd) / (100_000 - lowUsd)) * (lg - lowPx);
          estA = true;
        }
      }
    }
    let sellAPx: number;
    {
      const sm = topABid1k[i]!;
      const hasSm = !Number.isNaN(sm);
      const lowUsd = hasSm ? 1_000 : 0;
      const lowPx = hasSm ? sm : aBid0[i]!;
      if (usdA <= lowUsd) {
        sellAPx = lowPx;
      } else {
        const lg = topABid100k[i]!;
        if (Number.isNaN(lg)) {
          sellAPx = lowPx;
          estA = true;
        } else if (usdA >= 100_000) {
          sellAPx = lg;
          if (usdA > 100_000) estA = true;
        } else {
          sellAPx = lowPx + ((usdA - lowUsd) / (100_000 - lowUsd)) * (lg - lowPx);
          estA = true;
        }
      }
    }
    if (buyAPx < sellAPx) continue;

    const bm0 = bMid0[i]!;
    const usdB = posQty * posRatio * bm0;
    if (!(usdB > 0 && Number.isFinite(usdB))) continue;
    let buyBPx: number;
    let estB = false;
    {
      const sm = topBAsk1k[i]!;
      const hasSm = !Number.isNaN(sm);
      const lowUsd = hasSm ? 1_000 : 0;
      const lowPx = hasSm ? sm : bAsk0[i]!;
      if (usdB <= lowUsd) {
        buyBPx = lowPx;
      } else {
        const lg = topBAsk100k[i]!;
        if (Number.isNaN(lg)) {
          buyBPx = lowPx;
          estB = true;
        } else if (usdB >= 100_000) {
          buyBPx = lg;
          if (usdB > 100_000) estB = true;
        } else {
          buyBPx = lowPx + ((usdB - lowUsd) / (100_000 - lowUsd)) * (lg - lowPx);
          estB = true;
        }
      }
    }
    let sellBPx: number;
    {
      const sm = topBBid1k[i]!;
      const hasSm = !Number.isNaN(sm);
      const lowUsd = hasSm ? 1_000 : 0;
      const lowPx = hasSm ? sm : bBid0[i]!;
      if (usdB <= lowUsd) {
        sellBPx = lowPx;
      } else {
        const lg = topBBid100k[i]!;
        if (Number.isNaN(lg)) {
          sellBPx = lowPx;
          estB = true;
        } else if (usdB >= 100_000) {
          sellBPx = lg;
          if (usdB > 100_000) estB = true;
        } else {
          sellBPx = lowPx + ((usdB - lowUsd) / (100_000 - lowUsd)) * (lg - lowPx);
          estB = true;
        }
      }
    }
    if (buyBPx < sellBPx) continue;

    const r = ratioArr[i]!;
    const bMid = r * bm0;
    const bBid = r * sellBPx;
    const bAsk = r * buyBPx;
    const psMid = (am0 / bMid - 1) * 10_000;
    const psSellA = (sellAPx - bAsk) / bMid * 10_000;
    const psBuyA = (buyAPx - bBid) / bMid * 10_000;
    const pnlBps = posDir === 1 ? posEntrySpread - psBuyA : psSellA - posEntrySpread;
    const ti = tArr[i]!;

    let closeReason: CloseReason | null = null;
    if (pnlBps <= -stopBps) {
      closeReason = 'stop';
    } else if (ti - posOpenedAt >= maxHoldMs) {
      closeReason = 'timeout';
    } else if (baseState[k] !== 0) {
      const med = baseMedian[k]!;
      const dev = posDir === 1 ? psMid - med : med - psMid;
      let effExit = exitBps;
      const heldRatio = Math.max(0, ti - posOpenedAt) / maxHoldMs;
      if (Number.isFinite(heldRatio) && heldRatio > EXIT_DECAY_START_RATIO) {
        const progress = Math.min(1, (heldRatio - EXIT_DECAY_START_RATIO) / (EXIT_DECAY_END_RATIO - EXIT_DECAY_START_RATIO));
        const entryOverBase = posDir === 1 ? posEntrySpread - med : med - posEntrySpread;
        const halfEntryCost = Math.max(0, posEntryCostBps) / 2;
        const decayTarget = Math.max(exitBps, entryOverBase - feeRtBps - halfEntryCost);
        const candidateExit = exitBps + progress * (decayTarget - exitBps);
        if (Number.isFinite(candidateExit)) effExit = candidateExit;
      }
      if (dev <= effExit) {
        const exitCost = psBuyA - psSellA;
        if (!(exitCost > Math.max(15, 2.5 * Math.max(0, posEntryCostBps)) && pnlBps < 0)) {
          closeReason = 'revert';
        }
      }
    }

    if (closeReason !== null) {
      let tradeNetUsd: number;
      let tradeGrossUsd: number;
      let tradeCostUsd: number;
      let tradeNetBps: number;
      let tradeFundingUsd = 0;

      if (hasTokenQuote[i] === 0) {
        let cABid = sellAPx;
        let cAAsk = buyAPx;
        let cBBid = bBid;
        let cBAsk = bAsk;
        const eUsdA = posQty * execAMid0[i]!;
        const eUsdB = posQty * posRatio * execBMid0[i]!;
        if (eUsdA > 0 && Number.isFinite(eUsdA) && eUsdB > 0 && Number.isFinite(eUsdB)) {
          let eBuyA: number;
          {
            const sm = execTopAAsk1k[i]!;
            const hasSm = !Number.isNaN(sm);
            const lowUsd = hasSm ? 1_000 : 0;
            const lowPx = hasSm ? sm : execAAsk0[i]!;
            if (eUsdA <= lowUsd) eBuyA = lowPx;
            else {
              const lg = execTopAAsk100k[i]!;
              eBuyA = Number.isNaN(lg) ? lowPx : eUsdA >= 100_000 ? lg : lowPx + ((eUsdA - lowUsd) / (100_000 - lowUsd)) * (lg - lowPx);
            }
          }
          let eSellA: number;
          {
            const sm = execTopABid1k[i]!;
            const hasSm = !Number.isNaN(sm);
            const lowUsd = hasSm ? 1_000 : 0;
            const lowPx = hasSm ? sm : execABid0[i]!;
            if (eUsdA <= lowUsd) eSellA = lowPx;
            else {
              const lg = execTopABid100k[i]!;
              eSellA = Number.isNaN(lg) ? lowPx : eUsdA >= 100_000 ? lg : lowPx + ((eUsdA - lowUsd) / (100_000 - lowUsd)) * (lg - lowPx);
            }
          }
          let eBuyB: number;
          {
            const sm = execTopBAsk1k[i]!;
            const hasSm = !Number.isNaN(sm);
            const lowUsd = hasSm ? 1_000 : 0;
            const lowPx = hasSm ? sm : execBAsk0[i]!;
            if (eUsdB <= lowUsd) eBuyB = lowPx;
            else {
              const lg = execTopBAsk100k[i]!;
              eBuyB = Number.isNaN(lg) ? lowPx : eUsdB >= 100_000 ? lg : lowPx + ((eUsdB - lowUsd) / (100_000 - lowUsd)) * (lg - lowPx);
            }
          }
          let eSellB: number;
          {
            const sm = execTopBBid1k[i]!;
            const hasSm = !Number.isNaN(sm);
            const lowUsd = hasSm ? 1_000 : 0;
            const lowPx = hasSm ? sm : execBBid0[i]!;
            if (eUsdB <= lowUsd) eSellB = lowPx;
            else {
              const lg = execTopBBid100k[i]!;
              eSellB = Number.isNaN(lg) ? lowPx : eUsdB >= 100_000 ? lg : lowPx + ((eUsdB - lowUsd) / (100_000 - lowUsd)) * (lg - lowPx);
            }
          }
          if (eBuyA >= eSellA && eBuyB >= eSellB) {
            cABid = eSellA;
            cAAsk = eBuyA;
            cBBid = r * eSellB;
            cBAsk = r * eBuyB;
          }
        }
        const rich = posDir === 1;
        const aExit = rich ? cAAsk : cABid;
        const bExit = rich ? cBBid : cBAsk;
        const aPnl = (rich ? posAEntry - aExit : aExit - posAEntry) * posQty;
        const bPnl = (rich ? bExit - posBEntry : posBEntry - bExit) * posQty;
        const tradedA = posQty * (posAEntry + aExit);
        const tradedB = posQty * (posBEntry + bExit);
        tradeCostUsd = (tradedA * (slippageBps + aFeeBps) + tradedB * (slippageBps + bFeeBps)) / 10_000;
        tradeGrossUsd = aPnl + bPnl;
        tradeNetUsd = tradeGrossUsd - tradeCostUsd;
        tradeNetBps = tradeNetUsd / notionalUsd * 10_000;
        const af = aFundingArr[i]!;
        const bf = bFundingArr[i]!;
        if (!Number.isNaN(af) && !Number.isNaN(bf)) {
          const hours = Math.max(0, ti - posOpenedAt) / 3_600_000;
          const sign = rich ? 1 : -1;
          tradeFundingUsd = sign * af * hours * posQty * posAEntry - sign * bf * hours * posQty * posBEntry;
        }
      } else {
        const posObj = buildPosition();
        const sample = ds.samples[i]!;
        const fallbackSpread: Spread = {
          mid: psMid,
          sellA: psSellA,
          buyA: psBuyA,
          estimated: estA || estB,
          prices: { aBid: sellAPx, aAsk: buyAPx, bBid, bAsk, bMid },
        };
        const spreadUsed = closeSpread(sample, posObj) ?? fallbackSpread;
        const trade = closePosition(posObj, ti, spreadUsed, closeReason, settings, fundingEstimate(posObj, ti, sample.aFunding, sample.bFunding));
        tradeNetUsd = trade.netUsd;
        tradeGrossUsd = trade.grossUsd;
        tradeCostUsd = trade.costUsd;
        tradeNetBps = trade.netBps;
        tradeFundingUsd = trade.fundingUsd ?? 0;
      }

      tradesCount++;
      if (tradeNetUsd > 0) wins++;
      totalNetUsd += tradeNetUsd;
      totalGrossUsd += tradeGrossUsd;
      totalCostUsd += tradeCostUsd;
      totalFundingUsd += tradeFundingUsd;
      totalNetBps += tradeNetBps;
      totalHoldMs += ti - posOpenedAt;
      reasons[closeReason] = (reasons[closeReason] ?? 0) + 1;
      cumulative += tradeNetUsd;
      dayNet += tradeNetUsd;
      if (cumulative > peak) peak = cumulative;
      const dd = peak - cumulative;
      if (dd > maxDrawdown) maxDrawdown = dd;
      posOpen = false;
      cooldownUntil = ti + cooldownMs;
    }
  }

  let openMarkUsd: number | null = null;
  let openMarkEstimated: boolean | null = null;
  let openMarkVarSource: VarPriceSource | null = null;
  if (posOpen && fromIdx < n) {
    const lastSample = ds.samples[n - 1]!;
    const posObj = buildPosition();
    const spread = closeSpread(lastSample, posObj);
    if (spread) {
      const mark = closePosition(posObj, lastSample.t, spread, 'manual', settings, null);
      openMarkUsd = mark.netUsd;
      openMarkEstimated = mark.estimated;
      openMarkVarSource = spread.varSource ?? null;
    }
  }

  return {
    trades: tradesCount,
    wins,
    winRate: tradesCount ? wins / tradesCount : null,
    netUsd: totalNetUsd,
    grossUsd: totalGrossUsd,
    costUsd: totalCostUsd,
    fundingUsd: totalFundingUsd,
    avgNetBps: tradesCount ? totalNetBps / tradesCount : null,
    avgHoldMinutes: tradesCount ? totalHoldMs / tradesCount / 60_000 : null,
    maxDrawdownUsd: maxDrawdown,
    openMarkUsd,
    openMarkEstimated,
    openMarkVarSource,
    alignedSamples: bv.alignedSamples,
    alignedOpens,
    unknownDecisionSamples: bv.unknownDecisionSamples,
    evaluated: bv.evaluated,
    blocked,
    reasons,
  };
}

/** Every combination of the grid's values, in the order given. */
export function combinations(grid: Record<string, unknown[]>): Record<string, unknown>[] {
  return Object.entries(grid).reduce<Record<string, unknown>[]>((list, [name, values]) => list.flatMap(combo => values.map(value => ({ ...combo, [name]: value }))), [{}]);
}

const split = (values: Record<string, unknown>) => {
  const symbol: Record<string, unknown> = {}, global: Record<string, unknown> = {};
  for (const [name, value] of Object.entries(values)) (name in DEFAULT_SYMBOL ? symbol : global)[name] = value;
  return { symbol, global };
};

export function runLocal(request: BacktestRequest, root: string, source?: string): unknown {
  const limit = tradeLimit(request.trades);
  const dir = replayDir(root, source);
  const state = dir ? readLocalState(dir) : null;
  if (!dir || !state) throw new RequestError('本机没有所选平台的来源快照，请先运行 tools/varlighter/pull.ts');
  const kind = request.kind ?? state.pairs.find(pair => pair.key === request.symbol)?.kind;
  if (!kind) throw new RequestError(`state.json 里没有 ${request.symbol} 的类别（配对已失联）：请在请求里给出 kind`);
  const cachedEntry = loadSamplesCached(sampleFile(dir, request.symbol), request.symbol);
  const { samples: all, skipped, gaps } = cachedEntry;
  if (!all.length) throw new RequestError('本机样本为空');
  const savedSymbol = state.settings.symbols[request.symbol] ?? DEFAULT_SYMBOL;
  const savedGlobal = readGlobalParams({}, { ...DEFAULT_GLOBAL, ...state.settings.global });
  const to = all.at(-1)!.t;
  const saved = state.pairs.find(pair => pair.key === request.symbol), legs = parsePairKey(request.symbol)!;
  // Fee fields in the request override the platform's; otherwise each leg keeps the fee the platform applied.
  const feesOf = (global: GlobalParams): LegFees | null => {
    const a = legFeeBps(global, legs.a.venue, saved?.aFeeBps ?? null), b = legFeeBps(global, legs.b.venue, saved?.bFeeBps ?? null);
    return a === null || b === null ? null : { aFeeBps: a, bFeeBps: b };
  };
  const resolveParams = (overrides: Record<string, unknown>) => {
    const extra = split(overrides);
    const params: SymbolParams = readSymbolParams({ ...request.params, ...extra.symbol, enabled: true }, { ...DEFAULT_SYMBOL, ...savedSymbol });
    const global: GlobalParams = readGlobalParams({ ...request.global, ...extra.global }, savedGlobal);
    const from = request.hours !== undefined ? to - request.hours * 3_600_000 : all[0]!.t + global.windowHours * 3_600_000;
    // Warm up the baseline with the same window the server uses (engine.ts).
    const warm = from - global.windowHours * 3_600_000;
    return { params, global, from, warm };
  };
  const span = { source: state.source, firstSample: all[0]!.t, lastSample: to, localSamples: all.length, skipped, gapCount: gaps.length, gaps: gaps.slice(-20) };
  if (!request.grid) {
    const { params, global, from, warm } = resolveParams({});
    const warmIdx = lowerBoundSampleTime(all, warm);
    const samples = warmIdx === 0 ? all : all.slice(warmIdx);
    const result = runBacktest(request.symbol, kind, samples, from, to, params, global, feesOf(global));
    const shown = limit === 'all' ? result.trades : result.trades.slice(Math.max(0, result.trades.length - limit));
    // gaps cover the whole local file; replayGaps only the part this run replayed.
    const replayGaps = gaps.filter(gap => gap.to > from).length;
    return { symbol: request.symbol, kind, ...span, replayGaps, from, to, samples: result.samples, params, global, summary: result.summary, open: result.open, tradesShown: shown.length, trades: shown };
  }
  const dataset = cachedEntry.compiled ?? (cachedEntry.compiled = compileSamples(request.symbol, all));
  // Without hours, from follows each combination's baseline window, so it is listed per run.
  const runs: { values: Record<string, unknown>; from: number; summary: BacktestSummary }[] = [];
  for (const values of combinations(request.grid)) {
    const resolved = resolveParams(values);
    const bv = getBaselineVectors(dataset, kind, resolved.warm, resolved.from, resolved.global.windowHours, resolved.global.minSamples);
    const nv = getNotionalVectors(dataset, resolved.params.notionalUsd);
    runs.push({
      values,
      from: resolved.from,
      summary: runComboVectorized(dataset, bv, nv, resolved.params, resolved.global, feesOf(resolved.global)),
    });
  }
  runs.sort((a, b) => b.summary.netUsd - a.summary.netUsd);
  const base = resolveParams({});
  return { symbol: request.symbol, kind, ...span, to, base: { params: base.params, global: base.global }, combos: runs.length, runs };
}

/**
 * Checks a request with this checkout's parameter rules without reading any sample: each combination's values over the
 * saved parameters (when state.json is there). The MCP tool runs it in a child process before pulling, so a parameter
 * the strategy just gained is known without restarting the MCP server.
 */
export function checkRequest(request: BacktestRequest, root: string, source?: string): { ok: true; combos: number } {
  const dir = replayDir(root, source);
  const state = dir ? readLocalState(dir) : null;
  const savedSymbol = { ...DEFAULT_SYMBOL, ...state?.settings.symbols[request.symbol] };
  const savedGlobal = { ...DEFAULT_GLOBAL, ...state?.settings.global };
  const combos = request.grid ? combinations(request.grid) : [{}];
  for (const values of combos) {
    const extra = split(values);
    readSymbolParams({ ...request.params, ...extra.symbol, enabled: true }, savedSymbol);
    readGlobalParams({ ...request.global, ...extra.global }, savedGlobal);
  }
  return { ok: true, combos: combos.length };
}

/** `--request <json>`, or the flags --symbol, --hours, --params, --global, --grid, --trades, --kind. */
export function parseArgs(argv: readonly string[]): BacktestRequest {
  const raw: Record<string, unknown> = {};
  const json = (name: string, text: string) => { try { return JSON.parse(text) as unknown; } catch { throw new RequestError(`${name} 不是有效的 JSON`); } };
  for (let index = 0; index < argv.length; index++) {
    const flag = argv[index]!, value = argv[index + 1];
    if (value === undefined) throw new RequestError(`${flag} 缺少取值`);
    index++;
    if (flag === '--request') Object.assign(raw, json(flag, value));
    else if (flag === '--symbol' || flag === '--kind') raw[flag.slice(2)] = value;
    else if (flag === '--hours') raw.hours = Number(value);
    else if (flag === '--trades') raw.trades = value === 'all' ? 'all' : Number(value);
    else if (flag === '--params' || flag === '--global' || flag === '--grid') raw[flag.slice(2)] = json(flag, value);
    else throw new RequestError(`不认识的参数：${flag}`);
  }
  return readRequest(raw);
}

if (import.meta.main) {
  try {
    const argv = process.argv.slice(2), check = argv[0] === '--check';
    const request = parseArgs(check ? argv.slice(1) : argv);
    const root = cacheRoot(), source = process.env.TP_MCP_URL;
    process.stdout.write(`${JSON.stringify(check ? checkRequest(request, root, source) : runLocal(request, root, source))}\n`);
  } catch (error) {
    process.stderr.write(`回测失败：${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  }
}
