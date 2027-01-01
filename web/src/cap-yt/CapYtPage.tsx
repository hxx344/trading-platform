import { useListFilters } from '../shared/use-list-filters.ts';
import { CAP_CASH_LOADING } from '../../../src/cap-yt/cash.ts';
// Cap Pendle YT-stcUSD 独立监控页（#/cap-yt、#/cap-yt/hedge、#/cap-yt/market、#/cap-yt/dump、#/cap-yt/alerts，docs/cap-yt.md）：
// - 顶部持久概览区（页头 + 折叠数据源健康抽屉、双进度细条、4 关键 KPI、5 URL 子页签导航）；
// - 复用资产模块 EVM 钱包地址（仅显示名称与末 4 位，严禁暴露完整 42 位地址）；
// - 零内联 style=、零 <script>，遵循严格 CSP。
import './cap-yt.css';
import { ChevronDown, Plus, RefreshCw, X } from 'lucide-react';
import { lazy, Suspense, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { CAP_YT_CAMPAIGN } from '../../../src/cap-yt/contracts.ts';
import type { CapYtAlertsView } from '../../../src/cap-yt/alerts.ts';
import type { CapYtHistoryView, CapYtRefreshResult, CapYtSnapshotView } from '../../../src/cap-yt/model.ts';
import { api, ApiError } from '../api.ts';
import {
  CAP_YT_ALERTS_CONFIG_PATH,
  CAP_YT_ALERTS_PATH,
  CAP_YT_ALERTS_REFRESH_MS,
  CAP_YT_ALERTS_TEST_PATH,
  CAP_YT_ALERTS_WRITE_TIMEOUT_MS,
  capYtAlertConfigToDraft,
  capYtAlertDraftDirty,
  capYtAlertDraftToConfig,
  parseCapYtAlertsView,
  type CapYtAlertDraft,
} from './cap-yt-alerts-form.ts';
import {
  buildCapYtHealthItems,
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
  CAP_YT_TABS,
  capYtDisplayAt,
  capYtHref,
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
  parseWalletCostDraft,
  parseManualHedgeDraft,
  summarizeCapYtFundingOi,
  summarizeCapYtHealth,
  summarizeCapYtHedgePositions,
  type CapYtChartTab,
  type CapYtHealthItem,
  type CapYtPlotRow,
  type CapYtTab,
  type ManualHedgeDraft,
  type WalletCostDraft,
} from './cap-yt-form.ts';
import {
  buildCapYtHedgePlan,
  CAP_YT_HEDGE_DRAFT_STORAGE_KEY,
  capYtEffectiveTolerance,
  capYtHedgePlanInputFromSnapshot,
  capYtToleranceFloor,
  decodeHedgePlanDrafts,
  DEFAULT_HEDGE_PLAN_DRAFTS,
  formatCapYtDilutionTag,
  formatCapYtScaleM,
  parseHedgePlanDrafts,
  summarizeCapYtHedgeAction,
  validateCapYtDilutionTarget,
  type StoredHedgePlanDrafts,
} from './cap-yt-hedge-plan.ts';
import { LazyBoundary } from '../LazyBoundary.tsx';
import { Callout, StatePanel, TableEmpty } from '../StateViews.tsx';
import { readFailure } from '../live-resource.ts';
import type { CapYtAlertEditorState, CapYtAlertNotice } from './CapYtAlertsPanel.tsx';
import { SvgPlot, type PlotLayer } from '../svg-plot.tsx';
import { useCoarseNow, useLiveResource } from '../use-live-resource.ts';

const CapYtAlertsPanel = lazy(() => import('./CapYtAlertsPanel.tsx').then(m => ({ default: m.CapYtAlertsPanel })));
const CapYtDumpPanel = lazy(() => import('./CapYtDumpPanel.tsx').then(m => ({ default: m.CapYtDumpPanel })));
const CapYtHedgePlanPanel = lazy(() => import('./CapYtHedgePlanPanel.tsx').then(m => ({ default: m.CapYtHedgePlanPanel })));
const CapYtExitPanel = lazy(() => import('./CapYtExitPanel.tsx').then(m => ({ default: m.CapYtExitPanel })));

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

function loadHedgePlanDrafts(): StoredHedgePlanDrafts {
  try {
    return decodeHedgePlanDrafts(window.localStorage.getItem(CAP_YT_HEDGE_DRAFT_STORAGE_KEY));
  } catch {
    return DEFAULT_HEDGE_PLAN_DRAFTS;
  }
}

/** 按当前日增速率逐秒外推的 $CAP 数量（复用父页 1s 粗时钟，以收到快照的本地时刻为基准，避开时钟偏差）。 */
function LiveCapQty({ value, perDay, receivedAt, now, digits, remainingMs }: { remainingMs: number; value: number | null; perDay: number | null | undefined; receivedAt: number; now: number; digits: number }) {
  if (value === null) return <>{fmtCapQty(null, digits)}</>;
  const elapsed = Math.min(LIVE_ACCRUAL_MAX_MS, Math.max(0, remainingMs), Math.max(0, now - receivedAt));
  const extra = typeof perDay === 'number' && perDay > 0 ? (perDay * elapsed) / 86_400_000 : 0;
  return <>{fmtCapQty(value + extra, digits)}</>;
}

function signClass(v: number | null): string {
  if (v === null || !Number.isFinite(v)) return '';
  return v >= 0 ? 'capyt-pos' : 'capyt-neg';
}

function HealthGrid({ items }: { items: readonly CapYtHealthItem[] }) {
  return <div className="capyt-health-grid">
    {items.map(item => (
      <div key={item.id} className={`capyt-health-item ${item.tone}`} title={item.detail}>
        <span className="capyt-health-item-label">
          <i className={`capyt-dot ${item.tone}`} aria-hidden="true" />
          <span>{item.label}</span>
        </span>
        <strong className="capyt-health-item-val">{item.value}</strong>
      </div>
    ))}
  </div>;
}

export function CapYtPage({ tab, onExpired }: { tab: CapYtTab; onExpired: () => void }) {
  const [{ range, chartTab }, changeChart] = useListFilters('capYt.chart', {
    range: ['all', '7d', '30d'], chartTab: ['yt', 'cap', 'decay'],
  });
  const [refreshing, setRefreshing] = useState(false);
  const [refreshNote, setRefreshNote] = useState<string | null>(null);
  const [healthOpen, setHealthOpen] = useState(false);
  const refreshingRef = useRef(false);
  const refreshAbortRef = useRef<AbortController | null>(null);

  // 每钱包投入成本草稿与提交态
  const [costDrafts, setCostDrafts] = useState<Record<string, WalletCostDraft>>({});
  const [savingWalletId, setSavingWalletId] = useState<string | null>(null);
  const savingWalletRef = useRef<string | null>(null);
  const [costError, setCostError] = useState<string | null>(null);

  // 手动 CAP 对冲折叠抽屉、草稿与提交态
  const [hedgeFormOpen, setHedgeFormOpen] = useState(false);
  const [hedgeDraft, setHedgeDraft] = useState<ManualHedgeDraft>(EMPTY_MANUAL_HEDGE_DRAFT);
  const editingHedgeIdRef = useRef<string | null>(null);
  editingHedgeIdRef.current = hedgeDraft.id ?? null;
  const [savingHedge, setSavingHedge] = useState(false);
  const savingHedgeRef = useRef(false);
  const [deletingHedgeId, setDeletingHedgeId] = useState<string | null>(null);
  const deletingHedgeRef = useRef<string | null>(null);
  const [hedgeError, setHedgeError] = useState<string | null>(null);

  // 提升对冲测算草稿，确保 KPI #4、对冲页签徽标与对冲面板严格同源且切页不丢失输入
  const [hedgePlanDrafts, setHedgePlanDrafts] = useState<StoredHedgePlanDrafts>(loadHedgePlanDrafts);

  // 提升告警面板 L089 编辑器、并发写锁、代次控制与提示状态，切离告警页签停轮询、切回保留草稿与在途保存态
  const [alertsEditor, setAlertsEditor] = useState<CapYtAlertEditorState | null>(null);
  const [alertsStaleConflict, setAlertsStaleConflict] = useState(false);
  const [alertsSaving, setAlertsSaving] = useState(false);
  const [alertsReloading, setAlertsReloading] = useState(false);
  const [alertsTesting, setAlertsTesting] = useState(false);
  const [alertsNotice, setAlertsNotice] = useState<CapYtAlertNotice | null>(null);
  const alertsSavingRef = useRef(false);
  const alertsReloadingRef = useRef(false);
  const alertsTestingRef = useRef(false);
  const alertsOpSeqRef = useRef(0);
  const alertsDirtyRef = useRef(false);

  useEffect(() => {
    try {
      window.localStorage.setItem(CAP_YT_HEDGE_DRAFT_STORAGE_KEY, JSON.stringify(hedgePlanDrafts));
    } catch {
      // 隐私模式或存储已满时只是不记忆输入
    }
  }, [hedgePlanDrafts]);

  useEffect(() => {
    if (!healthOpen) return undefined;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setHealthOpen(false);
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [healthOpen]);

  const now = useCoarseNow(1_000);

  // 每个页面实例的轮询、手动刷新和保存应答共用同一个快照接收器。
  const [receiver] = useState(() => createCapYtSnapshotReceiver());
  const [checkingCash, setCheckingCash] = useState(false);
  const snapRes = useLiveResource<CapYtSnapshotView>(CAP_YT_SNAPSHOT_PATH, {
    intervalMs: checkingCash ? 1000 : CAP_YT_POLL_MS,
    timeoutMs: CAP_YT_READ_TIMEOUT_MS,
    parse: receiver.parse,
    onExpired,
  });

  // 只加快读取已有服务端快照，不触发交易所刷新。限制在一次后台核对的时限内。
  const cashWaiting = snapRes.data?.settlement?.cashIssue === CAP_CASH_LOADING;
  useEffect(() => {
    setCheckingCash(cashWaiting);
    if (!cashWaiting) return;
    const timer = window.setTimeout(() => setCheckingCash(false), 45_000);
    return () => window.clearTimeout(timer);
  }, [cashWaiting]);

  // 历史曲线仅在「全网与市场」页签轮询，切离即停
  const histPath = `${CAP_YT_HISTORY_PATH}?range=${range}`;
  const histRes = useLiveResource<CapYtHistoryView>(histPath, {
    intervalMs: CAP_YT_HISTORY_POLL_MS,
    timeoutMs: CAP_YT_READ_TIMEOUT_MS,
    enabled: tab === 'market',
    parse: parseCapYtHistory,
    onExpired,
  });

  // 告警详情仅在「告警与配置」页签订阅轮询，切离即停；由父页托管以保证跨页签在途保存完成后可立即 commit 取消旧 GET（L089）
  const alertsRes = useLiveResource<CapYtAlertsView>(CAP_YT_ALERTS_PATH, {
    intervalMs: CAP_YT_ALERTS_REFRESH_MS,
    timeoutMs: CAP_YT_READ_TIMEOUT_MS,
    enabled: tab === 'alerts',
    parse: parseCapYtAlertsView,
    onExpired,
  });

  const alertsData = alertsRes.data;
  const alertsDirty = alertsEditor !== null && capYtAlertDraftDirty(alertsEditor.draft, alertsEditor.baseConfig);
  alertsDirtyRef.current = alertsDirty;

  useEffect(() => {
    if (!alertsData) return;
    // 单调修订保护：绝不允许低版本迟到 GET 回滚已保存的高版本 editor
    if (!alertsEditor) {
      setAlertsEditor({
        baseRevision: alertsData.revision,
        baseConfig: alertsData.config,
        draft: capYtAlertConfigToDraft(alertsData.config),
      });
      setAlertsStaleConflict(false);
    } else if (
      !alertsDirtyRef.current
      && !alertsSavingRef.current
      && !alertsReloadingRef.current
      && alertsData.revision > alertsEditor.baseRevision
    ) {
      setAlertsEditor({
        baseRevision: alertsData.revision,
        baseConfig: alertsData.config,
        draft: capYtAlertConfigToDraft(alertsData.config),
      });
      setAlertsStaleConflict(false);
    }
  }, [alertsData, alertsEditor]);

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
  const capRefs = useMemo(() => [{ y: 15, color: 'var(--emerald)', dash: '4 4' }], []);
  // 100% = 每日时间衰减恰好等于每日 CAP 奖励价值
  const decayRefs = useMemo(() => [{ y: 100, color: 'var(--danger)', dash: '4 4' }], []);

  // 统一服务器时钟与共享对冲测算（遵循 R3 时效不变量）
  const sourceNow = data ? receiver.serverNow(data.generatedAt, Math.max(now, receivedAt)) : now;
  // 原地保留仍有有效来源的只读测算，复核完成前不发布操作建议。
  const hedgeVisible = snapRes.status === 'ready' || snapRes.resuming;
  const hedgeInput = useMemo(() => (data ? capYtHedgePlanInputFromSnapshot(data, sourceNow) : null), [data, sourceNow]);
  const hedgeCapPrice = hedgeVisible && hedgeInput ? hedgeInput.capPriceUsd : null;
  const hedgeCurrentYtTotal = hedgeVisible && hedgeInput ? hedgeInput.ytTotal : null;
  const hedgeWaiting = !data || !hedgeVisible ? '等待重新获取监控数据'
    : !data.assetStatus.imported || !data.wallets.length ? '等待导入资产并配置 EVM 钱包'
    : !hedgeInput || hedgeInput.ytTotal === null ? '等待全网规模与本组持仓预测'
    : hedgeCapPrice === null ? '等待有效的 CAP 价格'
    : data.storage.degraded ? '等待本地手动对冲记录恢复'
    : hedgeInput.hedgedCap === null ? '等待自动持仓更新，手动记录保留'
    : null;
  const hedgeDaysLeft = data ? data.campaign.daysLeft : 0;
  const hedgeMaturityAt = data && Number.isFinite(data.campaign.maturityAt) ? data.campaign.maturityAt : CAP_YT_CAMPAIGN.maturityMs;
  const hedgeParsed = useMemo(() => parseHedgePlanDrafts(hedgePlanDrafts), [hedgePlanDrafts]);
  const hedgeActiveMode = hedgeParsed.ok ? hedgeParsed.params.mode : hedgePlanDrafts.mode;
  const hedgeFloorLimit = capYtToleranceFloor(hedgeActiveMode);
  const hedgeTolerance = useMemo(
    () => (hedgeParsed.ok && hedgeCapPrice !== null && hedgeCapPrice > 0
      ? capYtEffectiveTolerance(hedgeParsed.params, hedgeDaysLeft, hedgeCapPrice, hedgeFloorLimit)
      : null),
    [hedgeParsed, hedgeDaysLeft, hedgeCapPrice, hedgeFloorLimit],
  );
  const hedgeDilutionError = useMemo(
    () => (!hedgeWaiting && hedgeParsed.ok && hedgeInput
      ? validateCapYtDilutionTarget(hedgeParsed.params.targetYtTotal, hedgeInput.myYt)
      : null),
    [hedgeWaiting, hedgeParsed, hedgeInput],
  );
  const hedgePlan = useMemo(
    () => (hedgeInput && hedgeParsed.ok && hedgeTolerance && !hedgeWaiting && !hedgeDilutionError
      ? buildCapYtHedgePlan(hedgeInput, {
        pumpMultiple: hedgeTolerance.multiple,
        marginBudgetUsd: hedgeParsed.params.marginBudgetUsd,
        mode: hedgeParsed.params.mode,
        gamma: hedgeParsed.params.gamma,
        targetYtTotal: hedgeParsed.params.targetYtTotal,
        targetTvlUsd: hedgeParsed.params.targetTvlUsd,
      })
      : null),
    [hedgeInput, hedgeParsed, hedgeTolerance, hedgeWaiting, hedgeDilutionError],
  );
  const hedgeAction = useMemo(() => snapRes.status === 'ready' ? summarizeCapYtHedgeAction(hedgePlan) : null, [hedgePlan, snapRes.status]);

  const handleRefresh = useCallback(async () => {
    if (refreshingRef.current) return;
    refreshingRef.current = true;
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
      if (ctrl.signal.aborted || !mounted.current) return;
      publish(res.snapshot);
      if (!res.refreshed) {
        const sec = Math.max(1, Math.ceil(res.cooldownRemainingMs / 1000));
        setRefreshNote(`冷却中，${sec} 秒后可再次手动刷新`);
      } else {
        setRefreshNote('已刷新最新链上与活动数据');
        if (tab === 'market') void histRes.refresh();
      }
    } catch (error) {
      if (ctrl.signal.aborted || !mounted.current) return;
      if (error instanceof ApiError && error.status === 401) {
        onExpired();
        return;
      }
      setRefreshNote(error instanceof Error ? error.message : '手动刷新失败');
    } finally {
      refreshingRef.current = false;
      if (refreshAbortRef.current === ctrl) refreshAbortRef.current = null;
      if (mounted.current) setRefreshing(false);
    }
  }, [publish, histRes, tab, onExpired]);

  const handleSaveCost = useCallback(async (walletId: string) => {
    const draft = costDrafts[walletId];
    if (savingWalletRef.current !== null || !draft) return;
    const parsed = parseWalletCostDraft(draft);
    if (!parsed.ok) {
      setCostError(parsed.error);
      return;
    }
    savingWalletRef.current = walletId;
    setSavingWalletId(walletId);
    setCostError(null);
    try {
      const updated = await api<CapYtSnapshotView>(CAP_YT_COST_BASIS_PATH, {
        body: { walletId, ...parsed.patch },
      });
      if (!mounted.current) return;
      publish(updated);
      setCostDrafts(prev => {
        const next = { ...prev };
        delete next[walletId];
        return next;
      });
    } catch (error) {
      if (!mounted.current) return;
      if (error instanceof ApiError && error.status === 401) {
        onExpired();
        return;
      }
      setCostError(error instanceof Error ? error.message : '保存投入成本失败');
    } finally {
      savingWalletRef.current = null;
      if (mounted.current) setSavingWalletId(null);
    }
  }, [costDrafts, publish, onExpired]);

  const handleSaveHedge = useCallback(async (event: React.FormEvent) => {
    event.preventDefault();
    if (savingHedgeRef.current || deletingHedgeRef.current !== null) return;
    const parsed = parseManualHedgeDraft(hedgeDraft);
    if (!parsed.ok) {
      setHedgeError(parsed.error);
      return;
    }
    savingHedgeRef.current = true;
    setSavingHedge(true);
    setHedgeError(null);
    try {
      const updated = await api<CapYtSnapshotView>(CAP_YT_HEDGE_SAVE_PATH, {
        body: parsed.body,
      });
      if (!mounted.current) return;
      publish(updated);
      setHedgeDraft(EMPTY_MANUAL_HEDGE_DRAFT);
      setHedgeFormOpen(false);
    } catch (error) {
      if (!mounted.current) return;
      if (error instanceof ApiError && error.status === 401) {
        onExpired();
        return;
      }
      setHedgeError(error instanceof Error ? error.message : '保存手动对冲失败');
    } finally {
      savingHedgeRef.current = false;
      if (mounted.current) setSavingHedge(false);
    }
  }, [hedgeDraft, publish, onExpired]);

  const handleDeleteHedge = useCallback(async (id: string) => {
    if (deletingHedgeRef.current !== null || savingHedgeRef.current) return;
    deletingHedgeRef.current = id;
    setDeletingHedgeId(id);
    setHedgeError(null);
    try {
      const updated = await api<CapYtSnapshotView>(CAP_YT_HEDGE_DELETE_PATH, {
        body: { id },
      });
      if (!mounted.current) return;
      publish(updated);
      if (editingHedgeIdRef.current === id) {
        setHedgeDraft(EMPTY_MANUAL_HEDGE_DRAFT);
        setHedgeFormOpen(false);
      }
    } catch (error) {
      if (!mounted.current) return;
      if (error instanceof ApiError && error.status === 401) {
        onExpired();
        return;
      }
      setHedgeError(error instanceof Error ? error.message : '删除手动对冲失败');
    } finally {
      deletingHedgeRef.current = null;
      if (mounted.current) setDeletingHedgeId(null);
    }
  }, [publish, onExpired]);

  const handleAlertsDraftChange = useCallback((next: CapYtAlertDraft) => {
    if (alertsSavingRef.current || alertsReloadingRef.current) return;
    setAlertsEditor(prev => (prev ? { ...prev, draft: next } : prev));
  }, []);

  const handleAlertsRevert = useCallback(() => {
    if (alertsSavingRef.current || alertsReloadingRef.current) return;
    setAlertsEditor(prev => (prev ? { ...prev, draft: capYtAlertConfigToDraft(prev.baseConfig) } : prev));
    setAlertsNotice(null);
  }, []);

  const handleAlertsSave = useCallback(async () => {
    if (!alertsEditor || !alertsData || alertsSavingRef.current || alertsReloadingRef.current) return;
    const parsed = capYtAlertDraftToConfig(alertsEditor.draft);
    if ('error' in parsed) {
      setAlertsNotice({ tone: 'error', text: parsed.error });
      return;
    }
    const seq = ++alertsOpSeqRef.current;
    alertsSavingRef.current = true;
    setAlertsSaving(true);
    setAlertsNotice(null);
    setAlertsStaleConflict(false);
    try {
      const updated = parseCapYtAlertsView(await api<unknown>(CAP_YT_ALERTS_CONFIG_PATH, {
        body: { expectedRevision: alertsEditor.baseRevision, config: parsed.config },
        timeoutMs: CAP_YT_ALERTS_WRITE_TIMEOUT_MS,
      }));
      if (!mounted.current || seq !== alertsOpSeqRef.current) return;
      // 跨子页签切换时 CapYtPage 保持挂载：立即 commit 中止在途旧 GET（L089），同时防止已卸载旧实例污染新挂载实例
      alertsRes.commit(updated);
      setAlertsEditor({
        baseRevision: updated.revision,
        baseConfig: updated.config,
        draft: capYtAlertConfigToDraft(updated.config),
      });
      setAlertsStaleConflict(false);
      setAlertsNotice({
        tone: 'info',
        text: updated.config.enabled ? '已保存并启用飞书告警（每 30 秒自动巡检）。' : '已保存告警配置（未启用）。',
      });
      void snapRes.refresh();
    } catch (error) {
      if (!mounted.current) return;
      if (error instanceof ApiError && error.status === 401) onExpired();
      if (seq !== alertsOpSeqRef.current) return;
      if (error instanceof ApiError && error.status === 409) setAlertsStaleConflict(true);
      setAlertsNotice({ tone: 'error', text: error instanceof Error ? error.message : String(error) });
    } finally {
      if (seq === alertsOpSeqRef.current) {
        alertsSavingRef.current = false;
        if (mounted.current) setAlertsSaving(false);
      }
    }
  }, [alertsEditor, alertsData, alertsRes, snapRes, onExpired]);

  const handleAlertsReload = useCallback(async () => {
    if (alertsReloadingRef.current || alertsSavingRef.current) return;
    const seq = ++alertsOpSeqRef.current;
    alertsReloadingRef.current = true;
    setAlertsReloading(true);
    setAlertsNotice(null);
    try {
      const latest = parseCapYtAlertsView(await api<unknown>(CAP_YT_ALERTS_PATH, { timeoutMs: CAP_YT_READ_TIMEOUT_MS }));
      if (!mounted.current || seq !== alertsOpSeqRef.current) return;
      alertsRes.commit(latest);
      setAlertsEditor({
        baseRevision: latest.revision,
        baseConfig: latest.config,
        draft: capYtAlertConfigToDraft(latest.config),
      });
      setAlertsStaleConflict(false);
      setAlertsNotice({ tone: 'info', text: '已载入最新告警设置。' });
    } catch (error) {
      if (!mounted.current) return;
      if (error instanceof ApiError && error.status === 401) onExpired();
      if (seq !== alertsOpSeqRef.current) return;
      setAlertsNotice({ tone: 'error', text: `载入最新设置失败：${error instanceof Error ? error.message : String(error)}` });
    } finally {
      if (seq === alertsOpSeqRef.current) {
        alertsReloadingRef.current = false;
        if (mounted.current) setAlertsReloading(false);
      }
    }
  }, [alertsRes, onExpired]);

  const handleAlertsTest = useCallback(async () => {
    if (alertsTestingRef.current) return;
    alertsTestingRef.current = true;
    setAlertsTesting(true);
    setAlertsNotice(null);
    try {
      const reply = await api<{ ok: true; robot: string; sentAt: number }>(CAP_YT_ALERTS_TEST_PATH, {
        body: {},
        timeoutMs: CAP_YT_ALERTS_WRITE_TIMEOUT_MS,
      });
      if (!mounted.current) return;
      setAlertsNotice({ tone: 'info', text: `已发送测试卡片到「${reply.robot}」（${fmtDateTime(reply.sentAt)}）。` });
    } catch (error) {
      if (!mounted.current) return;
      if (error instanceof ApiError && error.status === 401) onExpired();
      setAlertsNotice({ tone: 'error', text: error instanceof Error ? error.message : String(error) });
    } finally {
      alertsTestingRef.current = false;
      if (mounted.current) setAlertsTesting(false);
    }
  }, [onExpired]);

  if (!data) {
    if (snapRes.status === 'error' || snapRes.status === 'offline') {
      const errDetail = snapRes.error instanceof Error
        ? snapRes.error.message
        : (typeof snapRes.error === 'string' && snapRes.error ? snapRes.error : '请检查网络或服务状态');
      return <section className="capyt-page">
        <StatePanel kind="error" title="Cap YT 数据读取失败" detail={errDetail}>
          <button type="button" className="button primary" onClick={() => void snapRes.refresh()}>重试</button>
        </StatePanel>
      </section>;
    }
    return <section className="capyt-page">
      <StatePanel kind="loading" title="正在加载 Cap YT-stcUSD 监控数据…" detail="读取以太坊链上余额、Cap 活动奖励、Pendle 市场与对冲仓位" />
    </section>;
  }

  const display = capYtDisplayAt(data, sourceNow);
  const { campaign, position, hedge, wallets, scenarios, assetStatus, storage, sources, market, funding } = display;
  const autoOk = sources.positions.ok && assetStatus.positionsStatus !== 'unavailable';
  const positionsOk = autoOk && !storage.degraded && hedge.totalHedgedCapComplete !== false;
  // Legacy snapshots can contain a numeric subtotal even when one wallet failed.
  const accruedCap = sources.cap.ok && sources.asset.ok && position.accruedCapComplete === true ? position.accruedCap : null;
  const manualLabel = storage.degraded ? '手动记录不可用' : `手动登记 ${fmtCapQty(hedge.manualShortCap, 0)} CAP`;
  const morpho = display.morpho ?? { marketCount: 0, activeMarketCount: 0, totalSupplyUsd: null, totalBorrowUsd: null, markets: [] };
  const alertsSummary = display.alertsSummary;
  const expansionPct = Math.max(0, Math.min(100, campaign.progressToExpansionPct ?? 0));
  const maturity = computeCapYtMaturityProgress(campaign, sourceNow);
  const maturityDateText = fmtUtcDateShort(maturity.maturityAt).slice(0, 10);

  const snapFailure = readFailure(snapRes);
  const healthItems = buildCapYtHealthItems(display, sourceNow);
  const healthSummary = summarizeCapYtHealth(healthItems, snapFailure !== null);
  const hedgeTotals = summarizeCapYtHedgePositions(hedge, positionsOk);
  const fundingOi = summarizeCapYtFundingOi(funding, data.funding);
  const pendingWalletCount = wallets.filter(w => w.pendingEligibility).length;
  const accrualPct = accruedCap !== null && position.expectedTotalCap !== null && position.expectedTotalCap > 0
    ? Math.min(100, (accruedCap / position.expectedTotalCap) * 100)
    : null;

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

  const hedgeDilutionTag = hedgePlan && hedgePlan.isDilutedBaseline && hedgeInput
    ? formatCapYtDilutionTag(hedgePlan.effectiveYtTotal, hedgePlan.expanded)
    : null;
  const hedgeDilutionTitle = hedgePlan && hedgePlan.isDilutedBaseline && hedgeDilutionTag
    ? `当前对冲建议按假设全网 ${hedgeDilutionTag}（${formatCapYtScaleM(hedgePlan.effectivePoolCap)} CAP 池）稀释口径测算`
    : undefined;
  const hedgeBadgeText = hedgeAction === null
    ? null
    : hedgeAction.kind === 'balanced'
      ? '已到位'
      : `${hedgeAction.kind === 'add' ? '加空' : '减空'} ${fmtCompactNum(hedgeAction.qty, 1)}`;
  const kpi4ActionText = hedgeAction === null
    ? null
    : `${hedgeAction.kind === 'balanced'
      ? '已到位'
      : `${hedgeAction.kind === 'add' ? '建议加空' : '建议减空'} ${fmtCompactNum(hedgeAction.qty, 1)}`}${hedgeDilutionTag ? ` · ${hedgeDilutionTag}` : ''}`;

  return <section className="capyt-page" aria-label="Cap Pendle YT-stcUSD 监控">
    {/* 持久顶部区 1：紧凑页头 + 单一数据源健康切换按钮 */}
    <header className="capyt-head">
      <div className="capyt-head-main">
        <div className="capyt-head-title-row">
          <h1>Cap Pendle YT-stcUSD</h1>
          <span className="capyt-pill muted">
            到期 {maturityDateText} · {maturity.status === 'matured' ? '已到期' : `剩 ${fmtDays(maturity.daysLeft)}`}
          </span>
          <span className={`capyt-pill ${assetStatus.imported && assetStatus.evmWalletCount > 0 ? 'info' : 'muted'}`}>
            {assetStatus.imported ? `${assetStatus.evmWalletCount} 个 EVM 钱包` : assetStatus.enabled ? '资产未导入' : '资产未启用'}
          </span>
        </div>
        {refreshNote ? <p className="capyt-sub" role="status">{refreshNote}</p> : null}
      </div>
      <div className="capyt-head-actions">
        <button
          type="button"
          className={`button secondary sm capyt-health-btn ${healthSummary.tone}`}
          aria-expanded={healthOpen}
          aria-controls="capyt-health-panel"
          onClick={() => setHealthOpen(prev => !prev)}
        >
          <i className={`capyt-dot ${healthSummary.tone}`} aria-hidden="true" />
          <span>{healthSummary.label}</span>
          <ChevronDown size={14} className={healthOpen ? 'capyt-chev open' : 'capyt-chev'} aria-hidden="true" />
        </button>
        <a className="button secondary sm" href="#/asset">管理 EVM 地址</a>
        <button type="button" className="button primary sm" disabled={refreshing} onClick={() => void handleRefresh()}>
          <RefreshCw size={14} className={refreshing ? 'spin' : undefined} aria-hidden="true" />
          <span>{refreshing ? '刷新中…' : '立即刷新'}</span>
        </button>
      </div>
    </header>

    {healthOpen ? (
      <section id="capyt-health-panel" className="panel capyt-panel capyt-health-drawer" aria-label="数据源健康详情">
        <div className="section-head">
          <h2>数据源健康状态</h2>
          <button
            type="button"
            className="button secondary xs"
            aria-label="收起数据源健康详情"
            onClick={() => setHealthOpen(false)}
          >
            <X size={13} aria-hidden="true" />
            <span>收起</span>
          </button>
        </div>
        <HealthGrid items={healthItems} />
      </section>
    ) : null}

    {snapFailure ? (
      <Callout tone="error" action={{ label: '立即重试', onClick: () => void snapRes.refresh() }}>
        <strong>Cap YT 快照刷新失败，当前保留上次快照</strong>
        <span>
          最新读取失败（{snapFailure}）；页面暂保留 {fmtDateTime(data.generatedAt)}（{fmtAge(data.generatedAt, sourceNow)}）的旧快照，超过时效的报价与未平仓量已自动清除。
        </span>
      </Callout>
    ) : null}

    {storage.degraded || storage.error ? (
      <Callout tone="warning">
        <strong>{storage.degraded ? '本地持久化库当前降级' : '本地记录待核实'}</strong>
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

    {/* 持久顶部区 2 & 3：总览页展示完整双进度条 + 4 KPI，非总览子页签收为紧凑单行摘要条 */}
    {tab === 'overview' ? <>
      <div className="panel capyt-dual-progress">
        <div className="capyt-prog-block" role="region" aria-label="YT 到期进度">
          <div className="capyt-prog-head">
            <div className="capyt-prog-title">
              <span className="capyt-prog-label">YT 到期进度</span>
              {maturity.status === 'matured'
                ? <span className="capyt-badge ok">已到期</span>
                : maturity.status === 'before_start'
                  ? <span className="capyt-badge info">活动未开始</span>
                  : <span className="capyt-meta num">已过 {fmtPct(maturity.elapsedPct, 1)} · 剩 {fmtPct(maturity.remainingPct, 1)}</span>}
            </div>
            <strong className={`capyt-prog-metric num${maturity.status === 'matured' ? ' done' : ''}`}>
              {maturity.status === 'matured' ? '已到期' : `距到期还剩 ${fmtDurationLeft(maturity.remainingMs)}`}
            </strong>
          </div>
          <progress
            className={`capyt-progress${maturity.status === 'matured' ? ' done' : ''}`}
            max={100}
            value={maturity.elapsedPct}
            aria-label={`YT 到期进度 ${fmtPct(maturity.elapsedPct, 1)}`}
          />
          <div className="capyt-prog-foot">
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
        </div>

        <div className="capyt-prog-block" role="region" aria-label="全网扩容门槛进度">
          <div className="capyt-prog-head">
            <div className="capyt-prog-title">
              <span className="capyt-prog-label">Total TVL 扩容门槛 · $65M</span>
            </div>
            <strong className="capyt-prog-metric num">
               {campaign.progressToExpansionPct === null ? (campaign.currentPoolCap === null ? 'TVL 暂缺' : 'TVL 暂缺 · 沿用已知池')
                : `${fmtCompactUsd(market.totalTvlUsd)} / ${fmtCompactUsd(campaign.expansionThresholdUsd)}（${fmtPct(campaign.progressToExpansionPct, 1)}）`}
            </strong>
          </div>
          <progress
            className="capyt-progress capyt-progress-expansion"
            max={100}
            value={expansionPct}
            aria-label={`全网扩容门槛进度 ${fmtPct(campaign.progressToExpansionPct, 1)}`}
          />
          <div className="capyt-prog-foot">
            <span className="num">{campaign.currentPoolCap === null ? '等待核实奖励池'
              : `${campaign.currentPoolCap >= campaign.expandedPoolCap ? '已扩容' : '当前池'} ${fmtCompactNum(campaign.currentPoolCap, 0)} CAP`}</span>
            <span className="num">参与 {campaign.holders !== null ? `${campaign.holders} 户` : '—'}</span>
            <span className="num">合格占比 {fmtPct(campaign.ytEligibleRatioPct, 1)}</span>
          </div>
        </div>
      </div>

      <div className="capyt-kpis">
        <article className="panel capyt-kpi">
          <div className="capyt-kpi-top">
            <span className="capyt-kpi-label">我的 YT-stcUSD 仓位</span>
            {pendingWalletCount > 0 ? <span className="capyt-badge warn">{pendingWalletCount} 钱包待计入</span> : null}
          </div>
          <strong className="capyt-kpi-val num">{fmtCompactNum(position.totalEffectiveYt, 2)} YT</strong>
          <div className="capyt-kpi-sub">
            <span>链上 {fmtCompactNum(position.totalOnchainYt, 2)} · 官方计奖 {fmtCompactNum(position.totalEligibleYt, 2)}</span>
            <span>预计剩余息(扣5%费) {fmtUsd(position.expectedYieldUsd)} · {position.basisMode === 'cost' ? `投入 ${fmtUsd(position.basisUsd)}` : position.basisMode === 'mixed' ? `混合成本 ${fmtUsd(position.basisUsd)}` : `现值 ${fmtUsd(position.currentValueUsd)}`}</span>
          </div>
        </article>

        <article className="panel capyt-kpi">
          <div className="capyt-kpi-top">
            <span className="capyt-kpi-label">已累计 $CAP 奖励</span>
            {accrualPct !== null ? <span className="capyt-badge info num">进度 {fmtPct(accrualPct, 1)}</span> : null}
          </div>
          <strong className="capyt-kpi-val num">
            {accruedCap === null ? '等待钱包核对' : <><LiveCapQty remainingMs={campaign.maturityAt - data.generatedAt} value={accruedCap} perDay={position.liveAccrualCapPerDay} receivedAt={receivedAt} now={now} digits={1} /> CAP</>}
          </strong>
          <div className="capyt-kpi-sub">
            <span>预期总 {fmtCapQty(accruedCap === null ? null : position.expectedTotalCap, 0)} CAP · 现价估值 {fmtUsd(accruedCap !== null && market.capPriceUsd !== null ? accruedCap * market.capPriceUsd : null)}</span>
            <span>当前日增 {fmtCapQty(position.dailyAccrualCapNow, 0)} CAP/天（{fmtUsd(position.dailyAccrualUsdNow)}/天）</span>
          </div>
        </article>

        <article className="panel capyt-kpi">
          <div className="capyt-kpi-top">
            <span className="capyt-kpi-label">预期净盈亏（当前规模）</span>
            {position.roiPct !== null ? (
              <span className={`capyt-badge ${position.roiPct >= 0 ? 'ok' : 'err'} num`}>
                ROI {fmtSignedPct(position.roiPct, 1)}
              </span>
            ) : null}
          </div>
          <strong className={`capyt-kpi-val num ${signClass(position.netPnlUsd)}`}>
            {fmtSignedUsd(position.netPnlUsd)}
          </strong>
          <div className="capyt-kpi-sub">
            <span>未对冲保本价 {fmtPriceUsd(position.breakevenCapPriceUsd)} · {(display.settlement?.ytNetCostUsd ?? display.settlement?.netCostUsd) != null ? '含已领息' : '未计已领息'}</span>
            <span>$CAP 现价 {fmtPriceUsd(market.capPriceUsd)}{market.capPriceSource ? ` (${market.capPriceSource})` : ''}</span>
          </div>
        </article>

        <article className="panel capyt-kpi">
          <div className="capyt-kpi-top">
            <span className="capyt-kpi-label">已对冲 CAP 永续空单（{assetStatus.positionsStatus === 'unconfigured' ? '仅手动' : 'Binance + 手动'}）</span>
            {kpi4ActionText !== null && hedgeAction !== null ? (
              <a href={capYtHref('hedge')} className={`capyt-badge ${hedgeAction.tone} capyt-kpi-action num`} title={hedgeDilutionTitle}>
                {kpi4ActionText}
              </a>
            ) : null}
          </div>
          <strong className="capyt-kpi-val num">{positionsOk ? `${fmtCapQty(hedge.totalHedgedCap, 0)} CAP` : '等待持仓'}</strong>
          <div className="capyt-kpi-sub">
            {positionsOk ? <>
              <span>覆盖已累计 {fmtPct(accruedCap === null ? null : hedge.coverageAccruedPct, 1)} · 覆盖预期总奖 {fmtPct(accruedCap === null ? null : hedge.coverageExpectedPct, 1)}</span>
              <span>净未对冲 {fmtCapQty(hedge.netUnhedgedCap, 0)} CAP · 均价 {fmtPriceUsd(hedge.weightedEntryPriceUsd)}</span>
            </> : <span>{manualLabel}{!autoOk ? '，Binance 持仓待核实' : ''}</span>}
          </div>
        </article>
      </div>
    </> : (
      <div className="panel capyt-summary-strip" role="region" aria-label="核心仓位与进度摘要">
        <span className="capyt-summary-item">
          <span>到期</span>
          <strong className="num">
            {maturity.status === 'matured' ? '已到期' : `${fmtPct(maturity.elapsedPct, 1)}（剩 ${fmtDays(maturity.daysLeft)}）`}
          </strong>
        </span>
        <span className="capyt-summary-item">
          <span>扩容 $65M</span>
          <strong className="num">
            {campaign.progressToExpansionPct === null
              ? (campaign.currentPoolCap === null ? 'TVL 暂缺' : `${fmtCompactNum(campaign.currentPoolCap, 0)} CAP`)
              : `${fmtCompactUsd(market.totalTvlUsd)}（${fmtPct(campaign.progressToExpansionPct, 1)}）`}
          </strong>
        </span>
        <span className="capyt-summary-item">
          <span>仓位</span>
          <strong className="num">{fmtCompactNum(position.totalEffectiveYt, 2)} YT</strong>
        </span>
        <span className="capyt-summary-item">
          <span>已累计</span>
          <strong className="num">
            <LiveCapQty remainingMs={campaign.maturityAt - data.generatedAt} value={accruedCap} perDay={position.liveAccrualCapPerDay} receivedAt={receivedAt} now={now} digits={1} /> CAP
          </strong>
        </span>
        <span className="capyt-summary-item">
          <span>净盈亏</span>
          <strong className={`num ${signClass(position.netPnlUsd)}`}>{fmtSignedUsd(position.netPnlUsd)}</strong>
        </span>
        <span className="capyt-summary-item">
          <span>已对冲</span>
          <strong className="num">{positionsOk ? `${fmtCapQty(hedge.totalHedgedCap, 0)} CAP` : '等待持仓'}</strong>
          {kpi4ActionText !== null && hedgeAction !== null ? (
            <a href={capYtHref('hedge')} className={`capyt-badge ${hedgeAction.tone} capyt-kpi-action num`} title={hedgeDilutionTitle}>
              {kpi4ActionText}
            </a>
          ) : null}
        </span>
      </div>
    )}

    {/* 持久顶部区 4：URL Hash 子页签导航 */}
    <nav className="capyt-tabs" aria-label="Cap YT 分区导航">
      {CAP_YT_TABS.map(item => (
        <a
          key={item.id}
          href={capYtHref(item.id)}
          aria-current={tab === item.id ? 'page' : undefined}
        >
          <span>{item.label}</span>
          {item.id === 'hedge' && hedgeBadgeText !== null && hedgeAction !== null ? (
            <span className={`capyt-tab-chip ${hedgeAction.tone} num`} title={hedgeDilutionTitle}>{hedgeBadgeText}</span>
          ) : null}
          {item.id === 'dump' && display.dump ? (
            <span
              className={`capyt-tab-chip ${
                !display.dump.progress.ledgerComplete || display.dump.scan.state === 'error'
                  ? 'err'
                  : display.dump.scan.state === 'catching_up'
                    ? 'warn'
                    : 'info'
              } num`}
            >
              {!display.dump.progress.ledgerComplete
                ? '断层'
                : display.dump.scan.state === 'error'
                  ? '异常'
                  : display.dump.scan.state === 'catching_up'
                    ? '追赶'
                    : `${display.dump.progress.progressVsDec17Pct.toFixed(0)}%`}
            </span>
          ) : null}
          {item.id === 'alerts' && alertsSummary?.enabled ? (
            <span className={`capyt-tab-chip ${alertsSummary.scanOk ? 'ok' : 'err'}`}>
              {alertsSummary.scanOk ? `${alertsSummary.activeRuleCount} 项` : '异常'}
            </span>
          ) : null}
        </a>
      ))}
    </nav>

    {/* 页签 1：仓位与收益（#/cap-yt） */}
    {tab === 'overview' ? <>
      {wallets.length ? (
        <LazyBoundary what="退出与结算面板" className="notice">
          <Suspense fallback={<StatePanel kind="loading" title="正在加载退出与结算测算…" />}>
            <CapYtExitPanel
              data={display.settlement === data.settlement && display.market.totalTvlUsd === data.market.totalTvlUsd ? data : display}
              now={sourceNow} ready={snapRes.status === 'ready' && !snapRes.resuming} onExpired={onExpired} />
          </Suspense>
        </LazyBoundary>
      ) : null}
      <section className="panel capyt-pulse-strip" aria-label="市场关键指标速览">
        <div className="capyt-pulse-cell">
          <span>$CAP 现价</span>
          <strong className="num">{fmtPriceUsd(market.capPriceUsd, 5)}</strong>
          <small>{market.capPriceSource ?? '—'}</small>
        </div>
        <div className="capyt-pulse-cell">
          <span>Implied / Underlying</span>
          <strong className="num">{fmtPct(market.impliedApyPct, 2)} / {fmtPct(market.underlyingApyPct, 2)}</strong>
          <small>Pendle V2 APY</small>
        </div>
        <div className="capyt-pulse-cell">
          <span>YT / PT 价格</span>
          <strong className="num">{fmtPriceUsd(market.ytPriceUsd, 4)} / {fmtPriceUsd(market.ptPriceUsd, 4)}</strong>
          <small>SY {market.syPriceUsd !== null ? market.syPriceUsd.toFixed(4) : '—'}</small>
        </div>
        <div className="capyt-pulse-cell">
          <span>全网参与计奖 YT</span>
          <strong className="num">{fmtCompactNum(campaign.ytTotal, 2)}</strong>
          <small>链上 {fmtCompactNum(campaign.onchainTotalSupply, 2)}</small>
        </div>
        <div className="capyt-pulse-cell">
          <span>每百万 YT 日产</span>
          <strong className="num">{fmtCapQty(campaign.capPerMillionYtPerDay, 0)} CAP</strong>
          <small>全网日发 {fmtCapQty(campaign.dailyEmissionCap, 0)}</small>
        </div>
        <div className="capyt-pulse-cell">
          <span>Morpho PT 借贷池</span>
          <strong className="num">{morpho.activeMarketCount}/{morpho.marketCount} 已放量</strong>
          <small>
            <a className="capyt-inline-link" href={capYtHref('market')}>查看全网与市场 →</a>
          </small>
        </div>
      </section>

      <section className="panel capyt-panel" aria-label="到期稀释与收益情景矩阵">
        <div className="section-head">
          <h2>到期稀释与收益情景矩阵</h2>
          <span className="capyt-meta">
            基准成本：{position.basisMode === 'cost' ? `已录入投入 ${fmtUsd(position.basisUsd)}` : position.basisMode === 'mixed' ? `已录入 + 现值折算 ${fmtUsd(position.basisUsd)}` : position.basisMode === 'mark' ? `按当前市值 ${fmtUsd(position.basisUsd)}` : '未持仓'} · $CAP 现价 {fmtPriceUsd(market.capPriceUsd)}
            {(display.settlement?.ytNetCostUsd ?? display.settlement?.netCostUsd) != null ? ` · 含已领底息 ${fmtUsd(display.settlement?.claimedYieldUsd ?? null)}` : ' · 未计已领底息'}
            {display.settlement?.cash ? ' · 对冲情景已计 Binance 空单净收支' : ''}
            {positionsOk && market.capPriceUsd !== null && hedge.positions.some(pos => pos.entryPriceUsd === null)
              && <span className="warn-text"> · 部分空单缺开仓价，含对冲情景按现价估算该部分成本</span>}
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

      <section id="capyt-wallets" className="panel capyt-panel" aria-label="我的钱包 YT 仓位与投入成本">
        <div className="section-head">
          <h2>我的钱包仓位（复用资产 EVM 地址）</h2>
          <span className="capyt-meta">投入填扣息前原值。补录填累计实收，覆盖自动值，填 0 表示未领，清空并保存可恢复自动回溯。</span>
        </div>
        {costError ? <p className="capyt-note err">{costError}</p> : null}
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
                  <th className="num">预计剩余息</th>
                  <th className="num">已领底息</th>
                  <th>投入 (USDC) ／ 补录底息 (USD)</th>
                  <th>状态</th>
                </tr>
              </thead>
              <tbody>
                {wallets.map(w => {
                  const draft = costDrafts[w.walletId];
                  const edit = (fields: WalletCostDraft) => setCostDrafts(prev => ({
                    ...prev, [w.walletId]: { ...prev[w.walletId], ...fields },
                  }));
                  return <tr key={w.walletId}>
                    <td><strong>{fmtWalletTag(w.name, w.label)}</strong></td>
                    <td className="num">{fmtCompactNum(w.onchainYt, 2)}</td>
                    <td className="num">{fmtCompactNum(w.eligibleYt, 2)}</td>
                    <td className="num">{fmtCapQty(w.accruedCap, 1)}</td>
                    <td className="num">{fmtCapQty(w.expectedTotalCap, 0)}</td>
                    <td className="num">{fmtUsd(w.expectedYieldUsd)}</td>
                    <td className="num">
                      {fmtUsd(w.claimedYieldUsd ?? w.lastClaimedYieldUsd ?? null)}
                      {w.claimedYieldUsd == null && w.lastClaimedYieldUsd != null && <span className="capyt-cell-sub capyt-warn-text">
                        上次核实 {fmtDateTime(w.lastInterestAt ?? null)} · 待更新
                      </span>}
                      <span className="capyt-cell-sub">
                        {w.claimedYieldOverrideUsd != null ? '手动覆盖' : w.claimedYieldUsd != null ? (w.interestSource === 'pendle' ? 'Pendle · 回执核验' : '链上折算')
                          : !display.sources.rpc.ok ? '余额区块待核'
                          : w.interestPendingBlocks ? `待扫 ${fmtCapQty(w.interestPendingBlocks, 0)} 块`
                          : w.interestIssue ?? '等待回溯'}
                      </span>
                    </td>
                    <td>
                      <div className="capyt-inline-edit">
                        <input
                          type="text"
                          inputMode="decimal"
                          aria-label={`${w.name} 投入成本 USDC`}
                          placeholder="留空按现值"
                          value={draft?.cost ?? String(w.costUsd ?? '')}
                          disabled={storage.degraded || savingWalletId !== null}
                          onChange={e => edit({ cost: e.target.value })}
                        />
                        <input
                          type="text"
                          inputMode="decimal"
                          aria-label={`${w.name} 补录已领底息 USD`}
                          placeholder="自动回溯"
                          value={draft?.claimed ?? String(w.claimedYieldOverrideUsd ?? '')}
                          disabled={storage.degraded || savingWalletId !== null}
                          onChange={e => edit({ claimed: e.target.value })}
                        />
                        <button
                          type="button"
                          className="button secondary xs"
                          disabled={storage.degraded || savingWalletId !== null || !draft}
                          onClick={() => void handleSaveCost(w.walletId)}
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
    </> : null}

    {/* 页签 2：对冲方案与空单（#/cap-yt/hedge） */}
    {tab === 'hedge' ? <>
      <LazyBoundary what="对冲方案测算" className="notice">
        <Suspense fallback={<StatePanel kind="loading" title="正在加载对冲方案面板…" />}>
          <CapYtHedgePlanPanel
            previous={!!snapRes.resuming}
            drafts={hedgePlanDrafts}
            setDrafts={setHedgePlanDrafts}
            capPrice={hedgeCapPrice}
            currentYtTotal={hedgeCurrentYtTotal}
            waiting={hedgeWaiting}
            dilutionError={hedgeDilutionError}
            daysLeft={hedgeDaysLeft}
            maturityAt={hedgeMaturityAt}
            parsed={hedgeParsed}
            activeMode={hedgeActiveMode}
            tolerance={hedgeTolerance}
            plan={hedgePlan}
            positionsStatus={assetStatus.positionsStatus}
          />
        </Suspense>
      </LazyBoundary>

      <div className="capyt-two-col">
        <section className="panel capyt-panel" aria-label="CAP 空单对冲明细">
          <div className="section-head">
            <div className="capyt-head-stack">
              <h2>已对冲空单</h2>
              <span className="capyt-meta">
                {!autoOk ? 'Binance 持仓待核实' : assetStatus.positionsStatus === 'unconfigured'
                  ? 'Binance 未配置' : `Binance 自动 ${fmtCapQty(hedge.autoShortCap, 0)} CAP`} · {manualLabel}
              </span>
            </div>
            <button
              type="button"
              className="button secondary xs"
              disabled={storage.degraded}
              aria-expanded={hedgeFormOpen}
              aria-controls="capyt-hedge-form"
              onClick={() => {
                setHedgeError(null);
                if (hedgeFormOpen) {
                  setHedgeFormOpen(false);
                  setHedgeDraft(EMPTY_MANUAL_HEDGE_DRAFT);
                } else {
                  setHedgeFormOpen(true);
                }
              }}
            >
              {hedgeFormOpen ? <X size={13} aria-hidden="true" /> : <Plus size={13} aria-hidden="true" />}
              <span>{hedgeFormOpen ? '收起表单' : '登记手动对冲'}</span>
            </button>
          </div>
          <p className="capyt-note">仅自动同步 Binance USDⓈ-M 的 CAP 永续空单。其他平台的空单请手动登记，已同步的仓位无需重复登记。</p>
          {!autoOk ? <p className="capyt-note err">{sources.positions.error ?? '等待自动持仓'}，过期或不可用的自动空单已撤下</p> : null}
          {hedgeError ? <p className="capyt-note err">{hedgeError}</p> : null}

          {hedgeFormOpen ? (
            <form id="capyt-hedge-form" className="capyt-hedge-form" onSubmit={handleSaveHedge} aria-label="添加或编辑手动对冲单">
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
                <button type="submit" className="button primary sm" disabled={storage.degraded || savingHedge || deletingHedgeId !== null}>
                  {savingHedge ? '保存中…' : hedgeDraft.id ? '更新手动对冲' : '保存手动对冲'}
                </button>
                <button
                  type="button"
                  className="button secondary sm"
                  onClick={() => {
                    setHedgeDraft(EMPTY_MANUAL_HEDGE_DRAFT);
                    setHedgeError(null);
                    setHedgeFormOpen(false);
                  }}
                >
                  {hedgeDraft.id ? '取消编辑' : '取消'}
                </button>
              </div>
            </form>
          ) : null}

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
                                className="button secondary xs"
                                disabled={storage.degraded}
                                onClick={() => {
                                  setHedgeError(null);
                                  setHedgeDraft({
                                    id: pos.id,
                                    venue: pos.venue,
                                    qty: String(pos.qty),
                                    entryPriceUsd: pos.entryPriceUsd !== null ? String(pos.entryPriceUsd) : '',
                                    note: pos.note,
                                  });
                                  setHedgeFormOpen(true);
                                }}
                              >
                                编辑
                              </button>
                              <button
                                type="button"
                                className="button secondary xs"
                                disabled={storage.degraded || deletingHedgeId !== null || savingHedge}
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
                {hedgeTotals !== null ? (
                  <tfoot>
                    <tr>
                      <td>
                        <strong>合计</strong>
                        <span className="capyt-tag muted">{hedgeTotals.count} 笔</span>
                      </td>
                      <td className="num">{fmtCapQty(hedgeTotals.totalQty, 1)}</td>
                      <td className="num">{fmtPriceUsd(hedgeTotals.weightedEntryPriceUsd, 5)}</td>
                      <td className={`num ${signClass(hedgeTotals.totalUnrealizedPnlUsd)}`}>
                        {fmtSignedUsd(hedgeTotals.totalUnrealizedPnlUsd)}
                      </td>
                      <td className="capyt-note-text">
                        覆盖已累计 {fmtPct(accruedCap === null ? null : hedge.coverageAccruedPct, 1)}
                      </td>
                    </tr>
                  </tfoot>
                ) : null}
              </table>
            )}
          </div>
        </section>

        <section className="panel capyt-panel" aria-label="多所 CAP 永续资金费率">
          <div className="section-head">
            <div className="capyt-head-stack">
              <h2>多所 CAP 永续资金费率</h2>
              <span className="capyt-meta">正费率 = 空头收取 · 负费率 = 空头支付 · 未平仓量按单边 USD</span>
            </div>
          </div>
          <div className="capyt-table-wrap">
            {fundingOi.expiredCount > 0 ? (
              <p className="capyt-note err">
                有 {fundingOi.expiredCount} 个场所的未平仓量已过期或缺少独立采样时间，已从当前有效覆盖与合计中剔除。
              </p>
            ) : null}
            {funding.length === 0 ? (
              <TableEmpty>暂未获取到 CAP 永续资金费率</TableEmpty>
            ) : (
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
                {fundingOi.totalOpenInterestUsd !== null ? (
                  <tfoot>
                    <tr>
                      <td>
                        <strong>合计</strong>
                        <span className="capyt-tag muted">{fundingOi.validCount}/{fundingOi.totalCount} 所</span>
                      </td>
                      <td className="num">—</td>
                      <td className="num">—</td>
                      <td className="num">—</td>
                      <td className="num">{fmtCompactUsd(fundingOi.totalOpenInterestUsd)}</td>
                    </tr>
                  </tfoot>
                ) : null}
              </table>
            )}
          </div>
        </section>
      </div>
    </> : null}

    {/* 页签 3：全网与市场（#/cap-yt/market） */}
    {tab === 'market' ? <>
      <div className="capyt-two-col">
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

        <section className="panel capyt-panel" aria-label="全网参与奖励活动概览">
          <div className="section-head">
            <h2>全网活动与释放概览</h2>
            <span className="capyt-meta" title="合格 YT、参与地址数来自 Cap 官方整点快照，每小时更新；累计已发与剩余池按释放速率实时外推；链上总供应实时读取">官方整点快照 {fmtIsoShort(campaign.asOf)} · 已发按速率实时外推</span>
          </div>
          <dl className="capyt-kv-grid">
            <div><dt>Pendle Total TVL</dt><dd className="num">{fmtCompactUsd(market.totalTvlUsd)}</dd></div>
            <div><dt>全网参与计奖 YT</dt><dd className="num">{fmtCompactNum(campaign.ytTotal, 2)}</dd></div>
            <div><dt>链上 YT 总供应</dt><dd className="num">{fmtCompactNum(campaign.onchainTotalSupply, 2)}（合格 {fmtPct(campaign.ytEligibleRatioPct, 1)}）</dd></div>
            <div><dt>参与地址数</dt><dd className="num">{campaign.holders !== null ? campaign.holders : '—'}</dd></div>
            <div><dt>当前奖励池</dt><dd className="num">{fmtCompactNum(campaign.currentPoolCap, 2)} CAP</dd></div>
            <div><dt>全网累计已发</dt><dd className="num">{fmtCompactNum(campaign.cumulativeCapAllocated, 2)} CAP</dd></div>
            <div><dt>剩余待释放池</dt><dd className="num">{fmtCompactNum(campaign.remainingCapPool, 2)} CAP</dd></div>
            <div><dt>日均释放速率</dt><dd className="num">{fmtCapQty(campaign.dailyEmissionCap, 0)} CAP/天</dd></div>
            <div><dt>每 100 万 YT 日产</dt><dd className="num">{fmtCapQty(campaign.capPerMillionYtPerDay, 0)} CAP/天</dd></div>
          </dl>
        </section>
      </div>

      <section className="panel capyt-panel" aria-label="全网活动历史曲线">
        <div className="capyt-chart-head">
          <div className="capyt-seg" role="tablist" aria-label="曲线指标切换">
            {CAP_YT_CHART_TABS.map(item => (
              <button
                key={item.id}
                id={`capyt-chart-tab-${item.id}`}
                type="button"
                role="tab"
                aria-selected={chartTab === item.id}
                aria-controls="capyt-chart-tabpanel"
                className={`capyt-seg-btn${chartTab === item.id ? ' active' : ''}`}
                onClick={() => changeChart({ chartTab: item.id })}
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
                onClick={() => changeChart({ range: opt.id })}
              >
                {opt.label}
              </button>
            ))}
          </div>
        </div>
        <div
          id="capyt-chart-tabpanel"
          role="tabpanel"
          aria-labelledby={`capyt-chart-tab-${chartTab}`}
          className="capyt-chart-box"
        >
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
              references={chartTab === 'yt' ? undefined : chartTab === 'cap' ? capRefs : decayRefs}
              margin={PLOT_MARGIN}
              label={CHART_META[chartTab].label}
              height={240}
              tooltip={renderTooltip}
            />
          ) : (
            <TableEmpty>{histRes.error ? `历史曲线读取失败：${histRes.error instanceof Error ? histRes.error.message : String(histRes.error)}` : chartTab === 'decay' ? '暂无同轮价格与释放速率采样（每 5 分钟采样一次）' : '暂无历史曲线数据'}</TableEmpty>
          )}
        </div>
      </section>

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
    </> : null}

    {/* 页签 4：主力与盘面（#/cap-yt/dump） */}
    {tab === 'dump' ? (
      <LazyBoundary what="主力与盘面监控" className="notice">
        <Suspense fallback={<StatePanel kind="loading" title="正在加载主力与盘面面板…" />}>
          <CapYtDumpPanel
            dump={display.dump}
            funding={funding}
            rawFunding={data.funding}
            upbitHealth={sources.upbit}
            rpcHealth={sources.rpc}
            sourceNow={sourceNow}
          />
        </Suspense>
      </LazyBoundary>
    ) : null}

    {/* 页签 5：告警与配置（#/cap-yt/alerts） */}
    {tab === 'alerts' ? <>
      <LazyBoundary what="告警与飞书监控配置" className="notice">
        <Suspense fallback={<StatePanel kind="loading" title="正在加载告警配置面板…" />}>
          <CapYtAlertsPanel
            alerts={alertsRes}
            summary={alertsSummary}
            editor={alertsEditor}
            staleConflict={alertsStaleConflict}
            saving={alertsSaving}
            reloading={alertsReloading}
            testing={alertsTesting}
            notice={alertsNotice}
            onDraftChange={handleAlertsDraftChange}
            onRevert={handleAlertsRevert}
            onSave={() => { void handleAlertsSave(); }}
            onReload={() => { void handleAlertsReload(); }}
            onSendTest={() => { void handleAlertsTest(); }}
          />
        </Suspense>
      </LazyBoundary>

      <section className="panel capyt-panel" aria-label="数据源健康明细">
        <div className="section-head">
          <h2>数据源健康明细</h2>
          <span className="capyt-meta">{healthSummary.label}</span>
        </div>
        <HealthGrid items={healthItems} />
      </section>

      <section className="panel capyt-panel" aria-label="主网合约与活动口径说明">
        <div className="section-head">
          <h2>主网合约与活动口径说明</h2>
          <span className="capyt-meta">Ethereum 主网公开协议合约 · 不含个人 EVM 地址</span>
        </div>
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
      </section>
    </> : null}
  </section>;
}
