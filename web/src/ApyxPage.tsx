// Apyx 独立监控与 CoW Swap 实盘执行页（#/apyx，docs/apyx.md）：
// - 行情监控（#/apyx）：聚焦 apxUSD / apyUSD 脱锚比率、全天候实时理论 CR（β=0.80）、Curve 池深与 Morpho 闪电贷；
// - CoW 执行与对冲（#/apyx/trade）：以太坊主网 apxUSD/USDC 动态限价单 + Binance STRCUSDT 自动对冲；
// - 热钱包与授权（#/apyx/wallet）：专用主网热钱包、自定义 RPC 与 GPv2VaultRelayer 有界授权；
// - 成交记录（#/apyx/history）：已平仓交易与 STRC 对冲明细复合分页。
import { useListFilters } from './shared/use-list-filters.ts';
import './apyx.css';
import { ChevronDown, RefreshCw } from 'lucide-react';
import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { ApyxExecStateView } from '../../src/apyx/exec-engine.ts';
import { DEFAULT_APYX_EXEC_CONFIG } from '../../src/apyx/exec-types.ts';
import type { ApyxHistoryView, ApyxSnapshotView, CurvePoolMetrics } from '../../src/apyx/model.ts';
import { APYX_CONTRACTS, COW_CONTRACTS } from '../../src/apyx/contracts.ts';
import type { ApyxRefreshResult } from '../../src/apyx/feed.ts';
import { api, ApiError } from './api.ts';
import { ApyxAlertsPanel } from './ApyxAlertsPanel.tsx';
import { ApyxCharts } from './ApyxCharts.tsx';
import type { FlashLoopStateView } from '../../src/apyx/flash-loop-engine.ts';
import { DEFAULT_FLASH_LOOP_CONFIG } from '../../src/apyx/flash-loop-types.ts';
import { ApyxDeployMemoryBackup } from './ApyxDeployMemoryBackup.tsx';
import { ApyxOfflineEmergencyFallback } from './ApyxOfflineEmergencyFallback.tsx';
import { EMPTY_DEPLOY_SESSION, type DeploySessionMemory } from './apyx-deploy-types.ts';
import {
  APYX_EXEC_BASE,
  APYX_FLASH_LOOP_BASE,
  APYX_TABS,
  apyxHref,
  clearFlashLoopBinding,
  EXEC_STATUS_LABELS,
  EXEC_STATUS_TONES,
  FLASH_LOOP_BACKGROUND_POLL_MS,
  FLASH_LOOP_POLL_MS,
  FLASH_LOOP_STATUS_LABELS,
  FLASH_LOOP_STATUS_TONES,
  readFlashLoopBinding,
  readVaultBinding,
  saveFlashLoopBinding,
  subscribeFlashLoopBinding,
  subscribeVaultBinding,
  type ApyxTab,
  type FlashLoopVaultBinding,
  type VaultBinding,
} from './apyx-flash-loop-storage.ts';
import { DomainTradeRecovery } from './DomainTradeRecovery.tsx';
import { LazyBoundary } from './LazyBoundary.tsx';
import {
  APYX_HISTORY_PATH,
  APYX_HISTORY_POLL_MS,
  APYX_POLL_MS,
  APYX_READ_TIMEOUT_MS,
  APYX_REFRESH_PATH,
  APYX_SNAPSHOT_PATH,
  apyxHistoryRetention,
  apyxRetention,
  apyxStaleAfterMs,
  fmtAge,
  fmtBps,
  fmtCompactAmount,
  fmtCompactUsd,
  fmtDateTime,
  fmtFractionPct,
  fmtPct100,
  fmtRatio,
  fmtShortAddr,
  fmtSignedFractionPct,
  fmtSignedPct,
  fmtUsdPrice,
  parseApyxHistory,
  parseApyxSnapshot,
  venueDisplayName,
  zoneMeta,
} from './apyx-form.ts';
import { clock } from './labels.ts';
import { copyTextSafe } from './apyx-browser-utils.ts';
import { StatePanel, TableEmpty } from './StateViews.tsx';
import { useCoarseNow, useLiveResource } from './use-live-resource.ts';

const ApyxTradeTab = lazy(() => import('./ApyxTradeTab.tsx').then(m => ({ default: m.ApyxTradeTab })));
const ApyxWalletTab = lazy(() => import('./ApyxWalletTab.tsx').then(m => ({ default: m.ApyxWalletTab })));
const ApyxHistoryTab = lazy(() => import('./ApyxHistoryTab.tsx').then(m => ({ default: m.ApyxHistoryTab })));
const ApyxVaultOwnerPanel = lazy(() => import('./ApyxVaultOwnerPanel.tsx').then(m => ({ default: m.ApyxVaultOwnerPanel })));
const ApyxFlashLoopTab = lazy(() => import('./ApyxFlashLoopTab.tsx').then(m => ({ default: m.ApyxFlashLoopTab })));
const ApyxLoopVaultPanel = lazy(() => import('./ApyxLoopVaultPanel.tsx').then(m => ({ default: m.ApyxLoopVaultPanel })));

/** P2-7：后端宕机时按本机固定身份构造最小离线的 CoW 金库应急视图，供冷钱包执行暂停/撤权/提资。 */
function makeOfflineExecState(pin: VaultBinding): ApyxExecStateView {
  return {
    available: false,
    mode: 'observe',
    status: 'stopped',
    sessionId: null,
    bootRecovered: false,
    bootRecoveryError: '后端服务当前不可达（纯本机冷钱包应急恢复模式）',
    haltReason: null,
    cooldownUntil: null,
    cooldownReason: null,
    blockReason: null,
    config: DEFAULT_APYX_EXEC_CONFIG,
    configRevision: 0,
    configUpdatedAt: 0,
    anchor: {
      ok: false,
      anchorCr: null,
      cappedCr: null,
      liveEstimatedCr: null,
      strcAdjusted: false,
      reason: '后端服务不可达',
      strcRefPrice: null,
      strcSource: 'offline',
      strcDrop1mPct: null,
      strcDrop5mPct: null,
      curveApxSpotSell: null,
    },
    tierPreviews: [],
    apyTierPreviews: [],
    kyber: {
      enabled: false,
      sharePct: 50,
      vaultReady: false,
      protocolNonce: null,
      provisionalHedgeEnabled: true,
      maxUnhedgedDustUsd: 20,
      apiFreeze: { frozen: false, until: null, consecutiveErrors: 0, lastError: null },
      activeOrders: [],
      recentOrders: [],
      dust: [],
      activeBuyNotionalUsdc: 0,
      dustUsdc: 0,
    },
    wallet: {
      configured: true,
      mode: 'vault',
      address: pin.vaultAddress,
      tradingAddress: pin.vaultAddress,
      operatorAddress: pin.operator || null,
      vaultAddress: pin.vaultAddress,
      expectedCodeHash: pin.expectedCodeHash,
      domainName: pin.domainName,
      domainVersion: pin.domainVersion,
      expectedOwner: pin.owner,
      approveSupported: false,
      rpcHost: 'offline',
      customRpc: false,
      error: '后端服务不可达',
      onchain: null,
      vault: null,
      onchainError: '后端服务不可达',
      pendingApproves: [],
      recentApproves: [],
      pendingVaultTxs: [],
      recentVaultTxs: [],
    },
    binance: {
      configured: false,
      accountId: null,
      accountMode: null,
      symbol: 'STRCUSDT',
      rules: null,
      book: null,
      l205BlockedReason: null,
    },
    summary: {
      activeOrderCount: 0,
      activeBuyNotionalUsdc: 0,
      grossBuyNotionalUsdc: 0,
      rolloverOrderCount: 0,
      openPositionCount: 0,
      attentionPositionCount: 0,
      heldApxUsd: 0,
      heldCostUsdc: 0,
      netShortStrcQty: '0',
      todayRealizedPnlUsd: 0,
      remainingBudgetUsdc: 0,
    },
    liveReady: false,
    liveBlockers: ['后端服务不可达'],
    activeOrders: [],
    recentOrders: [],
    activePositions: [],
    recentHedges: [],
    updatedAt: 0,
  };
}

/** P2-7：后端宕机时按本机固定 5 元组构造最小离线的循环贷金库应急视图，供冷钱包禁用路由/暂停/逃生/提资。 */
function makeOfflineFlashState(pin: FlashLoopVaultBinding): FlashLoopStateView {
  return {
    status: 'stopped',
    mode: 'observe',
    sessionId: null,
    revision: 0,
    haltReason: null,
    lastError: '后端服务当前不可达（纯本机冷钱包应急恢复模式）',
    lastBlockNumber: null,
    lastTickAt: null,
    updatedAt: 0,
    config: DEFAULT_FLASH_LOOP_CONFIG,
    watcher: {
      state: 'stopped',
      wsConfigured: false,
      wsConnected: false,
      fallbackPolling: false,
      lastBlockNumber: null,
      lastBlockAt: null,
      lastSource: null,
      reconnectAttempts: 0,
      lastError: null,
    },
    wallet: {
      configured: true,
      vaultAddress: pin.vaultAddress,
      operatorAddress: pin.operator || null,
      expectedOwner: pin.owner,
      expectedCodeHash: pin.expectedCodeHash,
      marketId: pin.marketId,
      rpcHost: 'offline',
      wsRpcHost: null,
      flashbotsIdentityAddress: null,
      onchain: null,
      lastError: '后端服务不可达',
    },
    binance: {
      configured: false,
      account: null,
      symbol: 'STRCUSDT',
      externalConflict: null,
    },
    morpho: {
      availableUsdc: null,
      utilization: null,
      borrowApy: null,
      oraclePrice: null,
      vaultRate: null,
    },
    anchor: {
      cappedCr: null,
      liveEstimatedCr: null,
      effectiveAnchorCr: null,
      offHours: false,
      apxSpotPrice: null,
      apySpotPrice: null,
      discountPct: null,
      realAnchorLtvCapBps: null,
    },
    latestQuote: null,
    activePositions: [],
    recentTxs: [],
    unlocks: [],
    stats: {
      totalOpens: 0,
      totalDeLoops: 0,
      consecutiveReverts: 0,
      totalRealizedPnlUsdc: 0,
    },
    blockers: ['后端服务不可达'],
  };
}

function CurvePoolCard({ pool }: { pool: CurvePoolMetrics }) {
  const quoteLow = pool.quoteSharePct !== null && pool.quoteSharePct < 15;
  const quoteWarn = !quoteLow && pool.quoteSharePct !== null && pool.quoteSharePct < 25;
  return <div className="apyx-subcard">
    <div className="apyx-subcard-head">
      <div>
        <h3>{pool.name}</h3>
        <span className="apyx-mono-sub">{fmtShortAddr(pool.address)}</span>
      </div>
      <div className="apyx-pill-row">
        {!pool.coinsVerified ? <span className="apyx-pill err">币种校验未通过</span> : null}
        {pool.tvlUsd !== null ? <span className="apyx-pill muted">TVL {fmtCompactUsd(pool.tvlUsd)}</span> : null}
        {pool.quoteSharePct !== null ? (
          <span className={`apyx-pill ${quoteLow ? 'err' : quoteWarn ? 'warn' : 'ok'}`}>
            {pool.quoteSymbol} 占比 {fmtPct100(pool.quoteSharePct, 1)}
          </span>
        ) : null}
      </div>
    </div>

    <dl className="apyx-mini-kv">
      <div><dt>{pool.baseSymbol} 余额</dt><dd className="num">{fmtCompactAmount(pool.baseBalance)}</dd></div>
      <div><dt>{pool.quoteSymbol} 余额</dt><dd className="num">{fmtCompactAmount(pool.quoteBalance)}</dd></div>
      <div><dt>1k 买 / 卖价</dt><dd className="num">{fmtRatio(pool.spotBuyPrice)} / {fmtRatio(pool.spotSellPrice)}</dd></div>
      <div><dt>1k 中间价 / 点差</dt><dd className="num">{fmtRatio(pool.spotMidPrice)} · {fmtBps(pool.spotSpreadBps)}</dd></div>
    </dl>

    <div className="table-wrap">
      <table className="data apyx-table apyx-tier-table">
        <thead>
          <tr>
            <th>档位数量</th>
            <th className="num">买 {pool.baseSymbol}（投 {pool.quoteSymbol}）</th>
            <th className="num">买滑点</th>
            <th className="num">卖 {pool.baseSymbol}（换 {pool.quoteSymbol}）</th>
            <th className="num">卖滑点</th>
          </tr>
        </thead>
        <tbody>
          {pool.tiers.length === 0 ? (
            <tr><td colSpan={5}><TableEmpty>暂无分档深度报价</TableEmpty></td></tr>
          ) : pool.tiers.map(tier => (
            <tr key={tier.amount}>
              <td className="num">{fmtCompactAmount(tier.amount)}</td>
              <td className="num">
                {tier.buyAvailable ? fmtRatio(tier.buyEffPrice) : <span className="apyx-pill warn">不可用</span>}
              </td>
              <td className={`num${(tier.buySlippageBps ?? 0) >= 100 ? ' apyx-num-warn' : ''}`}>
                {tier.buyAvailable ? fmtBps(tier.buySlippageBps) : '—'}
              </td>
              <td className="num">
                {tier.sellAvailable ? fmtRatio(tier.sellEffPrice) : <span className="apyx-pill warn">不可用</span>}
              </td>
              <td className={`num${(tier.sellSlippageBps ?? 0) >= 100 ? ' apyx-num-warn' : ''}`}>
                {tier.sellAvailable ? fmtBps(tier.sellSlippageBps) : '—'}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  </div>;
}

export function ApyxPage({ tab, onExpired }: { tab: ApyxTab; onExpired: () => void }) {
  const [{ range, chartTab }, changeChart] = useListFilters('apyx.chart', {
    range: ['7d', '24h', '30d', '90d', 'all'], chartTab: ['ratios', 'prices', 'morpho'],
  });
  const [refreshing, setRefreshing] = useState(false);
  const [refreshNote, setRefreshNote] = useState<string | null>(null);
  const refreshAbortRef = useRef<AbortController | null>(null);
  const [offlineVaultPin, setOfflineVaultPin] = useState<VaultBinding | null>(readVaultBinding);
  const [offlineFlashPin, setOfflineFlashPin] = useState<FlashLoopVaultBinding | null>(readFlashLoopBinding);
  // 提升至 ApyxPage 的纯浏览器内存部署临时态（零服务端数据，401 卸载子页签或切页时不丢失未备份热私钥与刚部署的 profile.json）
  const [cowDeploySession, setCowDeploySession] = useState<DeploySessionMemory>(() => ({ ...EMPTY_DEPLOY_SESSION }));
  const [loopDeploySession, setLoopDeploySession] = useState<DeploySessionMemory>(() => ({ ...EMPTY_DEPLOY_SESSION }));

  useEffect(() => {
    const unsubVault = subscribeVaultBinding(setOfflineVaultPin);
    const unsubFlash = subscribeFlashLoopBinding(setOfflineFlashPin);
    return () => {
      unsubVault();
      unsubFlash();
      refreshAbortRef.current?.abort();
    };
  }, []);

  // #85 P1-1：若本机存在已固定冷钱包身份，在在线且已鉴权时后台预加载对应离线应急台分包，
  // 确保后续服务端宕机或 401 过期后切入 wallet/flash-loop 可直接命中模块缓存；即使未能预加载亦由静态保底入口兜底。
  useEffect(() => {
    if (offlineVaultPin) void import('./ApyxVaultOwnerPanel.tsx').catch(() => {});
  }, [offlineVaultPin]);
  useEffect(() => {
    if (offlineFlashPin) void import('./ApyxLoopVaultPanel.tsx').catch(() => {});
  }, [offlineFlashPin]);

  const live = useLiveResource<ApyxSnapshotView>(APYX_SNAPSHOT_PATH, {
    intervalMs: APYX_POLL_MS,
    timeoutMs: APYX_READ_TIMEOUT_MS,
    parse: parseApyxSnapshot,
    retain: apyxRetention,
    onExpired,
  });

  const histLive = useLiveResource<ApyxHistoryView>(`${APYX_HISTORY_PATH}?range=${range}`, {
    intervalMs: tab === 'monitor' ? APYX_HISTORY_POLL_MS : null,
    timeoutMs: APYX_READ_TIMEOUT_MS,
    enabled: tab === 'monitor',
    parse: parseApyxHistory,
    retain: apyxHistoryRetention,
    onExpired,
  });

  const execLive = useLiveResource<ApyxExecStateView>(`${APYX_EXEC_BASE}/state`, {
    intervalMs: tab === 'trade' || tab === 'wallet' ? 4_000 : 15_000,
    timeoutMs: 10_000,
    onExpired,
  });
  const flashLive = useLiveResource<FlashLoopStateView>(`${APYX_FLASH_LOOP_BASE}/state`, {
    intervalMs: tab === 'flash-loop' ? FLASH_LOOP_POLL_MS : FLASH_LOOP_BACKGROUND_POLL_MS,
    timeoutMs: 10_000,
    onExpired,
  });
  const now = useCoarseNow(10_000, live.receivedAt);

  const handleRefresh = useCallback(async () => {
    if (refreshing) return;
    setRefreshing(true);
    setRefreshNote(null);
    refreshAbortRef.current?.abort();
    const controller = new AbortController();
    refreshAbortRef.current = controller;
    try {
      const res = await api<ApyxRefreshResult>(APYX_REFRESH_PATH, { body: {}, timeoutMs: 25_000, signal: controller.signal });
      if (controller.signal.aborted) return;
      if (res?.snapshot) {
        live.commit(parseApyxSnapshot(res.snapshot));
      } else {
        await live.refresh();
      }
      void histLive.refresh();
      if (res && res.refreshed === false) {
        const secs = Math.max(1, Math.ceil(res.cooldownRemainingMs / 1_000));
        setRefreshNote(`手动刷新冷却中，${secs} 秒后可再次强制采集（已返回最新快照）`);
      }
    } catch (error) {
      if (controller.signal.aborted) return;
      if (error instanceof ApiError && error.status === 401) {
        onExpired();
        return;
      }
      setRefreshNote(error instanceof Error ? `手动刷新失败：${error.message}` : '手动刷新失败');
    } finally {
      if (refreshAbortRef.current === controller) {
        refreshAbortRef.current = null;
        setRefreshing(false);
      }
    }
  }, [refreshing, live, histLive, onExpired]);

  const execState = execLive.data;
  const flashState = flashLive.data;
  const cowConfigured = Boolean(execState?.wallet.configured);
  const flashConfigured = Boolean(flashState?.wallet.configured);
  useEffect(() => {
    if (!cowConfigured) return;
    setCowDeploySession(prev => (
      prev.operatorPrivateKey || prev.lastDeployed || prev.autoBind.status !== 'idle' || prev.customKeyMode || prev.rpcUrl
        ? { ...EMPTY_DEPLOY_SESSION }
        : prev
    ));
  }, [cowConfigured]);
  useEffect(() => {
    if (!flashConfigured) return;
    setLoopDeploySession(prev => (
      prev.operatorPrivateKey || prev.lastDeployed || prev.autoBind.status !== 'idle' || prev.customKeyMode || prev.rpcUrl || prev.wsRpcUrl
        ? { ...EMPTY_DEPLOY_SESSION }
        : prev
    ));
  }, [flashConfigured]);
  const flashOtherModuleOperators = useMemo(
    () => [
      execState?.wallet.operatorAddress,
      execState?.wallet.vaultAddress,
      execState?.wallet.mode === 'eoa' ? execState.wallet.address : null,
    ],
    [execState?.wallet.operatorAddress, execState?.wallet.vaultAddress, execState?.wallet.mode, execState?.wallet.address],
  );
  const cowOtherModuleOperators = useMemo(
    () => [flashState?.wallet.operatorAddress, flashState?.wallet.vaultAddress],
    [flashState?.wallet.operatorAddress, flashState?.wallet.vaultAddress],
  );

  if (tab === 'monitor' && !live.data) {
    if (live.status === 'error' || live.status === 'offline') {
      return <StatePanel kind="error" title="无法读取 Apyx 监控数据" detail={live.error?.message ?? '网络离线'}>
        <button type="button" className="button secondary" onClick={() => void live.refresh()}>重试</button>
      </StatePanel>;
    }
    return <StatePanel kind="loading" title="正在读取 Apyx 链上与 Morpho 状态…" />;
  }

  const snap = live.data;
  const localStale = snap !== null && live.receivedAt !== null && now - live.receivedAt > apyxStaleAfterMs(snap);
  const isSnapshotStale = Boolean(snap?.stale || localStale);
  const syncingCached = live.cached === true && live.status === 'loading' && !live.error;
  const showCachedSyncBanner = syncingCached && (live.receivedAt === null || now - live.receivedAt > APYX_POLL_MS);
  const zone = zoneMeta(snap?.ratios.zone ?? 'unknown');

  const maxMorphoUtil = snap
    ? snap.morpho.markets.reduce<number | null>(
      (acc, m) => (m.utilization !== null && (acc === null || m.utilization > acc) ? m.utilization : acc),
      null,
    )
    : null;
  const morphoHasFallback = Boolean(snap?.morpho.markets.some(m => m.source === 'onchain_fallback'));
  const morphoDiscoveryPartial = snap?.sources.morpho.ok && snap.sources.morpho.discoveryComplete === false;
  const morphoNote = morphoDiscoveryPartial ? snap.sources.morpho.detail ?? snap.sources.morpho.error : snap?.sources.morpho.error;
  // 页头只列出不正常的数据源，全部正常时合并成一枚胶囊。
  const sourceIssues = (snap ? [
    {
      tone: !snap.sources.rpc.ok || isSnapshotStale || live.status === 'offline' || live.error ? 'err' : syncingCached ? 'warn' : 'ok',
      label: `ETH RPC ${snap.blockNumber ? `#${snap.blockNumber}` : '未就绪'}`,
    },
    {
      tone: snap.protocol.cappedCr === null ? 'muted' : snap.protocol.cappedCrOffHours ? 'warn' : 'ok',
      label: `官方 CR ${snap.protocol.cappedCr === null ? '无数据' : snap.protocol.cappedCrOffHours ? '休市暂停' : '活跃'}`,
    },
    morphoDiscoveryPartial ? { tone: 'warn', label: 'Morpho 市场不全' } : {
      tone: snap.sources.morpho.ok ? (morphoHasFallback ? 'warn' : 'ok') : 'err',
      label: `Morpho ${snap.sources.morpho.ok ? (morphoHasFallback ? '链上兜底' : '正常') : '异常'}`,
    },
    {
      tone: snap.sources.strc.ok ? 'ok' : snap.sources.strc.error ? 'err' : 'muted',
      label: `STRC ${snap.sources.strc.ok ? '正常' : snap.sources.strc.error ? '异常' : '未接入'}`,
    },
    {
      tone: snap.storage.degraded ? 'warn' : snap.storage.persisted ? 'ok' : 'muted',
      label: `历史库 ${snap.storage.degraded ? '内存降级' : snap.storage.persisted ? 'SQLite' : '内存中'}`,
    },
    ...(snap.alertsSummary?.enabled && !snap.alertsSummary.swapScanOk ? [{ tone: 'warn', label: '飞书监控扫描异常' }] : []),
  ] : []).filter(item => item.tone !== 'ok');

  return <section className="panel apyx-panel" aria-label="Apyx 监控与执行" data-apyx>
    <div className="section-head apyx-head">
      <div>
        <h1>Apyx</h1>
      </div>
      <div className="apyx-head-right">
        <div className="apyx-health-strip" role="status" aria-label="数据源与执行状态">
          {execState ? <>
            <span className={`apyx-pill ${EXEC_STATUS_TONES[execState.status]}`}>
              执行 {EXEC_STATUS_LABELS[execState.status]}（{execState.mode === 'live' ? '实盘' : '观察'}）
            </span>
            {execState.autoResume?.state === 'pending' ? (
              <span className="apyx-pill warn">恢复核验中</span>
            ) : null}
            {execState.wallet.mode === 'vault' && execState.wallet.vault?.paused ? (
              <span className="apyx-pill err">Vault 已锁定</span>
            ) : null}
          </> : null}
          {flashState ? <>
            <span className={`apyx-pill ${FLASH_LOOP_STATUS_TONES[flashState.status]}`}>
              循环贷 {FLASH_LOOP_STATUS_LABELS[flashState.status]}（{flashState.mode === 'live' ? '实盘' : '观察'}）
            </span>
            {flashState.autoResume?.state === 'pending' ? (
              <span className="apyx-pill warn">循环贷恢复核验中</span>
            ) : null}
            {flashState.wallet.onchain?.vaultState?.paused ? (
              <span className="apyx-pill err">循环贷金库已锁定</span>
            ) : null}
          </> : null}
          {snap ? (sourceIssues.length === 0
            ? <span className="apyx-pill ok">数据源正常</span>
            : sourceIssues.map(item => <span key={item.label} className={`apyx-pill ${item.tone}`}>{item.label}</span>)
          ) : null}
          {snap?.alertsSummary && !snap.alertsSummary.enabled ? <span className="apyx-pill muted">飞书监控未开启</span> : null}
        </div>
        <button
          type="button"
          className="button secondary apyx-refresh-btn"
          disabled={refreshing}
          onClick={() => void handleRefresh()}
        >
          <RefreshCw size={14} className={refreshing ? 'spin' : undefined} aria-hidden="true" />
          <span>{refreshing ? '采集中…' : '立即刷新'}</span>
        </button>
      </div>
    </div>

    <nav className="apyx-nav-tabs" aria-label="Apyx 功能页签">
      {APYX_TABS.map(item => (
        <a key={item.id} href={apyxHref(item.id)} className="apyx-nav-tab" aria-current={tab === item.id ? 'page' : undefined}>
          {item.label}
        </a>
      ))}
    </nav>

    <DomainTradeRecovery domain="apyx" onAcknowledged={() => { void execLive.refresh(); void flashLive.refresh(); }} />

    {tab === 'flash-loop' ? (
      flashState ? (
        <LazyBoundary key={tab} what="apyUSD 循环贷页签" className="panel-note err">
          <Suspense fallback={<StatePanel kind="loading" title="正在加载 apyUSD 循环贷工作台…" />}>
            <ApyxFlashLoopTab
              state={flashState}
              liveError={flashLive.error?.message ?? null}
              otherModuleOperators={flashOtherModuleOperators}
              deploySession={loopDeploySession}
              onDeploySessionChange={setLoopDeploySession}
              onRefresh={async () => { await flashLive.refresh(); }}
              onCommit={flashLive.commit}
              onExpired={onExpired}
            />
          </Suspense>
        </LazyBoundary>
      ) : flashLive.status === 'error' || flashLive.status === 'offline' ? (
        <div className="apyx-body">
          <StatePanel kind="error" title="无法读取 apyUSD 循环贷状态" detail={flashLive.error?.message ?? '循环贷引擎不可用或网络离线'}>
            <button type="button" className="button secondary" onClick={() => void flashLive.refresh()}>重试</button>
          </StatePanel>
          <ApyxDeployMemoryBackup kind="loop" session={loopDeploySession} onRetryRefresh={() => void flashLive.refresh()} />
          {offlineFlashPin ? (
            <LazyBoundary
              key={`${tab}-offline`}
              what="循环贷冷钱包应急恢复台"
              className="panel-note err"
              fallback={<ApyxOfflineEmergencyFallback kind="loop" binding={offlineFlashPin} />}
            >
              <Suspense fallback={<StatePanel kind="loading" title="正在载入循环贷冷钱包应急恢复台…" />}>
                <ApyxLoopVaultPanel
                  key={`offline-${JSON.stringify(offlineFlashPin)}`}
                  state={makeOfflineFlashState(offlineFlashPin)}
                  binding={offlineFlashPin}
                  liveError={flashLive.error?.message ?? '后端服务不可达'}
                  offlineEmergency
                  latestQuote={null}
                  onRememberBinding={pin => {
                    saveFlashLoopBinding(pin);
                    setOfflineFlashPin(pin);
                  }}
                  onRotationPinSaved={setOfflineFlashPin}
                  onClearBinding={() => {
                    clearFlashLoopBinding();
                    setOfflineFlashPin(null);
                  }}
                  onRefresh={async () => { await flashLive.refresh(); }}
                  onExpired={onExpired}
                  onCopy={copyTextSafe}
                />
              </Suspense>
            </LazyBoundary>
          ) : null}
        </div>
      ) : <StatePanel kind="loading" title="正在加载 apyUSD 循环贷状态…" />
    ) : tab === 'trade' ? (
      execState ? (
        <LazyBoundary key={tab} what="Apyx CoW 执行页签" className="panel-note err">
          <Suspense fallback={<StatePanel kind="loading" title="正在加载 Apyx CoW 执行工作台…" />}>
            <ApyxTradeTab state={execState} liveError={execLive.error?.message ?? null} onRefresh={async () => { await execLive.refresh(); }} onCommit={execLive.commit} onExpired={onExpired} />
          </Suspense>
        </LazyBoundary>
      ) : execLive.status === 'error' || execLive.status === 'offline' ? (
        <StatePanel kind="error" title="无法读取 Apyx 执行状态" detail={execLive.error?.message ?? '执行面不可用或网络离线'}>
          <button type="button" className="button secondary" onClick={() => void execLive.refresh()}>重试</button>
        </StatePanel>
      ) : <StatePanel kind="loading" title="正在加载 Apyx CoW 执行状态…" />
    ) : tab === 'wallet' ? (
      execState ? (
        <LazyBoundary key={tab} what="Apyx 热钱包与授权页签" className="panel-note err">
          <Suspense fallback={<StatePanel kind="loading" title="正在加载热钱包与授权工作台…" />}>
            <ApyxWalletTab
              state={execState}
              apyVaultRate={snap?.protocol.apyVaultRate ?? null}
              liveError={execLive.error?.message ?? null}
              otherModuleOperators={cowOtherModuleOperators}
              deploySession={cowDeploySession}
              onDeploySessionChange={setCowDeploySession}
              onRefresh={async () => { await execLive.refresh(); }}
              onCommit={execLive.commit}
              onExpired={onExpired}
            />
          </Suspense>
        </LazyBoundary>
      ) : execLive.status === 'error' || execLive.status === 'offline' ? (
        <div className="apyx-body">
          <StatePanel kind="error" title="无法读取 Apyx 热钱包状态" detail={execLive.error?.message ?? '执行面不可用'}>
            <button type="button" className="button secondary" onClick={() => void execLive.refresh()}>重试</button>
          </StatePanel>
          <ApyxDeployMemoryBackup kind="cow" session={cowDeploySession} onRetryRefresh={() => void execLive.refresh()} />
          {offlineVaultPin ? (
            <LazyBoundary
              key={`${tab}-offline`}
              what="CoW 冷钱包应急恢复台"
              className="panel-note err"
              fallback={<ApyxOfflineEmergencyFallback kind="cow" binding={offlineVaultPin} />}
            >
              <Suspense fallback={<StatePanel kind="loading" title="正在载入 CoW 冷钱包应急恢复台…" />}>
                <ApyxVaultOwnerPanel
                  key={`offline-${JSON.stringify(offlineVaultPin)}`}
                  state={makeOfflineExecState(offlineVaultPin)}
                  binding={offlineVaultPin}
                  liveError={execLive.error?.message ?? '后端服务不可达'}
                  offlineEmergency
                  onRefresh={async () => { await execLive.refresh(); }}
                  onExpired={onExpired}
                  onCopy={copyTextSafe}
                />
              </Suspense>
            </LazyBoundary>
          ) : null}
        </div>
      ) : <StatePanel kind="loading" title="正在加载热钱包与授权状态…" />
    ) : tab === 'history' ? (
      <LazyBoundary key={tab} what="Apyx 成交记录页签" className="panel-note err">
        <Suspense fallback={<StatePanel kind="loading" title="正在加载成交记录…" />}>
          <ApyxHistoryTab onExpired={onExpired} />
        </Suspense>
      </LazyBoundary>
    ) : snap ? <>

    {live.error ? <p className="panel-note err">页面轮询失败：{live.error.message}（停留在 {clock(live.receivedAt)}）</p> : null}
    {!live.error && live.status === 'offline' ? (
      <p className="panel-note err">网络离线（当前展示 {clock(live.receivedAt)} 缓存）</p>
    ) : showCachedSyncBanner ? (
      <p className="panel-note">正在后台同步最新链上快照（当前展示 {clock(live.receivedAt)} 缓存）…</p>
    ) : null}
    {refreshNote ? <p className="panel-note">{refreshNote}</p> : null}
    {isSnapshotStale ? <p className="panel-note err">链上快照已过期（最近成功：{fmtAge(snap.sources.rpc.at, now)}），请核查 RPC 状态或稍后重试。</p> : null}
    {snap.sources.rpc.error ? <p className="panel-note err">ETH RPC 异常：{snap.sources.rpc.error}</p> : null}
    {morphoNote ? <p className="panel-note">Morpho 提示：{morphoNote}</p> : null}
    {snap.sources.strc.error ? <p className="panel-note">STRC 对照提示：{snap.sources.strc.error}</p> : null}
    {snap.storage.degraded && snap.storage.error ? <p className="panel-note err">{snap.storage.error}</p> : null}
    {snap.protocol.cappedCrOffHours ? (
      <p className="panel-note">
        官方 CR 上次更新于 {fmtAge(snap.protocol.cappedCrUpdatedAt, now)}（美股休市期间暂停更新）
        {snap.protocol.estimatedLiveCr !== null ? '，当前理论值按 STRC 永续价格实时折算。' : '，且暂缺 STRC 永续价格或 CR 更新时刻的 STRC 基准价，无法估算理论值。'}
      </p>
    ) : null}
    {snap.protocol.cappedCrAtCap ? (
      <p className="panel-note">官方 CR 已达 1.00 上限，理论值偏保守。</p>
    ) : null}

    <div className="apyx-kpis">
      <div className="apyx-kpi">
        <div className="apyx-kpi-top">
          <span>apxUSD 市场价</span>
          <span className={`apyx-pill ${zone.tone}`}>{zone.label}</span>
        </div>
        <strong className="num">{fmtUsdPrice(snap.curves.apxUsdc.spotMidPrice)}</strong>
        <small>
          {snap.ratios.apxToEstimatedCrDiscountPct !== null ? `比理论值 ${fmtSignedPct(snap.ratios.apxToEstimatedCrDiscountPct)} · ` : ''}
          比官方 CR {fmtSignedPct(snap.ratios.apxToCrDiscountPct)}（区间按此划分）
        </small>
      </div>

      <div className="apyx-kpi">
        <div className="apyx-kpi-top">
          <span>理论值（实时理论 CR）</span>
          <span className="apyx-kpi-tag">STRC 较 CR 更新时 {fmtSignedPct(snap.protocol.strcVsRefPct)}</span>
        </div>
        <strong className="num">{fmtRatio(snap.protocol.estimatedLiveCr)}</strong>
        <small>
          官方 CR {fmtRatio(snap.protocol.cappedCr)}（{fmtAge(snap.protocol.cappedCrUpdatedAt, now)}）{snap.protocol.estimatedLiveCr !== null ? ` · 按 STRC 涨跌的 ${Math.round(snap.protocol.estimatedLiveBeta * 100)}% 折算` : ''}
        </small>
      </div>

      <div className="apyx-kpi">
        <div className="apyx-kpi-top">
          <span>apyUSD 金库折价</span>
        </div>
        <strong className="num">{fmtSignedPct(snap.ratios.apyToVaultDiscountPct)}</strong>
        <small>
          市价 {fmtUsdPrice(snap.ratios.apyImpliedUsd)} · 官方净值 {fmtUsdPrice(snap.protocol.apyOfficialNavUsd)}（{fmtSignedPct(snap.ratios.apyToOfficialNavDiscountPct)}）
        </small>
      </div>

      <div className="apyx-kpi">
        <div className="apyx-kpi-top">
          <span>Morpho 闪电贷上限</span>
          {maxMorphoUtil !== null ? (
            <span className={`apyx-pill ${maxMorphoUtil >= 0.9 ? 'err' : maxMorphoUtil >= 0.85 ? 'warn' : 'ok'}`}>
              峰值利用 {fmtFractionPct(maxMorphoUtil, 1)}
            </span>
          ) : null}
        </div>
        <strong className="num">{fmtCompactAmount(snap.morpho.flashLoanCaps.apyUsd)} apyUSD</strong>
        <small>约 {fmtCompactUsd(snap.morpho.flashLoanCaps.apyUsdValueUsd)}</small>
      </div>
    </div>

    <div className="apyx-body">
      <ApyxAlertsPanel
        summary={snap.alertsSummary}
        onExpired={onExpired}
        onSaved={() => { void live.refresh(); }}
      />

      <ApyxCharts
        history={histLive.data}
        loading={histLive.status === 'loading'}
        error={histLive.error ? histLive.error.message : null}
        range={range}
        tab={chartTab}
        onRangeChange={range => changeChart({ range })}
        onTabChange={chartTab => changeChart({ chartTab })}
      />

      <section className="apyx-card" aria-label="Curve 流动性与滑点">
        <div className="apyx-card-head">
          <h3>Curve 池深与滑点</h3>
        </div>
        <div className="apyx-grid-2">
          <CurvePoolCard pool={snap.curves.apxUsdc} />
          <CurvePoolCard pool={snap.curves.apyApx} />
        </div>
      </section>

      <section className="apyx-card" aria-label="Morpho Blue 借贷池与闪电贷">
        <div className="apyx-card-head">
          <h3>Morpho 借贷池</h3>
          <div className="apyx-pill-row">
            <span className="apyx-pill muted">闪电贷上限 apxUSD {fmtCompactAmount(snap.morpho.flashLoanCaps.apxUsd)}</span>
            <span className="apyx-pill muted">USDC {fmtCompactAmount(snap.morpho.flashLoanCaps.usdc)}</span>
          </div>
        </div>
        <div className="table-wrap">
          <table className="data apyx-table apyx-morpho-table">
            <thead>
              <tr>
                <th>市场（抵押 / 借出）</th>
                <th className="num">LLTV</th>
                <th className="num">总供给</th>
                <th className="num">总借出</th>
                <th className="num">可借流动</th>
                <th className="num">利用率</th>
                <th className="num">借款年化</th>
                <th className="num">存款年化</th>
                <th className="num">预言机价 / 偏离</th>
              </tr>
            </thead>
            <tbody>
              {snap.morpho.markets.length === 0 ? (
                <tr><td colSpan={9}><TableEmpty>暂未读取到 Morpho 市场数据</TableEmpty></td></tr>
              ) : snap.morpho.markets.map(m => {
                const highUtil = (m.utilization ?? 0) >= 0.9;
                const midUtil = !highUtil && (m.utilization ?? 0) >= 0.85;
                const showUsd = m.rpcPriceAt === undefined || (
                  snap.sources.rpc.ok && !isSnapshotStale && now - m.rpcPriceAt <= apyxStaleAfterMs(snap)
                );
                return <tr key={m.marketId}>
                  <td>
                    <div className="apyx-market-cell">
                      <strong>{m.label}</strong>
                      <span className={`apyx-pill ${m.source === 'onchain_fallback' ? 'warn' : m.source === 'onchain_irm' ? 'ok' : 'muted'}`}>
                        {m.source === 'onchain_fallback' ? '链上兜底' : m.source === 'onchain_irm' ? '链上 IRM' : 'Morpho API'}
                      </span>
                    </div>
                    <small className="apyx-cell-sub">{fmtShortAddr(m.marketId)}</small>
                    {showUsd && m.rpcPriceAt !== undefined ? <small className="apyx-cell-sub">美元估值用 RPC 报价 · {fmtDateTime(m.rpcPriceAt)}</small> : null}
                  </td>
                  <td className="num">{fmtFractionPct(m.lltv, 0)}</td>
                  <td className="num">
                    {fmtCompactAmount(m.supplyAssets)} {m.loanSymbol}
                    {showUsd && m.supplyUsd !== null ? <small className="apyx-cell-sub">{fmtCompactUsd(m.supplyUsd)}</small> : null}
                  </td>
                  <td className="num">
                    {fmtCompactAmount(m.borrowAssets)} {m.loanSymbol}
                    {showUsd && m.borrowUsd !== null ? <small className="apyx-cell-sub">{fmtCompactUsd(m.borrowUsd)}</small> : null}
                  </td>
                  <td className="num">
                    {fmtCompactAmount(m.liquidityAssets)} {m.loanSymbol}
                    {showUsd && m.liquidityUsd !== null ? <small className="apyx-cell-sub">{fmtCompactUsd(m.liquidityUsd)}</small> : null}
                  </td>
                  <td className="num">
                    <span className={`apyx-pill ${highUtil ? 'err' : midUtil ? 'warn' : 'ok'}`}>
                      {fmtFractionPct(m.utilization, 2)}
                    </span>
                  </td>
                  <td className={`num${(m.borrowApy ?? 0) >= 0.25 ? ' apyx-num-warn' : ''}`}>{fmtFractionPct(m.borrowApy, 2)}</td>
                  <td className="num">{fmtFractionPct(m.supplyApy, 2)}</td>
                  <td className="num">
                    {fmtRatio(m.oraclePrice)}
                    {m.oracleVsSpotPct !== null ? (
                      <small className={`apyx-cell-sub${Math.abs(m.oracleVsSpotPct) >= 3 ? ' apyx-num-warn' : ''}`}>
                        vs 现货 {fmtSignedPct(m.oracleVsSpotPct)}
                      </small>
                    ) : null}
                  </td>
                </tr>;
              })}
            </tbody>
          </table>
        </div>
      </section>

      <section className="apyx-card" aria-label="STRC 永续合约对照">
        <div className="apyx-card-head">
          <h3>STRC 永续</h3>
          <span className="apyx-pill muted">主参考：{snap.strc.primaryVenue ? venueDisplayName(snap.strc.primaryVenue) : '—'}</span>
        </div>
        <div className="table-wrap">
          <table className="data apyx-table">
            <thead>
              <tr>
                <th>交易所</th>
                <th>合约代码</th>
                <th className="num">标记价</th>
                <th className="num">买一 / 卖一</th>
                <th className="num">盘口点差</th>
                <th className="num">年化资金费</th>
                <th className="num">结算周期</th>
                <th className="num">更新</th>
              </tr>
            </thead>
            <tbody>
              {snap.strc.venues.length === 0 ? (
                <tr><td colSpan={8}><TableEmpty>暂无新鲜 STRC 永续报价（开启行情监控永续采集后将自动复用多所实时流）</TableEmpty></td></tr>
              ) : snap.strc.venues.map(v => (
                <tr key={`${v.venue}:${v.symbol}`}>
                  <td><strong>{venueDisplayName(v.venue)}</strong></td>
                  <td className="apyx-mono">{v.symbol}</td>
                  <td className="num">{fmtUsdPrice(v.markPrice, 2)}</td>
                  <td className="num">{v.bid !== null && v.ask !== null ? `${v.bid.toFixed(2)} / ${v.ask.toFixed(2)}` : '—'}</td>
                  <td className="num">{fmtBps(v.spreadBps)}</td>
                  <td className={`num${(v.fundingAnnualized ?? 0) < 0 ? ' apyx-num-err' : (v.fundingAnnualized ?? 0) > 0 ? ' apyx-num-ok' : ''}`}>
                    {fmtSignedFractionPct(v.fundingAnnualized, 1)}
                  </td>
                  <td className="num">{v.fundingIntervalHours !== null ? `${v.fundingIntervalHours}h` : '未知'}</td>
                  <td className="num">{fmtAge(v.updatedAt, now)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>

      <details className="apyx-details">
        <summary>
          <ChevronDown size={15} aria-hidden="true" />
          <span>更多指标：供给、全部比率与 128 天参考带</span>
        </summary>
        <div className="apyx-details-body">
        <div className="apyx-grid-2">
          <section className="apyx-card" aria-label="协议与预言机参数">
            <div className="apyx-card-head">
              <h3>供给与预言机</h3>
              <span className="apyx-mono-sub">区块更新 {fmtDateTime(snap.blockTimestamp)}</span>
            </div>
            <dl className="apyx-kv-grid">
              <div><dt>apxUSD 总供给</dt><dd className="num">{fmtCompactAmount(snap.protocol.apxTotalSupply)}</dd></div>
              <div><dt>apyUSD 总供给</dt><dd className="num">{fmtCompactAmount(snap.protocol.apyTotalSupply)}</dd></div>
              <div><dt>金库锁定 apxUSD</dt><dd className="num">{fmtCompactAmount(snap.protocol.apyTotalAssetsInApx)} ({fmtPct100(snap.protocol.stakedSharePct, 1)})</dd></div>
              <div><dt>ERC-4626 兑换率</dt><dd className="num">1 apyUSD = {fmtRatio(snap.protocol.apyVaultRate)} apxUSD</dd></div>
              <div><dt>Chainlink Capped CR</dt><dd className="num">{fmtRatio(snap.protocol.cappedCr, 6)}（{fmtAge(snap.protocol.cappedCrUpdatedAt, now)}）</dd></div>
              <div><dt>理论 apyUSD 官方净值</dt><dd className="num">{fmtUsdPrice(snap.protocol.apyOfficialNavUsd)}</dd></div>
              <div><dt>Chainlink STRC / USD</dt><dd className="num">{fmtUsdPrice(snap.protocol.strcOracleUsd, 2)}（{fmtAge(snap.protocol.strcOracleUpdatedAt, now)}）</dd></div>
              <div>
                <dt>实时理论 CR</dt>
                <dd className="num">
                  {snap.protocol.estimatedLiveCr !== null
                    ? `${fmtRatio(snap.protocol.estimatedLiveCr, 6)}（STRC 较 CR 更新时 ${fmtSignedPct(snap.protocol.strcVsRefPct)}，基准 ${fmtUsdPrice(snap.protocol.strcRefUsd, 2)}）`
                    : (snap.strc.markPrice === null ? '暂缺新鲜 STRC 永续报价' : '暂缺 CR 更新时刻的 STRC 基准价')}
                </dd>
              </div>
            </dl>
          </section>
  
          <section className="apyx-card" aria-label="脱锚比率矩阵">
            <div className="apyx-card-head">
              <h3>全部比率</h3>
              <span className={`apyx-pill ${zone.tone}`}>{zone.label}</span>
            </div>
            <div className="table-wrap">
              <table className="data apyx-table">
                <thead>
                  <tr>
                    <th>比率指标</th>
                    <th className="num">当前比值</th>
                    <th className="num">偏离 / 折溢价</th>
                  </tr>
                </thead>
                <tbody>
                  <tr>
                    <td><strong>apxUSD / Capped CR</strong><small className="apyx-cell-sub">核心脱锚主锚</small></td>
                    <td className="num"><strong>{fmtRatio(snap.ratios.apxToCr)}</strong></td>
                    <td className={`num${(snap.ratios.apxToCrDiscountPct ?? 0) <= -6 ? ' apyx-num-err' : (snap.ratios.apxToCrDiscountPct ?? 0) <= -2.25 ? ' apyx-num-warn' : ''}`}>
                      {fmtSignedPct(snap.ratios.apxToCrDiscountPct)}
                    </td>
                  </tr>
                  <tr>
                    <td>apxUSD / 实时理论 CR<small className="apyx-cell-sub">按 STRC 永续折算</small></td>
                    <td className="num">{fmtRatio(snap.ratios.apxToEstimatedCr)}</td>
                    <td className="num">{fmtSignedPct(snap.ratios.apxToEstimatedCrDiscountPct)}</td>
                  </tr>
                  <tr>
                    <td>apyUSD / 金库净值<small className="apyx-cell-sub">反映 20 天解锁冷却折价</small></td>
                    <td className="num">{fmtRatio(snap.ratios.apyToVault)}</td>
                    <td className="num">{fmtSignedPct(snap.ratios.apyToVaultDiscountPct)}</td>
                  </tr>
                  <tr>
                    <td>apyUSD 隐含价 / 官方净值<small className="apyx-cell-sub">两层脱锚叠加（CR × 金库）</small></td>
                    <td className="num">{fmtRatio(snap.ratios.apyToOfficialNav)}</td>
                    <td className="num">{fmtSignedPct(snap.ratios.apyToOfficialNavDiscountPct)}</td>
                  </tr>
                  <tr>
                    <td>apxUSD / (STRC 永续 ÷ 100)<small className="apyx-cell-sub">仅作对照，非协议锚定对象</small></td>
                    <td className="num">{fmtRatio(snap.ratios.apxToStrc100)}</td>
                    <td className="num">{fmtSignedPct(snap.ratios.apxToStrc100DiscountPct)}</td>
                  </tr>
                </tbody>
              </table>
            </div>
            <p className="apyx-ref-foot">
              距 128 天中位 {fmtSignedPct(snap.ratios.reversionToMedianPct)} · 参考带：常态中位 {snap.reference.calmMedian} · 全部中位 {snap.reference.median128d} · 压力中位 {snap.reference.stressMedian} · P5 低点 {snap.reference.p5Dip} · 关注 &lt;{snap.reference.dipTrigger} · 极端 &lt;{snap.reference.extremeDip}
            </p>
          </section>
        </div>
        </div>
      </details>
      <details className="apyx-details">
        <summary>
          <ChevronDown size={15} aria-hidden="true" />
          <span>合约地址与锚定说明</span>
        </summary>
        <div className="apyx-details-body">
          <p>
            <code>apxUSD</code> 不直接锚定 <code>STRC / 100</code>，合理价格以官方 CR（链上 Chainlink <code>Capped CR</code>，封顶 1.00）为准。
            <code>apyUSD</code> 是带 20 天解锁期的收益凭证，它的折价叠加了 apxUSD 折价与金库折价两层。
          </p>
          <dl className="apyx-addr-grid">
            <div><dt>apxUSD</dt><dd className="apyx-mono">{APYX_CONTRACTS.apxUsd}</dd></div>
            <div><dt>apyUSD (ERC-4626)</dt><dd className="apyx-mono">{APYX_CONTRACTS.apyUsd}</dd></div>
            <div><dt>Chainlink Capped CR</dt><dd className="apyx-mono">{APYX_CONTRACTS.crOracle}</dd></div>
            <div><dt>Chainlink STRC / USD</dt><dd className="apyx-mono">{APYX_CONTRACTS.strcOracle}</dd></div>
            <div><dt>Curve apxUSD / USDC</dt><dd className="apyx-mono">{APYX_CONTRACTS.curveApxUsdc}</dd></div>
            <div><dt>Curve apyUSD / apxUSD</dt><dd className="apyx-mono">{APYX_CONTRACTS.curveApyApx}</dd></div>
            <div><dt>Morpho Blue 单例</dt><dd className="apyx-mono">{APYX_CONTRACTS.morphoBlue}</dd></div>
            <div><dt>Multicall3</dt><dd className="apyx-mono">{APYX_CONTRACTS.multicall3}</dd></div>
            <div><dt>CoW GPv2Settlement</dt><dd className="apyx-mono">{COW_CONTRACTS.settlement}</dd></div>
            <div><dt>CoW GPv2VaultRelayer</dt><dd className="apyx-mono">{COW_CONTRACTS.vaultRelayer}</dd></div>
          </dl>
        </div>
      </details>
    </div>
    </> : null}
  </section>;
}
