// Pure DOM-free view-model, form conversion, comparison diff, and SVG plot builder for ReplayPage.
import type {
  DualLegStrategyParams,
  NativeSpreadStrategyParams,
  ReplayDatasetInfo,
  ReplayExecutionParams,
  ReplayReport,
  ReplayRunRequest,
  ReplayStrategyId,
} from '../../../src/replay/types.ts';

export type ReplayPlotLayer =
  | { kind: 'line'; key: string; color: string; width: number; dash?: string; opacity?: number; active?: boolean }
  | { kind: 'area'; key: string; lower: string | number; fill: string; opacity?: number };

export const STRATEGY_LABELS: Record<ReplayStrategyId, string> = {
  'dual-leg': '双腿价差（原油 / 海力士 / 金油）',
  'native-spread': '跨所合约价差（Native Spread）',
};

export const REJECTION_LABELS: Record<string, string> = {
  stale_quote: '盘口过期（超过时效上限）',
  window_skew: '跨腿跨窗（双腿时间差超限）',
  step_size: '步长对齐失败（无法按共同步长取整）',
  min_qty: '低于交易所最小数量',
  min_notional: '低于交易所最小名义额',
  insufficient_depth: '盘口深度不足',
  max_position: '达到最大持仓上限',
  min_hold: '未满最小持仓时间',
  cooldown: '平仓冷却期内',
  end_of_stream: '期末取消未到期委托',
  missing_quote: '缺少有效报价',
  crossed_book: '买卖盘倒挂异常',
  batch_remainder: '分批余单不足最小量（L227）',
};

export const EXIT_REASON_LABELS: Record<string, string> = {
  regression: '价差回归',
  'stop-loss': '止损平仓',
  'end-of-stream': '期末估值结算',
};

export interface ReplayFormDraft {
  datasetId: string;
  strategy: ReplayStrategyId;
  // Execution params (as string inputs)
  latencyMs: string;
  makerFeeBps: string;
  takerFeeBps: string;
  slippageBps: string;
  maxQuoteAgeMs: string;
  maxWindowSkewMs: string;
  initialCapitalUsd: string;
  // Dual-leg params
  legAVenue: string;
  legASymbol: string;
  legBVenue: string;
  legBSymbol: string;
  spreadMode: 'absolute' | 'bps';
  direction: 'both' | 'short-spread' | 'long-spread';
  anchorSpread: string;
  openThreshold: string;
  closeThreshold: string;
  dualOrderNotionalUsd: string;
  dualMaxPositionUsd: string;
  dualMinHoldMs: string;
  dualCooldownMs: string;
  dualStopLossBps: string;
  useMakerLead: boolean;
  // Native-spread params
  nativeSymbol: string;
  longVenue: string;
  shortVenue: string;
  openSpreadBps: string;
  closeSpreadBps: string;
  nativeStopLossBps: string;
  nativeOrderNotionalUsd: string;
  nativeMaxPositionUsd: string;
  hedgeDelayMs: string;
  nativeMinHoldMs: string;
  nativeCooldownMs: string;
  sustainedMs: string;
  maxBatches: string;
}

function defaultDualLeg(dataset: ReplayDatasetInfo): DualLegStrategyParams {
  if (dataset.recommendedStrategy === 'dual-leg' && 'legA' in dataset.defaultParams) {
    return dataset.defaultParams;
  }
  const a = dataset.instruments[0] ?? { venue: 'binance', symbol: 'BZUSDT' };
  const b = dataset.instruments[1] ?? { venue: 'binance', symbol: 'CLUSDT' };
  const isOil = a.symbol === 'BZUSDT' && b.symbol === 'CLUSDT';
  return {
    legA: { venue: a.venue, symbol: a.symbol },
    legB: { venue: b.venue, symbol: b.symbol },
    spreadMode: isOil ? 'absolute' : 'bps',
    direction: 'both',
    anchorSpread: isOil ? 3.5 : 0,
    openThreshold: isOil ? 0.45 : 18,
    closeThreshold: isOil ? 0.12 : 4,
    orderNotionalUsd: 1_500,
    maxPositionNotionalUsd: 3_000,
    minHoldMs: 20_000,
    cooldownMs: 10_000,
    stopLossBps: 200,
    useMakerLead: false,
  };
}

function defaultNativeSpread(dataset: ReplayDatasetInfo): NativeSpreadStrategyParams {
  if (dataset.recommendedStrategy === 'native-spread' && 'longVenue' in dataset.defaultParams) {
    return dataset.defaultParams;
  }
  const a = dataset.instruments[0] ?? { venue: 'binance', symbol: 'BTCUSDT' };
  const b = dataset.instruments.find(inst => inst.symbol === a.symbol && inst.venue !== a.venue)
    ?? dataset.instruments[1]
    ?? { venue: 'okx', symbol: a.symbol };
  return {
    symbol: a.symbol,
    longVenue: a.venue,
    shortVenue: b.venue === a.venue ? 'okx' : b.venue,
    openSpreadBps: 18,
    closeSpreadBps: 4,
    stopLossBps: 55,
    orderNotionalUsd: 2_500,
    maxPositionNotionalUsd: 5_000,
    hedgeDelayMs: 120,
    minHoldMs: 10_000,
    cooldownMs: 10_000,
    sustainedMs: 0,
    maxBatches: 1,
  };
}

export function createDraftFromDataset(dataset: ReplayDatasetInfo, strategyOverride?: ReplayStrategyId): ReplayFormDraft {
  const exec: ReplayExecutionParams = dataset.defaultExecution;
  const dual = defaultDualLeg(dataset);
  const native = defaultNativeSpread(dataset);
  return {
    datasetId: dataset.id,
    strategy: strategyOverride ?? dataset.recommendedStrategy,
    latencyMs: String(exec.latencyMs),
    makerFeeBps: String(exec.makerFeeBps),
    takerFeeBps: String(exec.takerFeeBps),
    slippageBps: String(exec.slippageBps),
    maxQuoteAgeMs: String(exec.maxQuoteAgeMs),
    maxWindowSkewMs: String(exec.maxWindowSkewMs),
    initialCapitalUsd: String(exec.initialCapitalUsd),
    legAVenue: dual.legA.venue,
    legASymbol: dual.legA.symbol,
    legBVenue: dual.legB.venue,
    legBSymbol: dual.legB.symbol,
    spreadMode: dual.spreadMode,
    direction: dual.direction,
    anchorSpread: String(dual.anchorSpread),
    openThreshold: String(dual.openThreshold),
    closeThreshold: String(dual.closeThreshold),
    dualOrderNotionalUsd: String(dual.orderNotionalUsd),
    dualMaxPositionUsd: String(dual.maxPositionNotionalUsd),
    dualMinHoldMs: String(dual.minHoldMs),
    dualCooldownMs: String(dual.cooldownMs),
    dualStopLossBps: String(dual.stopLossBps),
    useMakerLead: dual.useMakerLead,
    nativeSymbol: native.symbol,
    longVenue: native.longVenue,
    shortVenue: native.shortVenue,
    openSpreadBps: String(native.openSpreadBps),
    closeSpreadBps: String(native.closeSpreadBps),
    nativeStopLossBps: String(native.stopLossBps),
    nativeOrderNotionalUsd: String(native.orderNotionalUsd),
    nativeMaxPositionUsd: String(native.maxPositionNotionalUsd),
    hedgeDelayMs: String(native.hedgeDelayMs),
    nativeMinHoldMs: String(native.minHoldMs),
    nativeCooldownMs: String(native.cooldownMs),
    sustainedMs: String(native.sustainedMs),
    maxBatches: String(native.maxBatches),
  };
}

function parseNumInput(raw: string, label: string, min: number, max: number, integer = false): number | string {
  const trimmed = raw.trim();
  if (!trimmed) return `${label}不能为空`;
  const val = Number(trimmed);
  if (!Number.isFinite(val)) return `${label}必须是有效数字`;
  if (integer && !Number.isInteger(val)) return `${label}必须是整数`;
  if (val < min || val > max) return `${label}须在 ${min} 至 ${max} 之间`;
  return val;
}

export function buildRunRequest(draft: ReplayFormDraft): { ok: true; payload: ReplayRunRequest } | { ok: false; error: string } {
  if (!draft.datasetId.trim()) return { ok: false, error: '请选择数据集' };

  const latencyMs = parseNumInput(draft.latencyMs, '执行延迟 (ms)', 0, 10_000, true);
  if (typeof latencyMs === 'string') return { ok: false, error: latencyMs };
  const makerFeeBps = parseNumInput(draft.makerFeeBps, 'Maker 费率 (bps)', 0, 100);
  if (typeof makerFeeBps === 'string') return { ok: false, error: makerFeeBps };
  const takerFeeBps = parseNumInput(draft.takerFeeBps, 'Taker 费率 (bps)', 0, 100);
  if (typeof takerFeeBps === 'string') return { ok: false, error: takerFeeBps };
  const slippageBps = parseNumInput(draft.slippageBps, '附加滑点 (bps)', 0, 200);
  if (typeof slippageBps === 'string') return { ok: false, error: slippageBps };
  const maxQuoteAgeMs = parseNumInput(draft.maxQuoteAgeMs, '盘口过期上限 (ms)', 100, 120_000, true);
  if (typeof maxQuoteAgeMs === 'string') return { ok: false, error: maxQuoteAgeMs };
  const maxWindowSkewMs = parseNumInput(draft.maxWindowSkewMs, '跨腿同窗上限 (ms)', 50, 30_000, true);
  if (typeof maxWindowSkewMs === 'string') return { ok: false, error: maxWindowSkewMs };
  const initialCapitalUsd = parseNumInput(draft.initialCapitalUsd, '初始资金 (USD)', 100, 10_000_000);
  if (typeof initialCapitalUsd === 'string') return { ok: false, error: initialCapitalUsd };

  const execution: ReplayExecutionParams = {
    latencyMs,
    makerFeeBps,
    takerFeeBps,
    slippageBps,
    maxQuoteAgeMs,
    maxWindowSkewMs,
    initialCapitalUsd,
  };

  if (draft.strategy === 'dual-leg') {
    const legAVenue = draft.legAVenue.trim();
    const legASymbol = draft.legASymbol.trim();
    const legBVenue = draft.legBVenue.trim();
    const legBSymbol = draft.legBSymbol.trim();
    if (!legAVenue || !legASymbol || !legBVenue || !legBSymbol) {
      return { ok: false, error: '请填写完整的 A/B 腿交易所与合约代码' };
    }
    if (legAVenue === legBVenue && legASymbol === legBSymbol) {
      return { ok: false, error: 'A 腿与 B 腿不能完全相同' };
    }
    const anchorSpread = parseNumInput(draft.anchorSpread, '中枢价差', -10_000, 10_000);
    if (typeof anchorSpread === 'string') return { ok: false, error: anchorSpread };
    const openThreshold = parseNumInput(draft.openThreshold, '开仓阈值', -10_000, 10_000);
    if (typeof openThreshold === 'string') return { ok: false, error: openThreshold };
    const closeThreshold = parseNumInput(draft.closeThreshold, '平仓阈值', -10_000, 10_000);
    if (typeof closeThreshold === 'string') return { ok: false, error: closeThreshold };
    if (draft.direction === 'both' && (openThreshold <= 0 || closeThreshold >= openThreshold)) {
      return { ok: false, error: '双向模式须满足 开仓阈值 > 0 且 平仓阈值 < 开仓阈值' };
    }
    if (draft.direction === 'short-spread' && closeThreshold >= openThreshold) {
      return { ok: false, error: '做空价差须满足 平仓阈值 < 开仓阈值' };
    }
    if (draft.direction === 'long-spread' && closeThreshold <= openThreshold) {
      return { ok: false, error: '做多价差须满足 平仓阈值 > 开仓阈值' };
    }
    const orderNotionalUsd = parseNumInput(draft.dualOrderNotionalUsd, '单笔名义额', 10, 1_000_000);
    if (typeof orderNotionalUsd === 'string') return { ok: false, error: orderNotionalUsd };
    const maxPositionNotionalUsd = parseNumInput(draft.dualMaxPositionUsd, '最大持仓名义额', orderNotionalUsd, 5_000_000);
    if (typeof maxPositionNotionalUsd === 'string') return { ok: false, error: maxPositionNotionalUsd };
    const minHoldMs = parseNumInput(draft.dualMinHoldMs, '最小持仓时间 (ms)', 0, 86_400_000, true);
    if (typeof minHoldMs === 'string') return { ok: false, error: minHoldMs };
    const cooldownMs = parseNumInput(draft.dualCooldownMs, '冷却时间 (ms)', 0, 86_400_000, true);
    if (typeof cooldownMs === 'string') return { ok: false, error: cooldownMs };
    const stopLossBps = parseNumInput(draft.dualStopLossBps, '止损线 (bps)', 0, 5_000);
    if (typeof stopLossBps === 'string') return { ok: false, error: stopLossBps };

    return {
      ok: true,
      payload: {
        datasetId: draft.datasetId.trim(),
        strategy: 'dual-leg',
        execution,
        strategyParams: {
          legA: { venue: legAVenue, symbol: legASymbol },
          legB: { venue: legBVenue, symbol: legBSymbol },
          spreadMode: draft.spreadMode,
          direction: draft.direction,
          anchorSpread,
          openThreshold,
          closeThreshold,
          orderNotionalUsd,
          maxPositionNotionalUsd,
          minHoldMs,
          cooldownMs,
          stopLossBps,
          useMakerLead: draft.useMakerLead,
        },
      },
    };
  }

  const symbol = draft.nativeSymbol.trim();
  const longVenue = draft.longVenue.trim();
  const shortVenue = draft.shortVenue.trim();
  if (!symbol || !longVenue || !shortVenue) {
    return { ok: false, error: '请填写完整的合约代码与多空交易所' };
  }
  if (longVenue === shortVenue) {
    return { ok: false, error: '跨所策略的多空交易所不能相同' };
  }
  const openSpreadBps = parseNumInput(draft.openSpreadBps, '开仓价差 (bps)', -1_000, 5_000);
  if (typeof openSpreadBps === 'string') return { ok: false, error: openSpreadBps };
  const closeSpreadBps = parseNumInput(draft.closeSpreadBps, '平仓价差 (bps)', -1_000, 5_000);
  if (typeof closeSpreadBps === 'string') return { ok: false, error: closeSpreadBps };
  if (closeSpreadBps >= openSpreadBps) {
    return { ok: false, error: '跨所策略须满足 平仓价差 < 开仓价差' };
  }
  const stopLossBps = parseNumInput(draft.nativeStopLossBps, '止损线 (bps)', 0, 5_000);
  if (typeof stopLossBps === 'string') return { ok: false, error: stopLossBps };
  const orderNotionalUsd = parseNumInput(draft.nativeOrderNotionalUsd, '单笔名义额', 10, 1_000_000);
  if (typeof orderNotionalUsd === 'string') return { ok: false, error: orderNotionalUsd };
  const maxPositionNotionalUsd = parseNumInput(draft.nativeMaxPositionUsd, '最大持仓名义额', orderNotionalUsd, 5_000_000);
  if (typeof maxPositionNotionalUsd === 'string') return { ok: false, error: maxPositionNotionalUsd };
  const hedgeDelayMs = parseNumInput(draft.hedgeDelayMs, '对冲延迟 (ms)', 0, 10_000, true);
  if (typeof hedgeDelayMs === 'string') return { ok: false, error: hedgeDelayMs };
  const minHoldMs = parseNumInput(draft.nativeMinHoldMs, '最小持仓时间 (ms)', 0, 86_400_000, true);
  if (typeof minHoldMs === 'string') return { ok: false, error: minHoldMs };
  const cooldownMs = parseNumInput(draft.nativeCooldownMs, '冷却时间 (ms)', 0, 86_400_000, true);
  if (typeof cooldownMs === 'string') return { ok: false, error: cooldownMs };
  const sustainedMs = parseNumInput(draft.sustainedMs, '持续触发窗口 (ms)', 0, 300_000, true);
  if (typeof sustainedMs === 'string') return { ok: false, error: sustainedMs };
  const maxBatches = parseNumInput(draft.maxBatches, '分批数', 1, 10, true);
  if (typeof maxBatches === 'string') return { ok: false, error: maxBatches };

  return {
    ok: true,
    payload: {
      datasetId: draft.datasetId.trim(),
      strategy: 'native-spread',
      execution,
      strategyParams: {
        symbol,
        longVenue,
        shortVenue,
        openSpreadBps,
        closeSpreadBps,
        stopLossBps,
        orderNotionalUsd,
        maxPositionNotionalUsd,
        hedgeDelayMs,
        minHoldMs,
        cooldownMs,
        sustainedMs,
        maxBatches,
      },
    },
  };
}

export function formatReplayPrice(raw: string | number): string {
  const num = typeof raw === 'number' ? raw : Number(raw);
  if (!Number.isFinite(num)) return String(raw);
  const abs = Math.abs(num);
  if (abs === 0) return '0';
  if (abs >= 1_000) return num.toFixed(2);
  if (abs >= 1) return num.toFixed(4).replace(/(\.\d{2,}?)0+$/, '$1');
  if (abs >= 0.01) return num.toFixed(5).replace(/0+$/, '').replace(/\.$/, '');
  return num.toFixed(8).replace(/0+$/, '').replace(/\.$/, '');
}

export function formatSignedUsd(value: number): string {
  const prefix = value > 0 ? '+' : value < 0 ? '-' : '';
  return `${prefix}$${Math.abs(value).toFixed(2)}`;
}

export function formatSignedPct(value: number): string {
  const prefix = value > 0 ? '+' : value < 0 ? '-' : '';
  return `${prefix}${Math.abs(value).toFixed(2)}%`;
}

export function formatDurationMs(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return '0s';
  if (ms < 1_000) return `${Math.round(ms)}ms`;
  const sec = Math.round(ms / 1_000);
  if (sec < 60) return `${sec}s`;
  const min = Math.floor(sec / 60);
  const rem = sec % 60;
  return rem ? `${min}m ${rem}s` : `${min}m`;
}

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MiB`;
}

export function shortHash(hash: string): string {
  return hash.length <= 12 ? hash : `${hash.slice(0, 12)}…`;
}

export function replayExportUrl(runId: string, format: 'csv' | 'json'): string {
  return `/api/replay/runs/${encodeURIComponent(runId)}/export?format=${format}`;
}

export interface ReplayComparisonRow {
  label: string;
  primaryText: string;
  baselineText: string;
  deltaText: string;
  tone: 'pos' | 'neg' | 'flat';
}

export function buildComparisonRows(primary: ReplayReport, baseline: ReplayReport): ReplayComparisonRow[] {
  const a = primary.stats;
  const b = baseline.stats;
  const dNet = a.netPnlUsd - b.netPnlUsd;
  const dRet = a.returnPct - b.returnPct;
  const dWin = a.winRate - b.winRate;
  const dDd = a.maxDrawdownPct - b.maxDrawdownPct;
  const dSharpe = a.sharpeRatio !== null && b.sharpeRatio !== null ? a.sharpeRatio - b.sharpeRatio : null;
  const dTrades = a.tradeCount - b.tradeCount;
  const dFees = a.feeUsd - b.feeUsd;
  const dRej = a.totalRejections - b.totalRejections;
  const toneHigher = (d: number): 'pos' | 'neg' | 'flat' => (d > 1e-6 ? 'pos' : d < -1e-6 ? 'neg' : 'flat');
  const toneLower = (d: number): 'pos' | 'neg' | 'flat' => (d < -1e-6 ? 'pos' : d > 1e-6 ? 'neg' : 'flat');
  return [
    { label: '净盈亏', primaryText: formatSignedUsd(a.netPnlUsd), baselineText: formatSignedUsd(b.netPnlUsd), deltaText: formatSignedUsd(dNet), tone: toneHigher(dNet) },
    { label: '收益率', primaryText: formatSignedPct(a.returnPct), baselineText: formatSignedPct(b.returnPct), deltaText: formatSignedPct(dRet), tone: toneHigher(dRet) },
    { label: '胜率', primaryText: `${a.winRate.toFixed(1)}%`, baselineText: `${b.winRate.toFixed(1)}%`, deltaText: formatSignedPct(dWin), tone: toneHigher(dWin) },
    { label: '最大回撤', primaryText: `${a.maxDrawdownPct.toFixed(2)}%`, baselineText: `${b.maxDrawdownPct.toFixed(2)}%`, deltaText: formatSignedPct(dDd), tone: toneLower(dDd) },
    {
      label: '夏普比率',
      primaryText: a.sharpeRatio === null ? '—' : a.sharpeRatio.toFixed(2),
      baselineText: b.sharpeRatio === null ? '—' : b.sharpeRatio.toFixed(2),
      deltaText: dSharpe === null ? '—' : `${dSharpe >= 0 ? '+' : ''}${dSharpe.toFixed(2)}`,
      tone: dSharpe === null ? 'flat' : toneHigher(dSharpe),
    },
    { label: '成交笔数', primaryText: String(a.tradeCount), baselineText: String(b.tradeCount), deltaText: `${dTrades >= 0 ? '+' : ''}${dTrades}`, tone: 'flat' },
    { label: '手续费', primaryText: `$${a.feeUsd.toFixed(2)}`, baselineText: `$${b.feeUsd.toFixed(2)}`, deltaText: formatSignedUsd(dFees), tone: toneLower(dFees) },
    { label: '拒单次数', primaryText: String(a.totalRejections), baselineText: String(b.totalRejections), deltaText: `${dRej >= 0 ? '+' : ''}${dRej}`, tone: toneLower(dRej) },
  ];
}

export interface EquityPlotRow {
  time: number;
  equity: number | null;
  baselineEquity: number | null;
  realizedPnlUsd: number | null;
  unrealizedPnlUsd: number | null;
  drawdownPct: number | null;
}

export interface EquityPlotModel {
  rows: EquityPlotRow[];
  xDomain: [number, number];
  yDomain: [number, number];
  yTicks: number[];
  layers: ReplayPlotLayer[];
  hasBaselineOverlay: boolean;
}

export function buildEquityPlotModel(primary: ReplayReport, baseline: ReplayReport | null): EquityPlotModel | null {
  if (primary.equityCurve.length === 0) return null;

  const canOverlay = baseline !== null
    && baseline.id !== primary.id
    && baseline.datasetId === primary.datasetId
    && baseline.equityCurve.length > 0;

  const byTime = new Map<number, EquityPlotRow>();
  for (const pt of primary.equityCurve) {
    byTime.set(pt.ts, {
      time: pt.ts,
      equity: pt.equityUsd,
      baselineEquity: null,
      realizedPnlUsd: pt.realizedPnlUsd,
      unrealizedPnlUsd: pt.unrealizedPnlUsd,
      drawdownPct: pt.drawdownPct,
    });
  }

  if (canOverlay && baseline) {
    for (const pt of baseline.equityCurve) {
      const existing = byTime.get(pt.ts);
      if (existing) {
        existing.baselineEquity = pt.equityUsd;
      } else {
        byTime.set(pt.ts, {
          time: pt.ts,
          equity: null,
          baselineEquity: pt.equityUsd,
          realizedPnlUsd: null,
          unrealizedPnlUsd: null,
          drawdownPct: null,
        });
      }
    }
  }

  const rows = [...byTime.values()].sort((a, b) => a.time - b.time);
  const firstTs = rows[0]!.time;
  const lastTs = rows.at(-1)!.time;
  const xDomain: [number, number] = firstTs === lastTs ? [firstTs, firstTs + 60_000] : [firstTs, lastTs];

  let minVal = primary.execution.initialCapitalUsd;
  let maxVal = primary.execution.initialCapitalUsd;
  for (const row of rows) {
    if (row.equity !== null) {
      if (row.equity < minVal) minVal = row.equity;
      if (row.equity > maxVal) maxVal = row.equity;
    }
    if (row.baselineEquity !== null) {
      if (row.baselineEquity < minVal) minVal = row.baselineEquity;
      if (row.baselineEquity > maxVal) maxVal = row.baselineEquity;
    }
  }
  const span = Math.max(1, maxVal - minVal);
  const pad = span * 0.14;
  const yMin = minVal - pad;
  const yMax = maxVal + pad;
  const yTicks = [0, 0.25, 0.5, 0.75, 1].map(ratio => yMin + (yMax - yMin) * ratio);

  const layers: ReplayPlotLayer[] = [
    { kind: 'area', key: 'equity', lower: primary.execution.initialCapitalUsd, fill: 'var(--accent)', opacity: 0.14 },
    { kind: 'line', key: 'equity', color: 'var(--accent)', width: 2, active: true },
  ];
  if (canOverlay) {
    layers.push({ kind: 'line', key: 'baselineEquity', color: 'var(--warning)', width: 1.75, dash: '5 4', active: true });
  }

  return {
    rows,
    xDomain,
    yDomain: [yMin, yMax],
    yTicks,
    layers,
    hasBaselineOverlay: canOverlay,
  };
}
