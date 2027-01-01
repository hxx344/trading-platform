// Cap Pendle YT-stcUSD 监控页的纯解析、格式化、校验与 SvgPlot 序列构造（无 DOM 依赖，供单元测试直引）。
import { CAP_YT_CAMPAIGN } from '../../../src/cap-yt/contracts.ts';
import { expireDumpMonitorAt } from '../../../src/cap-yt/dump-model.ts';
import { CAP_YT_CASH_MAX_AGE_MS, capYtFreshAt, capYtSourcesAt, capYtTotalTvlAt, capYtVenueAt, upbitTickersAt, type CapYtFundingVenueView, type CapYtHistoryPoint, type CapYtHistoryRange, type CapYtHistoryView, type CapYtSnapshotView } from '../../../src/cap-yt/model.ts';
import { niceAxis } from '../svg-plot-geometry.ts';

export const CAP_YT_SNAPSHOT_PATH = '/api/cap-yt';
export const CAP_YT_HISTORY_PATH = '/api/cap-yt/history';
export const CAP_YT_REFRESH_PATH = '/api/cap-yt/refresh';
export const CAP_YT_COST_BASIS_PATH = '/api/cap-yt/cost-basis';
export const CAP_YT_HEDGE_SAVE_PATH = '/api/cap-yt/hedges/save';
export const CAP_YT_HEDGE_DELETE_PATH = '/api/cap-yt/hedges/delete';

export const CAP_YT_POLL_MS = 15_000;
export const CAP_YT_HISTORY_POLL_MS = 60_000;
export const CAP_YT_READ_TIMEOUT_MS = 12_000;

export type CapYtTab = 'overview' | 'hedge' | 'market' | 'dump' | 'alerts';

export const CAP_YT_TABS: readonly { id: CapYtTab; label: string }[] = [
  { id: 'overview', label: '仓位与收益' },
  { id: 'hedge', label: '对冲方案与空单' },
  { id: 'market', label: '全网与市场' },
  { id: 'dump', label: '主力与盘面' },
  { id: 'alerts', label: '告警与配置' },
];

export function capYtHref(tab: CapYtTab): string {
  return tab === 'overview' ? '#/cap-yt' : `#/cap-yt/${tab}`;
}

export type CapYtChartTab = 'yt' | 'cap' | 'decay';

export const CAP_YT_CHART_TABS: readonly { id: CapYtChartTab; label: string }[] = [
  { id: 'yt', label: '全网合格 YT 规模' },
  { id: 'cap', label: '全网累计已发 $CAP' },
  { id: 'decay', label: 'YT 日衰减 / 日 CAP 奖励' },
];

export const CAP_YT_RANGE_OPTIONS: readonly { id: CapYtHistoryRange; label: string }[] = [
  { id: '7d', label: '7天' },
  { id: '30d', label: '30天' },
  { id: 'all', label: '全部' },
];

export interface CapYtPlotRow {
  time: number;
  ytM: number | null;
  capM: number | null;
  holders: number | null;
  /** 全网 YT 每日时间衰减价值占全网每日 $CAP 奖励价值的百分比（仅 decay 页签，来自本地采样）。 */
  decayPct?: number | null;
  decayUsdPerDay?: number | null;
  rewardUsdPerDay?: number | null;
}

export interface CapYtPlotData {
  rows: CapYtPlotRow[];
  hoverRows: CapYtPlotRow[];
  xDomain: [number, number];
  yDomain: [number, number];
  yTicks: number[];
  hasData: boolean;
}

export function parseCapYtSnapshot(raw: unknown): CapYtSnapshotView {
  if (!raw || typeof raw !== 'object') throw new Error('Cap YT 快照格式无效');
  const rec = raw as Record<string, unknown>;
  if (typeof rec.generatedAt !== 'number' || !rec.campaign || !rec.market || !rec.position || !rec.hedge || !rec.sources) {
    throw new Error('Cap YT 快照缺少必要字段');
  }
  return raw as CapYtSnapshotView;
}

/** 并行写入、刷新和轮询可能乱序返回。同毫秒无法判断先后时重新读取。 */
export function createCapYtSnapshotReceiver(clock: () => number = Date.now) {
  let latestAt = -Infinity;
  let serverOffset = -Infinity;
  const observe = (snapshot: CapYtSnapshotView | null) => {
    if (!snapshot) return;
    latestAt = Math.max(latestAt, snapshot.generatedAt);
    // 延迟收到的应答不能令服务器时间倒退，从而使同一份已过期持仓再次生效。
    serverOffset = Math.max(serverOffset, snapshot.generatedAt - clock());
  };
  return {
    observe,
    serverNow(generatedAt: number, localNow: number) {
      return Math.max(generatedAt, localNow + serverOffset);
    },
    parse(raw: unknown) {
      // 轮询结果进入 React 的更新队列前就记录时间，避免同批到达的旧 POST 抢先提交。
      const snapshot = parseCapYtSnapshot(raw);
      observe(snapshot);
      return snapshot;
    },
    publish(next: CapYtSnapshotView, target: { commit(value: CapYtSnapshotView): void; refresh(): Promise<void> }) {
      if (next.generatedAt < latestAt) return;
      if (next.generatedAt === latestAt) {
        void target.refresh();
        return;
      }
      observe(next);
      target.commit(next);
    },
  };
}

/** 两次读取间价格、Pendle、ETH RPC 或 Upbit 市场也会过期。保留不依赖失效源的字段，避免在浏览器端继续展示旧价估值、过期盘口或过期链上余额。 */
export function capYtDisplayAt(data: CapYtSnapshotView, at: number) {
  const sources = capYtSourcesAt(data.sources, at, data.staleAfterMs);
  const funding = data.funding.map(row => capYtVenueAt(row, at, data.staleAfterMs));
  const priceOk = sources.price.ok;
  const rpcOk = sources.rpc?.ok ?? false;
  const balancesOk = rpcOk && sources.cap.ok && sources.asset.ok;
  const cash = data.settlement?.cash;
  const positionsExpired = (data.sources.positions !== undefined && !sources.positions.ok)
    || data.assetStatus?.positionsStatus === 'unavailable';
  const cashExpired = cash && (!sources.positions.ok || !capYtFreshAt(cash.at, at, CAP_YT_CASH_MAX_AGE_MS));
  const totalTvlUsd = capYtTotalTvlAt(data, at);
  const tvlExpired = data.market.totalTvlUsd != null && totalTvlUsd === null;
  const pendleExpired = data.sources.pendle !== undefined && !sources.pendle.ok;
  const settle = !balancesOk || !data.settlement ? null : sources.positions.ok && !cashExpired ? data.settlement : {
    ...data.settlement,
    ...(!sources.positions.ok ? { matchedCap: null, matchedValueUsd: null, excessShortCap: null } : {}),
    ...(cashExpired ? { cash: null, netCostUsd: null, costPerCapUsd: null, cashIssue: '等待持仓和历史流水更新' } : {}),
    lockedPnlUsd: null, recoverySurplusUsd: null, remainingCostPerCapUsd: null,
  };
  // 奖励数量独立于底息、空单和币价。只撤下依赖过期输入的金额和配对结果。
  const hold = settle?.hold;
  const settlement = hold && (pendleExpired || !sources.positions.ok || cashExpired || !priceOk)
    ? { ...settle, hold: {
      ...hold,
      ...(pendleExpired ? { futureYieldUsd: null } : {}),
      ...(pendleExpired || cashExpired ? { netCostUsd: null, costPerCapUsd: null } : {}),
      ...(!sources.positions.ok ? { matchedCap: null, matchedValueUsd: null, excessShortCap: null } : {}),
      ...(pendleExpired || !sources.positions.ok || cashExpired
        ? { matchedPnlUsd: null, recoverySurplusUsd: null, remainingCostPerCapUsd: null } : {}),
      netPnlUsd: null,
    } }
    : settle;
  const expiredClaims = !balancesOk && (data.settlement?.ytNetCostUsd ?? data.settlement?.netCostUsd) != null;
  const upbitOk = sources.upbit?.ok ?? false;
  const bybitQuote = funding.find(
    f => f.venue.trim().toLowerCase() === 'bybit' && f.markPriceUsd !== null && f.markPriceUsd > 0,
  );
  const origBybitQuote = data.funding.find(
    f => f.venue.trim().toLowerCase() === 'bybit' && f.markPriceUsd !== null && f.markPriceUsd > 0,
  );
  const origDumpRefPriceUsd = origBybitQuote?.markPriceUsd ?? (data.sources.price?.ok ? data.market.capPriceUsd : null);
  const dumpRefPriceUsd = bybitQuote?.markPriceUsd ?? (priceOk ? data.market.capPriceUsd : null);
  const dumpRefPriceSource = bybitQuote
    ? `${bybitQuote.venue}${bybitQuote.source === 'platform' ? ' (平台行情)' : ' 公开'}`
    : (priceOk ? data.market.capPriceSource : null);
  const dumpPriceOk = bybitQuote !== undefined || priceOk;
  const dumpHasOnchainWallets = data.dump !== undefined && (
    data.dump.inventory.coreReadCount > 0
    || data.dump.wallets.some(w => w.capBalance !== null || w.ethBalance !== null)
  );
  const upbit = data.dump && upbitTickersAt(data.dump.upbit, at, data.staleAfterMs);
  const dump = data.dump && upbit && upbit !== data.dump.upbit ? { ...data.dump, upbit } : data.dump;
  const dumpNeedsExpire = data.dump !== undefined && (
    dump !== data.dump
    || (data.dump.upbit.ok && !upbitOk)
    || (!rpcOk && dumpHasOnchainWallets)
    || !dumpPriceOk
    || origDumpRefPriceUsd !== dumpRefPriceUsd
    || (data.dump.upbit.ok && data.dump.upbit.refPriceSource !== dumpRefPriceSource)
  );
  if (priceOk && !tvlExpired && !pendleExpired && !dumpNeedsExpire && rpcOk && !expiredClaims && !cashExpired && !positionsExpired) return { ...data, settlement, sources, funding };
  const nextDump = data.dump !== undefined
    ? (dumpNeedsExpire
        ? expireDumpMonitorAt(dump, upbitOk, dumpPriceOk, dumpRefPriceUsd, dumpRefPriceSource, rpcOk)
        : data.dump)
    : undefined;
  const basePositions = positionsExpired
    ? data.hedge.positions.filter(row => row.source !== 'asset')
    : data.hedge.positions;
  const positions = priceOk
    ? basePositions
    : basePositions.map(row => row.source === 'manual'
      ? {
        ...row,
        markPriceUsd: null,
        unrealizedPnlUsd: null,
        ...(typeof row.qty === 'number'
          ? { notionalUsd: row.entryPriceUsd != null ? Math.round(row.qty * row.entryPriceUsd * 100) / 100 : null }
          : {}),
      }
      : row);
  const hasManual = positions.some(row => row.source === 'manual');
  const hasMissingEntry = positions.some(row => row.entryPriceUsd == null);
  const manualShortCap = data.hedge.manualShortCap
    ?? Math.round(positions.reduce((acc, row) => acc + (row.source === 'manual' && typeof row.qty === 'number' ? row.qty : 0), 0) * 10_000) / 10_000;
  const basisNeedsMark = pendleExpired && data.position.basisMode !== 'cost';
  return {
    ...data,
    ...(data.assetStatus && positionsExpired
      ? {
          assetStatus: {
            ...data.assetStatus,
            positionsStatus: 'unavailable' as const,
            positionsError: sources.positions.error ?? data.assetStatus.positionsError,
          },
        }
      : {}),
    settlement,
    ...(tvlExpired ? { campaign: { ...data.campaign, progressToExpansionPct: null } } : {}),
    sources,
    funding,
    ...(nextDump !== undefined ? { dump: nextDump } : {}),
    market: {
      ...data.market,
      ...(pendleExpired ? {
        ytPriceUsd: null,
        ptPriceUsd: null,
        syPriceUsd: null,
        impliedApyPct: null,
        underlyingApyPct: null,
        liquidityUsd: null,
        volume24hUsd: null,
      } : {}),
      totalTvlUsd,
      ...(!priceOk ? { capPriceUsd: null, capPriceSource: null } : {}),
    },
    position: {
      ...data.position,
      ...(expiredClaims ? { netBurnUsd: null, netPnlUsd: null, roiPct: null, breakevenCapPriceUsd: null } : {}),
      ...(pendleExpired ? {
        currentValueUsd: null,
        expectedYieldUsd: null,
        netBurnUsd: null,
        netPnlUsd: null,
        roiPct: null,
        breakevenCapPriceUsd: null,
        ...(basisNeedsMark ? { basisUsd: null, basisMode: 'none' as const } : {}),
      } : {}),
      ...(!priceOk ? { dailyAccrualUsdNow: null, expectedCapValueUsd: null, netPnlUsd: null, roiPct: null } : {}),
    },
    ...(Array.isArray(data.wallets)
      ? {
          wallets: pendleExpired || !rpcOk
            ? data.wallets.map(w => ({
              ...w,
              ...(pendleExpired ? { currentValueUsd: null, expectedYieldUsd: null } : {}),
              ...(!rpcOk ? { claimedYieldUsd: w.claimedYieldOverrideUsd ?? null, interestPendingBlocks: null, interestFinalizedAt: null } : {}),
            }))
            : data.wallets,
        }
      : {}),
    scenarios: data.scenarios.map(row => ({
      ...row,
      ...(cashExpired || positionsExpired ? { hedgedNetPnlUsd: null } : {}),
      ...(pendleExpired || expiredClaims ? { expectedTotalReturnUsd: null, netPnlUsd: null, roiPct: null, breakevenCapPriceUsd: null, hedgedNetPnlUsd: null } : {}),
      ...(!priceOk ? { expectedCapValueUsd: null, expectedTotalReturnUsd: null, netPnlUsd: null, roiPct: null, hedgedNetPnlUsd: null } : {}),
    })),
    hedge: positionsExpired
      ? {
        ...data.hedge,
        autoShortCap: 0,
        manualShortCap,
        totalHedgedCapComplete: false,
        totalHedgedCap: manualShortCap,
        weightedEntryPriceUsd: null,
        hedgedNotionalUsd: null,
        hedgedUnrealizedPnlUsd: null,
        coverageAccruedPct: null,
        coverageExpectedPct: null,
        netUnhedgedCap: null,
        lockedCapValueUsd: null,
        positions,
      }
      : priceOk
        ? data.hedge
        : {
          ...data.hedge,
          hedgedUnrealizedPnlUsd: hasManual ? null : data.hedge.hedgedUnrealizedPnlUsd,
          lockedCapValueUsd: hasMissingEntry ? null : data.hedge.lockedCapValueUsd,
          positions,
        },
  };
}

export type CapYtHealthTone = 'ok' | 'warn' | 'err' | 'muted';

export interface CapYtHealthItem {
  id: string;
  label: string;
  value: string;
  tone: CapYtHealthTone;
  detail?: string;
}

export interface CapYtHealthSummary {
  okCount: number;
  activeCount: number;
  errorCount: number;
  warnCount: number;
  tone: 'ok' | 'warn' | 'err';
  label: string;
}

/** 汇总顶部数据源健康抽屉与告警页签明细（纯函数，无 DOM 依赖）。 */
export function buildCapYtHealthItems(
  data: Pick<CapYtSnapshotView, 'assetStatus' | 'market' | 'storage'> & {
    sources: Omit<CapYtSnapshotView['sources'], 'morpho' | 'positions' | 'funding' | 'upbit'>
      & Partial<Pick<CapYtSnapshotView['sources'], 'morpho' | 'positions' | 'funding' | 'upbit'>>;
    morpho?: CapYtSnapshotView['morpho'];
    alertsSummary?: CapYtSnapshotView['alertsSummary'];
  },
  sourceNow: number,
): CapYtHealthItem[] {
  const { assetStatus, market, sources, storage, alertsSummary } = data;
  const morpho = data.morpho ?? { marketCount: 0, activeMarketCount: 0, totalSupplyUsd: null, totalBorrowUsd: null, markets: [] };
  const morphoHealth = sources.morpho ?? { ok: false, at: null, error: null };
  const posHealth = sources.positions ?? { ok: false, at: null, error: null };
  const fundingHealth = sources.funding ?? { ok: false, at: null, error: null };
  const upbitHealth = sources.upbit ?? { ok: false, at: null, error: null };
  const toneOf = (h: { ok: boolean; error: string | null }): CapYtHealthTone =>
    h.ok && !h.error ? 'ok' : h.error ? 'err' : 'warn';

  const assetTone: CapYtHealthTone = sources.asset.error
    ? 'err'
    : !assetStatus.enabled || !assetStatus.imported
      ? 'muted'
      : sources.asset.ok
        ? 'ok'
        : 'warn';
  const assetValue = sources.asset.error
    ? sources.asset.error
    : assetStatus.imported
      ? `${assetStatus.evmWalletCount} 个地址`
      : assetStatus.enabled
        ? '未导入'
        : '未启用';

  const posUnconfiguredHealthy = assetStatus.positionsStatus === 'unconfigured'
    && posHealth.ok
    && !posHealth.error
    && !assetStatus.positionsError;
  const posTone: CapYtHealthTone = posUnconfiguredHealthy
    ? 'muted'
    : posHealth.ok && !posHealth.error && assetStatus.positionsStatus === 'ok'
      ? 'ok'
      : (posHealth.error || assetStatus.positionsError || assetStatus.positionsStatus === 'unavailable')
        ? 'err'
        : 'warn';
  const posValue = posUnconfiguredHealthy
    ? '未配置'
    : posTone === 'ok'
      ? `正常 · ${fmtAge(posHealth.at, sourceNow)}`
      : (posHealth.error ?? assetStatus.positionsError ?? '等待同步');

  return [
    { id: 'asset', label: '资产 EVM', value: assetValue, tone: assetTone, detail: sources.asset.error ?? undefined },
    {
      id: 'rpc',
      label: 'ETH RPC',
      value: sources.rpc.ok ? `${sources.rpc.detail ?? '正常'} · ${fmtAge(sources.rpc.at, sourceNow)}` : (sources.rpc.error ?? '等待采样'),
      tone: toneOf(sources.rpc),
      detail: sources.rpc.error ?? undefined,
    },
    {
      id: 'cap',
      label: 'Cap API',
      value: sources.cap.ok ? `正常 · ${fmtAge(sources.cap.at, sourceNow)}` : (sources.cap.error ?? '等待采样'),
      tone: toneOf(sources.cap),
      detail: sources.cap.error ?? undefined,
    },
    {
      id: 'pendle',
      label: 'Pendle',
      value: sources.pendle.ok ? `正常 · ${fmtAge(sources.pendle.at, sourceNow)}` : (sources.pendle.error ?? '等待采样'),
      tone: toneOf(sources.pendle),
      detail: sources.pendle.error ?? undefined,
    },
    {
      id: 'price',
      label: 'CAP 价格',
      value: sources.price.ok ? `${market.capPriceSource ? `${market.capPriceSource} ` : ''}${fmtPriceUsd(market.capPriceUsd)}` : (sources.price.error ?? '等待采样'),
      tone: toneOf(sources.price),
      detail: sources.price.error ?? undefined,
    },
    {
      id: 'funding',
      label: '资金费率',
      value: fundingHealth.ok ? fmtAge(fundingHealth.at, sourceNow) : (fundingHealth.error ?? '等待采样'),
      tone: toneOf(fundingHealth),
      detail: fundingHealth.error ?? undefined,
    },
    {
      id: 'upbit',
      label: 'Upbit 盘口',
      value: upbitHealth.ok
        ? `${upbitHealth.detail ?? '正常'} · ${fmtAge(upbitHealth.at, sourceNow)}`
        : (upbitHealth.error ?? '等待采样'),
      tone: toneOf(upbitHealth),
      detail: upbitHealth.error ?? undefined,
    },
    {
      id: 'positions',
      label: 'Binance 自动持仓',
      value: posValue,
      tone: posTone,
      detail: posHealth.error ?? assetStatus.positionsError ?? undefined,
    },
    {
      id: 'morpho',
      label: 'Morpho',
      value: morphoHealth.ok ? (morphoHealth.detail ?? `${morpho.marketCount} 池`) : (morphoHealth.error ?? '等待采样'),
      tone: toneOf(morphoHealth),
      detail: morphoHealth.error ?? undefined,
    },
    {
      id: 'alerts',
      label: '飞书告警',
      value: alertsSummary?.enabled ? (alertsSummary.scanOk ? `已开启 (${alertsSummary.activeRuleCount} 项)` : '扫描异常') : '未开启',
      tone: alertsSummary?.enabled ? (alertsSummary.scanOk ? 'ok' : 'err') : 'muted',
    },
    {
      id: 'storage',
      label: '本地库',
      value: storage.degraded ? '降级只读' : '正常',
      tone: storage.degraded ? 'err' : 'ok',
      detail: storage.error ?? undefined,
    },
  ];
}

export function summarizeCapYtHealth(
  items: readonly CapYtHealthItem[],
  snapFailed = false,
): CapYtHealthSummary {
  const active = items.filter(item => item.tone !== 'muted');
  const okCount = active.filter(item => item.tone === 'ok').length;
  const errorCount = active.filter(item => item.tone === 'err').length;
  const warnCount = active.filter(item => item.tone === 'warn').length;
  const activeCount = active.length;
  if (snapFailed || errorCount > 0) {
    const errText = errorCount > 0 ? `${errorCount} 项异常` : '刷新异常';
    return { okCount, activeCount, errorCount, warnCount, tone: 'err', label: `数据源 ${okCount}/${activeCount} · ${errText}` };
  }
  if (warnCount > 0) {
    return { okCount, activeCount, errorCount, warnCount, tone: 'warn', label: `数据源 ${okCount}/${activeCount} 同步中` };
  }
  return { okCount, activeCount, errorCount, warnCount, tone: 'ok', label: `数据源 ${okCount}/${activeCount} 正常` };
}

export interface CapYtFundingOiSummary {
  validCount: number;
  totalCount: number;
  expiredCount: number;
  totalOpenInterestUsd: number | null;
}

/** 仅汇总有效未平仓量（保留合法 0），并统计因超过时效或缺独立时间戳被剔除的场所数 (#235)。 */
export function summarizeCapYtFundingOi(
  funding: readonly CapYtFundingVenueView[],
  rawFunding?: readonly CapYtFundingVenueView[],
): CapYtFundingOiSummary {
  let validCount = 0;
  let total = 0;
  let expiredCount = 0;
  const isValidOi = (v: number | null | undefined): v is number =>
    typeof v === 'number' && Number.isFinite(v) && v >= 0;
  for (let i = 0; i < funding.length; i += 1) {
    const row = funding[i]!;
    if (isValidOi(row.openInterestUsd)) {
      validCount += 1;
      total += row.openInterestUsd;
    } else if (rawFunding && isValidOi(rawFunding[i]?.openInterestUsd)) {
      expiredCount += 1;
    }
  }
  return {
    validCount,
    totalCount: funding.length,
    expiredCount,
    totalOpenInterestUsd: validCount > 0 ? Math.round(total * 100) / 100 : null,
  };
}

export interface CapYtHedgeTotalsSummary {
  count: number;
  totalQty: number;
  weightedEntryPriceUsd: number | null;
  totalUnrealizedPnlUsd: number | null;
  pnlComplete: boolean;
}

/** 仅在持仓与本地库均可靠时汇总已对冲空单合计行；存在任一空单缺失浮盈亏时总浮盈亏返回 null（不拼半数合计）。 */
export function summarizeCapYtHedgePositions(
  hedge: Pick<CapYtSnapshotView['hedge'], 'totalHedgedCap' | 'weightedEntryPriceUsd' | 'positions'>,
  positionsOk: boolean,
): CapYtHedgeTotalsSummary | null {
  if (!positionsOk || hedge.positions.length === 0) return null;
  let pnlSum = 0;
  let pnlComplete = true;
  for (const row of hedge.positions) {
    if (typeof row.unrealizedPnlUsd === 'number' && Number.isFinite(row.unrealizedPnlUsd)) {
      pnlSum += row.unrealizedPnlUsd;
    } else {
      pnlComplete = false;
    }
  }
  return {
    count: hedge.positions.length,
    totalQty: hedge.totalHedgedCap,
    weightedEntryPriceUsd: hedge.weightedEntryPriceUsd,
    totalUnrealizedPnlUsd: pnlComplete ? Math.round(pnlSum * 100) / 100 : null,
    pnlComplete,
  };
}

export function parseCapYtHistory(raw: unknown): CapYtHistoryView {
  if (!raw || typeof raw !== 'object') throw new Error('Cap YT 历史数据格式无效');
  const rec = raw as Record<string, unknown>;
  if (rec.exitSamples !== undefined && !Array.isArray(rec.exitSamples)) {
    throw new Error('Cap YT 退出历史序列格式无效');
  }
  if (!Array.isArray(rec.campaignPoints) || !Array.isArray(rec.localSamples) || typeof rec.from !== 'number' || typeof rec.to !== 'number') {
    throw new Error('Cap YT 历史数据缺少序列字段');
  }
  return raw as CapYtHistoryView;
}

const DAY_MS = 86_400_000;

function posNum(v: number | null): number | null {
  return v !== null && Number.isFinite(v) && v > 0 ? v : null;
}

/**
 * YT 线性衰减到到期归零：全网每日衰减价值 = 全网 YT × YT 价格 / 剩余天数；
 * 使用同轮记录的日释放量。老桶无证据时留空，不能按 YT 数量推测历史池。
 */
export function capYtDecayRow(p: CapYtHistoryPoint): CapYtPlotRow {
  const ytTotal = posNum(p.ytTotal);
  const ytPrice = posNum(p.ytPriceUsd);
  const capPrice = posNum(p.capPriceUsd);
  const daysLeft = (CAP_YT_CAMPAIGN.maturityMs - p.at) / DAY_MS;
  let decayUsdPerDay: number | null = null;
  let rewardUsdPerDay: number | null = null;
  if (ytTotal !== null && ytPrice !== null && daysLeft > 0) decayUsdPerDay = ytTotal * ytPrice / daysLeft;
  const daily = posNum(p.dailyEmissionCap ?? null);
  if (daysLeft > 0 && daily !== null && capPrice !== null) rewardUsdPerDay = daily * capPrice;
  return {
    time: p.at,
    ytM: ytTotal !== null ? ytTotal / 1_000_000 : null,
    capM: null,
    holders: p.holders,
    decayPct: decayUsdPerDay !== null && rewardUsdPerDay !== null ? decayUsdPerDay / rewardUsdPerDay * 100 : null,
    decayUsdPerDay,
    rewardUsdPerDay,
  };
}

function sortPointsByAt<T extends { readonly at: number }>(pts: readonly T[]): T[] {
  const valid: T[] = [];
  let monotonic = true;
  for (let i = 0; i < pts.length; i++) {
    const p = pts[i]!;
    if (!Number.isFinite(p.at)) continue;
    if (valid.length > 0 && p.at < valid[valid.length - 1]!.at) monotonic = false;
    valid.push(p);
  }
  return monotonic ? valid : valid.sort((a, b) => a.at - b.at);
}

export function buildCapYtPlotData(history: CapYtHistoryView, tab: CapYtChartTab): CapYtPlotData {
  // 官方序列不含价格，decay 页签改用本模块 5 分钟采样（含 YT / $CAP 价格）；两条路径统一按时间升序排列。
  const rows: CapYtPlotRow[] = tab === 'decay'
    ? sortPointsByAt(history.localSamples).map(capYtDecayRow)
    : sortPointsByAt(history.campaignPoints).map(p => ({
        time: p.at,
        ytM: p.ytTotal !== null && Number.isFinite(p.ytTotal) ? p.ytTotal / 1_000_000 : null,
        capM: p.cumulativeCapAllocated !== null && Number.isFinite(p.cumulativeCapAllocated) ? p.cumulativeCapAllocated / 1_000_000 : null,
        holders: p.holders,
      }));

  const key = tab === 'yt' ? 'ytM' : tab === 'cap' ? 'capM' : 'decayPct';
  let minVal = Number.POSITIVE_INFINITY;
  let maxVal = Number.NEGATIVE_INFINITY;
  let validCount = 0;
  for (let i = 0; i < rows.length; i++) {
    const v = rows[i]![key];
    if (typeof v === 'number' && Number.isFinite(v)) {
      validCount++;
      if (v < minVal) minVal = v;
      if (v > maxVal) maxVal = v;
    }
  }
  if (!rows.length || validCount === 0) {
    return {
      rows: [],
      hoverRows: [],
      xDomain: [history.from, Math.max(history.to, history.from + 3_600_000)],
      yDomain: [0, 1],
      yTicks: [0, 0.5, 1],
      hasData: false,
    };
  }

  const firstAt = rows[0]!.time;
  const lastAt = rows[rows.length - 1]!.time;
  const xMin = firstAt;
  const xMax = lastAt > firstAt ? lastAt : firstAt + 3_600_000;
  const pad = Math.max((maxVal - minVal) * 0.12, maxVal * 0.08, 0.25);
  const axis = niceAxis(Math.max(0, minVal - pad), maxVal + pad, 5);

  return {
    rows,
    hoverRows: rows,
    xDomain: [xMin, xMax],
    yDomain: axis.domain,
    yTicks: axis.ticks,
    hasData: true,
  };
}

export function chartXTick(range: CapYtHistoryRange): (time: number) => string {
  return (time: number) => {
    const d = new Date(time);
    const m = String(d.getMonth() + 1).padStart(2, '0');
    const day = String(d.getDate()).padStart(2, '0');
    if (range === '7d') {
      const hh = String(d.getHours()).padStart(2, '0');
      return `${m}/${day} ${hh}:00`;
    }
    return `${m}/${day}`;
  };
}

export function fmtDateTime(ms: number | null): string {
  if (ms === null || !Number.isFinite(ms)) return '—';
  const d = new Date(ms);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

export function fmtIsoShort(iso: string | null): string {
  if (!iso) return '—';
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return '—';
  return fmtDateTime(ms);
}

export function fmtAge(atMs: number | null, nowMs: number): string {
  if (atMs === null || !Number.isFinite(atMs)) return '未采样';
  const sec = Math.max(0, Math.floor((nowMs - atMs) / 1000));
  if (sec < 60) return `${sec}秒前`;
  if (sec < 3600) return `${Math.floor(sec / 60)}分钟前`;
  return `${Math.floor(sec / 3600)}小时前`;
}

const CAP_MAX_FMTS = new Map<number, Intl.NumberFormat>();
const CAP_FIXED_FMTS = new Map<number, Intl.NumberFormat>();

function getCapMaxFmt(digits: number): Intl.NumberFormat {
  let fmt = CAP_MAX_FMTS.get(digits);
  if (!fmt) {
    fmt = new Intl.NumberFormat('en-US', { minimumFractionDigits: 0, maximumFractionDigits: digits });
    CAP_MAX_FMTS.set(digits, fmt);
  }
  return fmt;
}

function getCapFixedFmt(digits: number): Intl.NumberFormat {
  let fmt = CAP_FIXED_FMTS.get(digits);
  if (!fmt) {
    fmt = new Intl.NumberFormat('en-US', { minimumFractionDigits: digits, maximumFractionDigits: digits });
    CAP_FIXED_FMTS.set(digits, fmt);
  }
  return fmt;
}

export function fmtCompactNum(v: number | null, digits = 2): string {
  if (v === null || !Number.isFinite(v)) return '—';
  const abs = Math.abs(v);
  const sign = v < 0 ? '-' : '';
  if (abs >= 1_000_000) return `${sign}${(abs / 1_000_000).toFixed(digits)}M`;
  if (abs >= 10_000) return `${sign}${(abs / 1_000).toFixed(1)}k`;
  return `${sign}${getCapMaxFmt(digits).format(abs)}`;
}

export function fmtCapQty(v: number | null, digits = 1): string {
  if (v === null || !Number.isFinite(v)) return '—';
  return getCapMaxFmt(digits).format(v);
}

export function fmtUsd(v: number | null, digits = 2): string {
  if (v === null || !Number.isFinite(v)) return '—';
  const sign = v < 0 ? '-' : '';
  return `${sign}$${getCapFixedFmt(digits).format(Math.abs(v))}`;
}

export function fmtSignedUsd(v: number | null, digits = 2): string {
  if (v === null || !Number.isFinite(v)) return '—';
  const sign = v > 0 ? '+' : v < 0 ? '-' : '';
  return `${sign}$${getCapFixedFmt(digits).format(Math.abs(v))}`;
}

export function fmtCompactUsd(v: number | null): string {
  if (v === null || !Number.isFinite(v)) return '—';
  const sign = v < 0 ? '-' : '';
  return `${sign}$${fmtCompactNum(Math.abs(v), 2)}`;
}

export function fmtPriceUsd(v: number | null, digits = 5): string {
  if (v === null || !Number.isFinite(v)) return '—';
  return `$${v.toFixed(digits)}`;
}

export function fmtKrw(v: number | null): string {
  if (v === null || !Number.isFinite(v)) return '—';
  const digits = Math.abs(v) >= 1000 ? 0 : Math.abs(v) >= 100 ? 1 : 2;
  return `${getCapMaxFmt(digits).format(v)} KRW`;
}

export function fmtEth(v: number | null): string {
  if (v === null || !Number.isFinite(v)) return '—';
  if (v === 0) return '0 ETH';
  return `${v.toFixed(4)} ETH`;
}

export function fmtPct(v: number | null, digits = 2): string {
  if (v === null || !Number.isFinite(v)) return '—';
  return `${v.toFixed(digits)}%`;
}

export function fmtSignedPct(v: number | null, digits = 2): string {
  if (v === null || !Number.isFinite(v)) return '—';
  const sign = v > 0 ? '+' : '';
  return `${sign}${v.toFixed(digits)}%`;
}

export function fmtDays(v: number | null): string {
  if (v === null || !Number.isFinite(v)) return '—';
  return `${v.toFixed(1)} 天`;
}

export interface CapYtMaturityProgress {
  startAt: number;
  maturityAt: number;
  totalDays: number;
  elapsedDays: number;
  daysLeft: number;
  remainingMs: number;
  elapsedPct: number;
  remainingPct: number;
  status: 'before_start' | 'active' | 'matured';
  untilStartMs: number;
}

/** 按服务端同步时钟计算 YT 活动起息至到期的时间进度，避免浏览器本地时钟偏差。 */
export function computeCapYtMaturityProgress(
  campaign: Pick<CapYtSnapshotView['campaign'], 'startAt' | 'maturityAt' | 'daysLeft' | 'totalDays'>,
  nowMs: number,
): CapYtMaturityProgress {
  const startAt = Number.isFinite(campaign.startAt) ? campaign.startAt : CAP_YT_CAMPAIGN.startMs;
  const maturityAt = Number.isFinite(campaign.maturityAt) ? campaign.maturityAt : CAP_YT_CAMPAIGN.maturityMs;
  const fallbackDaysLeft = Number.isFinite(campaign.daysLeft) ? Math.max(0, campaign.daysLeft) : 0;
  const now = Number.isFinite(nowMs) ? nowMs : maturityAt - fallbackDaysLeft * DAY_MS;
  const totalMs = maturityAt - startAt;
  const remainingMs = Math.max(0, maturityAt - now);
  const daysLeft = remainingMs / DAY_MS;

  if (totalMs <= 0) {
    const totalDays = Math.max(1, Number.isFinite(campaign.totalDays) && campaign.totalDays > 0 ? campaign.totalDays : 1);
    const matured = now >= maturityAt;
    return {
      startAt,
      maturityAt,
      totalDays,
      elapsedDays: matured ? totalDays : 0,
      daysLeft,
      remainingMs,
      elapsedPct: matured ? 100 : 0,
      remainingPct: matured ? 0 : 100,
      status: matured ? 'matured' : 'before_start',
      untilStartMs: Math.max(0, startAt - now),
    };
  }

  const totalDays = totalMs / DAY_MS;
  if (now < startAt) {
    return {
      startAt,
      maturityAt,
      totalDays,
      elapsedDays: 0,
      daysLeft,
      remainingMs,
      elapsedPct: 0,
      remainingPct: 100,
      status: 'before_start',
      untilStartMs: startAt - now,
    };
  }
  if (now >= maturityAt) {
    return {
      startAt,
      maturityAt,
      totalDays,
      elapsedDays: totalDays,
      daysLeft: 0,
      remainingMs: 0,
      elapsedPct: 100,
      remainingPct: 0,
      status: 'matured',
      untilStartMs: 0,
    };
  }

  const elapsedMs = now - startAt;
  const elapsedPct = Math.max(0, Math.min(100, (elapsedMs / totalMs) * 100));
  return {
    startAt,
    maturityAt,
    totalDays,
    elapsedDays: elapsedMs / DAY_MS,
    daysLeft,
    remainingMs,
    elapsedPct,
    remainingPct: 100 - elapsedPct,
    status: 'active',
    untilStartMs: 0,
  };
}

export function fmtDurationLeft(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return '0 分钟';
  if (ms < 60_000) return '不足 1 分钟';
  const totalMinutes = Math.floor(ms / 60_000);
  const days = Math.floor(totalMinutes / 1440);
  const hours = Math.floor((totalMinutes % 1440) / 60);
  const minutes = totalMinutes % 60;
  if (days >= 1) return hours > 0 ? `${days} 天 ${hours} 小时` : `${days} 天`;
  if (hours >= 1) return minutes > 0 ? `${hours} 小时 ${minutes} 分` : `${hours} 小时`;
  return `${minutes} 分钟`;
}

export function fmtUtcDateShort(ms: number): string {
  if (!Number.isFinite(ms)) return '—';
  const d = new Date(ms);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())} ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())} UTC`;
}

export function fmtWalletTag(name: string, label: string): string {
  return label ? `${name} (…${label})` : name;
}

const ETH_ADDR_RE = /0x[0-9a-fA-F]{40}/;

export function parseCostBasisDraft(raw: string): { ok: true; value: number | null } | { ok: false; error: string } {
  const trimmed = raw.trim();
  if (!trimmed) return { ok: true, value: null };
  const n = Number(trimmed);
  if (!Number.isFinite(n) || n < 0 || n > 1e9) {
    return { ok: false, error: '投入成本须为 0 至 10 亿之间的数字（留空清除）' };
  }
  return { ok: true, value: Math.round(n * 100) / 100 };
}

export interface WalletCostDraft {
  cost?: string;
  claimed?: string;
}

/** 未编辑字段不回传，避免成本单独保存覆盖另一端的补录。 */
export function parseWalletCostDraft(draft: WalletCostDraft) {
  const patch: { costUsd?: number | null; claimedYieldOverrideUsd?: number | null } = {};
  if (draft.cost !== undefined) {
    const cost = parseCostBasisDraft(draft.cost);
    if (!cost.ok) return cost;
    patch.costUsd = cost.value;
  }
  if (draft.claimed !== undefined) {
    const claimed = parseCostBasisDraft(draft.claimed);
    if (!claimed.ok) return { ok: false as const, error: '已领底息须为 0 至 10 亿之间的数字，留空恢复链上回溯' };
    patch.claimedYieldOverrideUsd = claimed.value;
  }
  return { ok: true as const, patch };
}

export interface ManualHedgeDraft {
  id?: string;
  venue: string;
  qty: string;
  entryPriceUsd: string;
  note: string;
}

export const EMPTY_MANUAL_HEDGE_DRAFT: ManualHedgeDraft = {
  venue: 'Binance',
  qty: '',
  entryPriceUsd: '',
  note: '',
};

export function parseManualHedgeDraft(
  draft: ManualHedgeDraft,
): { ok: true; body: { id?: string; venue: string; qty: number; entryPriceUsd: number | null; note: string } } | { ok: false; error: string } {
  const venue = draft.venue.trim();
  if (!venue || venue.length > 40 || ETH_ADDR_RE.test(venue)) {
    return { ok: false, error: '请填写 1–40 字符的交易所名称（不可含以太坊地址）' };
  }
  const qtyNum = Number(draft.qty.trim());
  const roundedQty = Math.round(qtyNum * 10_000) / 10_000;
  if (!draft.qty.trim() || !Number.isFinite(qtyNum) || roundedQty <= 0 || qtyNum > 1e10) {
    return { ok: false, error: '做空 CAP 数量须为大于等于 0.0001 的有限数字' };
  }
  const priceTrim = draft.entryPriceUsd.trim();
  let entryPriceUsd: number | null = null;
  if (priceTrim) {
    const p = Number(priceTrim);
    const roundedPrice = Math.round(p * 1_000_000) / 1_000_000;
    if (!Number.isFinite(p) || roundedPrice <= 0 || p > 1e6) {
      return { ok: false, error: '开仓均价须为大于等于 $0.000001 的数字（或留空）' };
    }
    entryPriceUsd = roundedPrice;
  }
  const note = draft.note.trim();
  if (note.length > 120 || ETH_ADDR_RE.test(note)) {
    return { ok: false, error: '备注最长 120 字符且不可含以太坊地址' };
  }
  return {
    ok: true,
    body: {
      ...(draft.id ? { id: draft.id } : {}),
      venue,
      qty: roundedQty,
      entryPriceUsd,
      note,
    },
  };
}
