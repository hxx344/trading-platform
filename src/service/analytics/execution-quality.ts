// 跨策略统一执行质量聚合引擎（docs/analytics.md）：
// - 汇总下单/对冲延迟 p50/p95、成交率、部分成交/残腿/卡单占比与平均滑点 bps
// - 仅聚合真实记录执行遥测的模块，无数据或未记录的维度诚实输出 null，绝不捏造
// - 遵守四进程隔离：DEX 遥测仅经注入的本地 IPC 回调读取，严禁导入 src/varlighter/**
import type { DatabaseSync } from 'node:sqlite';
import { readLegsWindow, type LegsMarketModule, type LegsWindowSnapshot } from './legs-reader.ts';
import {
  boundedLocalRead,
  currentMevState,
  errorSummary,
  finiteNum,
  isObj,
  meanFinite,
  parseDecimalNum,
  percentile,
  rangeHours,
  round2,
  round4,
  strOrNull,
  windowBounds,
  type AnalyticsModuleKey,
  type AnalyticsRange,
  type DataQualityLevel,
  type ExecutionQualityReport,
  type ExecutionQualitySummary,
  type JsonObj,
  type ModuleExecutionQualityRow,
} from './types.ts';

export interface DexExecutionReader {
  readLive(signal: AbortSignal): Promise<unknown>;
  readScalpTelemetry(hours: number, signal: AbortSignal, asOf: number): Promise<unknown>;
  readMaker(signal: AbortSignal): Promise<unknown>;
}

export interface ExecutionQualityCollectors {
  now?: () => number;
  ipcTimeoutMs?: number;
  storeDb?: DatabaseSync | null;
  readLegs?: ((windowStartMs: number | null) => LegsWindowSnapshot) | null;
  oilEnabled?: boolean;
  hynixEnabled?: boolean;
  goldoilEnabled?: boolean;
  nativeEnabled?: () => boolean;
  crossExState?: (() => unknown) | null;
  exdivArb?: {
    degradedReason?(): string | null;
    state(): unknown;
  } | null;
  apyxExec?: {
    state(): unknown;
    error?(): string | null;
  } | null;
  apyxFlashLoop?: {
    state(): unknown;
    error?(): string | null;
  } | null;
  options?: {
    running(): boolean;
    state(): unknown;
  } | null;
  mevState?: (() => unknown) | null;
  dex?: DexExecutionReader | null;
}

const DEFAULT_IPC_TIMEOUT_MS = 1_500;
const STUCK_OP_STATES = new Set(['unknown', 'open', 'sending']);

interface ModuleExecutionInternal {
  row: ModuleExecutionQualityRow;
  /** 仅观察/模拟态模块不混入全平台实盘执行汇总。 */
  excludeFromSummary?: boolean;
  latencySamplesMs: number[];
  slippageSamplesBps: number[];
  filledNumerator: number;
  fillDenominator: number;
  partialNumerator: number;
  partialDenominator: number;
  residualNumerator: number;
  residualDenominator: number;
  stuckNumerator: number;
  stuckDenominator: number;
}

function emptyExec(
  module: AnalyticsModuleKey,
  label: string,
  href: string,
  enabled: boolean,
  dataQuality: DataQualityLevel,
  notes: string[],
): ModuleExecutionInternal {
  return {
    row: {
      module,
      label,
      href,
      enabled,
      orderCount: null,
      fillRate: null,
      latencyP50Ms: null,
      latencyP95Ms: null,
      avgSlippageBps: null,
      partialFillRate: null,
      residualLegRate: null,
      stuckOrderRate: null,
      dataQuality,
      notes,
    },
    latencySamplesMs: [],
    slippageSamplesBps: [],
    filledNumerator: 0,
    fillDenominator: 0,
    partialNumerator: 0,
    partialDenominator: 0,
    residualNumerator: 0,
    residualDenominator: 0,
    stuckNumerator: 0,
    stuckDenominator: 0,
  };
}

function inWindow(ts: number | null, windowStartMs: number | null, until: number): boolean {
  if (ts !== null && ts > until) return false;
  if (windowStartMs === null) return true;
  if (ts === null) return false;
  return ts >= windowStartMs;
}

function collectLegsExec(
  module: LegsMarketModule,
  label: string,
  href: string,
  enabled: boolean,
  snapshot: LegsWindowSnapshot | null,
): ModuleExecutionInternal {
  if (!enabled) {
    return emptyExec(module, label, href, false, 'unavailable', [`${label}模块未启用`]);
  }
  if (!snapshot) {
    return emptyExec(module, label, href, true, 'unavailable', ['双腿执行主库未连接']);
  }

  const jobs = snapshot.jobsByModule[module];
  const ops = snapshot.opsByModule[module].filter(op => op.state !== 'not-created');
  const jobMap = new Map(jobs.map(j => [j.id, j]));

  let filledOps = 0;
  let partialOps = 0;
  let stuckOps = 0;
  const slippageSamples: number[] = [];

  for (const op of ops) {
    const isFilled = op.state === 'filled' || op.filledQty > 0;
    if (isFilled) filledOps += 1;
    if (op.filledQty > 0 && op.requestedQty !== null && op.requestedQty > 0 && op.filledQty + 1e-12 < op.requestedQty) {
      partialOps += 1;
    }
    if (STUCK_OP_STATES.has(op.state)) {
      stuckOps += 1;
    }
    const job = jobMap.get(op.jobId);
    const leg = job?.legs.find(l => l.index === op.leg);
    if (isFilled && op.averagePrice !== null && op.averagePrice > 0 && leg) {
      const side = (leg.orderSide ?? '').toLowerCase();
      if (side === 'buy' && leg.ask !== null && leg.ask > 0) {
        slippageSamples.push(((op.averagePrice - leg.ask) / leg.ask) * 10_000);
      } else if (side === 'sell' && leg.bid !== null && leg.bid > 0) {
        slippageSamples.push(((leg.bid - op.averagePrice) / leg.bid) * 10_000);
      }
    }
  }

  const attentionJobs = jobs.filter(j => j.status === 'attention').length;
  const orderCount = ops.length;
  const notes = [
    '执行主库未记录交易所 ACK 毫秒时间戳，延迟 p50/p95 如实留空；滑点按实际均价对照预览对手盘口（ask/bid）估算',
  ];
  if (snapshot.truncated) notes.push('窗口内任务超出 5,000 笔扫描上限，已截断');

  return {
    row: {
      module,
      label,
      href,
      enabled: true,
      orderCount,
      fillRate: orderCount > 0 ? round4(filledOps / orderCount) : null,
      latencyP50Ms: null,
      latencyP95Ms: null,
      avgSlippageBps: meanFinite(slippageSamples),
      partialFillRate: orderCount > 0 ? round4(partialOps / orderCount) : null,
      residualLegRate: jobs.length > 0 ? round4(attentionJobs / jobs.length) : null,
      stuckOrderRate: orderCount > 0 ? round4(stuckOps / orderCount) : null,
      dataQuality: orderCount > 0 || jobs.length > 0 ? 'partial' : 'complete',
      notes,
    },
    latencySamplesMs: [],
    slippageSamplesBps: slippageSamples,
    filledNumerator: filledOps,
    fillDenominator: orderCount,
    partialNumerator: partialOps,
    partialDenominator: orderCount,
    residualNumerator: attentionJobs,
    residualDenominator: jobs.length,
    stuckNumerator: stuckOps,
    stuckDenominator: orderCount,
  };
}

function collectCrossExExec(
  collectors: ExecutionQualityCollectors,
  windowStartMs: number | null,
  missingSources: string[],
): ModuleExecutionInternal {
  if (!collectors.crossExState) {
    return emptyExec('crossex', 'CrossEx 全仓', '#/crossex', false, 'unavailable', ['CrossEx 模块未启用']);
  }
  let raw: unknown;
  try {
    raw = collectors.crossExState();
  } catch (error) {
    missingSources.push('crossex');
    return emptyExec('crossex', 'CrossEx 全仓', '#/crossex', true, 'unavailable', [
      `CrossEx 状态读取失败：${errorSummary(error)}`,
    ]);
  }
  if (!isObj(raw) || raw.configured !== true) {
    return emptyExec('crossex', 'CrossEx 全仓', '#/crossex', false, 'unavailable', ['CrossEx 未配置账户']);
  }

  const job = isObj(raw.job) ? raw.job : null;
  const jobStatus = job ? (strOrNull(job.status) ?? 'idle') : 'idle';
  const ownedObj = isObj(raw.owned) ? raw.owned : null;
  const gateQty = ownedObj ? (parseDecimalNum(ownedObj.GATE) ?? 0) : 0;
  const bnQty = ownedObj ? (parseDecimalNum(ownedObj.BINANCE) ?? 0) : 0;
  const okxQty = ownedObj ? (parseDecimalNum(ownedObj.OKX) ?? 0) : 0;
  const hasAnyOwned = Math.abs(gateQty) > 1e-9 || Math.abs(bnQty) > 1e-9 || Math.abs(okxQty) > 1e-9;
  const hasOwnedResidual = hasAnyOwned && (
    gateQty < -1e-9
    || bnQty > 1e-9
    || okxQty > 1e-9
    || (Math.abs(bnQty) > 1e-9 && Math.abs(okxQty) > 1e-9)
    || Math.abs(gateQty + bnQty + okxQty) > 1e-9
  );
  const nonRunningResidual = jobStatus !== 'running' && hasOwnedResidual;
  const hasResidual = raw.pendingConflict === true
    || raw.iocConflict === true
    || jobStatus === 'review'
    || nonRunningResidual;

  const hasJobPending = Boolean(job && isObj(job.pending));
  const hasJobIoc = Boolean(job && isObj(job.ioc));
  const pendingOrderCount = (hasJobPending ? 1 : 0) + (hasJobIoc ? 1 : 0);

  if (!job && !hasResidual) {
    return emptyExec('crossex', 'CrossEx 全仓', '#/crossex', true, 'complete', [
      '当前无在途或近期 CrossEx 任务',
    ]);
  }
  const jobAt = job ? (finiteNum(job.updatedAt) ?? finiteNum(job.createdAt)) : null;
  const jobInWindow = job !== null && inWindow(jobAt, windowStartMs, collectors.now!());
  if (job && !jobInWindow && !hasResidual && pendingOrderCount === 0) {
    return emptyExec('crossex', 'CrossEx 全仓', '#/crossex', true, 'complete', [
      '所选窗口内无 CrossEx 任务记录',
    ]);
  }

  const rawOrders = job && Array.isArray(job.lastOrders) ? job.lastOrders.filter(isObj) : [];
  // 严格按 windowStartMs 过滤 lastOrders，避免将窗口外旧单混入统计（D1）
  const orders = rawOrders.filter(ord => inWindow(finiteNum(ord.at) ?? jobAt, windowStartMs, collectors.now!()));
  let filled = 0;
  let partial = 0;
  let stuck = pendingOrderCount;
  for (const ord of orders) {
    const qty = parseDecimalNum(ord.qty) ?? 0;
    const f = parseDecimalNum(ord.filled) ?? 0;
    if (f > 0) filled += 1;
    if (f > 0 && qty > 0 && f + 1e-12 < qty) partial += 1;
    if (ord.terminal !== true) stuck += 1;
  }

  const orderCount = orders.length + pendingOrderCount;
  const residualDenom = orderCount > 0 || hasResidual ? 1 : 0;
  const residualNum = hasResidual && residualDenom > 0 ? 1 : 0;

  return {
    row: {
      module: 'crossex',
      label: 'CrossEx 全仓',
      href: '#/crossex',
      enabled: true,
      orderCount,
      fillRate: orderCount > 0 ? round4(filled / orderCount) : null,
      latencyP50Ms: null,
      latencyP95Ms: null,
      avgSlippageBps: null,
      partialFillRate: orderCount > 0 ? round4(partial / orderCount) : null,
      residualLegRate: residualDenom > 0 ? round4(residualNum / residualDenom) : null,
      stuckOrderRate: orderCount > 0 ? round4(stuck / orderCount) : null,
      dataQuality: 'partial',
      notes: ['汇总当前窗口内委托回执（lastOrders）、在途挂起单（pending/ioc）及冲突/残腿状态；未记录毫秒级下单延迟与滑点'],
    },
    latencySamplesMs: [],
    slippageSamplesBps: [],
    filledNumerator: filled,
    fillDenominator: orderCount,
    partialNumerator: partial,
    partialDenominator: orderCount,
    residualNumerator: residualNum,
    residualDenominator: residualDenom,
    stuckNumerator: stuck,
    stuckDenominator: orderCount,
  };
}

function collectExDivExec(
  collectors: ExecutionQualityCollectors,
  windowStartMs: number | null,
  missingSources: string[],
): ModuleExecutionInternal {
  if (!collectors.exdivArb) {
    return emptyExec('exdiv-arb', '除息套利', '#/exdiv-arb', false, 'unavailable', ['除息套利模块未启用']);
  }
  const degraded = collectors.exdivArb.degradedReason?.() ?? null;
  if (degraded) {
    missingSources.push('exdiv-arb');
    return emptyExec('exdiv-arb', '除息套利', '#/exdiv-arb', true, 'unavailable', [
      `除息套利处于降级状态：${errorSummary(degraded)}`,
    ]);
  }
  let raw: unknown;
  try {
    raw = collectors.exdivArb.state();
  } catch (error) {
    missingSources.push('exdiv-arb');
    return emptyExec('exdiv-arb', '除息套利', '#/exdiv-arb', true, 'unavailable', [
      `除息套利状态读取失败：${errorSummary(error)}`,
    ]);
  }
  if (!isObj(raw)) {
    return emptyExec('exdiv-arb', '除息套利', '#/exdiv-arb', false, 'unavailable', ['除息套利引擎未就绪']);
  }

  const jobs = (Array.isArray(raw.recentJobs) ? raw.recentJobs.filter(isObj) : [])
    .filter(j => inWindow(finiteNum(j.createdAt) ?? finiteNum(j.updatedAt), windowStartMs, collectors.now!()));

  let totalLegs = 0;
  let filledLegs = 0;
  let partialLegs = 0;
  let stuckLegs = 0;
  let attentionJobs = 0;

  for (const job of jobs) {
    if (job.status === 'attention') attentionJobs += 1;
    const legs = Array.isArray(job.legs) ? job.legs.filter(isObj) : [];
    for (const leg of legs) {
      totalLegs += 1;
      const st = strOrNull(leg.status);
      if (st === 'filled') filledLegs += 1;
      else if (st === 'partial') {
        filledLegs += 1;
        partialLegs += 1;
      } else if (st === 'uncertain' || st === 'submitted' || st === 'pending') {
        stuckLegs += 1;
      }
    }
  }

  return {
    row: {
      module: 'exdiv-arb',
      label: '除息套利',
      href: '#/exdiv-arb',
      enabled: true,
      orderCount: totalLegs,
      fillRate: totalLegs > 0 ? round4(filledLegs / totalLegs) : null,
      latencyP50Ms: null,
      latencyP95Ms: null,
      avgSlippageBps: null,
      partialFillRate: totalLegs > 0 ? round4(partialLegs / totalLegs) : null,
      residualLegRate: jobs.length > 0 ? round4(attentionJobs / jobs.length) : null,
      stuckOrderRate: totalLegs > 0 ? round4(stuckLegs / totalLegs) : null,
      dataQuality: 'partial',
      notes: ['基于近期执行任务逐腿状态；未记录下单 ACK 延迟与触发盘口滑点'],
    },
    latencySamplesMs: [],
    slippageSamplesBps: [],
    filledNumerator: filledLegs,
    fillDenominator: totalLegs,
    partialNumerator: partialLegs,
    partialDenominator: totalLegs,
    residualNumerator: attentionJobs,
    residualDenominator: jobs.length,
    stuckNumerator: stuckLegs,
    stuckDenominator: totalLegs,
  };
}

function collectApyxExecQuality(
  collectors: ExecutionQualityCollectors,
  windowStartMs: number | null,
  missingSources: string[],
): ModuleExecutionInternal {
  if (!collectors.apyxExec) {
    return emptyExec('apyx-exec', 'Apyx CoW/Kyber', '#/apyx', false, 'unavailable', ['Apyx CoW 执行引擎未启用']);
  }
  const initErr = collectors.apyxExec.error?.() ?? null;
  if (initErr) {
    missingSources.push('apyx-exec');
    return emptyExec('apyx-exec', 'Apyx CoW/Kyber', '#/apyx', true, 'unavailable', [
      `Apyx CoW 执行引擎异常：${errorSummary(initErr)}`,
    ]);
  }
  let raw: unknown;
  try {
    raw = collectors.apyxExec.state();
  } catch (error) {
    missingSources.push('apyx-exec');
    return emptyExec('apyx-exec', 'Apyx CoW/Kyber', '#/apyx', true, 'unavailable', [
      `Apyx CoW 状态读取失败：${errorSummary(error)}`,
    ]);
  }
  if (!isObj(raw)) {
    return emptyExec('apyx-exec', 'Apyx CoW/Kyber', '#/apyx', true, 'unavailable', ['Apyx CoW 状态为空']);
  }

  const hedges = (Array.isArray(raw.recentHedges) ? raw.recentHedges.filter(isObj) : [])
    .filter(h => inWindow(finiteNum(h.sentAt) ?? finiteNum(h.ackAt), windowStartMs, collectors.now!()));
  const activePositions = Array.isArray(raw.activePositions) ? raw.activePositions.filter(isObj) : [];

  const latencySamples: number[] = [];
  let filled = 0;
  let partial = 0;
  let stuck = 0;

  for (const h of hedges) {
    const st = strOrNull(h.status);
    if (st === 'filled') filled += 1;
    else if (st === 'partial') {
      filled += 1;
      partial += 1;
    } else if (st === 'inflight' || st === 'unknown') {
      stuck += 1;
    }
    const sentAt = finiteNum(h.sentAt);
    const ackAt = finiteNum(h.ackAt);
    if (sentAt !== null && ackAt !== null && ackAt >= sentAt) {
      latencySamples.push(ackAt - sentAt);
    }
  }

  const attentionPos = activePositions.filter(p => p.status === 'attention').length;
  const orderCount = hedges.length;

  return {
    row: {
      module: 'apyx-exec',
      label: 'Apyx CoW/Kyber',
      href: '#/apyx',
      enabled: true,
      orderCount,
      fillRate: orderCount > 0 ? round4(filled / orderCount) : null,
      latencyP50Ms: percentile(latencySamples, 0.5),
      latencyP95Ms: percentile(latencySamples, 0.95),
      avgSlippageBps: null,
      partialFillRate: orderCount > 0 ? round4(partial / orderCount) : null,
      residualLegRate: activePositions.length > 0 ? round4(attentionPos / activePositions.length) : null,
      stuckOrderRate: orderCount > 0 ? round4(stuck / orderCount) : null,
      dataQuality: 'partial',
      notes: ['延迟与成交率基于近期 Binance STRC 对冲回执（ackAt - sentAt）；对冲记录仅含保护限价而非中间价，滑点 bps 留空'],
    },
    latencySamplesMs: latencySamples,
    slippageSamplesBps: [],
    filledNumerator: filled,
    fillDenominator: orderCount,
    partialNumerator: partial,
    partialDenominator: orderCount,
    residualNumerator: attentionPos,
    residualDenominator: activePositions.length,
    stuckNumerator: stuck,
    stuckDenominator: orderCount,
  };
}

function collectApyxFlashLoopQuality(
  collectors: ExecutionQualityCollectors,
  windowStartMs: number | null,
  missingSources: string[],
): ModuleExecutionInternal {
  if (!collectors.apyxFlashLoop) {
    return emptyExec('apyx-flash-loop', 'Apyx 循环贷', '#/apyx', false, 'unavailable', ['Apyx 循环贷引擎未启用']);
  }
  const initErr = collectors.apyxFlashLoop.error?.() ?? null;
  if (initErr) {
    missingSources.push('apyx-flash-loop');
    return emptyExec('apyx-flash-loop', 'Apyx 循环贷', '#/apyx', true, 'unavailable', [
      `Apyx 循环贷引擎异常：${errorSummary(initErr)}`,
    ]);
  }
  let raw: unknown;
  try {
    raw = collectors.apyxFlashLoop.state();
  } catch (error) {
    missingSources.push('apyx-flash-loop');
    return emptyExec('apyx-flash-loop', 'Apyx 循环贷', '#/apyx', true, 'unavailable', [
      `Apyx 循环贷状态读取失败：${errorSummary(error)}`,
    ]);
  }
  if (!isObj(raw)) {
    return emptyExec('apyx-flash-loop', 'Apyx 循环贷', '#/apyx', true, 'unavailable', ['Apyx 循环贷状态为空']);
  }

  const txs = (Array.isArray(raw.recentTxs) ? raw.recentTxs.filter(isObj) : [])
    .filter(tx => inWindow(finiteNum(tx.createdAt) ?? finiteNum(tx.updatedAt), windowStartMs, collectors.now!()));
  const activePositions = Array.isArray(raw.activePositions) ? raw.activePositions.filter(isObj) : [];

  let confirmed = 0;
  let inflight = 0;
  for (const tx of txs) {
    if (tx.status === 'confirmed') confirmed += 1;
    else if (tx.status === 'inflight' || tx.status === 'prepared') inflight += 1;
  }
  const attentionPos = activePositions.filter(p => p.status === 'attention').length;
  const orderCount = txs.length;

  return {
    row: {
      module: 'apyx-flash-loop',
      label: 'Apyx 循环贷',
      href: '#/apyx',
      enabled: true,
      orderCount,
      fillRate: orderCount > 0 ? round4(confirmed / orderCount) : null,
      latencyP50Ms: null,
      latencyP95Ms: null,
      avgSlippageBps: null,
      partialFillRate: null,
      residualLegRate: activePositions.length > 0 ? round4(attentionPos / activePositions.length) : null,
      stuckOrderRate: orderCount > 0 ? round4(inflight / orderCount) : null,
      dataQuality: 'partial',
      notes: ['链上原子交易全成或回滚（无部分成交）；未记录广播至回执毫秒延迟与滑点 bps'],
    },
    latencySamplesMs: [],
    slippageSamplesBps: [],
    filledNumerator: confirmed,
    fillDenominator: orderCount,
    partialNumerator: 0,
    partialDenominator: 0,
    residualNumerator: attentionPos,
    residualDenominator: activePositions.length,
    stuckNumerator: inflight,
    stuckDenominator: orderCount,
  };
}

function collectOptionsExec(
  collectors: ExecutionQualityCollectors,
  windowStartMs: number | null,
  missingSources: string[],
): ModuleExecutionInternal {
  if (!collectors.options) {
    return emptyExec('options', '期权 Greeks', '#/options', false, 'unavailable', ['期权模块未启用']);
  }
  if (!collectors.options.running()) {
    missingSources.push('options');
    return emptyExec('options', '期权 Greeks', '#/options', true, 'unavailable', ['期权引擎未就绪']);
  }
  let raw: unknown;
  try {
    raw = collectors.options.state();
  } catch (error) {
    missingSources.push('options');
    return emptyExec('options', '期权 Greeks', '#/options', true, 'unavailable', [
      `期权状态读取失败：${errorSummary(error)}`,
    ]);
  }
  if (!isObj(raw)) {
    return emptyExec('options', '期权 Greeks', '#/options', true, 'unavailable', ['期权状态为空']);
  }

  const tasks: JsonObj[] = Array.isArray(raw.tasks)
    ? raw.tasks.filter(isObj)
    : (isObj(raw.tasks) ? Object.values(raw.tasks).filter(isObj) : []);
  const scoped = tasks.filter(t => inWindow(finiteNum(t.acceptedAt) ?? finiteNum(t.updatedAt), windowStartMs, collectors.now!()));

  let completed = 0;
  let stuck = 0;
  for (const t of scoped) {
    const st = strOrNull(t.status);
    if (st === 'completed') completed += 1;
    else if (st === 'recovery_needed' || st === 'recovering' || st === 'stopping') stuck += 1;
  }

  return {
    row: {
      module: 'options',
      label: '期权 Greeks',
      href: '#/options',
      enabled: true,
      orderCount: scoped.length,
      fillRate: scoped.length > 0 ? round4(completed / scoped.length) : null,
      latencyP50Ms: null,
      latencyP95Ms: null,
      avgSlippageBps: null,
      partialFillRate: null,
      residualLegRate: null,
      stuckOrderRate: scoped.length > 0 ? round4(stuck / scoped.length) : null,
      dataQuality: 'partial',
      notes: ['按期权任务终态完成率统计；未记录单腿毫秒延迟、部分成交与滑点'],
    },
    latencySamplesMs: [],
    slippageSamplesBps: [],
    filledNumerator: completed,
    fillDenominator: scoped.length,
    partialNumerator: 0,
    partialDenominator: 0,
    residualNumerator: 0,
    residualDenominator: 0,
    stuckNumerator: stuck,
    stuckDenominator: scoped.length,
  };
}

function collectMevExec(
  collectors: ExecutionQualityCollectors,
  windowStartMs: number | null,
  missingSources: string[],
): ModuleExecutionInternal {
  if (!collectors.mevState) {
    return emptyExec('mev', 'MEV 原子套利', '#/mev', false, 'unavailable', ['MEV 模块未启用']);
  }
  let raw: unknown;
  try {
    raw = currentMevState(collectors.mevState());
  } catch (error) {
    missingSources.push('mev');
    return emptyExec('mev', 'MEV 原子套利', '#/mev', true, 'unavailable', [
      `MEV 状态读取失败：${errorSummary(error)}`,
    ]);
  }
  if (!isObj(raw) || !Array.isArray(raw.transactions) || (isObj(raw.setup) && raw.setup.stage !== 'ready')) {
    return emptyExec('mev', 'MEV 原子套利', '#/mev', false, 'unavailable', ['MEV 尚未配置']);
  }

  const txs = (Array.isArray(raw.transactions) ? raw.transactions.filter(isObj) : [])
    .filter(tx => inWindow(finiteNum(tx.settledAt) ?? finiteNum(tx.createdAt), windowStartMs, collectors.now!()));
  let succeeded = 0;
  let openCount = 0;
  for (const tx of txs) {
    // src/mev/store.ts: TxStatus 成功为 'success'，未决态 OPEN_STATUSES 为 'recorded' | 'sent' | 'unknown' | 'expired'
    if (tx.status === 'success') succeeded += 1;
    else if (tx.status === 'recorded' || tx.status === 'sent' || tx.status === 'unknown' || tx.status === 'expired') openCount += 1;
  }

  const builders = Array.isArray(raw.builders) ? raw.builders.filter(isObj) : [];
  const builderLatencies = builders
    .map(b => finiteNum(b.avgLatencyMs))
    .filter((v): v is number => v !== null && v >= 0);

  const notes = ['链上原子交易全成或回滚（无部分成交与残腿）；仅统计近期已落盘交易'];
  if (builderLatencies.length > 0) {
    notes.push(`Builder 提交均延迟约 ${meanFinite(builderLatencies)} ms（仅均值，无逐笔分位）`);
  }

  return {
    row: {
      module: 'mev',
      label: 'MEV 原子套利',
      href: '#/mev',
      enabled: true,
      orderCount: txs.length,
      fillRate: txs.length > 0 ? round4(succeeded / txs.length) : null,
      latencyP50Ms: null,
      latencyP95Ms: null,
      avgSlippageBps: null,
      partialFillRate: null,
      residualLegRate: null,
      stuckOrderRate: txs.length > 0 ? round4(openCount / txs.length) : null,
      dataQuality: 'partial',
      notes,
    },
    latencySamplesMs: [],
    slippageSamplesBps: [],
    filledNumerator: succeeded,
    fillDenominator: txs.length,
    partialNumerator: 0,
    partialDenominator: 0,
    residualNumerator: 0,
    residualDenominator: 0,
    stuckNumerator: openCount,
    stuckDenominator: txs.length,
  };
}

async function collectDexExecRows(
  collectors: ExecutionQualityCollectors,
  range: AnalyticsRange,
  windowStartMs: number | null,
  nowMs: number,
  timeoutMs: number,
  missingSources: string[],
  signal?: AbortSignal,
): Promise<ModuleExecutionInternal[]> {
  if (!collectors.dex) {
    return [
      emptyExec('dex-live', 'DEX 价差实盘', '#/varlighter', false, 'unavailable', ['DEX 价差服务未启用']),
      emptyExec('dex-scalp', 'DEX 顺势短线', '#/varlighter', false, 'unavailable', ['DEX 价差服务未启用']),
      emptyExec('dex-maker', 'DEX 预测挂单', '#/varlighter', false, 'unavailable', ['DEX 价差服务未启用']),
    ];
  }

  // src/varlighter/scalp-telemetry.ts: SCALP_TELEMETRY_MAX_HOURS = 14*24 = 336
  const scalpTelemetryHours = Math.min(336, rangeHours(range));
  const [liveRes, scalpRes, makerRes] = await Promise.allSettled([
    boundedLocalRead(s => collectors.dex!.readLive(s), timeoutMs, signal),
    boundedLocalRead(s => collectors.dex!.readScalpTelemetry(scalpTelemetryHours, s, nowMs), timeoutMs, signal),
    boundedLocalRead(s => collectors.dex!.readMaker(s), timeoutMs, signal),
  ]);

  const out: ModuleExecutionInternal[] = [];

  // 1. dex-live（合并去重 trades 与 tradedMore: LivePosition[]）
  if (liveRes.status === 'rejected' || !isObj(liveRes.value)) {
    missingSources.push('dex-live');
    out.push(emptyExec('dex-live', 'DEX 价差实盘', '#/varlighter', true, 'unavailable', [
      `DEX 实盘执行遥测读取失败：${liveRes.status === 'rejected' ? errorSummary(liveRes.reason) : '空响应'}`,
    ]));
  } else {
    const raw = liveRes.value;
    const rawTrades = Array.isArray(raw.trades) ? raw.trades.filter(isObj) : [];
    const rawMore = Array.isArray(raw.tradedMore) ? raw.tradedMore.filter(isObj) : [];
    const seenIds = new Set<string>();
    const mergedHistory: JsonObj[] = [];
    const orderParents: JsonObj[] = [];
    let hasLaterEvent = false;
    for (const item of [...rawTrades, ...rawMore]) {
      const id = strOrNull(item.id);
      if (id) {
        if (seenIds.has(id)) continue;
        seenIds.add(id);
      }
      orderParents.push(item);
      if ((finiteNum(item.closedAt) ?? finiteNum(item.openedAt) ?? 0) > nowMs) hasLaterEvent = true;
      if (inWindow(finiteNum(item.closedAt) ?? finiteNum(item.openedAt), windowStartMs, nowMs)) {
        mergedHistory.push(item);
      }
    }
    const active = Array.isArray(raw.positions) ? raw.positions.filter(isObj) : [];
    const latencySamples: number[] = [];
    const slippageSamples: number[] = [];
    let orderCount = 0;
    let filledOrders = 0;
    let partialOrders = 0;
    let stuckOrders = 0;

    // 历史与活动仓逐笔委托统一受 windowStartMs 过滤，避免窗口外旧单混入短窗（D1/D2）
    for (const item of [...orderParents, ...active]) {
      const itemTs = finiteNum(item.closedAt) ?? finiteNum(item.updatedAt) ?? finiteNum(item.openedAt);
      const orders = Array.isArray(item.orders) ? item.orders.filter(isObj) : [];
      for (const ord of orders) {
        const ordTs = finiteNum(ord.sentAt) ?? finiteNum(ord.createdAt) ?? itemTs;
        if (ordTs !== null && ordTs > nowMs) hasLaterEvent = true;
        if (!inWindow(ordTs, windowStartMs, nowMs)) continue;
        orderCount += 1;
        if ([ord.doneAt, ord.filledAt, ord.confirmAt, ord.updatedAt].some(v => (finiteNum(v) ?? 0) > nowMs)) {
          hasLaterEvent = true;
          continue;
        }
        const qty = finiteNum(ord.qty) ?? 0;
        const filled = finiteNum(ord.filledQty) ?? 0;
        if (filled > 0) filledOrders += 1;
        if (filled > 0 && qty > 0 && filled + 1e-12 < qty) partialOrders += 1;
        const st = (strOrNull(ord.status) ?? '').toLowerCase();
        if (st.includes('unknown') || st.includes('pending') || st.includes('open')) stuckOrders += 1;
        const totalMs = finiteNum(ord.totalMs) ?? finiteNum(ord.httpMs);
        if (totalMs !== null && totalMs >= 0) latencySamples.push(totalMs);
        const slip = finiteNum(ord.slippageBps);
        if (slip !== null) slippageSamples.push(slip);
      }
    }

    const tradedHistory = mergedHistory.filter(t => {
      const legA = isObj(t.a) ? t.a : null;
      const legB = isObj(t.b) ? t.b : null;
      const qtyA = legA ? (finiteNum(legA.qty) ?? 0) : 0;
      const qtyB = legB ? (finiteNum(legB.qty) ?? 0) : 0;
      return qtyA > 0 || qtyB > 0 || finiteNum(t.netUsd) !== null;
    });
    const singleLegTrades = tradedHistory.filter(t => t.singleLeg === true).length;
    const outcomes = !hasLaterEvent && isObj(raw.outcomes) && isObj(raw.outcomes.total) ? raw.outcomes.total : null;
    const outTraded = outcomes ? (finiteNum(outcomes.traded) ?? 0) : 0;
    const outNotFilled = outcomes ? (finiteNum(outcomes.notFilled) ?? 0) : 0;
    const outOther = outcomes ? (finiteNum(outcomes.other) ?? 0) : 0;
    const outSingle = outcomes ? (finiteNum(outcomes.singleLeg) ?? 0) : 0;
    const outTotal = outTraded + outNotFilled + outOther;

    // 仅 range === 'all' 允许回退至全历史 outcomes.total；非 all 窗口严格按窗口内数据输出，禁止用全历史冒充短窗（D1/D2）
    const useOrderStats = orderCount > 0;
    const useAllTimeOutcomes = !useOrderStats && range === 'all' && outcomes !== null;
    const useAllTimeResidual = tradedHistory.length === 0 && range === 'all' && outcomes !== null;
    const effectiveOrderCount = useOrderStats ? orderCount : (useAllTimeOutcomes ? outTotal : 0);
    const fillNum = useOrderStats ? filledOrders : (useAllTimeOutcomes ? outTraded : 0);
    const fillDenom = useOrderStats ? orderCount : (useAllTimeOutcomes ? outTotal : 0);
    const residNum = tradedHistory.length > 0 ? singleLegTrades : (useAllTimeResidual ? outSingle : 0);
    const residDenom = tradedHistory.length > 0 ? tradedHistory.length : (useAllTimeResidual ? outTraded : 0);
    const stuckNum = useOrderStats ? stuckOrders : (useAllTimeOutcomes ? outOther : 0);
    const stuckDenom = useOrderStats ? orderCount : (useAllTimeOutcomes ? outTotal : 0);

    out.push({
      row: {
        module: 'dex-live',
        label: 'DEX 价差实盘',
        href: '#/varlighter',
        enabled: true,
        orderCount: effectiveOrderCount,
        fillRate: fillDenom > 0 ? round4(fillNum / fillDenom) : null,
        latencyP50Ms: percentile(latencySamples, 0.5),
        latencyP95Ms: percentile(latencySamples, 0.95),
        avgSlippageBps: meanFinite(slippageSamples),
        partialFillRate: useOrderStats ? round4(partialOrders / orderCount) : null,
        residualLegRate: residDenom > 0 ? round4(residNum / residDenom) : null,
        stuckOrderRate: stuckDenom > 0 ? round4(stuckNum / stuckDenom) : null,
        dataQuality: useAllTimeOutcomes || hasLaterEvent ? 'partial' : 'complete',
        notes: [
          useOrderStats
            ? '基于 DEX 实盘逐笔委托遥测（totalMs / slippageBps）与残腿标记'
            : useAllTimeOutcomes
              ? '全量窗口无逐笔委托遥测明细，回退至 outcomes.total 累计口径，延迟与滑点留空'
              : '所选时间窗口内无 DEX 实盘逐笔委托记录（不回退全历史累计值）',
        ],
      },
      latencySamplesMs: latencySamples,
      slippageSamplesBps: slippageSamples,
      filledNumerator: fillNum,
      fillDenominator: fillDenom,
      partialNumerator: useOrderStats ? partialOrders : 0,
      partialDenominator: useOrderStats ? orderCount : 0,
      residualNumerator: residNum,
      residualDenominator: residDenom,
      stuckNumerator: stuckNum,
      stuckDenominator: stuckDenom,
    });
  }

  // 2. dex-scalp
  if (scalpRes.status === 'rejected' || !isObj(scalpRes.value)) {
    missingSources.push('dex-scalp');
    out.push(emptyExec('dex-scalp', 'DEX 顺势短线', '#/varlighter', true, 'unavailable', [
      `DEX 顺势短线遥测读取失败：${scalpRes.status === 'rejected' ? errorSummary(scalpRes.reason) : '空响应'}`,
    ]));
  } else {
    const raw = scalpRes.value;
    const summary = isObj(raw.summary) ? raw.summary : null;
    const orders = Array.isArray(raw.orders) ? raw.orders.filter(isObj) : [];

    const latencySamples: number[] = [];
    const slippageSamples: number[] = [];
    let partialOrders = 0;

    for (const ord of orders) {
      const totalMs = finiteNum(ord.totalMs)
        ?? (finiteNum(ord.confirmAt) !== null && finiteNum(ord.sentAt) !== null && finiteNum(ord.confirmAt)! >= finiteNum(ord.sentAt)!
          ? finiteNum(ord.confirmAt)! - finiteNum(ord.sentAt)!
          : null);
      if (totalMs !== null && totalMs >= 0) latencySamples.push(totalMs);
      const slip = finiteNum(ord.slippageBps);
      if (slip !== null) slippageSamples.push(slip);
      const qty = finiteNum(ord.qty) ?? 0;
      const filled = finiteNum(ord.filledQty) ?? 0;
      if (filled > 0 && qty > 0 && filled + 1e-12 < qty) partialOrders += 1;
    }

    const sent = summary ? (finiteNum(summary.sent) ?? orders.length) : orders.length;
    const filled = summary ? (finiteNum(summary.filled) ?? 0) : orders.filter(o => (finiteNum(o.filledQty) ?? 0) > 0).length;
    const otherZero = summary ? (finiteNum(summary.otherZero) ?? 0) : 0;
    const totalMsSummary = summary && isObj(summary.totalMs) ? summary.totalMs : null;
    const slipSummary = summary && isObj(summary.slippageBps) ? summary.slippageBps : null;

    const limited = (finiteNum(raw.ordersTotal) ?? sent) > Math.min(finiteNum(raw.ordersShown) ?? orders.length, orders.length);
    const late = windowStartMs !== null && ((finiteNum(raw.telemetrySince) ?? 0) > windowStartMs ||
      (finiteNum(raw.from) ?? 0) > windowStartMs);
    const p50 = (limited && totalMsSummary ? finiteNum(totalMsSummary.p50) : null) ??
      (latencySamples.length ? percentile(latencySamples, 0.5) : (totalMsSummary ? finiteNum(totalMsSummary.p50) : null));
    const p95 = latencySamples.length > 0 ? percentile(latencySamples, 0.95) : null;
    const avgSlip = slipSummary && finiteNum(slipSummary.mean) !== null
      ? round2(finiteNum(slipSummary.mean)!)
      : meanFinite(slippageSamples);

    const notes = ['经本地 DEX IPC 读取 scalp/telemetry；单腿策略无残腿占比'];
    if (limited) notes.push('仅有最近 ' + orders.length + ' 笔明细，P95 和部分成交率按可见样本估算');
    if (late) notes.push('遥测起点晚于所选窗口，未覆盖全期');
    if (range !== '7d') {
      notes.push('scalp/telemetry 本地最多保留 14 天（336h）');
    }
    if (p95 === null && totalMsSummary && finiteNum(totalMsSummary.p90) !== null) {
      notes.push(`汇总仅含 p90（${round2(finiteNum(totalMsSummary.p90)!)} ms），样本明细为空时 p95 留空`);
    }

    out.push({
      row: {
        module: 'dex-scalp',
        label: 'DEX 顺势短线',
        href: '#/varlighter',
        enabled: true,
        orderCount: sent,
        fillRate: sent > 0 ? round4(filled / sent) : null,
        latencyP50Ms: p50 !== null ? round2(p50) : null,
        latencyP95Ms: p95,
        avgSlippageBps: avgSlip,
        partialFillRate: orders.length > 0 ? round4(partialOrders / orders.length) : null,
        residualLegRate: null,
        stuckOrderRate: sent > 0 ? round4(otherZero / sent) : null,
        dataQuality: range === '7d' && !limited && !late && summary && summary.truncated !== true ? 'complete' : 'partial',
        notes,
      },
      latencySamplesMs: latencySamples,
      slippageSamplesBps: slippageSamples,
      filledNumerator: filled,
      fillDenominator: sent,
      partialNumerator: partialOrders,
      partialDenominator: orders.length,
      residualNumerator: 0,
      residualDenominator: 0,
      stuckNumerator: otherZero,
      stuckDenominator: sent,
    });
  }

  // 3. dex-maker
  if (makerRes.status === 'rejected' || !isObj(makerRes.value)) {
    missingSources.push('dex-maker');
    out.push(emptyExec('dex-maker', 'DEX 预测挂单', '#/varlighter', true, 'unavailable', [
      `DEX 预测挂单遥测读取失败：${makerRes.status === 'rejected' ? errorSummary(makerRes.reason) : '空响应'}`,
    ]));
  } else {
    const raw = makerRes.value;
    const topMode = strOrNull(raw.mode) ?? 'observe';
    const funnel = isObj(raw.funnel) ? raw.funnel : null;
    const slipDist = isObj(raw.hedgeSlipDist) ? raw.hedgeSlipDist : null;
    // 严格排除 observe 模拟盘挂单，并按 windowStartMs 统一行/汇总口径（D1/D2）
    const candidates = (Array.isArray(raw.recentOrders) ? raw.recentOrders.filter(isObj) : [])
      .filter(o => (strOrNull(o.mode) ?? topMode) === 'live');
    const liveOrders = candidates.filter(o => inWindow(finiteNum(o.createdAt) ?? finiteNum(o.doneAt), windowStartMs, nowMs));

    const hedgeLatencies: number[] = [];
    const slipSamples: number[] = [];
    let partialCount = 0;
    let stuckCount = 0;
    let placedFromOrders = 0;
    let filledFromOrders = 0;

    let timingGap = false;
    for (const ord of liveOrders) {
      const st = strOrNull(ord.status);
      if (st === 'pending_place' || st === 'pending_cancel') stuckCount++;
      if (st === 'alo_rejected') continue;
      const restingAt = finiteNum(ord.restingAt);
      const doneAt = finiteNum(ord.doneAt);
      const hedgeAt = finiteNum(ord.hedgeAt);
      // 旧快照未提供分段时间，仅保留明确的终态样本，并标注覆盖不完整。
      const legacy = ord.restingAt === undefined && ord.doneAt === undefined && ord.hedgeAt === undefined &&
        ['filled', 'filled_during_cancel', 'cancelled'].includes(st ?? '');
      if (restingAt === null) timingGap = true;
      if (!legacy && (restingAt === null || restingAt > nowMs)) continue;
      placedFromOrders++;
      if (!legacy && (doneAt === null || doneAt > nowMs)) continue;
      const qty = finiteNum(ord.qty) ?? 0;
      const filled = finiteNum(ord.filledQty) ?? 0;
      if (st !== 'filled' && st !== 'filled_during_cancel' && filled <= 0) continue;
      filledFromOrders++;
      if (filled > 0 && qty > 0 && filled + 1e-12 < qty) partialCount++;
      if (!legacy) {
        if (doneAt === null || hedgeAt === null || hedgeAt < doneAt || hedgeAt > nowMs) continue;
        hedgeLatencies.push(hedgeAt - doneAt);
      }
      const slip = finiteNum(ord.hedgeSlipBps);
      if (slip !== null) slipSamples.push(slip);
    }

    // 非 all 窗口或 observe 模式下禁止回退全历史 funnel / hedgeSlipDist
    const useAllTimeFunnel = range === 'all' && topMode === 'live' && funnel !== null && candidates.length === 0;
    const submitted = useAllTimeFunnel ? (finiteNum(funnel!.submitted) ?? 0) : liveOrders.length;
    const placed = useAllTimeFunnel ? (finiteNum(funnel!.placed) ?? 0) : placedFromOrders;
    const filledNormal = useAllTimeFunnel ? (finiteNum(funnel!.filledNormal) ?? 0) : 0;
    const filledCancel = useAllTimeFunnel ? (finiteNum(funnel!.filledDuringCancel) ?? 0) : 0;
    const filledTotal = useAllTimeFunnel ? (filledNormal + filledCancel) : filledFromOrders;
    const avgSlip = useAllTimeFunnel && slipDist && finiteNum(slipDist.avgBps) !== null
      ? round2(finiteNum(slipDist.avgBps)!)
      : meanFinite(slipSamples);

    const observeOnly = topMode === 'observe' && liveOrders.length === 0;
    const notes = [
      observeOnly
        ? '当前为观察模式（observe），已排除模拟盘遥测，窗口内无实盘挂单记录'
        : useAllTimeFunnel
          ? '全量实盘窗口无 recentOrders 明细，回退至实盘 funnel 累计口径；延迟为成交至对冲时间差（hedgeAt - doneAt）'
          : '仅统计窗口内实盘（live）挂单与对冲遥测，已排除观察模式（observe）；延迟为成交至对冲时间差（hedgeAt - doneAt）',
    ];

    out.push({
      row: {
        module: 'dex-maker',
        label: 'DEX 预测挂单',
        href: '#/varlighter',
        enabled: true,
        orderCount: submitted,
        fillRate: placed > 0 ? round4(filledTotal / placed) : null,
        latencyP50Ms: percentile(hedgeLatencies, 0.5),
        latencyP95Ms: percentile(hedgeLatencies, 0.95),
        avgSlippageBps: avgSlip,
        partialFillRate: liveOrders.length > 0 ? round4(partialCount / liveOrders.length) : null,
        residualLegRate: null,
        stuckOrderRate: liveOrders.length > 0 ? round4(stuckCount / liveOrders.length) : null,
        dataQuality: observeOnly || useAllTimeFunnel || timingGap ? 'partial' : 'complete',
        notes: timingGap ? [...notes, '部分记录缺少挂单或分段时间，旧终态按可见样本计入'] : notes,
      },
      excludeFromSummary: observeOnly,
      latencySamplesMs: hedgeLatencies,
      slippageSamplesBps: slipSamples,
      filledNumerator: filledTotal,
      fillDenominator: placed,
      partialNumerator: partialCount,
      partialDenominator: liveOrders.length,
      residualNumerator: 0,
      residualDenominator: 0,
      stuckNumerator: stuckCount,
      stuckDenominator: liveOrders.length,
    });
  }

  return out;
}

function summarizeExecution(items: readonly ModuleExecutionInternal[]): ExecutionQualitySummary {
  let totalOrders = 0;
  let hasOrderCount = false;
  let fillNum = 0;
  let fillDen = 0;
  let partialNum = 0;
  let partialDen = 0;
  let residNum = 0;
  let residDen = 0;
  let stuckNum = 0;
  let stuckDen = 0;
  const allLatencies: number[] = [];
  const allSlippages: number[] = [];

  let coveredModules = 0;
  let totalEnabledModules = 0;

  for (const item of items) {
    if (!item.row.enabled || item.excludeFromSummary === true) continue;
    totalEnabledModules += 1;
    if (item.row.orderCount !== null) {
      totalOrders += item.row.orderCount;
      hasOrderCount = true;
      if (item.row.orderCount > 0) coveredModules += 1;
    }
    fillNum += item.filledNumerator;
    fillDen += item.fillDenominator;
    partialNum += item.partialNumerator;
    partialDen += item.partialDenominator;
    residNum += item.residualNumerator;
    residDen += item.residualDenominator;
    stuckNum += item.stuckNumerator;
    stuckDen += item.stuckDenominator;
    for (const ms of item.latencySamplesMs) allLatencies.push(ms);
    for (const bps of item.slippageSamplesBps) allSlippages.push(bps);
  }

  return {
    totalOrders: hasOrderCount ? totalOrders : null,
    fillRate: fillDen > 0 ? round4(fillNum / fillDen) : null,
    latencyP50Ms: percentile(allLatencies, 0.5),
    latencyP95Ms: percentile(allLatencies, 0.95),
    avgSlippageBps: meanFinite(allSlippages),
    partialFillRate: partialDen > 0 ? round4(partialNum / partialDen) : null,
    residualLegRate: residDen > 0 ? round4(residNum / residDen) : null,
    stuckOrderRate: stuckDen > 0 ? round4(stuckNum / stuckDen) : null,
    coveredModules,
    totalEnabledModules,
  };
}

export async function collectExecutionQuality(
  collectors: ExecutionQualityCollectors,
  range: AnalyticsRange,
  signal?: AbortSignal,
): Promise<ExecutionQualityReport> {
  const nowMs = (collectors.now ?? Date.now)();
  collectors = { ...collectors, now: () => nowMs };
  const timeoutMs = collectors.ipcTimeoutMs ?? DEFAULT_IPC_TIMEOUT_MS;
  const { windowStartMs, windowEndMs } = windowBounds(range, nowMs);
  const missingSources: string[] = [];
  const notes: string[] = [];

  let legsSnapshot: LegsWindowSnapshot | null = null;
  if (collectors.readLegs) {
    try {
      legsSnapshot = collectors.readLegs(windowStartMs);
    } catch (error) {
      missingSources.push('executor-store');
      notes.push(`双腿执行主库读取失败：${errorSummary(error)}`);
    }
  } else if (collectors.storeDb) {
    try {
      legsSnapshot = readLegsWindow(collectors.storeDb, windowStartMs);
    } catch (error) {
      missingSources.push('executor-store');
      notes.push(`双腿执行主库读取失败：${errorSummary(error)}`);
    }
  }

  const nativeEnabled = Boolean(collectors.nativeEnabled?.());

  const dexItems = await collectDexExecRows(collectors, range, windowStartMs, nowMs, timeoutMs, missingSources, signal);

  const items: ModuleExecutionInternal[] = [
    collectLegsExec('oil', '原油双腿', '#/oil', Boolean(collectors.oilEnabled), legsSnapshot),
    collectLegsExec('hynix', '海力士双腿', '#/hynix', Boolean(collectors.hynixEnabled), legsSnapshot),
    collectLegsExec('goldoil', '金油双腿', '#/goldoil', Boolean(collectors.goldoilEnabled), legsSnapshot),
    collectLegsExec('native-spread', '原生跨所', '#/native-spread', nativeEnabled, legsSnapshot),
    collectCrossExExec(collectors, windowStartMs, missingSources),
    collectExDivExec(collectors, windowStartMs, missingSources),
    collectApyxExecQuality(collectors, windowStartMs, missingSources),
    collectApyxFlashLoopQuality(collectors, windowStartMs, missingSources),
    collectOptionsExec(collectors, windowStartMs, missingSources),
    collectMevExec(collectors, windowStartMs, missingSources),
    ...dexItems,
  ];

  const summary = summarizeExecution(items);
  const partial = missingSources.length > 0 || items.some(i => i.row.enabled && i.row.dataQuality !== 'complete');
  if (partial) {
    notes.push('仅具备对应遥测字段的模块参与延迟、滑点与异常占比汇总，其余模块如实留空');
  }

  return {
    generatedAt: nowMs,
    range,
    windowStartMs,
    windowEndMs,
    summary,
    modules: items.map(i => i.row),
    dataQuality: {
      partial,
      missingSources: [...new Set(missingSources)],
      notes,
    },
  };
}
