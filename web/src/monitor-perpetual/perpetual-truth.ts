import type { PerpetualDepthVerifyEntry, PerpetualDepthVerifyReport } from '../../../src/monitor/perpetual-depth-verify.ts';
import { pairQualityHistory, type PerpetualQualityReport } from '../../../src/vendor/perpetual-quality.ts';
import { perpetualSpreadKey, type PerpetualFilters, type PerpetualSpread } from '../../../src/vendor/perpetual-spreads.ts';
import { parseScannerRangeInputs, type ScannerRangeInputs } from './perpetual-scanner-filters.ts';

export const PERPETUAL_TRUTH_PREFS_KEY = 'market-monitor:perpetual-truth:v1';
export const DEFAULT_TARGET_NOTIONAL = 20_000;
export const CROSSEX_CORE_VENUES = ['binance', 'bybit', 'okx', 'gate'] as const;
export const CROSSEX_ALL_VENUES = ['binance', 'bybit', 'okx', 'gate', 'hyperliquid'] as const;

export type TruthPresetId = 'crossex-funding-20k' | 'crossex-spread-20k' | 'funding-20k';

export interface PerpetualTruthPreferences {
  version: 1;
  /** Target single-leg notional in USDT for auto-depth & manual execution checks. */
  targetNotional: number;
  activePreset: TruthPresetId | null;
  /** Include Hyperliquid (market-only in CrossEx) when applying CrossEx presets. */
  includeHyperliquidInCrossEx: boolean;
  excludeDelisting: boolean;
  maxLegSpreadPercent: number | null;
  maxMarkDeviationPercent: number | null;
  minTopBookUsd: number | null;
  minPersistenceSec: number | null;
  onlyDepthVerified: boolean;
}

export const defaultPerpetualTruthPreferences: PerpetualTruthPreferences = {
  version: 1,
  targetNotional: DEFAULT_TARGET_NOTIONAL,
  activePreset: null,
  includeHyperliquidInCrossEx: false,
  excludeDelisting: false,
  maxLegSpreadPercent: null,
  maxMarkDeviationPercent: null,
  minTopBookUsd: null,
  minPersistenceSec: null,
  onlyDepthVerified: false,
};

const PRESET_IDS = new Set<string>(['crossex-funding-20k', 'crossex-spread-20k', 'funding-20k']);

export function normalizeTargetNotional(value: unknown): number {
  const numeric = typeof value === 'number' ? value : typeof value === 'string' && value.trim() ? Number(value) : NaN;
  if (!Number.isFinite(numeric)) return DEFAULT_TARGET_NOTIONAL;
  return Math.round(Math.min(10_000_000, Math.max(100, numeric)));
}

function parseOptionalNumber(value: unknown, min: number, max: number): number | null {
  if (value === null || value === undefined || value === '') return null;
  const numeric = typeof value === 'number' ? value : typeof value === 'string' ? Number(value) : NaN;
  if (!Number.isFinite(numeric) || numeric < min || numeric > max) return null;
  return numeric;
}

export function parsePerpetualTruthPreferences(raw: string | null): PerpetualTruthPreferences {
  const defaults = (): PerpetualTruthPreferences => ({ ...defaultPerpetualTruthPreferences });
  try {
    const parsed: unknown = JSON.parse(raw ?? 'null');
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return defaults();
    const saved = parsed as Record<string, unknown>;
    return {
      version: 1,
      targetNotional: normalizeTargetNotional(saved.targetNotional),
      activePreset: typeof saved.activePreset === 'string' && PRESET_IDS.has(saved.activePreset) ? saved.activePreset as TruthPresetId : null,
      includeHyperliquidInCrossEx: saved.includeHyperliquidInCrossEx === true,
      excludeDelisting: saved.excludeDelisting === true,
      maxLegSpreadPercent: parseOptionalNumber(saved.maxLegSpreadPercent, 0, 50),
      maxMarkDeviationPercent: parseOptionalNumber(saved.maxMarkDeviationPercent, 0, 50),
      minTopBookUsd: parseOptionalNumber(saved.minTopBookUsd, 0, 100_000_000),
      minPersistenceSec: parseOptionalNumber(saved.minPersistenceSec, 0, 180),
      onlyDepthVerified: saved.onlyDepthVerified === true,
    };
  } catch {
    return defaults();
  }
}

export function countActiveTruthGuards(prefs: PerpetualTruthPreferences): number {
  let count = 0;
  if (prefs.excludeDelisting) count++;
  if (prefs.maxLegSpreadPercent !== null) count++;
  if (prefs.maxMarkDeviationPercent !== null) count++;
  if (prefs.minTopBookUsd !== null) count++;
  if (prefs.minPersistenceSec !== null && prefs.minPersistenceSec > 0) count++;
  if (prefs.onlyDepthVerified) count++;
  return count;
}

export function mergeTruthIntoFilters(filters: PerpetualFilters, truth: PerpetualTruthPreferences): PerpetualFilters {
  return {
    ...filters,
    excludeDelisting: truth.excludeDelisting,
    maxLegSpreadPercent: truth.maxLegSpreadPercent,
    maxMarkDeviationPercent: truth.maxMarkDeviationPercent,
    minTopBookUsd: truth.minTopBookUsd,
  };
}

export function crossExPresetVenues(includeHyperliquid: boolean): string[] {
  return includeHyperliquid ? [...CROSSEX_ALL_VENUES] : [...CROSSEX_CORE_VENUES];
}

export function buildTruthPreset(
  preset: TruthPresetId,
  options: { targetNotional?: number; includeHyperliquid?: boolean } = {},
): {
  filtersPatch: Partial<PerpetualFilters>;
  rangeInputs: ScannerRangeInputs;
  truthPatch: Partial<PerpetualTruthPreferences>;
} {
  const targetNotional = normalizeTargetNotional(options.targetNotional);
  const includeHyperliquid = options.includeHyperliquid === true;
  if (preset === 'crossex-funding-20k') {
    return {
      filtersPatch: {
        exchanges: crossExPresetVenues(includeHyperliquid),
        pairMode: 'all',
        priceMode: 'book',
        crossCurrency: includeHyperliquid,
        sortBy: 'funding',
        favoritesOnly: false,
      },
      rangeInputs: parseScannerRangeInputs({ fundingSpread: { min: '0.01' } }),
      truthPatch: {
        activePreset: preset,
        targetNotional,
        includeHyperliquidInCrossEx: includeHyperliquid,
        excludeDelisting: true,
        maxLegSpreadPercent: 0.25,
        maxMarkDeviationPercent: 0.6,
        minTopBookUsd: 3000,
        minPersistenceSec: 30,
        onlyDepthVerified: false,
      },
    };
  }
  if (preset === 'crossex-spread-20k') {
    return {
      filtersPatch: {
        exchanges: crossExPresetVenues(includeHyperliquid),
        pairMode: 'all',
        priceMode: 'book',
        crossCurrency: includeHyperliquid,
        sortBy: 'net',
        favoritesOnly: false,
      },
      rangeInputs: parseScannerRangeInputs({ spread: { min: '0.05' } }),
      truthPatch: {
        activePreset: preset,
        targetNotional,
        includeHyperliquidInCrossEx: includeHyperliquid,
        excludeDelisting: true,
        maxLegSpreadPercent: 0.2,
        maxMarkDeviationPercent: 0.5,
        minTopBookUsd: 5000,
        minPersistenceSec: 15,
        onlyDepthVerified: false,
      },
    };
  }
  return {
    filtersPatch: {
      exchanges: null,
      pairMode: 'all',
      priceMode: 'book',
      crossCurrency: false,
      sortBy: 'funding',
      favoritesOnly: false,
    },
    rangeInputs: parseScannerRangeInputs({ fundingSpread: { min: '0.01' } }),
    truthPatch: {
      activePreset: 'funding-20k',
      targetNotional,
      excludeDelisting: true,
      maxLegSpreadPercent: 0.3,
      maxMarkDeviationPercent: 0.8,
      minTopBookUsd: 2000,
      minPersistenceSec: 30,
      onlyDepthVerified: false,
    },
  };
}

export type RowTruthState = 'match' | 'pending' | 'reject';

export function evaluateRowTruthState(
  row: PerpetualSpread,
  context: {
    truth: PerpetualTruthPreferences;
    fundingMode: boolean;
    qualityReport: PerpetualQualityReport | null;
    depthReport: PerpetualDepthVerifyReport | null;
    now: number;
  },
): RowTruthState {
  const { truth, fundingMode, qualityReport, depthReport, now } = context;
  const key = perpetualSpreadKey(row);
  let pending = false;

  if (truth.minPersistenceSec !== null && truth.minPersistenceSec > 0) {
    if (row.long.exchange === 'variational' || row.short.exchange === 'variational') {
      return 'reject';
    }
    const history = pairQualityHistory(row, qualityReport);
    const shortTerm = history?.shortTerm;
    if (!shortTerm || shortTerm.lastAt === null || shortTerm.samples === 0) {
      pending = true;
    } else if (now - shortTerm.lastAt > 15_000) {
      return 'reject';
    } else {
      const continuous = fundingMode ? shortTerm.continuousPositiveFundingSec : shortTerm.continuousPositiveSpreadSec;
      if (continuous < truth.minPersistenceSec) {
        // Still warming up during first observations: mark pending only if observed span < required threshold and all samples positive.
        const ratio = fundingMode ? shortTerm.positiveFundingRatio : shortTerm.positiveSpreadRatio;
        if (shortTerm.samples < truth.minPersistenceSec && ratio === 1) pending = true;
        else return 'reject';
      }
    }
  }

  if (truth.onlyDepthVerified) {
    if (row.long.exchange === 'variational' || row.short.exchange === 'variational') return 'reject';
    const entry = depthReport?.items[key];
    if (!entry || entry.status === 'pending' || entry.status === 'deferred') {
      pending = true;
    } else if (entry.status !== 'verified' || (entry.expiresAt !== null && entry.expiresAt <= now)) {
      return 'reject';
    }
  }

  return pending ? 'pending' : 'match';
}

export function formatNotionalTag(notional: number): string {
  if (!Number.isFinite(notional) || notional <= 0) return '2万U';
  if (notional >= 10_000 && notional % 1000 === 0) {
    const wan = notional / 10_000;
    return `${Number.isInteger(wan) ? wan : wan.toFixed(1)}万U`;
  }
  return `${Math.round(notional).toLocaleString('en-US')}U`;
}

export function formatCompactUsd(value: number | null | undefined): string {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return '—';
  if (value >= 1_000_000) return `$${(value / 1_000_000).toFixed(2)}M`;
  if (value >= 10_000) return `$${(value / 1_000).toFixed(1)}k`;
  if (value >= 1_000) return `$${(value / 1_000).toFixed(2)}k`;
  return `$${Math.round(value)}`;
}

export interface DepthSummaryView {
  status: PerpetualDepthVerifyEntry['status'] | 'idle';
  label: string;
  sublabel: string;
  tone: 'positive' | 'negative' | 'warning' | 'muted';
  title: string;
  breakEvenHours: number | null;
  net24hPct: number | null;
  totalCostPct: number | null;
}

export function summarizeDepthEntry(
  entry: PerpetualDepthVerifyEntry | undefined,
  row: Pick<PerpetualSpread, 'longTopNotionalUsd' | 'shortTopNotionalUsd'>,
  targetNotional: number,
  fundingMode: boolean,
  now: number,
): DepthSummaryView {
  const tag = formatNotionalTag(targetNotional);
  const minTop = typeof row.longTopNotionalUsd === 'number' && typeof row.shortTopNotionalUsd === 'number'
    ? Math.min(row.longTopNotionalUsd, row.shortTopNotionalUsd)
    : null;
  const topText = minTop !== null ? `一档 ${formatCompactUsd(minTop)}` : '点查深度';

  if (!entry) {
    return {
      status: 'idle',
      label: topText,
      sublabel: `${tag} 点查`,
      tone: 'muted',
      title: `点击按 ${targetNotional.toLocaleString('zh-CN')} USDT 查双腿 50 档开平深度`,
      breakEvenHours: null,
      net24hPct: null,
      totalCostPct: null,
    };
  }

  const stale = entry.status === 'verified' && entry.expiresAt !== null && entry.expiresAt <= now;
  const rt = entry.estimate?.roundTrip ?? null;

  if (entry.status === 'verified' && entry.estimate) {
    const breakEven = rt?.fundingBreakEvenHours ?? null;
    const net24h = rt?.net24hAfterRoundTripPct ?? null;
    const totalCost = rt?.totalCostPct ?? null;
    const entrySpread = entry.estimate.estimatedSpreadPct;
    const label = fundingMode
      ? breakEven !== null && Number.isFinite(breakEven)
        ? `回本 ${breakEven < 1 ? '<1h' : breakEven < 48 ? `${breakEven < 10 ? breakEven.toFixed(1) : Math.round(breakEven)}h` : `${(breakEven / 24).toFixed(1)}天`}`
        : totalCost !== null ? `成本 ${totalCost.toFixed(2)}%` : `${tag} 可吃`
      : entrySpread !== null ? `开仓 ${entrySpread >= 0 ? '+' : ''}${entrySpread.toFixed(3)}%` : `${tag} 可吃`;
    const sublabel = fundingMode
      ? net24h !== null
        ? `24h净 ${net24h >= 0 ? '+' : ''}${net24h.toFixed(2)}%${stale ? ' · 刷新中' : ''}`
        : totalCost !== null ? `往返 ${totalCost.toFixed(2)}%` : `${tag} 通过`
      : totalCost !== null ? `往返成本 ${totalCost.toFixed(2)}%` : `${tag} 通过`;
    const tone: DepthSummaryView['tone'] = stale
      ? 'muted'
      : fundingMode
        ? net24h !== null && net24h > 0 && (breakEven === null || breakEven <= 24) ? 'positive' : net24h !== null && net24h <= 0 ? 'warning' : 'muted'
        : totalCost !== null && entrySpread !== null && entrySpread > (rt?.roundTripFeePct ?? 0) ? 'positive' : 'warning';
    const parts = [
      `目标规模 ${entry.notional.toLocaleString('zh-CN')} USDT（公开 50 档开平同快照估算）`,
      entrySpread !== null ? `开仓价差 ${entrySpread.toFixed(3)}%` : '',
      rt?.exitSpreadPct !== null && rt?.exitSpreadPct !== undefined ? `立即平仓价差 ${rt.exitSpreadPct.toFixed(3)}%` : '',
      rt?.bookCostPct !== null && rt?.bookCostPct !== undefined ? `盘口往返损耗 ${rt.bookCostPct.toFixed(3)}%` : '',
      rt?.roundTripFeePct !== null && rt?.roundTripFeePct !== undefined ? `双腿往返手续费 ${rt.roundTripFeePct.toFixed(3)}%` : '',
      totalCost !== null ? `往返总成本 ${totalCost.toFixed(3)}%` : '',
      net24h !== null ? `24h 费差扣往返净估算 ${net24h >= 0 ? '+' : ''}${net24h.toFixed(3)}%` : '',
      ...(rt?.reasons ?? []),
    ].filter(Boolean);
    return { status: 'verified', label, sublabel, tone, title: parts.join('；'), breakEvenHours: breakEven, net24hPct: net24h, totalCostPct: totalCost };
  }

  if (entry.status === 'insufficient') {
    return {
      status: 'insufficient',
      label: '深度不足',
      sublabel: `不足 ${tag}`,
      tone: 'negative',
      title: entry.reason || `${targetNotional.toLocaleString('zh-CN')} USDT 公开 50 档开平深度不足`,
      breakEvenHours: null,
      net24hPct: null,
      totalCostPct: null,
    };
  }

  if (entry.status === 'unsupported') {
    return {
      status: 'unsupported',
      label: topText,
      sublabel: '手动点查',
      tone: 'muted',
      title: entry.reason || '该场所暂不支持后台自动深度，请点击进入详情手动查询',
      breakEvenHours: null,
      net24hPct: null,
      totalCostPct: null,
    };
  }

  if (entry.status === 'error' || entry.status === 'cooldown') {
    return {
      status: entry.status,
      label: topText,
      sublabel: '深度待重试',
      tone: 'warning',
      title: entry.reason || '后台深度读取限流或异常，冷却后自动重试',
      breakEvenHours: null,
      net24hPct: null,
      totalCostPct: null,
    };
  }

  return {
    status: entry.status,
    label: topText,
    sublabel: entry.status === 'deferred' ? '高负载延后' : `${tag} 核验中`,
    tone: 'muted',
    title: entry.reason || `正在后台按 ${targetNotional.toLocaleString('zh-CN')} USDT 核验双腿开平深度`,
    breakEvenHours: null,
    net24hPct: null,
    totalCostPct: null,
  };
}
