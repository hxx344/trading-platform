// Cap Pendle YT-stcUSD 独立监控页（#/cap-yt，docs/cap-yt.md）：
// - 复用资产模块 EVM 钱包地址（页面仅显示名称与末 4 位，严禁暴露完整 42 位地址）；
// - 展示我的 YT 仓位、官方已累计 $CAP、到期稀释测算、自动+手动 CAP 空单对冲与多所资金费率、全网合格 YT 曲线；
// - 零内联 style=、零 <script>，遵循页面严格 CSP。
import './cap-yt.css';
import { RefreshCw } from 'lucide-react';
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { CapYtHistoryRange, CapYtHistoryView, CapYtRefreshResult, CapYtSnapshotView, CapYtSourceHealth } from '../../../src/cap-yt/model.ts';
import { api, ApiError } from '../api.ts';
import {
  buildCapYtPlotData,
  CAP_YT_CHART_TABS,
  CAP_YT_COST_BASIS_PATH,
  CAP_YT_HEDGE_DELETE_PATH,
  CAP_YT_HEDGE_SAVE_PATH,
  CAP_YT_HISTORY_PATH,
  CAP_YT_HISTORY_POLL_MS,
  CAP_YT_POLL_MS,
  CAP_YT_RANGE_OPTIONS,
  CAP_YT_READ_TIMEOUT_MS,
  CAP_YT_REFRESH_PATH,
  CAP_YT_SNAPSHOT_PATH,
  capYtDisplayAt,
  chartXTick,
  computeCapYtMaturityProgress,
  createCapYtSnapshotReceiver,
  EMPTY_MANUAL_HEDGE_DRAFT,
  fmtAge,
  fmtCapQty,
  fmtCompactNum,
  fmtCompactUsd,
  fmtDateTime,
  fmtDays,
  fmtDurationLeft,
  fmtIsoShort,
  fmtPct,
  fmtPriceUsd,
  fmtSignedPct,
  fmtSignedUsd,
  fmtUsd,
  fmtUtcDateShort,
  fmtWalletTag,
  parseCapYtHistory,
  parseCostBasisDraft,
  parseManualHedgeDraft,
  type CapYtChartTab,
  type CapYtPlotRow,
  type ManualHedgeDraft,
} from './cap-yt-form.ts';
import { Callout, StatePanel, TableEmpty } from '../StateViews.tsx';
import { CapYtAlertsPanel } from './CapYtAlertsPanel.tsx';
import { CapYtHedgePlanPanel } from './CapYtHedgePlanPanel.tsx';
import { SvgPlot, type PlotLayer } from '../svg-plot.tsx';
import { useCoarseNow, useLiveResource } from '../use-live-resource.ts';

const YT_LAYERS: readonly PlotLayer[] = [
  { kind: 'area', key: 'ytM', lower: 0, fill: 'var(--accent)', opacity: 0.12 },
  { kind: 'line', key: 'ytM', color: 'var(--accent)', width: 2.2, active: true },
];

const CAP_LAYERS: readonly PlotLayer[] = [
  { kind: 'area', key: 'capM', lower: 0, fill: 'var(--emerald)', opacity: 0.14 },
  { kind: 'line', key: 'capM', color: 'var(--emerald)', width: 2.2, active: true },
];

const DECAY_LAYERS: readonly PlotLayer[] = [
  { kind: 'area', key: 'decayPct', lower: 0, fill: 'var(--warning)', opacity: 0.12 },
  { kind: 'line', key: 'decayPct', color: 'var(--warning)', width: 2.2, active: true },
];

const CHART_META: Record<CapYtChartTab, { layers: readonly PlotLayer[]; label: string; yTick: (v: number) => string }> = {
  yt: { layers: YT_LAYERS, label: '全网参与计奖 YT 规模走势', yTick: v => `${v.toFixed(1)}M` },
  cap: { layers: CAP_LAYERS, label: '全网累计已发 CAP 走势', yTick: v => `${v.toFixed(1)}M` },
  decay: { layers: DECAY_LAYERS, label: 'YT 日衰减价值占每日 CAP 奖励价值百分比走势', yTick: v => `${v.toFixed(0)}%` },
};

const PLOT_MARGIN = { top: 12, right: 56, bottom: 30 };
// 页面端逐秒外推已累计 $CAP 的上限：超过这个时长仍没拿到新快照就停在最后外推值，等下一次轮询校正。
const LIVE_ACCRUAL_MAX_MS = 120_000;

/** 按当前日增速率逐秒外推的 $CAP 数量（以浏览器收到快照的本地时刻为基准，避开服务器与浏览器时钟偏差）。 */
function LiveCapQty({ value, perDay, receivedAt, digits }: { value: number | null; perDay: number | null | undefined; receivedAt: number; digits: number }) {
  const now = useCoarseNow(1_000);
  if (value === null) return <>{fmtCapQty(null, digits)}</>;
  const elapsed = Math.min(LIVE_ACCRUAL_MAX_MS, Math.max(0, now - receivedAt));
  const extra = typeof perDay === 'number' && perDay > 0 ? (perDay * elapsed) / 86_400_000 : 0;
  return <>{fmtCapQty(value + extra, digits)}</>;
}

function signClass(v: number | null): string {
  if (v === null || !Number.isFinite(v)) return '';
  return v >= 0 ? 'capyt-pos' : 'capyt-neg';
}

function pillTone(health: CapYtSourceHealth): 'ok' | 'err' | 'muted' {
  if (health.ok && !health.error) return 'ok';
  if (health.error) return 'err';
  return 'muted';
}

export function CapYtPage({ onExpired }: { onExpired: () => void }) {
  const [range, setRange] = useState<CapYtHistoryRange>('all');
  const [chartTab, setChartTab] = useState<CapYtChartTab>('yt');
  const [refreshing, setRefreshing] = useState(false);
  const [refreshNote, setRefreshNote] = useState<string | null>(null);
  const refreshAbortRef = useRef<AbortController | null>(null);

  // 每钱包投入成本草稿与提交态
  const [costDrafts, setCostDrafts] = useState<Record<string, string>>({});
  const [savingWalletId, setSavingWalletId] = useState<string | null>(null);
  const [costError, setCostError] = useState<string | null>(null);

  // 手动 CAP 对冲表单草稿与提交态
  const [hedgeDraft, setHedgeDraft] = useState<ManualHedgeDraft>(EMPTY_MANUAL_HEDGE_DRAFT);
  const [savingHedge, setSavingHedge] = useState(false);
  const [deletingHedgeId, setDeletingHedgeId] = useState<string | null>(null);
  const [hedgeError, setHedgeError] = useState<string | null>(null);

  const now = useCoarseNow(1_000);

  // 每个页面实例的轮询、手动刷新和保存应答共用同一个快照接收器。
  const [receiver] = useState(() => createCapYtSnapshotReceiver());
  const snapRes = useLiveResource<CapYtSnapshotView>(CAP_YT_SNAPSHOT_PATH, {
    intervalMs: CAP_YT_POLL_MS,
    timeoutMs: CAP_YT_READ_TIMEOUT_MS,
    parse: receiver.parse,
    onExpired,
  });

  const histPath = `${CAP_YT_HISTORY_PATH}?range=${range}`;
  const histRes = useLiveResource<CapYtHistoryView>(histPath, {
    intervalMs: CAP_YT_HISTORY_POLL_MS,
    timeoutMs: CAP_YT_READ_TIMEOUT_MS,
    parse: parseCapYtHistory,
    onExpired,
  });

  const mounted = useRef(false);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      refreshAbortRef.current?.abort();
    };
  }, []);

  const data = snapRes.data;
  useLayoutEffect(() => receiver.observe(data), [receiver, data]);
  const publish = useCallback((next: CapYtSnapshotView) => {
    if (mounted.current) receiver.publish(next, snapRes);
  }, [receiver, snapRes]);
  const history = histRes.data;
  // 每次拿到新快照重置本地外推基准
  const receivedAt = useMemo(() => Date.now(), [data]);

  const plot = useMemo(() => (history ? buildCapYtPlotData(history, chartTab) : null), [history, chartTab]);
  const xTick = useMemo(() => chartXTick(range), [range]);
  const ytRefs = useMemo(() => [{ y: 65, color: 'var(--warning)', dash: '4 4' }], []);
  const capRefs = useMemo(() => [{ y: 15, color: 'var(--emerald)', dash: '4 4' }], []);
  // 100% = 每日时间衰减恰好等于每日 CAP 奖励价值
  const decayRefs = useMemo(() => [{ y: 100, color: 'var(--danger)', dash: '4 4' }], []);

  const handleRefresh = useCallback(async () => {
    if (refreshing) return;
    refreshAbortRef.current?.abort();
    const ctrl = new AbortController();
    refreshAbortRef.current = ctrl;
    setRefreshing(true);
    setRefreshNote(null);
    try {
      const res = await api<CapYtRefreshResult>(CAP_YT_REFRESH_PATH, {
        body: {},
        timeoutMs: 25_000,
        signal: ctrl.signal,
      });
      if (ctrl.signal.aborted) return;
      publish(res.snapshot);
      if (!res.refreshed) {
        const sec = Math.max(1, Math.ceil(res.cooldownRemainingMs / 1000));
        setRefreshNote(`冷却中，${sec} 秒后可再次手动刷新`);
      } else {
        setRefreshNote('已刷新最新链上与活动数据');
        void histRes.refresh();
      }
    } catch (error) {
      if (ctrl.signal.aborted) return;
      if (error instanceof ApiError && error.status === 401) {
        onExpired();
        return;
      }
      setRefreshNote(error instanceof Error ? error.message : '手动刷新失败');
    } finally {
      if (refreshAbortRef.current === ctrl) refreshAbortRef.current = null;
      setRefreshing(false);
    }
  }, [refreshing, publish, histRes, onExpired]);

  const handleSaveCost = useCallback(async (walletId: string, fallbackCost: number | null) => {
    const raw = costDrafts[walletId] ?? (fallbackCost !== null ? String(fallbackCost) : '');
    const parsed = parseCostBasisDraft(raw);
    if (!parsed.ok) {
      setCostError(parsed.error);
      return;
    }
    setSavingWalletId(walletId);
    setCostError(null);
    try {
      const updated = await api<CapYtSnapshotView>(CAP_YT_COST_BASIS_PATH, {
        body: { walletId, costUsd: parsed.value },
      });
      publish(updated);
      setCostDrafts(prev => {
        const next = { ...prev };
        delete next[walletId];
        return next;
      });
    } catch (error) {
      if (error instanceof ApiError && error.status === 401) {
        onExpired();
        return;
      }
      setCostError(error instanceof Error ? error.message : '保存投入成本失败');
    } finally {
      setSavingWalletId(null);
    }
  }, [costDrafts, publish, onExpired]);

  const handleSaveHedge = useCallback(async (event: React.FormEvent) => {
    event.preventDefault();
    const parsed = parseManualHedgeDraft(hedgeDraft);
    if (!parsed.ok) {
      setHedgeError(parsed.error);
      return;
    }
    setSavingHedge(true);
    setHedgeError(null);
    try {
      const updated = await api<CapYtSnapshotView>(CAP_YT_HEDGE_SAVE_PATH, {
        body: parsed.body,
      });
      publish(updated);
      setHedgeDraft(EMPTY_MANUAL_HEDGE_DRAFT);
    } catch (error) {
      if (error instanceof ApiError && error.status === 401) {
        onExpired();
        return;
      }
      setHedgeError(error instanceof Error ? error.message : '保存手动对冲失败');
    } finally {
      setSavingHedge(false);
    }
  }, [hedgeDraft, publish, onExpired]);

  const handleDeleteHedge = useCallback(async (id: string) => {
    setDeletingHedgeId(id);
    setHedgeError(null);
    try {
      const updated = await api<CapYtSnapshotView>(CAP_YT_HEDGE_DELETE_PATH, {
        body: { id },
      });
      publish(updated);
      setHedgeDraft(prev => (prev.id === id ? EMPTY_MANUAL_HEDGE_DRAFT : prev));
    } catch (error) {
      if (error instanceof ApiError && error.status === 401) {
        onExpired();
        return;
      }
      setHedgeError(error instanceof Error ? error.message : '删除手动对冲失败');
    } finally {
      setDeletingHedgeId(null);
    }
  }, [publish, onExpired]);

  if (!data) {
    if (snapRes.status === 'error' || snapRes.status === 'offline') {
      const errDetail = snapRes.error instanceof Error
        ? snapRes.error.message
        : (typeof snapRes.error === 'string' && snapRes.error ? snapRes.error : '请检查网络或服务状态');
      return <section className="capyt-page">
        <StatePanel kind="error" title="Cap YT 数据读取失败" detail={errDetail}>
          <button type="button" className="btn" onClick={() => void snapRes.refresh()}>重试</button>
        </StatePanel>
      </section>;
    }
    return <section className="capyt-page">
      <StatePanel kind="loading" title="正在加载 Cap YT-stcUSD 监控数据…" detail="读取以太坊链上余额、Cap 活动奖励、Pendle 市场与对冲仓位" />
    </section>;
  }

  // 用服务器时钟加浏览器经过时间复核有效期，避免本机时钟偏差。
  const sourceNow = receiver.serverNow(data.generatedAt, Math.max(now, receivedAt));
  const { campaign, position, hedge, wallets, scenarios, assetStatus, storage, sources, market, funding } = capYtDisplayAt(data, sourceNow);
  const autoOk = sources.positions.ok && assetStatus.positionsStatus !== 'unavailable';
  const positionsOk = autoOk && !storage.degraded;
  const manualLabel = storage.degraded ? '手动记录不可用' : `手动登记 ${fmtCapQty(hedge.manualShortCap, 0)} CAP`;
  const morpho = data.morpho ?? { marketCount: 0, activeMarketCount: 0, totalSupplyUsd: null, totalBorrowUsd: null, markets: [] };
  const alertsSummary = data.alertsSummary;
  const morphoHealth: CapYtSourceHealth = sources.morpho ?? { ok: false, at: null, error: null };
  const expansionPct = Math.max(0, Math.min(100, campaign.progressToExpansionPct ?? 0));
  const maturity = computeCapYtMaturityProgress(campaign, sourceNow);
  const maturityDateText = fmtUtcDateShort(maturity.maturityAt).slice(0, 10);

  const renderTooltip = (row: { time: number }) => {
    const r = row as CapYtPlotRow;
    if (chartTab === 'decay') {
      return <div className="capyt-tip">
        <div className="capyt-tip-time">{fmtDateTime(r.time)}</div>
        <div className="capyt-tip-row"><span>衰减 / 奖励</span><strong>{fmtPct(r.decayPct ?? null, 1)}</strong></div>
        <div className="capyt-tip-row"><span>全网 YT 日衰减</span><strong>{fmtUsd(r.decayUsdPerDay ?? null, 0)}/天</strong></div>
        <div className="capyt-tip-row"><span>全网 CAP 日奖励</span><strong>{fmtUsd(r.rewardUsdPerDay ?? null, 0)}/天</strong></div>
        <div className="capyt-tip-row"><span>全网合格 YT</span><strong>{r.ytM !== null ? `${r.ytM.toFixed(2)}M` : '—'}</strong></div>
      </div>;
    }
    return <div className="capyt-tip">
      <div className="capyt-tip-time">{fmtDateTime(r.time)}</div>
      <div className="capyt-tip-row"><span>全网合格 YT</span><strong>{r.ytM !== null ? `${r.ytM.toFixed(2)}M` : '—'}</strong></div>
      <div className="capyt-tip-row"><span>累计已发 $CAP</span><strong>{r.capM !== null ? `${r.capM.toFixed(3)}M` : '—'}</strong></div>
      <div className="capyt-tip-row"><span>持有人数</span><strong>{r.holders !== null ? String(r.holders) : '—'}</strong></div>
    </div>;
  };

  return <section className="capyt-page" aria-label="Cap Pendle YT-stcUSD 监控">
    <header className="capyt-head">
      <div className="capyt-head-main">
        <h1>Cap Pendle YT-stcUSD</h1>
        <p className="capyt-sub">
          Ethereum 主网 · 到期 {maturityDateText}（{maturity.status === 'matured' ? '已到期' : `剩 ${fmtDays(maturity.daysLeft)}`}） · 复用资产模块 EVM 地址与 CAP 空单对冲
        </p>
      </div>
      <div className="capyt-head-actions">
        <a className="btn ghost" href="#/asset">管理 EVM 地址</a>
        <button type="button" className="btn primary" disabled={refreshing} onClick={() => void handleRefresh()}>
          <RefreshCw size={14} className={refreshing ? 'spin' : undefined} aria-hidden="true" />
          <span>{refreshing ? '刷新中…' : '立即刷新'}</span>
        </button>
      </div>
    </header>

    <div className="capyt-pills" aria-label="数据源状态">
      <span className={`capyt-pill ${pillTone(sources.asset)}`} title={sources.asset.error ?? undefined}>
        资产 EVM：{assetStatus.imported ? `${assetStatus.evmWalletCount} 个地址` : assetStatus.enabled ? '未导入' : '未启用'}
      </span>
      <span className={`capyt-pill ${pillTone(sources.rpc)}`} title={sources.rpc.error ?? undefined}>
        ETH RPC：{sources.rpc.ok ? `${sources.rpc.detail ?? '正常'} · ${fmtAge(sources.rpc.at, sourceNow)}` : sources.rpc.error ?? '等待采样'}
      </span>
      <span className={`capyt-pill ${pillTone(sources.cap)}`} title={sources.cap.error ?? undefined}>
        Cap API：{sources.cap.ok ? `正常 · ${fmtAge(sources.cap.at, sourceNow)}` : sources.cap.error ?? '等待采样'}
      </span>
      <span className={`capyt-pill ${pillTone(sources.pendle)}`} title={sources.pendle.error ?? undefined}>
        Pendle：{sources.pendle.ok ? `正常 · ${fmtAge(sources.pendle.at, sourceNow)}` : sources.pendle.error ?? '等待采样'}
      </span>
      <span className={`capyt-pill ${pillTone(sources.price)}`} title={sources.price.error ?? undefined}>
        CAP 价格：{sources.price.ok ? `${market.capPriceSource ?? ''} ${fmtPriceUsd(market.capPriceUsd)}` : sources.price.error ?? '等待采样'}
      </span>
      <span className={`capyt-pill ${pillTone(sources.funding)}`}>
        资金费率：{sources.funding.ok ? fmtAge(sources.funding.at, sourceNow) : sources.funding.error ?? '等待采样'}
      </span>
      <span className={`capyt-pill ${pillTone(morphoHealth)}`} title={morphoHealth.error ?? undefined}>
        Morpho：{morphoHealth.ok ? (morphoHealth.detail ?? `${morpho.marketCount} 池`) : morphoHealth.error ?? '等待采样'}
      </span>
      <span className={`capyt-pill ${alertsSummary?.enabled ? (alertsSummary.scanOk ? 'ok' : 'err') : 'muted'}`}>
        飞书告警：{alertsSummary?.enabled ? (alertsSummary.scanOk ? `已开启 (${alertsSummary.activeRuleCount} 项)` : '扫描异常') : '未开启'}
      </span>
      <span className={`capyt-pill ${storage.degraded ? 'err' : 'ok'}`} title={storage.error ?? undefined}>
        本地库：{storage.degraded ? '降级只读' : '正常'}
      </span>
      {refreshNote ? <span className="capyt-pill muted">{refreshNote}</span> : null}
    </div>

    {storage.degraded ? (
      <Callout tone="warning">
        <strong>本地持久化库当前降级</strong>
        <span>{storage.error ?? '无法保存投入成本与手动对冲，只读监控仍正常显示'}</span>
      </Callout>
    ) : null}

    {assetStatus.enabled && !assetStatus.imported ? (
      <Callout tone="info">
        <strong>资产账本尚未导入</strong>
        <span>请先在「资产」页导入账本并添加 EVM 钱包地址，本页将自动同步各地址的 YT-stcUSD 余额与已累计 $CAP 奖励。</span>
      </Callout>
    ) : assetStatus.imported && assetStatus.evmWalletCount === 0 ? (
      <Callout tone="info">
        <strong>资产模块尚未添加 EVM 钱包地址</strong>
        <span>前往「资产 → 交易所连接 → EVM 钱包」添加持有 YT-stcUSD 的地址后，本页会自动读取仓位与奖励；下方仍可查看全网活动、资金费率并登记手动对冲。</span>
      </Callout>
    ) : null}

    <section className="panel capyt-maturity" aria-label="YT 到期进度">
      <div className="capyt-maturity-head">
        <div className="capyt-maturity-title">
          <span className="capyt-maturity-label">YT 到期进度</span>
          {maturity.status === 'matured'
            ? <span className="capyt-badge ok">已到期</span>
            : maturity.status === 'before_start'
              ? <span className="capyt-badge info">活动未开始</span>
              : <span className="capyt-meta num">已过 {fmtPct(maturity.elapsedPct, 1)} · 剩 {fmtPct(maturity.remainingPct, 1)}</span>}
        </div>
        <strong className={`capyt-maturity-left num${maturity.status === 'matured' ? ' done' : ''}`}>
          {maturity.status === 'matured'
            ? '已到期'
            : `距到期还剩 ${fmtDurationLeft(maturity.remainingMs)}`}
        </strong>
      </div>
      <progress
        className={`capyt-progress capyt-maturity-progress${maturity.status === 'matured' ? ' done' : ''}`}
        max={100}
        value={maturity.elapsedPct}
        aria-label={`YT 到期进度 ${fmtPct(maturity.elapsedPct, 1)}`}
      />
      <div className="capyt-maturity-foot">
        <span className="num">起息 {fmtUtcDateShort(maturity.startAt)}</span>
        <span className="num">
          {maturity.status === 'before_start'
            ? `距开始 ${fmtDurationLeft(maturity.untilStartMs)} · 总期 ${fmtDays(maturity.totalDays)}`
            : maturity.status === 'matured'
              ? `已满 ${fmtDays(maturity.totalDays)}（100.0%）`
              : `已过 ${fmtDays(maturity.elapsedDays)} / 总 ${fmtDays(maturity.totalDays)}`}
        </span>
        <span className="num">到期 {fmtUtcDateShort(maturity.maturityAt)}</span>
      </div>
    </section>

    <div className="capyt-kpis">
      <article className="panel capyt-kpi">
        <span className="capyt-kpi-label">我的 YT-stcUSD 仓位</span>
        <strong className="capyt-kpi-val num">{fmtCompactNum(position.totalEffectiveYt, 2)} YT</strong>
        <div className="capyt-kpi-sub">
          <span>链上 {fmtCompactNum(position.totalOnchainYt, 2)} · 官方计奖 {fmtCompactNum(position.totalEligibleYt, 2)}</span>
          <span>到期息(扣5%费) {fmtUsd(position.expectedYieldUsd)} · {position.basisMode === 'cost' ? `投入 ${fmtUsd(position.basisUsd)}` : position.basisMode === 'mixed' ? `混合成本 ${fmtUsd(position.basisUsd)}` : `现值 ${fmtUsd(position.currentValueUsd)}`}</span>
        </div>
      </article>

      <article className="panel capyt-kpi">
        <span className="capyt-kpi-label">已累计 $CAP 奖励</span>
        <strong className="capyt-kpi-val num"><LiveCapQty value={position.accruedCap} perDay={position.liveAccrualCapPerDay} receivedAt={receivedAt} digits={1} /> CAP</strong>
        <div className="capyt-kpi-sub">
          <span>按现价约 {fmtUsd(position.accruedCap !== null && market.capPriceUsd !== null ? position.accruedCap * market.capPriceUsd : null)}</span>
          <span>当前日增 {fmtCapQty(position.dailyAccrualCapNow, 0)} CAP/天（{fmtUsd(position.dailyAccrualUsdNow)}/天）</span>
        </div>
      </article>

      <article className="panel capyt-kpi">
        <span className="capyt-kpi-label">预期到期总 $CAP（当前规模）</span>
        <strong className="capyt-kpi-val num">{fmtCapQty(position.expectedTotalCap, 0)} CAP</strong>
        <div className="capyt-kpi-sub">
          <span>
            预计净盈亏 <em className={signClass(position.netPnlUsd)}>{fmtSignedUsd(position.netPnlUsd)}</em>（ROI {fmtSignedPct(position.roiPct)}）
          </span>
          <span>保本 CAP 价 {fmtPriceUsd(position.breakevenCapPriceUsd)}（现价 {fmtPriceUsd(market.capPriceUsd)}）</span>
        </div>
      </article>

      <article className="panel capyt-kpi">
        <span className="capyt-kpi-label">已对冲 CAP 永续空单</span>
        <strong className="capyt-kpi-val num">{positionsOk ? `${fmtCapQty(hedge.totalHedgedCap, 0)} CAP` : '等待持仓'}</strong>
        <div className="capyt-kpi-sub">
          {positionsOk ? <>
            <span>覆盖已累计 {fmtPct(hedge.coverageAccruedPct, 1)} · 覆盖预期总奖 {fmtPct(hedge.coverageExpectedPct, 1)}</span>
            <span>净未对冲 {fmtCapQty(hedge.netUnhedgedCap, 0)} CAP · 均价 {fmtPriceUsd(hedge.weightedEntryPriceUsd)}</span>
          </> : <span>{manualLabel}{!autoOk ? '，自动持仓待核实' : ''}</span>}
        </div>
      </article>
    </div>

    <div className="capyt-two-col">
      <section className="panel capyt-panel" aria-label="全网参与奖励活动概览">
        <div className="section-head">
          <h2>全网活动与扩容进度</h2>
          <span className="capyt-meta" title="合格 YT、参与地址数来自 Cap 官方整点快照，每小时更新；累计已发与剩余池按释放速率实时外推；链上总供应实时读取">官方整点快照 {fmtIsoShort(campaign.asOf)} · 已发按速率实时外推</span>
        </div>
        <dl className="capyt-kv-grid">
          <div><dt>全网参与计奖 YT</dt><dd className="num">{fmtCompactNum(campaign.ytTotal, 2)}</dd></div>
          <div><dt>链上 YT 总供应</dt><dd className="num">{fmtCompactNum(campaign.onchainTotalSupply, 2)}（合格 {fmtPct(campaign.ytEligibleRatioPct, 1)}）</dd></div>
          <div><dt>参与地址数</dt><dd className="num">{campaign.holders !== null ? campaign.holders : '—'}</dd></div>
          <div><dt>当前奖励池</dt><dd className="num">{fmtCompactNum(campaign.currentPoolCap, 2)} CAP</dd></div>
          <div><dt>全网累计已发</dt><dd className="num">{fmtCompactNum(campaign.cumulativeCapAllocated, 2)} CAP</dd></div>
          <div><dt>剩余待释放池</dt><dd className="num">{fmtCompactNum(campaign.remainingCapPool, 2)} CAP</dd></div>
          <div><dt>日均释放速率</dt><dd className="num">{fmtCapQty(campaign.dailyEmissionCap, 0)} CAP/天</dd></div>
          <div><dt>每 100 万 YT 日产</dt><dd className="num">{fmtCapQty(campaign.capPerMillionYtPerDay, 0)} CAP/天</dd></div>
        </dl>
        <div className="capyt-progress-wrap">
          <div className="capyt-progress-head">
            <span>距 $65M 扩容门槛（15M → 25M $CAP）</span>
            <strong className="num">{fmtCompactNum(campaign.ytTotal, 2)} / 65.00M（{fmtPct(campaign.progressToExpansionPct, 1)}）</strong>
          </div>
          <progress className="capyt-progress" max={100} value={expansionPct} />
        </div>
      </section>

      <section className="panel capyt-panel" aria-label="Pendle V2 与 CAP 实时行情">
        <div className="section-head">
          <h2>Pendle V2 市场与 $CAP 行情</h2>
          <span className="capyt-meta">计价资产 cUSD ≈ $1 · 收益费 5%</span>
        </div>
        <dl className="capyt-kv-grid">
          <div><dt>Implied APY</dt><dd className="num">{fmtPct(market.impliedApyPct, 2)}</dd></div>
          <div><dt>Underlying APY</dt><dd className="num">{fmtPct(market.underlyingApyPct, 2)}</dd></div>
          <div><dt>YT 价格</dt><dd className="num">{fmtPriceUsd(market.ytPriceUsd, 5)}</dd></div>
          <div><dt>PT 价格</dt><dd className="num">{fmtPriceUsd(market.ptPriceUsd, 5)}</dd></div>
          <div><dt>SY 汇率 (cUSD)</dt><dd className="num">{market.syPriceUsd !== null ? market.syPriceUsd.toFixed(4) : '—'}</dd></div>
          <div><dt>$CAP 现价</dt><dd className="num">{fmtPriceUsd(market.capPriceUsd, 5)} {market.capPriceSource ? `(${market.capPriceSource})` : ''}</dd></div>
          <div><dt>市场流动性</dt><dd className="num">{fmtCompactUsd(market.liquidityUsd)}</dd></div>
          <div><dt>24h 成交量</dt><dd className="num">{fmtCompactUsd(market.volume24hUsd)}</dd></div>
        </dl>
      </section>
    </div>

    <CapYtAlertsPanel
      summary={alertsSummary}
      onExpired={onExpired}
      onSaved={() => { void snapRes.refresh(); }}
    />

    <section className="panel capyt-panel" aria-label="Morpho PT-stcUSD 借贷池状态">
      <div className="section-head">
        <h2>Morpho Blue PT-stcUSD 借贷池</h2>
        <span className="capyt-meta">
          已监测 {morpho.marketCount} 池（已放量 {morpho.activeMarketCount} 池） · 总存款 {fmtCompactUsd(morpho.totalSupplyUsd)} · 总已借 {fmtCompactUsd(morpho.totalBorrowUsd)}
        </span>
      </div>
      <div className="capyt-table-wrap">
        {morpho.markets.length === 0 ? (
          <TableEmpty>暂未检测到 PT-stcUSD Morpho Blue 借贷池数据</TableEmpty>
        ) : (
          <table className="data">
            <thead>
              <tr>
                <th>市场 / 短 ID</th>
                <th className="num">LLTV</th>
                <th className="num">总存款</th>
                <th className="num">已借 / 可借</th>
                <th className="num">利用率</th>
                <th className="num">借款 APY</th>
                <th>状态</th>
              </tr>
            </thead>
            <tbody>
              {morpho.markets.map(m => (
                <tr key={m.idShort}>
                  <td>
                    <strong>{m.label}</strong>
                    <span className="capyt-tag muted">{m.idShort}</span>
                    {m.isCore ? <span className="capyt-tag info">核心监测</span> : null}
                  </td>
                  <td className="num">{fmtPct(m.lltvPct, 1)}</td>
                  <td className="num">{fmtCompactUsd(m.supplyUsd)}</td>
                  <td className="num">{fmtCompactUsd(m.borrowUsd)} / {fmtCompactUsd(m.liquidityUsd)}</td>
                  <td className="num">{fmtPct(m.utilizationPct, 1)}</td>
                  <td className="num">{fmtPct(m.borrowApyPct, 2)}</td>
                  <td>
                    {m.active ? (
                      <span className="capyt-badge ok">已放量</span>
                    ) : (
                      <span className="capyt-badge warn">待放量 / 冒烟</span>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>
    </section>

    <section className="panel capyt-panel" aria-label="全网活动历史曲线">
      <div className="capyt-chart-head">
        <div className="capyt-seg" role="tablist" aria-label="曲线指标切换">
          {CAP_YT_CHART_TABS.map(item => (
            <button
              key={item.id}
              type="button"
              role="tab"
              aria-selected={chartTab === item.id}
              className={`capyt-seg-btn${chartTab === item.id ? ' active' : ''}`}
              onClick={() => setChartTab(item.id)}
            >
              {item.label}
            </button>
          ))}
        </div>
        <div className="capyt-seg" role="group" aria-label="时间区间切换">
          {CAP_YT_RANGE_OPTIONS.map(opt => (
            <button
              key={opt.id}
              type="button"
              aria-pressed={range === opt.id}
              className={`capyt-seg-btn${range === opt.id ? ' active' : ''}`}
              onClick={() => setRange(opt.id)}
            >
              {opt.label}
            </button>
          ))}
        </div>
      </div>
      <div className="capyt-chart-box">
        {!history && histRes.status === 'loading' ? (
          <TableEmpty>正在加载全网历史序列…</TableEmpty>
        ) : plot && plot.hasData ? (
          <SvgPlot
            rows={plot.rows}
            hoverRows={plot.hoverRows}
            xDomain={plot.xDomain}
            yDomain={plot.yDomain}
            yTicks={plot.yTicks}
            yTick={CHART_META[chartTab].yTick}
            xTick={xTick}
            layers={CHART_META[chartTab].layers}
            references={chartTab === 'yt' ? ytRefs : chartTab === 'cap' ? capRefs : decayRefs}
            margin={PLOT_MARGIN}
            label={CHART_META[chartTab].label}
            height={230}
            tooltip={renderTooltip}
          />
        ) : (
          <TableEmpty>{histRes.error ? `历史曲线读取失败：${histRes.error instanceof Error ? histRes.error.message : String(histRes.error)}` : chartTab === 'decay' ? '暂无含 YT / CAP 价格的本地采样（每 5 分钟采样一次）' : '暂无历史曲线数据'}</TableEmpty>
        )}
      </div>
    </section>

    <section className="panel capyt-panel" aria-label="我的钱包 YT 仓位与投入成本">
      <div className="section-head">
        <h2>我的钱包仓位（复用资产 EVM 地址）</h2>
        <span className="capyt-meta">仅展示钱包名称与地址末 4 位，完整地址不离开服务端</span>
      </div>
      {costError ? <p className="panel-note err">{costError}</p> : null}
      <div className="capyt-table-wrap">
        {wallets.length === 0 ? (
          <TableEmpty>尚未同步到资产 EVM 钱包地址；请在「资产 → 交易所连接 → EVM 钱包」添加后刷新。</TableEmpty>
        ) : (
          <table className="data">
            <thead>
              <tr>
                <th>钱包</th>
                <th className="num">链上 YT</th>
                <th className="num">官方计奖 YT</th>
                <th className="num">已累计 CAP</th>
                <th className="num">预期总 CAP</th>
                <th className="num">预期到期息</th>
                <th>投入成本 (USDC)</th>
                <th>状态</th>
              </tr>
            </thead>
            <tbody>
              {wallets.map(w => {
                const draftVal = costDrafts[w.walletId] ?? (w.costUsd !== null ? String(w.costUsd) : '');
                const dirty = costDrafts[w.walletId] !== undefined;
                return <tr key={w.walletId}>
                  <td><strong>{fmtWalletTag(w.name, w.label)}</strong></td>
                  <td className="num">{fmtCompactNum(w.onchainYt, 2)}</td>
                  <td className="num">{fmtCompactNum(w.eligibleYt, 2)}</td>
                  <td className="num">{fmtCapQty(w.accruedCap, 1)}</td>
                  <td className="num">{fmtCapQty(w.expectedTotalCap, 0)}</td>
                  <td className="num">{fmtUsd(w.expectedYieldUsd)}</td>
                  <td>
                    <div className="capyt-inline-edit">
                      <input
                        type="text"
                        inputMode="decimal"
                        aria-label={`${w.name} 投入成本 USDC`}
                        placeholder="留空按现值"
                        value={draftVal}
                        disabled={storage.degraded || savingWalletId === w.walletId}
                        onChange={e => setCostDrafts(prev => ({ ...prev, [w.walletId]: e.target.value }))}
                      />
                      <button
                        type="button"
                        className="btn ghost sm"
                        disabled={storage.degraded || savingWalletId === w.walletId || (!dirty && w.costUsd === null && !draftVal)}
                        onClick={() => void handleSaveCost(w.walletId, w.costUsd)}
                      >
                        {savingWalletId === w.walletId ? '保存中' : '保存'}
                      </button>
                    </div>
                  </td>
                  <td>
                    {w.error ? (
                      <span className="capyt-badge err">{w.error}</span>
                    ) : w.pendingEligibility ? (
                      <span className="capyt-badge warn">链上待下小时计入</span>
                    ) : (
                      <span className="capyt-badge ok">正常</span>
                    )}
                  </td>
                </tr>;
              })}
            </tbody>
          </table>
        )}
      </div>
    </section>

    <section className="panel capyt-panel" aria-label="到期稀释与收益情景矩阵">
      <div className="section-head">
        <h2>到期稀释与收益情景矩阵</h2>
        <span className="capyt-meta">
          基准成本：{position.basisMode === 'cost' ? `已录入投入 ${fmtUsd(position.basisUsd)}` : position.basisMode === 'mixed' ? `已录入 + 现值折算 ${fmtUsd(position.basisUsd)}` : position.basisMode === 'mark' ? `按当前市值 ${fmtUsd(position.basisUsd)}` : '未持仓'} · $CAP 现价 {fmtPriceUsd(market.capPriceUsd)}
        </span>
      </div>
      <div className="capyt-table-wrap">
        {scenarios.length === 0 ? (
          <TableEmpty>等待全网活动数据以计算情景矩阵</TableEmpty>
        ) : (
          <table className="data">
            <thead>
              <tr>
                <th>全网合格 YT 情景</th>
                <th className="num">奖励池</th>
                <th className="num">我的份额</th>
                <th className="num">预计总 CAP</th>
                <th className="num">奖励估值</th>
                <th className="num">未对冲净盈亏 / ROI</th>
                <th className="num">含对冲净盈亏</th>
                <th className="num">保本 CAP 价</th>
              </tr>
            </thead>
            <tbody>
              {scenarios.map(s => (
                <tr key={s.id} className={s.id === 'current' ? 'capyt-row-highlight' : undefined}>
                  <td><strong>{s.label}</strong></td>
                  <td className="num">{fmtCompactNum(s.poolCap, 0)}</td>
                  <td className="num">{fmtPct(s.mySharePct, 3)}</td>
                  <td className="num">{fmtCapQty(s.expectedTotalCap, 0)}</td>
                  <td className="num">{fmtUsd(s.expectedCapValueUsd)}</td>
                  <td className={`num ${signClass(s.netPnlUsd)}`}>
                    {fmtSignedUsd(s.netPnlUsd)} ({fmtSignedPct(s.roiPct, 1)})
                  </td>
                  <td className={`num ${signClass(positionsOk ? s.hedgedNetPnlUsd : null)}`}>
                    {fmtSignedUsd(positionsOk ? s.hedgedNetPnlUsd : null)}
                  </td>
                  <td className="num">{fmtPriceUsd(s.breakevenCapPriceUsd, 5)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>
    </section>

    <CapYtHedgePlanPanel snapshot={data} now={sourceNow} ready={snapRes.status === 'ready'} />

    <div className="capyt-two-col">
      <section className="panel capyt-panel" aria-label="CAP 空单对冲明细">
        <div className="section-head">
          <h2>已对冲部分（资产自动 + 手动登记）</h2>
          <span className="capyt-meta">
            {autoOk ? `自动 ${fmtCapQty(hedge.autoShortCap, 0)}` : '自动持仓待核实'} · {manualLabel}
          </span>
        </div>
        <p className="panel-note">仅同步资产实时持仓支持的场所。Gate、Bitget 等场所的空单需手动登记。</p>
        {!autoOk ? <p className="panel-note err">{sources.positions.error ?? '等待自动持仓'}，自动明细仅供参考</p> : null}
        {hedgeError ? <p className="panel-note err">{hedgeError}</p> : null}
        <div className="capyt-table-wrap">
          {hedge.positions.length === 0 ? (
            <TableEmpty>{positionsOk ? '暂未检测到 CAP 永续空单' : '等待完整的对冲记录'}</TableEmpty>
          ) : (
            <table className="data">
              <thead>
                <tr>
                  <th>来源 / 场所</th>
                  <th className="num">空单 CAP</th>
                  <th className="num">均价</th>
                  <th className="num">浮盈亏</th>
                  <th>备注 / 操作</th>
                </tr>
              </thead>
              <tbody>
                {hedge.positions.map(pos => (
                  <tr key={pos.id}>
                    <td>
                      <strong>{pos.venue}</strong>
                      <span className={`capyt-tag ${pos.source === 'asset' ? 'info' : 'muted'}`}>
                        {pos.source === 'asset' ? '资产自动' : '手动'}
                      </span>
                    </td>
                    <td className="num">{fmtCapQty(pos.qty, 1)}</td>
                    <td className="num">{fmtPriceUsd(pos.entryPriceUsd, 5)}</td>
                    <td className={`num ${signClass(pos.unrealizedPnlUsd)}`}>
                      {fmtSignedUsd(pos.unrealizedPnlUsd)}
                    </td>
                    <td>
                      <div className="capyt-hedge-ops">
                        <span className="capyt-note-text">{pos.note || pos.accountName}</span>
                        {pos.source === 'manual' ? (
                          <span className="capyt-btn-group">
                            <button
                              type="button"
                              className="btn ghost sm"
                              disabled={storage.degraded}
                              onClick={() => setHedgeDraft({
                                id: pos.id,
                                venue: pos.venue,
                                qty: String(pos.qty),
                                entryPriceUsd: pos.entryPriceUsd !== null ? String(pos.entryPriceUsd) : '',
                                note: pos.note,
                              })}
                            >
                              编辑
                            </button>
                            <button
                              type="button"
                              className="btn ghost sm"
                              disabled={storage.degraded || deletingHedgeId === pos.id}
                              onClick={() => void handleDeleteHedge(pos.id)}
                            >
                              {deletingHedgeId === pos.id ? '删除中' : '删除'}
                            </button>
                          </span>
                        ) : null}
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </div>

        <form className="capyt-hedge-form" onSubmit={handleSaveHedge} aria-label="添加或编辑手动对冲单">
          <div className="capyt-form-grid">
            <label className="capyt-field">
              <span>交易所</span>
              <input
                type="text"
                value={hedgeDraft.venue}
                placeholder="如 Binance / Gate / Lighter"
                disabled={storage.degraded || savingHedge}
                onChange={e => setHedgeDraft(prev => ({ ...prev, venue: e.target.value }))}
              />
            </label>
            <label className="capyt-field">
              <span>做空 CAP 数量</span>
              <input
                type="text"
                inputMode="decimal"
                value={hedgeDraft.qty}
                placeholder="如 150000"
                disabled={storage.degraded || savingHedge}
                onChange={e => setHedgeDraft(prev => ({ ...prev, qty: e.target.value }))}
              />
            </label>
            <label className="capyt-field">
              <span>开仓均价 USD（选填）</span>
              <input
                type="text"
                inputMode="decimal"
                value={hedgeDraft.entryPriceUsd}
                placeholder="如 0.0625"
                disabled={storage.degraded || savingHedge}
                onChange={e => setHedgeDraft(prev => ({ ...prev, entryPriceUsd: e.target.value }))}
              />
            </label>
            <label className="capyt-field">
              <span>备注（选填）</span>
              <input
                type="text"
                value={hedgeDraft.note}
                placeholder="如 锁 50% 预期奖励"
                disabled={storage.degraded || savingHedge}
                onChange={e => setHedgeDraft(prev => ({ ...prev, note: e.target.value }))}
              />
            </label>
          </div>
          <div className="capyt-form-actions">
            <button type="submit" className="btn primary sm" disabled={storage.degraded || savingHedge}>
              {savingHedge ? '保存中…' : hedgeDraft.id ? '更新手动对冲' : '登记手动对冲'}
            </button>
            {hedgeDraft.id ? (
              <button type="button" className="btn ghost sm" onClick={() => setHedgeDraft(EMPTY_MANUAL_HEDGE_DRAFT)}>
                取消编辑
              </button>
            ) : null}
          </div>
        </form>
      </section>

      <section className="panel capyt-panel" aria-label="多所 CAP 永续资金费率">
        <div className="section-head">
          <h2>多所 CAP 永续资金费率</h2>
          <span className="capyt-meta">正费率 = 空头收取资金费 · 负费率 = 空头支付 · 未平仓量按单边 USD</span>
        </div>
        <div className="capyt-table-wrap">
          {funding.length === 0 ? (
            <TableEmpty>暂未获取到 CAP 永续资金费率</TableEmpty>
          ) : (() => {
            const oiRows = funding.filter(
              (item): item is typeof item & { openInterestUsd: number } =>
                typeof item.openInterestUsd === 'number' && Number.isFinite(item.openInterestUsd) && item.openInterestUsd >= 0,
            );
            const totalOpenInterestUsd = oiRows.length > 0
              ? oiRows.reduce((sum, item) => sum + item.openInterestUsd, 0)
              : null;
            return (
              <table className="data">
                <thead>
                  <tr>
                    <th>交易所</th>
                    <th className="num">标记价</th>
                    <th className="num">当期费率</th>
                    <th className="num">年化费率</th>
                    <th className="num">未平仓量</th>
                  </tr>
                </thead>
                <tbody>
                  {funding.map(item => (
                    <tr key={`${item.venue}-${item.symbol}`}>
                      <td>
                        <strong>{item.venue}</strong>
                        <span className="capyt-tag muted">{item.intervalHours !== null ? `${item.intervalHours}h` : '—'}</span>
                      </td>
                      <td className="num">{fmtPriceUsd(item.markPriceUsd, 5)}</td>
                      <td className="num">
                        {item.fundingRatePeriod !== null ? `${(item.fundingRatePeriod * 100).toFixed(4)}%` : '—'}
                      </td>
                      <td className={`num ${signClass(item.fundingAnnualizedPct)}`}>
                        {fmtSignedPct(item.fundingAnnualizedPct, 2)}
                      </td>
                      <td className="num">{fmtCompactUsd(item.openInterestUsd)}</td>
                    </tr>
                  ))}
                </tbody>
                {totalOpenInterestUsd !== null ? (
                  <tfoot>
                    <tr>
                      <td>
                        <strong>合计</strong>
                        <span className="capyt-tag muted">{oiRows.length}/{funding.length} 所</span>
                      </td>
                      <td className="num">—</td>
                      <td className="num">—</td>
                      <td className="num">—</td>
                      <td className="num">{fmtCompactUsd(totalOpenInterestUsd)}</td>
                    </tr>
                  </tfoot>
                ) : null}
              </table>
            );
          })()}
        </div>
      </section>
    </div>

    <details className="panel capyt-details">
      <summary>主网合约与活动口径说明</summary>
      <dl className="capyt-contracts">
        <div><dt>Pendle Market</dt><dd><code>{data.contracts.market}</code></dd></div>
        <div><dt>YT-stcUSD</dt><dd><code>{data.contracts.yt}</code></dd></div>
        <div><dt>PT-stcUSD</dt><dd><code>{data.contracts.pt}</code></dd></div>
        <div><dt>SY-stcUSD</dt><dd><code>{data.contracts.sy}</code></dd></div>
        <div><dt>$CAP Token</dt><dd><code>{data.contracts.capToken}</code></dd></div>
        <div><dt>Morpho Blue</dt><dd><code>{data.contracts.morphoBlue}</code></dd></div>
        <div><dt>Morpho PT/USDC Market ID</dt><dd><code>{data.contracts.morphoPtUsdcMarketId}</code></dd></div>
        <div><dt>Morpho Oracle</dt><dd><code>{data.contracts.morphoPtUsdcOracle}</code></dd></div>
        <div><dt>Pendle Router V4</dt><dd><code>{data.contracts.pendleRouter}</code></dd></div>
        <div><dt>活动窗口</dt><dd>2026-11-26 09:00 UTC → 2027-03-18 00:00 UTC（不计入官网未展示的 USDC 字段）</dd></div>
      </dl>
    </details>
  </section>;
}
