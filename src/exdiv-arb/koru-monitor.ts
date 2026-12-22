// KORU 实物穿透监控与飞书提醒（纯观察模块，绝不写回 events.leg1.dividendUsd 或自动触发实盘开仓）。
// 遵循 L049（独立并发刷新与单飞冷却）、L206（使用 anySignal 组合超时信号）与 L208（严格时效与指数价口径）。
import { anySignal } from '../any-signal.mjs';
import type { FetchLike } from '../live/http.ts';
import { computeNyCutoffUtcMs, nyseMarketCloseInfo } from './calendar.ts';
import {
  currentFundingInterval, effectiveLegQuoteAt,
  sanitizeErrorText,
  type ExDivLegQuote,
  type ExDivMode,
  type ExDivPosition,
  type KoruHoldingsSnapshot,
  type KoruMarketMetrics,
  type KoruMonitorView,
  type KoruPenetrationValuation,
  type KoruRebalanceAdvice,
  type KoruRebalanceConfig,
} from './types.ts';

export const KORU_HOLDINGS_CSV_URL = 'https://www.direxion.com/holdings/KORU.csv';
export const KORU_EVENT_ID = 'seed-a-koru-ewy-2026-12-29';
export const KORU_EX_DATE = '2026-12-29';
export const KORU_BASELINE_DATE = '2026-12-14' as const;
/** 2026-12-14（EWY 除息前最后权益登记基线）KORU 流通股数。 */
export const KORU_BASELINE_SHARES = 111_298_482;
/** 2026-12-14 KORU 实物持有的 EWY 股数（不含 EWY SWAP 腿）。 */
export const KORU_BASELINE_EWY_SHARES = 2_832_553;
/** 2026-12-15 EWY 实际每股派息金额（USD）。 */
export const EWY_EXDIV_PER_SHARE_USD = 16.081677;
/** 锁定股息池总量（USD）= 2,832,553 × 16.081677 ≈ 45,552,201.47。 */
export const KORU_LOCKED_DIVIDEND_POOL_USD = KORU_BASELINE_EWY_SHARES * EWY_EXDIV_PER_SHARE_USD;
/** 常规费率与净投资收益赤字扣减（bp）。 */
export const KORU_EXPENSE_DEFICIT_BP = 60;
/** 悲观费率与赤字扣减（bp）。 */
export const KORU_PESSIMISTIC_DEFICIT_BP = 100;

export const MAX_KORU_CSV_BYTES = 256 * 1024;
const DEFAULT_FETCH_TIMEOUT_MS = 10_000;
export const KORU_DEFAULT_SUCCESS_COOLDOWN_MS = 30 * 60_000;
export const KORU_DEFAULT_FAILURE_COOLDOWN_MS = 5 * 60_000;
const STALE_AFTER_MS = 36 * 3_600_000;
const STALE_ON_ERROR_AFTER_MS = 2 * 3_600_000;

const ALERT_COOLDOWN_4H_MS = 4 * 3_600_000;
const ALERT_COOLDOWN_24H_MS = 24 * 3_600_000;
const ALERT_COOLDOWN_30D_MS = 30 * 86_400_000;

export const KORU_ALERT_THRESHOLDS = {
  entryMinDiscountBp: 50,
  entryMaxDiscountBp: 250,
  entryMinConservativeYieldBp: 150,
  entryMaxDilutionPct: 30,
  takeProfitRealizedPct: 85,
  fundingSpikePeriodBp: 25,
  fundingSpikeDailyBp: 75,
  dilutionTiersPct: [10, 15, 20, 30, 50] as readonly number[],
  rebalanceWindowStartBeforeCloseMin: 45,
  rebalanceWindowEndBeforeCloseMin: 2,
  rebalanceMinDriftPct: 2,
  rebalanceMinUsd: 50,
  rebalanceForceUsd: 500,
} as const;

const round2 = (v: number): number => Math.round(v * 100) / 100;
const round4 = (v: number): number => Math.round(v * 10_000) / 10_000;
const round6 = (v: number): number => Math.round(v * 1_000_000) / 1_000_000;

interface CsvCell {
  value: string;
  quoted: boolean;
}

function parseCsvCells(line: string): CsvCell[] {
  const fields: CsvCell[] = [];
  let current = '';
  let inQuotes = false;
  let quoted = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i]!;
    if (inQuotes) {
      if (ch === '"') {
        if (line[i + 1] === '"') {
          current += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        current += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
      quoted = true;
    } else if (ch === ',') {
      fields.push({ value: current, quoted });
      current = '';
      quoted = false;
    } else {
      current += ch;
    }
  }
  fields.push({ value: current, quoted });
  return fields;
}

function parseCsvLine(line: string): string[] {
  return parseCsvCells(line).map(cell => cell.value);
}

const STRICT_SHARES_NUMBER_RE = /^(?:\d+(?:\.\d+)?|\d{1,3}(?:,\d{3})+(?:\.\d+)?)$/;

function parseStrictSharesNumber(raw: string): number | null {
  const trimmed = raw.trim();
  if (!STRICT_SHARES_NUMBER_RE.test(trimmed)) return null;
  const n = Number(trimmed.replace(/,/g, ''));
  return Number.isFinite(n) && n > 0 ? n : null;
}

function collectUnquotedThousands(cells: readonly CsvCell[], startIdx: number, initial: string): string {
  let raw = initial;
  if (!/^\d{1,3}$/.test(raw) || cells[startIdx]?.quoted) return raw;
  for (let j = startIdx + 1; j < cells.length; j++) {
    const next = cells[j]!;
    if (next.quoted) break;
    const part = next.value.trim();
    if (/^\d{3}$/.test(part)) {
      raw += `,${part}`;
      continue;
    }
    if (/^\d{3}\.\d+$/.test(part)) {
      raw += `,${part}`;
      break;
    }
    if (raw.includes(',') && /^\d+(?:\.\d+)?$/.test(part)) {
      raw += `,${part}`;
    }
    break;
  }
  return raw;
}

function extractSharesOutstanding(lines: readonly string[]): number {
  let foundLabel = false;
  for (const line of lines) {
    if (!line.trim()) continue;
    const cells = parseCsvCells(line);
    for (let c = 0; c < cells.length; c++) {
      const cell = cells[c]!;
      const match = /shares\s+outstanding/i.exec(cell.value);
      if (!match) continue;
      foundLabel = true;
      const afterLabel = cell.value.slice(match.index + match[0].length).replace(/^[\s:=]+/, '').trim();
      let rawCandidate: string | null = null;
      if (afterLabel) {
        rawCandidate = collectUnquotedThousands(cells, c, afterLabel);
      } else {
        for (let k = c + 1; k < cells.length; k++) {
          const nextVal = cells[k]!.value.trim();
          if (nextVal) {
            rawCandidate = collectUnquotedThousands(cells, k, nextVal);
            break;
          }
        }
      }
      if (rawCandidate === null) {
        throw new Error('KORU.csv Shares Outstanding 数值无效');
      }
      const parsed = parseStrictSharesNumber(rawCandidate);
      if (parsed === null) {
        throw new Error('KORU.csv Shares Outstanding 数值无效');
      }
      return parsed;
    }
  }
  if (!foundLabel) {
    throw new Error('KORU.csv 缺少 Shares Outstanding 字段');
  }
  throw new Error('KORU.csv Shares Outstanding 数值无效');
}

function parseCsvNumber(raw: string | undefined): number | null {
  if (typeof raw !== 'string') return null;
  const cleaned = raw.trim().replace(/[$,%\s]/g, '');
  if (!cleaned) return null;
  const n = Number(cleaned);
  return Number.isFinite(n) ? n : null;
}

function parseTradeDateToYmd(raw: string | undefined): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  let year: number;
  let month: number;
  let day: number;
  const iso = /^(\d{4})-(\d{1,2})-(\d{1,2})(?:$|[\sT])/.exec(trimmed);
  const us = /^(\d{1,2})\/(\d{1,2})\/(\d{4})(?:$|\s)/.exec(trimmed);
  if (iso) {
    year = Number(iso[1]);
    month = Number(iso[2]);
    day = Number(iso[3]);
  } else if (us) {
    month = Number(us[1]);
    day = Number(us[2]);
    year = Number(us[3]);
  } else {
    return null;
  }
  if (!Number.isInteger(year) || !Number.isInteger(month) || !Number.isInteger(day)) return null;
  if (year < 2020 || year > 2100 || month < 1 || month > 12 || day < 1 || day > 31) return null;
  const check = new Date(Date.UTC(year, month - 1, day));
  if (check.getUTCFullYear() !== year || check.getUTCMonth() !== month - 1 || check.getUTCDate() !== day) {
    return null;
  }
  return `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
}

/**
 * 解析 Direxion KORU.csv：
 * - 限制体积 <= 256 KiB，去 UTF-8 BOM，拦截 HTML/JSON 等非 CSV 响应；
 * - 提取 Shares Outstanding 流通股数；
 * - 引号感知定位表头，严格筛选 AccountTicker=KORU & StockTicker=EWY 且 SecurityDescription 不含 SWAP 的实物持仓行。
 */
export function parseKoruHoldingsCsv(csvText: string, fetchedAt: number): KoruHoldingsSnapshot {
  if (typeof csvText !== 'string' || !csvText.trim()) {
    throw new Error('KORU.csv 内容为空');
  }
  if (Buffer.byteLength(csvText, 'utf8') > MAX_KORU_CSV_BYTES) {
    throw new Error(`KORU.csv 体积超过上限（${MAX_KORU_CSV_BYTES} 字节）`);
  }
  const normalized = csvText.replace(/^\uFEFF/, '');
  const trimmedStart = normalized.trimStart();
  if (/^(?:<!doctype\b|<html\b|<head\b|<body\b|<\?xml\b|\{)/i.test(trimmedStart)) {
    throw new Error('KORU.csv 返回非 CSV 内容（疑似 HTML/JSON 拦截页）');
  }

  const lines = normalized.split(/\r?\n/);
  const sharesOutstanding = extractSharesOutstanding(lines);
  const requiredCols = [
    'tradedate',
    'accountticker',
    'stockticker',
    'securitydescription',
    'shares',
    'marketvalue',
    'holdingspercent',
  ] as const;
  let headerIndex = -1;
  let colMap = new Map<string, number>();

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (!line.trim()) continue;
    const cells = parseCsvLine(line);
    const map = new Map<string, number>();
    for (let c = 0; c < cells.length; c++) {
      const key = cells[c]!.trim().toLowerCase().replace(/[\s_]+/g, '');
      if (key && !map.has(key)) map.set(key, c);
    }
    if (requiredCols.every(col => map.has(col))) {
      headerIndex = i;
      colMap = map;
      break;
    }
  }

  if (headerIndex < 0) {
    throw new Error('KORU.csv 缺少必需持仓表头列');
  }

  const idxDate = colMap.get('tradedate')!;
  const idxAccount = colMap.get('accountticker')!;
  const idxStock = colMap.get('stockticker')!;
  const idxDesc = colMap.get('securitydescription')!;
  const idxShares = colMap.get('shares')!;
  const idxValue = colMap.get('marketvalue')!;
  const idxWeight = colMap.get('holdingspercent')!;

  let tradeDate: string | null = null;
  let matchedRows = 0;
  let physicalEwyShares = 0;
  let physicalEwyMarketValueUsd = 0;
  let physicalEwyWeightPct = 0;

  for (let i = headerIndex + 1; i < lines.length; i++) {
    const line = lines[i]!;
    if (!line.trim()) continue;
    const cells = parseCsvLine(line);
    const account = (cells[idxAccount] ?? '').trim().toUpperCase();
    const stock = (cells[idxStock] ?? '').trim().toUpperCase();
    const desc = (cells[idxDesc] ?? '').trim();
    if (account !== 'KORU' || stock !== 'EWY') continue;
    if (desc.toUpperCase().includes('SWAP')) continue;

    const rowDate = parseTradeDateToYmd(cells[idxDate]);
    if (!rowDate) {
      throw new Error(`KORU.csv 实物 EWY 行交易日无效：${cells[idxDate] ?? ''}`);
    }
    const rowShares = parseCsvNumber(cells[idxShares]);
    const rowValue = parseCsvNumber(cells[idxValue]);
    const rowWeight = parseCsvNumber(cells[idxWeight]);
    if (rowShares === null || rowValue === null || rowWeight === null) {
      throw new Error('KORU.csv 实物 EWY 行包含非法数值');
    }
    if (!(rowShares > 0) || !(rowValue > 0) || !(rowWeight > 0)) {
      throw new Error('KORU.csv 实物 EWY 行数量/市值/占比须大于 0');
    }

    if (tradeDate === null || rowDate > tradeDate) tradeDate = rowDate;
    physicalEwyShares += rowShares;
    physicalEwyMarketValueUsd += rowValue;
    physicalEwyWeightPct += rowWeight;
    matchedRows++;
  }

  if (matchedRows === 0 || !tradeDate) {
    throw new Error('KORU.csv 未找到实物 EWY 持仓行（已排除 SWAP 腿）');
  }
  if (!(physicalEwyShares > 0) || !(physicalEwyMarketValueUsd > 0) || !(physicalEwyWeightPct > 0)) {
    throw new Error('KORU.csv 实物 EWY 汇总数值无效');
  }

  return {
    tradeDate,
    sharesOutstanding,
    physicalEwyShares,
    physicalEwyMarketValueUsd,
    physicalEwyWeightPct: round4(physicalEwyWeightPct),
    fetchedAt,
  };
}

export function isValidKoruHoldingsSnapshot(raw: unknown): raw is KoruHoldingsSnapshot {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return false;
  const obj = raw as Record<string, unknown>;
  return typeof obj.tradeDate === 'string'
    && parseTradeDateToYmd(obj.tradeDate) === obj.tradeDate
    && typeof obj.sharesOutstanding === 'number' && Number.isFinite(obj.sharesOutstanding) && obj.sharesOutstanding > 0
    && typeof obj.physicalEwyShares === 'number' && Number.isFinite(obj.physicalEwyShares) && obj.physicalEwyShares > 0
    && typeof obj.physicalEwyMarketValueUsd === 'number' && Number.isFinite(obj.physicalEwyMarketValueUsd) && obj.physicalEwyMarketValueUsd > 0
    && typeof obj.physicalEwyWeightPct === 'number' && Number.isFinite(obj.physicalEwyWeightPct) && obj.physicalEwyWeightPct > 0
    && typeof obj.fetchedAt === 'number' && Number.isFinite(obj.fetchedAt) && obj.fetchedAt > 0;
}

export async function readBoundedText(response: Response, maxBytes: number): Promise<string> {
  const headerLen = response.headers?.get?.('content-length');
  if (headerLen) {
    const parsedLen = Number(headerLen);
    if (Number.isFinite(parsedLen) && parsedLen > maxBytes) {
      throw new Error(`KORU.csv 响应头大小超过上限（${maxBytes} 字节）`);
    }
  }
  const body = response.body;
  if (body && typeof body.getReader === 'function') {
    const reader = body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value) {
          total += value.byteLength;
          if (total > maxBytes) {
            await reader.cancel().catch(() => {});
            throw new Error(`KORU.csv 体积超过上限（${maxBytes} 字节）`);
          }
          chunks.push(value);
        }
      }
    } finally {
      reader.releaseLock();
    }
    return Buffer.concat(chunks).toString('utf8');
  }
  const text = await response.text();
  if (Buffer.byteLength(text, 'utf8') > maxBytes) {
    throw new Error(`KORU.csv 体积超过上限（${maxBytes} 字节）`);
  }
  return text;
}

export interface KoruHoldingsFetcherState {
  snapshot: KoruHoldingsSnapshot | null;
  lastAttemptAt: number | null;
  lastError: string | null;
  isStale(nowMs: number): boolean;
}

export interface KoruHoldingsFetcher {
  refresh(signal: AbortSignal, opts?: { force?: boolean }): Promise<KoruHoldingsSnapshot | null>;
  state(): KoruHoldingsFetcherState;
}

export interface KoruHoldingsFetcherOptions {
  fetchImpl?: FetchLike;
  now?: () => number;
  url?: string;
  timeoutMs?: number;
  successCooldownMs?: number;
  failureCooldownMs?: number;
  initialSnapshot?: KoruHoldingsSnapshot | null;
  onSnapshot?: (snapshot: KoruHoldingsSnapshot) => void;
}

export function createKoruHoldingsFetcher(options: KoruHoldingsFetcherOptions = {}): KoruHoldingsFetcher {
  const fetchImpl: FetchLike = options.fetchImpl ?? ((url, init) => fetch(url, init));
  const now = options.now ?? Date.now;
  const url = options.url ?? KORU_HOLDINGS_CSV_URL;
  const timeoutMs = options.timeoutMs ?? DEFAULT_FETCH_TIMEOUT_MS;
  const successCooldownMs = options.successCooldownMs ?? KORU_DEFAULT_SUCCESS_COOLDOWN_MS;
  const failureCooldownMs = options.failureCooldownMs ?? KORU_DEFAULT_FAILURE_COOLDOWN_MS;
  const onSnapshot = options.onSnapshot;

  let snapshot: KoruHoldingsSnapshot | null = options.initialSnapshot && isValidKoruHoldingsSnapshot(options.initialSnapshot)
    ? options.initialSnapshot
    : null;
  let lastAttemptAt: number | null = null;
  let lastError: string | null = null;
  let inflight: Promise<KoruHoldingsSnapshot | null> | null = null;

  function isStale(nowMs: number): boolean {
    if (!snapshot) return true;
    const ageMs = nowMs - snapshot.fetchedAt;
    if (!Number.isFinite(ageMs) || ageMs < -5_000 || ageMs > STALE_AFTER_MS) return true;
    if (lastError !== null && ageMs > STALE_ON_ERROR_AFTER_MS) return true;
    return false;
  }

  async function refresh(signal: AbortSignal, opts?: { force?: boolean }): Promise<KoruHoldingsSnapshot | null> {
    if (signal.aborted) return snapshot;
    if (inflight) return inflight;
    const t = now();
    if (!opts?.force && lastAttemptAt !== null) {
      const cooldown = lastError !== null ? failureCooldownMs : successCooldownMs;
      if (t >= lastAttemptAt && t - lastAttemptAt < cooldown) {
        return snapshot;
      }
    }

    const run = (async (): Promise<KoruHoldingsSnapshot | null> => {
      const attemptAt = now();
      const combined = anySignal([signal], timeoutMs);
      try {
        const response = await fetchImpl(url, {
          method: 'GET',
          headers: { accept: 'text/csv,text/plain;q=0.9,*/*;q=0.1' },
          signal: combined,
        });
        if (!response.ok) {
          throw new Error(`HTTP ${response.status}`);
        }
        const text = await readBoundedText(response, MAX_KORU_CSV_BYTES);
        const parsed = parseKoruHoldingsCsv(text, now());
        snapshot = parsed;
        lastAttemptAt = attemptAt;
        lastError = null;
        try {
          onSnapshot?.(parsed);
        } catch {
          // 持久化回调异常不影响内存快照更新
        }
        return parsed;
      } catch (err) {
        if (signal.aborted) {
          return snapshot;
        }
        lastAttemptAt = attemptAt;
        lastError = sanitizeErrorText(err);
        return snapshot;
      } finally {
        inflight = null;
      }
    })();

    inflight = run;
    return run;
  }

  return {
    refresh,
    state: () => ({
      snapshot,
      lastAttemptAt,
      lastError,
      isStale,
    }),
  };
}

export interface ComputeKoruMonitorViewParams {
  holdings: KoruHoldingsSnapshot | null;
  holdingsStale: boolean;
  lastAttemptAt: number | null;
  lastError: string | null;
  koruQuote: ExDivLegQuote | null;
  ewyQuote: ExDivLegQuote | null;
  positions: readonly ExDivPosition[];
  maxQuoteAgeMs: number;
  nowMs: number;
  rebalanceConfig?: KoruRebalanceConfig;
}

function validPositive(v: number | null | undefined): number | null {
  return typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : null;
}

export function koruFundingMetrics(koruQuote: ExDivLegQuote | null, ewyQuote: ExDivLegQuote | null, nowMs: number) {
  const koruFundingRate = koruQuote && Number.isFinite(koruQuote.fundingRate) ? koruQuote.fundingRate : null;
  const koruFundingIntervalHours = currentFundingInterval(koruQuote, nowMs);
  const ewyFundingRate = ewyQuote && Number.isFinite(ewyQuote.fundingRate) ? ewyQuote.fundingRate : null;
  const ewyFundingIntervalHours = currentFundingInterval(ewyQuote, nowMs);
  const syntheticFundingCostBp = koruFundingRate !== null && ewyFundingRate !== null
    ? round2((-koruFundingRate + 3 * ewyFundingRate) * 10_000)
    : null;
  const dailySyntheticFundingCostBp = koruFundingRate !== null && koruFundingIntervalHours !== null
    && ewyFundingRate !== null && ewyFundingIntervalHours !== null
    ? round2(
      (-koruFundingRate * 10_000) * (24 / koruFundingIntervalHours)
      + (3 * ewyFundingRate * 10_000) * (24 / ewyFundingIntervalHours),
    )
    : null;
  return { koruFundingRate, koruFundingIntervalHours, ewyFundingRate, ewyFundingIntervalHours,
    syntheticFundingCostBp, dailySyntheticFundingCostBp };
}

export function computeKoruMonitorView(params: ComputeKoruMonitorViewParams): KoruMonitorView {
  const {
    holdings,
    holdingsStale,
    lastAttemptAt,
    lastError,
    koruQuote,
    ewyQuote,
    positions,
    maxQuoteAgeMs,
    nowMs,
    rebalanceConfig,
  } = params;

  const cutoffUtcMs = computeNyCutoffUtcMs(KORU_EX_DATE);
  const koruMid = validPositive(koruQuote?.mid);
  const koruIndexPrice = validPositive(koruQuote?.indexPrice);
  const ewyMid = validPositive(ewyQuote?.mid);
  const ewyIndexPrice = validPositive(ewyQuote?.indexPrice);

  const koruAt = koruQuote ? effectiveLegQuoteAt(koruQuote) : null;
  const ewyAt = ewyQuote ? effectiveLegQuoteAt(ewyQuote) : null;
  const koruAgeMs = koruAt !== null ? nowMs - koruAt : Infinity;
  const ewyAgeMs = ewyAt !== null ? nowMs - ewyAt : Infinity;
  const koruFresh = koruMid !== null && Number.isFinite(koruAgeMs) && koruAgeMs >= -5_000 && koruAgeMs <= maxQuoteAgeMs;
  const ewyFresh = ewyMid !== null && Number.isFinite(ewyAgeMs) && ewyAgeMs >= -5_000 && ewyAgeMs <= maxQuoteAgeMs;
  const quoteFresh = koruFresh && ewyFresh;

  // 1. 穿透估值（优先使用新鲜币安 KORU 指数价，缺席时回退 CSV 隐含净值）
  let valuation: KoruPenetrationValuation | null = null;
  let rawConservativeYieldBp: number | null = null;
  if (holdings) {
    let refPrice: number | null = null;
    let priceSource: 'binance_index' | 'csv_implied_nav' = 'csv_implied_nav';
    if (koruFresh && koruIndexPrice !== null) {
      refPrice = koruIndexPrice;
      priceSource = 'binance_index';
    } else {
      const impliedTotalNav = holdings.physicalEwyMarketValueUsd / (holdings.physicalEwyWeightPct / 100);
      const impliedNav = impliedTotalNav / holdings.sharesOutstanding;
      if (Number.isFinite(impliedNav) && impliedNav > 0) {
        refPrice = impliedNav;
        priceSource = 'csv_implied_nav';
      }
    }

    if (refPrice !== null) {
      const rawDilutionPct = ((holdings.sharesOutstanding - KORU_BASELINE_SHARES) / KORU_BASELINE_SHARES) * 100;
      const rawGrossPerShare = KORU_LOCKED_DIVIDEND_POOL_USD / holdings.sharesOutstanding;
      const rawGrossYieldBp = (rawGrossPerShare / refPrice) * 10_000;
      rawConservativeYieldBp = Math.max(0, rawGrossYieldBp - KORU_EXPENSE_DEFICIT_BP);
      const rawConservativeLowYieldBp = Math.max(0, rawGrossYieldBp - KORU_PESSIMISTIC_DEFICIT_BP);
      valuation = {
        baselineDate: KORU_BASELINE_DATE,
        baselineShares: KORU_BASELINE_SHARES,
        baselineEwyShares: KORU_BASELINE_EWY_SHARES,
        ewyExDivPerShareUsd: EWY_EXDIV_PER_SHARE_USD,
        lockedDividendPoolUsd: round6(KORU_LOCKED_DIVIDEND_POOL_USD),
        dilutionPct: round2(rawDilutionPct),
        referencePriceUsd: round6(refPrice),
        priceSource,
        grossPerShareUsd: round6(rawGrossPerShare),
        grossYieldBp: round2(rawGrossYieldBp),
        expenseDeficitBp: KORU_EXPENSE_DEFICIT_BP,
        pessimisticDeficitBp: KORU_PESSIMISTIC_DEFICIT_BP,
        conservativePerShareUsd: round6((rawConservativeYieldBp / 10_000) * refPrice),
        conservativeYieldBp: round2(rawConservativeYieldBp),
        conservativeLowPerShareUsd: round6((rawConservativeLowYieldBp / 10_000) * refPrice),
        conservativeLowYieldBp: round2(rawConservativeLowYieldBp),
      };
    }
  }

  // 2. 盘口贴水、兑现进度与合成资金费成本（空 1x KORU + 多 3x EWY，正值=净付）
  const rawBasisBp = koruMid !== null && koruIndexPrice !== null
    ? ((koruMid - koruIndexPrice) / koruIndexPrice) * 10_000
    : null;
  const koruBasisBp = rawBasisBp !== null ? round2(rawBasisBp) : null;
  const discountRealizedPct = rawBasisBp !== null && rawConservativeYieldBp !== null && rawConservativeYieldBp > 0
    ? round2(Math.max(0, (-rawBasisBp / rawConservativeYieldBp) * 100))
    : null;

  const quoteReceivedAt = koruAt !== null && ewyAt !== null
    ? Math.min(koruAt, ewyAt)
    : koruAt ?? ewyAt ?? null;

  const market: KoruMarketMetrics = {
    quoteFresh,
    koruMid,
    koruIndexPrice,
    ewyMid,
    ewyIndexPrice,
    koruBasisBp,
    discountRealizedPct,
    ...koruFundingMetrics(koruQuote, ewyQuote, nowMs),
    quoteReceivedAt,
  };

  // 3. 美股收盘窗口与双腿新鲜指数价 EWY 调仓建议（严禁使用合约 mid/markPrice 替代）
  const closeInfo = nyseMarketCloseInfo(nowMs);
  const windowStartMin = rebalanceConfig?.windowStartBeforeCloseMin ?? KORU_ALERT_THRESHOLDS.rebalanceWindowStartBeforeCloseMin;
  const windowEndMin = rebalanceConfig?.windowEndBeforeCloseMin ?? KORU_ALERT_THRESHOLDS.rebalanceWindowEndBeforeCloseMin;
  const minDeltaUsd = rebalanceConfig?.minDeltaUsd ?? KORU_ALERT_THRESHOLDS.rebalanceMinUsd;
  const minDriftPct = rebalanceConfig?.minDriftPct ?? KORU_ALERT_THRESHOLDS.rebalanceMinDriftPct;
  const forceDeltaUsd = rebalanceConfig?.forceDeltaUsd ?? KORU_ALERT_THRESHOLDS.rebalanceForceUsd;
  const inCloseWindow = closeInfo.isTradingDay
    && closeInfo.closeUtcMs !== null
    && nowMs >= closeInfo.closeUtcMs - windowStartMin * 60_000
    && nowMs <= closeInfo.closeUtcMs - windowEndMin * 60_000;

  const matchingOpen = positions.filter(p =>
    p.status === 'open'
    && p.leg1Symbol === 'KORUUSDT' && p.leg1Side === 'short'
    && p.leg2Symbol === 'EWYUSDT' && p.leg2Side === 'long',
  );
  const liveMatching = matchingOpen.filter(p => p.mode === 'live');
  const shadowMatching = matchingOpen.filter(p => p.mode === 'shadow');
  const activeGroup = liveMatching.length > 0 ? liveMatching : shadowMatching;
  const positionMode: 'live' | 'shadow' | null = liveMatching.length > 0
    ? 'live'
    : shadowMatching.length > 0
      ? 'shadow'
      : null;

  let koruShortQty = 0;
  let ewyLongQty = 0;
  for (const pos of activeGroup) {
    const q1 = Number(pos.leg1Qty);
    const q2 = Number(pos.leg2Qty);
    if (Number.isFinite(q1) && q1 > 0) koruShortQty += q1;
    if (Number.isFinite(q2) && q2 > 0) ewyLongQty += q2;
  }

  let rebalance: KoruRebalanceAdvice;
  if (activeGroup.length === 0 || !(koruShortQty > 0)) {
    rebalance = {
      ...closeInfo,
      inCloseWindow,
      positionMode: null,
      positionCount: 0,
      koruShortQty: 0,
      ewyLongQty: 0,
      targetEwyIndexNotionalUsd: null,
      currentEwyIndexNotionalUsd: null,
      deltaEwyUsd: null,
      deltaEwyShares: null,
      driftPct: null,
      action: 'no_position',
    };
  } else if (!quoteFresh || koruIndexPrice === null || ewyIndexPrice === null) {
    rebalance = {
      ...closeInfo,
      inCloseWindow,
      positionMode,
      positionCount: activeGroup.length,
      koruShortQty: round4(koruShortQty),
      ewyLongQty: round4(ewyLongQty),
      targetEwyIndexNotionalUsd: null,
      currentEwyIndexNotionalUsd: null,
      deltaEwyUsd: null,
      deltaEwyShares: null,
      driftPct: null,
      action: 'index_unavailable',
    };
  } else {
    const rawTarget = 3 * koruShortQty * koruIndexPrice;
    const rawCurrent = ewyLongQty * ewyIndexPrice;
    const rawDeltaUsd = rawTarget - rawCurrent;
    const rawDeltaShares = rawDeltaUsd / ewyIndexPrice;
    const rawDriftPct = rawTarget > 0 ? (rawDeltaUsd / rawTarget) * 100 : 0;
    const needRebalance =
      (Math.abs(rawDeltaUsd) >= minDeltaUsd
        && Math.abs(rawDriftPct) >= minDriftPct)
      || Math.abs(rawDeltaUsd) >= forceDeltaUsd;
    const action: KoruRebalanceAdvice['action'] = needRebalance
      ? (rawDeltaUsd > 0 ? 'add_long_ewy' : 'reduce_long_ewy')
      : 'hold';
    rebalance = {
      ...closeInfo,
      inCloseWindow,
      positionMode,
      positionCount: activeGroup.length,
      koruShortQty: round4(koruShortQty),
      ewyLongQty: round4(ewyLongQty),
      targetEwyIndexNotionalUsd: round2(rawTarget),
      currentEwyIndexNotionalUsd: round2(rawCurrent),
      deltaEwyUsd: round2(rawDeltaUsd),
      deltaEwyShares: round4(rawDeltaShares),
      driftPct: round2(rawDriftPct),
      action,
    };
  }

  return {
    eventId: KORU_EVENT_ID,
    exDate: KORU_EX_DATE,
    cutoffUtcMs,
    holdings,
    holdingsStale,
    lastAttemptAt,
    lastError,
    valuation,
    market,
    rebalance,
    computedAt: nowMs,
  };
}

export interface KoruAlertEmitted {
  category: 'exdiv-arb-fault' | 'exdiv-arb-progress';
  key: string;
  text: string;
}

export interface KoruAlertCandidate {
  category: 'exdiv-arb-fault' | 'exdiv-arb-progress';
  key: string;
  extraKeys: readonly string[];
  cooldownMs: number;
  text: string;
  expiresAt: number;
}

export interface EvaluateKoruMonitorAlertsParams {
  view: KoruMonitorView;
  alertOpportunityEnabled: boolean;
  settingsMode: ExDivMode;
  nowMs: number;
  wasAlertSentRecently: (key: string, cooldownMs: number, nowMs: number) => boolean;
  markAlertSent: (key: string, nowMs: number) => void;
  notify: (category: 'exdiv-arb-fault' | 'exdiv-arb-progress', text: string) => void;
  /** 可选可靠交接回调（#240）：持久待交接 -> notifyOnce -> 成功后再写冷却。返回是否已成功交接。 */
  emitAlert?: (alert: KoruAlertCandidate) => boolean;
}

export function evaluateKoruMonitorAlerts(params: EvaluateKoruMonitorAlertsParams): KoruAlertEmitted[] {
  const {
    view,
    alertOpportunityEnabled,
    settingsMode,
    nowMs,
    wasAlertSentRecently,
    markAlertSent,
    notify,
    emitAlert,
  } = params;

  if (!alertOpportunityEnabled || nowMs >= view.cutoffUtcMs) return [];

  const emitted: KoruAlertEmitted[] = [];
  const { market, valuation, rebalance, holdings, holdingsStale } = view;
  const emit = (
    category: 'exdiv-arb-fault' | 'exdiv-arb-progress',
    key: string,
    text: string,
    cooldownMs: number,
    extraKeys: readonly string[] = [],
    expiresAt: number = view.cutoffUtcMs,
  ) => {
    if (emitAlert) {
      if (emitAlert({ category, key, extraKeys, cooldownMs, text, expiresAt })) {
        emitted.push({ category, key, text });
      }
      return;
    }
    notify(category, text);
    markAlertSent(key, nowMs);
    for (const k of extraKeys) markAlertSent(k, nowMs);
    emitted.push({ category, key, text });
  };

  // 1. 贴水起跑建仓提醒
  if (
    market.quoteFresh
    && market.koruIndexPrice !== null && market.koruIndexPrice > 0
    && valuation !== null && !holdingsStale
    && valuation.conservativeYieldBp >= KORU_ALERT_THRESHOLDS.entryMinConservativeYieldBp
    && valuation.dilutionPct < KORU_ALERT_THRESHOLDS.entryMaxDilutionPct
    && market.koruBasisBp !== null
    && market.koruBasisBp <= -KORU_ALERT_THRESHOLDS.entryMinDiscountBp
    && market.koruBasisBp > -KORU_ALERT_THRESHOLDS.entryMaxDiscountBp
    && (market.discountRealizedPct ?? 0) < KORU_ALERT_THRESHOLDS.takeProfitRealizedPct
  ) {
    const key = `koru:entry-frontrun:${view.exDate}`;
    if (!wasAlertSentRecently(key, ALERT_COOLDOWN_4H_MS, nowMs)) {
      const fundingText = market.syntheticFundingCostBp !== null && market.dailySyntheticFundingCostBp !== null
        ? `；合成资金费单期 ${market.syntheticFundingCostBp >= 0 ? '净付' : '净收'} ${Math.abs(market.syntheticFundingCostBp).toFixed(1)} bp（日化 ${market.dailySyntheticFundingCostBp >= 0 ? '净付' : '净收'} ${Math.abs(market.dailySyntheticFundingCostBp).toFixed(1)} bp）`
        : '';
      emit(
        'exdiv-arb-progress',
        key,
        `【KORU 贴水起跑观察 · ${view.exDate}】KORUUSDT 相对指数价贴水 ${market.koruBasisBp.toFixed(1)} bp（已兑现保守估值 ${(market.discountRealizedPct ?? 0).toFixed(1)}%）；实物穿透保守估值 $${valuation.conservativeLowPerShareUsd.toFixed(4)}–$${valuation.conservativePerShareUsd.toFixed(4)}/股（+${valuation.conservativeLowYieldBp.toFixed(0)}–${valuation.conservativeYieldBp.toFixed(0)} bp，较 12/14 稀释 ${valuation.dilutionPct >= 0 ? '+' : ''}${valuation.dilutionPct.toFixed(2)}%）${fundingText}。仅供人工决策，不自动开仓。`,
        ALERT_COOLDOWN_4H_MS,
      );
    }
  }

  // 2. 贴水吃满止盈提醒
  if (
    market.quoteFresh
    && market.koruIndexPrice !== null && market.koruIndexPrice > 0
    && valuation !== null && !holdingsStale
    && valuation.conservativeYieldBp > 0
    && market.discountRealizedPct !== null
    && market.discountRealizedPct >= KORU_ALERT_THRESHOLDS.takeProfitRealizedPct
  ) {
    const key = `koru:take-profit:${view.exDate}`;
    if (!wasAlertSentRecently(key, ALERT_COOLDOWN_4H_MS, nowMs)) {
      emit(
        'exdiv-arb-progress',
        key,
        `【KORU 贴水吃满止盈观察 · ${view.exDate}】KORUUSDT 盘口贴水 ${market.koruBasisBp !== null ? market.koruBasisBp.toFixed(1) : '—'} bp，已兑现保守穿透估值 ${market.discountRealizedPct.toFixed(1)}%（阈值 ≥${KORU_ALERT_THRESHOLDS.takeProfitRealizedPct}%，保守收益率 +${valuation.conservativeYieldBp.toFixed(0)} bp），可结合仓位考虑分批止盈平仓。`,
        ALERT_COOLDOWN_4H_MS,
      );
    }
  }

  // 3. 合成资金费飙升告警（高优 fault）
  if (
    market.quoteFresh
    && (
      (market.syntheticFundingCostBp !== null && market.syntheticFundingCostBp >= KORU_ALERT_THRESHOLDS.fundingSpikePeriodBp)
      || (market.dailySyntheticFundingCostBp !== null && market.dailySyntheticFundingCostBp >= KORU_ALERT_THRESHOLDS.fundingSpikeDailyBp)
    )
  ) {
    const key = `koru:funding-spike:${view.exDate}`;
    if (!wasAlertSentRecently(key, ALERT_COOLDOWN_4H_MS, nowMs)) {
      const koruBp = market.koruFundingRate !== null ? (market.koruFundingRate * 10_000).toFixed(1) : '—';
      const ewyBp = market.ewyFundingRate !== null ? (market.ewyFundingRate * 10_000).toFixed(1) : '—';
      emit(
        'exdiv-arb-fault',
        key,
        `【KORU/EWY 合成资金费飙升 · ${view.exDate}】空 1x KORU + 多 3x EWY 单期净付 ${market.syntheticFundingCostBp !== null ? market.syntheticFundingCostBp.toFixed(1) : '—'} bp（日化净付 ${market.dailySyntheticFundingCostBp !== null ? market.dailySyntheticFundingCostBp.toFixed(1) : '—'} bp）；当前 KORU 费率 ${koruBp} bp/${market.koruFundingIntervalHours ?? '?'}h，EWY 费率 ${ewyBp} bp/${market.ewyFundingIntervalHours ?? '?'}h，请注意持仓成本侵蚀。`,
        ALERT_COOLDOWN_4H_MS,
      );
    }
  }

  // 4. 份额显著稀释提醒（阶梯防回退，跨多档仅发最高档并封存全部 <= 该档）
  if (valuation !== null && holdings !== null && !holdingsStale) {
    const newTiers = KORU_ALERT_THRESHOLDS.dilutionTiersPct.filter(tier =>
      valuation.dilutionPct >= tier
      && !wasAlertSentRecently(`koru:dilution:${view.exDate}:tier:${tier}`, ALERT_COOLDOWN_30D_MS, nowMs),
    );
    if (newTiers.length > 0) {
      const maxNewTier = newTiers[newTiers.length - 1]!;
      const mainKey = `koru:dilution:${view.exDate}:tier:${maxNewTier}`;
      const lowerKeys = KORU_ALERT_THRESHOLDS.dilutionTiersPct
        .filter(t => t < maxNewTier)
        .map(t => `koru:dilution:${view.exDate}:tier:${t}`);
      emit(
        'exdiv-arb-progress',
        mainKey,
        `【KORU 份额稀释预警 ≥${maxNewTier}% · ${holdings.tradeDate}】流通股数增至 ${Math.round(holdings.sharesOutstanding).toLocaleString('en-US')}（较 12/14 稀释 +${valuation.dilutionPct.toFixed(2)}%）；锁定 EWY 股息池毛穿透降至 $${valuation.grossPerShareUsd.toFixed(4)}/股，扣 60–100 bp 保守估值 $${valuation.conservativeLowPerShareUsd.toFixed(4)}–$${valuation.conservativePerShareUsd.toFixed(4)}/股（+${valuation.conservativeLowYieldBp.toFixed(0)}–${valuation.conservativeYieldBp.toFixed(0)} bp）。`,
        ALERT_COOLDOWN_30D_MS,
        lowerKeys,
      );
    }
  }

  // 5. 美股收盘前 EWY 指数价调仓提醒
  if (
    rebalance.isTradingDay
    && rebalance.inCloseWindow
    && (rebalance.action === 'add_long_ewy' || rebalance.action === 'reduce_long_ewy')
    && (rebalance.positionMode === 'live' || settingsMode === 'shadow')
    && rebalance.closeUtcMs !== null
    && rebalance.deltaEwyUsd !== null
    && rebalance.deltaEwyShares !== null
    && rebalance.driftPct !== null
  ) {
    const key = `koru:rebalance:${rebalance.nyDate}`;
    if (!wasAlertSentRecently(key, ALERT_COOLDOWN_24H_MS, nowMs)) {
      const minsLeft = Math.max(0, Math.round((rebalance.closeUtcMs - nowMs) / 60_000));
      const modeText = rebalance.positionMode === 'live' ? '实盘' : 'Shadow 模拟盘';
      const dirText = rebalance.action === 'add_long_ewy' ? '加多' : '减多';
      const earlyText = rebalance.isEarlyClose ? '（注意：今日美股提前 13:00 ET 收盘）' : '';
      emit(
        'exdiv-arb-progress',
        key,
        `【KORU/EWY 收盘前调仓建议 · ${rebalance.nyDate}】模式：${modeText}（${rebalance.positionCount} 笔活跃仓位），距美股收盘约 ${minsLeft} 分钟${earlyText}；按双腿币安指数价核算，建议${dirText} EWYUSDT $${Math.abs(rebalance.deltaEwyUsd).toFixed(2)}（约 ${Math.abs(rebalance.deltaEwyShares).toFixed(4)} 股，敞口偏离 ${rebalance.driftPct >= 0 ? '+' : ''}${rebalance.driftPct.toFixed(2)}%）。`,
        ALERT_COOLDOWN_24H_MS,
        [],
        Math.min(view.cutoffUtcMs, rebalance.closeUtcMs),
      );
    }
  }

  return emitted;
}
