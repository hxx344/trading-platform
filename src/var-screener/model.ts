// Var 筛选视图、排名和 WS 订阅与帧解析（docs/var-screener.md）。
import { VARIATIONAL_USER_AGENT } from '../vendor/variational-market.mjs';
import {
  RAW_TICKER, asRecord, normalizeSymbol, parseVarTimestamp, positiveNumber,
  type AssetCategory, type ContractType, type VarListingQuotes, type VarStatsListing, type VarStatsPlatformSummary,
} from '../vendor/variational-stats.ts';

// 保留旧的公开统计解析入口。
export {
  VAR_STATS_V2_URL, classifyAsset, normalizeSymbol, parseVarStats, parseVarStatsWithQuotes, quoteTierFromRaw,
  type AssetCategory, type ContractType, type VarListingQuotes, type VarQuoteTier, type VarStatsListing,
  type VarStatsPlatformSummary, type VarStatsSnapshot,
} from '../vendor/variational-stats.ts';

export const VAR_WS_MARKET_STATUS_URL = 'wss://omni-ws-server.prod.ap-northeast-1.variational.io/market_status';
export const VAR_WS_PRICES_URL = 'wss://omni-ws-server.prod.ap-northeast-1.variational.io/prices';
export const VAR_USER_AGENT = VARIATIONAL_USER_AGENT;

export const MAX_WATCH_SYMBOLS = 20;
export const QUOTE_STALE_MS = 10 * 60_000;
export const CONTRACT_FUNDING_INTERVAL_S = 3600;
export const SETTLEMENT_ASSET = 'USDC';

export type ConnectionState = 'connecting' | 'open' | 'retrying' | 'closed';
export type MarketStatus = 'open' | 'closed' | 'unknown';
export type PriceFeedState = 'idle' | 'pending' | 'live' | 'unsupported';
export type ExternalFundingSourceKind = 'monitor' | 'public_rest' | 'idle';

export interface ExternalVenueFunding {
  venue: string;
  symbol: string;
  annualized: number;
  rate: number;
  intervalHours: number;
  nextAt: number | null;
  /** REST 批量应答中的单行来源时间。缺失时使用场所快照的保守时间。 */
  observedAt?: number;
  /** 外所当前一档买卖点差（bp），盘口缺失或超过新鲜度窗口时省略或为 null。 */
  spreadBps?: number | null;
  /** 外所已核实的单边公开普通档 taker 手续费（bp），未核实时省略或为 null。 */
  takerFeeBps?: number | null;
}

export const FUNDING_HISTORY_WINDOWS = ['24h', '3d', '7d'] as const;
export type FundingHistoryWindow = typeof FUNDING_HISTORY_WINDOWS[number];
export const FUNDING_HISTORY_HOURS = [24, 72, 168] as const;
export type FundingHistoryHours = typeof FUNDING_HISTORY_HOURS[number];
export type FundingStabilityGrade = 'high' | 'medium' | 'low' | 'insufficient';
export type FundingDominantDirection = 'long_var_short_ext' | 'short_var_long_ext' | 'flat';

export interface FundingHistoryMeta {
  enabled: boolean;
  persisted: boolean;
  stepMinutes: number;
  retentionDays: number;
  pairCount: number;
  bucketCount: number;
  oldestAt: number | null;
  latestAt: number | null;
  error: string | null;
}

export interface PairFundingStability {
  symbol: string;
  venue: string;
  samples: number;
  spanHours: number;
  meanVar: number;
  meanExt: number;
  meanDiff: number;
  medianDiff: number;
  stdDiff: number | null;
  dominantDir: FundingDominantDirection;
  sameDirPct: number | null;
  flips: number;
  sufficient: boolean;
  grade: FundingStabilityGrade;
  latestAt: number;
}

export interface VarScreenerFundingStatsView {
  window: FundingHistoryWindow;
  windowHours: number;
  generatedAt: number | null;
  persisted: boolean;
  stepMinutes: number;
  minSamples: number;
  minSpanHours: number;
  error: string | null;
  pairs: PairFundingStability[];
}

export interface FundingHistoryPoint {
  at: number;
  varAnn: number;
  extAnn: number;
  diffAnn: number;
  varSpreadBaseBps: number | null;
  varSpread1kBps: number | null;
  varSpread100kBps: number | null;
  extSpreadBps: number | null;
  extTakerFeeBps: number | null;
}

export interface PairFundingDetailStats extends PairFundingStability {
  iqrDiff: number | null;
  minDiff: number;
  maxDiff: number;
}

export interface VarScreenerHistoryView {
  symbol: string;
  venue: string;
  hours: FundingHistoryHours;
  generatedAt: number | null;
  persisted: boolean;
  stepMinutes: number;
  minSamples: number;
  minSpanHours: number;
  error: string | null;
  stats: PairFundingDetailStats | null;
  points: FundingHistoryPoint[];
}

export interface ExternalFundingVenueStatus {
  id: string;
  name: string;
  ok: boolean;
  count: number;
  updatedAt: number | null;
  error: string | null;
}

export interface ExternalFundingSummary {
  source: ExternalFundingSourceKind;
  updatedAt: number | null;
  matchedSymbols: number;
  venues: ExternalFundingVenueStatus[];
}

export type RwaKind = 'equity' | 'etf' | 'commodity' | 'index';

export type VarInstrumentSpec =
  | {
      underlying: string;
      instrument_type: 'perpetual_future';
      settlement_asset: 'USDC';
      funding_interval_s: 3600;
    }
  | {
      underlying: string;
      instrument_type: 'perpetual_rwa_future';
      settlement_asset: 'USDC';
      kind: RwaKind;
    };

export interface VarScreenerHistoryStats {
  samples: number;
  oiMedian24h: number | null;
  spreadBaseMedian24h: number | null;
  spread1kMedian24h: number | null;
  spread100kMedian24h: number | null;
}

export interface VarPriceStateView {
  state: PriceFeedState;
  markPrice: number | null;
  indexPrice: number | null;
  at: number | null;
  receivedAt: number | null;
  driftBps: number | null;
}

export interface VarScreenerItem extends VarStatsListing {
  marketStatus: MarketStatus;
  quoteStale: boolean;
  oiMedian24h: number | null;
  spreadBaseMedian24h: number | null;
  spread1kMedian24h: number | null;
  spread100kMedian24h: number | null;
  historySamples: number;
  watched: boolean;
  livePrice: VarPriceStateView;
  externalFunding: ExternalVenueFunding[];
  /** 单标详查时由执行面目录附带的三档原始买卖报价（base / size1k / size100k）。 */
  quotes?: VarListingQuotes | null;
  /** 单标详查时附带的 /prices WS 实测确认 RWA 类型（equity / etf）。 */
  confirmedRwaKind?: 'equity' | 'etf' | null;
}

export interface VarScreenerView {
  rest: { at: number | null; error: string | null; staleAfterMs: number; stale: boolean };
  marketStatusWs: {
    state: ConnectionState;
    since: number;
    lastMessageAt: number | null;
    reconnects: number;
    knownCount: number;
    openCount: number;
    closedCount: number;
  };
  pricesWs: {
    active: boolean;
    state: ConnectionState;
    since: number;
    lastTickAt: number | null;
    reconnects: number;
    watching: string[];
    confirmedCount: number;
    unsupportedCount: number;
    limit: number;
  };
  history: {
    windowHours: number;
    totalSnapshots: number;
    oldestAt: number | null;
  };
  fundingHistory?: FundingHistoryMeta;
  externalFunding: ExternalFundingSummary;
  platform: VarStatsPlatformSummary;
  items: VarScreenerItem[];
}

export const VALID_WATCH_SYMBOL = /^[A-Z0-9][A-Z0-9._-]{0,23}$/;
const RWA_INSTRUMENT_KEY = /^P-RWA\/(EQY|ETF|CMD|IDX)-([A-Z0-9._-]+)-USDC$/;
const PERP_INSTRUMENT_KEY = /^P-([A-Z0-9._-]+)-USDC-\d+$/;
const RWA_TAG: Record<RwaKind, string> = {
  equity: 'EQY',
  etf: 'ETF',
  commodity: 'CMD',
  index: 'IDX',
};
const RWA_TAG_INVERSE: Record<string, RwaKind> = {
  EQY: 'equity',
  ETF: 'etf',
  CMD: 'commodity',
  IDX: 'index',
};

export function parseMarketStatusFrame(raw: unknown): Map<string, MarketStatus> | null {
  if (!Array.isArray(raw)) return null;
  const statuses = new Map<string, MarketStatus>();
  for (const entry of raw.slice(0, 5000)) {
    if (!Array.isArray(entry) || entry.length < 2) continue;
    const [symbol, state] = entry;
    if (typeof symbol !== 'string' || !RAW_TICKER.test(symbol)) continue;
    if (state === 'open' || state === 'closed') {
      statuses.set(normalizeSymbol(symbol), state);
    }
  }
  return statuses.size > 0 ? statuses : null;
}

export function instrumentKeyOf(spec: VarInstrumentSpec): string {
  if (spec.instrument_type === 'perpetual_rwa_future') {
    return `P-RWA/${RWA_TAG[spec.kind]}-${spec.underlying}-${SETTLEMENT_ASSET}`;
  }
  return `P-${spec.underlying}-${SETTLEMENT_ASSET}-${CONTRACT_FUNDING_INTERVAL_S}`;
}

export function parseSymbolFromInstrumentKey(rawKey: string): string | null {
  const key = rawKey.startsWith('instrument_price:') ? rawKey.slice('instrument_price:'.length) : rawKey;
  const rwa = RWA_INSTRUMENT_KEY.exec(key);
  if (rwa) return rwa[2]!;
  const perp = PERP_INSTRUMENT_KEY.exec(key);
  if (perp) return perp[1]!;
  return null;
}

function sortValueIndexPairs(vals: Float64Array, idxs: Int32Array, count: number): void {
  if (count <= 1) return;
  const stackLo = new Int32Array(64);
  const stackHi = new Int32Array(64);
  let sp = 0;
  stackLo[sp] = 0;
  stackHi[sp] = count - 1;
  sp++;

  while (sp > 0) {
    sp--;
    let lo = stackLo[sp]!;
    let hi = stackHi[sp]!;
    while (hi - lo > 16) {
      const mid = (lo + hi) >> 1;
      const pivot = vals[mid]!;
      let i = lo;
      let j = hi;
      while (i <= j) {
        while (vals[i]! < pivot) i++;
        while (vals[j]! > pivot) j--;
        if (i <= j) {
          const tv = vals[i]!;
          vals[i] = vals[j]!;
          vals[j] = tv;
          const ti = idxs[i]!;
          idxs[i] = idxs[j]!;
          idxs[j] = ti;
          i++;
          j--;
        }
      }
      if (j - lo < hi - i) {
        if (i < hi) {
          stackLo[sp] = i;
          stackHi[sp] = hi;
          sp++;
        }
        hi = j;
      } else {
        if (lo < j) {
          stackLo[sp] = lo;
          stackHi[sp] = j;
          sp++;
        }
        lo = i;
      }
    }
    for (let i = lo + 1; i <= hi; i++) {
      const v = vals[i]!;
      const idx = idxs[i]!;
      let j = i - 1;
      while (j >= lo && vals[j]! > v) {
        vals[j + 1] = vals[j]!;
        idxs[j + 1] = idxs[j]!;
        j--;
      }
      vals[j + 1] = v;
      idxs[j + 1] = idx;
    }
  }
}

/** 计算全市场低分位百分位表（值越小百分位越低，0 表示最小，100 表示最大；相同值取平均秩，自动剔除 NaN/Infinity）。 */
export function buildLowPercentiles<K extends string>(entries: readonly { id: K; value: number }[]): Map<K, number> {
  const map = new Map<K, number>();
  const rawLen = entries.length;
  if (rawLen === 0) return map;

  const vals = new Float64Array(rawLen);
  const idxs = new Int32Array(rawLen);
  let n = 0;
  for (let i = 0; i < rawLen; i++) {
    const v = entries[i]!.value;
    if (!Number.isFinite(v)) continue;
    vals[n] = v;
    idxs[n] = i;
    n++;
  }
  if (n === 0) return map;
  if (n === 1) {
    map.set(entries[idxs[0]!]!.id, 0);
    return map;
  }

  sortValueIndexPairs(vals, idxs, n);
  const invDenom = 100 / (n - 1);
  let i = 0;
  while (i < n) {
    const baseVal = vals[i]!;
    let j = i + 1;
    while (j < n && vals[j]! === baseVal) j++;
    const pct = ((i + j - 1) * 0.5) * invDenom;
    for (let k = i; k < j; k++) map.set(entries[idxs[k]!]!.id, pct);
    i = j;
  }
  return map;
}

/** 按资产类别生成 WS /prices 有序去重候选合约编码（最多 4 个）。 */
export function instrumentCandidates(symbol: string, category: AssetCategory, contractType: ContractType): VarInstrumentSpec[] {
  const clean = normalizeSymbol(symbol);
  if (!/^[A-Z0-9._-]{1,24}$/.test(clean)) return [];
  const perp = (): VarInstrumentSpec => ({
    underlying: clean,
    instrument_type: 'perpetual_future',
    settlement_asset: SETTLEMENT_ASSET,
    funding_interval_s: CONTRACT_FUNDING_INTERVAL_S,
  });
  const rwa = (kind: RwaKind): VarInstrumentSpec => ({
    underlying: clean,
    instrument_type: 'perpetual_rwa_future',
    settlement_asset: SETTLEMENT_ASSET,
    kind,
  });

  const order: VarInstrumentSpec[] = [];
  if (contractType === 'swap') {
    if (category === 'index') order.push(rwa('index'), rwa('commodity'));
    else if (category === 'commodity') order.push(rwa('commodity'), rwa('index'));
    else order.push(rwa('commodity'), rwa('index'), rwa('equity'));
  } else {
    switch (category) {
      case 'equity':
        order.push(rwa('equity'), rwa('etf'), perp());
        break;
      case 'etf':
        order.push(rwa('etf'), rwa('equity'), perp());
        break;
      case 'commodity':
        order.push(rwa('commodity'), rwa('index'), perp());
        break;
      case 'index':
        order.push(rwa('index'), rwa('etf'), rwa('commodity'), perp());
        break;
      case 'crypto':
        order.push(perp(), rwa('equity'), rwa('etf'), rwa('commodity'));
        break;
      default:
        order.push(perp(), rwa('equity'), rwa('etf'), rwa('commodity'));
        break;
    }
  }
  const seen = new Set<string>();
  const unique: VarInstrumentSpec[] = [];
  for (const spec of order) {
    const key = instrumentKeyOf(spec);
    if (seen.has(key)) continue;
    seen.add(key);
    unique.push(spec);
    if (unique.length >= 4) break;
  }
  return unique;
}

export type ParsedPriceFrame =
  | { kind: 'heartbeat'; at: number }
  | {
      kind: 'tick';
      instrumentKey: string;
      symbol: string;
      markPrice: number;
      indexPrice: number | null;
      timestamp: string;
      at: number;
    };

export function parsePriceFrame(raw: unknown, receivedAt: number): ParsedPriceFrame | null {
  const frame = asRecord(raw);
  if (!frame) return null;
  if (frame.type === 'heartbeat') {
    const at = parseVarTimestamp(frame.timestamp, receivedAt) ?? receivedAt;
    return { kind: 'heartbeat', at };
  }
  if (typeof frame.channel !== 'string' || !frame.channel.startsWith('instrument_price:')) return null;
  const instrumentKey = frame.channel.slice('instrument_price:'.length);
  const symbol = parseSymbolFromInstrumentKey(instrumentKey);
  if (!symbol) return null;

  const pricing = asRecord(frame.pricing);
  if (!pricing || typeof pricing.timestamp !== 'string') return null;
  const markPrice = positiveNumber(pricing.price);
  if (markPrice === null) return null;
  const indexPrice = positiveNumber(pricing.underlying_price);
  const at = parseVarTimestamp(pricing.timestamp, receivedAt);
  if (at === null) return null;
  return {
    kind: 'tick',
    instrumentKey,
    symbol,
    markPrice,
    indexPrice,
    timestamp: pricing.timestamp,
    at,
  };
}
