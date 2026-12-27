// 策略级 PnL 归因聚合引擎（docs/analytics.md）：
// - 逐一核对各策略真实账本/内存只读结构，纯本地聚合（0 阻塞外网请求）
// - 任一模块未记录的分项诚实输出 null，并在 dataQuality / notes 注明口径，绝不静默填 0 冒充实测
// - 遵守四进程隔离：DEX 价差数据仅经注入的本地 IPC 回调读取，严禁导入 src/varlighter/**
import type { DatabaseSync } from 'node:sqlite';
import { applyCrossOrders, applyFourOrders } from './order-ledger.ts';
import { applyLegBalances, type OilSnapshot } from './position-ledger.ts';
import { closedCapital } from './capital.ts';
import { exDivClosedPnl } from './exdiv-pnl.ts';
import { parsePage, type PageCursor } from '../../contracts.ts';
import { createLegsReader, readLegsWindow, type LegsMarketModule, type LegsWindowSnapshot } from './legs-reader.ts';
import {
  boundedLocalRead,
  currentMevState,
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
  type OilAccountSettlement,
  type PaperVsLiveComparison,
  type StrategyAttributionRow,
} from './types.ts';

export type HistoryPageCursor = PageCursor;

export interface DailyRealized {
  coverage: 'complete' | 'partial' | 'missing';
  netUsd: number | null;
  note: string | null;
}

export interface DexAttributionReader {
  readLive(signal: AbortSignal): Promise<unknown>;
  readScalpProfit(hours: number, signal: AbortSignal, asOf: number): Promise<unknown>;
  readMaker(signal: AbortSignal): Promise<unknown>;
}

export interface PnlAttributionCollectors {
  now?: () => number;
  ipcTimeoutMs?: number;
  storeDb?: DatabaseSync | null;
  readLegs?: ((windowStartMs: number | null) => LegsWindowSnapshot) | null;
  fullLegs?: () => LegsWindowSnapshot;
  oilSnapshot?: (range: '7d' | '30d' | '90d', since: number | null, at: number) => { body: unknown; keys: string[] };
  oilEnabled?: boolean;
  oilPnl?: ((range: '7d' | '30d' | '90d') => unknown) | null;
  hynixEnabled?: boolean;
  goldoilEnabled?: boolean;
  nativeEnabled?: () => boolean;
  crossOrders?: () => ReturnType<import('../../crossex/service.ts').CrossExService['performanceOrders']> | undefined;
  bitgetOrders?: import('../../exdiv-arb/bitget-koru/types.ts').BitgetKoruEngine['performanceOrders'];
  bitgetUnavailable?: boolean;
  crossExState?: (() => unknown) | null;
  exdivArb?: {
    degradedReason?(): string | null;
    state(): unknown;
    dailyRealized?(from: number, until: number): DailyRealized;
  } | null;
  apyxExec?: {
    state(): unknown;
    history(query: { before: PageCursor | null; limit: number; mode: 'all' }): unknown;
    dailyRealized?(from: number, until: number): DailyRealized;
    error?(): string | null;
  } | null;
  apyxFlashLoop?: {
    state(): unknown;
    history(query: { before: PageCursor | null; limit: number; mode: 'all' }): unknown;
    dailyRealized?(from: number, until: number): DailyRealized;
    error?(): string | null;
  } | null;
  options?: {
    running(): boolean;
    performance(): unknown;
    dailyRealized?(from: number, until: number): DailyRealized;
  } | null;
  fundingbookState?: (() => unknown) | null;
  mevState?: (() => unknown) | null;
  dex?: DexAttributionReader | null;
  externalArb?: ((range: AnalyticsRange, asOf: number) => Promise<{
    antRow: StrategyAttributionRow;
    apyxOnchainRow: StrategyAttributionRow;
  }>) | null;
}

const DEFAULT_IPC_TIMEOUT_MS = 1_500;
const MAX_HISTORY_PAGES = 5;
const HISTORY_PAGE_LIMIT = 100;
const USD_FEE_COINS = new Set(['USD', 'USDT', 'USDC', 'USDG']);

// 记录每行实际参与胜率统计的已对账笔数（pricedTradeCount），供 summarizeTotals 准确计算总胜率分母（D1）。
const pricedTradeCounts = new WeakMap<StrategyAttributionRow, number>();
function markPricedCount(row: StrategyAttributionRow, pricedCount: number): StrategyAttributionRow {
  pricedTradeCounts.set(row, pricedCount);
  return row;
}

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

function inWindow(ts: number | null, windowStartMs: number | null, until: number): boolean {
  if (ts !== null && ts > until) return false;
  if (windowStartMs === null) return true;
  if (ts === null) return false;
  return ts >= windowStartMs;
}

function extractNextCursor(raw: JsonObj): PageCursor | null {
  // apyx-exec 返回 nextCursor: { at, id }；apyx-flash-loop 返回 nextCursor: "<at>.<uuid>"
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
  until = Date.now(),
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
    if (!isObj(raw) || !Array.isArray(raw.items)) { truncated = true; break; }
    const batch = raw.items.filter(isObj);
    if (batch.length !== raw.items.length) truncated = true;
    let crossedBoundary = false;
    for (const item of batch) {
      const ts = timestampOf(item);
      if (ts === null || ts > until) { truncated = true; continue; }
      if (windowStartMs !== null && ts !== null && ts < windowStartMs) {
        crossedBoundary = true;
        continue;
      }
      if (inWindow(ts, windowStartMs, until)) items.push(item);
    }
    const nextCursor = extractNextCursor(raw);
    if (!nextCursor && (raw.nextCursor ?? raw.nextBefore ?? raw.next) != null) truncated = true;
    if (nextCursor && !batch.length) truncated = true;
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
    if (inWindow(jobAt, windowStartMs, collectors.now!())) {
      // src/crossex/types.ts: Job.done 为已完成股数字符串，Job.batches 为已执行批次数
      const batches = finiteNum(job.batches);
      tradeCount = batches !== null ? batches : null;
      const lastOrders = Array.isArray(job.lastOrders) ? job.lastOrders.filter(isObj) : [];
      const filledOrders = lastOrders.filter(o => (parseDecimalNum(o.filled) ?? 0) > 0 && inWindow(finiteNum(o.at) ?? jobAt, windowStartMs, collectors.now!()));
      if (filledOrders.length > 0) {
        let sumFee = 0;
        let allUsd = true;
        for (const ord of filledOrders) {
          const feeVal = parseDecimalNum(ord.fee);
          const coin = (strOrNull(ord.feeCoin) ?? '').toUpperCase();
          // 保留手续费原始正负号（负值表示 Maker 返佣）；非零手续费缺失币种或非 USD 稳定币不得按 USD 累加（D1/L228）
          if (feeVal === null || (feeVal !== 0 && (!coin || !USD_FEE_COINS.has(coin)))) {
            allUsd = false;
            break;
          }
          sumFee += feeVal;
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

export function collectExDivAttribution(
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

  const { liveCount, livePriced, liveFeesComplete, hasLivePnl, grossPnlUsd, feesUsd, netPnlUsd, liveWins,
    shadowCount, shadowPriced, shadowGross } = exDivClosedPnl(raw, windowStartMs, collectors.now!());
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

  return markPricedCount({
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
  }, liveWins !== null ? livePriced : 0);
}

export async function collectApyxExecAttribution(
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
      (collectors.now ?? Date.now)(),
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

  const efficiency = !paged.truncated && liveAllFeesKnown && livePriced === liveCount
    ? closedCapital(paged.items, false, (collectors.now ?? Date.now)()) : undefined;
  if (liveCount && !efficiency) notes.push('缺完整本金、持有期或全额结清记录，未参与本金效率排名');
  if (liveCount) notes.push('对冲手续费按执行库费率估算');
  return markPricedCount({
    efficiency,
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
  }, hasLivePnl ? livePriced : 0);
}

export async function collectApyxFlashLoopAttribution(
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
      (collectors.now ?? Date.now)(),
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

  const efficiency = !paged.truncated && liveAllFeesKnown && livePriced === liveCount
    ? closedCapital(paged.items, true, (collectors.now ?? Date.now)()) : undefined;
  if (liveCount && !efficiency) notes.push('缺完整本金、持有期或全额结清记录，未参与本金效率排名');
  if (liveCount) notes.push('对冲手续费按执行库费率估算');
  return markPricedCount({
    efficiency,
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
  }, hasLivePnl ? livePriced : 0);
}

export function collectOptionsAttribution(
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
    if (!inWindow(ts, windowStartMs, collectors.now!())) continue;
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
      // 保留带符号手续费（负值表示 Maker 返佣），避免反转返佣并二次虚增毛盈亏（L208）
      feeSum += openFee + (closeFee ?? 0) + deliveryFee;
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

  return markPricedCount({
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
  }, hasPnl ? pricedCount : 0);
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

export function collectMevAttribution(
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
    raw = currentMevState(collectors.mevState());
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
  const ethCostUsd = (amount: unknown): number | null => {
    const value = parseDecimalNum(amount);
    if (value === null || value < 0) return null;
    if (value === 0) return 0;
    return ethPriceUsd === null ? null : finiteNum(value * ethPriceUsd);
  };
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
    if (!inWindow(ts, windowStartMs, collectors.now!())) continue;
    liveCount += 1;

    const feeUsd = ethCostUsd(tx.feeEth);
    const bribeUsd = status === 'success' ? ethCostUsd(tx.bribeEth) : 0;

    if (status === 'reverted') {
      if (feeUsd !== null) {
        feesSum += feeUsd;
        netSum -= feeUsd;
      } else {
        allFeesKnown = false;
        allNetKnown = false;
        winsMeasurable = false;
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
    if (!inWindow(ts, windowStartMs, collectors.now!())) continue;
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
    notes.push('WETH 美元现价、利润或 Gas/Bribe 明细不全，相关金额项留空');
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

  return markPricedCount({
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
  }, hasLive && winsMeasurable ? liveCount : 0);
}

export async function collectDexAttributionRows(
  collectors: PnlAttributionCollectors,
  range: AnalyticsRange,
  windowStartMs: number | null,
  nowMs: number,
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
    boundedLocalRead(s => collectors.dex!.readScalpProfit(scalpProfitHours, s, nowMs), timeoutMs, signal),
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
      if (!inWindow(ts, windowStartMs, collectors.now!())) continue;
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
    rows.push(markPricedCount({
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
    }, hasPnl ? priced : 0));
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
    const from = finiteNum(scalpRes.value.from), since = finiteNum(scalpRes.value.tradesSince);
    const partial = windowStartMs === null || scalpRes.value.truncated === true || summary.truncated === true ||
      (from !== null && from > windowStartMs) || (since !== null && since > windowStartMs);
    if (partial) notes.push('短线流水最多保留 90 天，当前区间覆盖不全或样本已截断');
    rows.push(markPricedCount({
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
      dataQuality: partial ? 'partial' : 'complete',
      notes,
    }, hasTrades && wins !== null ? trades : 0));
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
    let liveGrossComplete = true;
    let liveFeesComplete = true;

    let obsCount = 0;
    let obsNet = 0;
    let obsPriced = 0;

    for (const tr of trades) {
      const ts = finiteNum(tr.closedAt) ?? finiteNum(tr.openedAt);
      if (!inWindow(ts, windowStartMs, collectors.now!())) continue;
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
        else liveGrossComplete = false;
        if (fee !== null) liveFees += fee;
        else liveFeesComplete = false;
      }
    }

    const hasLive = livePriced > 0;
    const liveMissingFields = liveCount > 0 && (livePriced < liveCount || !liveGrossComplete || !liveFeesComplete);
    const notes = ['经本地 DEX IPC 读取 maker.trades；资金费与美元滑点未单独拆分'];
    if (liveCount === 0 && obsCount > 0) {
      notes.push(`窗口内无实盘平仓（仅观察模式有 ${obsCount} 笔）`);
    }
    if (liveMissingFields) {
      notes.push('部分实盘记录缺少 grossUsd / feesUsd / netUsd，缺失分项如实留空并标为 partial');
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

    rows.push(markPricedCount({
      module: 'dex-maker',
      label: 'DEX 预测挂单',
      href: '#/varlighter',
      enabled: true,
      paperOnly: false,
      grossPnlUsd: liveCount > 0 && liveGrossComplete ? round2(liveGross) : null,
      feesUsd: liveCount > 0 && liveFeesComplete ? round2(liveFees) : null,
      fundingUsd: null,
      slippageUsd: null,
      netPnlUsd: hasLive ? round2(liveNet) : null,
      tradeCount: liveCount,
      winCount: hasLive ? liveWins : null,
      winRate: hasLive ? round4(liveWins / livePriced) : null,
      paperVsLive,
      dataQuality: (liveCount === 0 && obsCount > 0) || liveMissingFields ? 'partial' : 'complete',
      notes,
    }, hasLive ? livePriced : 0));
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
  const unclosedPartialModules: string[] = [];
  let partial = missingSources.length > 0;

  for (const row of rows) {
    if (!row.enabled) continue;
    if (row.paperOnly) {
      excludedPaperModules.push(row.module);
      continue;
    }
    totalEnabledModules += 1;
    if (row.dataQuality !== 'complete') partial = true;
    // 底栏主合计行「实盘已启用合计（X/Y 具账本）」严格仅在 row.netPnlUsd !== null 同集合上聚合，
    // 防止局部记账模块（有 grossPnlUsd/feesUsd 但缺资金费致 netPnlUsd === null）混入破坏 Gross + Funding - Fees = Net 恒等式。
    if (row.netPnlUsd === null) {
      if (row.grossPnlUsd !== null || row.feesUsd !== null || row.fundingUsd !== null || row.slippageUsd !== null) {
        unclosedPartialModules.push(row.module);
      }
      continue;
    }
    coveredModules += 1;
    netSum += row.netPnlUsd;
    netCount += 1;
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
    }
    const pricedDenom = pricedTradeCounts.get(row) ?? row.tradeCount ?? 0;
    if (row.winCount !== null && pricedDenom > 0) {
      winSum += row.winCount;
      winDenominator += pricedDenom;
    }
  }

  const breakdownClosed = netCount > 0 && grossCount === netCount && feesCount === netCount;
  const notes: string[] = [];
  if (excludedPaperModules.length > 0) {
    notes.push(`已排除纯模拟盘模块（${excludedPaperModules.join('、')}），不混入实盘收益合计`);
  }
  if (unclosedPartialModules.length > 0) {
    notes.push(`未闭环模块（${unclosedPartialModules.join('、')}）缺少完整净盈亏账本，其局部毛盈亏/手续费未并入合计行以保证会计恒等式闭合`);
  }
  if (netCount > 0 && !breakdownClosed && (grossCount > 0 || feesCount > 0)) {
    notes.push('部分具净盈亏模块未单列毛盈亏与手续费拆分，合计毛盈亏/手续费留空以保持会计恒等式一致');
  }
  if (slippageCount === 0) {
    notes.push('当前策略账本均未独立按美元记录滑点成本，合计 slippageUsd 诚实留空（滑点 bps 见执行质量）');
  }
  if (partial) {
    notes.push('部分已启用模块缺少独立已实现盈亏账本或处于部分覆盖状态，合计仅累加具备完整净盈亏账本的实盘模块');
  }

  return {
    grossPnlUsd: breakdownClosed ? round2(grossSum) : null,
    feesUsd: breakdownClosed ? round2(feesSum) : null,
    fundingUsd: breakdownClosed && fundingCount > 0 ? round2(fundingSum) : null,
    slippageUsd: breakdownClosed && slippageCount > 0 ? round2(slippageSum) : null,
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
  collectors = { ...collectors, now: () => nowMs };
  const timeoutMs = collectors.ipcTimeoutMs ?? DEFAULT_IPC_TIMEOUT_MS;
  const { windowStartMs, windowEndMs } = windowBounds(range, nowMs);
  const missingSources: string[] = [];
  const topNotes: string[] = [];

  let legsSnapshot: LegsWindowSnapshot | null = null;
  let full: LegsWindowSnapshot | null = null;
  if (collectors.readLegs) {
    try {
      legsSnapshot = collectors.readLegs(windowStartMs);
      full = legsSnapshot;
    } catch (error) {
      missingSources.push('executor-store');
      topNotes.push(`双腿执行库只读读取失败：${errorSummary(error)}`);
    }
    if (legsSnapshot && windowStartMs !== null) {
      try {
        full = collectors.fullLegs ? collectors.fullLegs() :
          collectors.storeDb ? readLegsWindow(collectors.storeDb, null) : collectors.readLegs(null);
      } catch {
        full = null;
        missingSources.push('executor-history');
        topNotes.push('缺执行库期初历史，暂不确认策略成本');
      }
    }
  } else if (collectors.storeDb) {
    try {
      if (windowStartMs !== null && !collectors.fullLegs) {
        const reader = createLegsReader(collectors.storeDb);
        full = reader.readFull();
        legsSnapshot = reader.readWindow(windowStartMs);
      } else {
        legsSnapshot = readLegsWindow(collectors.storeDb, windowStartMs);
        full = legsSnapshot;
      }
    } catch (error) {
      missingSources.push('executor-store');
      topNotes.push(`双腿执行库只读读取失败：${errorSummary(error)}`);
    }
    if (legsSnapshot && windowStartMs !== null && collectors.fullLegs) {
      try {
        full = collectors.fullLegs();
      } catch {
        full = null;
        missingSources.push('executor-history');
        topNotes.push('缺执行库期初历史，暂不确认策略成本');
      }
    }
  }
  let oil: OilSnapshot | null = null;
  if (collectors.oilSnapshot) {
    try { oil = collectors.oilSnapshot(range === 'all' ? '90d' : range, windowStartMs, nowMs); }
    catch { missingSources.push('oil'); }
  }
  const oilRow = collectOilAttribution(collectors.oilSnapshot ? { ...collectors, oilPnl: () => oil?.body } : collectors,
    range, missingSources);
  if (!full && collectors.oilSnapshot && oilRow.enabled) {
    oilRow.grossPnlUsd = oilRow.feesUsd = oilRow.fundingUsd = oilRow.netPnlUsd = null;
    oilRow.notes.push('缺执行库归属证据，账户流水暂不计入策略');
  }
  const nativeEnabled = Boolean(collectors.nativeEnabled?.());

  const [apyxExecRow, apyxFlRow, dexRows, extArbRes] = await Promise.all([
    collectApyxExecAttribution(collectors, windowStartMs, timeoutMs, missingSources, signal),
    collectApyxFlashLoopAttribution(collectors, windowStartMs, timeoutMs, missingSources, signal),
    collectDexAttributionRows(collectors, range, windowStartMs, nowMs, timeoutMs, missingSources, signal),
    (async (): Promise<{ antRow: StrategyAttributionRow; apyxOnchainRow: StrategyAttributionRow }> => {
      if (!collectors.externalArb) {
        return {
          antRow: emptyRow('ant-arb', 'ANT 跨场所套利', '#/analytics', false, false, 'unavailable', ['外部套利账本未启用']),
          apyxOnchainRow: emptyRow('apyx-onchain-arb', 'Apyx 链上+STRC 对冲', '#/analytics', false, false, 'unavailable', ['外部套利账本未启用']),
        };
      }
      try {
        return await boundedLocalRead(() => collectors.externalArb!(range, nowMs), timeoutMs, signal);
      } catch (error) {
        missingSources.push('external-arb');
        const msg = `外部套利隔离库读取失败：${errorSummary(error)}`;
        return {
          antRow: emptyRow('ant-arb', 'ANT 跨场所套利', '#/analytics', false, false, 'unavailable', [msg]),
          apyxOnchainRow: emptyRow('apyx-onchain-arb', 'Apyx 链上+STRC 对冲', '#/analytics', false, false, 'unavailable', [msg]),
        };
      }
    })(),
  ]);

  const modules: StrategyAttributionRow[] = [
    oilRow,
    collectLedgerlessLegsModule('hynix', '海力士双腿', '#/hynix', Boolean(collectors.hynixEnabled), legsSnapshot),
    collectLedgerlessLegsModule('goldoil', '金油双腿', '#/goldoil', Boolean(collectors.goldoilEnabled), legsSnapshot),
    collectLedgerlessLegsModule('native-spread', '原生跨所', '#/native-spread', nativeEnabled, legsSnapshot),
    collectCrossExAttribution(collectors, windowStartMs, missingSources),
    collectExDivAttribution(collectors, windowStartMs, missingSources),
    apyxExecRow,
    apyxFlRow,
    collectOptionsAttribution(collectors, windowStartMs, missingSources),
    collectFundingBookAttribution(collectors, missingSources),
    collectMevAttribution(collectors, windowStartMs, missingSources),
    ...dexRows,
    extArbRes.antRow,
    extArbRes.apyxOnchainRow,
  ];

  const crossIndex = modules.findIndex(m => m.module === 'crossex');
  const cross = modules[crossIndex]!;
  if (cross.enabled && collectors.crossOrders) {
    try {
      const source = collectors.crossOrders();
      if (source) {
        const row = { ...cross };
        applyCrossOrders(row, source, windowStartMs, nowMs);
        modules[crossIndex] = row;
      }
    } catch {
      missingSources.push('crossex-orders');
      cross.feesUsd = cross.tradeCount = null;
      cross.notes = ['跨期账本未能核实，暂不计入成交与费用'];
    }
  }
  if (collectors.bitgetOrders || collectors.bitgetUnavailable) {
    const row = emptyRow('exdiv-bitget-koru', 'Bitget 四腿', '#/exdiv-arb/bitget-koru', true, false, 'partial', []);
    try {
      const source = collectors.bitgetOrders?.();
      if (!source || collectors.bitgetUnavailable) throw new Error();
      applyFourOrders(row, source, windowStartMs, nowMs);
      modules.splice(crossIndex + 2, 0, row);
    } catch {
      missingSources.push('bitget-koru-orders');
      modules.splice(crossIndex + 2, 0, emptyRow('exdiv-bitget-koru', 'Bitget 四腿', '#/exdiv-arb/bitget-koru', true,
        false, 'unavailable', ['四腿独立账本不可用或逐笔记录无效']));
    }
  }
  const oilSettlements: OilAccountSettlement[] = [];
  const sharedHoldings = full ? applyLegBalances(modules, full, oil, windowStartMs, nowMs, oilSettlements) : [];
  if (sharedHoldings.length > 250) topNotes.push('共仓明细限前 250 行，超出部分请分账户核对');
  const totals = summarizeTotals(modules, missingSources);
  const dataQualityNotes = [...topNotes, ...totals.notes];

  return {
    sharedHoldings: sharedHoldings.slice(0, 250),
    oilSettlements,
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
