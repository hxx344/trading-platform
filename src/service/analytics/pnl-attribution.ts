// 策略级 PnL 归因聚合引擎（docs/analytics.md）：
// - 逐一核对各策略真实账本/内存只读结构，纯本地聚合（0 阻塞外网请求）
// - 任一模块未记录的分项诚实输出 null，并在 dataQuality / notes 注明口径，绝不静默填 0 冒充实测
// - 遵守四进程隔离：DEX 价差数据仅经注入的本地 IPC 回调读取，严禁导入 src/varlighter/**
import type { DatabaseSync } from 'node:sqlite';
import { parsePage, type PageCursor } from '../../contracts.ts';
import { readLegsWindow, type LegsMarketModule, type LegsWindowSnapshot } from './legs-reader.ts';
import {
  boundedLocalRead,
  errorSummary,
  finiteNum,
  isObj,
  parseDecimalNum,
  rangeHours,
  round2,
  round4,
  strOrNull,
  windowBounds,
  type AnalyticsModuleKey,
  type AnalyticsRange,
  type AttributionReport,
  type AttributionTotals,
  type DataQualityLevel,
  type JsonObj,
  type PaperVsLiveComparison,
  type StrategyAttributionRow,
} from './types.ts';

export type HistoryPageCursor = PageCursor;

export interface DexAttributionReader {
  readLive(signal: AbortSignal): Promise<unknown>;
  readScalpProfit(hours: number, signal: AbortSignal): Promise<unknown>;
  readMaker(signal: AbortSignal): Promise<unknown>;
}

export interface PnlAttributionCollectors {
  now?: () => number;
  ipcTimeoutMs?: number;
  storeDb?: DatabaseSync | null;
  readLegs?: ((windowStartMs: number | null) => LegsWindowSnapshot) | null;
  oilEnabled?: boolean;
  oilPnl?: ((range: '7d' | '30d' | '90d') => unknown) | null;
  hynixEnabled?: boolean;
  goldoilEnabled?: boolean;
  nativeEnabled?: () => boolean;
  crossExState?: (() => unknown) | null;
  cexWick?: {
    state(): unknown;
    history(query: { before: PageCursor | null; limit: number; mode: 'all'; venue: 'all' }): unknown | Promise<unknown>;
  } | null;
  exdivArb?: {
    degradedReason?(): string | null;
    state(): unknown;
  } | null;
  apyxExec?: {
    state(): unknown;
    history(query: { before: PageCursor | null; limit: number; mode: 'all' }): unknown;
    error?(): string | null;
  } | null;
  apyxFlashLoop?: {
    state(): unknown;
    history(query: { before: PageCursor | null; limit: number; mode: 'all' }): unknown;
    error?(): string | null;
  } | null;
  options?: {
    running(): boolean;
    performance(): unknown;
  } | null;
  fundingbookState?: (() => unknown) | null;
  mevState?: (() => unknown) | null;
  dex?: DexAttributionReader | null;
}

const DEFAULT_IPC_TIMEOUT_MS = 1_500;
const MAX_HISTORY_PAGES = 5;
const HISTORY_PAGE_LIMIT = 100;
const USD_FEE_COINS = new Set(['USD', 'USDT', 'USDC', 'USDG']);

function emptyRow(
  module: AnalyticsModuleKey,
  label: string,
  href: string,
  enabled: boolean,
  paperOnly: boolean,
  dataQuality: DataQualityLevel,
  notes: string[],
): StrategyAttributionRow {
  return {
    module,
    label,
    href,
    enabled,
    paperOnly,
    grossPnlUsd: null,
    feesUsd: null,
    fundingUsd: null,
    slippageUsd: null,
    netPnlUsd: null,
    tradeCount: null,
    winCount: null,
    winRate: null,
    paperVsLive: null,
    dataQuality,
    notes,
  };
}

function buildPaperVsLive(input: {
  paperNet: number | null;
  liveNet: number | null;
  paperCount: number | null;
  liveCount: number | null;
  note: string;
}): PaperVsLiveComparison {
  const deltaUsd = input.paperNet !== null && input.liveNet !== null
    ? round2(input.liveNet - input.paperNet)
    : null;
  return {
    paperNetPnlUsd: input.paperNet === null ? null : round2(input.paperNet),
    liveNetPnlUsd: input.liveNet === null ? null : round2(input.liveNet),
    paperTradeCount: input.paperCount,
    liveTradeCount: input.liveCount,
    deltaUsd,
    note: input.note,
  };
}

function inWindow(ts: number | null, windowStartMs: number | null): boolean {
  if (windowStartMs === null) return true;
  if (ts === null) return false;
  return ts >= windowStartMs;
}

function extractNextCursor(raw: JsonObj): PageCursor | null {
  // apyx-exec 返回 nextCursor: { at, id }；apyx-flash-loop 返回 nextCursor: "<at>.<uuid>"；cex-wick 返回 nextBefore: "<at>.<uuid>"
  for (const candidate of [raw.nextCursor, raw.nextBefore, raw.next]) {
    if (isObj(candidate)) {
      const at = finiteNum(candidate.at) ?? finiteNum(candidate.time);
      const id = strOrNull(candidate.id);
      if (at !== null && id) return { at, id };
    }
    const strCandidate = strOrNull(candidate);
    if (strCandidate) {
      try {
        return parsePage(strCandidate, null, HISTORY_PAGE_LIMIT, HISTORY_PAGE_LIMIT).before;
      } catch {
        continue;
      }
    }
  }
  return null;
}

async function paginateHistory(
  fetchPage: (before: PageCursor | null) => unknown | Promise<unknown>,
  timestampOf: (item: JsonObj) => number | null,
  windowStartMs: number | null,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<{ items: JsonObj[]; truncated: boolean }> {
  const items: JsonObj[] = [];
  let cursor: PageCursor | null = null;
  let truncated = false;

  for (let page = 0; page < MAX_HISTORY_PAGES; page++) {
    const raw = await boundedLocalRead(
      async () => await Promise.resolve(fetchPage(cursor)),
      timeoutMs,
      signal,
    );
    if (!isObj(raw) || !Array.isArray(raw.items)) break;
    const batch = raw.items.filter(isObj);
    let crossedBoundary = false;
    for (const item of batch) {
      const ts = timestampOf(item);
      if (windowStartMs !== null && ts !== null && ts < windowStartMs) {
        crossedBoundary = true;
        continue;
      }
      if (inWindow(ts, windowStartMs)) items.push(item);
    }
    const nextCursor = extractNextCursor(raw);
    if (crossedBoundary || !nextCursor || batch.length === 0) {
      break;
    }
    if (page === MAX_HISTORY_PAGES - 1) {
      truncated = true;
      break;
    }
    cursor = nextCursor;
  }

  return { items, truncated };
}

function collectOilAttribution(
  collectors: PnlAttributionCollectors,
  range: AnalyticsRange,
  missingSources: string[],
): StrategyAttributionRow {
  const enabled = Boolean(collectors.oilEnabled || collectors.oilPnl);
  if (!enabled || !collectors.oilPnl) {
    return emptyRow('oil', '原油双腿', '#/oil', enabled, false, 'unavailable', [
      enabled ? '原油盈亏账本（oil-pnl.sqlite）未开启或不可用' : '原油双腿模块未启用',
    ]);
  }
  const oilRange: '7d' | '30d' | '90d' = range === 'all' ? '90d' : range;
  let raw: unknown;
  try {
    raw = collectors.oilPnl(oilRange);
  } catch (error) {
    missingSources.push('oil');
    return emptyRow('oil', '原油双腿', '#/oil', true, false, 'unavailable', [
      `原油账本读取失败：${errorSummary(error)}`,
    ]);
  }
  if (!isObj(raw) || raw.available === false) {
    missingSources.push('oil');
    const errText = isObj(raw) && strOrNull(raw.error) ? strOrNull(raw.error)! : '账本不可用';
    return emptyRow('oil', '原油双腿', '#/oil', true, false, 'unavailable', [
      `原油账本不可用：${errorSummary(errText)}`,
    ]);
  }
  const totals = isObj(raw.totals) ? raw.totals : null;
  if (!totals) {
    return emptyRow('oil', '原油双腿', '#/oil', true, false, 'unavailable', [
      '原油交易所流水尚未完成首轮同步（totals 为 null），暂不输出收益数值',
    ]);
  }
  const realized = parseDecimalNum(totals.realized);
  const funding = parseDecimalNum(totals.funding);
  // oil-pnl.sqlite 中 fee 为带符号数（负数=支出手续费，total = unrealized + funding + realized + fee）
  const signedFee = parseDecimalNum(totals.fee);
  const feesUsd = signedFee === null ? null : round2(-signedFee);
  const grossPnlUsd = realized === null ? null : round2(realized);
  const fundingUsd = funding === null ? null : round2(funding);
  const netPnlUsd = realized !== null && funding !== null && signedFee !== null
    ? round2(realized + funding + signedFee)
    : null;

  const notes: string[] = [
    '来源 oil-pnl.sqlite（realized/funding/fee 交易所流水）；滑点与单回合胜率未独立记账',
  ];
  if (range === 'all') {
    notes.push('oil-pnl.sqlite 本地最多保留 90 天流水，全期间按 90d 窗口统计');
  }
  return {
    module: 'oil',
    label: '原油双腿',
    href: '#/oil',
    enabled: true,
    paperOnly: false,
    grossPnlUsd,
    feesUsd,
    fundingUsd,
    slippageUsd: null,
    netPnlUsd,
    tradeCount: null,
    winCount: null,
    winRate: null,
    paperVsLive: null,
    dataQuality: netPnlUsd !== null ? 'partial' : 'unavailable',
    notes,
  };
}

function collectLedgerlessLegsModule(
  module: Exclude<LegsMarketModule, 'oil'>,
  label: string,
  href: string,
  enabled: boolean,
  legsSnapshot: LegsWindowSnapshot | null,
): StrategyAttributionRow {
  if (!enabled) {
    return emptyRow(module, label, href, false, false, 'unavailable', [`${label}模块未启用`]);
  }
  const jobs = legsSnapshot?.jobsByModule[module] ?? [];
  const completedCount = jobs.filter(j => j.status === 'completed').length;
  const notes = [
    '执行主库（executor-live.sqlite）仅记录任务与委托成交状态，未独立归集已实现盈亏、手续费与资金费账本',
  ];
  if (legsSnapshot?.truncated) {
    notes.push('窗口内执行任务较多，仅统计最近 5,000 笔任务');
  }
  return {
    module,
    label,
    href,
    enabled: true,
    paperOnly: false,
    grossPnlUsd: null,
    feesUsd: null,
    fundingUsd: null,
    slippageUsd: null,
    netPnlUsd: null,
    tradeCount: completedCount,
    winCount: null,
    winRate: null,
    paperVsLive: null,
    dataQuality: 'partial',
    notes,
  };
}

function collectCrossExAttribution(
  collectors: PnlAttributionCollectors,
  windowStartMs: number | null,
  missingSources: string[],
): StrategyAttributionRow {
  if (!collectors.crossExState) {
    return emptyRow('crossex', 'CrossEx 全仓', '#/crossex', false, false, 'unavailable', [
      'CrossEx 模块未启用',
    ]);
  }
  let raw: unknown;
  try {
    raw = collectors.crossExState();
  } catch (error) {
    missingSources.push('crossex');
    return emptyRow('crossex', 'CrossEx 全仓', '#/crossex', true, false, 'unavailable', [
      `CrossEx 快照读取失败：${errorSummary(error)}`,
    ]);
  }
  if (!isObj(raw)) {
    return emptyRow('crossex', 'CrossEx 全仓', '#/crossex', false, false, 'unavailable', [
      'CrossEx 未挂载',
    ]);
  }
  const configured = raw.configured === true;
  if (!configured) {
    return emptyRow('crossex', 'CrossEx 全仓', '#/crossex', false, false, 'unavailable', [
      'CrossEx 尚未配置账户',
    ]);
  }
  const job = isObj(raw.job) ? raw.job : null;
  let tradeCount: number | null = 0;
  let feesUsd: number | null = null;
  const notes = ['CrossEx 本地仅保留当前任务与最近委托摘要（tradeCount 为当前任务已完成批次数 job.batches），不含跨周期已实现盈亏与资金费账本'];

  if (job) {
    const jobAt = finiteNum(job.updatedAt) ?? finiteNum(job.createdAt);
    if (inWindow(jobAt, windowStartMs)) {
      // src/crossex/types.ts: Job.done 为已完成股数字符串，Job.batches 为已执行批次数
      const batches = finiteNum(job.batches);
      tradeCount = batches !== null ? batches : null;
      const lastOrders = Array.isArray(job.lastOrders) ? job.lastOrders.filter(isObj) : [];
      const filledOrders = lastOrders.filter(o => (parseDecimalNum(o.filled) ?? 0) > 0 && inWindow(finiteNum(o.at) ?? jobAt, windowStartMs));
      if (filledOrders.length > 0) {
        let sumFee = 0;
        let allUsd = true;
        for (const ord of filledOrders) {
          const feeVal = parseDecimalNum(ord.fee);
          const coin = (strOrNull(ord.feeCoin) ?? '').toUpperCase();
          if (feeVal === null || (coin && !USD_FEE_COINS.has(coin))) {
            allUsd = false;
            break;
          }
          sumFee += Math.abs(feeVal);
        }
        if (allUsd) {
          feesUsd = round2(sumFee);
          notes.push(`手续费仅汇总当前任务最近 ${filledOrders.length} 笔成交回执`);
        }
      }
    }
  }

  return {
    module: 'crossex',
    label: 'CrossEx 全仓',
    href: '#/crossex',
    enabled: true,
    paperOnly: false,
    grossPnlUsd: null,
    feesUsd,
    fundingUsd: null,
    slippageUsd: null,
    netPnlUsd: null,
    tradeCount,
    winCount: null,
    winRate: null,
    paperVsLive: null,
    dataQuality: 'partial',
    notes,
  };
}

async function collectCexWickAttribution(
  collectors: PnlAttributionCollectors,
  windowStartMs: number | null,
  timeoutMs: number,
  missingSources: string[],
  signal?: AbortSignal,
): Promise<StrategyAttributionRow> {
  if (!collectors.cexWick) {
    return emptyRow('cex-wick', 'CEX 接针', '#/cex-wick', false, false, 'unavailable', [
      'CEX 接针模块未启用',
    ]);
  }
  let stateRaw: unknown;
  try {
    stateRaw = collectors.cexWick.state();
  } catch (error) {
    missingSources.push('cex-wick');
    return emptyRow('cex-wick', 'CEX 接针', '#/cex-wick', true, false, 'unavailable', [
      `CEX 接针状态读取失败：${errorSummary(error)}`,
    ]);
  }
  if (!isObj(stateRaw) || !strOrNull(stateRaw.status)) {
    const setup = isObj(stateRaw) && isObj(stateRaw.setup) ? stateRaw.setup : null;
    const stage = setup ? strOrNull(setup.stage) : null;
    return emptyRow('cex-wick', 'CEX 接针', '#/cex-wick', false, false, 'unavailable', [
      stage && stage !== 'none' ? `CEX 接针处于 ${stage} 阶段，尚未就绪` : 'CEX 接针尚未配置账户',
    ]);
  }

  let paged: { items: JsonObj[]; truncated: boolean };
  try {
    paged = await paginateHistory(
      before => collectors.cexWick!.history({ before, limit: HISTORY_PAGE_LIMIT, mode: 'all', venue: 'all' }),
      item => finiteNum(item.closedAt) ?? finiteNum(item.openedAt),
      windowStartMs,
      timeoutMs,
      signal,
    );
  } catch (error) {
    missingSources.push('cex-wick');
    return emptyRow('cex-wick', 'CEX 接针', '#/cex-wick', true, false, 'unavailable', [
      `CEX 接针历史账本读取失败：${errorSummary(error)}`,
    ]);
  }

  let liveCount = 0;
  let livePriced = 0;
  let liveGross = 0;
  let liveFees = 0;
  let liveNet = 0;
  let liveWins = 0;
  let liveMissingEvidence = 0;
  let liveAllHaveGrossAndFee = true;

  let shadowCount = 0;
  let shadowPriced = 0;
  let shadowNet = 0;

  for (const pos of paged.items) {
    const mode = strOrNull(pos.mode);
    const gross = parseDecimalNum(pos.realizedPnlUsd);
    const fee = parseDecimalNum(pos.feesUsd);
    const net = parseDecimalNum(pos.netPnlUsd);
    if (mode === 'shadow') {
      shadowCount += 1;
      if (net !== null) {
        shadowPriced += 1;
        shadowNet += net;
      }
      continue;
    }
    if (mode === 'live') {
      liveCount += 1;
      if (net !== null) {
        livePriced += 1;
        liveNet += net;
        if (net > 0) liveWins += 1;
        if (gross !== null && fee !== null) {
          liveGross += gross;
          liveFees += fee;
        } else {
          liveAllHaveGrossAndFee = false;
        }
      } else {
        liveMissingEvidence += 1;
      }
    }
  }

  const notes: string[] = [
    '四腿毛盈亏与手续费来自本地已平仓账本；资金费与美元滑点未单独拆分（滑点 bps 见执行质量）',
  ];
  if (paged.truncated) {
    notes.push(`窗口内平仓笔数超过 ${MAX_HISTORY_PAGES * HISTORY_PAGE_LIMIT} 笔上限，已截断`);
  }
  if (liveMissingEvidence > 0) {
    notes.push(`有 ${liveMissingEvidence} 笔实盘平仓缺少完整成交均价证据，未计入金额汇总`);
  }
  if (liveCount === 0 && shadowCount > 0) {
    notes.push(`窗口内无实盘平仓（仅模拟盘有 ${shadowCount} 笔）`);
  }

  const paperVsLive = (liveCount > 0 || shadowCount > 0)
    ? buildPaperVsLive({
      paperNet: shadowPriced > 0 ? shadowNet : null,
      liveNet: livePriced > 0 ? liveNet : null,
      paperCount: shadowCount,
      liveCount,
      note: '实盘（live）对比模拟盘（shadow）窗口内已平仓净盈亏',
    })
    : null;

  const hasLivePnl = livePriced > 0;
  return {
    module: 'cex-wick',
    label: 'CEX 接针',
    href: '#/cex-wick',
    enabled: true,
    paperOnly: false,
    grossPnlUsd: hasLivePnl && liveAllHaveGrossAndFee ? round2(liveGross) : null,
    feesUsd: hasLivePnl && liveAllHaveGrossAndFee ? round2(liveFees) : null,
    fundingUsd: null,
    slippageUsd: null,
    netPnlUsd: hasLivePnl ? round2(liveNet) : null,
    tradeCount: liveCount,
    winCount: hasLivePnl ? liveWins : null,
    winRate: hasLivePnl ? round4(liveWins / livePriced) : null,
    paperVsLive,
    dataQuality: paged.truncated || liveMissingEvidence > 0 || !liveAllHaveGrossAndFee ? 'partial' : 'complete',
    notes,
  };
}

function collectExDivAttribution(
  collectors: PnlAttributionCollectors,
  windowStartMs: number | null,
  missingSources: string[],
): StrategyAttributionRow {
  if (!collectors.exdivArb) {
    return emptyRow('exdiv-arb', '除息套利', '#/exdiv-arb', false, false, 'unavailable', [
      '除息套利模块未启用',
    ]);
  }
  const degraded = collectors.exdivArb.degradedReason?.() ?? null;
  if (degraded) {
    missingSources.push('exdiv-arb');
    return emptyRow('exdiv-arb', '除息套利', '#/exdiv-arb', true, false, 'unavailable', [
      `除息套利处于降级状态：${errorSummary(degraded)}`,
    ]);
  }
  let raw: unknown;
  try {
    raw = collectors.exdivArb.state();
  } catch (error) {
    missingSources.push('exdiv-arb');
    return emptyRow('exdiv-arb', '除息套利', '#/exdiv-arb', true, false, 'unavailable', [
      `除息套利状态读取失败：${errorSummary(error)}`,
    ]);
  }
  if (!isObj(raw)) {
    return emptyRow('exdiv-arb', '除息套利', '#/exdiv-arb', false, false, 'unavailable', [
      '除息套利引擎未就绪',
    ]);
  }

  const positions = Array.isArray(raw.positions) ? raw.positions.filter(isObj) : [];
  const jobs = Array.isArray(raw.recentJobs) ? raw.recentJobs.filter(isObj) : [];

  // 汇总每个 positionId 在 recentJobs 中的明确手续费（src/exdiv-arb/types.ts: ExDivJobLeg.filledQty 为十进制字符串）
  const feeByPosition = new Map<string, { feeUsd: number; complete: boolean }>();
  for (const job of jobs) {
    const posId = strOrNull(job.positionId);
    if (!posId) continue;
    const legs = Array.isArray(job.legs) ? job.legs.filter(isObj) : [];
    const filledLegs = legs.filter(l => (parseDecimalNum(l.filledQty) ?? 0) > 0);
    if (filledLegs.length === 0) continue;
    const cur = feeByPosition.get(posId) ?? { feeUsd: 0, complete: true };
    for (const leg of filledLegs) {
      const f = finiteNum(leg.feeUsd);
      if (f === null) {
        cur.complete = false;
      } else {
        cur.feeUsd += Math.abs(f);
      }
    }
    feeByPosition.set(posId, cur);
  }

  // src/exdiv-arb/executor.ts: pos.realizedPnlUsd 为两腿价差（+模拟分红）的未扣手续费毛盈亏
  let liveCount = 0;
  let livePriced = 0;
  let liveGross = 0;
  let liveFeesSum = 0;
  let liveFeesComplete = true;
  const livePosGrossAndFee: Array<{ gross: number; fee: number | null }> = [];

  let shadowCount = 0;
  let shadowPriced = 0;
  let shadowGross = 0;

  for (const pos of positions) {
    if (pos.status !== 'closed') continue;
    const ts = finiteNum(pos.closedAt) ?? finiteNum(pos.updatedAt) ?? finiteNum(pos.openedAt);
    if (!inWindow(ts, windowStartMs)) continue;
    const mode = strOrNull(pos.mode);
    const realized = finiteNum(pos.realizedPnlUsd);
    if (mode === 'shadow') {
      shadowCount += 1;
      if (realized !== null) {
        shadowPriced += 1;
        shadowGross += realized;
      }
      continue;
    }
    if (mode === 'live') {
      liveCount += 1;
      const posId = strOrNull(pos.id);
      const feeEntry = posId ? feeByPosition.get(posId) : undefined;
      const posFee = feeEntry && feeEntry.complete ? feeEntry.feeUsd : null;
      if (realized !== null) {
        livePriced += 1;
        liveGross += realized;
        livePosGrossAndFee.push({ gross: realized, fee: posFee });
        if (posFee !== null) {
          liveFeesSum += posFee;
        } else {
          liveFeesComplete = false;
        }
      }
    }
  }

  const hasLivePnl = livePriced > 0;
  const grossPnlUsd = hasLivePnl ? round2(liveGross) : null;
  const feesUsd = hasLivePnl && liveFeesComplete ? round2(liveFeesSum) : null;
  const netPnlUsd = hasLivePnl && feesUsd !== null ? round2(liveGross - feesUsd) : null;
  let liveWins: number | null = null;
  if (hasLivePnl && liveFeesComplete) {
    liveWins = livePosGrossAndFee.filter(item => item.gross - (item.fee ?? 0) > 0).length;
  }

  const notes: string[] = [
    'pos.realizedPnlUsd 为两腿未扣手续费毛价差盈亏；净盈亏按逐腿实测 feeUsd 扣减得出，资金费与美元滑点未单独拆分',
  ];
  if (hasLivePnl && !liveFeesComplete) {
    notes.push('部分实盘平仓关联任务缺少完整逐腿 feeUsd，手续费、净盈亏与净胜率如实留空（仅输出毛盈亏）');
  }
  if (liveCount === 0 && shadowCount > 0) {
    notes.push(`窗口内无实盘平仓（仅模拟盘有 ${shadowCount} 笔）`);
  }

  const paperVsLive = (liveCount > 0 || shadowCount > 0)
    ? buildPaperVsLive({
      paperNet: shadowPriced > 0 ? shadowGross : null,
      liveNet: netPnlUsd,
      paperCount: shadowCount,
      liveCount,
      note: '实盘扣费后净盈亏对比模拟盘（shadow）已平仓收益（shadow 账本未扣逐腿手续费）',
    })
    : null;

  return {
    module: 'exdiv-arb',
    label: '除息套利',
    href: '#/exdiv-arb',
    enabled: true,
    paperOnly: false,
    grossPnlUsd,
    feesUsd,
    fundingUsd: null,
    slippageUsd: null,
    netPnlUsd,
    tradeCount: liveCount,
    winCount: liveWins,
    winRate: liveWins !== null && livePriced > 0 ? round4(liveWins / livePriced) : null,
    paperVsLive,
    dataQuality: hasLivePnl && liveFeesComplete && livePriced === liveCount ? 'complete' : 'partial',
    notes,
  };
}

async function collectApyxExecAttribution(
  collectors: PnlAttributionCollectors,
  windowStartMs: number | null,
  timeoutMs: number,
  missingSources: string[],
  signal?: AbortSignal,
): Promise<StrategyAttributionRow> {
  if (!collectors.apyxExec) {
    return emptyRow('apyx-exec', 'Apyx CoW/Kyber', '#/apyx', false, false, 'unavailable', [
      'Apyx CoW 执行引擎未启用',
    ]);
  }
  const initErr = collectors.apyxExec.error?.() ?? null;
  if (initErr) {
    missingSources.push('apyx-exec');
    return emptyRow('apyx-exec', 'Apyx CoW/Kyber', '#/apyx', true, false, 'unavailable', [
      `Apyx CoW 执行引擎异常：${errorSummary(initErr)}`,
    ]);
  }

  let paged: { items: JsonObj[]; truncated: boolean };
  try {
    paged = await paginateHistory(
      before => collectors.apyxExec!.history({ before, limit: HISTORY_PAGE_LIMIT, mode: 'all' }),
      item => finiteNum(item.closedAt) ?? finiteNum(item.updatedAt) ?? finiteNum(item.openedAt),
      windowStartMs,
      timeoutMs,
      signal,
    );
  } catch (error) {
    missingSources.push('apyx-exec');
    return emptyRow('apyx-exec', 'Apyx CoW/Kyber', '#/apyx', true, false, 'unavailable', [
      `Apyx CoW 历史账本读取失败：${errorSummary(error)}`,
    ]);
  }

  let liveCount = 0;
  let livePriced = 0;
  let liveNet = 0;
  let liveFees = 0;
  let liveWins = 0;
  let liveAllFeesKnown = true;

  let obsCount = 0;
  let obsPriced = 0;
  let obsNet = 0;

  for (const pos of paged.items) {
    if (pos.status !== 'closed') continue;
    const mode = strOrNull(pos.mode);
    const net = finiteNum(pos.realizedPnlUsd);
    const fee = finiteNum(pos.hedgeFeeUsd);
    if (mode === 'observe') {
      obsCount += 1;
      if (net !== null) {
        obsPriced += 1;
        obsNet += net;
      }
      continue;
    }
    if (mode === 'live') {
      liveCount += 1;
      if (net !== null) {
        livePriced += 1;
        liveNet += net;
        if (net > 0) liveWins += 1;
        if (fee !== null) {
          liveFees += Math.abs(fee);
        } else {
          liveAllFeesKnown = false;
        }
      }
    }
  }

  const hasLivePnl = livePriced > 0;
  const feesUsd = hasLivePnl && liveAllFeesKnown ? round2(liveFees) : null;
  const grossPnlUsd = hasLivePnl && feesUsd !== null ? round2(liveNet + feesUsd) : null;

  const notes: string[] = [
    'feesUsd 覆盖 Binance STRC 对冲手续费（链上 CoW/Kyber 成交价已内含求解器盈余/燃气）；STRC 资金费与美元滑点未独立拆分',
  ];
  if (paged.truncated) notes.push(`平仓历史超过 ${MAX_HISTORY_PAGES * HISTORY_PAGE_LIMIT} 笔上限，已截断`);
  if (liveCount === 0 && obsCount > 0) notes.push(`窗口内无实盘平仓（仅观察模式有 ${obsCount} 笔）`);

  const paperVsLive = (liveCount > 0 || obsCount > 0)
    ? buildPaperVsLive({
      paperNet: obsPriced > 0 ? obsNet : null,
      liveNet: hasLivePnl ? liveNet : null,
      paperCount: obsCount,
      liveCount,
      note: '实盘（live）对比观察模式（observe）已平仓净盈亏',
    })
    : null;

  return {
    module: 'apyx-exec',
    label: 'Apyx CoW/Kyber',
    href: '#/apyx',
    enabled: true,
    paperOnly: false,
    grossPnlUsd,
    feesUsd,
    fundingUsd: null,
    slippageUsd: null,
    netPnlUsd: hasLivePnl ? round2(liveNet) : null,
    tradeCount: liveCount,
    winCount: hasLivePnl ? liveWins : null,
    winRate: hasLivePnl ? round4(liveWins / livePriced) : null,
    paperVsLive,
    dataQuality: paged.truncated || !liveAllFeesKnown || livePriced < liveCount ? 'partial' : 'complete',
    notes,
  };
}

async function collectApyxFlashLoopAttribution(
  collectors: PnlAttributionCollectors,
  windowStartMs: number | null,
  timeoutMs: number,
  missingSources: string[],
  signal?: AbortSignal,
): Promise<StrategyAttributionRow> {
  if (!collectors.apyxFlashLoop) {
    return emptyRow('apyx-flash-loop', 'Apyx 循环贷', '#/apyx', false, false, 'unavailable', [
      'Apyx 循环贷执行引擎未启用',
    ]);
  }
  const initErr = collectors.apyxFlashLoop.error?.() ?? null;
  if (initErr) {
    missingSources.push('apyx-flash-loop');
    return emptyRow('apyx-flash-loop', 'Apyx 循环贷', '#/apyx', true, false, 'unavailable', [
      `Apyx 循环贷引擎异常：${errorSummary(initErr)}`,
    ]);
  }

  let paged: { items: JsonObj[]; truncated: boolean };
  try {
    paged = await paginateHistory(
      before => collectors.apyxFlashLoop!.history({ before, limit: HISTORY_PAGE_LIMIT, mode: 'all' }),
      item => finiteNum(item.closedAt) ?? finiteNum(item.updatedAt) ?? finiteNum(item.createdAt),
      windowStartMs,
      timeoutMs,
      signal,
    );
  } catch (error) {
    missingSources.push('apyx-flash-loop');
    return emptyRow('apyx-flash-loop', 'Apyx 循环贷', '#/apyx', true, false, 'unavailable', [
      `Apyx 循环贷历史读取失败：${errorSummary(error)}`,
    ]);
  }

  let liveCount = 0;
  let livePriced = 0;
  let liveNet = 0;
  let liveFees = 0;
  let liveWins = 0;
  let liveAllFeesKnown = true;

  let obsCount = 0;
  let obsPriced = 0;
  let obsNet = 0;

  for (const pos of paged.items) {
    if (pos.status !== 'closed') continue;
    const mode = strOrNull(pos.mode);
    const net = finiteNum(pos.realizedPnlUsdc);
    const fee = finiteNum(pos.hedgeFeeUsdc);
    if (mode === 'observe') {
      obsCount += 1;
      if (net !== null) {
        obsPriced += 1;
        obsNet += net;
      }
      continue;
    }
    if (mode === 'live') {
      liveCount += 1;
      if (net !== null) {
        livePriced += 1;
        liveNet += net;
        if (net > 0) liveWins += 1;
        if (fee !== null) {
          liveFees += Math.abs(fee);
        } else {
          liveAllFeesKnown = false;
        }
      }
    }
  }

  const hasLivePnl = livePriced > 0;
  const feesUsd = hasLivePnl && liveAllFeesKnown ? round2(liveFees) : null;
  const grossPnlUsd = hasLivePnl && feesUsd !== null ? round2(liveNet + feesUsd) : null;

  const notes: string[] = [
    '账本以 USDC 计价（按 1:1 折算 USD）；feesUsd 仅计 Binance 对冲手续费，链上 ETH Gas 费用未折算合并；借贷利息内嵌于净收益，资金费与美元滑点未单列',
  ];
  if (paged.truncated) notes.push(`平仓历史超过 ${MAX_HISTORY_PAGES * HISTORY_PAGE_LIMIT} 笔上限，已截断`);
  if (liveCount === 0 && obsCount > 0) notes.push(`窗口内无实盘平仓（仅观察模式有 ${obsCount} 笔）`);

  const paperVsLive = (liveCount > 0 || obsCount > 0)
    ? buildPaperVsLive({
      paperNet: obsPriced > 0 ? obsNet : null,
      liveNet: hasLivePnl ? liveNet : null,
      paperCount: obsCount,
      liveCount,
      note: '实盘（live）对比观察模式（observe）已平仓净盈亏（USDC）',
    })
    : null;

  return {
    module: 'apyx-flash-loop',
    label: 'Apyx 循环贷',
    href: '#/apyx',
    enabled: true,
    paperOnly: false,
    grossPnlUsd,
    feesUsd,
    fundingUsd: null,
    slippageUsd: null,
    netPnlUsd: hasLivePnl ? round2(liveNet) : null,
    tradeCount: liveCount,
    winCount: hasLivePnl ? liveWins : null,
    winRate: hasLivePnl ? round4(liveWins / livePriced) : null,
    paperVsLive,
    dataQuality: paged.truncated || !liveAllFeesKnown || livePriced < liveCount ? 'partial' : 'complete',
    notes,
  };
}

function collectOptionsAttribution(
  collectors: PnlAttributionCollectors,
  windowStartMs: number | null,
  missingSources: string[],
): StrategyAttributionRow {
  if (!collectors.options) {
    return emptyRow('options', '期权 Greeks', '#/options', false, false, 'unavailable', [
      '期权模块未启用',
    ]);
  }
  if (!collectors.options.running()) {
    missingSources.push('options');
    return emptyRow('options', '期权 Greeks', '#/options', true, false, 'unavailable', [
      '期权引擎未就绪',
    ]);
  }
  let raw: unknown;
  try {
    raw = collectors.options.performance();
  } catch (error) {
    missingSources.push('options');
    return emptyRow('options', '期权 Greeks', '#/options', true, false, 'unavailable', [
      `期权收益报表读取失败：${errorSummary(error)}`,
    ]);
  }
  if (!isObj(raw) || !Array.isArray(raw.groups)) {
    missingSources.push('options');
    return emptyRow('options', '期权 Greeks', '#/options', true, false, 'unavailable', [
      '期权收益报表结构异常',
    ]);
  }

  let closedCount = 0;
  let pricedCount = 0;
  let netSum = 0;
  let feeSum = 0;
  let wins = 0;
  let allFeesKnown = true;

  for (const grp of raw.groups) {
    if (!isObj(grp) || grp.status !== 'closed') continue;
    const ts = finiteNum(grp.closedAt) ?? finiteNum(grp.openedAt);
    if (!inWindow(ts, windowStartMs)) continue;
    closedCount += 1;
    const net = finiteNum(grp.netPnl);
    if (net === null) continue;
    pricedCount += 1;
    netSum += net;
    if (net > 0) wins += 1;

    const openFee = finiteNum(grp.openFee);
    const closeFee = finiteNum(grp.closeFee);
    const deliveryFee = finiteNum(grp.deliveryFee) ?? 0;
    const closureKind = strOrNull(grp.closureKind);
    if (openFee !== null && (closeFee !== null || closureKind === 'expiry')) {
      feeSum += Math.abs(openFee) + Math.abs(closeFee ?? 0) + Math.abs(deliveryFee);
    } else {
      allFeesKnown = false;
    }
  }

  const hasPnl = pricedCount > 0;
  const feesUsd = hasPnl && allFeesKnown ? round2(feeSum) : null;
  const grossPnlUsd = hasPnl && feesUsd !== null ? round2(netSum + feesUsd) : null;
  const notes = [
    '来源期权 performance.groups（USDT/USDC 结算按 1:1 折算 USD）；期权无永续资金费，账本未记录滑点',
  ];
  if (hasPnl && !allFeesKnown) {
    notes.push('部分已平仓组合缺少完整开平仓手续费明细，手续费与毛盈亏留空');
  }
  if (pricedCount < closedCount) {
    notes.push(`有 ${closedCount - pricedCount} 组已平仓期权尚未完成对账（netPnl 为 null）`);
  }

  return {
    module: 'options',
    label: '期权 Greeks',
    href: '#/options',
    enabled: true,
    paperOnly: false,
    grossPnlUsd,
    feesUsd,
    fundingUsd: null,
    slippageUsd: null,
    netPnlUsd: hasPnl ? round2(netSum) : null,
    tradeCount: closedCount,
    winCount: hasPnl ? wins : null,
    winRate: hasPnl ? round4(wins / pricedCount) : null,
    paperVsLive: null,
    dataQuality: hasPnl && allFeesKnown && pricedCount === closedCount ? 'complete' : 'partial',
    notes,
  };
}

function collectFundingBookAttribution(
  collectors: PnlAttributionCollectors,
  missingSources: string[],
): StrategyAttributionRow {
  if (!collectors.fundingbookState) {
    return emptyRow('fundingbook', '资金费组合（模拟盘）', '#/fundingbook', false, true, 'unavailable', [
      '资金费组合模块未启用',
    ]);
  }
  let raw: unknown;
  try {
    raw = collectors.fundingbookState();
  } catch (error) {
    missingSources.push('fundingbook');
    return emptyRow('fundingbook', '资金费组合（模拟盘）', '#/fundingbook', true, true, 'unavailable', [
      `资金费组合状态读取失败：${errorSummary(error)}`,
    ]);
  }
  if (!isObj(raw)) {
    return emptyRow('fundingbook', '资金费组合（模拟盘）', '#/fundingbook', false, true, 'unavailable', [
      '资金费组合状态为空',
    ]);
  }
  const book = isObj(raw.book) ? raw.book : null;
  if (!book) {
    return emptyRow('fundingbook', '资金费组合（模拟盘）', '#/fundingbook', true, true, 'unavailable', [
      '资金费组合模拟盘尚未建账',
    ]);
  }
  const realized = finiteNum(book.realized);
  const funding = finiteNum(book.funding);
  const fees = finiteNum(book.fees);
  // src/fundingbook/views.ts: StateView.rounds 为轮次摘要数组
  const rounds = Array.isArray(raw.rounds) ? raw.rounds.length : null;
  const net = realized !== null && funding !== null && fees !== null
    ? round2(realized + funding - fees)
    : null;

  return {
    module: 'fundingbook',
    label: '资金费组合（模拟盘）',
    href: '#/fundingbook',
    enabled: true,
    paperOnly: true,
    grossPnlUsd: realized === null ? null : round2(realized),
    feesUsd: fees === null ? null : round2(fees),
    fundingUsd: funding === null ? null : round2(funding),
    slippageUsd: null,
    netPnlUsd: net,
    tradeCount: rounds,
    winCount: null,
    winRate: null,
    paperVsLive: buildPaperVsLive({
      paperNet: net,
      liveNet: null,
      paperCount: rounds,
      liveCount: null,
      note: '纯模拟盘（自开账累计，非按所选时间窗切片）；不计入实盘组合归因合计',
    }),
    dataQuality: 'partial',
    notes: [
      '纯模拟盘累计口径（自开账起累计，未按 7d/30d/90d 切片）；单边手续费与滑点按成本率合并计入 feesUsd；不计入实盘合计',
    ],
  };
}

function collectMevAttribution(
  collectors: PnlAttributionCollectors,
  windowStartMs: number | null,
  missingSources: string[],
): StrategyAttributionRow {
  if (!collectors.mevState) {
    return emptyRow('mev', 'MEV 原子套利', '#/mev', false, false, 'unavailable', [
      'MEV 模块未启用',
    ]);
  }
  let raw: unknown;
  try {
    raw = collectors.mevState();
  } catch (error) {
    missingSources.push('mev');
    return emptyRow('mev', 'MEV 原子套利', '#/mev', true, false, 'unavailable', [
      `MEV 状态读取失败：${errorSummary(error)}`,
    ]);
  }
  if (!isObj(raw) || !Array.isArray(raw.transactions) || (isObj(raw.setup) && raw.setup.stage !== 'ready')) {
    return emptyRow('mev', 'MEV 原子套利', '#/mev', false, false, 'unavailable', [
      'MEV 尚未配置或处于初始化向导状态',
    ]);
  }

  let ethPriceUsd: number | null = null;
  if (Array.isArray(raw.tokens)) {
    for (const tok of raw.tokens) {
      if (!isObj(tok)) continue;
      const sym = (strOrNull(tok.symbol) ?? '').toUpperCase();
      if (sym === 'WETH' || sym === 'ETH') {
        const px = finiteNum(tok.priceUsd);
        if (px !== null && px > 0) {
          ethPriceUsd = px;
          break;
        }
      }
    }
  }

  const txs = Array.isArray(raw.transactions) ? raw.transactions.filter(isObj) : [];
  const opps = Array.isArray(raw.opportunities) ? raw.opportunities.filter(isObj) : [];

  // contracts/MevExecutor.sol + src/mev/engine.ts:
  // 成功交易的 tx.profitUsd 为链上已扣 bribeEth 后的归 owner 净利（尚未扣 operator Gas feeEth）。
  // 为保持 gross - fees === net 恒等式：
  //   success: gross = profitUsd + bribeEth*px, fees = (feeEth + bribeEth)*px, net = profitUsd - feeEth*px
  //   reverted: gross = 0, fees = feeEth*px, net = -feeEth*px
  let liveCount = 0;
  let grossSum = 0;
  let feesSum = 0;
  let netSum = 0;
  let allGrossKnown = true;
  let allFeesKnown = true;
  let allNetKnown = true;
  let wins = 0;
  let winsMeasurable = true;

  for (const tx of txs) {
    const status = strOrNull(tx.status);
    // src/mev/store.ts: TxStatus 终态回执为 'success' | 'reverted'
    if (status !== 'success' && status !== 'reverted') continue;
    const ts = finiteNum(tx.settledAt) ?? finiteNum(tx.createdAt);
    if (!inWindow(ts, windowStartMs)) continue;
    liveCount += 1;

    const feeEth = Math.abs(parseDecimalNum(tx.feeEth) ?? 0);
    const bribeEth = status === 'success' ? Math.abs(parseDecimalNum(tx.bribeEth) ?? 0) : 0;
    const feeUsd = feeEth === 0 ? 0 : (ethPriceUsd !== null ? feeEth * ethPriceUsd : null);
    const bribeUsd = bribeEth === 0 ? 0 : (ethPriceUsd !== null ? bribeEth * ethPriceUsd : null);

    if (status === 'reverted') {
      if (feeUsd !== null) {
        feesSum += feeUsd;
        netSum -= feeUsd;
      } else {
        allFeesKnown = false;
        allNetKnown = false;
      }
      continue;
    }

    const profitAfterBribe = finiteNum(tx.profitUsd);
    if (profitAfterBribe === null) {
      allGrossKnown = false;
      allNetKnown = false;
      winsMeasurable = false;
      if (feeUsd !== null && bribeUsd !== null) {
        feesSum += feeUsd + bribeUsd;
      } else {
        allFeesKnown = false;
      }
      continue;
    }

    if (bribeUsd !== null) {
      grossSum += profitAfterBribe + bribeUsd;
    } else {
      allGrossKnown = false;
    }
    if (feeUsd !== null && bribeUsd !== null) {
      feesSum += feeUsd + bribeUsd;
    } else {
      allFeesKnown = false;
    }
    if (feeUsd !== null) {
      const txNet = profitAfterBribe - feeUsd;
      netSum += txNet;
      if (txNet > 0) wins += 1;
    } else {
      allNetKnown = false;
      winsMeasurable = false;
    }
  }

  let obsCount = 0;
  let obsNet = 0;
  let obsPriced = 0;
  for (const opp of opps) {
    const ts = finiteNum(opp.at);
    if (!inWindow(ts, windowStartMs)) continue;
    obsCount += 1;
    const net = finiteNum(opp.netUsd);
    if (net !== null) {
      obsPriced += 1;
      obsNet += net;
    }
  }

  const hasLive = liveCount > 0;
  const feesUsd = hasLive && allFeesKnown ? round2(feesSum) : null;
  const grossPnlUsd = hasLive && allGrossKnown ? round2(grossSum) : null;
  const netPnlUsd = hasLive && allNetKnown ? round2(netSum) : null;

  const notes: string[] = [
    '仅统计近期已落盘交易明细（transactions）；成功交易 profitUsd 链上已扣贿赂，按 gross=profit+bribe、fees=gas+bribe、net=profit-gas 还原恒等式；无资金费与独立滑点账本',
  ];
  if (hasLive && (!allFeesKnown || !allNetKnown || !allGrossKnown)) {
    notes.push('缺少 WETH 美元现价或利润明细，无法完整折算链上 Gas/Bribe（ETH），相关金额项如实留空');
  }
  if (!hasLive && obsCount > 0) {
    notes.push(`窗口内无实盘上链交易（仅观察模式发现 ${obsCount} 笔机会）`);
  }

  const paperVsLive = (hasLive || obsCount > 0)
    ? buildPaperVsLive({
      paperNet: obsPriced > 0 ? obsNet : null,
      liveNet: netPnlUsd,
      paperCount: obsCount,
      liveCount,
      note: '实盘上链交易对比观察机会（opportunities）窗口内净收益',
    })
    : null;

  return {
    module: 'mev',
    label: 'MEV 原子套利',
    href: '#/mev',
    enabled: true,
    paperOnly: false,
    grossPnlUsd,
    feesUsd,
    fundingUsd: null,
    slippageUsd: null,
    netPnlUsd,
    tradeCount: liveCount,
    winCount: hasLive && winsMeasurable ? wins : null,
    winRate: hasLive && winsMeasurable ? round4(wins / liveCount) : null,
    paperVsLive,
    dataQuality: 'partial',
    notes,
  };
}

async function collectDexAttributionRows(
  collectors: PnlAttributionCollectors,
  range: AnalyticsRange,
  windowStartMs: number | null,
  timeoutMs: number,
  missingSources: string[],
  signal?: AbortSignal,
): Promise<StrategyAttributionRow[]> {
  if (!collectors.dex) {
    return [
      emptyRow('dex-live', 'DEX 价差实盘', '#/varlighter', false, false, 'unavailable', ['DEX 价差服务未启用']),
      emptyRow('dex-scalp', 'DEX 顺势短线', '#/varlighter', false, false, 'unavailable', ['DEX 价差服务未启用']),
      emptyRow('dex-maker', 'DEX 预测挂单', '#/varlighter', false, false, 'unavailable', ['DEX 价差服务未启用']),
    ];
  }

  // src/varlighter/scalp-profit.ts: SCALP_PROFIT_MAX_HOURS = 90*24 = 2160，hours=0 表示全量保留窗口（最长 90 天）
  const scalpProfitHours = range === 'all' ? 0 : Math.min(2160, rangeHours(range));
  const [liveRes, scalpRes, makerRes] = await Promise.allSettled([
    boundedLocalRead(s => collectors.dex!.readLive(s), timeoutMs, signal),
    boundedLocalRead(s => collectors.dex!.readScalpProfit(scalpProfitHours, s), timeoutMs, signal),
    boundedLocalRead(s => collectors.dex!.readMaker(s), timeoutMs, signal),
  ]);

  const rows: StrategyAttributionRow[] = [];

  // 1. dex-live（src/varlighter/views.ts: trades 含未成交记录，tradedMore 为更早有成交持仓 LivePosition[]）
  if (liveRes.status === 'rejected') {
    missingSources.push('dex-live');
    rows.push(emptyRow('dex-live', 'DEX 价差实盘', '#/varlighter', true, false, 'unavailable', [
      `DEX 实盘 IPC 读取失败：${errorSummary(liveRes.reason)}`,
    ]));
  } else if (!isObj(liveRes.value)) {
    missingSources.push('dex-live');
    rows.push(emptyRow('dex-live', 'DEX 价差实盘', '#/varlighter', true, false, 'unavailable', [
      'DEX 实盘本地快照不可用',
    ]));
  } else {
    const raw = liveRes.value;
    const rawTrades = Array.isArray(raw.trades) ? raw.trades.filter(isObj) : [];
    const rawMore = Array.isArray(raw.tradedMore) ? raw.tradedMore.filter(isObj) : [];
    const merged: JsonObj[] = [];
    const seenIds = new Set<string>();
    for (const item of [...rawTrades, ...rawMore]) {
      const id = strOrNull(item.id);
      if (id) {
        if (seenIds.has(id)) continue;
        seenIds.add(id);
      }
      merged.push(item);
    }

    const isTraded = (tr: JsonObj): boolean => {
      const legA = isObj(tr.a) ? tr.a : null;
      const legB = isObj(tr.b) ? tr.b : null;
      const qtyA = legA ? (finiteNum(legA.qty) ?? 0) : 0;
      const qtyB = legB ? (finiteNum(legB.qty) ?? 0) : 0;
      return qtyA > 0 || qtyB > 0 || finiteNum(tr.netUsd) !== null;
    };

    const allTraded = merged.filter(isTraded);
    const totalTradedAllTime = isObj(raw.totals) ? finiteNum(raw.totals.trades) : null;
    const mayBeTruncated = totalTradedAllTime !== null && totalTradedAllTime > allTraded.length;

    let count = 0;
    let priced = 0;
    let netSum = 0;
    let feeSum = 0;
    let allFeesKnown = true;
    let wins = 0;

    for (const tr of allTraded) {
      const ts = finiteNum(tr.closedAt) ?? finiteNum(tr.openedAt);
      if (!inWindow(ts, windowStartMs)) continue;
      count += 1;
      const net = finiteNum(tr.netUsd);
      if (net === null) continue;
      priced += 1;
      netSum += net;
      if (net > 0) wins += 1;

      const legA = isObj(tr.a) ? tr.a : null;
      const legB = isObj(tr.b) ? tr.b : null;
      const feeA = legA ? finiteNum(legA.feesUsd) : null;
      const feeB = legB ? finiteNum(legB.feesUsd) : null;
      if (feeA !== null && feeB !== null) {
        feeSum += feeA + feeB;
      } else {
        allFeesKnown = false;
      }
    }

    const hasPnl = priced > 0;
    const feesUsd = hasPnl && allFeesKnown ? round2(feeSum) : null;
    const grossPnlUsd = hasPnl && feesUsd !== null ? round2(netSum + feesUsd) : null;
    const notes = ['经本地 DEX IPC 合并去重 trades 与 tradedMore（仅计有成交持仓，剔除未成交记录）；资金费与美元滑点未单独拆分'];
    if (mayBeTruncated) {
      notes.push(`DEX 实盘视图最多保留最近 50 笔有成交持仓（累计 ${totalTradedAllTime} 笔），长窗口可能截断`);
    }
    rows.push({
      module: 'dex-live',
      label: 'DEX 价差实盘',
      href: '#/varlighter',
      enabled: true,
      paperOnly: false,
      grossPnlUsd,
      feesUsd,
      fundingUsd: null,
      slippageUsd: null,
      netPnlUsd: hasPnl ? round2(netSum) : null,
      tradeCount: count,
      winCount: hasPnl ? wins : null,
      winRate: hasPnl ? round4(wins / priced) : null,
      paperVsLive: null,
      dataQuality: mayBeTruncated || !allFeesKnown || priced < count ? 'partial' : 'complete',
      notes,
    });
  }

  // 2. dex-scalp
  if (scalpRes.status === 'rejected') {
    missingSources.push('dex-scalp');
    rows.push(emptyRow('dex-scalp', 'DEX 顺势短线', '#/varlighter', true, false, 'unavailable', [
      `DEX 顺势短线 IPC 读取失败：${errorSummary(scalpRes.reason)}`,
    ]));
  } else if (!isObj(scalpRes.value) || !isObj(scalpRes.value.summary)) {
    missingSources.push('dex-scalp');
    rows.push(emptyRow('dex-scalp', 'DEX 顺势短线', '#/varlighter', true, false, 'unavailable', [
      'DEX 顺势短线收益汇总不可用',
    ]));
  } else {
    const summary = scalpRes.value.summary;
    const trades = finiteNum(summary.trades) ?? 0;
    const wins = finiteNum(summary.wins);
    const gross = finiteNum(summary.grossUsd);
    const fees = finiteNum(summary.feesUsd);
    const net = finiteNum(summary.netUsd);
    const winRate = finiteNum(summary.winRate);
    const hasTrades = trades > 0;
    const notes = [
      '经本地 DEX IPC 读取 scalp/profit；feesUsd 已扣除返佣（净手续费）；资金费与美元滑点未单列',
    ];
    if (range === 'all') {
      notes.push('scalp/profit 本地最多保留 90 天流水（hours=0 全量窗口）');
    }
    rows.push({
      module: 'dex-scalp',
      label: 'DEX 顺势短线',
      href: '#/varlighter',
      enabled: true,
      paperOnly: false,
      grossPnlUsd: hasTrades && gross !== null ? round2(gross) : null,
      feesUsd: hasTrades && fees !== null ? round2(fees) : null,
      fundingUsd: null,
      slippageUsd: null,
      netPnlUsd: hasTrades && net !== null ? round2(net) : null,
      tradeCount: trades,
      winCount: hasTrades && wins !== null ? wins : null,
      winRate: hasTrades && winRate !== null ? round4(winRate) : null,
      paperVsLive: null,
      dataQuality: range === 'all' ? 'partial' : 'complete',
      notes,
    });
  }

  // 3. dex-maker
  if (makerRes.status === 'rejected') {
    missingSources.push('dex-maker');
    rows.push(emptyRow('dex-maker', 'DEX 预测挂单', '#/varlighter', true, false, 'unavailable', [
      `DEX 预测挂单 IPC 读取失败：${errorSummary(makerRes.reason)}`,
    ]));
  } else if (!isObj(makerRes.value)) {
    missingSources.push('dex-maker');
    rows.push(emptyRow('dex-maker', 'DEX 预测挂单', '#/varlighter', true, false, 'unavailable', [
      'DEX 预测挂单本地快照不可用',
    ]));
  } else {
    const raw = makerRes.value;
    const trades = Array.isArray(raw.trades) ? raw.trades.filter(isObj) : [];
    let liveCount = 0;
    let liveGross = 0;
    let liveFees = 0;
    let liveNet = 0;
    let liveWins = 0;
    let livePriced = 0;

    let obsCount = 0;
    let obsNet = 0;
    let obsPriced = 0;

    for (const tr of trades) {
      const ts = finiteNum(tr.closedAt) ?? finiteNum(tr.openedAt);
      if (!inWindow(ts, windowStartMs)) continue;
      const mode = strOrNull(tr.mode) ?? strOrNull(raw.mode) ?? 'observe';
      const gross = finiteNum(tr.grossUsd);
      const fee = finiteNum(tr.feesUsd);
      const net = finiteNum(tr.netUsd);
      if (mode === 'observe') {
        obsCount += 1;
        if (net !== null) {
          obsPriced += 1;
          obsNet += net;
        }
        continue;
      }
      if (mode === 'live') {
        liveCount += 1;
        if (net !== null) {
          livePriced += 1;
          liveNet += net;
          if (net > 0) liveWins += 1;
        }
        if (gross !== null) liveGross += gross;
        if (fee !== null) liveFees += fee;
      }
    }

    const hasLive = livePriced > 0;
    const notes = ['经本地 DEX IPC 读取 maker.trades；资金费与美元滑点未单独拆分'];
    if (liveCount === 0 && obsCount > 0) {
      notes.push(`窗口内无实盘平仓（仅观察模式有 ${obsCount} 笔）`);
    }
    const paperVsLive = (liveCount > 0 || obsCount > 0)
      ? buildPaperVsLive({
        paperNet: obsPriced > 0 ? obsNet : null,
        liveNet: hasLive ? liveNet : null,
        paperCount: obsCount,
        liveCount,
        note: '实盘（live）对比观察模式（observe）已平仓净盈亏',
      })
      : null;

    rows.push({
      module: 'dex-maker',
      label: 'DEX 预测挂单',
      href: '#/varlighter',
      enabled: true,
      paperOnly: false,
      grossPnlUsd: hasLive ? round2(liveGross) : null,
      feesUsd: hasLive ? round2(liveFees) : null,
      fundingUsd: null,
      slippageUsd: null,
      netPnlUsd: hasLive ? round2(liveNet) : null,
      tradeCount: liveCount,
      winCount: hasLive ? liveWins : null,
      winRate: hasLive ? round4(liveWins / livePriced) : null,
      paperVsLive,
      dataQuality: liveCount === 0 && obsCount > 0 ? 'partial' : 'complete',
      notes,
    });
  }

  return rows;
}

function summarizeTotals(rows: readonly StrategyAttributionRow[], missingSources: readonly string[]): AttributionTotals {
  let grossSum = 0;
  let grossCount = 0;
  let feesSum = 0;
  let feesCount = 0;
  let fundingSum = 0;
  let fundingCount = 0;
  let slippageSum = 0;
  let slippageCount = 0;
  let netSum = 0;
  let netCount = 0;
  let tradeSum = 0;
  let tradeCountPresent = 0;
  let winSum = 0;
  let winDenominator = 0;

  let totalEnabledModules = 0;
  let coveredModules = 0;
  const excludedPaperModules: string[] = [];
  let partial = missingSources.length > 0;

  for (const row of rows) {
    if (!row.enabled) continue;
    if (row.paperOnly) {
      excludedPaperModules.push(row.module);
      continue;
    }
    totalEnabledModules += 1;
    if (row.dataQuality !== 'complete') partial = true;
    if (row.netPnlUsd !== null) {
      coveredModules += 1;
      netSum += row.netPnlUsd;
      netCount += 1;
    }
    if (row.grossPnlUsd !== null) {
      grossSum += row.grossPnlUsd;
      grossCount += 1;
    }
    if (row.feesUsd !== null) {
      feesSum += row.feesUsd;
      feesCount += 1;
    }
    if (row.fundingUsd !== null) {
      fundingSum += row.fundingUsd;
      fundingCount += 1;
    }
    if (row.slippageUsd !== null) {
      slippageSum += row.slippageUsd;
      slippageCount += 1;
    }
    if (row.tradeCount !== null) {
      tradeSum += row.tradeCount;
      tradeCountPresent += 1;
      if (row.winCount !== null && row.tradeCount > 0) {
        winSum += row.winCount;
        winDenominator += row.tradeCount;
      }
    }
  }

  const notes: string[] = [];
  if (excludedPaperModules.length > 0) {
    notes.push(`已排除纯模拟盘模块（${excludedPaperModules.join('、')}），不混入实盘收益合计`);
  }
  if (slippageCount === 0) {
    notes.push('当前策略账本均未独立按美元记录滑点成本，合计 slippageUsd 诚实留空（滑点 bps 见执行质量）');
  }
  if (partial) {
    notes.push('部分已启用模块缺少独立已实现盈亏账本或处于部分覆盖状态，合计仅累加具备实测数据的实盘模块');
  }

  return {
    grossPnlUsd: grossCount > 0 ? round2(grossSum) : null,
    feesUsd: feesCount > 0 ? round2(feesSum) : null,
    fundingUsd: fundingCount > 0 ? round2(fundingSum) : null,
    slippageUsd: slippageCount > 0 ? round2(slippageSum) : null,
    netPnlUsd: netCount > 0 ? round2(netSum) : null,
    tradeCount: tradeCountPresent > 0 ? tradeSum : null,
    winCount: winDenominator > 0 ? winSum : null,
    winRate: winDenominator > 0 ? round4(winSum / winDenominator) : null,
    coveredModules,
    totalEnabledModules,
    excludedPaperModules,
    partial,
    notes,
  };
}

export async function collectPnlAttribution(
  collectors: PnlAttributionCollectors,
  range: AnalyticsRange,
  signal?: AbortSignal,
): Promise<AttributionReport> {
  const nowMs = (collectors.now ?? Date.now)();
  const timeoutMs = collectors.ipcTimeoutMs ?? DEFAULT_IPC_TIMEOUT_MS;
  const { windowStartMs, windowEndMs } = windowBounds(range, nowMs);
  const missingSources: string[] = [];
  const topNotes: string[] = [];

  let legsSnapshot: LegsWindowSnapshot | null = null;
  if (collectors.readLegs) {
    try {
      legsSnapshot = collectors.readLegs(windowStartMs);
    } catch (error) {
      missingSources.push('executor-store');
      topNotes.push(`双腿执行库只读读取失败：${errorSummary(error)}`);
    }
  } else if (collectors.storeDb) {
    try {
      legsSnapshot = readLegsWindow(collectors.storeDb, windowStartMs);
    } catch (error) {
      missingSources.push('executor-store');
      topNotes.push(`双腿执行库只读读取失败：${errorSummary(error)}`);
    }
  }

  const nativeEnabled = Boolean(collectors.nativeEnabled?.());

  const [cexWickRow, apyxExecRow, apyxFlRow, dexRows] = await Promise.all([
    collectCexWickAttribution(collectors, windowStartMs, timeoutMs, missingSources, signal),
    collectApyxExecAttribution(collectors, windowStartMs, timeoutMs, missingSources, signal),
    collectApyxFlashLoopAttribution(collectors, windowStartMs, timeoutMs, missingSources, signal),
    collectDexAttributionRows(collectors, range, windowStartMs, timeoutMs, missingSources, signal),
  ]);

  const modules: StrategyAttributionRow[] = [
    collectOilAttribution(collectors, range, missingSources),
    collectLedgerlessLegsModule('hynix', '海力士双腿', '#/hynix', Boolean(collectors.hynixEnabled), legsSnapshot),
    collectLedgerlessLegsModule('goldoil', '金油双腿', '#/goldoil', Boolean(collectors.goldoilEnabled), legsSnapshot),
    collectLedgerlessLegsModule('native-spread', '原生跨所', '#/native-spread', nativeEnabled, legsSnapshot),
    collectCrossExAttribution(collectors, windowStartMs, missingSources),
    cexWickRow,
    collectExDivAttribution(collectors, windowStartMs, missingSources),
    apyxExecRow,
    apyxFlRow,
    collectOptionsAttribution(collectors, windowStartMs, missingSources),
    collectFundingBookAttribution(collectors, missingSources),
    collectMevAttribution(collectors, windowStartMs, missingSources),
    ...dexRows,
  ];

  const totals = summarizeTotals(modules, missingSources);
  const dataQualityNotes = [...topNotes, ...totals.notes];

  return {
    generatedAt: nowMs,
    range,
    windowStartMs,
    windowEndMs,
    currency: 'USD',
    totals,
    modules,
    dataQuality: {
      partial: totals.partial || missingSources.length > 0,
      missingSources: [...new Set(missingSources)],
      notes: dataQualityNotes,
    },
  };
}
