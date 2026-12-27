// Hyperliquid 外部套利公开只读同步器（docs/analytics.md）：
// - 必拉四类公开接口：userFillsByTime + userTwapSliceFills（补齐被前者遗漏的 TWAP 切片成交，按 tid 去重）+ userFunding + portfolio
// - 严守 L093（满页超上限显式标 truncated）与 L206（使用 anySignal，绝不使用 AbortSignal.any）
import { anySignal } from '../../../any-signal.mjs';
import { readJsonResponse } from '../../../vendor/response.mjs';
import { errorSummary, finiteNum, isObj, parseDecimalNum, round2, round4, strOrNull } from '../types.ts';
import { savePrefix, timeWindows } from './time-windows.ts';
import { addressHash, type ExternalArbStore } from './store.ts';
import {
  maskEvmAddress,
  normalizeEvmAddress,
  type CalibrationCompleteness,
  type ExternalArbStrategy,
  type MartingaleRiskLevel,
  type SpotPerpMatchedPair,
  type SyncCursorRecord,
  type VenueAccountSnapshotRow,
  type VenueFillRow,
  type VenueFundingRow,
} from './types.ts';

const HL_INFO_URL = 'https://api.hyperliquid.xyz/info';
const REQUEST_TIMEOUT_MS = 12_000;
const MAX_BYTES = 4 * 1024 * 1024;
const MAX_PAGES = 25;
const FILLS_PAGE_CAP = 2_000;
const FUNDING_PAGE_CAP = 500;
const OVERLAP_MS = 10 * 60_000;
const SPACING_MS = 250;
const RATE_LIMIT_COOLDOWN_MS = 60_000;

const USD_FEE_TOKENS = new Set(['USDC', 'USD', 'USDT', 'USDE', 'USDG', 'USDH']);
const HL_STABLE_COINS = new Set(['USDC', 'USD', 'USDT', 'USDT0', 'USDE', 'USDH', 'FEUSD', 'USDG']);
export const HL_HIP3_DEXES = ['xyz', 'io', 'para'] as const;
export const MAX_HL_SUBACCOUNTS = 128;
export const HL_MARTINGALE_WATCH_LEVERAGE = 1.25;
export const HL_MARTINGALE_CRITICAL_LEVERAGE = 3.0;
export const HL_CALIBRATION_REFRESH_MS = 30 * 60_000;
const HL_CALIBRATION_BUDGET_MS = 45_000;

const WRAPPED_SPOT_TO_UNDERLYING: Record<string, string> = {
  UBTC: 'BTC',
  UETH: 'ETH',
  USOL: 'SOL',
  UPUMP: 'PUMP',
  UFART: 'FARTCOIN',
  UBONK: 'BONK',
  UPEPE: 'kPEPE',
  USUI: 'SUI',
  UAPT: 'APT',
  UXRP: 'XRP',
  UDOGE: 'DOGE',
  ULINK: 'LINK',
  UAVAX: 'AVAX',
  UAAVE: 'AAVE',
  UENA: 'ENA',
};

export function normalizeHlUnderlying(coin: string): string {
  const trimmed = coin.trim();
  const stripped = trimmed.includes(':') ? trimmed.slice(trimmed.indexOf(':') + 1) : trimmed;
  const upper = stripped.toUpperCase();
  return WRAPPED_SPOT_TO_UNDERLYING[upper] ?? upper;
}

export function classifyHlMartingaleRisk(
  potentialLeverage: number | null,
  restingOpenOrdersUsd = 0,
  equityUsd: number | null = null,
): MartingaleRiskLevel {
  if (restingOpenOrdersUsd > 0 && (equityUsd === null || equityUsd <= 0)) {
    return 'critical';
  }
  if (potentialLeverage === null) return 'none';
  if (!Number.isFinite(potentialLeverage) || potentialLeverage > HL_MARTINGALE_CRITICAL_LEVERAGE) {
    return 'critical';
  }
  if (potentialLeverage > HL_MARTINGALE_WATCH_LEVERAGE) {
    return 'watch';
  }
  return 'none';
}

class HyperliquidRateLimitError extends Error {
  constructor() { super('Hyperliquid 公开接口触发 429 限流，已进入 60 秒冷却'); }
}

function isTimeoutReason(reason: unknown): boolean {
  if (!reason || typeof reason !== 'object') return false;
  return (reason as { name?: unknown }).name === 'TimeoutError';
}

function isTimeoutAbort(signal?: AbortSignal, err?: unknown): boolean {
  return isTimeoutReason(err) || Boolean(signal?.aborted && isTimeoutReason(signal.reason));
}

export function classifyHyperliquidCoin(coin: string): ExternalArbStrategy | null {
  const normalized = coin.trim().toLowerCase();
  if (!normalized) return null;
  if (/(?:^|:)(?:anth|ant|anthropic)$/.test(normalized)) return 'ant-arb';
  if (/(?:^|:)strc$/.test(normalized)) return 'apyx-onchain-arb';
  return null;
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve, reject) => {
    if (signal?.aborted) { reject(signal.reason ?? new Error('aborted')); return; }
    const onAbort = () => { clearTimeout(timer); reject(signal?.reason ?? new Error('aborted')); };
    const timer = setTimeout(() => { signal?.removeEventListener('abort', onAbort); resolve(); }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

async function withTimedSignal<T>(
  signal: AbortSignal | undefined,
  timeoutMs: number,
  fn: (limit: AbortSignal) => Promise<T>,
): Promise<T> {
  const done = new AbortController();
  const limit = anySignal([signal, done.signal], timeoutMs);
  try {
    return await fn(limit);
  } finally {
    done.abort();
  }
}

async function postHl(
  body: Record<string, unknown>,
  fetcher: typeof fetch,
  signal?: AbortSignal,
): Promise<unknown> {
  return withTimedSignal(signal, REQUEST_TIMEOUT_MS, async limit => {
    const response = await fetcher(HL_INFO_URL, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
      redirect: 'manual',
      cache: 'no-store',
      signal: limit,
    });
    if (response.status === 429) {
      void response.body?.cancel().catch(() => {});
      throw new HyperliquidRateLimitError();
    }
    if (response.redirected || !response.ok) {
      void response.body?.cancel().catch(() => {});
      throw new Error(`Hyperliquid 读取失败（HTTP ${response.status}）`);
    }
    return readJsonResponse(response, { maxBytes: MAX_BYTES, signal: limit });
  });
}

function parseHlFill(
  raw: unknown,
  wHash: string,
  accountRef: string,
  sourceKind: 'fill' | 'twap_slice',
): VenueFillRow | null {
  if (!isObj(raw)) return null;
  const f = isObj(raw.fill) ? raw.fill : raw;
  const coin = strOrNull(f.coin);
  if (!coin) return null;
  const strategy = classifyHyperliquidCoin(coin);
  if (!strategy) return null;
  const time = finiteNum(f.time);
  const sz = strOrNull(f.sz) ?? (finiteNum(f.sz) !== null ? String(f.sz) : null);
  const px = strOrNull(f.px) ?? (finiteNum(f.px) !== null ? String(f.px) : null);
  const sideRaw = strOrNull(f.side)?.toUpperCase();
  if (time === null || !sz || !px || (sideRaw !== 'B' && sideRaw !== 'A')) return null;

  const tid = finiteNum(f.tid) ?? strOrNull(f.tid);
  const hash = strOrNull(f.hash);
  const fillKey = tid !== null
    ? `hl:${wHash}:${String(tid)}`
    : `hl:${wHash}:h:${hash ?? 'nohash'}:${coin}:${time}:${sz}:${px}`;

  const closedPnl = parseDecimalNum(f.closedPnl);
  const rawFee = parseDecimalNum(f.fee);
  const feeToken = (strOrNull(f.feeToken) ?? 'USDC').toUpperCase();
  const feeUsd = rawFee === null
    ? null
    : (rawFee === 0 || USD_FEE_TOKENS.has(feeToken) ? rawFee : null);
  const oid = finiteNum(f.oid) ?? strOrNull(f.oid);

  return {
    fillKey,
    strategy,
    venue: 'hyperliquid',
    accountRef,
    walletHash: wHash,
    symbol: coin,
    side: sideRaw === 'B' ? 'buy' : 'sell',
    qty: sz,
    price: px,
    realizedPnlUsd: closedPnl,
    feeUsd,
    feeAsset: feeToken,
    orderId: oid !== null ? String(oid) : null,
    txHash: hash,
    sourceKind,
    tsMs: Math.trunc(time),
    credentialRev: null,
  };
}

function parseHlFunding(raw: unknown, wHash: string, accountRef: string): VenueFundingRow | null {
  if (!isObj(raw) || !isObj(raw.delta)) return null;
  const coin = strOrNull(raw.delta.coin);
  if (!coin) return null;
  const strategy = classifyHyperliquidCoin(coin);
  if (!strategy) return null;
  const time = finiteNum(raw.time);
  const usdc = parseDecimalNum(raw.delta.usdc);
  if (time === null || usdc === null) return null;
  const hash = strOrNull(raw.hash) ?? 'nohash';
  return {
    fundingKey: `hl:${wHash}:${hash}:${coin}:${Math.trunc(time)}`,
    strategy,
    venue: 'hyperliquid',
    accountRef,
    walletHash: wHash,
    symbol: coin,
    amountUsd: usdc,
    asset: 'USDC',
    tsMs: Math.trunc(time),
    credentialRev: null,
  };
}

interface ParsedHlPortfolioMetrics {
  hasEntries: boolean;
  hasAllTime: boolean;
  allTimePnlUsd: number | null;
  hasPerpAllTime: boolean;
  perpAllTimePnlUsd: number | null;
  latestAccountValueUsd: number | null;
}

export function parseHlPortfolioMetrics(raw: unknown): ParsedHlPortfolioMetrics | null {
  if (!Array.isArray(raw)) return null;
  if (raw.length === 0) {
    return {
      hasEntries: false,
      hasAllTime: false,
      allTimePnlUsd: null,
      hasPerpAllTime: false,
      perpAllTimePnlUsd: null,
      latestAccountValueUsd: null,
    };
  }
  let hasAllTime = false;
  let allTimePnlUsd: number | null = null;
  let hasPerpAllTime = false;
  let perpAllTimePnlUsd: number | null = null;
  let dayAv: number | null = null;
  let allTimeAv: number | null = null;

  for (const entry of raw) {
    if (!Array.isArray(entry) || entry.length < 2 || typeof entry[0] !== 'string' || !isObj(entry[1])) {
      continue;
    }
    const win = entry[0];
    const stats = entry[1];
    const pnlHist = Array.isArray(stats.pnlHistory) ? stats.pnlHistory : null;
    const avHist = Array.isArray(stats.accountValueHistory) ? stats.accountValueHistory : null;

    const readLastSeriesVal = (series: unknown[] | null): { present: boolean; val: number | null } => {
      if (!series) return { present: false, val: null };
      if (series.length === 0) return { present: true, val: 0 };
      const last = series[series.length - 1];
      if (!Array.isArray(last) || last.length < 2) return { present: false, val: null };
      const num = parseDecimalNum(last[1]);
      return { present: num !== null, val: num };
    };

    if (win === 'allTime') {
      const p = readLastSeriesVal(pnlHist);
      if (p.present) {
        hasAllTime = true;
        allTimePnlUsd = p.val;
      }
      const av = readLastSeriesVal(avHist);
      if (av.val !== null) allTimeAv = av.val;
    } else if (win === 'perpAllTime') {
      const p = readLastSeriesVal(pnlHist);
      if (p.present) {
        hasPerpAllTime = true;
        perpAllTimePnlUsd = p.val;
      }
    } else if (win === 'day') {
      const av = readLastSeriesVal(avHist);
      if (av.val !== null) dayAv = av.val;
    }
  }

  return {
    hasEntries: true,
    hasAllTime,
    allTimePnlUsd,
    hasPerpAllTime,
    perpAllTimePnlUsd,
    latestAccountValueUsd: dayAv ?? allTimeAv,
  };
}

function parseHlPortfolioSnapshot(
  raw: unknown,
  wHash: string,
  accountRef: string,
  nowMs: number,
): VenueAccountSnapshotRow | null {
  if (!Array.isArray(raw)) return null;
  for (const entry of raw) {
    if (!Array.isArray(entry) || entry.length < 2 || entry[0] !== 'allTime') continue;
    const stats = entry[1];
    if (!isObj(stats) || !Array.isArray(stats.pnlHistory) || stats.pnlHistory.length === 0) continue;
    const last = stats.pnlHistory[stats.pnlHistory.length - 1];
    if (!Array.isArray(last) || last.length < 2) continue;
    const pnl = parseDecimalNum(last[1]);
    if (pnl === null) continue;
    return {
      snapshotKey: `hl:${wHash}:allTime`,
      strategy: 'shared',
      venue: 'hyperliquid',
      accountRef,
      walletHash: wHash,
      symbol: 'ALL_TIME',
      positionQty: null,
      realizedPnlUsd: pnl,
      unrealizedPnlUsd: null,
      note: 'Hyperliquid 官方全账户累计盈亏参考（含全部币种，用于对账核验）',
      observedAt: nowMs,
    };
  }
  return null;
}

interface ParsedClearinghouseSlice {
  ok: boolean;
  accountValueUsd: number;
  unrealizedPnlUsd: number;
  longUsd: number;
  shortUsd: number;
  positions: Array<{
    coin: string;
    underlying: string;
    szi: number;
    notionalUsd: number;
    impliedPx: number | null;
  }>;
}

const HL_SHARED_ABSTRACTION_MODES = new Set(['unifiedAccount', 'portfolioMargin']);

function parseHlClearinghouseState(raw: unknown): ParsedClearinghouseSlice {
  if (Array.isArray(raw) && raw.length === 0) {
    return { ok: true, accountValueUsd: 0, unrealizedPnlUsd: 0, longUsd: 0, shortUsd: 0, positions: [] };
  }
  if (!isObj(raw) || 'error' in raw) {
    return { ok: false, accountValueUsd: 0, unrealizedPnlUsd: 0, longUsd: 0, shortUsd: 0, positions: [] };
  }
  const summary = isObj(raw.marginSummary) ? raw.marginSummary : (isObj(raw.crossMarginSummary) ? raw.crossMarginSummary : null);
  const accountValueUsd = summary ? (parseDecimalNum(summary.accountValue) ?? 0) : 0;
  if (raw.assetPositions !== undefined && !Array.isArray(raw.assetPositions)) {
    return { ok: false, accountValueUsd: 0, unrealizedPnlUsd: 0, longUsd: 0, shortUsd: 0, positions: [] };
  }
  let unrealizedPnlUsd = 0;
  let longUsd = 0;
  let shortUsd = 0;
  const positions: ParsedClearinghouseSlice['positions'] = [];
  for (const item of (raw.assetPositions ?? []) as unknown[]) {
    if (!isObj(item)) {
      return { ok: false, accountValueUsd: 0, unrealizedPnlUsd: 0, longUsd: 0, shortUsd: 0, positions: [] };
    }
    const pos = isObj(item.position) ? item.position : item;
    const coin = strOrNull(pos.coin);
    const szi = parseDecimalNum(pos.szi);
    if (!coin || szi === null) {
      return { ok: false, accountValueUsd: 0, unrealizedPnlUsd: 0, longUsd: 0, shortUsd: 0, positions: [] };
    }
    if (szi === 0) continue;
    const upnl = parseDecimalNum(pos.unrealizedPnl);
    if (upnl !== null) unrealizedPnlUsd += upnl;
    const posVal = parseDecimalNum(pos.positionValue);
    const entryPx = parseDecimalNum(pos.entryPx);
    const notionalUsd = posVal !== null
      ? Math.abs(posVal)
      : (entryPx !== null ? Math.abs(szi * entryPx) : null);
    if (notionalUsd === null || !Number.isFinite(notionalUsd)) {
      return { ok: false, accountValueUsd: 0, unrealizedPnlUsd: 0, longUsd: 0, shortUsd: 0, positions: [] };
    }
    if (szi > 0) longUsd += notionalUsd;
    else shortUsd += notionalUsd;
    const impliedPx = Math.abs(szi) > 1e-12 && notionalUsd > 0
      ? notionalUsd / Math.abs(szi)
      : (entryPx !== null && entryPx > 0 ? entryPx : null);
    positions.push({
      coin,
      underlying: normalizeHlUnderlying(coin),
      szi,
      notionalUsd,
      impliedPx,
    });
  }
  return { ok: true, accountValueUsd, unrealizedPnlUsd, longUsd, shortUsd, positions };
}

interface RawSpotBalanceEntry {
  coin: string;
  total: number;
  explicitPx: number | null;
  explicitUsd: number | null;
}

function parseHlSpotClearinghouseState(raw: unknown): { ok: boolean; balances: RawSpotBalanceEntry[] } {
  if (Array.isArray(raw) && raw.length === 0) {
    return { ok: true, balances: [] };
  }
  if (!isObj(raw) || 'error' in raw) {
    return { ok: false, balances: [] };
  }
  if (raw.balances !== undefined && !Array.isArray(raw.balances)) {
    return { ok: false, balances: [] };
  }
  const balances: RawSpotBalanceEntry[] = [];
  for (const item of (raw.balances ?? []) as unknown[]) {
    if (!isObj(item)) return { ok: false, balances: [] };
    const coin = strOrNull(item.coin);
    const total = parseDecimalNum(item.total);
    if (!coin || total === null) return { ok: false, balances: [] };
    if (Math.abs(total) <= 1e-10) continue;
    balances.push({
      coin: coin.trim(),
      total,
      explicitPx: parseDecimalNum(item.midPx ?? item.markPx ?? item.px),
      explicitUsd: parseDecimalNum(item.usdValue),
    });
  }
  return { ok: true, balances };
}

function parseHlOpenOrders(raw: unknown): { ok: boolean; count: number; restingNotionalUsd: number } {
  if (!Array.isArray(raw)) {
    return { ok: false, count: 0, restingNotionalUsd: 0 };
  }
  let count = 0;
  let restingNotionalUsd = 0;
  for (const item of raw) {
    if (!isObj(item)) return { ok: false, count: 0, restingNotionalUsd: 0 };
    if (item.reduceOnly !== undefined && typeof item.reduceOnly !== 'boolean') {
      return { ok: false, count: 0, restingNotionalUsd: 0 };
    }
    if (item.isPositionTpsl !== undefined && typeof item.isPositionTpsl !== 'boolean') {
      return { ok: false, count: 0, restingNotionalUsd: 0 };
    }
    if (item.reduceOnly === true || item.isPositionTpsl === true) continue;
    const px = parseDecimalNum(item.limitPx ?? item.px);
    const sz = parseDecimalNum(item.sz ?? item.origSz);
    if (px === null || sz === null || px < 0 || sz < 0) {
      return { ok: false, count: 0, restingNotionalUsd: 0 };
    }
    if (px > 0 && sz > 0) {
      count += 1;
      restingNotionalUsd += px * sz;
    }
  }
  return { ok: true, count, restingNotionalUsd };
}

export function parseSpotPricesFromMetaCtxs(raw: unknown): Map<string, number> {
  const map = new Map<string, number>();
  if (!Array.isArray(raw) || raw.length < 2 || !isObj(raw[0]) || !Array.isArray(raw[1])) return map;
  const meta = raw[0];
  const ctxs = raw[1];
  const tokensByIdx = new Map<number, string>();
  if (Array.isArray(meta.tokens)) {
    for (const t of meta.tokens) {
      if (isObj(t) && typeof t.index === 'number' && typeof t.name === 'string') {
        tokensByIdx.set(t.index, t.name.trim().toUpperCase());
      }
    }
  }
  // Hyperliquid spotMetaAndAssetCtxs 的 ctxs 以 ctx.coin（交易对名，如 @107 / PURR/USDC）为键，顺序不一定与 universe 下标对齐；
  // 同一 token 存在多个 USDC 市场时优先取 isCanonical === true，其次取 24h 成交额最大者（与 asset/sources/hyperliquid.ts 对齐）。
  const ctxByCoin = new Map<string, Record<string, unknown>>();
  for (const item of ctxs) {
    if (isObj(item) && typeof item.coin === 'string' && item.coin.trim() !== '') {
      ctxByCoin.set(item.coin.trim(), item);
    }
  }
  const bestByName = new Map<string, { px: number; canonical: boolean; volume: number }>();
  if (Array.isArray(meta.universe)) {
    for (let i = 0; i < meta.universe.length; i++) {
      const u = meta.universe[i];
      if (!isObj(u) || !Array.isArray(u.tokens) || u.tokens.length < 2) continue;
      if (u.tokens[1] !== 0 || typeof u.tokens[0] !== 'number') continue;
      const name = tokensByIdx.get(u.tokens[0]);
      if (!name) continue;
      const pairName = typeof u.name === 'string' && u.name.trim() !== '' ? u.name.trim() : null;
      const ctx = pairName !== null
        ? (ctxByCoin.get(pairName)
          ?? (ctxByCoin.size === 0 && i < ctxs.length && isObj(ctxs[i]) && typeof ctxs[i]!.coin !== 'string' ? ctxs[i] as Record<string, unknown> : undefined))
        : (ctxByCoin.size === 0 && i < ctxs.length && isObj(ctxs[i]) && typeof ctxs[i]!.coin !== 'string' ? ctxs[i] as Record<string, unknown> : undefined);
      if (!isObj(ctx)) continue;
      const px = parseDecimalNum(ctx.midPx ?? ctx.markPx);
      if (px === null || px <= 0) continue;
      const canonical = u.isCanonical === true;
      const volume = parseDecimalNum(ctx.dayNtlVlm) ?? 0;
      const prev = bestByName.get(name);
      if (!prev || (canonical && !prev.canonical) || (canonical === prev.canonical && volume > prev.volume)) {
        bestByName.set(name, { px, canonical, volume });
      }
    }
  }
  for (const [name, entry] of bestByName) {
    map.set(name, entry.px);
  }
  return map;
}

export interface HyperliquidSyncOptions {
  store: ExternalArbStore;
  address: string;
  lookbackStartMs: number;
  now: () => number;
  fetcher: typeof fetch;
  spacingMs?: number;
  includeCalibration?: boolean;
  signal?: AbortSignal;
}

export async function syncHyperliquidAddress(opts: HyperliquidSyncOptions): Promise<void> {
  const { store, address, lookbackStartMs, now, fetcher, signal } = opts;
  const pacing = opts.spacingMs ?? SPACING_MS;
  const normalizedAddress = normalizeEvmAddress(address);
  if (!normalizedAddress) return;
  const wHash = addressHash(normalizedAddress);
  const accountRef = maskEvmAddress(normalizedAddress);
  const calibrationKey = `hl:calibration:${wHash}`;
  const isCalibrationDue = () => {
    if (opts.includeCalibration === false) return false;
    if (opts.includeCalibration === true) return true;
    const prevCal = store.getCursor(calibrationKey);
    const at = now();
    const fresh = Boolean(prevCal && prevCal.lastAttemptAt <= at && at - prevCal.lastAttemptAt < HL_CALIBRATION_REFRESH_MS);
    return !fresh;
  };
  const downgradeStaleCalibrationIfDue = (reason: string) => {
    if (!isCalibrationDue()) return;
    store.markHlCalibrationIncomplete(wHash, reason);
  };

  const checkpoint = (kind: 'fills' | 'funding', prev: SyncCursorRecord | null, from: number,
    through: number, backfill: boolean, count: number) => {
    const streamKey = `hl:${kind}:${wHash}`;
    store.upsertCursor({
      streamKey, strategy: 'shared', venue: 'hyperliquid', accountRef, walletHash: wHash,
      cursorMs: backfill ? prev?.cursorMs ?? 0 : Math.max(prev?.cursorMs ?? 0, through),
      coveredFromMs: backfill ? prev?.coveredFromMs : Math.min(prev?.coveredFromMs || from, from),
      cursorBlock: 0, lastAttemptAt: now(), lastSuccessAt: prev?.lastSuccessAt ?? null,
      cooldownUntil: 0, status: 'partial', truncated: true, recordCount: count,
      errorSummary: 'Hyperliquid 历史尚未读完，下轮将从最后一页边界续读',
    });
    if (backfill && prev) savePrefix(store, prev, from, through);
  };

  const runStream = async (
    streamKey: string,
    strategy: ExternalArbStrategy | 'shared',
    runner: (cursor: SyncCursorRecord | null) => Promise<{
      recordCount: number;
      nextCursorMs: number;
      nextCoveredFromMs: number;
      truncated: boolean;
    }>,
  ) => {
    const prev = store.getCursor(streamKey);
    const attemptAt = now();
    if (prev && prev.cooldownUntil > attemptAt) {
      return;
    }
    try {
      const res = await runner(prev);
      store.upsertCursor({
        streamKey,
        strategy,
        venue: 'hyperliquid',
        accountRef,
        walletHash: wHash,
        cursorMs: Math.max(prev?.cursorMs ?? 0, res.nextCursorMs),
        coveredFromMs: res.nextCoveredFromMs,
        cursorBlock: 0,
        lastAttemptAt: attemptAt,
        lastSuccessAt: now(),
        cooldownUntil: 0,
        status: res.truncated ? 'partial' : 'ok',
        truncated: res.truncated,
        recordCount: res.recordCount,
        errorSummary: res.truncated ? '达到单轮分页上限或同毫秒满页，历史记录可能截断（L093）' : null,
        credentialRev: null,
      });
      if (!res.truncated && store.historyResume(streamKey)?.untilMs === 0) store.saveHistoryResume(streamKey, null);
    } catch (error) {
      if (signal?.aborted && signal.reason?.name !== 'TimeoutError') return;
      const saved = store.getCursor(streamKey);
      const rateLimited = error instanceof HyperliquidRateLimitError;
      store.upsertCursor({
        streamKey,
        strategy,
        venue: 'hyperliquid',
        accountRef,
        walletHash: wHash,
        cursorMs: saved?.cursorMs ?? 0,
        coveredFromMs: saved?.coveredFromMs ?? 0,
        cursorBlock: 0,
        lastAttemptAt: attemptAt,
        lastSuccessAt: prev?.lastSuccessAt ?? null,
        cooldownUntil: rateLimited ? now() + RATE_LIMIT_COOLDOWN_MS : 0,
        status: rateLimited ? 'rate_limited' : 'error',
        truncated: saved?.truncated ?? false,
        recordCount: saved?.recordCount ?? 0,
        errorSummary: errorSummary(error),
        credentialRev: null,
      });
      if (rateLimited) throw error;
    }
  };

  try {
    // 1. 常规成交（userFillsByTime，增量前进 + 宽回看补洞 + 同毫秒安全滑窗）
    await runStream(`hl:fills:${wHash}`, 'shared', async prev => {
      const runNow = now();
      const endTime = runNow + 60_000;
      const { from, windows } = timeWindows(store, prev, lookbackStartMs, endTime);
      let truncated = false;
      const seenKeys = new Set<string>();
      let maxSeenTs = prev?.cursorMs ?? 0;
      let pagesUsed = 0;
      let backfillDone = !windows.some(w => w.isBackfill);

      for (const win of windows) {
        if (pagesUsed >= MAX_PAGES) {
          truncated = true;
          break;
        }
        let startTime = win.start;
        let winTruncated = false;
        for (; pagesUsed < MAX_PAGES; pagesUsed++) {
          if (pagesUsed > 0) await sleep(pacing, signal);
          const raw = await postHl(
            { type: 'userFillsByTime', user: address, startTime, endTime: win.end, aggregateByTime: false },
            fetcher,
            signal,
          );
          if (!Array.isArray(raw)) throw new Error('Hyperliquid userFillsByTime 返回格式异常');
          const parsed: VenueFillRow[] = [];
          let pageMaxTs = 0;
          for (const item of raw) {
            const t = isObj(item) ? finiteNum(item.time) : null;
            if (t !== null && t > pageMaxTs) pageMaxTs = Math.trunc(t);
            const row = parseHlFill(item, wHash, accountRef, 'fill');
            if (row) {
              parsed.push(row);
              seenKeys.add(row.fillKey);
            }
          }
          if (parsed.length > 0) store.upsertVenueFills(parsed);
          if (!win.isBackfill && pageMaxTs > maxSeenTs) maxSeenTs = pageMaxTs;
          if (raw.length < FILLS_PAGE_CAP) {
            pagesUsed += 1;
            break;
          }
          if (pageMaxTs > win.end) throw new Error('Hyperliquid 返回越界历史');
          const left = win.isBackfill || backfillDone ? from : prev?.coveredFromMs || prev?.cursorMs || from;
          checkpoint('fills', prev, left, Math.max(startTime, pageMaxTs), win.isBackfill, seenKeys.size);
          if (pagesUsed === MAX_PAGES - 1 || pageMaxTs <= startTime) {
            truncated = true;
            winTruncated = true;
            pagesUsed += 1;
            break;
          }
          // 不加 +1，靠 fill_key 主键去重保留边界同毫秒其余成交；若整页停在同毫秒则下一轮 pageMaxTs <= startTime 触发 truncated
          startTime = pageMaxTs;
        }
        if (win.isBackfill && !winTruncated && prev) {
          savePrefix(store, prev, from, null);
          backfillDone = true;
        }
        if (truncated) break;
      }

      const prevCovered = prev?.coveredFromMs ?? 0;
      const nextCoveredFromMs = backfillDone
        ? (prevCovered > 0 ? Math.min(prevCovered, from) : from)
        : prevCovered;
      return {
        recordCount: seenKeys.size,
        nextCursorMs: truncated ? maxSeenTs : Math.max(maxSeenTs, runNow),
        nextCoveredFromMs,
        truncated,
      };
    });

    if (signal?.aborted) {
      if (isTimeoutAbort(signal)) {
        downgradeStaleCalibrationIfDue('Hyperliquid 同步总预算超时中断，本轮校准未重算，以下为上次快照（L093）');
      }
      return;
    }
    await sleep(pacing, signal);

    // 2. TWAP 切片成交（userTwapSliceFills，必拉：补齐 userFillsByTime 遗漏的 TWAP 盈亏与持仓）
    await runStream(`hl:twap:${wHash}`, 'shared', async prev => {
      const raw = await postHl({ type: 'userTwapSliceFills', user: address }, fetcher, signal);
      if (!Array.isArray(raw)) throw new Error('Hyperliquid userTwapSliceFills 返回格式异常');
      const parsed: VenueFillRow[] = [];
      const queued = store.historyResume(`hl:twap:${wHash}`);
      const covered = prev?.coveredFromMs || 0;
      const from = Math.min(lookbackStartMs, queued?.fromMs ?? lookbackStartMs,
        prev?.truncated && covered ? covered : lookbackStartMs);
      // 切片列表没有分页。旧库下界未知或上次满页时，重新核对目标内的切片，仍按 tid 去重。
      const recheck = Boolean(queued || prev?.truncated || !covered);
      const recent = prev?.cursorMs ? prev.cursorMs - OVERLAP_MS : from;
      let maxTs = prev?.cursorMs ?? 0;
      for (const item of raw) {
        const row = parseHlFill(item, wHash, accountRef, 'twap_slice');
        if (row && (row.tsMs >= recent || (row.tsMs >= from && (recheck || row.tsMs < covered)))) {
          parsed.push(row);
          if (row.tsMs > maxTs) maxTs = row.tsMs;
        }
      }
      if (parsed.length > 0) store.upsertVenueFills(parsed);
      const truncated = raw.length >= FILLS_PAGE_CAP;
      return {
        recordCount: parsed.length,
        nextCursorMs: truncated ? prev?.cursorMs ?? 0 : Math.max(maxTs, now()),
        nextCoveredFromMs: truncated ? covered : Math.min(covered || from, from),
        truncated,
      };
    });

    if (signal?.aborted) {
      if (isTimeoutAbort(signal)) {
        downgradeStaleCalibrationIfDue('Hyperliquid 同步总预算超时中断，本轮校准未重算，以下为上次快照（L093）');
      }
      return;
    }
    await sleep(pacing, signal);

    // 3. 资金费率（userFunding，500/页同毫秒安全滑窗）
    await runStream(`hl:funding:${wHash}`, 'shared', async prev => {
      const runNow = now();
      const endTime = runNow + 60_000;
      const { from, windows } = timeWindows(store, prev, lookbackStartMs, endTime);
      let truncated = false;
      const seenKeys = new Set<string>();
      let maxSeenTs = prev?.cursorMs ?? 0;
      let pagesUsed = 0;
      let backfillDone = !windows.some(w => w.isBackfill);

      for (const win of windows) {
        if (pagesUsed >= MAX_PAGES) {
          truncated = true;
          break;
        }
        let startTime = win.start;
        let winTruncated = false;
        for (; pagesUsed < MAX_PAGES; pagesUsed++) {
          if (pagesUsed > 0) await sleep(pacing, signal);
          const raw = await postHl(
            { type: 'userFunding', user: address, startTime, endTime: win.end },
            fetcher,
            signal,
          );
          if (!Array.isArray(raw)) throw new Error('Hyperliquid userFunding 返回格式异常');
          const parsed: VenueFundingRow[] = [];
          let pageMaxTs = 0;
          for (const item of raw) {
            const t = isObj(item) ? finiteNum(item.time) : null;
            if (t !== null && t > pageMaxTs) pageMaxTs = Math.trunc(t);
            const row = parseHlFunding(item, wHash, accountRef);
            if (row) {
              parsed.push(row);
              seenKeys.add(row.fundingKey);
            }
          }
          if (parsed.length > 0) store.upsertVenueFunding(parsed);
          if (!win.isBackfill && pageMaxTs > maxSeenTs) maxSeenTs = pageMaxTs;
          if (raw.length < FUNDING_PAGE_CAP) {
            pagesUsed += 1;
            break;
          }
          if (pageMaxTs > win.end) throw new Error('Hyperliquid 返回越界历史');
          const left = win.isBackfill || backfillDone ? from : prev?.coveredFromMs || prev?.cursorMs || from;
          checkpoint('funding', prev, left, Math.max(startTime, pageMaxTs), win.isBackfill, seenKeys.size);
          if (pagesUsed === MAX_PAGES - 1 || pageMaxTs <= startTime) {
            truncated = true;
            winTruncated = true;
            pagesUsed += 1;
            break;
          }
          // 同毫秒边界不跳 +1，靠 funding_key 去重，避免漏掉整点同毫秒多币种资金费
          startTime = pageMaxTs;
        }
        if (win.isBackfill && !winTruncated && prev) {
          savePrefix(store, prev, from, null);
          backfillDone = true;
        }
        if (truncated) break;
      }

      const prevCovered = prev?.coveredFromMs ?? 0;
      const nextCoveredFromMs = backfillDone
        ? (prevCovered > 0 ? Math.min(prevCovered, from) : from)
        : prevCovered;
      return {
        recordCount: seenKeys.size,
        nextCursorMs: truncated ? maxSeenTs : Math.max(maxSeenTs, runNow),
        nextCoveredFromMs,
        truncated,
      };
    });

    if (signal?.aborted) {
      if (isTimeoutAbort(signal)) {
        downgradeStaleCalibrationIfDue('Hyperliquid 同步总预算超时中断，本轮校准未重算，以下为上次快照（L093）');
      }
      return;
    }
    await sleep(pacing, signal);

    // 4. 官方全账户对账锚点（portfolio）
    let masterPortfolioRaw: unknown = null;
    let masterPortfolioFailed = false;
    const prevPortfolioCursor = store.getCursor(`hl:portfolio:${wHash}`);
    const masterPortfolioCooling = Boolean(prevPortfolioCursor && prevPortfolioCursor.cooldownUntil > now());
    await runStream(`hl:portfolio:${wHash}`, 'shared', async () => {
      try {
        const raw = await postHl({ type: 'portfolio', user: normalizedAddress }, fetcher, signal);
        masterPortfolioRaw = raw;
        const snap = parseHlPortfolioSnapshot(raw, wHash, accountRef, now());
        if (snap) store.upsertAccountSnapshots([snap]);
        return { recordCount: snap ? 1 : 0, nextCursorMs: now(), nextCoveredFromMs: 0, truncated: false };
      } catch (err) {
        masterPortfolioFailed = true;
        throw err;
      }
    });

    if (signal?.aborted) {
      if (isTimeoutAbort(signal)) {
        downgradeStaleCalibrationIfDue('Hyperliquid 同步总预算超时中断，本轮校准未重算，以下为上次快照（L093）');
      }
      return;
    }

    const masterMetrics = parseHlPortfolioMetrics(masterPortfolioRaw);
    // 全树校准按子账户数放大请求权重，同一地址 30 分钟内只尝试一次，不随 10 分钟增量或退避重试放大。
    const prevCalibration = store.getCursor(calibrationKey);
    const calibrationAt = now();
    const calibrationFresh = Boolean(prevCalibration && prevCalibration.lastAttemptAt <= calibrationAt
      && calibrationAt - prevCalibration.lastAttemptAt < HL_CALIBRATION_REFRESH_MS);
    const shouldCalibrate = opts.includeCalibration === true
      || (opts.includeCalibration !== false && !calibrationFresh
        && (masterPortfolioFailed || Boolean(masterMetrics?.hasEntries)));

    if (!shouldCalibrate && masterPortfolioCooling) {
      downgradeStaleCalibrationIfDue('Hyperliquid portfolio 处于限流冷却，本轮校准未重算，以下为上次快照（L093）');
    }

    if (shouldCalibrate) {
      if (prevCalibration && prevCalibration.cooldownUntil > calibrationAt) {
        store.markHlCalibrationIncomplete(wHash, 'Hyperliquid 校准处于限流冷却，本轮未重算，以下为上次快照（L093）');
      }
      const subPacing = pacing;
      if (pacing > 0) await sleep(subPacing, signal);

      const calibrate = async () => {
        const calibrationStarted = performance.now();
        let rateLimitedMidway = false;
        const reasons: string[] = [];
        let failedSubaccountCount = 0;
        let incomplete = false;

        if (masterPortfolioFailed || masterMetrics === null) {
          incomplete = true;
          reasons.push('主账户 portfolio 读取失败');
        }

        // 5a. 拉取 subAccounts 全树（支持 80+ 子账户，超安全上限显式标 incomplete 严守 L093）
        let subEntries: Array<Record<string, unknown>> = [];
        let declaredSubaccountCount = 0;
        try {
          const subsRaw = await postHl({ type: 'subAccounts', user: normalizedAddress }, fetcher, signal);
          if (subsRaw === null) {
            subEntries = [];
          } else if (Array.isArray(subsRaw)) {
            declaredSubaccountCount = subsRaw.length;
            if (subsRaw.length > MAX_HL_SUBACCOUNTS) {
              incomplete = true;
              failedSubaccountCount += subsRaw.length - MAX_HL_SUBACCOUNTS;
              reasons.push(`subAccounts 数量(${subsRaw.length})超出单轮有界上限(${MAX_HL_SUBACCOUNTS})`);
            }
            const slice = subsRaw.slice(0, MAX_HL_SUBACCOUNTS);
            for (const item of slice) {
              if (!isObj(item) || !normalizeEvmAddress(item.subAccountUser)) {
                incomplete = true;
                failedSubaccountCount += 1;
                reasons.push('subAccounts 含无效或零地址子账户项');
                continue;
              }
              subEntries.push(item);
            }
          } else {
            incomplete = true;
            reasons.push('subAccounts 返回格式异常');
          }
        } catch (err) {
          if (err instanceof HyperliquidRateLimitError) throw err;
          incomplete = true;
          reasons.push(`subAccounts 读取失败(${errorSummary(err)})`);
        }

        let combinedAllTimeSum = masterMetrics?.allTimePnlUsd ?? 0;
        let hasAnyAllTime = Boolean(masterMetrics?.hasAllTime && masterMetrics.allTimePnlUsd !== null);
        let perpAllTimeSum = masterMetrics?.perpAllTimePnlUsd ?? 0;
        let hasAnyPerpAllTime = Boolean(masterMetrics?.hasPerpAllTime && masterMetrics.perpAllTimePnlUsd !== null);
        let portfolioEquitySum = masterMetrics?.latestAccountValueUsd ?? 0;

        let mainPerpEquityUsd = 0;
        let hip3EquityUsd = 0;
        let liveLongUsd = 0;
        let liveShortUsd = 0;
        let openOrderCount = 0;
        let restingOpenOrdersUsd = 0;
        let mergedAccountCount = masterPortfolioFailed ? 0 : 1;

        const allSpotBalances: RawSpotBalanceEntry[] = [];
        const perpImpliedPx = new Map<string, number>();
        const perpShortByUnderlying = new Map<string, { perpCoin: string; shortUsd: number }>();

        const recordClearinghouse = (parsed: ParsedClearinghouseSlice, isHip3: boolean, deduplicateSpotMirror: boolean) => {
          const equityContribution = deduplicateSpotMirror ? parsed.unrealizedPnlUsd : parsed.accountValueUsd;
          if (isHip3) hip3EquityUsd += equityContribution;
          else mainPerpEquityUsd += equityContribution;
          liveLongUsd += parsed.longUsd;
          liveShortUsd += parsed.shortUsd;
          for (const pos of parsed.positions) {
            if (pos.impliedPx !== null && pos.impliedPx > 0 && !perpImpliedPx.has(pos.underlying)) {
              perpImpliedPx.set(pos.underlying, pos.impliedPx);
            }
            if (pos.szi < 0 && pos.notionalUsd > 0) {
              const prevShort = perpShortByUnderlying.get(pos.underlying);
              perpShortByUnderlying.set(pos.underlying, {
                perpCoin: prevShort?.perpCoin ?? pos.coin,
                shortUsd: (prevShort?.shortUsd ?? 0) + pos.notionalUsd,
              });
            }
          }
        };

        // 5b. 主账户：clearinghouseState(主盘 + HIP-3 xyz/io/para) + spotClearinghouseState + userAbstraction + openOrders
        const readAccountState = async (
          userAddr: string,
          isMaster: boolean,
          embedded?: Record<string, unknown>,
        ): Promise<boolean> => {
          let acctOk = true;
          const acctClearinghouses: Array<{ parsed: ParsedClearinghouseSlice; isHip3: boolean }> = [];
          const acctSpotBalances: RawSpotBalanceEntry[] = [];

          if (!isMaster) {
            if (subPacing > 0) await sleep(subPacing, signal);
            try {
              const pRaw = await postHl({ type: 'portfolio', user: userAddr }, fetcher, signal);
              const pm = parseHlPortfolioMetrics(pRaw);
              if (!pm) {
                acctOk = false;
              } else {
                if (pm.hasAllTime && pm.allTimePnlUsd !== null) {
                  combinedAllTimeSum += pm.allTimePnlUsd;
                  hasAnyAllTime = true;
                }
                if (pm.hasPerpAllTime && pm.perpAllTimePnlUsd !== null) {
                  perpAllTimeSum += pm.perpAllTimePnlUsd;
                  hasAnyPerpAllTime = true;
                }
                if (pm.latestAccountValueUsd !== null) {
                  portfolioEquitySum += pm.latestAccountValueUsd;
                }
              }
            } catch (err) {
              if (err instanceof HyperliquidRateLimitError) throw err;
              acctOk = false;
            }
          }

          // 主盘 clearinghouseState（子账户优先复用 subAccounts 内嵌快照以节省配额）
          if (embedded && isObj(embedded.clearinghouseState)) {
            const parsed = parseHlClearinghouseState(embedded.clearinghouseState);
            if (!parsed.ok) acctOk = false;
            else acctClearinghouses.push({ parsed, isHip3: false });
          } else {
            if (subPacing > 0) await sleep(subPacing, signal);
            try {
              const chRaw = await postHl({ type: 'clearinghouseState', user: userAddr }, fetcher, signal);
              const parsed = parseHlClearinghouseState(chRaw);
              if (!parsed.ok) acctOk = false;
              else acctClearinghouses.push({ parsed, isHip3: false });
            } catch (err) {
              if (err instanceof HyperliquidRateLimitError) throw err;
              acctOk = false;
            }
          }

          // HIP-3 Builder Perp DEXes (xyz / io / para)
          const embeddedHip3 = embedded && isObj(embedded.hip3ClearinghouseStates)
            ? embedded.hip3ClearinghouseStates
            : null;
          for (const dex of HL_HIP3_DEXES) {
            if (embeddedHip3 && dex in embeddedHip3) {
              const parsed = parseHlClearinghouseState(embeddedHip3[dex]);
              if (!parsed.ok) acctOk = false;
              else acctClearinghouses.push({ parsed, isHip3: true });
              continue;
            }
            if (subPacing > 0) await sleep(subPacing, signal);
            try {
              const dexRaw = await postHl({ type: 'clearinghouseState', user: userAddr, dex }, fetcher, signal);
              const parsed = parseHlClearinghouseState(dexRaw);
              if (!parsed.ok) acctOk = false;
              else acctClearinghouses.push({ parsed, isHip3: true });
            } catch (err) {
              if (err instanceof HyperliquidRateLimitError) throw err;
              acctOk = false;
            }
          }

          // spotClearinghouseState
          if (embedded && isObj(embedded.spotClearinghouseState)) {
            const sp = parseHlSpotClearinghouseState(embedded.spotClearinghouseState);
            if (!sp.ok) acctOk = false;
            else acctSpotBalances.push(...sp.balances);
          } else {
            if (subPacing > 0) await sleep(subPacing, signal);
            try {
              const spRaw = await postHl({ type: 'spotClearinghouseState', user: userAddr }, fetcher, signal);
              const sp = parseHlSpotClearinghouseState(spRaw);
              if (!sp.ok) acctOk = false;
              else acctSpotBalances.push(...sp.balances);
            } catch (err) {
              if (err instanceof HyperliquidRateLimitError) throw err;
              acctOk = false;
            }
          }

          // userAbstraction：unifiedAccount / portfolioMargin 将全部余额留在 spotClearinghouseState，
          // 主盘与各 HIP-3 clearinghouseState.marginSummary.accountValue 会重复回显同一份共享现货抵押品，必须去重以免稀释潜在杠杆分母。
          let sharedAbstraction = false;
          if (embedded && typeof embedded.userAbstraction === 'string') {
            sharedAbstraction = HL_SHARED_ABSTRACTION_MODES.has(embedded.userAbstraction.trim());
          } else {
            const nonZeroSlices = acctClearinghouses.filter(c => Math.abs(c.parsed.accountValueUsd) > 1e-6).length
              + (acctSpotBalances.length > 0 ? 1 : 0);
            if (isMaster || nonZeroSlices >= 2) {
              if (subPacing > 0) await sleep(subPacing, signal);
              try {
                const modeRaw = await postHl({ type: 'userAbstraction', user: userAddr }, fetcher, signal);
                if (isObj(modeRaw) && 'error' in modeRaw) {
                  acctOk = false;
                } else if (typeof modeRaw === 'string') {
                  sharedAbstraction = HL_SHARED_ABSTRACTION_MODES.has(modeRaw.trim());
                }
              } catch (err) {
                if (err instanceof HyperliquidRateLimitError) throw err;
                acctOk = false;
              }
            }
          }

          const hasSpotBalances = acctSpotBalances.length > 0;
          let keptPrimaryFallback = false;
          for (const { parsed, isHip3 } of acctClearinghouses) {
            const deduplicateSpotMirror = sharedAbstraction && (hasSpotBalances || keptPrimaryFallback);
            if (sharedAbstraction && !hasSpotBalances && !keptPrimaryFallback && Math.abs(parsed.accountValueUsd) > 1e-6) {
              keptPrimaryFallback = true;
            }
            recordClearinghouse(parsed, isHip3, deduplicateSpotMirror);
          }
          allSpotBalances.push(...acctSpotBalances);

          // frontendOpenOrders（实时马丁挂单炸弹扫描：主盘 + HIP-3 xyz/io/para 全子盘，剔除 reduceOnly 减仓单）
          const openOrderDexes: Array<string | null> = [null, ...HL_HIP3_DEXES];
          const embeddedHip3Orders = embedded && isObj(embedded.hip3FrontendOpenOrders)
            ? embedded.hip3FrontendOpenOrders
            : null;
          for (const dex of openOrderDexes) {
            const embeddedList = dex === null
              ? (embedded && Array.isArray(embedded.frontendOpenOrders) ? embedded.frontendOpenOrders : null)
              : (embeddedHip3Orders && Array.isArray(embeddedHip3Orders[dex]) ? embeddedHip3Orders[dex] as unknown[] : null);
            if (embeddedList !== null) {
              const oo = parseHlOpenOrders(embeddedList);
              if (!oo.ok) acctOk = false;
              else {
                openOrderCount += oo.count;
                restingOpenOrdersUsd += oo.restingNotionalUsd;
              }
              continue;
            }
            if (subPacing > 0) await sleep(subPacing, signal);
            try {
              const payload = dex === null
                ? { type: 'frontendOpenOrders', user: userAddr }
                : { type: 'frontendOpenOrders', user: userAddr, dex };
              const ooRaw = await postHl(payload, fetcher, signal);
              const oo = parseHlOpenOrders(ooRaw);
              if (!oo.ok) acctOk = false;
              else {
                openOrderCount += oo.count;
                restingOpenOrdersUsd += oo.restingNotionalUsd;
              }
            } catch (err) {
              if (err instanceof HyperliquidRateLimitError) throw err;
              acctOk = false;
            }
          }

          return acctOk;
        };

        const masterStateOk = await readAccountState(normalizedAddress, true);
        if (!masterStateOk) {
          incomplete = true;
          reasons.push('主账户持仓/现货/挂单子接口读取不完整');
        }

        for (let i = 0; i < subEntries.length; i++) {
          const rest = subEntries.length - i;
          if (signal?.aborted) {
            failedSubaccountCount += rest;
            incomplete = true;
            reasons.push('同步中止，剩余子账户未读取');
            break;
          }
          if (performance.now() - calibrationStarted > HL_CALIBRATION_BUDGET_MS) {
            failedSubaccountCount += rest;
            incomplete = true;
            reasons.push(`单轮校准预算耗尽，剩余 ${rest} 个子账户下轮重读（L093）`);
            break;
          }
          const sub = subEntries[i]!;
          const subAddr = normalizeEvmAddress(sub.subAccountUser)!;
          let subOk: boolean;
          try {
            subOk = await readAccountState(subAddr, false, sub);
          } catch (err) {
            if (!(err instanceof HyperliquidRateLimitError)) throw err;
            // 限流时不丢弃已读子树，剩余子账户计为失败，写入 incomplete 后再触发冷却。
            failedSubaccountCount += rest;
            incomplete = true;
            rateLimitedMidway = true;
            reasons.push(`Hyperliquid 限流，剩余 ${rest} 个子账户待冷却后重读（L093）`);
            break;
          }
          if (subOk) {
            mergedAccountCount += 1;
          } else {
            failedSubaccountCount += 1;
            incomplete = true;
          }
        }
        if (failedSubaccountCount > 0) {
          reasons.push(`${failedSubaccountCount} 个子账户读取失败或数据残缺`);
        }

        // 5c. 现货资产折算 USD 与期现对锁（Spot-Perp MTM Illusion）匹配
        let spotStableUsd = 0;
        let spotNonStableUsd = 0;
        const hasNonStableSpot = allSpotBalances.some(b => !HL_STABLE_COINS.has(b.coin.toUpperCase()));
        let spotPxMap = new Map<string, number>();
        const allMidsMap = new Map<string, number>();

        if (hasNonStableSpot && rateLimitedMidway) {
          incomplete = true;
          reasons.push('限流中未读取现货行情');
        } else if (hasNonStableSpot) {
          if (subPacing > 0) await sleep(subPacing, signal);
          try {
            const metaRaw = await postHl({ type: 'spotMetaAndAssetCtxs' }, fetcher, signal);
            spotPxMap = parseSpotPricesFromMetaCtxs(metaRaw);
          } catch (err) {
            if (err instanceof HyperliquidRateLimitError) throw err;
            incomplete = true;
            reasons.push('spotMetaAndAssetCtxs 现货行情读取失败');
          }
          if (subPacing > 0) await sleep(subPacing, signal);
          try {
            const midsRaw = await postHl({ type: 'allMids' }, fetcher, signal);
            if (isObj(midsRaw)) {
              for (const [k, v] of Object.entries(midsRaw)) {
                const px = parseDecimalNum(v);
                if (px !== null && px > 0) allMidsMap.set(k.trim().toUpperCase(), px);
              }
            }
          } catch (err) {
            if (err instanceof HyperliquidRateLimitError) throw err;
            incomplete = true;
            reasons.push('allMids 参考价读取失败');
          }
        }

        const spotByUnderlying = new Map<string, { spotCoin: string; qty: number; usd: number }>();
        for (const b of allSpotBalances) {
          const upperCoin = b.coin.toUpperCase();
          if (HL_STABLE_COINS.has(upperCoin)) {
            spotStableUsd += b.total;
            continue;
          }
          const underlying = normalizeHlUnderlying(upperCoin);
          const px = b.explicitPx
            ?? spotPxMap.get(upperCoin)
            ?? allMidsMap.get(upperCoin)
            ?? allMidsMap.get(underlying)
            ?? perpImpliedPx.get(underlying)
            ?? null;
          const usdVal = b.explicitUsd ?? (px !== null ? b.total * px : null);
          if (usdVal === null || !Number.isFinite(usdVal)) {
            incomplete = true;
            reasons.push(`现货 ${upperCoin} 缺少可核实美元现价`);
            continue;
          }
          spotNonStableUsd += usdVal;
          if (b.total > 0 && usdVal > 0) {
            const prevSpot = spotByUnderlying.get(underlying);
            spotByUnderlying.set(underlying, {
              spotCoin: prevSpot?.spotCoin ?? upperCoin,
              qty: (prevSpot?.qty ?? 0) + b.total,
              usd: (prevSpot?.usd ?? 0) + usdVal,
            });
          }
        }

        const matchedSpotPerpPairs: SpotPerpMatchedPair[] = [];
        for (const [underlying, sp] of spotByUnderlying.entries()) {
          const perp = perpShortByUnderlying.get(underlying);
          if (!perp || sp.usd < 10 || perp.shortUsd < 10) continue;
          const hedgeRatio = round4(Math.min(sp.usd, perp.shortUsd) / Math.max(sp.usd, perp.shortUsd));
          matchedSpotPerpPairs.push({
            underlying,
            spotCoin: sp.spotCoin,
            perpCoin: perp.perpCoin,
            spotQty: round4(sp.qty),
            spotUsd: round2(sp.usd),
            perpShortUsd: round2(perp.shortUsd),
            hedgeRatio,
          });
        }
        matchedSpotPerpPairs.sort((a, b) => b.spotUsd - a.spotUsd);

        const combinedAllTimePnlUsd = hasAnyAllTime ? round2(combinedAllTimeSum) : null;
        const perpAllTimePnlUsd = hasAnyPerpAllTime ? round2(perpAllTimeSum) : null;
        const mtmIllusionDeltaUsd = (perpAllTimePnlUsd !== null && combinedAllTimePnlUsd !== null)
          ? round2(perpAllTimePnlUsd - combinedAllTimePnlUsd)
          : null;
        const spotPerpIllusion = Boolean(
          matchedSpotPerpPairs.length > 0
          && mtmIllusionDeltaUsd !== null
          && Math.abs(mtmIllusionDeltaUsd) >= Math.max(100, 0.05 * Math.abs(combinedAllTimePnlUsd ?? 0)),
        );
        const calibratedNetPnlUsd = combinedAllTimePnlUsd;

        const componentEquity = mainPerpEquityUsd + hip3EquityUsd + spotStableUsd + spotNonStableUsd;
        const rawEquity = Math.abs(componentEquity) > 1e-6 ? componentEquity : portfolioEquitySum;
        const equityUsd = rawEquity > 0 ? round2(rawEquity) : (incomplete ? null : 0);
        const liveGrossPositionUsd = round2(liveLongUsd + liveShortUsd);
        const restingUsdRounded = round2(restingOpenOrdersUsd);

        const restingOrderMultiple = equityUsd !== null && equityUsd > 0
          ? round4(restingOpenOrdersUsd / equityUsd)
          : null;
        const potentialLeverage = equityUsd !== null && equityUsd > 0
          ? round4((liveGrossPositionUsd + restingOpenOrdersUsd) / equityUsd)
          : null;
        const martingaleRisk = classifyHlMartingaleRisk(potentialLeverage, restingUsdRounded, equityUsd);
        const completeness: CalibrationCompleteness = incomplete ? 'incomplete' : 'complete';

        if (signal?.aborted) {
          if (!isTimeoutAbort(signal)) {
            throw signal.reason ?? new Error('aborted');
          }
          if (store.listHlCalibrations().some(r => r.walletHash === wHash)) {
            throw signal.reason ?? new DOMException('The operation was aborted due to timeout', 'TimeoutError');
          }
        }

        store.upsertHlCalibration({
          walletHash: wHash,
          accountRef,
          completeness,
          incompleteReason: reasons.length > 0 ? [...new Set(reasons)].join('；') : null,
          subaccountCount: declaredSubaccountCount,
          mergedAccountCount,
          failedSubaccountCount,
          combinedAllTimePnlUsd,
          perpAllTimePnlUsd,
          calibratedNetPnlUsd,
          mtmIllusionDeltaUsd,
          spotPerpIllusion,
          matchedSpotPerpPairs,
          equityUsd,
          spotStableUsd: round2(spotStableUsd),
          spotNonStableUsd: round2(spotNonStableUsd),
          mainPerpEquityUsd: round2(mainPerpEquityUsd),
          hip3EquityUsd: round2(hip3EquityUsd),
          liveLongUsd: round2(liveLongUsd),
          liveShortUsd: round2(liveShortUsd),
          liveGrossPositionUsd,
          openOrderCount,
          restingOpenOrdersUsd: restingUsdRounded,
          restingOrderMultiple,
          potentialLeverage,
          martingaleRisk,
          observedAt: now(),
        });

        if (rateLimitedMidway) throw new HyperliquidRateLimitError();
        return {
          recordCount: mergedAccountCount,
          nextCursorMs: incomplete ? 0 : now(),
          nextCoveredFromMs: 0,
          truncated: incomplete,
        };
      };

      await runStream(calibrationKey, 'shared', async () => {
        try {
          return await calibrate();
        } catch (err) {
          // 本轮未能重算时，旧的完整校准不得继续以 complete 展示。
          store.markHlCalibrationIncomplete(wHash, `本轮校准未完成（${errorSummary(err)}），以下为上次快照`);
          throw err;
        }
      });
    }
  } catch (error) {
    if (error instanceof HyperliquidRateLimitError) {
      downgradeStaleCalibrationIfDue('Hyperliquid 本轮同步触发 429 限流，校准未重算，以下为上次快照（L093）');
      return;
    }
    if (signal?.aborted) {
      if (isTimeoutAbort(signal, error)) {
        downgradeStaleCalibrationIfDue(`Hyperliquid 同步超时中断（${errorSummary(error)}），以下为上次快照（L093）`);
      }
      return;
    }
    downgradeStaleCalibrationIfDue(`Hyperliquid 同步异常中断（${errorSummary(error)}），以下为上次快照（L093）`);
    throw error;
  }
}
