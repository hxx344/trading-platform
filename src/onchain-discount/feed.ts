// Top 100 链上折价与「砸盘 vs 超发」监控主循环与视图编排器（docs/onchain-discount.md）。
// - 严格遵守 L049（扣减请求耗时计算下次调度延迟）、L089（写入递增值次阻断在途读回写）与优雅停服排空；
// - 启动时自动写入内置精选标的（含 wTAO、WBTC、cbBTC、wstETH、rETH、jitoSOL 等）并周期同步 Top 100 原生链上币；
// - 按需对触发折价或供给跳变的 EVM 标的发起有界 Mint 与二跳转出日志取证，保护免费 RPC 额度。
import type { EthFetchImpl } from '../eth/http-pool.ts';
import type { FeishuCard } from '../service/feishu-card.ts';
import {
  evaluateAttribution,
  shouldRunMintForensics,
} from './attribution.ts';
import {
  createOnchainDiscountClients,
  type OnchainDiscountClients,
  type TopMarketCoin,
} from './clients.ts';
import {
  ONCHAIN_DISCOUNT_POLL_INTERVAL_MS,
  ONCHAIN_DISCOUNT_SNAPSHOT_STALE_MS,
  buildTargetId,
  sanitizeOnchainDiscountError,
} from './contracts.ts';
import {
  AUTO_DISCOVERY_CHAIN_PRIORITY,
  SKIP_AUTO_CANONICAL_COIN_IDS,
  buildCuratedTargets,
  isStablecoinAsset,
} from './registry.ts';
import {
  createOnchainDiscountAlertEngine,
  type OnchainDiscountNotifyFn,
} from './alerts.ts';
import {
  openOnchainDiscountStore,
  type OnchainDiscountStore,
  type SaveCustomTargetInput,
} from './store.ts';
import type {
  DetailTimeRange,
  DexMarketSnapshot,
  MintForensicsSummary,
  OnchainDiscountAlertsView,
  OnchainDiscountChainId,
  OnchainDiscountDetailView,
  OnchainDiscountItemView,
  OnchainDiscountRefreshResult,
  OnchainDiscountSnapshotRow,
  OnchainDiscountStateView,
  OnchainDiscountTarget,
  SpotReferenceSnapshot,
} from './types.ts';

export interface OnchainDiscountLoopContext {
  readonly stopped: () => boolean;
  readonly pause: (ms: number, signal?: AbortSignal) => Promise<void>;
}

export interface OnchainDiscountFeedOptions {
  readonly dir: string;
  readonly log?: (line: string) => void;
  readonly fetchImpl?: EthFetchImpl;
  readonly clock?: () => number;
  readonly rpcUrls?: Partial<Record<OnchainDiscountChainId, readonly string[]>>;
  readonly coingeckoApiKey?: string;
  readonly pollIntervalMs?: number;
  /** 注入自定义 clients（仅离线单测使用）。 */
  readonly clients?: OnchainDiscountClients;
  readonly alertRobotName?: string | null;
  readonly alertOutboxAvailable?: boolean;
  readonly alertNotify?: OnchainDiscountNotifyFn;
  readonly alertSendTest?: (text: string, card?: FeishuCard) => Promise<void>;
}

const MAX_FORENSICS_PER_POLL = 8;
const PRUNE_INTERVAL_MS = 60 * 60_000;
const MAX_AUTO_TOP100_TARGETS = 85;

function buildAutoTargetsFromTopMarkets(coins: readonly TopMarketCoin[], nowMs: number): {
  discovered: OnchainDiscountTarget[];
  metaByCoinId: Map<string, { rank: number | null; marketCapUsd: number | null; circulatingSupply: number | null }>;
} {
  const discovered: OnchainDiscountTarget[] = [];
  const metaByCoinId = new Map<string, { rank: number | null; marketCapUsd: number | null; circulatingSupply: number | null }>();
  let nonStableCount = 0;

  for (const coin of coins) {
    metaByCoinId.set(coin.coinId, {
      rank: coin.marketCapRank,
      marketCapUsd: coin.marketCapUsd,
      circulatingSupply: coin.circulatingSupply,
    });
    const isStable = isStablecoinAsset(coin.symbol, coin.coinId);
    if (!isStable) nonStableCount++;
    if (nonStableCount > 110 && !isStable) continue;
    if (SKIP_AUTO_CANONICAL_COIN_IDS.has(coin.coinId)) continue;
    if (discovered.length >= MAX_AUTO_TOP100_TARGETS) continue;

    // 选出优先级最高的主链合约（每个 Top 100 代币自动追踪其主链，精选包装/质押币由 curated 注册表单独覆盖）
    let pickedChain: OnchainDiscountChainId | null = null;
    let pickedAddr: string | null = null;
    for (const chainId of AUTO_DISCOVERY_CHAIN_PRIORITY) {
      const addr = coin.platforms[chainId];
      if (addr) {
        pickedChain = chainId;
        pickedAddr = addr;
        break;
      }
    }
    if (!pickedChain || !pickedAddr) continue;

    discovered.push({
      id: buildTargetId('auto_top100', pickedChain, pickedAddr),
      anchorSymbol: coin.symbol,
      tokenSymbol: coin.symbol,
      displayName: coin.name,
      chainId: pickedChain,
      tokenAddress: pickedAddr,
      decimals: pickedChain === 'solana' ? 9 : 18,
      category: isStable ? 'stablecoin' : 'canonical_onchain',
      origin: 'auto_top100',
      coinId: coin.coinId,
      marketCapRank: coin.marketCapRank,
      marketCapUsd: coin.marketCapUsd,
      circulatingSupply: coin.circulatingSupply,
      protocol: null,
      fixedCap: !isStable,
      rateSpec: null,
      checkPaused: false,
      enabled: true,
      notes: '',
      createdAt: nowMs,
      updatedAt: nowMs,
    });
  }

  return { discovered, metaByCoinId };
}

export function createOnchainDiscountFeed(options: OnchainDiscountFeedOptions) {
  const clock = options.clock ?? Date.now;
  const log = options.log ?? (() => undefined);
  const pollIntervalMs = Math.max(5_000, options.pollIntervalMs ?? ONCHAIN_DISCOUNT_POLL_INTERVAL_MS);

  let store: OnchainDiscountStore | null = null;
  let storageError: string | null = null;
  try {
    store = openOnchainDiscountStore(options.dir);
    store.ensureCuratedTargets(buildCuratedTargets(clock()));
  } catch (error) {
    storageError = sanitizeOnchainDiscountError(error, '无法打开链上折价监控数据库');
    log(`[onchain-discount] 存储初始化失败：${storageError}`);
    store = null;
  }

  const clients: OnchainDiscountClients = options.clients ?? createOnchainDiscountClients({
    fetchImpl: options.fetchImpl,
    clock,
    rpcUrls: options.rpcUrls,
    coingeckoApiKey: options.coingeckoApiKey,
  });

  const alertEngine = createOnchainDiscountAlertEngine({
    store,
    storageError,
    robotName: options.alertRobotName,
    outboxAvailable: options.alertOutboxAvailable,
    notify: options.alertNotify,
    sendTest: options.alertSendTest,
    clock,
    log,
  });

  let samplingEnabled = store ? store.getSamplingEnabled() : true;
  let inFlightCount = 0;
  let lastPollAt: number | null = null;
  let nextPollAt: number | null = null;
  let lastPruneAt = 0;
  let inFlightPoll: Promise<void> | null = null;
  let stopped = false;
  const shutdownController = new AbortController();
  const targetVersions = new Map<string, number>();

  function bumpTargetVersion(id: string): void {
    targetVersions.set(id, (targetVersions.get(id) ?? 0) + 1);
  }

  // 内存热缓存（最新现货聚合、DEX 池明细、Mint 取证结果）
  const spotCache = new Map<string, SpotReferenceSnapshot>();
  const dexCache = new Map<string, DexMarketSnapshot>();
  const forensicsCache = new Map<string, MintForensicsSummary>();
  let latestSnapshots = store ? store.latestSnapshotsMap() : new Map<string, OnchainDiscountSnapshotRow>();
  let top100UpdatedAt: number | null = (() => {
    const raw = store?.getMeta('top100_updated_at');
    const n = raw ? Number(raw) : NaN;
    return Number.isFinite(n) && n > 0 ? n : null;
  })();

  async function runPoll(focusTargetId: string | null, signal?: AbortSignal): Promise<void> {
    if (!store || stopped) return;
    if (inFlightPoll && focusTargetId === null) {
      await inFlightPoll;
      return;
    }

    const execute = async (): Promise<void> => {
      inFlightCount++;
      const startedAt = clock();
      try {
        // 1. 同步 Top 100 市值榜与链上原生合约（内建 30m 缓存，不重复请求）
        const cgPrices = new Map<string, number>();
        const topRes = await clients.fetchTopMarkets(signal);
        // L049/L228：仅当 CoinGecko 数据本身新鲜时才作为兜底参考价并保留其真实 updatedAt
        const cgUpdatedAt = topRes.fresh ? topRes.updatedAt : null;
        if (topRes.fresh && topRes.updatedAt !== null) {
          for (const coin of topRes.coins) {
            if (coin.currentPriceUsd !== null && !cgPrices.has(coin.symbol)) {
              cgPrices.set(coin.symbol, coin.currentPriceUsd);
            }
          }
        }
        const topSyncAt = Math.max(topRes.updatedAt ?? 0, topRes.directoryUpdatedAt ?? 0);
        if (topRes.coins.length > 0 && (top100UpdatedAt === null || (topSyncAt > 0 && topSyncAt > top100UpdatedAt))) {
          const { discovered, metaByCoinId } = buildAutoTargetsFromTopMarkets(topRes.coins, clock());
          store!.syncDiscoveredTop100(discovered, metaByCoinId, clock());
          top100UpdatedAt = topSyncAt > 0 ? topSyncAt : clock();
        }

        const allTargets = store!.listTargets();
        const activeTargets = focusTargetId
          ? allTargets.filter(t => t.id === focusTargetId)
          : allTargets.filter(t => t.enabled);

        if (activeTargets.length === 0) {
          lastPollAt = clock();
          return;
        }

        // L089：记录本次采样开始时各标的的写入代次，异步网络返回后复核是否被用户删改或停用
        const startVersions = new Map<string, number>();
        for (const t of activeTargets) {
          startVersions.set(t.id, targetVersions.get(t.id) ?? 0);
        }

        const isTargetStillValid = (id: string): boolean => {
          if (stopped || !store) return false;
          if ((targetVersions.get(id) ?? 0) !== (startVersions.get(id) ?? 0)) return false;
          const live = store.getTarget(id);
          if (!live) return false;
          if (focusTargetId === null && !live.enabled) return false;
          return true;
        };

        // 2. 并行拉取四所现货参考价、DexScreener 链上价/卖压、各链 RPC 总供给与 LST 汇率
        const anchorSymbols = [...new Set(activeTargets.filter(t => t.category !== 'stablecoin').map(t => t.anchorSymbol))];
        const [spotMap, dexMap, supplyMap] = await Promise.all([
          clients.fetchSpotReferences(anchorSymbols, cgPrices, signal, cgUpdatedAt),
          clients.fetchDexSnapshots(activeTargets, signal),
          clients.fetchSupplySnapshots(activeTargets, signal),
        ]);

        for (const [sym, snap] of spotMap) spotCache.set(sym, snap);

        const sampleTs = clock();
        const alertCfg = alertEngine.getConfig();

        // 3. 初评并筛选需要按需触发 EVM Mint/二跳转出日志取证的目标（有界上限 MAX_FORENSICS_PER_POLL）
        interface PreEval {
          target: OnchainDiscountTarget;
          spot: SpotReferenceSnapshot | null;
          dex: DexMarketSnapshot | null;
          supply: ReturnType<typeof supplyMap.get>;
          baselines: ReturnType<OnchainDiscountStore['readSupplyBaselines']>;
          initial: ReturnType<typeof evaluateAttribution>;
          needsForensics: boolean;
        }
        const preEvals: PreEval[] = [];
        for (const origTarget of activeTargets) {
          if (!isTargetStillValid(origTarget.id)) continue;
          const supply = supplyMap.get(origTarget.id);
          let target = origTarget;
          // P1-1：若链上已核实 auto_top100 真实精度，先同步更新内存与库中 decimals，再用于归因与 Mint 金额换算
          if (
            target.origin === 'auto_top100'
            && supply?.resolvedDecimals !== undefined
            && supply.resolvedDecimals !== null
            && supply.resolvedDecimals !== target.decimals
          ) {
            store!.updateTargetDecimals(target.id, supply.resolvedDecimals, sampleTs);
            target = { ...target, decimals: supply.resolvedDecimals };
          }
          const spot = target.category === 'stablecoin' ? null : (spotMap.get(target.anchorSymbol) ?? spotCache.get(target.anchorSymbol) ?? null);
          const dex = dexMap.get(target.id) ?? null;
          const baselines = store!.readSupplyBaselines(target.id, sampleTs);
          const initial = evaluateAttribution({
            target,
            spot,
            dex,
            supply: supply ?? null,
            baselines,
            mint: null,
            overmintSupplyJumpPct: alertCfg.overmintSupplyJumpPct,
          });
          // P1-3：仅当链上区块新鲜且块号有效时才触发 EVM Mint 日志取证，杜绝在滞后旧块上标 status: 'ok'
          const needsForensics = target.chainId !== 'solana'
            && Boolean(supply?.fresh && supply.blockNumber != null)
            && (
              focusTargetId === target.id
              || shouldRunMintForensics({
                discountPct: initial.discountPct,
                totalLiquidityUsd: dex?.totalLiquidityUsd ?? 0,
                supplyDelta15mPct: initial.evidence.supplyDelta15mPct,
                supplyDelta1hPct: initial.evidence.supplyDelta1hPct,
                supplyDelta24hPct: initial.evidence.supplyDelta24hPct,
              })
            );
          preEvals.push({ target, spot, dex, supply, baselines, initial, needsForensics });
        }

        // 按严重度优先排序，限制单轮最多扫描 MAX_FORENSICS_PER_POLL 个目标
        const forensicsCandidates = preEvals
          .filter(p => p.needsForensics)
          .sort((a, b) => (b.initial.discountPct ?? -999) - (a.initial.discountPct ?? -999))
          .slice(0, MAX_FORENSICS_PER_POLL);

        const freshForensics = new Map<string, MintForensicsSummary>();
        for (const item of forensicsCandidates) {
          if (signal?.aborted) break;
          if (!isTargetStillValid(item.target.id)) continue;
          const result = await clients.scanEvmMintForensics({
            target: item.target,
            currentBlock: item.supply!.blockNumber!,
            currentSupplyRaw: item.supply?.totalSupplyRaw ?? null,
            fairPriceUsd: item.initial.fairPriceUsd,
            totalLiquidityUsd: item.dex?.totalLiquidityUsd ?? 0,
            resolvedDecimals: item.supply?.resolvedDecimals,
            signal,
          });
          if (!isTargetStillValid(item.target.id)) continue;
          freshForensics.set(item.target.id, result.summary);
          if (result.events.length > 0) {
            store!.upsertMintEvents(result.events);
          }
        }

        // 4. 结合 Mint 取证结果做最终归因并批量落盘（落盘前再次按 L089 核对标的仍未被删改）
        const rowsToSave: OnchainDiscountSnapshotRow[] = [];
        const evaluatedPairs: { target: OnchainDiscountTarget; row: OnchainDiscountSnapshotRow }[] = [];

        for (const item of preEvals) {
          if (!isTargetStillValid(item.target.id)) continue;
          const mint = freshForensics.get(item.target.id) ?? null;
          const final = mint
            ? evaluateAttribution({
              target: item.target,
              spot: item.spot,
              dex: item.dex,
              supply: item.supply ?? null,
              baselines: item.baselines,
              mint,
              overmintSupplyJumpPct: alertCfg.overmintSupplyJumpPct,
            })
            : item.initial;

          const row: OnchainDiscountSnapshotRow = {
            targetId: item.target.id,
            ts: sampleTs,
            spotRefPriceUsd: item.spot?.priceUsd ?? (item.target.category === 'stablecoin' ? 1.0 : null),
            spotQuorum: final.evidence.spotQuorum,
            onchainExchangeRate: item.supply?.fresh ? (item.supply.onchainExchangeRate ?? null) : null,
            fairPriceUsd: final.fairPriceUsd,
            onchainPriceUsd: item.dex?.onchainPriceUsd ?? null,
            discountPct: final.discountPct,
            totalLiquidityUsd: item.dex?.totalLiquidityUsd ?? 0,
            volumeH1Usd: item.dex?.volumeH1Usd ?? 0,
            volumeH24Usd: item.dex?.volumeH24Usd ?? 0,
            sellPressureM5: item.dex?.sellPressureM5 ?? null,
            sellPressureH1: item.dex?.sellPressureH1 ?? null,
            volumeSpikeRatio: item.dex?.volumeSpikeRatio ?? null,
            totalSupplyRaw: item.supply?.fresh ? (item.supply.totalSupplyRaw ?? null) : null,
            totalSupplyFormatted: item.supply?.fresh ? (item.supply.totalSupplyFormatted ?? null) : null,
            supplyDelta15mPct: final.evidence.supplyDelta15mPct,
            supplyDelta1hPct: final.evidence.supplyDelta1hPct,
            supplyDelta24hPct: final.evidence.supplyDelta24hPct,
            mintUsd1h: final.evidence.mintUsd1h,
            mintToLiquidityRatio: final.evidence.mintToLiquidityRatio,
            verdict: final.verdict,
            confidence: final.confidence,
            summary: final.summary,
            evidence: final.evidence,
          };
          rowsToSave.push(row);
          evaluatedPairs.push({ target: item.target, row });
          latestSnapshots.set(item.target.id, row);
          // 同步清理本轮未命中的旧 DEX/取证热缓存，杜绝旧池深或旧取证挂在新空快照上
          if (item.dex) dexCache.set(item.target.id, item.dex);
          else dexCache.delete(item.target.id);
          if (mint) forensicsCache.set(item.target.id, mint);
          else forensicsCache.delete(item.target.id);
        }

        store!.insertSnapshots(rowsToSave);

        // 5. 逐条评估飞书告警迟滞与升级状态机
        const evalNow = clock();
        for (const pair of evaluatedPairs) {
          if (!isTargetStillValid(pair.target.id)) continue;
          alertEngine.evaluateSnapshot(pair.target, pair.row, evalNow);
        }

        // 6. 定期清理、降采样与 WAL PASSIVE 检查点
        if (evalNow - lastPruneAt >= PRUNE_INTERVAL_MS) {
          store!.pruneAndDownsample(evalNow);
          store!.checkpointPassive();
          lastPruneAt = evalNow;
        }

        lastPollAt = clock();
      } catch (error) {
        if (!signal?.aborted) {
          log(`[onchain-discount] 采样异常：${sanitizeOnchainDiscountError(error)}`);
        }
      } finally {
        inFlightCount = Math.max(0, inFlightCount - 1);
        const elapsed = clock() - startedAt;
        if (samplingEnabled && !stopped) {
          nextPollAt = clock() + Math.max(2_000, pollIntervalMs - elapsed);
        }
      }
    };

    const p = execute();
    if (focusTargetId === null) {
      inFlightPoll = p;
      try {
        await p;
      } finally {
        if (inFlightPoll === p) inFlightPoll = null;
      }
    } else {
      await p;
    }
  }

  function buildItemView(target: OnchainDiscountTarget, nowMs: number): OnchainDiscountItemView {
    const latest = latestSnapshots.get(target.id) ?? null;
    const stale = latest === null || (nowMs - latest.ts > ONCHAIN_DISCOUNT_SNAPSHOT_STALE_MS);
    return {
      target,
      latest,
      spot: spotCache.get(target.anchorSymbol) ?? null,
      dex: dexCache.get(target.id) ?? null,
      mintForensics: forensicsCache.get(target.id) ?? null,
      stale,
      updatedAt: latest?.ts ?? null,
    };
  }

  function stateView(): OnchainDiscountStateView {
    const now = clock();
    const targets = store ? store.listTargets() : [];
    const items = targets.map(t => buildItemView(t, now));

    let activeDiscounts = 0;
    let overmintCount = 0;
    let mintAndDumpCount = 0;
    let dumpCount = 0;
    let rateAnomalyCount = 0;
    let inconclusiveCount = 0;
    let worstDiscountPct: number | null = null;
    let worstTargetSymbol: string | null = null;

    for (const item of items) {
      if (!item.target.enabled || !item.latest) continue;
      const v = item.latest.verdict;
      if (v === 'overmint') overmintCount++;
      else if (v === 'mint_and_dump') mintAndDumpCount++;
      else if (v === 'dump') dumpCount++;
      else if (v === 'rate_anomaly') rateAnomalyCount++;
      else if (v === 'inconclusive') inconclusiveCount++;
      if (v !== 'normal') activeDiscounts++;

      if (item.target.category !== 'stablecoin' && item.latest.discountPct !== null) {
        if (worstDiscountPct === null || item.latest.discountPct > worstDiscountPct) {
          worstDiscountPct = item.latest.discountPct;
          worstTargetSymbol = item.target.tokenSymbol;
        }
      }
    }

    return {
      storageAvailable: store !== null,
      storageError,
      samplingEnabled,
      polling: inFlightCount > 0,
      lastPollAt,
      nextPollAt,
      top100UpdatedAt,
      kpis: {
        totalTargets: targets.filter(t => t.enabled).length,
        activeDiscounts,
        overmintCount,
        mintAndDumpCount,
        dumpCount,
        rateAnomalyCount,
        inconclusiveCount,
        worstDiscountPct,
        worstTargetSymbol,
      },
      sourceHealth: clients.getSourceHealth(),
      items,
    };
  }

  function detailView(id: string, range: DetailTimeRange): OnchainDiscountDetailView {
    if (!store) {
      return {
        storageAvailable: false,
        storageError,
        range,
        item: null,
        series: [],
        mintEvents: [],
        recentAlerts: [],
      };
    }
    const now = clock();
    const target = store.getTarget(id);
    if (!target) {
      return {
        storageAvailable: true,
        storageError: null,
        range,
        item: null,
        series: [],
        mintEvents: [],
        recentAlerts: [],
      };
    }
    return {
      storageAvailable: true,
      storageError: null,
      range,
      item: buildItemView(target, now),
      series: store.readDetailSeries(id, range, now),
      mintEvents: store.listMintEvents(id, 30),
      recentAlerts: store.listAlertHistory(20, id),
    };
  }

  function saveTarget(input: SaveCustomTargetInput): OnchainDiscountStateView {
    if (!store) throw new Error(storageError ?? '存储不可用');
    const prev = input.id ? store.getTarget(input.id) : null;
    const saved = store.saveTarget(input, clock());
    bumpTargetVersion(saved.id);
    if (prev && (prev.chainId !== saved.chainId || prev.tokenAddress !== saved.tokenAddress || prev.decimals !== saved.decimals)) {
      latestSnapshots.delete(saved.id);
      dexCache.delete(saved.id);
      forensicsCache.delete(saved.id);
    }
    return stateView();
  }

  function deleteTarget(id: string): OnchainDiscountStateView {
    if (!store) throw new Error(storageError ?? '存储不可用');
    bumpTargetVersion(id);
    store.deleteTarget(id);
    alertEngine.removeTarget(id);
    latestSnapshots.delete(id);
    dexCache.delete(id);
    forensicsCache.delete(id);
    return stateView();
  }

  function setSamplingEnabled(enabled: boolean): OnchainDiscountStateView {
    samplingEnabled = enabled;
    store?.setSamplingEnabled(enabled);
    if (!enabled) nextPollAt = null;
    return stateView();
  }

  async function refreshNow(targetId: string | null = null, signal?: AbortSignal): Promise<OnchainDiscountRefreshResult> {
    await runPoll(targetId, signal);
    return {
      ok: true,
      refreshedAt: clock(),
      targetId,
      state: stateView(),
    };
  }

  function alertsView(): OnchainDiscountAlertsView {
    return alertEngine.view();
  }

  function saveAlerts(body: unknown): OnchainDiscountAlertsView {
    return alertEngine.saveConfig(body);
  }

  function testAlert(): Promise<{ ok: true; robot: string; sentAt: number }> {
    return alertEngine.sendTestAlert();
  }

  async function loop(context: OnchainDiscountLoopContext): Promise<void> {
    while (!stopped && !context.stopped() && !shutdownController.signal.aborted) {
      const tickStart = clock();
      if (samplingEnabled) {
        await runPoll(null, shutdownController.signal);
      }
      if (stopped || context.stopped() || shutdownController.signal.aborted) break;
      const elapsed = clock() - tickStart;
      const waitMs = samplingEnabled ? Math.max(2_000, pollIntervalMs - elapsed) : 5_000;
      nextPollAt = samplingEnabled ? clock() + waitMs : null;
      await context.pause(waitMs, shutdownController.signal);
    }
  }

  function shutdown(): void {
    stopped = true;
    shutdownController.abort();
  }

  function close(): void {
    shutdown();
    void clients.close().catch(() => undefined);
    try {
      store?.checkpointPassive();
      store?.close();
    } catch {
      /* best effort */
    }
  }

  return {
    stateView,
    detailView,
    saveTarget,
    deleteTarget,
    setSamplingEnabled,
    refreshNow,
    alertsView,
    saveAlerts,
    testAlert,
    loop,
    shutdown,
    close,
  };
}

export type OnchainDiscountFeed = ReturnType<typeof createOnchainDiscountFeed>;
