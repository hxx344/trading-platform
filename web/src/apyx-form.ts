// Apyx 独立监控页的纯解析、格式化、脱锚区间文案与 SvgPlot 序列构造（无 DOM 依赖，供服务端测试直引）。
import type {
  ApyxHistoryRange,
  ApyxHistoryView,
  ApyxOracleRoundPoint,
  ApyxRatioZone,
  ApyxSamplePoint,
  ApyxSnapshotView,
} from '../../src/apyx/model.ts';
import type { DisplayRetention } from './live-resource.ts';
import { fixedAxis, niceAxis } from './svg-plot-geometry.ts';

export const APYX_SNAPSHOT_PATH = '/api/apyx';
export const APYX_HISTORY_PATH = '/api/apyx/history';
export const APYX_REFRESH_PATH = '/api/apyx/refresh';
export const APYX_POLL_MS = 15_000;
export const APYX_HISTORY_POLL_MS = 60_000;
export const APYX_READ_TIMEOUT_MS = 12_000;
export const APYX_SAMPLE_GAP_MS = 30 * 60_000;
export const APYX_STALE_FALLBACK_MS = 180_000;
export const APYX_HISTORY_STALE_MS = 180_000;

export const apyxStaleAfterMs = (view: Pick<ApyxSnapshotView, 'staleAfterMs'>): number =>
  Number.isFinite(view.staleAfterMs) && view.staleAfterMs > 0 ? view.staleAfterMs : APYX_STALE_FALLBACK_MS;

export const apyxRetention: DisplayRetention<ApyxSnapshotView> = {
  history: true,
  fresh(view, now) {
    const at = view.sources.rpc.at;
    return !view.stale
      && view.sources.rpc.ok
      && !view.sources.rpc.error
      && at !== null
      && at <= now
      && now < at + apyxStaleAfterMs(view);
  },
};

export const apyxHistoryRetention: DisplayRetention<ApyxHistoryView> = {
  history: true,
  fresh(view, now) {
    return !view.storage.degraded
      && !view.storage.error
      && view.generatedAt <= now
      && now < view.generatedAt + APYX_HISTORY_STALE_MS;
  },
};

export type ApyxChartTab = 'ratios' | 'prices' | 'morpho';

export const APYX_RANGE_OPTIONS: readonly { id: ApyxHistoryRange; label: string }[] = [
  { id: '24h', label: '24h' },
  { id: '7d', label: '7天' },
  { id: '30d', label: '30天' },
  { id: '90d', label: '90天' },
  { id: 'all', label: '全部' },
];

export const APYX_CHART_TABS: readonly { id: ApyxChartTab; label: string }[] = [
  { id: 'ratios', label: '核心比率' },
  { id: 'prices', label: 'CR 与价格' },
  { id: 'morpho', label: 'Morpho 利用率与利率' },
];

export interface ApyxZoneMeta {
  label: string;
  tone: 'info' | 'ok' | 'warn' | 'err' | 'muted';
  hint: string;
}

export function zoneMeta(zone: ApyxRatioZone): ApyxZoneMeta {
  switch (zone) {
    case 'premium': return { label: '溢价区', tone: 'info', hint: '二级价高于官方 Capped CR' };
    case 'normal': return { label: '常态区', tone: 'ok', hint: '处于历史常态区间（≥ 0.9775）' };
    case 'stress': return { label: '压力折价区', tone: 'warn', hint: '0.94–0.9775 压力带，关注池子余额与滑点' };
    case 'dip_watch': return { label: '脱锚关注区', tone: 'warn', hint: '低于 0.94 观察线（低于 128 天 P5 0.9432）' };
    case 'extreme_dip': return { label: '极端砸盘区', tone: 'err', hint: '低于 0.92 极端折价线，核查池子失衡与 STRC 走势' };
    default: return { label: '暂无比率', tone: 'muted', hint: '等待链上预言机与 Curve 报价' };
  }
}

export function parseApyxSnapshot(raw: unknown): ApyxSnapshotView {
  if (!raw || typeof raw !== 'object') throw new Error('Apyx 快照格式无效');
  const rec = raw as Record<string, unknown>;
  if (typeof rec.generatedAt !== 'number' || !rec.protocol || !rec.ratios || !rec.curves || !rec.morpho || !rec.strc || !rec.sources) {
    throw new Error('Apyx 快照缺少必要字段');
  }
  return raw as ApyxSnapshotView;
}

export function parseApyxHistory(raw: unknown): ApyxHistoryView {
  if (!raw || typeof raw !== 'object') throw new Error('Apyx 历史数据格式无效');
  const rec = raw as Record<string, unknown>;
  if (!Array.isArray(rec.samples) || !Array.isArray(rec.oracleRounds) || typeof rec.from !== 'number' || typeof rec.to !== 'number') {
    throw new Error('Apyx 历史数据缺少序列字段');
  }
  return raw as ApyxHistoryView;
}

export function fmtRatio(v: number | null, digits = 4): string {
  return v !== null && Number.isFinite(v) ? v.toFixed(digits) : '—';
}

export function fmtUsdPrice(v: number | null, digits = 4): string {
  return v !== null && Number.isFinite(v) ? `$${v.toFixed(digits)}` : '—';
}

export function fmtSignedPct(v: number | null, digits = 2): string {
  if (v === null || !Number.isFinite(v)) return '—';
  const fixed = Math.abs(v).toFixed(digits);
  if (Number(fixed) === 0) return `${fixed}%`;
  return `${v > 0 ? '+' : '-'}${fixed}%`;
}

export function fmtPct100(v: number | null, digits = 2): string {
  if (v === null || !Number.isFinite(v)) return '—';
  const fixed = v.toFixed(digits);
  return `${Number(fixed) === 0 ? (0).toFixed(digits) : fixed}%`;
}

export function fmtFractionPct(v: number | null, digits = 2): string {
  if (v === null || !Number.isFinite(v)) return '—';
  const fixed = (v * 100).toFixed(digits);
  return `${Number(fixed) === 0 ? (0).toFixed(digits) : fixed}%`;
}

export function fmtSignedFractionPct(v: number | null, digits = 2): string {
  if (v === null || !Number.isFinite(v)) return '—';
  const pct = v * 100;
  const fixed = Math.abs(pct).toFixed(digits);
  if (Number(fixed) === 0) return `${fixed}%`;
  return `${pct > 0 ? '+' : '-'}${fixed}%`;
}

export function fmtCompactAmount(v: number | null): string {
  if (v === null || !Number.isFinite(v)) return '—';
  const abs = Math.abs(v);
  if (abs >= 1_000_000_000) return `${(v / 1_000_000_000).toFixed(2)}B`;
  if (abs >= 1_000_000) return `${(v / 1_000_000).toFixed(2)}M`;
  if (abs >= 1_000) return `${(v / 1_000).toFixed(1)}k`;
  const fixed = v.toFixed(2);
  return Number(fixed) === 0 ? '0.00' : fixed;
}

export function fmtCompactUsd(v: number | null): string {
  if (v === null || !Number.isFinite(v)) return '—';
  const amount = fmtCompactAmount(Math.abs(v));
  const sign = v < 0 && amount !== '0.00' ? '-' : '';
  return `${sign}$${amount}`;
}

export function fmtBps(v: number | null): string {
  return v !== null && Number.isFinite(v) ? `${v.toFixed(1)} bp` : '—';
}

export function fmtAge(at: number | null, now: number): string {
  if (at === null || !Number.isFinite(at) || at <= 0) return '—';
  const diff = Math.max(0, now - at);
  if (diff < 15_000) return '刚刚';
  if (diff < 60_000) return `${Math.round(diff / 1_000)} 秒前`;
  if (diff < 3_600_000) return `${Math.round(diff / 60_000)} 分钟前`;
  if (diff < 86_400_000) return `${(diff / 3_600_000).toFixed(1)} 小时前`;
  return `${(diff / 86_400_000).toFixed(1)} 天前`;
}

export function fmtShortAddr(addr: string): string {
  if (!addr || addr.length < 12) return addr || '—';
  return `${addr.slice(0, 6)}…${addr.slice(-4)}`;
}

export function fmtDateTime(ms: number | null): string {
  if (ms === null || !Number.isFinite(ms) || ms <= 0) return '—';
  const d = new Date(ms);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

export function chartXTick(range: ApyxHistoryRange): (time: number) => string {
  const pad = (n: number) => String(n).padStart(2, '0');
  if (range === '24h') {
    return time => {
      const d = new Date(time);
      return `${pad(d.getHours())}:${pad(d.getMinutes())}`;
    };
  }
  return time => {
    const d = new Date(time);
    return `${pad(d.getMonth() + 1)}/${pad(d.getDate())}`;
  };
}

export function backfillLabel(state: ApyxSnapshotView['storage']['backfillState']): string {
  switch (state) {
    case 'running': return '回填中';
    case 'done': return '已完成';
    case 'partial': return '部分回填';
    default: return '待回填';
  }
}

export function venueDisplayName(venue: string): string {
  switch (venue.toLowerCase()) {
    case 'binance': return 'Binance';
    case 'hyperliquid': return 'Hyperliquid';
    case 'lighter': return 'Lighter';
    case 'okx': return 'OKX';
    case 'bybit': return 'Bybit';
    case 'gate': return 'Gate';
    case 'bitget': return 'Bitget';
    default: return venue;
  }
}

export interface PlotRow {
  time: number;
  [key: string]: number | null;
}

export interface BuiltPlotData {
  rows: PlotRow[];
  hoverRows: PlotRow[];
  xDomain: [number, number];
  yDomain: [number, number];
  yTicks: number[];
  hasData: boolean;
}

/**
 * 按窗口跨度与服务端 720 点保峰保谷抽稀步长动态计算断线阈值：
 * 24h 保持 30 分钟，7d/30d/90d/all 按 3× 抽稀桶宽放宽，防止连续长窗口曲线被固定 30m 切碎成散点。
 */
export function sampleGapThresholdMs(history: Pick<ApyxHistoryView, 'from' | 'to'>): number {
  const span = Math.max(0, history.to - history.from);
  const bucketSpan = span / 360;
  return Math.max(APYX_SAMPLE_GAP_MS, Math.ceil(bucketSpan * 3));
}

function insertSampleGaps(rows: readonly PlotRow[], gapMs: number): PlotRow[] {
  if (rows.length <= 1) return [...rows];
  const out: PlotRow[] = [rows[0]!];
  for (let i = 1; i < rows.length; i++) {
    const prev = rows[i - 1]!;
    const curr = rows[i]!;
    if (curr.time - prev.time > gapMs) {
      out.push({ time: Math.min(curr.time - 1, prev.time + 1) });
    }
    out.push(curr);
  }
  return out;
}

function computeXDomain(history: Pick<ApyxHistoryView, 'range' | 'from' | 'to'>, rows: readonly PlotRow[]): [number, number] {
  const baseLo = history.from;
  const baseHi = Math.max(baseLo + 60_000, history.to);
  if (rows.length === 0) return [baseLo, baseHi];
  if (history.range !== 'all') {
    // 固定窗口严守 [from, to]，防止窗口前补入的周末预言机参考轮次把 24h 图横轴拉宽到数天
    const hi = Math.max(baseHi, rows[rows.length - 1]!.time);
    return [baseLo, hi];
  }
  const lo = Math.min(baseLo, rows[0]!.time);
  const hi = Math.max(baseHi, rows[rows.length - 1]!.time);
  return hi > lo ? [lo, hi] : [lo - 60_000, hi + 60_000];
}

function minMaxFinite(rows: readonly PlotRow[], keys: readonly string[]): { min: number; max: number } | null {
  let min = Infinity;
  let max = -Infinity;
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i]!;
    for (let k = 0; k < keys.length; k++) {
      const v = row[keys[k]!];
      if (typeof v === 'number' && Number.isFinite(v)) {
        if (v < min) min = v;
        if (v > max) max = v;
      }
    }
  }
  return min <= max ? { min, max } : null;
}

function ensureSortedByTime<T extends { at: number }>(items: readonly T[]): readonly T[] {
  for (let i = 1; i < items.length; i++) {
    if (items[i]!.at < items[i - 1]!.at) return [...items].sort((a, b) => a.at - b.at);
  }
  return items;
}

function lerpNullable(a: number | null, b: number | null, ratio: number): number | null {
  if (a === null || b === null || !Number.isFinite(a) || !Number.isFinite(b)) return null;
  return a + (b - a) * ratio;
}

export function buildRatioPlotData(history: ApyxHistoryView): BuiltPlotData {
  const gapMs = sampleGapThresholdMs(history);
  const ordered = ensureSortedByTime(history.samples);
  const hoverRows: PlotRow[] = ordered
    .filter(s => s.apxToCr !== null || s.apyToVault !== null || s.apyToNav !== null)
    .map(s => ({
      time: s.at,
      apxToCr: s.apxToCr,
      apyToVault: s.apyToVault,
      apyToNav: s.apyToNav,
    }));
  const rows = insertSampleGaps(hoverRows, gapMs);
  const bounds = minMaxFinite(hoverRows, ['apxToCr', 'apyToVault', 'apyToNav']);
  if (!bounds) {
    return {
      rows: [],
      hoverRows: [],
      xDomain: [history.from, Math.max(history.from + 60_000, history.to)],
      yDomain: [0.9, 1.02],
      yTicks: [0.9, 0.94, 0.98, 1.02],
      hasData: false,
    };
  }
  const dataMin = Math.min(bounds.min, 0.94);
  const dataMax = Math.max(bounds.max, 1.005);
  const pad = Math.max(0.006, (dataMax - dataMin) * 0.12);
  const axis = niceAxis(Math.max(0.5, dataMin - pad), dataMax + pad, 5);
  return {
    rows,
    hoverRows,
    xDomain: computeXDomain(history, hoverRows),
    yDomain: axis.domain,
    yTicks: axis.ticks,
    hasData: true,
  };
}

export function buildPricePlotData(history: ApyxHistoryView): BuiltPlotData {
  const gapMs = sampleGapThresholdMs(history);
  const clampBefore = history.range !== 'all' ? history.from : -Infinity;

  // 1) 规范化预言机轮次：固定窗口前补入的休市参考轮次钳制到 history.from 左边界，避免拉伸 X 轴。
  const oracleByTime = new Map<number, number>();
  const sortedRounds = [...(history.oracleRounds as readonly ApyxOracleRoundPoint[])].sort((a, b) => a.at - b.at);
  for (const r of sortedRounds) {
    const t = r.at < clampBefore ? history.from : r.at;
    oracleByTime.set(t, r.cr);
  }

  // 2) 规范化 5m 采样点（严格按时间升序）
  const sortedSamples = [...(history.samples as readonly ApyxSamplePoint[])]
    .filter(s => s.cappedCr !== null || s.apxUsd !== null || (s.strcUsd !== null && s.strcUsd > 0))
    .sort((a, b) => a.at - b.at);
  const sampleByTime = new Map<number, { cappedCr: number | null; apxUsd: number | null; strc100: number | null }>();
  for (const s of sortedSamples) {
    sampleByTime.set(s.at, {
      cappedCr: s.cappedCr,
      apxUsd: s.apxUsd,
      strc100: s.strcUsd !== null && s.strcUsd > 0 ? Math.round((s.strcUsd / 100) * 100_000) / 100_000 : null,
    });
  }

  // 3) 计算严格升序的时间轴与真实采样缺口（仅超 gapMs 插入断线点，不破坏单调排序）
  const sampleTimes = [...sampleByTime.keys()].sort((a, b) => a - b);
  const gapTimes = new Set<number>();
  for (let i = 1; i < sampleTimes.length; i++) {
    const prevT = sampleTimes[i - 1]!;
    const currT = sampleTimes[i]!;
    if (currT - prevT > gapMs) {
      const marker = Math.min(currT - 1, prevT + 1);
      if (!sampleByTime.has(marker)) gapTimes.add(marker);
    }
  }

  const allTimes = [...new Set<number>([...oracleByTime.keys(), ...sampleTimes, ...gapTimes])].sort((a, b) => a - b);
  const realTimes = [...new Set<number>([...oracleByTime.keys(), ...sampleTimes])].sort((a, b) => a - b);

  // 4) 构造绘图 rows（严格升序）：
  //    - oracleCr 按阶梯前向延展，不断线且绝不向过去折返；
  //    - 仅含预言机更新且落在连续非缺口采样段内的点对 apxUsd/strc100 线性插值，防止预言机更新打断价格折线；
  //    - 真实采样缺口内（相邻采样 > gapMs）置为 null 实现断线。
  const rows: PlotRow[] = [];
  let carriedCr: number | null = null;
  let sIdx = 0;
  for (const t of allTimes) {
    while (sIdx < sampleTimes.length && sampleTimes[sIdx]! < t) sIdx++;
    const exactOracle = oracleByTime.get(t);
    const exactSample = sampleByTime.get(t);
    if (exactOracle !== undefined) carriedCr = exactOracle;
    else if (exactSample?.cappedCr !== null && exactSample?.cappedCr !== undefined) carriedCr = exactSample.cappedCr;

    let apxUsd: number | null = null;
    let strc100: number | null = null;
    if (exactSample) {
      apxUsd = exactSample.apxUsd;
      strc100 = exactSample.strc100;
    } else if (!gapTimes.has(t) && sIdx > 0 && sIdx < sampleTimes.length) {
      const prevT = sampleTimes[sIdx - 1]!;
      const nextT = sampleTimes[sIdx]!;
      if (nextT - prevT <= gapMs) {
        const prevS = sampleByTime.get(prevT)!;
        const nextS = sampleByTime.get(nextT)!;
        const ratio = (t - prevT) / (nextT - prevT);
        apxUsd = lerpNullable(prevS.apxUsd, nextS.apxUsd, ratio);
        strc100 = lerpNullable(prevS.strc100, nextS.strc100, ratio);
      }
    }
    rows.push({ time: t, oracleCr: carriedCr, apxUsd, strc100 });
  }

  // 5) hoverRows 仅包含真实时点与未插值的真实观测值
  let hoverCr: number | null = null;
  const hoverRows: PlotRow[] = realTimes.map(t => {
    const exactOracle = oracleByTime.get(t);
    const exactSample = sampleByTime.get(t);
    if (exactOracle !== undefined) hoverCr = exactOracle;
    else if (exactSample?.cappedCr !== null && exactSample?.cappedCr !== undefined) hoverCr = exactSample.cappedCr;
    return {
      time: t,
      oracleCr: hoverCr,
      apxUsd: exactSample?.apxUsd ?? null,
      strc100: exactSample?.strc100 ?? null,
    };
  });

  const bounds = minMaxFinite(hoverRows, ['oracleCr', 'apxUsd', 'strc100']);
  if (!bounds) {
    return {
      rows: [],
      hoverRows: [],
      xDomain: [history.from, Math.max(history.from + 60_000, history.to)],
      yDomain: [0.8, 1.02],
      yTicks: [0.8, 0.85, 0.9, 0.95, 1.0],
      hasData: false,
    };
  }
  const dataMin = bounds.min;
  const dataMax = Math.max(bounds.max, 1.0);
  const pad = Math.max(0.01, (dataMax - dataMin) * 0.12);
  const axis = niceAxis(Math.max(0, dataMin - pad), dataMax + pad, 5);
  return {
    rows,
    hoverRows,
    xDomain: computeXDomain(history, hoverRows),
    yDomain: axis.domain,
    yTicks: axis.ticks,
    hasData: true,
  };
}

export function buildMorphoPlotData(history: ApyxHistoryView): BuiltPlotData {
  const gapMs = sampleGapThresholdMs(history);
  const ordered = ensureSortedByTime(history.samples);
  const hoverRows: PlotRow[] = ordered
    .filter(s =>
      s.morphoUsdcUtil !== null || s.morphoApxUtil !== null
      || s.morphoUsdcBorrowApy !== null || s.morphoApxBorrowApy !== null,
    )
    .map(s => ({
      time: s.at,
      usdcUtil: s.morphoUsdcUtil !== null ? Math.round(s.morphoUsdcUtil * 10_000) / 100 : null,
      apxUtil: s.morphoApxUtil !== null ? Math.round(s.morphoApxUtil * 10_000) / 100 : null,
      usdcApy: s.morphoUsdcBorrowApy !== null ? Math.round(s.morphoUsdcBorrowApy * 10_000) / 100 : null,
      apxApy: s.morphoApxBorrowApy !== null ? Math.round(s.morphoApxBorrowApy * 10_000) / 100 : null,
    }));
  const rows = insertSampleGaps(hoverRows, gapMs);
  const bounds = minMaxFinite(hoverRows, ['usdcUtil', 'apxUtil', 'usdcApy', 'apxApy']);
  if (!bounds) {
    return {
      rows: [],
      hoverRows: [],
      xDomain: [history.from, Math.max(history.from + 60_000, history.to)],
      yDomain: [0, 100],
      yTicks: [0, 25, 50, 75, 100],
      hasData: false,
    };
  }
  const hi = Math.max(100, Math.ceil(bounds.max / 10) * 10);
  const axis = fixedAxis(0, hi, 5);
  return {
    rows,
    hoverRows,
    xDomain: computeXDomain(history, hoverRows),
    yDomain: axis.domain,
    yTicks: axis.ticks,
    hasData: true,
  };
}
