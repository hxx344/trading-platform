// 平台熔断用的北京时间当日已实现净额（docs/loss-breaker.md）。与公开的 7d/30d/90d 归因共用读取函数，不改公开范围。
import {
  collectApyxExecAttribution,
  collectApyxFlashLoopAttribution,
  collectDexAttributionRows,
  collectExDivAttribution,
  collectMevAttribution,
  collectOptionsAttribution,
  type PnlAttributionCollectors,
} from './pnl-attribution.ts';
import type { AnalyticsModuleKey, StrategyAttributionRow } from './types.ts';

export type DailyLossCoverage = 'complete' | 'partial' | 'missing' | 'uncovered';

export interface DailyLossSource {
  module: AnalyticsModuleKey;
  label: string;
  coverage: DailyLossCoverage;
  /** 当日已实现净额，正为盈利；缺数据时为 null，不当作 0。 */
  netUsd: number | null;
  note: string | null;
}

export interface DailyLossReport {
  sources: DailyLossSource[];
}

const DEFAULT_TIMEOUT_MS = 1_500;
/** 当天没有平仓时，这些模块的 partial 只表示缺少明细字段，不表示漏掉了记录。 */
const ZERO_IS_COMPLETE = new Set<AnalyticsModuleKey>(['options', 'exdiv-arb', 'mev', 'dex-maker']);

export function dailySourceOf(row: StrategyAttributionRow): DailyLossSource | null {
  if (!row.enabled || row.paperOnly) return null;
  const base = { module: row.module, label: row.label };
  if (row.module === 'dex-scalp') {
    return { ...base, coverage: 'uncovered', netUsd: null, note: '没有北京时间当日口径，自身亏损不会触发熔断' };
  }
  if (row.dataQuality === 'unavailable') return { ...base, coverage: 'missing', netUsd: null, note: row.notes[0] ?? '读取失败' };
  if (row.tradeCount === 0) {
    const complete = row.dataQuality === 'complete' || ZERO_IS_COMPLETE.has(row.module);
    return { ...base, coverage: complete ? 'complete' : 'partial', netUsd: 0, note: complete ? null : '记录不完整，可能漏计' };
  }
  if (row.netPnlUsd === null) return { ...base, coverage: 'missing', netUsd: null, note: '当日有平仓，但净盈亏或手续费不完整' };
  return {
    ...base,
    coverage: row.dataQuality === 'complete' ? 'complete' : 'partial',
    netUsd: row.netPnlUsd,
    note: row.dataQuality === 'complete' ? null : '部分记录缺字段或可能被截断',
  };
}

export async function collectDailyLoss(
  input: PnlAttributionCollectors,
  dayStartMs: number,
  nowMs: number,
  signal?: AbortSignal,
): Promise<DailyLossReport> {
  const collectors = { ...input, now: () => nowMs };
  const timeoutMs = collectors.ipcTimeoutMs ?? DEFAULT_TIMEOUT_MS;
  const missing: string[] = [];
  const [apyxExec, apyxLoop, dex] = await Promise.all([
    collectApyxExecAttribution(collectors, dayStartMs, timeoutMs, missing, signal),
    collectApyxFlashLoopAttribution(collectors, dayStartMs, timeoutMs, missing, signal),
    collectDexAttributionRows(collectors, '7d', dayStartMs, nowMs, timeoutMs, missing, signal),
  ]);
  const rows = [
    apyxExec,
    apyxLoop,
    collectOptionsAttribution(collectors, dayStartMs, missing),
    collectExDivAttribution(collectors, dayStartMs, missing),
    collectMevAttribution(collectors, dayStartMs, missing),
    ...dex,
  ];
  const sources = rows.map(dailySourceOf).filter(source => source !== null);
  const uncovered: [AnalyticsModuleKey, string, boolean][] = [
    ['crossex', 'CrossEx', Boolean(collectors.crossExState)],
    ['exdiv-bitget-koru', 'Bitget KORU 四腿', Boolean(collectors.bitgetOrders || collectors.bitgetUnavailable)],
    ['oil', '原油', Boolean(collectors.oilEnabled)],
    ['hynix', '海力士双腿', Boolean(collectors.hynixEnabled)],
    ['goldoil', '金油双腿', Boolean(collectors.goldoilEnabled)],
    ['native-spread', '原生跨所', Boolean(collectors.nativeEnabled?.())],
  ];
  for (const [module, label, enabled] of uncovered) {
    if (enabled) sources.push({ module, label, coverage: 'uncovered', netUsd: null, note: '没有可靠的策略级当日净额，自身亏损不会触发熔断' });
  }
  return { sources };
}
