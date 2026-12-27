// 组合绩效分析引擎（docs/analytics.md）：
// - 基于 asset.sqlite 净值快照（history.trend）与可选窗口（7d/30d/90d/all）计算累计收益、最大回撤（金额/百分比及峰谷恢复日）
// - 年化夏普比率与索提诺比率采用 365 日历年、Rf=0 / MAR=0；有效日收益样本不足 < 3 个时严格返回 null 并注明样本数
// - 与策略已实现净盈亏汇总并列展示并标注口径差异，绝不编造缺失值
import {
  DAY_MS,
  finiteNum,
  isObj,
  windowBounds,
  round2,
  round4,
  sanitizeNote,
  strOrNull,
  type AnalyticsRange,
  type PortfolioDailyPoint,
  type PortfolioMetricsReport,
} from './types.ts';

export const MIN_ANNUALIZED_SAMPLES = 3;
const ANNUALIZATION_DAYS = 365;
const ZERO_STD_EPS = 1e-12;

export interface PortfolioMetricsInput {
  history: unknown;
  historyError?: string | null;
  strategyRealizedNetPnlUsd: number | null;
  strategyRealizedPartial: boolean;
  range: AnalyticsRange;
  nowMs: number;
}

interface RawTrendPoint {
  date: string;
  time: number;
  adjusted: number;
  held: number | null;
  partial: boolean;
}

function parseTrendPoints(raw: unknown): RawTrendPoint[] {
  if (!Array.isArray(raw)) return [];
  const byDate = new Map<string, RawTrendPoint>();
  for (const item of raw) {
    if (!isObj(item)) continue;
    const date = strOrNull(item.date);
    const time = finiteNum(item.time);
    const adjusted = finiteNum(item.adjusted);
    if (!date || time === null || adjusted === null) continue;
    const held = finiteNum(item.held);
    const missingCount = finiteNum(item.missingValues);
    const partial = item.partial === true || (missingCount !== null && missingCount > 0) || item.missingValues === true;
    const prev = byDate.get(date);
    if (!prev || time >= prev.time) {
      byDate.set(date, { date, time, adjusted, held, partial });
    }
  }
  return [...byDate.values()].sort((a, b) => a.time - b.time);
}

export interface AnnualizedIntervalStats {
  sharpeRatio: number | null;
  sortinoRatio: number | null;
  notes: string[];
}

/**
 * 不等距区间的年化夏普/索提诺（365 日历年化，Rf=0 / MAR=0）。
 * 每段区间收益 R_i 跨越 k_i 天：日均 μ = ΣR_i / Σk_i；日方差 σ² = Σ (R_i − k_i·μ)² / k_i / (m − 1)；
 * 下行日方差 = Σ_{R_i<0} R_i² / k_i / m。k_i 全为 1 时与逐日样本公式完全一致；跨多日区间不会把 k 日收益当 1 个日样本放大 √k 倍。
 */
export function annualizedIntervalStats(intervals: ReadonlyArray<{ ret: number; days: number }>): AnnualizedIntervalStats {
  const valid = intervals.filter(it => Number.isFinite(it.ret) && Number.isFinite(it.days) && it.days > 0);
  const m = valid.length;
  const notes: string[] = [];
  if (m < MIN_ANNUALIZED_SAMPLES) {
    notes.push(`有效日收益样本不足（当前 ${m} 个，至少需要 ${MIN_ANNUALIZED_SAMPLES} 个有效日收益点）`);
    return { sharpeRatio: null, sortinoRatio: null, notes };
  }
  let totalRet = 0;
  let totalDays = 0;
  for (const it of valid) {
    totalRet += it.ret;
    totalDays += it.days;
  }
  const mean = totalRet / totalDays;
  let sqDiff = 0;
  let downsideSq = 0;
  for (const it of valid) {
    const diff = it.ret - it.days * mean;
    sqDiff += (diff * diff) / it.days;
    if (it.ret < 0) downsideSq += (it.ret * it.ret) / it.days;
  }
  const std = Math.sqrt(sqDiff / (m - 1));
  const annFactor = Math.sqrt(ANNUALIZATION_DAYS);
  let sharpeRatio: number | null = null;
  let sortinoRatio: number | null = null;
  if (std > ZERO_STD_EPS) {
    sharpeRatio = round2((mean / std) * annFactor);
  } else {
    notes.push(`样本期内日收益波动率为 0（${m} 个日点），夏普比率无定义`);
  }
  const downsideDev = Math.sqrt(downsideSq / m);
  if (downsideDev > ZERO_STD_EPS) {
    sortinoRatio = round2((mean / downsideDev) * annFactor);
  } else {
    notes.push(`样本期内无负收益日（${m} 个日点下行波动率为 0），索提诺比率无定义`);
  }
  if (notes.length === 0) {
    notes.push(totalDays === m
      ? `基于 ${m} 个有效日收益点按 365 日历年化计算（Rf=0）`
      : `基于 ${m} 段有效区间收益（共 ${totalDays} 天，含跨日区间按天数加权）按 365 日历年化计算（Rf=0）`);
  }
  return { sharpeRatio, sortinoRatio, notes };
}

export function computePortfolioMetrics(input: PortfolioMetricsInput): PortfolioMetricsReport {
  const { range, nowMs, strategyRealizedNetPnlUsd, strategyRealizedPartial } = input;
  const { windowStartMs } = windowBounds(range, nowMs);
  const missingSources: string[] = [];
  const notes: string[] = [];

  const strategyRealizedNote = strategyRealizedNetPnlUsd === null
    ? '所选窗口内暂无支持已实现盈亏账本的实盘成交记录，或全部归因分项缺失。'
    : strategyRealizedPartial
      ? '策略已实现净盈亏仅汇总具备完整本地账本的实盘模块（不含未记账模块、纯模拟盘及未实现浮盈浮亏），与总资产净值变动存在口径差异。'
      : '策略已实现净盈亏汇总全部实盘已平仓/已结算流水，未计入出入金外的未实现浮盈浮亏。';

  if (input.historyError) {
    missingSources.push('asset');
    notes.push(`资产净值账本读取异常：${sanitizeNote(input.historyError)}`);
  }

  const rawHistory = isObj(input.history) ? input.history : null;
  const available = rawHistory !== null && !input.historyError;
  const imported = available && rawHistory.imported === true;
  const dataKind = rawHistory?.dataKind === 'personal' || rawHistory?.dataKind === 'example'
    ? rawHistory.dataKind
    : null;
  if (!available) {
    if (!missingSources.includes('asset')) missingSources.push('asset');
    notes.push('未配置资产账本模块，净值绩效与回撤指标不可用。');
    return {
      generatedAt: nowMs,
      range,
      windowStartMs,
      windowEndMs: nowMs,
      available: false,
      imported: false,
      dataKind: null,
      startDate: null,
      endDate: null,
      startEquityUsd: null,
      endEquityUsd: null,
      cumulativeReturnUsd: null,
      cumulativeReturnPct: null,
      maxDrawdownUsd: null,
      maxDrawdownPct: null,
      maxDrawdownPeakDate: null,
      maxDrawdownTroughDate: null,
      maxDrawdownRecoveredDate: null,
      sharpeRatio: null,
      sortinoRatio: null,
      validDailyReturnCount: 0,
      annualizedNote: '未配置资产账本，无有效日收益样本。',
      strategyRealizedNetPnlUsd,
      strategyRealizedNote,
      series: [],
      dataQuality: { partial: true, missingSources, notes },
    };
  }

  if (!imported) {
    notes.push('资产账本尚未导入历史净值快照。');
    return {
      generatedAt: nowMs,
      range,
      windowStartMs,
      windowEndMs: nowMs,
      available: true,
      imported: false,
      dataKind,
      startDate: null,
      endDate: null,
      startEquityUsd: null,
      endEquityUsd: null,
      cumulativeReturnUsd: null,
      cumulativeReturnPct: null,
      maxDrawdownUsd: null,
      maxDrawdownPct: null,
      maxDrawdownPeakDate: null,
      maxDrawdownTroughDate: null,
      maxDrawdownRecoveredDate: null,
      sharpeRatio: null,
      sortinoRatio: null,
      validDailyReturnCount: 0,
      annualizedNote: '尚未导入资产快照，有效日收益样本为 0。',
      strategyRealizedNetPnlUsd,
      strategyRealizedNote,
      series: [],
      dataQuality: { partial: true, missingSources, notes },
    };
  }

  const allPoints = parseTrendPoints(rawHistory.trend).filter(p => p.time <= nowMs);
  const points = windowStartMs === null
    ? allPoints
    : allPoints.filter(point => point.time >= windowStartMs);

  if (points.length === 0) {
    notes.push('所选时间窗口内无资产净值快照。');
    return {
      generatedAt: nowMs,
      range,
      windowStartMs,
      windowEndMs: nowMs,
      available: true,
      imported: true,
      dataKind,
      startDate: null,
      endDate: null,
      startEquityUsd: null,
      endEquityUsd: null,
      cumulativeReturnUsd: null,
      cumulativeReturnPct: null,
      maxDrawdownUsd: null,
      maxDrawdownPct: null,
      maxDrawdownPeakDate: null,
      maxDrawdownTroughDate: null,
      maxDrawdownRecoveredDate: null,
      sharpeRatio: null,
      sortinoRatio: null,
      validDailyReturnCount: 0,
      annualizedNote: '有效日收益样本不足（当前 0 个，至少需要 3 个有效日收益点）。',
      strategyRealizedNetPnlUsd,
      strategyRealizedNote,
      series: [],
      dataQuality: { partial: true, missingSources, notes },
    };
  }

  // 残缺快照（missingValues > 0 / partial）只在明细里标注，不参与期初期末、累计收益、回撤与日收益统计（与 #/asset 一致）。
  const complete = points.filter(point => !point.partial);
  const hasPartialSnapshot = complete.length < points.length;
  const first = complete[0] ?? null;
  const last = complete[complete.length - 1] ?? null;
  const startEquityUsd = first ? round2(first.adjusted) : null;
  const endEquityUsd = last ? round2(last.adjusted) : null;

  let cumulativeReturnUsd: number | null = null;
  let cumulativeReturnPct: number | null = null;
  if (!first || !last) {
    notes.push('窗口内仅有残缺估值快照，无法计算区间收益与回撤。');
  } else if (complete.length >= 2) {
    cumulativeReturnUsd = round2(last.adjusted - first.adjusted);
    if (first.adjusted > 0) {
      cumulativeReturnPct = round2(((last.adjusted - first.adjusted) / first.adjusted) * 100);
    } else {
      notes.push('窗口起始表内净值非正，无法计算累计收益率百分比。');
    }
  } else {
    notes.push('窗口内仅有 1 个完整净值快照，无法计算区间收益与回撤。');
  }

  let peakEquity = -Infinity;
  let peakDate: string | null = null;
  let maxDdUsd = 0;
  let maxDdPct = 0;
  let maxDdPeakDate: string | null = null;
  let maxDdTroughDate: string | null = null;
  let maxDdPeakValue: number | null = null;
  let maxDdTroughIdx = -1;
  let gapDaysDetected = false;

  // 每段区间收益 R 与跨越天数 k（相邻完整快照之间）。日频统计按时间加权估计，k=1 时与逐日样本公式完全一致。
  const intervals: Array<{ ret: number; days: number }> = [];
  const series: PortfolioDailyPoint[] = [];
  let prevComplete: RawTrendPoint | null = null;

  for (let i = 0; i < points.length; i++) {
    const pt = points[i]!;
    if (pt.partial) {
      series.push({
        date: pt.date,
        time: pt.time,
        equityUsd: round2(pt.adjusted),
        heldUsd: pt.held === null ? null : round2(pt.held),
        dailyReturnUsd: null,
        dailyReturnPct: null,
        cumReturnUsd: null,
        cumReturnPct: null,
        drawdownUsd: null,
        drawdownPct: null,
        partial: true,
      });
      continue;
    }

    let dailyReturnUsd: number | null = null;
    let dailyReturnPct: number | null = null;
    const prev = prevComplete;
    if (prev) {
      const stepDays = Math.round((pt.time - prev.time) / DAY_MS);
      if (stepDays > 1) gapDaysDetected = true;
      dailyReturnUsd = round2(pt.adjusted - prev.adjusted);
      if (prev.adjusted > 0 && pt.time > prev.time) {
        const ratio = (pt.adjusted - prev.adjusted) / prev.adjusted;
        dailyReturnPct = round4(ratio * 100);
        intervals.push({ ret: ratio, days: Math.max(1, stepDays) });
      }
    }
    prevComplete = pt;

    const base = first!;
    const cumReturnUsd = pt === base ? 0 : round2(pt.adjusted - base.adjusted);
    const cumReturnPct = base.adjusted > 0 ? round2(((pt.adjusted - base.adjusted) / base.adjusted) * 100) : null;

    let drawdownUsd: number | null = null;
    let drawdownPct: number | null = null;
    if (pt.adjusted > peakEquity) {
      peakEquity = pt.adjusted;
      peakDate = pt.date;
    }
    if (Number.isFinite(peakEquity) && peakEquity > 0) {
      drawdownUsd = round2(Math.min(0, pt.adjusted - peakEquity));
      drawdownPct = round4(Math.min(0, ((pt.adjusted - peakEquity) / peakEquity) * 100));
      const worsePct = drawdownPct < maxDdPct;
      const samePctWorseUsd = drawdownPct === maxDdPct && drawdownUsd < maxDdUsd;
      if (worsePct || samePctWorseUsd) {
        maxDdPct = drawdownPct;
        maxDdUsd = drawdownUsd;
        maxDdPeakDate = peakDate;
        maxDdTroughDate = pt.date;
        maxDdPeakValue = peakEquity;
        maxDdTroughIdx = i;
      }
    }

    series.push({
      date: pt.date,
      time: pt.time,
      equityUsd: round2(pt.adjusted),
      heldUsd: pt.held === null ? null : round2(pt.held),
      dailyReturnUsd,
      dailyReturnPct,
      cumReturnUsd,
      cumReturnPct,
      drawdownUsd,
      drawdownPct,
      partial: pt.partial,
    });
  }

  let maxDrawdownUsd: number | null = null;
  let maxDrawdownPct: number | null = null;
  let maxDrawdownPeakDate: string | null = null;
  let maxDrawdownTroughDate: string | null = null;
  let maxDrawdownRecoveredDate: string | null = null;

  if (complete.length >= 2 && first && Number.isFinite(peakEquity) && peakEquity > 0) {
    maxDrawdownUsd = round2(maxDdUsd);
    maxDrawdownPct = round2(maxDdPct);
    if (maxDdUsd < 0 && maxDdTroughIdx >= 0 && maxDdPeakValue !== null) {
      maxDrawdownPeakDate = maxDdPeakDate;
      maxDrawdownTroughDate = maxDdTroughDate;
      for (let j = maxDdTroughIdx + 1; j < points.length; j++) {
        const candidate = points[j]!;
        if (!candidate.partial && candidate.adjusted >= maxDdPeakValue) {
          maxDrawdownRecoveredDate = candidate.date;
          break;
        }
      }
    } else {
      // 全程创新高无回撤
      maxDrawdownPeakDate = first.date;
      maxDrawdownTroughDate = first.date;
      maxDrawdownRecoveredDate = first.date;
    }
  }

  const stats = annualizedIntervalStats(intervals);
  const validDailyReturnCount = intervals.length;
  const sharpeRatio = stats.sharpeRatio;
  const sortinoRatio = stats.sortinoRatio;
  const annualizedNotes = stats.notes;

  if (hasPartialSnapshot) {
    notes.push('窗口内存在部分估值/含旧值的资产快照，已于明细标记 partial，不计入收益、回撤与波动率统计。');
  }
  if (gapDaysDetected) {
    notes.push('窗口内存在跨日采样缺口，跨日区间收益按跨越天数做时间加权方差估计，不按单日样本放大夏普/索提诺。');
  }

  return {
    generatedAt: nowMs,
    range,
    windowStartMs,
    windowEndMs: nowMs,
    available: true,
    imported: true,
    dataKind,
    startDate: first ? first.date : null,
    endDate: last ? last.date : null,
    startEquityUsd,
    endEquityUsd,
    cumulativeReturnUsd,
    cumulativeReturnPct,
    maxDrawdownUsd,
    maxDrawdownPct,
    maxDrawdownPeakDate,
    maxDrawdownTroughDate,
    maxDrawdownRecoveredDate,
    sharpeRatio,
    sortinoRatio,
    validDailyReturnCount,
    annualizedNote: annualizedNotes.join('；'),
    strategyRealizedNetPnlUsd,
    strategyRealizedNote,
    series,
    dataQuality: {
      partial: hasPartialSnapshot || complete.length < 2 || validDailyReturnCount < MIN_ANNUALIZED_SAMPLES || missingSources.length > 0,
      missingSources,
      notes,
    },
  };
}
