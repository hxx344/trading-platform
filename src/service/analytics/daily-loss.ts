// 平台熔断用的北京时间当日已实现净额（docs/loss-breaker.md）。展示列表不参与熔断，缺数据不得当作 0。
import type { PnlAttributionCollectors, DailyRealized } from './pnl-attribution.ts';
import { boundedLocalRead, errorSummary, finiteNum, isObj, round2, strOrNull, type AnalyticsModuleKey, type StrategyAttributionRow } from './types.ts';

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
const base = (module: AnalyticsModuleKey, label: string) => ({ module, label });
const missing = (module: AnalyticsModuleKey, label: string, note: string): DailyLossSource =>
  ({ ...base(module, label), coverage: 'missing', netUsd: null, note });

/** 保留给公开归因共用的转换函数；不完整且没有记录时不能虚构 complete/0。 */
export function dailySourceOf(row: StrategyAttributionRow): DailyLossSource | null {
  if (!row.enabled || row.paperOnly) return null;
  const identity = base(row.module, row.label);
  if (row.module === 'dex-scalp') {
    return { ...identity, coverage: 'uncovered', netUsd: null, note: '没有北京时间当日口径，自身亏损不会触发熔断' };
  }
  if (row.dataQuality === 'unavailable') return { ...identity, coverage: 'missing', netUsd: null, note: row.notes[0] ?? '读取失败' };
  if (row.tradeCount === 0) {
    const complete = row.dataQuality === 'complete';
    return { ...identity, coverage: complete ? 'complete' : 'partial', netUsd: complete ? 0 : null, note: complete ? null : '记录不完整，可能漏计' };
  }
  if (row.netPnlUsd === null) return { ...identity, coverage: 'missing', netUsd: null, note: '当日有平仓，但净盈亏或手续费不完整' };
  return {
    ...identity,
    coverage: row.dataQuality === 'complete' ? 'complete' : 'partial',
    netUsd: row.netPnlUsd,
    note: row.dataQuality === 'complete' ? null : '部分记录缺字段或可能被截断',
  };
}

function validDaily(value: unknown): value is DailyRealized {
  if (!isObj(value) || !['complete', 'partial', 'missing'].includes(String(value.coverage))) return false;
  if (value.netUsd !== null && finiteNum(value.netUsd) === null) return false;
  if (value.note !== null && typeof value.note !== 'string') return false;
  return !(value.coverage === 'complete' && value.netUsd === null);
}

function fromDaily(module: AnalyticsModuleKey, label: string, value: unknown): DailyLossSource {
  if (!validDaily(value)) return missing(module, label, '当日净额接口返回值无效');
  return {
    ...base(module, label),
    coverage: value.coverage,
    netUsd: value.netUsd === null ? null : round2(value.netUsd),
    note: value.note,
  };
}

/** MEV 与 DEX 随状态快照带回的当日净额，用 complete 布尔值表示是否完整，日界由对方进程计算。 */
function fromSnapshot(module: AnalyticsModuleKey, label: string, raw: unknown, dayStartMs: number, stale: string): DailyLossSource {
  if (!isObj(raw) || finiteNum(raw.dayStartMs) !== dayStartMs) return missing(module, label, stale);
  const netUsd = finiteNum(raw.netUsd);
  if (netUsd === null) return missing(module, label, strOrNull(raw.note) ?? '当日净额不完整');
  if (raw.complete !== true) return { ...base(module, label), coverage: 'partial', netUsd: round2(netUsd), note: strOrNull(raw.note) ?? '当日净额不完整' };
  return { ...base(module, label), coverage: 'complete', netUsd: round2(netUsd), note: null };
}

async function readDaily(
  module: AnalyticsModuleKey,
  label: string,
  read: ((from: number, until: number) => unknown) | undefined,
  dayStartMs: number,
  nowMs: number,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<DailyLossSource> {
  if (!read) return missing(module, label, '当前版本没有可靠的当日净额接口');
  try {
    const value = await boundedLocalRead(async () => await Promise.resolve(read(dayStartMs, nowMs + 1)), timeoutMs, signal);
    return fromDaily(module, label, value);
  } catch (error) {
    return missing(module, label, `当日净额读取失败：${errorSummary(error)}`);
  }
}

function apyxDaily(
  handle: PnlAttributionCollectors['apyxExec'] | PnlAttributionCollectors['apyxFlashLoop'],
  module: AnalyticsModuleKey,
  label: string,
  dayStartMs: number,
  nowMs: number,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<DailyLossSource> | null {
  if (!handle) return null;
  const initErr = handle.error?.() ?? null;
  if (initErr) return Promise.resolve(missing(module, label, `引擎异常：${errorSummary(initErr)}`));
  return readDaily(module, label, handle.dailyRealized, dayStartMs, nowMs, timeoutMs, signal);
}

function optionsDaily(
  collectors: PnlAttributionCollectors,
  dayStartMs: number,
  nowMs: number,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<DailyLossSource> | null {
  const handle = collectors.options;
  if (!handle) return null;
  if (!handle.running()) return Promise.resolve(missing('options', '期权 Greeks', '期权引擎未就绪'));
  return readDaily('options', '期权 Greeks', handle.dailyRealized, dayStartMs, nowMs, timeoutMs, signal);
}

function exdivDaily(
  collectors: PnlAttributionCollectors,
  dayStartMs: number,
  nowMs: number,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<DailyLossSource> | null {
  const handle = collectors.exdivArb;
  if (!handle) return null;
  const degraded = handle.degradedReason?.() ?? null;
  if (degraded) return Promise.resolve(missing('exdiv-arb', '除息套利', `除息套利处于降级状态：${errorSummary(degraded)}`));
  return readDaily('exdiv-arb', '除息套利', handle.dailyRealized, dayStartMs, nowMs, timeoutMs, signal);
}

function mevDaily(collectors: PnlAttributionCollectors, dayStartMs: number): DailyLossSource | null {
  if (!collectors.mevState) return null;
  const module = 'mev' as const, label = 'MEV 原子套利';
  let raw: unknown;
  try { raw = collectors.mevState(); }
  catch (error) { return missing(module, label, `MEV 状态读取失败：${errorSummary(error)}`); }
  if (!isObj(raw)) return missing(module, label, 'MEV 状态不可用');

  const worker = isObj(raw.worker) ? raw.worker : null;
  const workerStatus = worker ? strOrNull(worker.status) : null;
  if (worker?.stale === true || workerStatus === 'offline' || workerStatus === 'incompatible') {
    return missing(module, label, 'MEV Worker 快照已过期或不可用');
  }
  const setup = isObj(raw.setup) ? raw.setup : null;
  const stage = setup ? strOrNull(setup.stage) : null;
  if (stage && stage !== 'ready') {
    const setupError = setup ? strOrNull(setup.error) : null;
    if (setupError && (setup?.remote === true || stage === 'none')) return missing(module, label, `MEV Worker 不可用：${setupError}`);
    return null;
  }
  const source = fromSnapshot(module, label, raw.dailyLoss, dayStartMs, 'MEV 当日净额缺失或统计日不一致，旧版 Worker 需升级');
  return source.coverage === 'complete' && workerStatus === 'degraded'
    ? { ...source, coverage: 'partial', note: 'MEV Worker 节点异常，近期交易可能尚未结清' } : source;
}

async function dexDaily(
  collectors: PnlAttributionCollectors,
  dayStartMs: number,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<DailyLossSource[]> {
  if (!collectors.dex) return [];
  const read = async (
    module: 'dex-live' | 'dex-maker',
    label: string,
    reader: (signal: AbortSignal) => Promise<unknown>,
  ): Promise<DailyLossSource> => {
    try {
      const raw = await boundedLocalRead(reader, timeoutMs, signal);
      return fromSnapshot(module, label, isObj(raw) ? raw.dailyLoss : null, dayStartMs, 'DEX 当日净额缺失或统计日不一致，DEX 进程需升级');
    } catch (error) {
      return missing(module, label, `DEX 当日净额读取失败：${errorSummary(error)}`);
    }
  };
  const [live, maker] = await Promise.all([
    read('dex-live', 'DEX 价差实盘', signal2 => collectors.dex!.readLive(signal2)),
    read('dex-maker', 'DEX 预测挂单', signal2 => collectors.dex!.readMaker(signal2)),
  ]);
  return [live, maker, {
    ...base('dex-scalp', 'DEX 顺势短线'),
    coverage: 'uncovered', netUsd: null, note: '没有北京时间当日口径，自身亏损不会触发熔断',
  }];
}

export async function collectDailyLoss(
  input: PnlAttributionCollectors,
  dayStartMs: number,
  nowMs: number,
  signal?: AbortSignal,
): Promise<DailyLossReport> {
  const collectors = { ...input, now: () => nowMs };
  const timeoutMs = collectors.ipcTimeoutMs ?? DEFAULT_TIMEOUT_MS;
  const [apyxExec, apyxLoop, options, exdiv, dex] = await Promise.all([
    apyxDaily(collectors.apyxExec, 'apyx-exec', 'Apyx CoW/Kyber', dayStartMs, nowMs, timeoutMs, signal),
    apyxDaily(collectors.apyxFlashLoop, 'apyx-flash-loop', 'Apyx 循环贷', dayStartMs, nowMs, timeoutMs, signal),
    optionsDaily(collectors, dayStartMs, nowMs, timeoutMs, signal),
    exdivDaily(collectors, dayStartMs, nowMs, timeoutMs, signal),
    dexDaily(collectors, dayStartMs, timeoutMs, signal),
  ]);
  const sources = [apyxExec, apyxLoop, options, exdiv, mevDaily(collectors, dayStartMs), ...dex]
    .filter(source => source !== null);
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
