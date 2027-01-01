import { RefreshCw } from 'lucide-react';
import { TerminalShell } from './TerminalShell.tsx';
import { Component, lazy, memo, Suspense, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { shellMarkets, type MarketScope, type MonitorScopes, type ShellView } from '../../src/shell-view.ts';
import { AppDialogHost } from './AppDialog.tsx';
import { LazyBoundary } from './LazyBoundary.tsx';
import { useRoute } from './route.ts';
import { createCrossTab, CrossTabContext } from './arbitrage/cross-tab.ts';
import { NativeTabContext, type NativeTab } from './native-spread/native-tab-draft.ts';
import { HostStatusBadge } from './operations/HostStatusBadge.tsx';
import { ConnectionStatus } from './operations/ConnectionStatus.tsx';
import { READ_TOKEN_PATH, READ_TOKEN_REFRESH_MS, navNotice, type ReadTokenView } from './settings/read-token-form.ts';
import { optionsAiNoticeText } from './options/options-ai-notice.ts';
import { useOptionsAiNotice } from './options/options-ai-resource.ts';
import { Callout, StatePanel } from './StateViews.tsx';
import { clock } from './labels.ts';
import {
  invalidateApyxDisplay, invalidateFundingArbDisplay, invalidateFundingBookDisplay, invalidateMonitorDisplay, invalidateNewsDisplay,
  invalidateOptionsIvDisplay, invalidateOverviewDisplay, invalidateTickerTapeDisplay, invalidateTokenRegimeDisplay, invalidateOnchainDiscountDisplay, invalidateVarScreenerDisplay, revalidateMonitorState, useCoarseNow, useLiveResource,
} from './use-live-resource.ts';
import { OverviewPage as OverviewPageBase } from './overview/OverviewPage.tsx';
import { KillSwitchDialog } from './overview/KillSwitchDialog.tsx';
import { readAccessDenied, type ResourceSnapshot } from './live-resource.ts';
import { ApiError } from './api.ts';
import { attachStepUpHost, failStepUp, StepUpUnavailableError, type ActiveStepUpPrompt } from './shared/step-up-client.ts';
import { StepUpModal } from './shared/StepUpModal.tsx';
import { TradingModeTopbar } from './shared/TradingModeTopbar.tsx';
import { tradeSessionReady } from './shared/trade-session.ts';
import { LegacyTradeReview } from './shared/LegacyTradeReview.tsx';
import { TradeRequestsPanel } from './shared/TradeRequestsPanel.tsx';
import { breadcrumbOf, entryOf, type NavEntry } from './workspace-nav.ts';

const REFRESH_MS = 2_000;
const READ_TIMEOUT_MS = 10_000;

// The default page (#/, an empty hash and unknown addresses) is 总览驾驶舱 (#/overview, route-parse.ts).
// OverviewPage, KillSwitchDialog and StepUpModal are statically bundled so cold open skips extra chunk waterfalls and
// emergency kill-switch (including 2FA Step-Up) can never fail due to chunk fetch/hash switch errors (P1-2 / #85 P1-4).
// The shell read below refreshes App every two seconds, and un-memoized pages with it. Trading desks
// rely on that 2s tick for live countdowns/previews; pure display/status/settings pages are memoized
// (their props stay stable, and any local time-dependent text uses server timestamps or its own timer).
const OverviewPage = memo(OverviewPageBase);
const AnalyticsPage = lazy(() => import('./analytics/AnalyticsPage.tsx').then(m => ({ default: memo(m.AnalyticsPage) })));
const AssetPage = lazy(() => import('./asset/AssetPage.tsx').then(m => ({ default: m.AssetPage })));
const AssetPositions = lazy(() => import('./asset/AssetPositions.tsx').then(m => ({ default: memo(m.AssetPositions) })));
const MonitorPage = lazy(() => import('./monitor/MonitorPage.tsx').then(m => ({ default: m.MonitorPage })));
const PerpetualPage = lazy(() => import('./monitor-perpetual/PerpetualPage.tsx').then(m => ({ default: m.PerpetualPage })));
const NewsPage = lazy(() => import('./news/NewsPage.tsx').then(m => ({ default: memo(m.NewsPage) })));
const VarScreenerPage = lazy(() => import('./var-screener/VarScreenerPage.tsx').then(m => ({ default: memo(m.VarScreenerPage) })));
const TokenRegimePage = lazy(() => import('./token-regime/TokenRegimePage.tsx').then(m => ({ default: memo(m.TokenRegimePage) })));
const OilPage = lazy(() => import('./dual-leg/OilPage.tsx').then(m => ({ default: m.OilPage })));
const HynixPage = lazy(() => import('./dual-leg/HynixPage.tsx').then(m => ({ default: m.HynixPage })));
const GoldOilPage = lazy(() => import('./dual-leg/GoldOilPage.tsx').then(m => ({ default: m.GoldOilPage })));
const VarLighterPage = lazy(() => import('./varlighter/VarLighterPage.tsx').then(m => ({ default: memo(m.VarLighterPage) })));
const ArbitrageDesk = lazy(() => import('./arbitrage/ArbitrageDesk.tsx'));
const ExDivArbPage = lazy(() => import('./exdiv-arb/ExDivArbPage.tsx').then(m => ({ default: memo(m.ExDivArbPage) })));
const MevPage = lazy(() => import('./mev/MevPage.tsx').then(m => ({ default: memo(m.MevPage) })));
const FundingBookPage = lazy(() => import('./fundingbook/FundingBookPage.tsx').then(m => ({ default: memo(m.FundingBookPage) })));
const FundingArbPage = lazy(() => import('./funding-arb/FundingArbPage.tsx').then(m => ({ default: memo(m.FundingArbPage) })));
const NativeAccountsPage = lazy(() => import('./native-spread/NativeAccountsPage.tsx'));
const ChainArbPage = lazy(() => import('./chain-arb/ChainArbPage.tsx').then(m => ({ default: m.ChainArbPage })));
const OnchainDiscountPage = lazy(() => import('./onchain-discount/OnchainDiscountPage.tsx').then(m => ({ default: memo(m.OnchainDiscountPage) })));
const ApyxPage = lazy(() => import('./ApyxPage.tsx').then(m => ({ default: memo(m.ApyxPage) })));
const CapYtPage = lazy(() => import('./cap-yt/CapYtPage.tsx').then(m => ({ default: memo(m.CapYtPage) })));
const OptionsPage = lazy(() => import('./options/OptionsPage.tsx').then(m => ({ default: m.OptionsPage })));
const ReplayPage = lazy(() => import('./research/ReplayPage.tsx').then(m => ({ default: memo(m.ReplayPage) })));
const CrowdSecPage = lazy(() => import('./operations/CrowdSecPage.tsx').then(m => ({ default: memo(m.CrowdSecPage) })));
const AuditLogPage = lazy(() => import('./settings/AuditLogPage.tsx').then(m => ({ default: memo(m.AuditLogPage) })));
const LogsPage = lazy(() => import('./operations/LogsPage.tsx').then(m => ({ default: memo(m.LogsPage) })));
const FeishuAlertsPage = lazy(() => import('./settings/FeishuAlertsPage.tsx').then(m => ({ default: memo(m.FeishuAlertsPage) })));
const SettingsPage = lazy(() => import('./settings/SettingsPage.tsx').then(m => ({ default: memo(m.SettingsPage) })));
const DailyReportPage = lazy(() => import('./daily-report/DailyReportPage.tsx').then(m => ({ default: memo(m.DailyReportPage) })));
const StatusPage = lazy(() => import('./operations/StatusPage.tsx').then(m => ({ default: memo(m.StatusPage) })));

function isStale(read: ResourceSnapshot<unknown>) {
  const old = read.receivedAt !== null && Date.now() - read.receivedAt > 2 * REFRESH_MS + READ_TIMEOUT_MS;
  return read.data !== null && (read.status === 'error' || read.status === 'offline' || read.status === 'paused'
    || (read.status === 'loading' && (read.error !== null || old)));
}

function samePlainFlags(a: Record<string, unknown>, b: Record<string, unknown>): boolean {
  const ka = Object.keys(a), kb = Object.keys(b);
  return ka.length === kb.length && ka.every(k => Object.hasOwn(b, k) && a[k] === b[k]);
}

function sameMonitorScopes(a: MonitorScopes | null, b: MonitorScopes | null): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  const ka = Object.keys(a) as (keyof MonitorScopes)[];
  const kb = Object.keys(b) as (keyof MonitorScopes)[];
  return ka.length === kb.length && ka.every(k => {
    const sa = a[k], sb = b[k];
    return Boolean(sa) === Boolean(sb) && sa?.enabled === sb?.enabled && sa?.revision === sb?.revision;
  });
}

export function sameShellView(a: ShellView, b: ShellView): boolean {
  return a.generation === b.generation
    && a.retired === b.retired
    && a.transport === b.transport
    && a.tickerTape === b.tickerTape
    && a.security === b.security
    && samePlainFlags(a.modules as Record<string, unknown>, b.modules as Record<string, unknown>)
    && sameMonitorScopes(a.monitor, b.monitor);
}

const ShellStatusBar = memo(function ShellStatusBar({
  state, serviceTone, serviceLabel, clockText, stale, status, errorMessage, failed, onRefresh, onExpired,
}: {
  state: ShellView | null;
  serviceTone: string;
  serviceLabel: string;
  clockText: string | null;
  stale: boolean;
  status: ResourceSnapshot<ShellView>['status'];
  errorMessage: string | null;
  failed: boolean;
  onRefresh: () => void;
  onExpired: () => void;
}) {
  return <>
    <details className={`connection-status service-status ${serviceTone}`} id="status">
      <summary aria-label={`交易服务状态：${serviceLabel}`}>
        <i className="service-dot" aria-hidden="true" />
        <span>{serviceLabel}</span>
        {state && clockText !== null ? <span className="service-clock">{clockText}</span> : null}
      </summary>
      <div className="connection-details">
        <strong>统一交易平台 · 交易服务</strong>
        {state ? <>
          <p>写者代次 {state.generation} · 传输 {state.transport}{state.retired ? '（已失去写入权，请重启服务）' : ''}</p>
          <p>{stale ? (status === 'paused' ? `页面在后台，已暂停刷新（停留在 ${clockText ?? '—'}）` : status === 'offline' ? `网络离线（停留在 ${clockText ?? '—'}）` : errorMessage ? `刷新失败：${errorMessage}（停留在 ${clockText ?? '—'}）` : `正在刷新，停留在 ${clockText ?? '—'}`) : `最近同步 ${clockText ?? '—'}`}</p>
        </> : <p>{failed ? `读取失败：${errorMessage ?? '网络离线'}` : '正在连接服务…'}</p>}
        <button type="button" className="host-open" onClick={onRefresh}>立即刷新</button>
      </div>
    </details>
    <HostStatusBadge onExpired={onExpired} />
    <ConnectionStatus onExpired={onExpired} />
    <button type="button" className="icon-button topbar-refresh" aria-label="刷新服务状态" title="刷新服务状态" onClick={onRefresh}><RefreshCw size={15} aria-hidden="true" /></button>
  </>;
});

const RETAINED_MODULES = [
  { key: 'varScreener', disabledMessage: '本服务没有开启 Var 标的筛选', invalidate: invalidateVarScreenerDisplay },
  { key: 'apyx', disabledMessage: '本服务未启用 Apyx 监控模块', invalidate: invalidateApyxDisplay },
  { key: 'optionsIv', disabledMessage: '本服务没有启用期权 IV 监控', invalidate: invalidateOptionsIvDisplay },
  { key: 'news', disabledMessage: '本服务没有开启 EQN 快讯', invalidate: invalidateNewsDisplay },
  { key: 'fundingbook', disabledMessage: '本服务没有资金费组合模块', invalidate: invalidateFundingBookDisplay },
  { key: 'fundingArb', disabledMessage: '本服务未启用跨所资金费套利监控模块', invalidate: invalidateFundingArbDisplay },
  { key: 'tokenRegime', disabledMessage: '本服务未启用币种阶段研判模块', invalidate: invalidateTokenRegimeDisplay },
  { key: 'onchainDiscount', disabledMessage: '本服务未启用链上折价与超发监控模块', invalidate: invalidateOnchainDiscountDisplay },
] as const;

const ALWAYS: readonly NavEntry[] = ['overview', 'native-accounts', 'chain-arb', 'status', 'logs', 'crowdsec', 'audit', 'feishu-alerts', 'settings'];

const STEP_UP_RENDER_ERROR = '二次校验弹窗渲染异常，请刷新页面后重试';

function DisabledModulePanel({ label }: { label: string }) {
  return (
    <StatePanel kind="empty" title={`${label}已关闭`} detail="该模块当前未启用，不会启动后台采集或接口读取。可在「设置 → 模块开关」中重新开启。">
      <a className="button primary" href="#/settings">前往模块开关</a>
    </StatePanel>
  );
}

/** 专用错误边界：绝不在顶层 <dialog> 背后渲染不可达降级 div，立即 failStepUp 结算并把错误交回原调用方。 */
class StepUpModalErrorBoundary extends Component<
  { promptId: number; onFailure: (promptId: number) => void; children: ReactNode },
  { failed: boolean }
> {
  state = { failed: false };
  static getDerivedStateFromError() { return { failed: true }; }
  componentDidCatch() {
    this.props.onFailure(this.props.promptId);
  }
  render() {
    return this.state.failed ? null : this.props.children;
  }
}

class KillSwitchErrorBoundary extends Component<
  { onClose: () => void; children: ReactNode },
  { failed: boolean }
> {
  state = { failed: false };
  static getDerivedStateFromError() { return { failed: true }; }
  componentDidCatch() { /* render recoverable fallback dialog below */ }
  render() {
    if (!this.state.failed) return this.props.children;
    return (
      <div className="callout error ks-boundary-fallback" role="alertdialog" aria-label="全局急停异常">
        <div className="callout-body">
          <strong>全局急停弹窗渲染异常</strong>
          <p>请立即重试打开急停弹窗或刷新页面重新载入；如遇紧急止损可直接刷新页面重试。</p>
        </div>
        <button type="button" className="button secondary" onClick={() => { this.setState({ failed: false }); }}>重试</button>
        <button type="button" className="button primary" onClick={() => location.reload()}>刷新页面</button>
        <button type="button" className="button secondary" onClick={this.props.onClose}>关闭</button>
      </div>
    );
  }
}

const StepUpModalHost = memo(function StepUpModalHost() {
  const [prompt, setPrompt] = useState<ActiveStepUpPrompt | null>(null);

  useEffect(() => attachStepUpHost(setPrompt), []);

  const handleBoundaryFailure = useCallback((failedPromptId: number) => {
    failStepUp(new StepUpUnavailableError(STEP_UP_RENDER_ERROR), failedPromptId);
  }, []);

  if (!prompt) return null;
  return <StepUpModalErrorBoundary key={prompt.id} promptId={prompt.id} onFailure={handleBoundaryFailure}>
    <StepUpModal prompt={prompt} />
  </StepUpModalErrorBoundary>;
});

export function App() {
  const route = useRoute();
  const [expired, setExpired] = useState(false);
  const [killSwitchOpen, setKillSwitchOpen] = useState(false);
  const onExpired = useCallback(() => setExpired(true), []);
  const openKillSwitch = useCallback(() => setKillSwitchOpen(true), []);
  const closeKillSwitch = useCallback(() => setKillSwitchOpen(false), []);
  const handleKillSwitchDone = useCallback(() => {
    invalidateOverviewDisplay(null, true);
  }, []);
  const lastShellRef = useRef<ShellView | null>(null);
  const parseShell = useCallback((raw: unknown): ShellView => {
    const next = raw as ShellView;
    const prev = lastShellRef.current;
    if (prev && sameShellView(prev, next)) return prev;
    lastShellRef.current = next;
    return next;
  }, []);
  const shell = useLiveResource<ShellView>('/api/shell', { intervalMs: REFRESH_MS, timeoutMs: READ_TIMEOUT_MS, parse: parseShell, onExpired });
  const { data: state, status, error, receivedAt, refresh } = shell;

  // Retained public quotes are valid only for the observed collector generation, including while another page is open.
  const lastMonitor = useRef<MonitorScopes | null | undefined>(undefined);
  const [appliedScopes, setAppliedScopes] = useState<MonitorScopes | null>(null);
  const observeMonitor = useCallback((next: MonitorScopes | null, failure: Error | null) => {
    const previous = lastMonitor.current;
    lastMonitor.current = next;
    let changed = (previous == null) !== (next == null);
    for (const market of shellMarkets) {
      const before = previous?.[market], after = next?.[market];
      if (before?.enabled === after?.enabled && before?.revision === after?.revision) continue;
      changed = true;
      if (market === 'perpetual') continue;
      if (!after?.enabled) invalidateMonitorDisplay(market, failure ?? new ApiError('行情监控已关闭或未配置', 423));
      else if (previous !== undefined && before?.revision !== after.revision) invalidateMonitorDisplay(market, null, true);
    }
    if (changed) setAppliedScopes(next);
    return previous !== undefined && changed;
  }, []);
  const lastRetainedModules = useRef<Partial<Record<typeof RETAINED_MODULES[number]['key'], { enabled: boolean; generation: number }>>>({});
  const lastOverviewGeneration = useRef<number | null>(null);
  useLayoutEffect(() => {
    if (status === 'ready' && state) {
      let reloadTicker = false;
      if (observeMonitor(state.monitor, null)) {
        void revalidateMonitorState();
        reloadTicker = true;
      }
      if (lastOverviewGeneration.current !== null && lastOverviewGeneration.current !== state.generation) {
        invalidateOverviewDisplay(null, true);
      }
      lastOverviewGeneration.current = state.generation;
      for (const mod of RETAINED_MODULES) {
        const enabled = Boolean(state.modules[mod.key]);
        const prev = lastRetainedModules.current[mod.key];
        if (!enabled) {
          if (prev?.enabled !== false) {
            mod.invalidate(new ApiError(mod.disabledMessage, 404));
            if (prev !== undefined && (mod.key === 'varScreener' || mod.key === 'optionsIv')) reloadTicker = true;
          }
        } else if (prev !== undefined && (prev.generation !== state.generation || prev.enabled === false)) {
          mod.invalidate(null, true);
          if (mod.key === 'varScreener' || mod.key === 'optionsIv') reloadTicker = true;
        }
        lastRetainedModules.current[mod.key] = { enabled, generation: state.generation };
      }
      if (reloadTicker) invalidateTickerTapeDisplay(null, true);
    } else if (readAccessDenied(error)) {
      observeMonitor(null, error);
      invalidateOverviewDisplay(error);
      lastOverviewGeneration.current = null;
      for (const mod of RETAINED_MODULES) mod.invalidate(error);
      invalidateTickerTapeDisplay(error);
      lastRetainedModules.current = {};
    }
  }, [state, status, error, observeMonitor]);
  const controlChanged = useCallback(async (market: string, control: MarketScope) => {
    const known = shellMarkets.find(item => item === market);
    const before = known && lastMonitor.current?.[known];
    if (known && before && (before.revision ?? 0) <= (control.revision ?? 0)) {
      if (observeMonitor({ ...lastMonitor.current, [known]: control }, null)) {
        invalidateTickerTapeDisplay(null, true);
      }
    }
    await Promise.all([revalidateMonitorState(), refresh()]);
  }, [observeMonitor, refresh]);

  const readToken = useLiveResource<ReadTokenView>(READ_TOKEN_PATH, { intervalMs: READ_TOKEN_REFRESH_MS, onExpired });
  const tokenNow = useCoarseNow(60_000, readToken.receivedAt);
  const tokenNotice = useMemo(() => navNotice(readToken.data, tokenNow), [readToken.data, tokenNow]);
  // Only with the Bybit options desk mounted: an IV-only service has no proposals and would answer 404.
  const optionsAi = useOptionsAiNotice(Boolean(state?.modules.options), onExpired);
  const optionsNotice = optionsAiNoticeText(optionsAi.data);
  const modules = state?.modules;
  const hasOtherMonitor = Boolean(state?.monitor && (['anthropic', 'oil', 'goldoil', 'hynix'] as const).some(m => state.monitor?.[m]));
  const hasMonitor = Boolean(state?.monitor && (hasOtherMonitor || modules?.news));
  const hasPerpetualMonitor = Boolean(state?.monitor?.perpetual);
  const available = useMemo(() => {
    const next = new Set<NavEntry>(ALWAYS);
    if (modules) {
      for (const entry of ['oil', 'options', 'asset', 'news', 'varlighter', 'mev', 'fundingbook'] as const) {
        if (modules[entry]) next.add(entry);
      }
      if (modules.optionsIv) next.add('options');
      if (modules.varScreener) next.add('var-screener');
      if (modules.tokenRegime) next.add('token-regime');
      if (modules.onchainDiscount) next.add('onchain-discount');
      if (modules.crossExKoru) next.add('crossex');
      if (modules.exdivArb) next.add('exdiv-arb');
      if (modules.apyx) next.add('apyx');
      if (modules.capYt) next.add('cap-yt');
      if (modules.fundingArb) next.add('funding-arb');
      if (modules.dailyReport !== false) next.add('daily-report');
      if (modules.analytics !== false) next.add('analytics');
      if (modules.replay !== false) next.add('replay');
      if (modules.oil) { next.add('hynix'); next.add('goldoil'); }
      if (modules.asset) next.add('positions');
      if (modules.nativeSpread || modules.oil || modules.varScreener || hasPerpetualMonitor) next.add('native-spread');
      if (hasMonitor) next.add('monitor');
      if (hasPerpetualMonitor) next.add('perpetual');
    }
    return next;
  }, [
    Boolean(modules), modules?.oil, modules?.options, modules?.asset, modules?.news, modules?.varlighter,
    modules?.mev, modules?.fundingbook, modules?.optionsIv, modules?.varScreener, modules?.tokenRegime, modules?.onchainDiscount,
    modules?.crossExKoru, modules?.exdivArb, modules?.apyx, modules?.capYt, modules?.fundingArb, modules?.nativeSpread,
    modules?.dailyReport, modules?.analytics, modules?.replay,
    hasPerpetualMonitor, hasMonitor,
  ]);
  const current = entryOf(route), crumb = breadcrumbOf(route);
  const [nativeTab, setNativeTab] = useState<NativeTab | null>({ draft: null, resumeHref: null });
  const crossEnabled = !expired && !readAccessDenied(error) && !state?.retired && available.has('crossex');
  const crossTab = useMemo(() => crossEnabled ? createCrossTab() : null,
    [crossEnabled, state?.generation, state?.transport]);
  const lastNativeScope = useRef<string | null>(null);
  useLayoutEffect(() => {
    if (expired || readAccessDenied(error) || state?.retired || (state && !available.has('native-spread'))) {
      setNativeTab(null);
    } else if (state) {
      // The first shell read can finish after the user has begun editing the ticket.
      const scope = JSON.stringify([state.generation, state.transport, state.modules.nativeSpread]);
      if (!nativeTab || (lastNativeScope.current !== null && lastNativeScope.current !== scope)) {
        setNativeTab({ draft: null, resumeHref: null });
      }
      lastNativeScope.current = scope;
    }
  }, [state, available, expired, error, nativeTab]);

  useEffect(() => { if (status === 'ready') setExpired(false); }, [status]);
  const changed = useCallback(() => { void refresh(); }, [refresh]);
  const stale = isStale(shell);
  const failed = status === 'error' || status === 'offline';
  const aster = ['daily-report', 'replay', 'status', 'logs', 'crowdsec', 'audit', 'feishu-alerts', 'settings', 'news', 'var-screener', 'token-regime', 'funding-arb', 'apyx', 'cap-yt', 'chain-arb', 'onchain-discount'].includes(route.page);
  const serviceTone = failed || state?.retired ? 'danger' : stale ? 'amber' : state ? 'mint' : '';
  const serviceLabel = status === 'offline' ? '网络离线' : status === 'error' ? '连接异常' : state?.retired ? '已失去写入权' : stale ? (status === 'paused' ? '已暂停' : '数据陈旧') : state ? '服务正常' : '连接中';

  // Never initialize the pending-command store of a deep link before shell identifies the login.
  const awaitingLogin = !tradeSessionReady() && ['mev', 'apyx', 'options', 'varlighter', 'exdiv-arb', 'oil', 'hynix', 'goldoil'].includes(route.page);
  function pageContent() {
    switch (route.page) {
      case 'overview': return <OverviewPage onExpired={onExpired} onOpenKillSwitch={openKillSwitch} />;
      case 'analytics': return state?.modules.analytics === false
        ? <DisabledModulePanel label="绩效归因" />
        : <AnalyticsPage onExpired={onExpired} />;
      case 'settings': return <SettingsPage onChanged={changed} onExpired={onExpired} />;
      case 'daily-report': return state?.modules.dailyReport === false
        ? <DisabledModulePanel label="AI 每日汇报" />
        : <DailyReportPage onExpired={onExpired} />;
      case 'replay': return state?.modules.replay === false
        ? <DisabledModulePanel label="历史回放" />
        : <ReplayPage onExpired={onExpired} />;
      case 'crowdsec': return <CrowdSecPage onExpired={onExpired} />;
      case 'audit': return <AuditLogPage onExpired={onExpired} />;
      case 'logs': return <LogsPage onExpired={onExpired} />;
      case 'feishu-alerts': return <FeishuAlertsPage onExpired={onExpired} />;
      case 'news': return state?.modules.news === false
        ? <DisabledModulePanel label="快讯" />
        : <NewsPage onExpired={onExpired} />;
      case 'var-screener': return state?.modules.varScreener === false
        ? <DisabledModulePanel label="Var 标的筛选" />
        : <VarScreenerPage hasNativeSpread={Boolean(state?.modules.nativeSpread)} onExpired={onExpired} />;
      case 'token-regime': return state?.modules.tokenRegime === false
        ? <DisabledModulePanel label="币种阶段研判" />
        : <TokenRegimePage tokenId={route.tokenId} onExpired={onExpired} />;
      case 'monitor': return <MonitorPage shell={shell} scopes={appliedScopes} onControlChanged={controlChanged} onExpired={onExpired} />;
      case 'perpetual': return <PerpetualPage shell={shell} scopes={appliedScopes} onControlChanged={controlChanged} onExpired={onExpired} />;
      case 'options': return <OptionsPage tab={route.tab} hasDesk={state ? state.modules.options : null} hasIv={state ? Boolean(state.modules.optionsIv) : null} onExpired={onExpired} />;
      case 'asset': return <AssetPage tab={route.tab} onExpired={onExpired} />;
      case 'positions': return <AssetPositions onExpired={onExpired} />;
      case 'varlighter': return <VarLighterPage tab={route.tab} enabled={state ? state.modules.varlighter : null} onExpired={onExpired} />;
      case 'native-spread':
      case 'crossex': {
        if (expired || readAccessDenied(error)) return <StatePanel kind="empty" title="请重新登录" />;
        if (!state && route.page === 'crossex') return <StatePanel kind="loading" title="正在核对 CrossEx 模块状态…" />;
        const native = !state || available.has('native-spread'), cross = available.has('crossex');
        if (!native && !cross) return <DisabledModulePanel label={route.page === 'crossex' ? 'CrossEx' : '原生跨所套利'} />;
        return <ArbitrageDesk key={JSON.stringify([route, !!state?.retired,
          route.page === 'crossex' ? [state?.generation, state?.transport, cross] : native])} route={route} native={native} cross={cross}
          hasPerpetualMonitor={hasPerpetualMonitor} hasVarScreener={Boolean(state?.modules.varScreener)}
          onExpired={onExpired} retired={Boolean(state?.retired)}
          nativeWritable={tradeSessionReady() && !!state?.modules.nativeSpread && !state.retired && !expired && !readAccessDenied(error)} />;
      }
      case 'exdiv-arb': return state?.modules.exdivArb === false
        ? <DisabledModulePanel label="除息套利" />
        : <ExDivArbPage tab={route.tab} onExpired={onExpired} />;
      case 'mev': return <MevPage tab={route.tab} onExpired={onExpired} />;
      case 'fundingbook': return <FundingBookPage tab={route.tab} onExpired={onExpired} />;
      case 'funding-arb': return state?.modules.fundingArb === false
        ? <DisabledModulePanel label="资金费套利" />
        : <FundingArbPage assetKey={route.assetKey} hasNativeSpread={Boolean(state?.modules.nativeSpread)} onExpired={onExpired} />;
      case 'native-accounts': return <NativeAccountsPage focusVenue={route.venue} onExpired={onExpired} />;
      case 'chain-arb': return <ChainArbPage shell={shell} onExpired={onExpired} />;
      case 'onchain-discount': return state?.modules.onchainDiscount === false
        ? <DisabledModulePanel label="链上折价与超发监控" />
        : <OnchainDiscountPage targetId={route.targetId} onExpired={onExpired} />;
      case 'apyx': return state?.modules.apyx === false
        ? <DisabledModulePanel label="Apyx 监控" />
        : <ApyxPage tab={route.tab} onExpired={onExpired} />;
      case 'cap-yt': return state?.modules.capYt === false
        ? <DisabledModulePanel label="Cap YT" />
        : <CapYtPage tab={route.tab} onExpired={onExpired} />;
      case 'hynix': return <HynixPage onExpired={onExpired} />;
      case 'goldoil': return <GoldOilPage onExpired={onExpired} />;
      case 'oil': return <OilPage onExpired={onExpired} />;
      case 'status': return <StatusPage onExpired={onExpired} />;
    }
  }

  const clockText = state && receivedAt !== null ? clock(receivedAt) : null;
  const errorMessage = error?.message ?? null;
  const statusBar = useMemo(() => (
    <ShellStatusBar
      state={state}
      serviceTone={serviceTone}
      serviceLabel={serviceLabel}
      clockText={clockText}
      stale={stale}
      status={status}
      errorMessage={errorMessage}
      failed={failed}
      onRefresh={changed}
      onExpired={onExpired}
    />
  ), [state, serviceTone, serviceLabel, clockText, stale, status, errorMessage, failed, changed, onExpired]);

  const tradingModeBar = useMemo(() => (
    <TradingModeTopbar enabled={Boolean(state?.security)} onExpired={onExpired} />
  ), [state?.security, onExpired]);

  return <NativeTabContext value={nativeTab}><CrossTabContext value={crossTab}>
    <TerminalShell route={route} available={available} tokenNotice={tokenNotice} optionsNotice={optionsNotice} tickerSupported={Boolean(state?.tickerTape)} onExpired={onExpired} onOpenKillSwitch={openKillSwitch} tradingModeBar={tradingModeBar} statusBar={statusBar}>
      <main className="app-content">
        <div className="app-content-inner">
          {expired ? <Callout tone="warning" action={{ label: '刷新页面', onClick: () => location.reload() }}>会话已失效，请刷新页面重新登录（或用数据目录 access-url 里的登录链接）。</Callout> : null}
          {error instanceof ApiError && error.status === 404 ? <Callout tone="warning" action={{ label: '刷新页面', onClick: () => location.reload() }}>服务版本已切换，请刷新以载入对应的页面。</Callout> : null}
          {state?.retired ? <Callout tone="error">当前进程已失去写入权，请重启服务以恢复写入。</Callout> : null}
          {failed && !state ? <Callout tone="error" action={{ label: '重试', onClick: changed }}>无法连接服务：{error?.message ?? '网络离线'}</Callout> : null}
          {stale && !shell.resuming && status !== 'paused' ? <Callout tone="warning" action={{ label: '刷新', onClick: changed }}>{status === 'offline' ? `网络离线（停留在 ${clock(receivedAt)}）` : error ? `刷新失败：${error.message}（停留在 ${clock(receivedAt)}）` : `正在刷新，下方仍是 ${clock(receivedAt)} 的结果`}</Callout> : null}
          {!expired && state && tradeSessionReady() && <><LegacyTradeReview /><TradeRequestsPanel /></>}
          {awaitingLogin ? expired || readAccessDenied(error) ? <StatePanel kind="empty" title="请重新登录" />
            : <StatePanel kind="loading" title={state ? '未收到登录标识，请刷新核对服务版本' : '正在核实交易登录…'} />
            : <LazyBoundary key={current} what={crumb.page}>
            <Suspense fallback={<StatePanel kind="loading" title="加载中…" />}>
              {aster ? <div className="aster-desk"><div className="aster-module">{pageContent()}</div></div> : pageContent()}
            </Suspense>
          </LazyBoundary>}
        </div>
      </main>
      <AppDialogHost />
      {killSwitchOpen ? (
        <KillSwitchErrorBoundary onClose={closeKillSwitch}>
          <KillSwitchDialog open={killSwitchOpen} onClose={closeKillSwitch} onCompleted={handleKillSwitchDone} onExpired={onExpired} />
        </KillSwitchErrorBoundary>
      ) : null}
      <StepUpModalHost />
    </TerminalShell>
  </CrossTabContext></NativeTabContext>;
}
