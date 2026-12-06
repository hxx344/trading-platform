// Apyx 独立监控与 CoW Swap 实盘执行页（#/apyx，docs/apyx.md）：
// - 行情监控（#/apyx）：聚焦 apxUSD / apyUSD 脱锚比率、全天候实时理论 CR（β=0.80）、Curve 池深与 Morpho 闪电贷；
// - CoW 执行与对冲（#/apyx/trade）：以太坊主网 apxUSD/USDC 动态限价单 + Binance STRCUSDT 自动对冲；
// - 热钱包与授权（#/apyx/wallet）：专用主网热钱包、自定义 RPC 与 GPv2VaultRelayer 有界授权；
// - 成交记录（#/apyx/history）：已平仓交易与 STRC 对冲明细复合分页。
import { ChevronDown, RefreshCw } from 'lucide-react';
import { lazy, Suspense, useCallback, useEffect, useRef, useState } from 'react';
import type { ApyxExecStateView } from '../../src/apyx/exec-engine.ts';
import type { ApyxHistoryRange, ApyxHistoryView, ApyxSnapshotView, CurvePoolMetrics } from '../../src/apyx/model.ts';
import { APYX_CONTRACTS, COW_CONTRACTS } from '../../src/apyx/contracts.ts';
import type { ApyxRefreshResult } from '../../src/apyx/feed.ts';
import { api, ApiError } from './api.ts';
import { ApyxAlertsPanel } from './ApyxAlertsPanel.tsx';
import { ApyxCharts } from './ApyxCharts.tsx';
import { ApyxHistoryTab } from './ApyxHistoryTab.tsx';
import { ApyxTradeTab } from './ApyxTradeTab.tsx';
import { ApyxWalletTab } from './ApyxWalletTab.tsx';
import { DomainTradeRecovery } from './DomainTradeRecovery.tsx';
import { LazyBoundary } from './LazyBoundary.tsx';
import {
  APYX_FLASH_LOOP_BASE,
  FLASH_LOOP_BACKGROUND_POLL_MS,
  FLASH_LOOP_POLL_MS,
  FLASH_LOOP_STATUS_LABELS,
  FLASH_LOOP_STATUS_TONES,
  type FlashLoopStateView,
} from './apyx-flash-loop-form.ts';
import {
  APYX_EXEC_BASE,
  APYX_TABS,
  apyxHref,
  EXEC_STATUS_LABELS,
  EXEC_STATUS_TONES,
  type ApyxTab,
} from './apyx-exec-form.ts';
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
  type ApyxChartTab,
} from './apyx-form.ts';
import { clock } from './labels.ts';
import { StatePanel, TableEmpty } from './StateViews.tsx';
import { useCoarseNow, useLiveResource } from './use-live-resource.ts';

const ApyxFlashLoopTab = lazy(() => import('./ApyxFlashLoopTab.tsx').then(m => ({ default: m.ApyxFlashLoopTab })));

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
  const [range, setRange] = useState<ApyxHistoryRange>('7d');
  const [chartTab, setChartTab] = useState<ApyxChartTab>('ratios');
  const [refreshing, setRefreshing] = useState(false);
  const [refreshNote, setRefreshNote] = useState<string | null>(null);
  const refreshAbortRef = useRef<AbortController | null>(null);

  useEffect(() => () => {
    refreshAbortRef.current?.abort();
  }, []);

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

  if (tab === 'monitor' && !live.data) {
    if (live.status === 'error' || live.status === 'offline') {
      return <StatePanel kind="error" title="无法读取 Apyx 监控数据" detail={live.error?.message ?? '网络离线'}>
        <button type="button" className="button secondary" onClick={() => void live.refresh()}>重试</button>
      </StatePanel>;
    }
    return <StatePanel kind="loading" title="正在读取 Apyx 链上与 Morpho 状态…" />;
  }

  const snap = live.data;
  const execState = execLive.data;
  const flashState = flashLive.data;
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

  return <section className="panel apyx-panel" aria-label="Apyx 监控与执行" data-apyx>
    <div className="section-head apyx-head">
      <div>
        <h2>Apyx（apxUSD · apyUSD · CoW Swap 执行）</h2>
        <p className="apyx-subtitle">
          主锚为以太坊链上 Accountable × Chainlink 封顶抵押率（Capped CR），全天候叠加 STRC 永续实时理论 CR（β=0.80，不覆盖官方 CR）；实盘仅在 <code>apxUSD/USDC</code> 挂 CoW 限价单并对冲 Binance <code>STRCUSDT</code>。
        </p>
      </div>
      <div className="apyx-head-right">
        <div className="apyx-health-strip" role="status" aria-label="数据源与执行状态">
          {execState ? <>
            <span className={`apyx-pill ${EXEC_STATUS_TONES[execState.status]}`}>
              执行 {EXEC_STATUS_LABELS[execState.status]}（{execState.mode === 'live' ? '实盘' : '观察'}）
            </span>
            {execState.wallet.mode === 'vault' ? (
              <span className={`apyx-pill ${execState.wallet.vault?.paused ? 'err' : 'info'}`}>
                {execState.wallet.vault?.paused ? 'Vault 已锁定' : 'Vault 冷热分权'}
              </span>
            ) : execState.wallet.vaultSetup ? (
              <span className={`apyx-pill ${execState.wallet.vaultSetup.stage === 'deploying' ? 'warn' : 'info'}`}>
                {execState.wallet.vaultSetup.stage === 'deploying' ? 'Vault 部署中' : 'Vault 待部署'}
              </span>
            ) : null}
          </> : null}
          {flashState ? <>
            <span className={`apyx-pill ${FLASH_LOOP_STATUS_TONES[flashState.status]}`}>
              循环贷 {FLASH_LOOP_STATUS_LABELS[flashState.status]}（{flashState.mode === 'live' ? '实盘' : '观察'}）
            </span>
            {flashState.wallet.onchain?.vaultState?.paused ? (
              <span className="apyx-pill err">循环贷金库已锁定</span>
            ) : !flashState.wallet.configured && flashState.wallet.setup ? (
              <span className={`apyx-pill ${flashState.wallet.setup.stage === 'deploying' ? 'warn' : 'info'}`}>
                {flashState.wallet.setup.stage === 'deploying' ? '循环贷金库部署中' : '循环贷金库待部署'}
              </span>
            ) : null}
          </> : null}
          {snap ? <>
            <span className={`apyx-pill ${!snap.sources.rpc.ok || isSnapshotStale || live.status === 'offline' || live.error ? 'err' : syncingCached ? 'warn' : 'ok'}`}>
              ETH RPC {snap.blockNumber ? `#${snap.blockNumber}` : '未就绪'}
            </span>
            <span className={`apyx-pill ${snap.protocol.cappedCr === null ? 'muted' : snap.protocol.cappedCrOffHours ? 'warn' : 'ok'}`}>
              预言机 {snap.protocol.cappedCr === null ? '无数据' : snap.protocol.cappedCrOffHours ? '美股休市' : '活跃'}
            </span>
            <span className={`apyx-pill ${snap.sources.morpho.ok ? (morphoHasFallback ? 'warn' : 'ok') : 'err'}`}>
              Morpho {snap.sources.morpho.ok ? (morphoHasFallback ? '链上兜底' : '正常') : '异常'}
            </span>
            <span className={`apyx-pill ${snap.sources.strc.ok ? 'ok' : snap.sources.strc.error ? 'err' : 'muted'}`}>
              STRC {snap.sources.strc.ok
                ? (snap.strc.source === 'monitor'
                  ? '复用监控'
                  : snap.strc.source === 'binance_public'
                    ? 'Binance 公开'
                    : snap.strc.source === 'hyperliquid_public'
                      ? 'Hyperliquid 公开'
                      : '正常')
                : (snap.sources.strc.error ? '异常' : '未接入')}
            </span>
            <span className={`apyx-pill ${snap.storage.degraded ? 'warn' : snap.storage.persisted ? 'ok' : 'muted'}`}>
              历史库 {snap.storage.degraded ? '内存降级' : snap.storage.persisted ? 'SQLite' : '内存中'}
            </span>
            {snap.alertsSummary ? (
              <span className={`apyx-pill ${snap.alertsSummary.enabled ? (snap.alertsSummary.swapScanOk ? 'ok' : 'warn') : 'muted'}`}>
                飞书监控 {snap.alertsSummary.enabled ? (snap.alertsSummary.swapScanOk ? '已开启' : '扫描异常') : '未开启'}
              </span>
            ) : null}
          </> : null}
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
        <LazyBoundary what="apyUSD 循环贷页签" className="panel-note err">
          <Suspense fallback={<StatePanel kind="loading" title="正在加载 apyUSD 循环贷工作台…" />}>
            <ApyxFlashLoopTab
              state={flashState}
              liveError={flashLive.error?.message ?? null}
              onRefresh={async () => { await flashLive.refresh(); }}
              onCommit={flashLive.commit}
              onExpired={onExpired}
            />
          </Suspense>
        </LazyBoundary>
      ) : flashLive.status === 'error' || flashLive.status === 'offline' ? (
        <StatePanel kind="error" title="无法读取 apyUSD 循环贷状态" detail={flashLive.error?.message ?? '循环贷引擎不可用或网络离线'}>
          <button type="button" className="button secondary" onClick={() => void flashLive.refresh()}>重试</button>
        </StatePanel>
      ) : <StatePanel kind="loading" title="正在加载 apyUSD 循环贷状态…" />
    ) : tab === 'trade' ? (
      execState ? (
        <ApyxTradeTab state={execState} liveError={execLive.error?.message ?? null} onRefresh={async () => { await execLive.refresh(); }} onExpired={onExpired} />
      ) : execLive.status === 'error' || execLive.status === 'offline' ? (
        <StatePanel kind="error" title="无法读取 Apyx 执行状态" detail={execLive.error?.message ?? '执行面不可用或网络离线'}>
          <button type="button" className="button secondary" onClick={() => void execLive.refresh()}>重试</button>
        </StatePanel>
      ) : <StatePanel kind="loading" title="正在加载 Apyx CoW 执行状态…" />
    ) : tab === 'wallet' ? (
      execState ? (
        <ApyxWalletTab state={execState} liveError={execLive.error?.message ?? null} onRefresh={async () => { await execLive.refresh(); }} onExpired={onExpired} />
      ) : execLive.status === 'error' || execLive.status === 'offline' ? (
        <StatePanel kind="error" title="无法读取 Apyx 热钱包状态" detail={execLive.error?.message ?? '执行面不可用'}>
          <button type="button" className="button secondary" onClick={() => void execLive.refresh()}>重试</button>
        </StatePanel>
      ) : <StatePanel kind="loading" title="正在加载热钱包与授权状态…" />
    ) : tab === 'history' ? (
      <ApyxHistoryTab onExpired={onExpired} />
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
    {snap.sources.morpho.error ? <p className="panel-note">Morpho 提示：{snap.sources.morpho.error}</p> : null}
    {snap.sources.strc.error ? <p className="panel-note">STRC 对照提示：{snap.sources.strc.error}</p> : null}
    {snap.storage.degraded && snap.storage.error ? <p className="panel-note err">{snap.storage.error}</p> : null}
    {snap.protocol.cappedCrOffHours ? (
      <p className="panel-note">
        Chainlink Capped CR 距上次更新已 {fmtAge(snap.protocol.cappedCrUpdatedAt, now)}（通常为美股休市/周末暂停喂价）。
        {snap.protocol.estimatedLiveCr !== null
          ? ` 全天候实时理论 CR（β=${snap.protocol.estimatedLiveBeta.toFixed(2)}）为 ${fmtRatio(snap.protocol.estimatedLiveCr, 5)}（对应 apxUSD / 理论 CR ${fmtRatio(snap.ratios.apxToEstimatedCr)}，折价 ${fmtSignedPct(snap.ratios.apxToEstimatedCrDiscountPct)}，不覆盖官方 CR）。`
          : ' 暂缺新鲜 STRC 永续价格，实时理论 CR 暂未计算。'}
      </p>
    ) : null}
    {snap.protocol.cappedCrAtCap ? (
      <p className="panel-note">
        提示：官方链上 Capped CR 当前处于 1.00 封顶区间（真实超额抵押率可能高于 1.00），据此向下折算的实时理论 CR 偏保守。
      </p>
    ) : null}

    <div className="apyx-kpis">
      <div className="apyx-kpi">
        <div className="apyx-kpi-top">
          <span>apxUSD / Capped CR</span>
          <span className={`apyx-pill ${zone.tone}`}>{zone.label}</span>
        </div>
        <strong className="num">{fmtRatio(snap.ratios.apxToCr)}</strong>
        <small>
          相对官方 CR {fmtSignedPct(snap.ratios.apxToCrDiscountPct)} · 距 128d 中位 {fmtSignedPct(snap.ratios.reversionToMedianPct)}
        </small>
      </div>

      <div className="apyx-kpi">
        <div className="apyx-kpi-top">
          <span>实时理论 CR（全天候 β={snap.protocol.estimatedLiveBeta.toFixed(2)}）</span>
          <span className="apyx-kpi-tag">STRC vs 预言机 {fmtSignedPct(snap.strc.perpVsOraclePct)}</span>
        </div>
        <strong className="num">{fmtRatio(snap.protocol.estimatedLiveCr, 5)} / {fmtRatio(snap.ratios.apxToEstimatedCr)}</strong>
        <small>
          apxUSD / 理论 CR 折价 {fmtSignedPct(snap.ratios.apxToEstimatedCrDiscountPct)} · 官方 CR {fmtRatio(snap.protocol.cappedCr, 5)}（{fmtAge(snap.protocol.cappedCrUpdatedAt, now)}）
        </small>
      </div>

      <div className="apyx-kpi">
        <div className="apyx-kpi-top">
          <span>apyUSD / 金库净值</span>
          <span className="apyx-kpi-tag">隐含 {fmtUsdPrice(snap.ratios.apyImpliedUsd)}</span>
        </div>
        <strong className="num">{fmtRatio(snap.ratios.apyToVault)}</strong>
        <small>
          金库折价 {fmtSignedPct(snap.ratios.apyToVaultDiscountPct)} · 相对官方净值 {fmtRatio(snap.ratios.apyToOfficialNav)} ({fmtSignedPct(snap.ratios.apyToOfficialNavDiscountPct)})
        </small>
      </div>

      <div className="apyx-kpi">
        <div className="apyx-kpi-top">
          <span>Morpho 0% 闪电贷上限</span>
          {maxMorphoUtil !== null ? (
            <span className={`apyx-pill ${maxMorphoUtil >= 0.9 ? 'err' : maxMorphoUtil >= 0.85 ? 'warn' : 'ok'}`}>
              峰值利用 {fmtFractionPct(maxMorphoUtil, 1)}
            </span>
          ) : null}
        </div>
        <strong className="num">{fmtCompactAmount(snap.morpho.flashLoanCaps.apyUsd)} apyUSD</strong>
        <small>
          约 {fmtCompactUsd(snap.morpho.flashLoanCaps.apyUsdValueUsd)} · apxUSD {fmtCompactAmount(snap.morpho.flashLoanCaps.apxUsd)} · USDC {fmtCompactAmount(snap.morpho.flashLoanCaps.usdc)}
        </small>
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
        onRangeChange={setRange}
        onTabChange={setChartTab}
      />

      <div className="apyx-grid-2">
        <section className="apyx-card" aria-label="协议与预言机参数">
          <div className="apyx-card-head">
            <h3>协议发行与链上预言机</h3>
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
              <dt>实时理论 CR（全天候 β={snap.protocol.estimatedLiveBeta.toFixed(2)}）</dt>
              <dd className="num">
                {snap.protocol.estimatedLiveCr !== null
                  ? `${fmtRatio(snap.protocol.estimatedLiveCr, 6)}（STRC ${fmtSignedPct(snap.strc.perpVsOraclePct)}）`
                  : '暂缺新鲜 STRC 永续报价'}
              </dd>
            </div>
          </dl>
        </section>

        <section className="apyx-card" aria-label="脱锚比率矩阵">
          <div className="apyx-card-head">
            <h3>核心脱锚比率与 128 天参考带</h3>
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
                  <td>apxUSD / 实时理论 CR<small className="apyx-cell-sub">全天候按 STRC 永续折算（β=0.80，不覆盖官方 CR）</small></td>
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
            128 天历史参考带：常态中位 {snap.reference.calmMedian} · 全部中位 {snap.reference.median128d} · 压力中位 {snap.reference.stressMedian} · P5 低点 {snap.reference.p5Dip} · 关注 &lt;{snap.reference.dipTrigger} · 极端 &lt;{snap.reference.extremeDip}
          </p>
        </section>
      </div>

      <section className="apyx-card" aria-label="Curve 流动性与滑点">
        <div className="apyx-card-head">
          <h3>Curve 二级市场池深与分档滑点</h3>
          <span className="apyx-mono-sub">实测 get_dy(int128, int128, uint256) · 单档不可用时不阻塞其余档位</span>
        </div>
        <div className="apyx-grid-2">
          <CurvePoolCard pool={snap.curves.apxUsdc} />
          <CurvePoolCard pool={snap.curves.apyApx} />
        </div>
      </section>

      <section className="apyx-card" aria-label="Morpho Blue 借贷池与闪电贷">
        <div className="apyx-card-head">
          <h3>Morpho Blue 借贷池与 0% 闪电贷上限</h3>
          <div className="apyx-pill-row">
            <span className="apyx-pill info">0% 闪电贷池</span>
            <span className="apyx-pill muted">apyUSD {fmtCompactAmount(snap.morpho.flashLoanCaps.apyUsd)}</span>
            <span className="apyx-pill muted">apxUSD {fmtCompactAmount(snap.morpho.flashLoanCaps.apxUsd)}</span>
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
                return <tr key={m.marketId}>
                  <td>
                    <div className="apyx-market-cell">
                      <strong>{m.label}</strong>
                      <span className={`apyx-pill ${m.source === 'onchain_fallback' ? 'warn' : 'muted'}`}>
                        {m.source === 'onchain_fallback' ? '链上兜底' : 'GraphQL'}
                      </span>
                    </div>
                    <small className="apyx-cell-sub">{fmtShortAddr(m.marketId)}</small>
                  </td>
                  <td className="num">{fmtFractionPct(m.lltv, 0)}</td>
                  <td className="num">
                    {fmtCompactAmount(m.supplyAssets)} {m.loanSymbol}
                    {m.supplyUsd !== null ? <small className="apyx-cell-sub">{fmtCompactUsd(m.supplyUsd)}</small> : null}
                  </td>
                  <td className="num">
                    {fmtCompactAmount(m.borrowAssets)} {m.loanSymbol}
                    {m.borrowUsd !== null ? <small className="apyx-cell-sub">{fmtCompactUsd(m.borrowUsd)}</small> : null}
                  </td>
                  <td className="num">
                    {fmtCompactAmount(m.liquidityAssets)} {m.loanSymbol}
                    {m.liquidityUsd !== null ? <small className="apyx-cell-sub">{fmtCompactUsd(m.liquidityUsd)}</small> : null}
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
          <h3>STRC 永续合约对照</h3>
          <div className="apyx-pill-row">
            <span className="apyx-pill muted">主参考：{snap.strc.primaryVenue ? venueDisplayName(snap.strc.primaryVenue) : '—'}</span>
            <span className="apyx-pill muted">标记价 {fmtUsdPrice(snap.strc.markPrice, 2)}</span>
            <span className="apyx-pill muted">vs Chainlink STRC {fmtSignedPct(snap.strc.perpVsOraclePct)}</span>
          </div>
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
          <span>合约地址清单与锚定口径说明（以太坊主网）</span>
        </summary>
        <div className="apyx-details-body">
          <p>
            <strong>锚定机制：</strong>Apyx 2.0 的 <code>apxUSD</code> 并非直接锚定 <code>STRC / 100</code>。二级市场真实合理区间介于
            赎回净值（Redemption Value，含现金与国债缓冲）与总抵押净值（TCV）之间；链上 Accountable × Chainlink
            <code> Capped CR</code> 喂价代表封顶于 1.00 的官方抵押率。<code>apyUSD</code> 为 ERC-4626 收益凭证，带 20 天解锁冷却期，
            因此二级市场折价叠加了 <code>apxUSD / CR</code> 与 <code>apyUSD / 金库净值</code> 两层偏离。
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
