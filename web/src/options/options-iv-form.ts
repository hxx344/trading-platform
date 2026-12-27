// Pure helpers for the Deribit IV monitor tab (#/options/iv), kept free of DOM imports for unit tests.
import type { DisplayRetention } from '../live-resource.ts';
import type {
  IvAlertConfig, IvAlertHistoryRow, IvCandidate, IvCandidateBucket, IvCurrency,
  IvHistoryPoint, IvMonitorView, IvRegime, IvTermPoint, IvTermShape, IvWindow,
} from './options-iv-types.ts';

export const IV_ALERTS_PATH = '/api/options/iv/alerts';
export const IV_ALERTS_TEST_PATH = '/api/options/iv/alerts/test';
export const IV_STALE_FALLBACK_MS = 180_000;
export const ivPath = (currency: IvCurrency, window: IvWindow): string =>
  `/api/options/iv?currency=${encodeURIComponent(currency)}&window=${encodeURIComponent(window)}`;

export const optionsIvRetention: DisplayRetention<IvMonitorView> = {
  history: true,
  fresh(view, now) {
    const receivedAt = view.detail.receivedAt;
    const staleMs = Number.isFinite(view.staleSeconds) && view.staleSeconds > 0
      ? view.staleSeconds * 1000
      : IV_STALE_FALLBACK_MS;
    return !view.detail.stale
      && view.detail.errors.length === 0
      && receivedAt !== null
      && receivedAt <= now
      && now < receivedAt + staleMs;
  },
};

export const IV_WINDOW_OPTIONS: readonly { value: IvWindow; label: string }[] = [
  { value: '7d', label: '7天' },
  { value: '30d', label: '30天' },
  { value: '90d', label: '90天' },
  { value: '365d', label: '365天' },
];

export type CandidateSortKey = 'iv' | 'ivVsAtm' | 'spread' | 'oi' | 'dte';
export interface CandidateFilter {
  side: 'all' | 'call' | 'put';
  bucket: 'all' | IvCandidateBucket;
  quotedOnly: boolean;
  sortBy: CandidateSortKey;
}

export const DEFAULT_CANDIDATE_FILTER: CandidateFilter = {
  side: 'all',
  bucket: 'all',
  quotedOnly: true,
  sortBy: 'iv',
};

export interface IvAlertDraft {
  enabled: boolean;
  btc: boolean;
  eth: boolean;
  lowPercentile365d: string;
  lowDvolMax: string;
  highPercentile365d: string;
  spike24hPts: string;
  backwardationSlopePts: string;
  cooldownMinutes: string;
  hysteresisPts: string;
}

export const ivPct = (value: number | null | undefined, digits = 1): string =>
  value === null || value === undefined || !Number.isFinite(value) ? '--' : `${value.toFixed(digits)}%`;

export const signedPt = (value: number | null | undefined, digits = 1): string =>
  value === null || value === undefined || !Number.isFinite(value)
    ? '--'
    : `${value > 0 ? '+' : ''}${value.toFixed(digits)} pt`;

export const usdText = (value: number | null | undefined, digits = 0): string =>
  value === null || value === undefined || !Number.isFinite(value)
    ? '--'
    : `$${value.toLocaleString('en-US', { minimumFractionDigits: digits, maximumFractionDigits: digits })}`;

export const coinText = (value: number | null | undefined): string =>
  value === null || value === undefined || !Number.isFinite(value) ? '--' : value.toFixed(4);

export const termShapeText = (shape: IvTermShape): string =>
  shape === 'contango' ? '正斜率（近低远高）'
    : shape === 'backwardation' ? '倒挂（近高远低）'
      : shape === 'flat' ? '平坦'
        : '数据不足';

export const regimeTone = (regime: IvRegime): 'good' | 'danger' | 'warn' | 'info' | 'neutral' =>
  regime === 'low_vol_window' ? 'good'
    : regime === 'vol_spike' ? 'danger'
      : regime === 'backwardation' ? 'warn'
        : regime === 'iv_discount' ? 'info'
          : 'neutral';

export const bucketLabel = (bucket: IvCandidateBucket): string =>
  bucket === 'atm' ? '平值 ATM' : bucket === 'otm25' ? '~25Δ 虚值' : '尾部虚值';

export const alertKindLabel = (kind: IvAlertHistoryRow['kind']): string =>
  kind === 'low_vol' ? '低波窗口'
    : kind === 'high_vol' ? '高波分位'
      : kind === 'vol_spike' ? '24h 飙升'
        : '期限倒挂';

export const deliveredLabel = (status: IvAlertHistoryRow['delivered']): string =>
  status === 'queued' ? '已入队飞书' : status === 'log_only' ? '仅记日志（无机器人）' : '发送失败';

export const ivUtcTime = (ms: number | null | undefined): string =>
  typeof ms === 'number' && Number.isFinite(ms) && ms > 0 && ms <= 8.64e15
    ? new Date(ms).toISOString().slice(5, 16).replace('T', ' ')
    : '--';

export function historyTickFormat(spanMs: number): (time: number) => string {
  if (spanMs <= 10 * 86_400_000) {
    return time => new Date(time).toISOString().slice(5, 16).replace('T', ' ');
  }
  if (spanMs > 180 * 86_400_000) {
    return time => new Date(time).toISOString().slice(2, 10).replace(/-/g, '/');
  }
  return time => new Date(time).toISOString().slice(5, 10).replace('-', '/');
}

export interface HistoryPlotRow {
  time: number;
  dvol: number;
  rv: number | null;
  high: number;
  low: number;
}

export function historyPlotRows(points: readonly IvHistoryPoint[]): {
  rows: HistoryPlotRow[];
  min: number;
  max: number;
  hasRv: boolean;
} {
  let min = Infinity, max = -Infinity, hasRv = false;
  const rows: HistoryPlotRow[] = [];
  for (const point of points) {
    if (point.dvol < min) min = point.dvol;
    if (point.dvol > max) max = point.dvol;
    if (point.rv !== null) {
      hasRv = true;
      if (point.rv < min) min = point.rv;
      if (point.rv > max) max = point.rv;
    }
    rows.push({ time: point.time, dvol: point.dvol, rv: point.rv, high: point.high, low: point.low });
  }
  if (!rows.length) return { rows, min: 0, max: 100, hasRv: false };
  const pad = Math.max(2, (max - min) * 0.08);
  return { rows, min: Math.max(0, min - pad), max: max + pad, hasRv };
}

export interface TermPlotRow {
  /** SvgPlot x-axis uses numeric `time`; here it represents DTE in days. */
  time: number;
  atmIv: number;
  call25Iv: number | null;
  put25Iv: number | null;
  point: IvTermPoint;
}

export function termPlotRows(points: readonly IvTermPoint[]): {
  rows: TermPlotRow[];
  min: number;
  max: number;
  hasSkew: boolean;
} {
  let min = Infinity, max = -Infinity, hasSkew = false;
  const rows: TermPlotRow[] = [];
  for (const point of points) {
    if (point.atmIv < min) min = point.atmIv;
    if (point.atmIv > max) max = point.atmIv;
    if (point.call25Iv !== null) {
      hasSkew = true;
      if (point.call25Iv < min) min = point.call25Iv;
      if (point.call25Iv > max) max = point.call25Iv;
    }
    if (point.put25Iv !== null) {
      hasSkew = true;
      if (point.put25Iv < min) min = point.put25Iv;
      if (point.put25Iv > max) max = point.put25Iv;
    }
    rows.push({ time: point.dte, atmIv: point.atmIv, call25Iv: point.call25Iv, put25Iv: point.put25Iv, point });
  }
  if (!rows.length) return { rows, min: 0, max: 100, hasSkew: false };
  const pad = Math.max(2, (max - min) * 0.1);
  return { rows, min: Math.max(0, min - pad), max: max + pad, hasSkew };
}

export function filterCandidates(candidates: readonly IvCandidate[], filter: CandidateFilter): IvCandidate[] {
  const list = candidates.filter(row => {
    if (filter.side !== 'all' && row.optionType !== filter.side) return false;
    if (filter.bucket !== 'all' && row.bucket !== filter.bucket) return false;
    if (filter.quotedOnly && (row.bidCoin === null || row.askCoin === null)) return false;
    return true;
  });
  const cmpNullLast = (a: number | null, b: number | null): number => {
    if (a === null && b === null) return 0;
    if (a === null) return 1;
    if (b === null) return -1;
    return a - b;
  };
  const cmpDescNullLast = (a: number | null, b: number | null): number => {
    if (a === null && b === null) return 0;
    if (a === null) return 1;
    if (b === null) return -1;
    return b - a;
  };
  return list.sort((a, b) => {
    if (filter.sortBy === 'ivVsAtm') return cmpNullLast(a.ivVsAtm, b.ivVsAtm) || a.markIv - b.markIv;
    if (filter.sortBy === 'spread') return cmpNullLast(a.spreadPct, b.spreadPct) || a.markIv - b.markIv;
    if (filter.sortBy === 'oi') return cmpDescNullLast(a.openInterest, b.openInterest) || a.markIv - b.markIv;
    if (filter.sortBy === 'dte') return a.dte - b.dte || a.markIv - b.markIv;
    return a.markIv - b.markIv || cmpNullLast(a.spreadPct, b.spreadPct);
  });
}

const numStr = (value: number | null): string => value === null ? '' : String(value);

export function configToDraft(config: IvAlertConfig): IvAlertDraft {
  return {
    enabled: config.enabled,
    btc: config.currencies.includes('BTC'),
    eth: config.currencies.includes('ETH'),
    lowPercentile365d: numStr(config.lowPercentile365d),
    lowDvolMax: numStr(config.lowDvolMax),
    highPercentile365d: numStr(config.highPercentile365d),
    spike24hPts: numStr(config.spike24hPts),
    backwardationSlopePts: numStr(config.backwardationSlopePts),
    cooldownMinutes: String(config.cooldownMinutes),
    hysteresisPts: String(config.hysteresisPts),
  };
}

function parseOptionalNumber(text: string, min: number, max: number, label: string): { value: number | null } | { error: string } {
  const trimmed = text.trim();
  if (trimmed === '') return { value: null };
  if (!/^-?\d+(\.\d+)?$/.test(trimmed)) return { error: `${label}须为数字或留空` };
  const n = Number(trimmed);
  if (!Number.isFinite(n) || n < min || n > max) return { error: `${label}须在 ${min} 到 ${max} 之间` };
  return { value: Math.round(n * 100) / 100 };
}

function parseRequiredNumber(text: string, min: number, max: number, label: string, integer = false): { value: number } | { error: string } {
  const trimmed = text.trim();
  const pattern = integer ? /^\d+$/ : /^\d+(\.\d+)?$/;
  if (!pattern.test(trimmed)) return { error: `${label}须为${integer ? '整数' : '数字'}` };
  const n = Number(trimmed);
  if (!Number.isFinite(n) || n < min || n > max) return { error: `${label}须在 ${min} 到 ${max} 之间` };
  return { value: integer ? n : Math.round(n * 100) / 100 };
}

export function draftToConfig(draft: IvAlertDraft): { config: IvAlertConfig } | { error: string } {
  const currencies: IvCurrency[] = [];
  if (draft.btc) currencies.push('BTC');
  if (draft.eth) currencies.push('ETH');
  if (!currencies.length) return { error: '请至少选择一个监控币种（BTC 或 ETH）' };

  const lowPct = parseOptionalNumber(draft.lowPercentile365d, 1, 50, '低波 365D 分位阈值');
  if ('error' in lowPct) return lowPct;
  const lowDvol = parseOptionalNumber(draft.lowDvolMax, 10, 150, '低波 DVOL 上限');
  if ('error' in lowDvol) return lowDvol;
  const highPct = parseOptionalNumber(draft.highPercentile365d, 50, 99, '高波 365D 分位阈值');
  if ('error' in highPct) return highPct;
  if (lowPct.value !== null && highPct.value !== null && lowPct.value >= highPct.value) {
    return { error: '低波 365D 分位阈值须小于高波分位阈值' };
  }
  const spike = parseOptionalNumber(draft.spike24hPts, 2, 100, '24h 飙升阈值');
  if ('error' in spike) return spike;
  const back = parseOptionalNumber(draft.backwardationSlopePts, -80, -1, '期限倒挂阈值');
  if ('error' in back) return back;
  const cooldown = parseRequiredNumber(draft.cooldownMinutes, 5, 10_080, '冷却分钟', true);
  if ('error' in cooldown) return cooldown;
  const hysteresis = parseRequiredNumber(draft.hysteresisPts, 0, 30, '回差幅度');
  if ('error' in hysteresis) return hysteresis;

  return {
    config: {
      enabled: draft.enabled,
      currencies,
      lowPercentile365d: lowPct.value,
      lowDvolMax: lowDvol.value,
      highPercentile365d: highPct.value,
      spike24hPts: spike.value,
      backwardationSlopePts: back.value,
      cooldownMinutes: cooldown.value,
      hysteresisPts: hysteresis.value,
    },
  };
}

export function draftDirty(draft: IvAlertDraft, saved: IvAlertConfig): boolean {
  const base = configToDraft(saved);
  return (Object.keys(base) as (keyof IvAlertDraft)[]).some(key => draft[key] !== base[key]);
}
