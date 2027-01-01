import { useListFilters } from '../shared/use-list-filters.ts';
import './options.css';
import { m50SignalDay } from '../../../src/options/m50-day.ts';
import { lazy, memo, Suspense, useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { LazyBoundary } from '../LazyBoundary.tsx';
import { api, ApiError } from '../api.ts';
import { useDialogGuard } from '../AppDialog.tsx';
import {
  autoOpenConfirm, customPreviewBody, deskCloseBlocker, deskOpenBlocker, fallbackStrategyExpiry, isActive, isOptionsMarketStale, marketPath, monotonicNow, normalizeTrackedGroups, optionsReadProblem, parseCustomStrategyJson, parseHedgeRatio, money, planBody, parseQuantity,
  resolveChainRequestExpiry, resolveViewingExpiry, startBody, sumCustomOptionQty, STATUS_TEXT, stickyStrategyExpiry, scheduleTime, m50Summary, utcDate, utcTime, validateCustomDraft, validateFetchedExpiryRows,
  type AllowanceUnit,
} from './options-form.ts';
import type { ChainRow, CustomPreviewView, DeskStrategyMode, OptionsMarket, OptionsState, OptionType, Plan, PreviewView, ScheduleView, Side, Task, TaskAccepted } from './options-types.ts';
import { tradeRequestWritePath } from '../../../src/trade-request.ts';
import { confirmedDomainTrade, hasPendingDomainTrade, scopedStopQuestion, submitDomainTrade } from '../domain-trade-requests.ts';
import { DomainTradeRecovery } from '../DomainTradeRecovery.tsx';
import { startCoarseClock, useLiveResource } from '../use-live-resource.ts';
import type { PerformanceChoice } from './OptionsPerformance.tsx';
import { useOptionsAiNotice } from './options-ai-resource.ts';
import {
  draftFromSymbol, errorText, marginLabel, matchesCustomSelection, nextCustomLegKey,
  OPTIONS_READ_TIMEOUT_MS, OPTIONS_STATE_PATH, WRITE_TIMEOUT_MS,
  type CustomLegDraft, type OptionsTab,
} from './OptionsShared.tsx';
import { ChainPanel } from './OptionsChainPanel.tsx';
import { GreeksPanel, StrategyPanel } from './OptionsStrategyPanel.tsx';
import { OptionsExecutionPanel } from './OptionsDeskAside.tsx';
import { HealthPanel, OptionsOrdersTab, OptionsPositionsTab } from './OptionsTabPanels.tsx';
import { PlanDialog } from './OptionsPlanDialog.tsx';

export { OPTIONS_READ_TIMEOUT_MS, OPTIONS_STATE_PATH, type OptionsTab };

const PerformancePane = lazy(() => import('./OptionsPerformance.tsx').then(m => ({ default: memo(m.PerformancePane) })));
const RfqPane = lazy(() => import('./OptionsRfq.tsx').then(m => ({ default: m.RfqPane })));
const IvPane = lazy(() => import('./OptionsIv.tsx').then(m => ({ default: memo(m.IvPane) })));
const AiPane = lazy(() => import('./OptionsAi.tsx').then(m => ({ default: m.OptionsAiPane })));

// The options page follows the workbench Greeks desk (modules/greeks/app/static/index.html and app.js, 2f0593d): the
// page header, five tabs (执行台, 持仓, 组合执行, 收益 in OptionsPerformance.tsx, 组合询价 in OptionsRfq.tsx), the alert strip, then the desk grid — strategy figures, the chain, the
// legs with the expiry payoff, the Greeks of the positions, the execution control and the account health. A trade is
// planned on the server, checked in the confirmation dialog and started with a request id kept until an answer arrives.
// 组合询价 asks for this desk selection (strategy and quantity) and is executed per quote (docs/options.md, G2c).

const ACTIVE_MS = 1_000;
const IDLE_MS = 5_000;
const MARKET_MS = 10_000;
const previewConflict = (error: unknown) => error instanceof ApiError && error.status === 409;
const TABS: { tab: OptionsTab; href: string; text: string }[] = [
  { tab: 'desk', href: '#/options', text: '执行台' }, { tab: 'positions', href: '#/options/positions', text: '持仓' }, { tab: 'orders', href: '#/options/orders', text: '组合执行' },
  { tab: 'performance', href: '#/options/performance', text: '收益' }, { tab: 'rfq', href: '#/options/rfq', text: '组合询价' }, { tab: 'ai', href: '#/options/ai', text: 'AI 提案' }, { tab: 'iv', href: '#/options/iv', text: 'IV 监控' },
];
const STOP_CONFIRM = '停止只撤未成交委托，已成交部分保留。确认停止？';
const acceptsTask = (answer: TaskAccepted, planId: string) => answer?.planId === planId && /^[0-9a-f]{16}$/.test(answer.taskId)
  && (answer.operation === 'open' || answer.operation === 'close') && Object.hasOwn(STATUS_TEXT, answer.status);
const UNKNOWN_START = '提交结果未知：请求可能已被受理。可以关闭对话框，在交易回执中按原编号查询。';
const LEAVE_UNANSWERED = '上次提交没有收到应答，任务可能已被受理。关闭后请到“组合执行”核对，不要重复开仓。确定关闭？';
interface TimedRead<T> { data: T; startedMonoMs: number }

export function OptionsPage({ tab, hasDesk, hasIv, onExpired }: { tab: OptionsTab; hasDesk?: boolean | null; hasIv?: boolean | null; onExpired: () => void }) {
  // While /api/shell is still loading (null), do not poll Bybit /api/options/* so IV-only deployments emit zero 404s.
  const shellPending = hasDesk === null;
  const deskEnabled = hasDesk === undefined ? true : hasDesk === true;
  const ivEnabled = hasIv === undefined ? true : hasIv === true;
  const activeTab: OptionsTab = shellPending ? (tab === 'iv' ? 'iv' : 'desk') : !deskEnabled && ivEnabled ? 'iv' : tab === 'iv' && !ivEnabled ? 'desk' : tab;
  const visibleTabs = shellPending ? (tab === 'iv' ? TABS.filter(item => item.tab === 'iv') : []) : TABS.filter(item => item.tab === 'iv' ? ivEnabled : deskEnabled);
  // The same read as the navigation's dot (App.tsx), shared by path: the AI tab is marked while a proposal differs from the holdings.
  const aiNotice = useOptionsAiNotice(!shellPending && deskEnabled, onExpired);
  const paneRefresh = useRef<(() => Promise<void>) | null>(null);
  const [mode, setMode] = useState<DeskStrategyMode | null>(null);
  const [preset, setPreset] = useState<string>('');
  const [custom, setCustom] = useState('');
  const [riskChecked, setRiskChecked] = useState(false);
  const [plan, setPlan] = useState<Plan | null>(null);
  const [planError, setPlanError] = useState<string | null>(null);
  const [sending, setSending] = useState(false);
  // The plan whose start got no answer: it may have been accepted, so leaving it asks first.
  const [unanswered, setUnanswered] = useState<string | null>(null);
  const [preparing, setPreparing] = useState<'open' | 'close' | null>(null);
  const [notice, setNotice] = useState<{ tone: 'info' | 'error'; text: string } | null>(null);
  const [stops, setStops] = useState<Set<string>>(() => new Set());
  const [{ currency }, changePerformance] = useListFilters('options.performance', { currency: '' });
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(() => new Set());
  const performanceChoice: PerformanceChoice = { currency: currency || null, expanded };
  const setPerformanceChoice = (choice: PerformanceChoice) => {
    if (choice.currency !== performanceChoice.currency) changePerformance({ currency: choice.currency ?? '' });
    setExpanded(choice.expanded);
  };
  const [toggling, setToggling] = useState(false);
  const [selectedCloseGroup, setSelectedCloseGroup] = useState('');
  // M50: the BTC perpetual beside the opening, off unless picked; 'custom' takes the typed percentage.
  const [hedgePreset, setHedgePreset] = useState<string>('off');
  const [hedgeCustom, setHedgeCustom] = useState('100');
  // manual_custom: pasted JSON, 1-4 editable legs, cached rows by expiry, and optional fixed-target perpetual.
  const [customJsonText, setCustomJsonText] = useState('');
  const [customImportNotice, setCustomImportNotice] = useState<{ tone: 'ok' | 'error'; text: string } | null>(null);
  const [customLegs, setCustomLegs] = useState<CustomLegDraft[]>([]);
  const [customHedgeSide, setCustomHedgeSide] = useState<'off' | Side>('off');
  const [customHedgeQty, setCustomHedgeQty] = useState('');
  const [rowsByExpiry, setRowsByExpiry] = useState<Record<number, ChainRow[]>>({});
  const [expiryRowErrors, setExpiryRowErrors] = useState<Record<number, string>>({});
  const expiryFetchControllersRef = useRef<Map<number, AbortController>>(new Map());
  const expiryCacheEpochRef = useRef(0);
  const [customRefreshNonce, setCustomRefreshNonce] = useState(0);
  const [customPreviewState, setCustomPreviewState] = useState<{ key: string; data: CustomPreviewView | null; error: string | null; loading: boolean }>({ key: '', data: null, error: null, loading: false });
  const customPreviewSeq = useRef(0);
  const dialog = useDialogGuard();
  const sendingRef = useRef(false);
  const togglingRef = useRef(false);
  const preparingRef = useRef(false);
  const leavingRef = useRef(false);
  const stopsRef = useRef<Set<string>>(new Set());
  const planRef = useRef(plan);
  planRef.current = plan;
  const busyRef = useRef(false);
  const [, setClockTick] = useState(0);
  useEffect(() => startCoarseClock(1_000, () => setClockTick(value => value + 1)), []);
  useEffect(() => () => {
    expiryCacheEpochRef.current += 1;
    for (const controller of expiryFetchControllersRef.current.values()) controller.abort();
    expiryFetchControllersRef.current.clear();
  }, []);
  const readState = useCallback(async (signal: AbortSignal): Promise<TimedRead<OptionsState>> => {
    const startedMonoMs = monotonicNow();
    const loaded = await api<OptionsState>(OPTIONS_STATE_PATH, { signal, timeoutMs: OPTIONS_READ_TIMEOUT_MS });
    return { data: loaded, startedMonoMs };
  }, []);
  const state = useLiveResource<TimedRead<OptionsState>>(OPTIONS_STATE_PATH, { intervalMs: busyRef.current ? ACTIVE_MS : IDLE_MS, timeoutMs: OPTIONS_READ_TIMEOUT_MS, read: readState, onExpired, enabled: deskEnabled });
  const data = state.data?.data ?? null;
  const stateMono = state.data?.startedMonoMs ?? null;
  busyRef.current = data?.busy === true;
  const strategy: DeskStrategyMode = mode ?? data?.settings.strategyMode ?? 'iron_condor';
  const isManualCustom = strategy === 'manual_custom';
  const quantityInput = preset === '' ? data?.settings.legQty ?? '1' : preset === 'custom' ? custom : preset;
  const quantity = parseQuantity(quantityInput);
  // Chain expiry: null follows the active strategy's recommended expiry; picking another expiry only switches the read view.
  const [selectedChainExpiry, setSelectedChainExpiry] = useState<number | null>(null);
  const [knownExpiries, setKnownExpiries] = useState<number[]>([]);
  const [knownMarketAt, setKnownMarketAt] = useState<number | null>(null);
  // M50: the day's signal is part of the address, so a new day or a flipped side starts a fresh read instead of showing the old leg.
  const m50Key = strategy === 'trend_m50' ? `${data?.m50?.day ?? ''}|${data?.m50?.signal?.side ?? ''}` : '';
  const strategyKey = `${strategy}|${m50Key}`;
  const [lastRecommended, setLastRecommended] = useState<{ key: string; expiry: number } | null>(null);
  const previewPath = `/api/options/preview?quantity=${encodeURIComponent(quantity ?? '1')}&mode=${strategy}${m50Key ? `&signal=${encodeURIComponent(m50Key)}` : ''}`;
  const readPreview = useCallback(async (signal: AbortSignal): Promise<TimedRead<PreviewView>> => {
    const startedMonoMs = monotonicNow();
    const loaded = await api<PreviewView>(previewPath, { signal, timeoutMs: OPTIONS_READ_TIMEOUT_MS });
    return { data: loaded, startedMonoMs };
  }, [previewPath]);
  const previewRead = useLiveResource<TimedRead<PreviewView>>(previewPath, { intervalMs: MARKET_MS, timeoutMs: OPTIONS_READ_TIMEOUT_MS, read: readPreview, onExpired, enabled: deskEnabled && activeTab === 'desk' && !isManualCustom && quantity !== null, clearOnError: strategy === 'trend_m50' ? previewConflict : undefined });
  const previewData = previewRead.data?.data ?? null;
  const previewMono = previewRead.data?.startedMonoMs ?? null;
  const nowMono = monotonicNow();
  // An M50 read refused by the service (409: no signal yet, side changed) must not leave the last day's leg on the desk;
  // a passing timeout keeps the last preview as other reads do, but still surfaces previewRead.error and blocks live opening.
  const m50Stale = strategy === 'trend_m50' && previewConflict(previewRead.error);
  const preview = !isManualCustom && quantity !== null && !m50Stale ? previewData?.preview ?? null : null;
  const previewReadIssue = !isManualCustom && activeTab === 'desk' && quantity !== null
    ? optionsReadProblem({ status: previewRead.status, error: previewRead.error, startedMonoMs: previewMono }, '策略预览', nowMono)
    : null;
  useEffect(() => {
    if (isManualCustom) return;
    if (preview?.expiry) setLastRecommended({ key: strategyKey, expiry: preview.expiry });
    else if (m50Stale || (previewRead.error && previewData === null && quantity !== null)) {
      setLastRecommended(current => current?.key === strategyKey ? null : current);
    }
  }, [isManualCustom, strategyKey, preview?.expiry, m50Stale, previewRead.error, previewData, quantity]);
  const stickyRecommended = isManualCustom ? null : stickyStrategyExpiry(
    lastRecommended,
    strategyKey,
    preview !== null,
    m50Stale || previewRead.error !== null || previewRead.status === 'offline',
  );
  const fallbackRecommended = isManualCustom
    ? (customLegs.find(leg => leg.expiry !== null && knownExpiries.includes(leg.expiry))?.expiry ?? fallbackStrategyExpiry(strategy, knownExpiries, knownMarketAt ?? data?.market.at ?? null))
    : fallbackStrategyExpiry(strategy, knownExpiries, knownMarketAt ?? data?.market.at ?? null);
  const recommendedExpiry = isManualCustom ? fallbackRecommended : (preview?.expiry ?? stickyRecommended ?? fallbackRecommended);
  const requestExpiry = resolveChainRequestExpiry(selectedChainExpiry, recommendedExpiry, strategy, knownExpiries);
  const currentMarketPath = marketPath(requestExpiry);
  const readMarket = useCallback(async (signal: AbortSignal): Promise<TimedRead<OptionsMarket>> => {
    const startedMonoMs = monotonicNow();
    const loaded = await api<OptionsMarket>(currentMarketPath, { signal, timeoutMs: OPTIONS_READ_TIMEOUT_MS });
    return { data: loaded, startedMonoMs };
  }, [currentMarketPath]);
  const market = useLiveResource<TimedRead<OptionsMarket>>(currentMarketPath, { intervalMs: MARKET_MS, timeoutMs: OPTIONS_READ_TIMEOUT_MS, read: readMarket, onExpired, enabled: deskEnabled && activeTab === 'desk' });
  const marketData = market.data?.data ?? null;
  const marketMono = market.data?.startedMonoMs ?? null;
  useEffect(() => {
    if (!marketData) return;
    setKnownExpiries(marketData.expiries);
    setKnownMarketAt(marketData.at);
    if (marketData.expiry !== null) {
      const checked = validateFetchedExpiryRows(marketData.expiry, marketData);
      if (checked.ok) {
        const exp = marketData.expiry;
        const rows = checked.rows as ChainRow[];
        setRowsByExpiry(prev => prev[exp] === rows ? prev : { ...prev, [exp]: rows });
      }
    }
    if (selectedChainExpiry !== null && marketData.expiries.length > 0 && !marketData.expiries.includes(selectedChainExpiry)) {
      setSelectedChainExpiry(null);
    }
  }, [marketData, selectedChainExpiry]);

  const ensureExpiryRows = useCallback((expiry: number) => {
    if (rowsByExpiry[expiry]?.length || expiryFetchControllersRef.current.has(expiry)) return;
    const epoch = expiryCacheEpochRef.current;
    const controller = new AbortController();
    expiryFetchControllersRef.current.set(expiry, controller);
    setExpiryRowErrors(prev => {
      if (!(expiry in prev)) return prev;
      const next = { ...prev };
      delete next[expiry];
      return next;
    });
    void api<OptionsMarket>(marketPath(expiry), { timeoutMs: OPTIONS_READ_TIMEOUT_MS, signal: controller.signal })
      .then(fetched => {
        if (!dialog.isAlive() || controller.signal.aborted || expiryCacheEpochRef.current !== epoch) return;
        const validated = validateFetchedExpiryRows(expiry, fetched);
        if (!validated.ok) {
          setExpiryRowErrors(prev => ({ ...prev, [expiry]: validated.error }));
          return;
        }
        setRowsByExpiry(prev => ({ ...prev, [expiry]: [...validated.rows] }));
      })
      .catch(error => {
        if (!dialog.isAlive() || controller.signal.aborted || expiryCacheEpochRef.current !== epoch) return;
        if (error instanceof ApiError && error.status === 401) onExpired();
        setExpiryRowErrors(prev => ({ ...prev, [expiry]: errorText(error) }));
      })
      .finally(() => {
        if (expiryFetchControllersRef.current.get(expiry) === controller) {
          expiryFetchControllersRef.current.delete(expiry);
        }
      });
  }, [rowsByExpiry, dialog, onExpired]);

  useEffect(() => {
    if (!isManualCustom || !deskEnabled || activeTab !== 'desk') return;
    for (const leg of customLegs) {
      if (leg.expiry !== null && !rowsByExpiry[leg.expiry]?.length && !expiryRowErrors[leg.expiry] && knownExpiries.includes(leg.expiry)) {
        ensureExpiryRows(leg.expiry);
      }
    }
    setCustomLegs(current => {
      let changed = false;
      const next = current.map(leg => {
        if (leg.expiry === null) return leg;
        const rows = rowsByExpiry[leg.expiry];
        if (!rows?.length) return leg;
        if (matchesCustomSelection(leg)) return leg;
        const matched = rows.find(r => r.expiry === leg.expiry && r.optionType === leg.optionType && r.strike === leg.strike);
        if (!matched || matched.symbol === leg.symbol) return leg;
        changed = true;
        return { ...leg, symbol: matched.symbol, expiry: matched.expiry, strike: matched.strike, optionType: matched.optionType };
      });
      return changed ? next : current;
    });
  }, [isManualCustom, deskEnabled, activeTab, customLegs, rowsByExpiry, expiryRowErrors, knownExpiries, ensureExpiryRows]);

  const pendingCustomExpiryLeg = isManualCustom
    ? customLegs.find(leg => !matchesCustomSelection(leg)) ?? null
    : null;
  const pendingExpiryError = pendingCustomExpiryLeg?.expiry != null ? expiryRowErrors[pendingCustomExpiryLeg.expiry] ?? null : null;
  const customSyncProblem = !pendingCustomExpiryLeg
    ? null
    : pendingExpiryError
      ? `${utcDate(pendingCustomExpiryLeg.expiry)} 期权链加载失败：${pendingExpiryError}（点“立即刷新”或重选到期日重试）`
      : pendingCustomExpiryLeg.expiry === null || rowsByExpiry[pendingCustomExpiryLeg.expiry]?.length
        ? '没有匹配所选到期日、类型和行权价的期权合约，请重新选择。'
        : `正在同步 ${utcDate(pendingCustomExpiryLeg.expiry)} 期权链合约，请稍候…`;

  const customDraft = validateCustomDraft(customLegs, customHedgeSide, customHedgeQty);
  const customDraftKey = isManualCustom
    ? JSON.stringify({
      legs: customDraft.legs,
      hedge: customDraft.hedge,
      err: customDraft.error,
      selection: customLegs.map(({ expiry, optionType, strike }) => [expiry, optionType, strike]),
    })
    : '';
  const customMarketTick = marketData?.at ?? data?.market.at ?? 0;
  const customPositionTick = data?.positions?.at ?? 0;
  const customTrackedCount = data?.trackedGroups?.length ?? (data?.tracked.groupId ? 1 : 0);

  useEffect(() => {
    if (!isManualCustom || !deskEnabled || activeTab !== 'desk' || customSyncProblem !== null || customDraft.error !== null) {
      customPreviewSeq.current += 1;
      setCustomPreviewState(prev => (prev.key === '' && prev.data === null && prev.error === null && !prev.loading) ? prev : { key: '', data: null, error: null, loading: false });
      return;
    }
    const seq = ++customPreviewSeq.current;
    const controller = new AbortController();
    setCustomPreviewState(prev => ({
      key: customDraftKey,
      data: prev.key === customDraftKey ? prev.data : null,
      error: prev.key === customDraftKey ? prev.error : null,
      loading: prev.key !== customDraftKey || prev.data === null,
    }));
    void api<CustomPreviewView>('/api/options/custom-preview', {
      body: customPreviewBody(customDraft.legs, customDraft.hedge),
      timeoutMs: OPTIONS_READ_TIMEOUT_MS,
      signal: controller.signal,
    }).then(view => {
      if (!dialog.isAlive() || seq !== customPreviewSeq.current) return;
      setCustomPreviewState({ key: customDraftKey, data: view, error: null, loading: false });
    }).catch(error => {
      if (!dialog.isAlive() || controller.signal.aborted || seq !== customPreviewSeq.current) return;
      if (error instanceof ApiError && error.status === 401) onExpired();
      setCustomPreviewState({ key: customDraftKey, data: null, error: errorText(error), loading: false });
    });
    return () => controller.abort();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isManualCustom, deskEnabled, activeTab, customDraftKey, customMarketTick, customPositionTick, customTrackedCount, customRefreshNonce]);

  const customPreviewView = isManualCustom && customSyncProblem === null && customDraft.error === null && customPreviewState.key === customDraftKey ? customPreviewState.data : null;
  const customPreview = customPreviewView?.preview ?? null;
  const customPreviewError = isManualCustom && customSyncProblem === null && customDraft.error === null && customPreviewState.key === customDraftKey ? customPreviewState.error : null;

  const stateProblem = optionsReadProblem({ status: state.status, error: state.error, startedMonoMs: stateMono }, '账户与任务状态', nowMono);
  const marketReadProblem = activeTab === 'desk'
    ? optionsReadProblem({ status: market.status, error: market.error, startedMonoMs: marketMono }, '期权行情', nowMono)
    : null;
  const marketStale = isOptionsMarketStale({
    activeTabDesk: activeTab === 'desk',
    market: { status: market.status, error: market.error, startedMonoMs: marketMono, stale: marketData?.stale ?? null, errorText: marketData?.error ?? null },
    state: { status: state.status, error: state.error, startedMonoMs: stateMono, marketStale: data?.market.stale ?? null, marketError: data?.market.error ?? null },
    nowMonoMs: nowMono,
  });
  const riskProblem = isManualCustom
    ? null
    : quantity === null
      ? '每腿数量须为正数（最多 8 位小数）'
      : m50Stale
        ? previewRead.error!.message
        : previewReadIssue
          ?? previewData?.riskProblem
          ?? (marketStale ? (marketReadProblem ?? stateProblem ?? '行情已过期或同步中断，等待恢复后再开仓') : null);
  const customMarketIssue = marketReadProblem ?? stateProblem ?? (marketStale ? '行情已过期或同步中断，等待恢复后再开仓' : null);
  const customProblem = !isManualCustom ? null : customSyncProblem ?? customDraft.error ?? customMarketIssue ?? customPreviewError ?? customPreviewView?.riskProblem ?? null;

  const busy = data?.busy === true;
  const tasks = data?.tasks ?? [];
  const tasksRef = useRef(tasks);
  tasksRef.current = tasks;
  const activeTasks = tasks.filter(isActive), history = tasks.filter(task => !isActive(task));
  const hero = activeTasks[0];
  const positionsCount = data?.positions?.rows.length ?? 0;
  // A change of strategy or quantity invalidates the risk check, as the workbench does.
  const hedgeWanted = strategy === 'trend_m50' && hedgePreset !== 'off';
  const hedgeRatio = hedgeWanted ? parseHedgeRatio(hedgePreset === 'custom' ? hedgeCustom : hedgePreset) : null;
  const openingRevision = useRef(0);
  useLayoutEffect(() => {
    openingRevision.current++;
    setRiskChecked(false);
    if (planRef.current?.operation === 'open' && (planRef.current.mode === 'trend_m50' || planRef.current.mode === 'manual_custom') && !sendingRef.current && unanswered !== planRef.current.planId) {
      setPlan(null); setPlanError(null);
    }
  }, [activeTab, strategy, quantity, m50Key, hedgeWanted, hedgeRatio, m50Stale, customDraftKey]);
  const refresh = useCallback(() => {
    void state.refresh();
    if (activeTab !== 'desk') {
      void paneRefresh.current?.();
      if (activeTab === 'ai') void aiNotice.refresh();
      return;
    }
    expiryCacheEpochRef.current += 1;
    for (const controller of expiryFetchControllersRef.current.values()) controller.abort();
    expiryFetchControllersRef.current.clear();
    setRowsByExpiry({});
    setExpiryRowErrors({});
    setCustomRefreshNonce(n => n + 1);
    void market.refresh();
    if (!isManualCustom) void previewRead.refresh();
  }, [activeTab, state, market, previewRead, isManualCustom, aiNotice.refresh]);

  function pickContractRow(expiry: number, optionType: OptionType, targetStrike: number | null, excludeSymbols: ReadonlySet<string> = new Set()): ChainRow | null {
    const rows = rowsByExpiry[expiry] ?? (marketData?.expiry === expiry ? marketData.rows : []);
    if (!rows.length) return null;
    const typed = rows.filter(row => row.optionType === optionType && !excludeSymbols.has(row.symbol));
    const pool = typed.length ? typed : rows.filter(row => !excludeSymbols.has(row.symbol));
    if (!pool.length) return null;
    const mid = targetStrike ?? marketData?.index ?? pool[Math.floor(pool.length / 2)]!.strike;
    const spot = targetStrike ?? marketData?.index ?? mid;
    return pool.reduce((best, row) => Math.abs(row.strike - spot) < Math.abs(best.strike - spot) ? row : best);
  }

  function addCustomLeg() {
    if (customLegs.length >= 4) return;
    setCustomImportNotice(null);
    const expiry = viewingExpiry ?? recommendedExpiry ?? knownExpiries[0] ?? null;
    const taken = new Set(customLegs.map(leg => leg.symbol));
    const row = expiry !== null ? pickContractRow(expiry, customLegs.length % 2 === 0 ? 'Put' : 'Call', marketData?.index ?? null, taken) : null;
    const defaultQty = customLegs[customLegs.length - 1]?.qty || data?.settings.legQty || '0.1';
    if (row) {
      setCustomLegs(current => current.length >= 4 ? current : [...current, {
        key: nextCustomLegKey(),
        symbol: row.symbol,
        side: 'Sell',
        qty: defaultQty,
        expiry: row.expiry,
        strike: row.strike,
        optionType: row.optionType,
      }]);
    } else if (expiry !== null) {
      ensureExpiryRows(expiry);
      setNotice({ tone: 'info', text: '正在读取所选到期日期权链，请稍候再试或直接粘贴策略 JSON' });
    }
  }

  function quickToggleChainLeg(row: ChainRow, side: Side) {
    setCustomImportNotice(null);
    setCustomLegs(current => {
      const idx = current.findIndex(leg => leg.symbol === row.symbol);
      if (idx >= 0) {
        if (current[idx]!.side === side) return current.filter((_, i) => i !== idx);
        return current.map((leg, i) => i === idx ? { ...leg, side } : leg);
      }
      if (current.length >= 4) return current;
      const defaultQty = current[current.length - 1]?.qty || data?.settings.legQty || '0.1';
      return [...current, {
        key: nextCustomLegKey(),
        symbol: row.symbol,
        side,
        qty: defaultQty,
        expiry: row.expiry,
        strike: row.strike,
        optionType: row.optionType,
      }];
    });
  }

  function updateCustomLegSelection(key: string, nextExpiry: number | null, nextStrike: number | null, nextType: OptionType) {
    setCustomImportNotice(null);
    if (nextExpiry !== null) {
      setExpiryRowErrors(prev => {
        if (!(nextExpiry in prev)) return prev;
        const next = { ...prev };
        delete next[nextExpiry];
        return next;
      });
      if (!rowsByExpiry[nextExpiry]?.length) ensureExpiryRows(nextExpiry);
    }
    setCustomLegs(current => current.map(leg => {
      if (leg.key !== key) return leg;
      const rows = nextExpiry !== null ? (rowsByExpiry[nextExpiry] ?? (marketData?.expiry === nextExpiry ? marketData.rows : [])) : [];
      const matched = rows.find(r => r.expiry === nextExpiry && r.optionType === nextType && r.strike === nextStrike);
      if (!matched) return { ...leg, expiry: nextExpiry, strike: nextStrike, optionType: nextType };
      return { ...leg, symbol: matched.symbol, expiry: matched.expiry, strike: matched.strike, optionType: matched.optionType };
    }));
  }

  function applyCustomJsonImport() {
    const parsed = parseCustomStrategyJson(customJsonText);
    if (!parsed.ok) {
      setCustomImportNotice({ tone: 'error', text: parsed.error });
      return;
    }
    const drafts = parsed.legs.map(leg => draftFromSymbol(leg.symbol, leg.side, leg.qty));
    setCustomLegs(drafts);
    if (parsed.hedge) {
      setCustomHedgeSide(parsed.hedge.side);
      setCustomHedgeQty(parsed.hedge.qty);
    } else {
      setCustomHedgeSide('off');
      setCustomHedgeQty('');
    }
    const firstExpiry = drafts[0]?.expiry;
    if (firstExpiry && knownExpiries.includes(firstExpiry)) setSelectedChainExpiry(firstExpiry);
    setCustomImportNotice({
      tone: 'ok',
      text: `已导入 ${parsed.legs.length} 条期权腿${parsed.hedge ? `，BTC 永续：${parsed.hedge.side === 'Buy' ? '买入开多' : '卖出开空'} ${parsed.hedge.qty} BTC` : ''}`,
    });
  }

  async function prepare(operation: 'open' | 'close', closeGroupId?: string | null) {
    if (preparingRef.current || sendingRef.current) return;
    if (operation === 'open' ? !canOpen : !canClose) return;
    const revision = openingRevision.current;
    preparingRef.current = true;
    setPreparing(operation);
    setNotice(null);
    try {
      const created = await api<Plan>('/api/options/plans', {
        body: planBody(
          operation,
          quantity ?? '1',
          strategy,
          hedgeRatio,
          closeGroupId ?? null,
          isManualCustom ? customDraft.legs : [],
          isManualCustom ? customDraft.hedge : null,
        ),
        timeoutMs: WRITE_TIMEOUT_MS,
      });
      if (!dialog.isAlive()) return;
      if (operation === 'open' && strategy === 'trend_m50' && (revision !== openingRevision.current ||
          m50SignalDay(created.createdAt) !== data?.m50?.signal?.day || created.legs[0]?.optionType !== data?.m50?.signal?.side)) {
        setNotice({ tone: 'info', text: '开仓条件已变化，请重新核对当前方案。' });
        return;
      }
      if (operation === 'open' && strategy === 'manual_custom' && revision !== openingRevision.current) {
        setNotice({ tone: 'info', text: '自定义组合参数已变化，请重新核对当前方案。' });
        return;
      }
      setPlanError(null);
      setPlan(created);
    } catch (error) {
      if (error instanceof ApiError && error.status === 401) {
        onExpired();
        return;
      }
      if (dialog.isAlive()) setNotice({ tone: 'error', text: `${operation === 'open' ? '开仓' : '平仓'}方案未生成：${errorText(error)}` });
    }
    finally {
      preparingRef.current = false;
      if (dialog.isAlive()) setPreparing(null);
    }
  }
  async function submit(allowance: string, unit: AllowanceUnit, taker: boolean) {
    if (!plan || sendingRef.current) return;
    const submittedFrom = location.hash;
    const revision = openingRevision.current;
    const built = startBody(plan, '', allowance, unit, taker);
    if ('error' in built) { setPlanError(built.error); return; }
    sendingRef.current = true;
    setSending(true);
    try {
      const result = await submitDomainTrade('options', 'task-start', requestId =>
        api<TaskAccepted>(tradeRequestWritePath('/api/options/tasks'), { body: { ...built.body, requestId }, timeoutMs: WRITE_TIMEOUT_MS }),
      { targetKey: plan.planId, accepts: answer => acceptsTask(answer, plan.planId) && answer.operation === plan.operation });
      if (result.state === 'cancelled') return;
      // A targeted close can consume a proposal even without a proposalId. Only a server read knows
      // whether another proposal (or another group of a close-all) still requires the reminder.
      void aiNotice.refresh();
      if (!dialog.isAlive()) return;
      setPlan(null);
      setUnanswered(null);
      setRiskChecked(false);
      if (plan.operation === 'open' && plan.mode === 'manual_custom') {
        setCustomLegs([]);
        setCustomHedgeSide('off');
        setCustomHedgeQty('');
        setCustomJsonText('');
        setCustomImportNotice(null);
      }
      setNotice({ tone: 'info', text: result.state === 'recovered' ? confirmedDomainTrade(result.requestId)
        : `${result.value.operation === 'close' ? '平仓' : '开仓'}任务已受理（${STATUS_TEXT[result.value.status]}），进度见“组合执行”。` });
      if (location.hash === submittedFrom) location.hash = '#/options/orders';
      void state.refresh();
    } catch (error) {
      if (!dialog.isAlive()) return;
      const pending = hasPendingDomainTrade('options', 'task-start', plan.planId);
      if (!pending && plan.operation === 'open' && plan.mode === 'trend_m50' && revision !== openingRevision.current) setPlan(null);
      setUnanswered(pending ? plan.planId : null);
      setPlanError(pending ? `${UNKNOWN_START}（${errorText(error)}）` : errorText(error));
      if (error instanceof ApiError && error.status === 401) onExpired();
    } finally {
      sendingRef.current = false;
      if (dialog.isAlive()) setSending(false);
    }
  }
  async function toggleAutoOpen(enabled: boolean) {
    if (!data?.schedule || togglingRef.current) return;
    const schedule = data.schedule;
    togglingRef.current = true;
    try {
      if (enabled && !await dialog.confirm(autoOpenConfirm(data.settings, schedule), { title: '打开定时开仓', confirmLabel: '确认打开' })) return;
      if (!dialog.isAlive()) return;
      setToggling(true);
      const result = await submitDomainTrade('options', 'auto-open', requestId =>
        api<ScheduleView>(tradeRequestWritePath('/api/options/auto-open'), { body: { enabled, requestId }, timeoutMs: WRITE_TIMEOUT_MS }), {
        accepts: answer => answer?.enabled === enabled && answer.source === 'page' && Number.isInteger(answer.hourUtc)
          && Number.isInteger(answer.minuteUtc) && Number.isInteger(answer.windowSeconds),
        stop: enabled ? undefined : {
          target: 'schedule',
          visible: dialog.isAlive,
          current: async () => {
            const latest = await api<OptionsState>(OPTIONS_STATE_PATH, { timeoutMs: OPTIONS_READ_TIMEOUT_MS });
            const current = latest?.schedule;
            return dialog.isAlive() && latest?.account === data.account && latest.settings?.strategyMode === data.settings.strategyMode
              && current?.enabled === true && current.source === schedule.source && current.hourUtc === schedule.hourUtc
              && current.minuteUtc === schedule.minuteUtc && current.windowSeconds === schedule.windowSeconds;
          },
          confirm: original => dialog.confirm(scopedStopQuestion(original, '确认关闭本账户的定时开仓？'), {
            title: '确认再次关闭定时开仓', confirmLabel: '确认关闭', tone: 'danger',
          }),
        },
      });
      if (!dialog.isAlive() || result.state === 'cancelled') return;
      const running = tasksRef.current.some(task => task.scheduled && isActive(task));
      setNotice({ tone: 'info', text: result.state === 'recovered' ? confirmedDomainTrade(result.requestId)
        : enabled ? `定时开仓已打开：${scheduleTime(schedule)}。` : running ? '定时开仓已关闭；已受理的定时任务仍在执行，要停下请在“组合执行”里停止。' : '定时开仓已关闭。' });
      void state.refresh();
    } catch (error) {
      if (!dialog.isAlive()) return;
      const pending = hasPendingDomainTrade('options', 'auto-open');
      setNotice({ tone: 'error', text: pending ? `定时开仓开关未确认：${errorText(error)}；请刷新核对后再试` : errorText(error) });
      if (error instanceof ApiError && error.status === 401) onExpired();
    } finally { togglingRef.current = false; if (dialog.isAlive()) setToggling(false); }
  }
  async function stop(task: Task) {
    if (stopsRef.current.has(task.id)) return;
    stopsRef.current.add(task.id);
    setStops(new Set(stopsRef.current));
    try {
      const result = await submitDomainTrade('options', 'task-stop', requestId =>
        api<TaskAccepted>(tradeRequestWritePath(`/api/options/tasks/${task.id}/stop`), { body: { requestId }, timeoutMs: WRITE_TIMEOUT_MS }), {
        accepts: answer => acceptsTask(answer, task.planId) && answer.taskId === task.id,
        stop: {
          target: task.id,
          visible: () => {
            const target = tasksRef.current.find(item => item.id === task.id);
            return dialog.isAlive() && !!target && target.planId === task.planId && isActive(target) && target.stopRequested === false;
          },
          current: async () => {
            const latest = await api<OptionsState>(OPTIONS_STATE_PATH, { timeoutMs: OPTIONS_READ_TIMEOUT_MS });
            const target = latest?.tasks?.find(item => item.id === task.id);
            return dialog.isAlive() && !!target && target.planId === task.planId && isActive(target) && target.stopRequested === false;
          },
          confirmFirst: true,
          confirm: original => dialog.confirm(scopedStopQuestion(original, STOP_CONFIRM), {
            title: '停止组合执行', confirmLabel: '确认停止', tone: 'danger',
          }),
        },
      });
      if (dialog.isAlive() && result.state !== 'cancelled') {
        if (result.state === 'recovered') setNotice({ tone: 'info', text: confirmedDomainTrade(result.requestId) });
        void state.refresh();
      }
    } catch (error) {
      if (dialog.isAlive()) {
        const pending = hasPendingDomainTrade('options', 'task-stop', task.id);
        setNotice({ tone: 'error', text: pending ? `停止请求未确认：${errorText(error)}；请刷新核对后再试` : errorText(error) });
        if (error instanceof ApiError && error.status === 401) onExpired();
      }
    }
    finally {
      stopsRef.current.delete(task.id);
      if (dialog.isAlive()) setStops(new Set(stopsRef.current));
    }
  }

  const marketAt = marketData?.at ?? knownMarketAt ?? data?.market.at ?? null;
  const chainExpiries = marketData?.expiries.length ? marketData.expiries : knownExpiries;
  const viewingExpiry = resolveViewingExpiry(marketData?.expiry, requestExpiry, recommendedExpiry, chainExpiries);
  const canResetChain = selectedChainExpiry !== null && (recommendedExpiry === null || selectedChainExpiry !== recommendedExpiry);
  const strip: string[] = [];
  if (state.status === 'offline' || market.status === 'offline') strip.push('当前离线，行情与账户同步已暂停，请恢复连接后刷新');
  if (data?.market.error) strip.push(`行情读取失败：${data.market.error}`);
  if (market.error) strip.push(`行情刷新失败：${market.error.message}`);
  if (data?.reconciliation.error) strip.push(`对账：${data.reconciliation.error}`);
  if (data?.positionsError) strip.push(`持仓：${data.positionsError}`);
  if (data?.health && !data.health.available) strip.push(`账户：${data.health.message ?? '读取失败'}`);
  if (state.error) strip.push(`刷新失败：${state.error.message}`);
  if (stateProblem && !state.error && state.status !== 'offline' && state.status !== 'loading') strip.push(stateProblem);
  const missed = data?.schedule?.lastError;
  if (missed) strip.push(`本周定时开仓未执行（${missed.week}）：${missed.message ?? '原因未知'}`);
  const schedule = data?.schedule ?? null;
  const m50 = m50Summary(data?.m50);
  const trackedGroups = normalizeTrackedGroups(data);
  const totalTrackedLegs = trackedGroups.reduce((sum, group) => sum + group.legs.length, 0);
  const effectiveCloseGroupId = trackedGroups.length === 0 ? null : trackedGroups.some(group => group.groupId === selectedCloseGroup) ? selectedCloseGroup : trackedGroups[0]!.groupId;
  const activePreview = isManualCustom ? customPreview : preview;
  const openBlockedReason = deskOpenBlocker({
    preparing,
    busy,
    marketStale,
    stateProblem,
    marketReadProblem,
    riskChecked,
    isManualCustom,
    customSyncProblem,
    customDraftError: customDraft.error,
    customMarketIssue,
    customPreviewLoading: customPreviewState.loading,
    customPreviewError,
    customRiskProblem: customPreviewView?.riskProblem ?? null,
    hasCustomPreview: customPreview !== null,
    hasPreview: preview !== null,
    previewReadIssue,
    riskProblem,
    hasValidQuantity: quantity !== null,
    trackedGroupCount: trackedGroups.length,
    hedgeWanted,
    hasValidHedgeRatio: hedgeRatio !== null,
  });
  const canOpen = openBlockedReason === null;
  const closeBlockedReason = busy ? '有任务或订单未结束' : stateProblem ?? (marketStale ? (marketReadProblem ?? '行情已过期或同步中断，请先等待行情恢复') : null);
  const deskCloseBlockedReason = deskCloseBlocker({
    preparing,
    busy,
    trackedGroupCount: trackedGroups.length,
    stateProblem,
    marketStale,
    marketReadProblem,
  });
  const canClose = deskCloseBlockedReason === null;
  const plannedCustomTotal = sumCustomOptionQty(customLegs);
  const anyOffline = state.status === 'offline' || (activeTab === 'desk' && market.status === 'offline');
  const anyReadError = Boolean(state.error || (activeTab === 'desk' && (marketData?.error || market.error)));
  const headerMarketText = anyOffline
    ? '已离线 · 同步已暂停'
    : anyReadError
      ? '行情读取失败'
      : marketAt
        ? `行情 ${utcTime(marketAt).slice(6)} UTC${marketStale ? ' · 已过期' : ''}`
        : '行情同步中';
  return <div className="options-desk">
    <header className="ph">
      <div className="ph-main">
        {deskEnabled ? <>
          <div className="ph-title"><h1>BTC 期权执行台</h1><span className="status-chip" data-mode="live">主网实盘 · {data?.account ?? '--'}</span></div>
          <div className="ph-meta"><span>{strategy === 'trend_m50' ? 'M50 每日 08:15 信号 / 约 14 天到期' : strategy === 'manual_custom' ? '自定义多腿 / 跨期 / 同步永续' : '周五开仓 / 周日到期'}</span><span className="sep" aria-hidden="true" /><a href="#/options/orders">{hero ? `${hero.type === 'close' ? '平仓' : '开仓'}执行中 · ${STATUS_TEXT[hero.status]}` : '当前无活动执行'}</a><span className="sep" aria-hidden="true" /><span>时间统一为 UTC</span></div>
        </> : ivEnabled ? <>
          <div className="ph-title"><h1>期权 IV 监控</h1><span className="status-chip" data-mode="live">Deribit 公开行情 · 只读</span></div>
          <div className="ph-meta"><span>BTC / ETH 隐含波动率、期限结构与远期低波候选</span><span className="sep" aria-hidden="true" /><span>时间统一为 UTC</span></div>
        </> : <>
          <div className="ph-title"><h1>期权</h1></div>
          <div className="ph-meta"><span>当前未启用 Bybit 期权或 Deribit IV 监控模块</span></div>
        </>}
      </div>
      {deskEnabled ? <div className="ph-actions"><span className="update-state"><i data-stale={String(marketStale)} />{headerMarketText}</span><button type="button" className="button ghost" onClick={refresh}>立即刷新</button></div> : null}
    </header>
    <nav className="subnav" aria-label="期权页面">
      {visibleTabs.map(item => <a key={item.tab} className={`tab${item.tab === activeTab ? ' active' : ''}`} href={item.href} aria-current={item.tab === activeTab ? 'page' : undefined}>{item.text}{item.tab === 'positions' && positionsCount ? <span className="count">{positionsCount}</span> : null}{item.tab === 'orders' && activeTasks.length ? <span className="count">{activeTasks.length}</span> : null}{item.tab === 'rfq' && data?.rfqActive ? <span className="count">进行中</span> : null}{item.tab === 'ai' && aiNotice.data?.pending ? <span className="count" title={aiNotice.data.pending.title}>新提案</span> : null}</a>)}
    </nav>
    {deskEnabled && activeTab !== 'iv' ? <div className="strip">
      {data?.reconciliation.pendingOrders ? <span className="item strip-count">{data.reconciliation.pendingOrders} 笔订单未结束</span> : null}
      {strip.map(text => <span key={text} className="item strip-alert">{text}</span>)}
      <span className="item">{schedule?.applicable === false ? 'M50 按每日信号手动确认' : schedule?.enabled ? `定时开仓 ${scheduleTime(schedule)}` : '只手动开仓'}{schedule?.marketFallback ? ' + IOC 兜底' : ''} · 每腿 {data?.settings.legQty ?? '--'} BTC · 最大亏损上限 {data ? money(data.settings.maxRiskUsd) : '--'} · 保证金上限 {data ? money(data.settings.maxMarginUsd) : '--'}</span>
    </div> : null}
    <div className="shell">
      {deskEnabled ? <DomainTradeRecovery domain="options" onAcknowledged={() => { setPlan(null); setPlanError(null); setUnanswered(null); void state.refresh(); void aiNotice.refresh(); }} /> : null}
      {notice && activeTab !== 'iv' ? <p className={`orders-notice${notice.tone === 'error' ? ' loss' : ''}`} role="status">{notice.text}</p> : null}
      {activeTab === 'iv' ? <LazyBoundary key="iv" what="IV 历史" className="empty"><Suspense fallback={<div className="empty" role="status">正在加载 IV 历史…</div>}><IvPane refreshRef={paneRefresh} onExpired={onExpired} /></Suspense></LazyBoundary> : shellPending ? <div className="empty">等待服务模块状态…</div> : !deskEnabled && !ivEnabled ? <div className="tab-pane"><div className="empty">当前未启用 Bybit 期权或 IV 监控模块。</div></div> : activeTab === 'desk' ? <div className="tab-pane">
        <section className="panel kpi-panel" aria-label="策略指标"><div className="kpis">
          <article className="kpi"><span className="l">净权利金 <small>USD</small></span><strong>{money(activePreview?.netCreditUsd)}</strong><small>每组策略</small></article>
          <article className="kpi"><span className="l">最大亏损</span><strong>{activePreview?.unboundedLoss ? '无上限' : money(activePreview?.maxLossUsd)}</strong><small>{strategy === 'trend_m50' ? 'M50 只展示，按保证金上限拦截' : isManualCustom && customPreview?.hasNakedShort ? '含裸卖，按保证金上限拦截' : `风险上限 ${data ? money(data.settings.maxRiskUsd) : '--'}`}</small></article>
          <article className="kpi"><span className="l">保证金需求</span><strong>{money(activePreview?.estimatedMarginUsd)}</strong><small>{activePreview ? marginLabel(activePreview.marginMode) : '官方公式估算'}</small></article>
          <article className="kpi"><span className="l">维护保证金</span><strong>{money(activePreview?.estimatedMaintenanceMarginUsd)}</strong><small>短期权 MM</small></article>
          <article className="kpi"><span className="l">交易成本</span><strong>{money(activePreview?.estimatedTradingCostUsd)}</strong><small>手续费率 {activePreview ? `${(activePreview.feeRate * 100).toFixed(3)}%` : '--'}</small></article>
          <article className="kpi metric-status"><span className="l">行情状态</span><strong>{anyOffline ? '已离线' : anyReadError ? '读取失败' : !marketAt ? '准备中' : marketStale ? '已过期' : '正常'}</strong><small>{marketAt ? `${utcTime(marketAt).slice(6)} UTC` : '等待行情'}</small></article>
        </div></section>
        <div className="desk-grid">
          <div className="stack desk-main">
            <ChainPanel
              market={marketData}
              marketStatus={market.status}
              marketReadError={market.error?.message ?? null}
              expiries={chainExpiries}
              viewingExpiry={viewingExpiry}
              recommendedExpiry={recommendedExpiry}
              referenceAt={marketAt ?? activePreview?.marketAt ?? null}
              canReset={!isManualCustom && canResetChain}
              onSelectExpiry={setSelectedChainExpiry}
              preview={activePreview}
              manualCustom={isManualCustom}
              customLegs={customLegs}
              onQuickToggleLeg={quickToggleChainLeg}
            />
            <StrategyPanel
              strategy={strategy}
              preview={preview}
              customPreview={customPreview}
              warnings={customPreviewView?.warnings ?? []}
              problem={isManualCustom ? customProblem : riskProblem}
            />
            <GreeksPanel state={data} />
          </div>
          <div className="stack desk-side">
            <OptionsExecutionPanel
              strategy={strategy}
              isManualCustom={isManualCustom}
              schedule={schedule}
              preview={preview}
              customPreview={customPreview}
              customHasHedge={Boolean(customDraft.hedge)}
              customJsonText={customJsonText}
              customImportNotice={customImportNotice}
              customLegs={customLegs}
              plannedCustomTotal={plannedCustomTotal}
              knownExpiries={knownExpiries}
              rowsByExpiry={rowsByExpiry}
              marketExpiry={marketData?.expiry ?? null}
              marketRows={marketData?.rows ?? []}
              customHedgeSide={customHedgeSide}
              customHedgeQty={customHedgeQty}
              customDraftError={customDraft.error}
              preset={preset}
              custom={custom}
              quantityInput={quantityInput}
              hedgePreset={hedgePreset}
              hedgeCustom={hedgeCustom}
              hedgeWanted={hedgeWanted}
              hedgeRatio={hedgeRatio}
              riskChecked={riskChecked}
              canOpen={canOpen}
              canClose={canClose}
              openBlockedReason={openBlockedReason}
              closeBlockedReason={deskCloseBlockedReason}
              preparing={preparing}
              busy={busy}
              trackedGroups={trackedGroups}
              effectiveCloseGroupId={effectiveCloseGroupId}
              m50Configured={Boolean(data?.m50?.configured)}
              m50={m50}
              toggling={toggling}
              onSelectMode={next => { setMode(next); setSelectedChainExpiry(null); }}
              onCustomJsonChange={setCustomJsonText}
              onApplyCustomJson={applyCustomJsonImport}
              onClearCustomJson={() => { setCustomJsonText(''); setCustomImportNotice(null); }}
              onAddCustomLeg={addCustomLeg}
              onRemoveCustomLeg={key => { setCustomImportNotice(null); setCustomLegs(cur => cur.filter(item => item.key !== key)); }}
              onChangeCustomLegSide={(key, side) => { setCustomImportNotice(null); setCustomLegs(cur => cur.map(item => item.key === key ? { ...item, side } : item)); }}
              onChangeCustomLegQty={(key, qty) => { setCustomImportNotice(null); setCustomLegs(cur => cur.map(item => item.key === key ? { ...item, qty } : item)); }}
              onUpdateCustomLegSelection={updateCustomLegSelection}
              onCustomHedgeSideChange={next => { setCustomHedgeSide(next); if (next === 'off') setCustomHedgeQty(''); }}
              onCustomHedgeQtyChange={setCustomHedgeQty}
              onPresetChange={next => { setPreset(next); if (next === 'custom') setCustom(quantityInput); }}
              onCustomQtyChange={next => { setPreset('custom'); setCustom(next); }}
              onHedgePresetChange={next => { if (next === 'custom' && hedgePreset !== 'off' && hedgePreset !== 'custom') setHedgeCustom(hedgePreset); setHedgePreset(next); }}
              onHedgeCustomChange={next => { setHedgePreset('custom'); setHedgeCustom(next); }}
              onRiskCheckedChange={setRiskChecked}
              onPrepare={(operation, closeGroupId) => void prepare(operation, closeGroupId)}
              onSelectCloseGroup={setSelectedCloseGroup}
              onToggleAutoOpen={enabled => void toggleAutoOpen(enabled)}
            />
            <HealthPanel state={data} />
          </div>
        </div>
      </div> : activeTab === 'positions' ? <OptionsPositionsTab data={data} trackedGroups={trackedGroups} totalTrackedLegs={totalTrackedLegs} busy={busy} preparing={preparing} closeBlockedReason={closeBlockedReason} onPrepareClose={groupId => void prepare('close', groupId)} onRefresh={() => void state.refresh()} />
        : activeTab === 'performance' ? <div className="tab-pane"><LazyBoundary key="performance" what="期权收益统计" className="empty"><Suspense fallback={<div className="empty" role="status">正在加载收益统计…</div>}><PerformancePane refreshRef={paneRefresh} onExpired={onExpired} choice={performanceChoice} onChoice={setPerformanceChoice} /></Suspense></LazyBoundary></div>
        : activeTab === 'rfq' ? <LazyBoundary key="rfq" what="组合询价" className="empty"><Suspense fallback={<div className="empty" role="status">正在加载组合询价…</div>}><RfqPane refreshRef={paneRefresh} strategy={strategy} quantity={quantity} onExpired={onExpired} onChanged={() => void state.refresh()} /></Suspense></LazyBoundary>
        : activeTab === 'ai' ? <LazyBoundary key="ai" what="期权 AI 提案" className="empty"><Suspense fallback={<div className="empty" role="status">正在加载 AI 提案…</div>}><AiPane refreshRef={paneRefresh} refreshNotice={aiNotice.refresh} onExpired={onExpired} onOpenPlan={created => { if (planRef.current || sendingRef.current) return; setPlanError(null); setPlan(created); }} onChanged={() => void state.refresh()} /></Suspense></LazyBoundary>
        : <OptionsOrdersTab data={data} activeTasks={activeTasks} history={history} busy={busy} stops={stops} stateError={state.error} stateStatus={state.status} stateStale={stateProblem !== null} receivedAt={state.receivedAt} onStop={item => void stop(item)} />}
    </div>
    <PlanDialog plan={plan} error={planError} sending={sending} pending={plan !== null && unanswered === plan.planId} fallback={data?.schedule?.marketFallback ?? false} trackedGroupCount={trackedGroups.length} onClose={() => {
      if (sendingRef.current || leavingRef.current) return;
      const currentPlan = planRef.current;
      if (currentPlan && unanswered === currentPlan.planId) {
        const currentPlanId = currentPlan.planId;
        leavingRef.current = true;
        void dialog.confirm(LEAVE_UNANSWERED, { title: '离开确认', confirmLabel: '确定返回', tone: 'danger' }).then(ok => {
          if (!ok || !dialog.isAlive() || sendingRef.current || planRef.current?.planId !== currentPlanId) return;
          setPlan(null); setPlanError(null); setUnanswered(null); void state.refresh();
        }).finally(() => { leavingRef.current = false; });
        return;
      }
      setPlan(null); setPlanError(null); setUnanswered(null); void state.refresh();
    }} onSubmit={(allowance, unit, taker) => void submit(allowance, unit, taker)} />
  </div>;
}
