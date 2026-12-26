// Cap Pendle YT-stcUSD 独立监控采集调度器（docs/cap-yt.md）：
// - L049 双频轮询（页面 120s 内有查看 30s，无人查看 150s，严格小于 180s 陈旧阈值并扣除本轮耗时，保留各源真实采样时间戳）；
// - L089 写操作（投入成本、手动对冲）立即重建快照，且 rebuildSnapshot 始终现读 SQLite，保证在途旧轮询绝不覆写已提交编辑；
// - L206 使用 anySignal 组合停机信号与请求超时；
// - 完整 42 位以太坊地址仅留存在服务端 pollOnce 局部变量中，绝不写入视图、缓存、SQLite 或错误文本。
import { anySignal } from '../any-signal.mjs';
import { markImmutableView } from '../read-view-server.ts';
import { untilAborted } from '../until-aborted.ts';
import type { AssetEvmWalletsResult } from '../asset/store.ts';
import { pendingCash, type CapCashRead } from './cash.ts';
import type { HubPositions } from '../asset/positions-types.ts';
import type { FeishuCard } from '../service/feishu-card.ts';
import { createCapYtAlertEngine, type CapYtAlertsView } from './alerts.ts';
import { CAP_YT_CAMPAIGN, sanitizeCapYtError } from './contracts.ts';
import { createCapYtClients, type CapAccountApiResult, type CapPerpetualQuoteInput, type CapYtClients } from './clients.ts';
import { createInterestCache } from './interest-cache.ts';
import { InterestUnavailable, type InterestIssue } from './interest.ts';
import {
  buildUpbitMarketView,
  CAP_DUMP_UPBIT_MAX_AGE_MS,
  type CapDumpUpbitMarketInput,
} from './dump-model.ts';
import { sanitizeCapTransferLogs } from './dump-registry.ts';
import { capYtExitWindow, exitAllocationTiming } from './exit.ts';
import {
  buildCapYtSnapshot,
  CAP_YT_FUNDING_MAX_AGE_MS,
  CAP_YT_OI_MAX_AGE_MS,
  CAP_YT_POSITIONS_MAX_AGE_MS,
  CAP_YT_PRICE_MAX_AGE_MS,
  capAccountMatches,
  capYtFreshAt,
  upbitTickersAt,
  readCapHedges,
  type CapYtCampaignInput,
  type CapYtFundingVenueView,
  type CapYtHedgePositionView,
  type CapYtHistoryPoint,
  type CapYtHistoryRange,
  type CapYtHistoryView,
  type CapYtMarketInput,
  type CapYtMorphoMarketInput,
  type CapYtRefreshResult,
  type CapYtSnapshotView,
  type CapYtSourceHealth,
  type CapYtWalletInput,
} from './model.ts';
import { createCapYtStore, type CapYtStore } from './store.ts';

export type { CapYtRefreshResult };

export const CAP_YT_ACTIVE_POLL_MS = 30_000;
export const CAP_YT_IDLE_POLL_MS = 150_000;
export const CAP_YT_ACTIVE_VIEWER_TTL_MS = 120_000;
export const CAP_YT_REFRESH_COOLDOWN_MS = 10_000;
export const CAP_YT_STALE_AFTER_MS = CAP_YT_PRICE_MAX_AGE_MS;
// 读取时按当前时刻重算按时间外推的字段（已累计 $CAP、全网累计已发、剩余池、剩余天数），避免两次采集之间数值冻结。
const CAP_YT_VIEW_REBUILD_MS = 1_000;
const CAP_YT_TIMESERIES_TTL_MS = 5 * 60_000;
const CAP_YT_MORPHO_MIN_INTERVAL_MS = 60_000;

export interface CapYtLoopContext {
  stopped(): boolean;
  pause(ms: number, signal?: AbortSignal): Promise<void>;
}

export interface CapYtFeedOptions {
  dir?: string;
  clients?: CapYtClients;
  store?: CapYtStore;
  readEvmWallets?: () => Promise<AssetEvmWalletsResult>;
  readAssetPositions?: () => Promise<HubPositions & { capCash?: () => CapCashRead }>;
  perpetualQuotes?: () => readonly CapPerpetualQuoteInput[];
  alertRobotName?: string | null;
  alertNotify?: (text: string, card?: FeishuCard) => boolean;
  alertSendTest?: (text: string, card?: FeishuCard) => Promise<void>;
  now?: () => number;
  log?: (line: string) => void;
  activePollMs?: number;
  idlePollMs?: number;
  activeViewerTtlMs?: number;
  refreshCooldownMs?: number;
  staleAfterMs?: number;
  morphoMinIntervalMs?: number;
}

export interface CapYtOverviewStatus {
  stale: boolean;
  storage: { degraded: boolean; error: string | null };
  wallets: readonly { walletId: string }[];
}

export interface CapYtFeed {
  view(options?: { touch?: boolean }): CapYtSnapshotView;
  overviewStatus(): CapYtOverviewStatus;
  history(range: CapYtHistoryRange, signal?: AbortSignal, options?: { noFetch?: boolean }): Promise<CapYtHistoryView>;
  refreshNow(signal?: AbortSignal): Promise<CapYtRefreshResult>;
  pollOnce(signal?: AbortSignal, options?: { forceMorpho?: boolean }): Promise<CapYtSnapshotView>;
  saveCostBasis(walletId: string, costUsd: number | null | undefined, claimedYieldOverrideUsd?: number | null): CapYtSnapshotView;
  saveManualHedge(input: { id?: string; venue: string; qty: number; entryPriceUsd: number | null; note: string }): CapYtSnapshotView;
  deleteManualHedge(id: string): CapYtSnapshotView;
  alertsView(): CapYtAlertsView;
  saveAlerts(body: unknown): CapYtAlertsView;
  testAlert(): Promise<{ ok: true; robot: string; sentAt: number }>;
  loop(context: CapYtLoopContext): Promise<void>;
  shutdown(): void;
  close(): void;
}

interface LastCollectedState {
  collectedAt: number;
  capCash?: () => CapCashRead;
  assetImported: boolean;
  positionsStatus: 'ok' | 'unconfigured' | 'unavailable';
  campaign: CapYtCampaignInput;
  onchainTotalSupply: number | null;
  market: CapYtMarketInput;
  wallets: Omit<CapYtWalletInput, 'costUsd'>[];
  autoHedges: CapYtHedgePositionView[];
  funding: CapYtFundingVenueView[];
  morphoMarkets: CapYtMorphoMarketInput[];
  upbitMarket: CapDumpUpbitMarketInput | null;
  headBlock: number | null;
  sources: CapYtSnapshotView['sources'];
}

function emptyHealth(): CapYtSourceHealth {
  return { ok: false, at: null, error: null };
}

// 失败后只恢复到更新的采样，防止同一份缓存被下一次成功的读取重新标为有效。
function canResume(source: CapYtSourceHealth, at: number): boolean {
  return source.ok || source.at === null || at > source.at;
}

function defaultCampaign(): CapYtCampaignInput {
  return {
    asOf: null,
    startMs: CAP_YT_CAMPAIGN.startMs,
    maturityMs: CAP_YT_CAMPAIGN.maturityMs,
    capTotal: CAP_YT_CAMPAIGN.baseCapPool,
    ytTotal: null,
    holders: null,
    cumulativeCapAllocated: null,
  };
}

function defaultMarket(): CapYtMarketInput {
  return {
    ytPriceUsd: null,
    ptPriceUsd: null,
    syPriceUsd: null,
    impliedApy: null,
    underlyingApy: null,
    liquidityUsd: null,
    volume24hUsd: null,
    totalTvlUsd: null,
    capPriceUsd: null,
    capPriceSource: null,
  };
}

export function createCapYtFeed(options: CapYtFeedOptions = {}): CapYtFeed {
  const now = options.now ?? Date.now;
  const log = options.log;
  const activePollMs = options.activePollMs ?? CAP_YT_ACTIVE_POLL_MS;
  const idlePollMs = options.idlePollMs ?? CAP_YT_IDLE_POLL_MS;
  const activeViewerTtlMs = options.activeViewerTtlMs ?? CAP_YT_ACTIVE_VIEWER_TTL_MS;
  const refreshCooldownMs = options.refreshCooldownMs ?? CAP_YT_REFRESH_COOLDOWN_MS;
  const staleAfterMs = options.staleAfterMs ?? CAP_YT_STALE_AFTER_MS;
  const morphoMinIntervalMs = options.morphoMinIntervalMs ?? CAP_YT_MORPHO_MIN_INTERVAL_MS;

  const store = options.store ?? createCapYtStore({ dir: options.dir, log });
  // 不能让损坏记录或校时产生的未来时间阻止采集，也不能据此判为未扩容。
  function syncExpansion(at: number, observedAt?: number) {
    const saved = store.expansionAt(CAP_YT_CAMPAIGN.startMs, observedAt);
    return saved != null && (saved > at || saved >= CAP_YT_CAMPAIGN.maturityMs) ? undefined : saved;
  }
  let savedExpansionAt = syncExpansion(now());
  let expandedAt = savedExpansionAt ?? null;
  const interestCache = createInterestCache(store);
  const clients = options.clients ?? createCapYtClients({ now, interestCache });
  const assetEnabled = Boolean(options.readEvmWallets);

  const stopController = new AbortController();
  let lastViewerAt = 0;
  let lastManualRefreshAt = 0;
  let lastMorphoAt = 0;
  let inflightPoll: Promise<CapYtSnapshotView> | null = null;
  let inflightForcedMorpho = false;
  let wakeTimer: (() => void) | null = null;

  function wake(): void {
    const fn = wakeTimer;
    wakeTimer = null;
    fn?.();
  }

  const alerts = createCapYtAlertEngine({
    store,
    robotName: options.alertRobotName ?? null,
    notify: options.alertNotify,
    sendTest: options.alertSendTest,
    now,
    log,
    onEnabledChange(enabled) {
      if (enabled) wake();
    },
  });

  let collected: LastCollectedState = {
    collectedAt: now(),
    assetImported: false,
    positionsStatus: assetEnabled ? 'unconfigured' : 'unavailable',
    campaign: defaultCampaign(),
    onchainTotalSupply: null,
    market: defaultMarket(),
    wallets: [],
    autoHedges: [],
    funding: [],
    morphoMarkets: [],
    upbitMarket: null,
    headBlock: null,
    sources: {
      rpc: emptyHealth(),
      cap: emptyHealth(),
      pendle: emptyHealth(),
      price: emptyHealth(),
      funding: emptyHealth(),
      positions: emptyHealth(),
      asset: emptyHealth(),
      morpho: emptyHealth(),
      upbit: emptyHealth(),
    },
  };

  const timeseriesCache = new Map<CapYtHistoryRange, { fetchedAt: number; points: CapYtHistoryPoint[] }>();
  const timeseriesInflight = new Map<CapYtHistoryRange, Promise<CapYtHistoryPoint[]>>();
  // 按场所跟踪未平仓量采样状态：失败或过期后仅接受更晚的 openInterestAt 恢复，防止重放旧缓存或价格刷新续期 (#235)。
  const oiTrackByVenue = new Map<string, { ok: boolean; at: number | null }>();

  function cashRead() {
    try { return collected.capCash?.(); } catch { return pendingCash('等待账户重新核对'); }
  }
  function rebuildSnapshot(snapshotAt: number): CapYtSnapshotView {
    const costMap = store.listCostBasis();
    const manualHedges = store.listManualHedges();
    const wallets: CapYtWalletInput[] = collected.wallets.map(w => ({
      ...w,
      costUsd: costMap?.get(w.walletId)?.costUsd ?? null,
      claimedYieldOverrideUsd: costMap?.get(w.walletId)?.claimedYieldOverrideUsd ?? null,
    }));
    const priceMaxAge = Math.min(staleAfterMs, CAP_YT_PRICE_MAX_AGE_MS);
    const upbitMaxAge = Math.min(staleAfterMs, CAP_DUMP_UPBIT_MAX_AGE_MS);
    const priceFresh = collected.sources.price.ok && capYtFreshAt(collected.sources.price.at, snapshotAt, priceMaxAge);
    const upbitSrc = collected.sources.upbit;
    const upbitFresh = Boolean(upbitSrc?.ok && capYtFreshAt(upbitSrc.at, snapshotAt, upbitMaxAge));
    const bybitQuote = collected.funding.find(f =>
      f.venue.trim().toLowerCase() === 'bybit'
      && f.markPriceUsd !== null
      && f.markPriceUsd > 0
      && capYtFreshAt(f.updatedAt, snapshotAt, priceMaxAge),
    );
    const refPriceUsd = bybitQuote?.markPriceUsd ?? (priceFresh ? collected.market.capPriceUsd : null);
    const refPriceSource = bybitQuote
      ? `${bybitQuote.venue}${bybitQuote.source === 'platform' ? ' (平台行情)' : ' 公开'}`
      : (priceFresh ? collected.market.capPriceSource : null);
    const refPriceFresh = bybitQuote !== undefined || priceFresh;
    const upbitView = buildUpbitMarketView({
      raw: collected.upbitMarket,
      upbitOk: upbitFresh,
      refPriceUsd,
      refPriceSource,
      refPriceFresh,
    });
    const dumpView = alerts.buildDumpView({
      upbit: upbitTickersAt(upbitView, snapshotAt, staleAfterMs),
      headBlock: collected.headBlock,
      refPriceUsd,
      priceOk: refPriceFresh,
    });
    const expansionUnavailable = expandedAt === null ? savedExpansionAt === undefined : expandedAt > snapshotAt;
    const snapshot = buildCapYtSnapshot({
      now: snapshotAt,
      staleAfterMs,
      assetEnabled,
      assetImported: collected.assetImported,
      positionsStatus: collected.positionsStatus,
      positionsError: collected.sources.positions.error,
      campaign: collected.campaign,
      expandedAt,
      expansionUnavailable,
      onchainTotalSupply: collected.onchainTotalSupply,
      market: collected.market,
      wallets,
      autoHedges: collected.autoHedges,
      capCash: cashRead(),
      manualHedges: manualHedges ?? [],
      funding: collected.funding,
      morphoMarkets: collected.morphoMarkets,
      alertsSummary: alerts.summary(),
      dump: dumpView,
      sources: collected.sources,
      storage: costMap === null ? { degraded: true, error: '读取成本与底息失败，等待本地库恢复' }
        : manualHedges === null ? { degraded: true, error: '读取手动对冲失败，等待本地库恢复' }
        : expansionUnavailable || savedExpansionAt === undefined ? { degraded: false, error: expansionUnavailable
          ? '扩容记录读取失败，暂停奖励预测，等待重试' : '扩容时间保存失败，暂按本次观测估算，等待重试' }
        : store.status(),
    });
    snapshot.saleReference = store.saleReference(snapshotAt);
    return markImmutableView(snapshot);
  }

  function snapshotStaticValidUntil(at: number): number | null {
    // 当活动外推生效（cap 源在线且在活动期内有有效发行量）时按 1s 粒度外推累计 $CAP，不冻结；
    // 其余空闲/未采集/活动外时段，精确计算最早陈旧边界，使连续 GET 稳定命中 ReadViewCache 204。
    const { cap } = collected.sources;
    const { campaign } = collected;
    const capFresh = cap.ok && cap.at !== null && at >= cap.at - 5_000 && at - cap.at <= staleAfterMs;
    if (
      capFresh
      && campaign.ytTotal !== null
      && campaign.ytTotal > 0
      && at >= campaign.startMs
      && at < campaign.maturityMs
    ) {
      return null;
    }
    let until = Infinity;
    const bound = (edge: number) => { if (edge >= at && edge < until) until = edge; };
    const boundFresh = (ts: number | null | undefined, maxAge: number) => {
      if (ts === null || ts === undefined) return;
      if (ts > at) {
        bound(ts - 1);
        if (ts > at + 5_000) bound(ts - 5_001);
      } else if (at - ts <= maxAge) {
        bound(ts + maxAge);
      }
    };
    if (at < campaign.startMs) bound(campaign.startMs - 1);
    boundFresh(collected.market.totalTvlAt, staleAfterMs);
    const priceMaxAge = Math.min(staleAfterMs, CAP_YT_PRICE_MAX_AGE_MS);
    const sourceBounds: readonly (readonly [typeof collected.sources.cap, number])[] = [
      [collected.sources.cap, staleAfterMs],
      [collected.sources.rpc, staleAfterMs],
      [collected.sources.pendle, staleAfterMs],
      [collected.sources.asset, staleAfterMs],
      [collected.sources.price, priceMaxAge],
      [collected.sources.funding, CAP_YT_FUNDING_MAX_AGE_MS],
      [collected.sources.positions, Math.min(staleAfterMs, CAP_YT_POSITIONS_MAX_AGE_MS)],
      [collected.sources.morpho, staleAfterMs],
      ...(collected.sources.upbit ? [[collected.sources.upbit, Math.min(staleAfterMs, CAP_DUMP_UPBIT_MAX_AGE_MS)] as const] : []),
    ];
    for (const [src, maxAge] of sourceBounds) {
      if (src.ok && src.at !== null) {
        boundFresh(src.at, maxAge);
      }
    }
    const upbitAge = Math.min(staleAfterMs, CAP_DUMP_UPBIT_MAX_AGE_MS);
    boundFresh(collected.upbitMarket?.tickerAt, upbitAge);
    boundFresh(collected.upbitMarket?.fxAt, upbitAge);
    for (const f of collected.funding) {
      boundFresh(f.updatedAt, priceMaxAge);
      const rateAt = f.fundingAt === undefined ? f.updatedAt : f.fundingAt;
      boundFresh(rateAt, CAP_YT_FUNDING_MAX_AGE_MS);
      boundFresh(f.openInterestAt, CAP_YT_OI_MAX_AGE_MS);
    }
    return until;
  }

  let cachedSnapshot: CapYtSnapshotView = rebuildSnapshot(collected.collectedAt);
  let cachedSnapshotEvalAt = collected.collectedAt;
  let cachedSnapshotValidUntil: number | null = snapshotStaticValidUntil(collected.collectedAt);

  function commitSnapshot(snapshotAt: number): CapYtSnapshotView {
    cachedSnapshot = rebuildSnapshot(snapshotAt);
    cachedSnapshotEvalAt = snapshotAt;
    cachedSnapshotValidUntil = snapshotStaticValidUntil(snapshotAt);
    return cachedSnapshot;
  }

  function isActive(): boolean {
    return lastViewerAt > 0 && now() - lastViewerAt <= activeViewerTtlMs;
  }

  function overlayOnchainCore(
    existing: readonly CapYtMorphoMarketInput[],
    onchainCore: CapYtMorphoMarketInput | null,
  ): CapYtMorphoMarketInput[] {
    if (!onchainCore) return [...existing];
    const idLower = onchainCore.marketId.toLowerCase();
    let matched = false;
    const next = existing.map(m => {
      if (m.marketId.toLowerCase() !== idLower) return m;
      matched = true;
      return {
        ...m,
        isCore: true,
        source: (m.source === 'onchain' ? 'onchain' : 'onchain_rest') as CapYtMorphoMarketInput['source'],
        supplyAssets: onchainCore.supplyAssets ?? m.supplyAssets,
        borrowAssets: onchainCore.borrowAssets ?? m.borrowAssets,
        liquidityAssets: onchainCore.liquidityAssets ?? m.liquidityAssets,
        supplyUsd: onchainCore.supplyUsd ?? m.supplyUsd,
        borrowUsd: onchainCore.borrowUsd ?? m.borrowUsd,
        liquidityUsd: onchainCore.liquidityUsd ?? m.liquidityUsd,
        utilization: onchainCore.utilization ?? m.utilization,
        borrowApy: onchainCore.borrowApy ?? m.borrowApy,
        supplyApy: onchainCore.supplyApy ?? m.supplyApy,
      };
    });
    if (!matched) next.unshift({ ...onchainCore, marketId: idLower, isCore: true });
    return next;
  }

  async function runPoll(forceMorpho = false): Promise<CapYtSnapshotView> {
    const startedAt = now();
    // 链头失效时没有扫描范围可提供 epoch，轮询期间重设过告警就丢弃旧轮的 PT / Morpho CreateMarket 结果。
    const ptPoll = alerts.needsPtScan() ? alerts.view() : null;
    const ptPollCurrent = () => ptPoll !== null && ptPoll.revision === alerts.view().revision;
    const mcPoll = alerts.needsMorphoCreateScan() ? alerts.view() : null;
    const mcPollCurrent = () => mcPoll !== null && mcPoll.revision === alerts.view().revision;
    // 上游拉取仅绑定停机信号与轮询超时，绝不绑定单个 HTTP 请求 signal，避免单客户端断连毒化共享状态与 RPC 冷却。
    const pollSignal = anySignal([stopController.signal], 25_000);

    // 1. 先读资产模块中的 EVM 钱包列表（仅留在服务端局部变量）和已连接交易所的 CAP 空单持仓
    let assetImported = collected.assetImported;
    let walletsLoaded = false;
    let evmWallets: AssetEvmWalletsResult['wallets'] = [];
    let assetHealth: CapYtSourceHealth;
    let positionsStatus: LastCollectedState['positionsStatus'] = 'unavailable';
    let positionsHealth: CapYtSourceHealth = { ok: false, at: collected.sources.positions.at, error: '自动持仓不可用' };
    let autoHedges: CapYtHedgePositionView[] = collected.autoHedges;
    let capCash: (() => CapCashRead) | undefined = options.readAssetPositions
      ? () => pendingCash('等待 Binance 仓位与流水更新') : undefined;

    if (options.readEvmWallets) {
      const [walletsRes, posRes] = await Promise.allSettled([
        options.readEvmWallets(),
        options.readAssetPositions ? options.readAssetPositions() : Promise.resolve(null),
      ]);
      if (walletsRes.status === 'fulfilled') {
        walletsLoaded = true;
        assetImported = walletsRes.value.imported;
        evmWallets = walletsRes.value.wallets;
        assetHealth = {
          ok: true,
          at: startedAt,
          error: null,
          detail: assetImported ? `${evmWallets.length} 个 EVM 地址` : '资产账本未导入',
        };
      } else {
        assetHealth = {
          ok: false,
          at: collected.sources.asset.at,
          error: sanitizeCapYtError(walletsRes.reason, '读取资产 EVM 地址失败'),
        };
      }
      if (posRes.status === 'fulfilled' && posRes.value) {
        capCash = posRes.value.capCash;
        const read = readCapHedges(posRes.value, now());
        autoHedges = read.hedges;
        if (read.error) {
          positionsHealth.error = read.error;
        } else if (read.configured && !canResume(collected.sources.positions, read.at)) {
          positionsHealth.error = '等待新的自动持仓快照';
        } else {
          positionsStatus = read.configured ? 'ok' : 'unconfigured';
          positionsHealth = { ok: true, at: read.configured ? read.at : startedAt, error: null };
        }
      } else if (posRes.status === 'rejected') {
        positionsHealth.error = sanitizeCapYtError(posRes.reason, '读取资产持仓失败');
      }
    } else {
      assetHealth = { ok: true, at: startedAt, error: null, detail: '未启用资产模块' };
      autoHedges = [];
    }

    const validAddresses = evmWallets
      .map(w => w.address)
      .filter((a): a is string => typeof a === 'string' && /^0x[0-9a-f]{40}$/.test(a));

    const platformQuotes = options.perpetualQuotes ? options.perpetualQuotes() : [];

    // 2. 并发拉取：以太坊 Multicall3、Cap 活动、各钱包 Cap 奖励、Pendle V2 市场、$CAP 价格与资金费率、Upbit 盘口
    const campaignRequest = clients.fetchCapCampaign(pollSignal).then(
      value => ({ ok: true as const, value }),
      error => ({ ok: false as const, error }),
    );
    const eligibility = campaignRequest.then(res => Date.parse((res.ok ? res.value.asOf : collected.campaign.asOf) ?? ''));
    const [rpcRes, capRes, pendleRes, tvlRes, priceRes, upbitRes, accountResults] = await Promise.all([
      clients.fetchOnchainYt(validAddresses, pollSignal, eligibility).then(
        value => ({ ok: true as const, value, receivedAt: now() }),
        error => ({ ok: false as const, error }),
      ),
      campaignRequest,
      clients.fetchPendleMarket(pollSignal).then(
        value => ({ ok: true as const, value }),
        error => ({ ok: false as const, error }),
      ),
      clients.fetchPendleTvl?.(pollSignal).then(
        value => ({ value, observedAt: now() }), () => ({ value: null, observedAt: now() }),
      ),
      clients.fetchCapPriceAndFunding(platformQuotes, pollSignal).then(
        value => ({ ok: true as const, value }),
        error => ({ ok: false as const, error }),
      ),
      clients.fetchUpbitCapMarket
        ? clients.fetchUpbitCapMarket(pollSignal).then(
            value => ({ ok: true as const, value }),
            error => ({ ok: false as const, error }),
          )
        : Promise.resolve(null),
      Promise.all(
        evmWallets.map(async w => {
          if (w.unreadable || !w.address) {
            return { ok: false as const, error: '地址解密失败，请在资产页重新保存' };
          }
          try {
            const value = await clients.fetchCapAccount(w.address, pollSignal);
            const campaign = await campaignRequest;
            if (campaign.ok && !pollSignal.aborted) {
              const epoch = Date.parse(campaign.value.asOf ?? '');
              const accountEpoch = Date.parse(value.asOf ?? '');
              const total = campaign.value.ytTotal;
              // 账户落后时复查，包括零仓。全网落后时保留较新账户和错期警示，不能按旧整点回退。
              if (Number.isFinite(epoch) && epoch <= now() && total !== null
                && (!Number.isFinite(accountEpoch) || accountEpoch <= epoch)
                && !capAccountMatches(epoch, total, value.asOf, value.ytTotal)) {
                const retry = await clients.fetchCapAccount(w.address, pollSignal, epoch).catch(() => null);
                if (retry && retry.ytTotal !== null && capAccountMatches(epoch, total, retry.asOf, retry.ytTotal)) {
                  return { ok: true as const, value: retry };
                }
              }
            }
            return { ok: true as const, value };
          } catch (error) {
            return { ok: false as const, error: sanitizeCapYtError(error, 'Cap 账户奖励读取失败') };
          }
        }),
      ),
    ]);

    if (stopController.signal.aborted) {
      return cachedSnapshot;
    }

    const blockAt = rpcRes.ok ? rpcRes.value.blockTimestamp : null;
    const epoch = await eligibility;
    const readAt = now();
    const badBlock = blockAt != null && (!Number.isSafeInteger(blockAt) || blockAt > readAt
      || readAt - blockAt > staleAfterMs || blockAt < epoch);
    const nextRpcHealth: CapYtSourceHealth = rpcRes.ok
      ? { ok: !badBlock, at: blockAt ?? startedAt, error: badBlock ? '链上余额区块时间异常、过旧或早于资格快照' : null, detail: rpcRes.value.endpointLabel }
      : { ok: false, at: collected.sources.rpc.at, error: sanitizeCapYtError(rpcRes.error, '以太坊 RPC 失败') };

    const nextCapHealth: CapYtSourceHealth = capRes.ok
      ? { ok: true, at: startedAt, error: null, detail: capRes.value.asOf ?? undefined }
      : { ok: false, at: collected.sources.cap.at, error: sanitizeCapYtError(capRes.error, 'Cap API 失败') };

    const nextPendleHealth: CapYtSourceHealth = pendleRes.ok
      ? { ok: true, at: startedAt, error: null }
      : { ok: false, at: collected.sources.pendle.at, error: sanitizeCapYtError(pendleRes.error, 'Pendle API 失败') };

    const prevUpbitHealth = collected.sources.upbit ?? emptyHealth();
    let nextUpbitMarket = collected.upbitMarket;
    let nextUpbitHealth: CapYtSourceHealth = prevUpbitHealth;
    if (upbitRes) {
      if (upbitRes.ok) {
        const { fetchedAt, exchangeTimestamp } = upbitRes.value;
        const sampleAt = exchangeTimestamp === null ? null : Math.min(fetchedAt, exchangeTimestamp);
        const maxAge = Math.min(staleAfterMs, CAP_DUMP_UPBIT_MAX_AGE_MS);
        const previousBook = collected.upbitMarket?.exchangeTimestamp;
        const invalid = !Number.isSafeInteger(exchangeTimestamp) || exchangeTimestamp === null || exchangeTimestamp <= 0
          || exchangeTimestamp > readAt + 5_000 || !Number.isSafeInteger(fetchedAt) || fetchedAt > readAt || fetchedAt <= 0;
        const replay = previousBook != null && exchangeTimestamp !== null
          && (exchangeTimestamp < previousBook || (!prevUpbitHealth.ok && exchangeTimestamp === previousBook));
        if (!invalid && !replay && capYtFreshAt(sampleAt, readAt, maxAge) && canResume(prevUpbitHealth, sampleAt)) {
          nextUpbitMarket = upbitRes.value;
          nextUpbitHealth = {
            ok: true,
            at: sampleAt,
            error: null,
            detail: `${upbitRes.value.levels} 档${upbitRes.value.usedFallbackBook ? ' (默认盘口)' : ''}`,
          };
        } else {
          const error = invalid || sampleAt === null ? 'Upbit 盘口时间缺失或异常'
            : readAt - sampleAt > maxAge ? `Upbit 盘口已过期（${Math.floor((readAt - sampleAt) / 1000)} 秒前）`
            : 'Upbit 盘口时间未推进，等待新盘口';
          nextUpbitHealth = { ok: false, at: prevUpbitHealth.at, error };
        }
      } else {
        nextUpbitHealth = {
          ok: false,
          at: prevUpbitHealth.at,
          error: sanitizeCapYtError(upbitRes.error, 'Upbit 行情失败'),
        };
      }
    }

    const quote = priceRes.ok ? priceRes.value : null;
    const price = quote?.capPriceUsd ?? null;
    const priceAt = quote?.capPriceAt === undefined
      ? quote?.funding.find(row => row.venue === quote.capPriceSource && row.markPriceUsd === price)?.updatedAt
      : quote.capPriceAt;
    const readError = priceRes.ok ? null : sanitizeCapYtError(priceRes.error, 'CAP 行情读取失败');
    const validPrice = price !== null && Number.isFinite(price) && price > 0
      && capYtFreshAt(priceAt, readAt, Math.min(staleAfterMs, CAP_YT_PRICE_MAX_AGE_MS))
      && canResume(collected.sources.price, priceAt);
    const nextPriceHealth: CapYtSourceHealth = validPrice
      ? { ok: true, at: priceAt, error: null, detail: quote?.capPriceSource ?? undefined }
      : { ok: false, at: collected.sources.price.at, error: readError ?? (price === null ? '未获取到 CAP 价格' : '等待新的有效 CAP 价格') };
    const rawFunding = quote?.funding ?? [];
    const seenOiVenues = new Set<string>();
    const nextFunding: CapYtFundingVenueView[] = rawFunding.map(row => {
      const key = `${(row.venue ?? '').trim().toLowerCase()}|${(row.symbol ?? '').trim().toUpperCase()}`;
      seenOiVenues.add(key);
      const prev = oiTrackByVenue.get(key);
      const prevFresh = prev !== undefined && prev.ok && capYtFreshAt(prev.at, readAt, CAP_YT_OI_MAX_AGE_MS);
      const hasValidOi = typeof row.openInterestUsd === 'number' && Number.isFinite(row.openInterestUsd) && row.openInterestUsd >= 0;
      const oiAt = row.openInterestAt;
      const oiFresh = hasValidOi && capYtFreshAt(oiAt, readAt, CAP_YT_OI_MAX_AGE_MS);
      const oiCanResume = !prev || prevFresh || prev.at === null || (typeof oiAt === 'number' && Number.isFinite(oiAt) && oiAt > prev.at);
      if (oiFresh && oiCanResume) {
        oiTrackByVenue.set(key, { ok: true, at: oiAt });
        return { ...row, openInterestAt: oiAt };
      }
      const retainedAt = prev?.at ?? (typeof oiAt === 'number' && Number.isFinite(oiAt) ? oiAt : null);
      oiTrackByVenue.set(key, { ok: false, at: retainedAt });
      return { ...row, openInterestUsd: null, openInterestAt: retainedAt };
    });
    for (const [key, prev] of oiTrackByVenue.entries()) {
      if (!seenOiVenues.has(key) && prev.ok) {
        oiTrackByVenue.set(key, { ok: false, at: prev.at });
      }
    }
    let fundingAt: number | null = null;
    for (const row of nextFunding) {
      const at = row.fundingAt === undefined ? row.updatedAt : row.fundingAt;
      if (Number.isFinite(row.fundingRatePeriod) && capYtFreshAt(at, readAt, CAP_YT_FUNDING_MAX_AGE_MS)) {
        fundingAt = Math.max(fundingAt ?? 0, at);
      }
    }
    const nextFundingHealth: CapYtSourceHealth = fundingAt !== null
      ? { ok: true, at: fundingAt, error: null }
      : { ok: false, at: collected.sources.funding.at, error: readError ?? '未获取到有效资金费率' };

    const nextCampaign = capRes.ok ? capRes.value : collected.campaign;
    const nextOnchainSupply = rpcRes.ok ? rpcRes.value.totalSupply : collected.onchainTotalSupply;
    const nextMarket: CapYtMarketInput = {
      ...(pendleRes.ok ? pendleRes.value : {
        ytPriceUsd: collected.market.ytPriceUsd,
        ptPriceUsd: collected.market.ptPriceUsd,
        syPriceUsd: collected.market.syPriceUsd,
        impliedApy: collected.market.impliedApy,
        underlyingApy: collected.market.underlyingApy,
        liquidityUsd: collected.market.liquidityUsd,
        volume24hUsd: collected.market.volume24hUsd,
      }),
      totalTvlUsd: tvlRes ? tvlRes.value : pendleRes.ok ? pendleRes.value.totalTvlUsd : null,
      totalTvlAt: capYtFreshAt(startedAt, readAt, staleAfterMs) ? tvlRes?.observedAt ?? startedAt : null,
      capPriceUsd: validPrice ? price : null,
      capPriceSource: validPrice ? quote?.capPriceSource ?? null : null,
    };

    const prevWalletMap = new Map(collected.wallets.map(w => [w.walletId, w]));
    const nextWallets: Omit<CapYtWalletInput, 'costUsd'>[] = walletsLoaded
      ? evmWallets.map((w, idx) => {
          const prev = prevWalletMap.get(w.id);
          const acct = accountResults[idx];
          const onchainYt = w.address && rpcRes.ok
            ? (rpcRes.value.balances.get(w.address) ?? null)
            : (prev?.onchainYt ?? null);
          const acctVal: CapAccountApiResult | null = acct && acct.ok ? acct.value : null;
          const errText = w.unreadable
            ? '地址无法解密，请在资产页删除后重新添加'
            : acct && !acct.ok
              ? acct.error
              : null;
          return {
            walletId: w.id,
            name: w.name,
            label: w.label,
            unreadable: w.unreadable,
            onchainYt,
            eligibleYt: acctVal ? acctVal.ytBalance : (prev?.eligibleYt ?? null),
            accruedCap: acctVal ? acctVal.cumulativeCapAllocated : (prev?.accruedCap ?? null),
            allocatedShare: acctVal ? acctVal.allocatedShare : (prev?.allocatedShare ?? null),
            asOf: acctVal ? acctVal.asOf : (prev?.asOf ?? null),
            accountReadAt: acctVal ? startedAt : (prev?.accountReadAt ?? null),
            accountYtTotal: acctVal ? acctVal.ytTotal : (prev?.accountYtTotal ?? null),
            error: errText,
          };
        })
      : collected.wallets;

    // 3. 并发执行 Morpho 市场发现（60s 节流）与按需增量链上日志扫描（PT 大额买入、Morpho 建池）
    const currentBlock = rpcRes.ok && typeof rpcRes.value.blockNumber === 'number' && rpcRes.value.blockNumber > 0
      ? rpcRes.value.blockNumber
      : null;
    const onchainMorphoCore = rpcRes.ok && !badBlock ? (rpcRes.value.morphoCore ?? null) : null;
    const shouldFetchMorpho = Boolean(clients.fetchMorphoMarkets)
      && (forceMorpho || lastMorphoAt === 0 || startedAt - lastMorphoAt >= morphoMinIntervalMs);
    // PT 日志只要求链头有效且新鲜，与钱包余额所需的 Cap 资格快照时间无关。
    const ptHeadMaxAgeMs = Math.min(staleAfterMs, CAP_YT_STALE_AFTER_MS);
    const ptHeadOk = rpcRes.ok && currentBlock !== null && Number.isSafeInteger(currentBlock)
      && currentBlock >= (ptPoll?.scan.ptLastScannedBlock ?? 0) && Number.isSafeInteger(blockAt)
      && capYtFreshAt(blockAt, rpcRes.receivedAt, ptHeadMaxAgeMs) && capYtFreshAt(blockAt, readAt, ptHeadMaxAgeMs);
    const ptRange = ptHeadOk && clients.fetchPtTransfers && ptPollCurrent()
      ? alerts.nextPtScanRange(currentBlock, readAt)
      : null;
    const mcBlockTimeInvalid = rpcRes.ok && blockAt != null && (
      !Number.isSafeInteger(blockAt)
      || !capYtFreshAt(blockAt, rpcRes.receivedAt, ptHeadMaxAgeMs)
      || !capYtFreshAt(blockAt, readAt, ptHeadMaxAgeMs)
    );
    const mcHeadOk = rpcRes.ok && currentBlock !== null && Number.isSafeInteger(currentBlock)
      && currentBlock >= (mcPoll?.scan.morphoCreateLastScannedBlock ?? 0)
      && !mcBlockTimeInvalid;
    const mcRange = mcHeadOk && clients.fetchMorphoCreateMarkets && mcPollCurrent()
      ? alerts.nextMorphoCreateScanRange(currentBlock, readAt)
      : null;
    const capDumpActiveViewer = isActive();
    const capDumpHeadOk = rpcRes.ok && currentBlock !== null && Number.isSafeInteger(currentBlock)
      && !mcBlockTimeInvalid;
    const capDumpRange = capDumpHeadOk && clients.fetchCapTransfers
      ? alerts.nextCapDumpScanRange(currentBlock, readAt, capDumpActiveViewer)
      : null;

    // 补录是累计替代值。跳过已补录地址，单个钱包缺历史汇率时仍能通过补录恢复整组核算。
    const bases = store.listCostBasis();
    const interestAddresses = evmWallets.flatMap(w =>
      w.address && !w.unreadable && bases?.get(w.id)?.claimedYieldOverrideUsd == null ? [w.address] : []);
    const readInterest = async () => {
      if (!clients.fetchInterest || !bases || !interestAddresses.length) return { interest: null, interestIssue: null };
      if (badBlock || !rpcRes.ok || !rpcRes.value.blockHash || currentBlock === null || !capYtFreshAt(blockAt, readAt, staleAfterMs)) {
        return { interest: null, interestIssue: '余额区块待核' as const };
      }
      try {
        const interest = await clients.fetchInterest(interestAddresses, currentBlock, blockAt, rpcRes.value.blockHash, pollSignal);
        return { interest, interestIssue: null };
      } catch (error) {
        const interestIssue: InterestIssue = error instanceof InterestUnavailable ? error.issue : '回溯节点不可用';
        return { interest: null, interestIssue };
      }
    };
    const [morphoRes, ptScanRes, mcScanRes, capScanRes, { interest, interestIssue }] = await Promise.all([
      shouldFetchMorpho && clients.fetchMorphoMarkets
        ? clients.fetchMorphoMarkets(onchainMorphoCore, pollSignal).then(
            value => ({ ok: true as const, value }),
            error => ({ ok: false as const, error }),
          )
        : Promise.resolve(null),
      ptRange && clients.fetchPtTransfers
        ? clients.fetchPtTransfers(ptRange.fromBlock, ptRange.toBlock, pollSignal).then(
            value => ({ ok: true as const, value }),
            error => ({ ok: false as const, error }),
          )
        : Promise.resolve(null),
      mcRange && clients.fetchMorphoCreateMarkets
        ? clients.fetchMorphoCreateMarkets(mcRange.fromBlock, mcRange.toBlock, pollSignal).then(
            value => ({ ok: true as const, value }),
            error => ({ ok: false as const, error }),
          )
        : Promise.resolve(null),
      capDumpRange && clients.fetchCapTransfers
        ? clients.fetchCapTransfers(capDumpRange.fromBlock, capDumpRange.toBlock, pollSignal).then(
            value => ({ ok: true as const, value }),
            error => ({ ok: false as const, error }),
          )
        : Promise.resolve(null),
      readInterest(),
    ]);

    if (stopController.signal.aborted) {
      return cachedSnapshot;
    }

    let nextMorphoMarkets: CapYtMorphoMarketInput[] = overlayOnchainCore(collected.morphoMarkets, onchainMorphoCore);
    let morphoDiscoveryComplete = false;
    let nextMorphoHealth: CapYtSourceHealth = collected.sources.morpho;
    const morphoCoreAt = blockAt ?? startedAt;
    if (morphoRes) {
      if (morphoRes.ok) {
        if (morphoRes.value.discoveryComplete) {
          lastMorphoAt = startedAt;
          morphoDiscoveryComplete = true;
          nextMorphoMarkets = morphoRes.value.markets;
          nextMorphoHealth = {
            ok: morphoRes.value.ok,
            at: morphoRes.value.ok ? startedAt : collected.sources.morpho.at,
            error: morphoRes.value.error,
            detail: morphoRes.value.detail,
          };
        } else {
          // Morpho API 降级或冷却时保留已发现的多池列表并用最新链上核心池覆盖，绝不以单池覆写多池，同时保留降级错误。
          const hasFreshCore = onchainMorphoCore !== null;
          nextMorphoHealth = {
            ok: hasFreshCore,
            at: hasFreshCore ? morphoCoreAt : collected.sources.morpho.at,
            error: morphoRes.value.error ?? 'Morpho REST API 读取失败',
            detail: hasFreshCore ? `链上核心池（${nextMorphoMarkets.length} 池，Morpho API 降级）` : morphoRes.value.detail,
          };
        }
      } else {
        const hasFreshCore = onchainMorphoCore !== null;
        nextMorphoHealth = {
          ok: hasFreshCore,
          at: hasFreshCore ? morphoCoreAt : collected.sources.morpho.at,
          error: sanitizeCapYtError(morphoRes.error, 'Morpho 市场读取失败'),
          detail: hasFreshCore ? `链上核心池（${nextMorphoMarkets.length} 池，Morpho API 降级）` : undefined,
        };
      }
    } else if (onchainMorphoCore) {
      nextMorphoHealth = {
        ok: true,
        at: morphoCoreAt,
        error: collected.sources.morpho.error,
        detail: collected.sources.morpho.detail ?? `链上核心池 ${nextMorphoMarkets.length} 池`,
      };
    }

    // L089：rebuildSnapshot 始终现读最新 SQLite cost/manualHedges，因此本轮在途轮询绝不覆写并发提交的写入。
    const finishedAt = now();
    // 仅首次有效观测达标改变释放斜率。官方先更新时以它的快照为锚，重启或 TVL 回落不缩池。
    const { startMs, maturityMs, expandedCapPool, expansionTvlUsd } = CAP_YT_CAMPAIGN;
    if (expandedAt === null && capYtFreshAt(startedAt, finishedAt, staleAfterMs)) {
      const official = capRes.ok && (nextCampaign.capTotal ?? 0) >= expandedCapPool
        && Number.isFinite(epoch) && epoch >= startMs && epoch < maturityMs && epoch <= finishedAt ? epoch : null;
      const tvl = nextMarket.totalTvlUsd;
      const observed = nextMarket.totalTvlAt;
      const crossing = tvl !== null && Number.isFinite(tvl) && tvl >= expansionTvlUsd
        && observed != null && observed >= startMs && observed < maturityMs && observed <= finishedAt ? observed : null;
      // 总池更新可能早于下一次资格快照，不能用旧 asOf 覆盖已知的小时内达标时刻。
      expandedAt = official ?? crossing;
    }
    // 读取失败时每轮重试。先前已有记录时保留原时间，写入失败保留内存观测。
    // 回拨期间暂停使用和写入未来时间，不能丢失尚未落盘的首次达标观测。
    if (savedExpansionAt !== expandedAt && (expandedAt === null || expandedAt <= finishedAt)) {
      savedExpansionAt = syncExpansion(finishedAt, expandedAt ?? undefined);
      expandedAt = savedExpansionAt ?? expandedAt;
    }
    const dumpRpcOk = rpcRes.ok && !badBlock;
    alerts.syncDumpOnchainWallets(rpcRes.ok ? rpcRes.value.dumpWallets : undefined, dumpRpcOk);
    collected = {
      collectedAt: finishedAt,
      capCash,
      assetImported,
      positionsStatus,
      campaign: nextCampaign,
      onchainTotalSupply: nextOnchainSupply,
      market: nextMarket,
      wallets: nextWallets.map((wallet, i) => {
        const address = evmWallets[i]?.address;
        const autoClaimedYieldUsd = address && interest && interest.head === currentBlock
          && interest.through === interest.finalizedBlock && interest.finalizedBlock <= currentBlock
          && blockAt != null && interest.finalizedAt <= blockAt
          ? interest.amounts?.get(address) ?? null : null;
        const tracked = address && interestAddresses.includes(address);
        const last = tracked ? interestCache.load(address)?.complete : null;
        const progress = tracked ? interest?.byAddress?.get(address) : null;
        return {
          ...wallet, autoClaimedYieldUsd,
          lastClaimedYieldUsd: last && last.at <= finishedAt ? Number(BigInt(last.amount)) / 1e18 : autoClaimedYieldUsd,
          lastInterestAt: last && last.at <= finishedAt ? last.at : autoClaimedYieldUsd !== null ? interest?.finalizedAt ?? null : null,
          interestIssue,
          interestSource: tracked ? progress?.source ?? interest?.source ?? null : null,
          interestFinalizedAt: autoClaimedYieldUsd !== null ? interest?.finalizedAt ?? null : null,
          interestPendingBlocks: interest && tracked
            ? Math.max(0, interest.finalizedBlock - (progress?.through ?? interest.through)) : null,
        };
      }),
      autoHedges,
      funding: nextFunding,
      morphoMarkets: nextMorphoMarkets,
      upbitMarket: nextUpbitMarket,
      headBlock: currentBlock ?? collected.headBlock,
      sources: {
        rpc: nextRpcHealth,
        cap: nextCapHealth,
        pendle: nextPendleHealth,
        price: nextPriceHealth,
        funding: nextFundingHealth,
        positions: positionsHealth,
        asset: assetHealth,
        morpho: nextMorphoHealth,
        upbit: nextUpbitHealth,
      },
    };
    commitSnapshot(finishedAt);

    // 4. 同轮聚合评估飞书告警（Morpho 新池/放量、PT 大额买入、Pendle APY、主力充 Upbit 与盘面异动）
    alerts.beginPollBatch();
    try {
      if (ptPollCurrent()) {
        if (!ptHeadOk || !capYtFreshAt(blockAt, finishedAt, ptHeadMaxAgeMs)) {
          alerts.recordPtScanFailure('PT 扫描链头不可用或区块时间异常、过旧，等待补扫', finishedAt, ptRange?.epoch);
        } else if (!clients.fetchPtTransfers) {
          alerts.recordPtScanFailure('PT 日志扫描不可用', finishedAt);
        } else if (ptRange && ptScanRes) {
          if (ptScanRes.ok) {
            alerts.recordPtScanResult(ptScanRes.value, cachedSnapshot, finishedAt, ptRange.epoch);
          } else {
            alerts.recordPtScanFailure(sanitizeCapYtError(ptScanRes.error, 'PT 大额买入扫描失败'), finishedAt, ptRange.epoch);
          }
        }
      }
      if (mcPollCurrent()) {
        if (!mcHeadOk || (blockAt != null && !capYtFreshAt(blockAt, finishedAt, ptHeadMaxAgeMs))) {
          alerts.recordMorphoCreateFailure('Morpho 建池扫描链头不可用或区块时间异常、过旧，等待补扫', finishedAt, mcRange?.epoch);
        } else if (mcRange && mcScanRes) {
          if (mcScanRes.ok) {
            alerts.recordMorphoCreateResult(mcScanRes.value, cachedSnapshot, finishedAt, mcRange.epoch);
          } else {
            alerts.recordMorphoCreateFailure(sanitizeCapYtError(mcScanRes.error, 'Morpho 建池扫描失败'), finishedAt, mcRange.epoch);
          }
        }
      }
      if (alerts.needsCapDumpScan(capDumpActiveViewer) && clients.fetchCapTransfers) {
        if (!capDumpHeadOk || (blockAt != null && !capYtFreshAt(blockAt, finishedAt, ptHeadMaxAgeMs))) {
          alerts.recordCapDumpScanFailure('CAP 链上扫描链头不可用或区块时间异常、过旧，等待补扫', finishedAt, capDumpRange?.epoch);
        } else if (capDumpRange && capScanRes && currentBlock !== null) {
          if (capScanRes.ok) {
            alerts.recordCapDumpScanResult({
              signals: sanitizeCapTransferLogs(capScanRes.value.events),
              scannedFromBlock: capScanRes.value.scannedFromBlock,
              scannedToBlock: capScanRes.value.scannedToBlock,
              headBlock: currentBlock,
              truncated: capScanRes.value.truncated,
              droppedBlocks: capScanRes.value.droppedBlocks,
              endpointLabel: capScanRes.value.endpointLabel,
            }, cachedSnapshot, finishedAt, capDumpRange.epoch);
          } else {
            alerts.recordCapDumpScanFailure(sanitizeCapYtError(capScanRes.error, 'CAP 主力流向日志扫描失败'), finishedAt, capDumpRange.epoch);
          }
        }
      }
      alerts.evaluateDumpEthGas(dumpRpcOk, cachedSnapshot, finishedAt);
      alerts.evaluateSnapshot(cachedSnapshot, nextMorphoMarkets, morphoDiscoveryComplete, finishedAt);
    } finally {
      alerts.flushPollBatch(cachedSnapshot, finishedAt);
    }
    commitSnapshot(finishedAt);

    const rpcFresh = rpcRes.ok && !badBlock;
    const walletAccrualOk = walletsLoaded && capRes.ok && !cachedSnapshot.wallets.some(w => Boolean(w.error));
    if (capRes.ok || pendleRes.ok || rpcFresh || validPrice) {
      store.recordSample({
        at: startedAt,
        ytTotal: capRes.ok ? cachedSnapshot.campaign.ytTotal : null,
        holders: capRes.ok ? cachedSnapshot.campaign.holders : null,
        cumulativeCapAllocated: capRes.ok ? cachedSnapshot.campaign.cumulativeCapAllocated : null,
        dailyEmissionCap: cachedSnapshot.sources.cap.ok ? cachedSnapshot.campaign.dailyEmissionCap : null,
        ytPriceUsd: pendleRes.ok ? cachedSnapshot.market.ytPriceUsd : null,
        capPriceUsd: validPrice ? cachedSnapshot.market.capPriceUsd : null,
        myEffectiveYt: walletsLoaded && rpcFresh ? cachedSnapshot.position.totalEffectiveYt : null,
        myAccruedCap: walletAccrualOk ? cachedSnapshot.position.accruedCap : null,
      });
      const exit = capYtExitWindow(cachedSnapshot);
      // 退出历史也用于逐日卖出的近期变幅，超过宽限的估算不能成为后续参考点。
      if (typeof exit !== 'string' && exitAllocationTiming(cachedSnapshot)?.canSample) {
        store.recordExitSample(exit.sample);
      }
    }

    return cachedSnapshot;
  }

  function liveSnapshot(): CapYtSnapshotView {
    const at = now();
    if (collected.capCash && cachedSnapshot.settlement) {
      const latest = cashRead();
      if (latest?.cash !== cachedSnapshot.settlement.cash && (latest?.cash || cachedSnapshot.settlement.cash)) return commitSnapshot(at);
      if (latest?.issue && latest.issue !== cachedSnapshot.settlement.cashIssue) return commitSnapshot(at);
    }
    if (
      cachedSnapshotValidUntil !== null
      && at >= cachedSnapshotEvalAt
      && at <= cachedSnapshotValidUntil
    ) {
      return cachedSnapshot;
    }
    if (cachedSnapshotValidUntil === null && at >= cachedSnapshot.generatedAt && at - cachedSnapshot.generatedAt < CAP_YT_VIEW_REBUILD_MS) {
      return cachedSnapshot;
    }
    return commitSnapshot(at);
  }

  async function pollOnce(signal?: AbortSignal, pollOpts?: { forceMorpho?: boolean }): Promise<CapYtSnapshotView> {
    const forceMorpho = pollOpts?.forceMorpho === true;
    if (!inflightPoll) {
      inflightForcedMorpho = forceMorpho;
      const job = runPoll(forceMorpho).finally(() => {
        if (inflightPoll === job) {
          inflightPoll = null;
          inflightForcedMorpho = false;
        }
      });
      inflightPoll = job;
    } else if (forceMorpho && !inflightForcedMorpho) {
      inflightForcedMorpho = true;
      const job = inflightPoll.then(
        () => runPoll(true),
        () => runPoll(true),
      ).finally(() => {
        if (inflightPoll === job) {
          inflightPoll = null;
          inflightForcedMorpho = false;
        }
      });
      inflightPoll = job;
    }
    return signal ? untilAborted(inflightPoll, signal) : inflightPoll;
  }

  async function loadTimeseries(range: CapYtHistoryRange, signal?: AbortSignal): Promise<{ fetchedAt: number; points: CapYtHistoryPoint[] }> {
    const hit = timeseriesCache.get(range);
    const tNow = now();
    if (hit && tNow - hit.fetchedAt < CAP_YT_TIMESERIES_TTL_MS) {
      return hit;
    }
    let job = timeseriesInflight.get(range);
    if (!job) {
      job = clients.fetchCapTimeseries(range, stopController.signal)
        .then(points => {
          const entry = { fetchedAt: now(), points };
          timeseriesCache.set(range, entry);
          return points;
        })
        .finally(() => {
          timeseriesInflight.delete(range);
        });
      timeseriesInflight.set(range, job);
    }
    try {
      const points = await (signal ? untilAborted(job, signal) : job);
      return timeseriesCache.get(range) ?? { fetchedAt: now(), points };
    } catch (error) {
      if (signal?.aborted) throw error;
      return hit ?? { fetchedAt: collected.collectedAt, points: [] };
    }
  }

  return {
    view(opts) {
      const touch = opts?.touch !== false;
      if (touch) {
        const wasActive = isActive();
        lastViewerAt = now();
        if (!wasActive) wake();
      }
      return liveSnapshot();
    },
    overviewStatus(): CapYtOverviewStatus {
      const at = now();
      const cap = collected.sources.cap;
      const stale = !(cap.ok && capYtFreshAt(cap.at, at, staleAfterMs));
      const storage = store.status();
      return {
        stale,
        storage: storage.degraded ? storage : cachedSnapshot.storage,
        wallets: collected.wallets,
      };
    },
    async history(range, signal, historyOpts) {
      const ts = historyOpts?.noFetch
        ? (timeseriesCache.get(range) ?? { fetchedAt: collected.collectedAt, points: [] })
        : await loadTimeseries(range, signal);
      // 官方序列只到最近的整点/日线点，末尾补一个“当前”点（合格 YT 取最新整点快照，累计已发按释放速率外推到现在）。
      const live = liveSnapshot();
      const lastPoint = ts.points[ts.points.length - 1];
      const liveCampaign = live.campaign;
      const liveAsOfMs = liveCampaign.asOf !== null ? Date.parse(liveCampaign.asOf) : Number.NaN;
      const points = lastPoint && live.sources.cap.ok && Number.isFinite(liveAsOfMs) && liveAsOfMs >= lastPoint.at
        && (liveCampaign.ytTotal !== null || liveCampaign.cumulativeCapAllocated !== null)
        && live.generatedAt > lastPoint.at
        ? [...ts.points, {
            at: live.generatedAt,
            ytTotal: liveCampaign.ytTotal,
            holders: liveCampaign.holders,
            cumulativeCapAllocated: liveCampaign.cumulativeCapAllocated,
            ytPriceUsd: null,
            capPriceUsd: null,
            myEffectiveYt: null,
            myAccruedCap: null,
          }]
        : ts.points;
      const to = Math.max(ts.fetchedAt, points[points.length - 1]?.at ?? ts.fetchedAt);
      const spanMs = range === '7d' ? 7 * 86_400_000 : range === '30d' ? 30 * 86_400_000 : Math.max(30 * 86_400_000, to - CAP_YT_CAMPAIGN.startMs);
      const from = Math.max(CAP_YT_CAMPAIGN.startMs, to - spanMs);
      const localSamples = store.querySamples(from, to);
      return {
        generatedAt: to,
        range,
        from,
        to,
        campaignPoints: points,
        localSamples,
        ...(range === '7d' && !historyOpts?.noFetch
          ? { exitSamples: store.queryExitSamples(live.generatedAt - 7 * 86_400_000, live.generatedAt) } : {}),
        storage: store.status(),
      };
    },
    async refreshNow(signal) {
      const t = now();
      lastViewerAt = t;
      const elapsed = t - lastManualRefreshAt;
      if (lastManualRefreshAt > 0 && elapsed < 0) {
        lastManualRefreshAt = 0;
      } else if (lastManualRefreshAt > 0 && elapsed < refreshCooldownMs) {
        return { refreshed: false, cooldownRemainingMs: refreshCooldownMs - elapsed, snapshot: liveSnapshot() };
      }
      const snapshot = await pollOnce(signal, { forceMorpho: true });
      lastManualRefreshAt = now();
      return { refreshed: true, cooldownRemainingMs: refreshCooldownMs, snapshot };
    },
    pollOnce,
    saveCostBasis(walletId, costUsd, claimedYieldOverrideUsd) {
      const at = now();
      store.saveCostBasis(walletId, costUsd, at, claimedYieldOverrideUsd);
      return commitSnapshot(at);
    },
    saveManualHedge(input) {
      const at = now();
      store.saveManualHedge(input, at);
      return commitSnapshot(at);
    },
    deleteManualHedge(id) {
      const at = now();
      store.deleteManualHedge(id);
      return commitSnapshot(at);
    },
    alertsView() {
      return alerts.view();
    },
    saveAlerts(body) {
      const next = alerts.save(body);
      commitSnapshot(now());
      return next;
    },
    testAlert() {
      return alerts.testAlert(liveSnapshot());
    },
    async loop(context) {
      while (!context.stopped() && !stopController.signal.aborted) {
        const t0 = now();
        try {
          await pollOnce();
        } catch (error) {
          log?.(`cap-yt: 轮询异常：${sanitizeCapYtError(error, '未知错误')}`);
        }
        if (context.stopped() || stopController.signal.aborted) break;
        const elapsed = Math.max(0, now() - t0);
        const interval = (isActive() || alerts.isEnabled()) ? activePollMs : idlePollMs;
        const waitMs = Math.max(1_000, interval - elapsed);
        await new Promise<void>(resolve => {
          let settled = false;
          const wakeCtrl = new AbortController();
          const pauseSignal = anySignal([stopController.signal, wakeCtrl.signal]);
          const finish = () => {
            if (settled) return;
            settled = true;
            wakeCtrl.abort();
            wakeTimer = null;
            stopController.signal.removeEventListener('abort', finish);
            resolve();
          };
          wakeTimer = finish;
          if (stopController.signal.aborted) {
            finish();
            return;
          }
          stopController.signal.addEventListener('abort', finish, { once: true });
          void context.pause(waitMs, pauseSignal).then(finish, finish);
        });
      }
    },
    shutdown() {
      stopController.abort();
      wake();
    },
    close() {
      stopController.abort();
      wake();
      store.close();
    },
  };
}
