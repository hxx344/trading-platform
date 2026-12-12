import { Activity, ArrowLeftRight, BellRing, CalendarClock, Coins, Compass, Cpu, ChevronRight, Crosshair, FileText, FlaskConical, KeyRound, Landmark, Layers, Link2, Menu, Newspaper, PanelLeftClose, PanelLeftOpen, Percent, RefreshCw, Scale, ScrollText, Server, Settings2, ShieldCheck, Sigma, SlidersHorizontal, Wallet, Waves, Zap, type LucideIcon } from 'lucide-react';
import { lazy, memo, Suspense, useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { shellMarkets, type MarketScope, type MonitorScopes, type ShellView } from '../../src/shell-view.ts';
import { AppDialogHost } from './AppDialog.tsx';
import { LazyBoundary } from './LazyBoundary.tsx';
import { StatusPage as StatusPageView } from './StatusPage.tsx';
import { useRoute } from './route.ts';
import { UpdateStatus } from './UpdateStatus.tsx';
import { HostStatusBadge } from './HostStatusBadge.tsx';
import { ConnectionStatus } from './ConnectionStatus.tsx';
import { READ_TOKEN_PATH, READ_TOKEN_REFRESH_MS, navNotice, type ReadTokenView } from './read-token-form.ts';
import { Callout, StatePanel } from './StateViews.tsx';
import { clock } from './labels.ts';
import {
  invalidateApyxDisplay, invalidateFundingBookDisplay, invalidateMonitorDisplay, invalidateNewsDisplay,
  invalidateOptionsIvDisplay, invalidateTokenRegimeDisplay, invalidateVarScreenerDisplay, revalidateMonitorState, useLiveResource,
} from './use-live-resource.ts';
import { readAccessDenied, type ResourceSnapshot } from './live-resource.ts';
import { ApiError } from './api.ts';
import { TradeRequestsPanel } from './TradeRequestsPanel.tsx';
import { breadcrumbOf, entryOf, navEntries, workspaceGroups, type NavEntry } from './workspace-nav.ts';

const REFRESH_MS = 2_000;
const READ_TIMEOUT_MS = 10_000;
const SIDEBAR_KEY = 'tp:sidebar-collapsed:v1';

// The default page (#/, an empty hash and unknown addresses) is 运行状态 (route-parse.ts); it is in the entry bundle so
// its first status read is not held behind a chunk download, as the pair workspace was before the pairs were retired.
// The shell read below refreshes App every two seconds, and un-memoized pages with it. Trading desks
// rely on that 2s tick for live countdowns/previews; pure display/status/settings pages are memoized
// (their props stay stable, and any local time-dependent text uses server timestamps or its own timer).
const AssetPage = lazy(() => import('./AssetPage.tsx').then(m => ({ default: m.AssetPage })));
const AssetPositions = lazy(() => import('./AssetPositions.tsx').then(m => ({ default: memo(m.AssetPositions) })));
const MonitorPage = lazy(() => import('./MonitorPage.tsx').then(m => ({ default: m.MonitorPage })));
const NewsPage = lazy(() => import('./NewsPage.tsx').then(m => ({ default: memo(m.NewsPage) })));
const VarScreenerPage = lazy(() => import('./VarScreenerPage.tsx').then(m => ({ default: memo(m.VarScreenerPage) })));
const TokenRegimePage = lazy(() => import('./TokenRegimePage.tsx').then(m => ({ default: memo(m.TokenRegimePage) })));
const OilPage = lazy(() => import('./OilPage.tsx').then(m => ({ default: m.OilPage })));
const HynixPage = lazy(() => import('./HynixPage.tsx').then(m => ({ default: m.HynixPage })));
const GoldOilPage = lazy(() => import('./GoldOilPage.tsx').then(m => ({ default: m.GoldOilPage })));
const VarLighterPage = lazy(() => import('./varlighter/VarLighterPage.tsx').then(m => ({ default: memo(m.VarLighterPage) })));
const CexWickPage = lazy(() => import('./CexWickPage.tsx').then(m => ({ default: memo(m.CexWickPage) })));
const ExDivArbPage = lazy(() => import('./ExDivArbPage.tsx').then(m => ({ default: memo(m.ExDivArbPage) })));
const MevPage = lazy(() => import('./mev/MevPage.tsx').then(m => ({ default: memo(m.MevPage) })));
const FundingBookPage = lazy(() => import('./fundingbook/FundingBookPage.tsx').then(m => ({ default: memo(m.FundingBookPage) })));
const NativeSpreadPage = lazy(() => import('./NativeSpreadPage.tsx'));
const NativeAccountsPage = lazy(() => import('./NativeAccountsPage.tsx'));
const ChainArbPage = lazy(() => import('./ChainArbPage.tsx').then(m => ({ default: m.ChainArbPage })));
const ApyxPage = lazy(() => import('./ApyxPage.tsx').then(m => ({ default: memo(m.ApyxPage) })));
const CapYtPage = lazy(() => import('./CapYtPage.tsx').then(m => ({ default: memo(m.CapYtPage) })));
const OptionsPage = lazy(() => import('./OptionsPage.tsx').then(m => ({ default: m.OptionsPage })));
const XyzLabPage = lazy(() => import('./XyzLabPage.tsx').then(m => ({ default: memo(m.XyzLabPage) })));
const CrowdSecPage = lazy(() => import('./CrowdSecPage.tsx').then(m => ({ default: memo(m.CrowdSecPage) })));
const LogsPage = lazy(() => import('./LogsPage.tsx').then(m => ({ default: memo(m.LogsPage) })));
const FeishuAlertsPage = lazy(() => import('./FeishuAlertsPage.tsx').then(m => ({ default: memo(m.FeishuAlertsPage) })));
const SettingsPage = lazy(() => import('./SettingsPage.tsx').then(m => ({ default: memo(m.SettingsPage) })));
const DailyReportPage = lazy(() => import('./DailyReportPage.tsx').then(m => ({ default: memo(m.DailyReportPage) })));
const StatusPage = memo(StatusPageView);

function isStale(read: ResourceSnapshot<unknown>) {
  const old = read.receivedAt !== null && Date.now() - read.receivedAt > 2 * REFRESH_MS + READ_TIMEOUT_MS;
  return read.data !== null && (read.status === 'error' || read.status === 'offline' || read.status === 'paused'
    || (read.status === 'loading' && (read.error !== null || old)));
}

function readCollapsed(): boolean {
  try { return localStorage.getItem(SIDEBAR_KEY) === '1'; } catch { return false; }
}

const RETAINED_MODULES = [
  { key: 'varScreener', disabledMessage: '本服务没有开启 Var 标的筛选', invalidate: invalidateVarScreenerDisplay },
  { key: 'apyx', disabledMessage: '本服务未启用 Apyx 监控模块', invalidate: invalidateApyxDisplay },
  { key: 'optionsIv', disabledMessage: '本服务没有启用期权 IV 监控', invalidate: invalidateOptionsIvDisplay },
  { key: 'news', disabledMessage: '本服务没有开启 EQN 快讯', invalidate: invalidateNewsDisplay },
  { key: 'fundingbook', disabledMessage: '本服务没有资金费组合模块', invalidate: invalidateFundingBookDisplay },
  { key: 'tokenRegime', disabledMessage: '本服务未启用币种阶段研判模块', invalidate: invalidateTokenRegimeDisplay },
] as const;

const ALWAYS: readonly NavEntry[] = ['daily-report', 'native-accounts', 'chain-arb', 'xyz-lab', 'status', 'logs', 'crowdsec', 'feishu-alerts', 'settings'];
const ICONS: Record<NavEntry, LucideIcon> = { 'native-spread': ArrowLeftRight, 'native-accounts': KeyRound, asset: Wallet, positions: Layers, 'daily-report': FileText, monitor: Activity, news: Newspaper, 'var-screener': SlidersHorizontal, 'token-regime': Compass, oil: ArrowLeftRight, hynix: Cpu, goldoil: Scale, varlighter: Waves, 'cex-wick': Crosshair, 'exdiv-arb': CalendarClock, fundingbook: Percent, options: Sigma, mev: Zap, 'chain-arb': Link2, apyx: Landmark, 'cap-yt': Coins, 'xyz-lab': FlaskConical, 'feishu-alerts': BellRing, status: Server, logs: ScrollText, crowdsec: ShieldCheck, settings: Settings2 };
/** Below this width the side navigation is a drawer (the workbench's 760px breakpoint, shell.css). */
const DRAWER_QUERY = '(max-width: 760px)';

function Brand() { return <div className="brand"><span className="brand-mark" aria-hidden="true"><i /><i /><i /><i /></span><span>统一交易平台<small>交易服务</small></span></div>; }

export function App() {
  const route = useRoute();
  const [expired, setExpired] = useState(false);
  const [sidebarCollapsed, setSidebarCollapsed] = useState(readCollapsed);
  const onExpired = useCallback(() => setExpired(true), []);
  const shell = useLiveResource<ShellView>('/api/shell', { intervalMs: REFRESH_MS, timeoutMs: READ_TIMEOUT_MS, onExpired });
  const { data: state, status, error, receivedAt, refresh } = shell;

  const toggleSidebar = () => {
    setSidebarCollapsed(prev => {
      const next = !prev;
      try { localStorage.setItem(SIDEBAR_KEY, next ? '1' : '0'); } catch { /* ignore storage quota */ }
      return next;
    });
  };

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
  useLayoutEffect(() => {
    if (status === 'ready' && state) {
      if (observeMonitor(state.monitor, null)) void revalidateMonitorState();
    } else if (readAccessDenied(error)) observeMonitor(null, error);
  }, [state, status, error, observeMonitor]);
  const lastRetainedModules = useRef<Partial<Record<typeof RETAINED_MODULES[number]['key'], { enabled: boolean; generation: number }>>>({});
  useLayoutEffect(() => {
    if (status === 'ready' && state) {
      for (const mod of RETAINED_MODULES) {
        const enabled = Boolean(state.modules[mod.key]);
        const prev = lastRetainedModules.current[mod.key];
        if (!enabled) {
          if (prev?.enabled !== false) mod.invalidate(new ApiError(mod.disabledMessage, 404));
        } else if (prev !== undefined && prev.generation !== state.generation) {
          mod.invalidate(null, true);
        }
        lastRetainedModules.current[mod.key] = { enabled, generation: state.generation };
      }
    } else if (readAccessDenied(error)) {
      for (const mod of RETAINED_MODULES) mod.invalidate(error);
      lastRetainedModules.current = {};
    }
  }, [state, status, error]);
  const controlChanged = useCallback(async (market: string, control: MarketScope) => {
    const known = shellMarkets.find(item => item === market);
    const before = known && lastMonitor.current?.[known];
    if (known && before && (before.revision ?? 0) <= (control.revision ?? 0)) {
      observeMonitor({ ...lastMonitor.current, [known]: control }, null);
    }
    await Promise.all([revalidateMonitorState(), refresh()]);
  }, [observeMonitor, refresh]);

  const readToken = useLiveResource<ReadTokenView>(READ_TOKEN_PATH, { intervalMs: READ_TOKEN_REFRESH_MS, onExpired });
  const tokenNotice = navNotice(readToken.data, Date.now());
  const available = new Set<NavEntry>(ALWAYS);
  if (state) {
    for (const entry of ['oil', 'options', 'asset', 'news', 'varlighter', 'mev', 'fundingbook'] as const) {
      if (state.modules[entry]) available.add(entry);
    }
    if (state.modules.optionsIv) available.add('options');
    if (state.modules.varScreener) available.add('var-screener');
    if (state.modules.tokenRegime) available.add('token-regime');
    if (state.modules.cexWick) available.add('cex-wick');
    if (state.modules.exdivArb) available.add('exdiv-arb');
    if (state.modules.apyx) available.add('apyx');
    if (state.modules.capYt) available.add('cap-yt');
    if (state.modules.oil) { available.add('hynix'); available.add('goldoil'); }
    if (state.modules.asset) available.add('positions');
    if (state.modules.nativeSpread || state.modules.oil || state.modules.varScreener || state.monitor?.perpetual) available.add('native-spread');
    if (state.monitor !== null) available.add('monitor');
  }
  const current = entryOf(route), crumb = breadcrumbOf(route);

  const [menuOpen, setMenuOpen] = useState(false);
  const menuButton = useRef<HTMLButtonElement>(null);
  const sidebar = useRef<HTMLElement>(null);
  const closeMenu = useCallback(() => { setMenuOpen(false); menuButton.current?.focus(); }, []);
  useEffect(() => {
    if (!menuOpen) return;
    const focusable = () => Array.from(sidebar.current?.querySelectorAll<HTMLElement>('a[href], button:not(:disabled)') ?? [])
      .filter(el => el.getClientRects().length > 0 && getComputedStyle(el).visibility !== 'hidden');
    focusable()[0]?.focus();
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') closeMenu();
      if (event.key === 'Tab') {
        const items = focusable();
        if (event.shiftKey && document.activeElement === items[0]) { event.preventDefault(); items.at(-1)?.focus(); }
        else if (!event.shiftKey && document.activeElement === items.at(-1)) { event.preventDefault(); items[0]?.focus(); }
      }
    };
    const drawer = matchMedia(DRAWER_QUERY);
    const onWidth = () => { if (!drawer.matches) setMenuOpen(false); };
    document.addEventListener('keydown', onKey);
    drawer.addEventListener('change', onWidth);
    return () => { document.removeEventListener('keydown', onKey); drawer.removeEventListener('change', onWidth); };
  }, [menuOpen, closeMenu]);

  useEffect(() => { if (status === 'ready') setExpired(false); }, [status]);
  const changed = useCallback(() => { void refresh(); }, [refresh]);
  const stale = isStale(shell);
  const failed = status === 'error' || status === 'offline';
  const aster = ['daily-report', 'xyz-lab', 'status', 'logs', 'crowdsec', 'feishu-alerts', 'settings', 'news', 'var-screener', 'token-regime', 'apyx', 'cap-yt'].includes(route.page);
  const serviceTone = failed || state?.retired ? 'danger' : stale ? 'amber' : state ? 'mint' : '';
  const serviceLabel = status === 'offline' ? '网络离线' : status === 'error' ? '连接异常' : state?.retired ? '已失去写入权' : stale ? (status === 'paused' ? '已暂停' : '数据陈旧') : state ? '服务正常' : '连接中';

  function pageContent() {
    switch (route.page) {
      case 'settings': return <SettingsPage onChanged={changed} onExpired={onExpired} />;
      case 'daily-report': return <DailyReportPage onExpired={onExpired} />;
      case 'xyz-lab': return <XyzLabPage onExpired={onExpired} />;
      case 'crowdsec': return <CrowdSecPage onExpired={onExpired} />;
      case 'logs': return <LogsPage onExpired={onExpired} />;
      case 'feishu-alerts': return <FeishuAlertsPage onExpired={onExpired} />;
      case 'news': return <NewsPage onExpired={onExpired} />;
      case 'var-screener': return <VarScreenerPage hasNativeSpread={Boolean(state?.modules.nativeSpread)} onExpired={onExpired} />;
      case 'token-regime': return <TokenRegimePage tokenId={route.tokenId} onExpired={onExpired} />;
      case 'monitor': return <MonitorPage shell={shell} scopes={appliedScopes} onControlChanged={controlChanged} onExpired={onExpired} />;
      case 'options': return <OptionsPage tab={route.tab} hasDesk={state ? state.modules.options : null} hasIv={state ? Boolean(state.modules.optionsIv) : null} onExpired={onExpired} />;
      case 'asset': return <AssetPage onExpired={onExpired} />;
      case 'positions': return <AssetPositions onExpired={onExpired} />;
      case 'varlighter': return <VarLighterPage tab={route.tab} onExpired={onExpired} />;
      case 'cex-wick': return <CexWickPage tab={route.tab} onExpired={onExpired} />;
      case 'exdiv-arb': return <ExDivArbPage tab={route.tab} onExpired={onExpired} />;
      case 'mev': return <MevPage tab={route.tab} onExpired={onExpired} />;
      case 'fundingbook': return <FundingBookPage tab={route.tab} onExpired={onExpired} />;
      case 'native-spread': return <NativeSpreadPage key={JSON.stringify(route.pair)} pair={route.pair} hasVarScreener={Boolean(state?.modules.varScreener)} onExpired={onExpired} />;
      case 'native-accounts': return <NativeAccountsPage focusVenue={route.venue} onExpired={onExpired} />;
      case 'chain-arb': return <ChainArbPage shell={shell} onExpired={onExpired} />;
      case 'apyx': return <ApyxPage tab={route.tab} onExpired={onExpired} />;
      case 'cap-yt': return <CapYtPage onExpired={onExpired} />;
      case 'hynix': return <HynixPage onExpired={onExpired} />;
      case 'goldoil': return <GoldOilPage onExpired={onExpired} />;
      case 'oil': return <OilPage onExpired={onExpired} />;
      case 'status': return <StatusPage onExpired={onExpired} />;
    }
  }

  return <div className={`app-shell${sidebarCollapsed ? ' sidebar-collapsed' : ''}`}>
    {menuOpen ? <button type="button" className="nav-backdrop" aria-label="关闭导航" onClick={closeMenu} /> : null}
    <aside ref={sidebar} className={`sidebar ${menuOpen ? 'open' : ''}`}>
      <div className="sidebar-head">
        <Brand />
        <button type="button" className="sidebar-toggle" aria-label={sidebarCollapsed ? '展开侧栏' : '收起侧栏'} aria-pressed={sidebarCollapsed} title={sidebarCollapsed ? '展开侧栏' : '收起侧栏'} onClick={toggleSidebar}>
          {sidebarCollapsed ? <PanelLeftOpen size={16} aria-hidden="true" /> : <PanelLeftClose size={16} aria-hidden="true" />}
        </button>
      </div>
      <div className="sidebar-update">
        <UpdateStatus onExpired={onExpired} onOpen={menuOpen ? closeMenu : undefined} />
      </div>
      <nav aria-label="主导航">
        {workspaceGroups(available).map(group => <div className="nav-group" role="group" aria-label={group.label} key={group.id}>
          <div className="nav-label" aria-hidden="true">{group.label}</div>
          {group.entries.map(entry => {
            const Icon = ICONS[entry], active = entry === current;
            const tip = entry === 'settings' && tokenNotice ? `${navEntries[entry].text}（${tokenNotice}）` : navEntries[entry].text;
            return <a key={entry} href={navEntries[entry].href} title={tip} className={`nav-item ${active ? 'active' : ''}`} aria-current={active ? 'page' : undefined} onClick={menuOpen ? closeMenu : undefined}>
              <Icon size={17} aria-hidden="true" />
              <span className="nav-text">{navEntries[entry].text}{entry === 'settings' && tokenNotice ? <small className="nav-notice" data-read-token-nav>{tokenNotice}</small> : null}</span>
              {sidebarCollapsed && entry === 'settings' && tokenNotice ? <span className="nav-dot" aria-hidden="true" /> : null}
            </a>;
          })}
        </div>)}
      </nav>
    </aside>
    <div className="workspace">
      <header className="topbar">
        <div className="breadcrumb">
          <button ref={menuButton} type="button" className="icon-button mobile-menu" aria-label="打开导航" aria-expanded={menuOpen} onClick={() => setMenuOpen(true)}><Menu size={20} aria-hidden="true" /></button>
          <span>{crumb.workspace}</span><ChevronRight size={13} aria-hidden="true" /><strong>{crumb.page}</strong>
        </div>
        <div className="topbar-right">
          <details className={`connection-status service-status ${serviceTone}`} id="status">
            <summary aria-label={`交易服务状态：${serviceLabel}`}>
              <i className="service-dot" aria-hidden="true" />
              <span>{serviceLabel}</span>
              {state && receivedAt !== null ? <span className="service-clock">{clock(receivedAt)}</span> : null}
            </summary>
            <div className="connection-details">
              <strong>统一交易平台 · 交易服务</strong>
              {state ? <>
                <p>写者代次 {state.generation} · 传输 {state.transport}{state.retired ? '（已失去写入权，请重启服务）' : ''}</p>
                <p>{stale ? (status === 'paused' ? `页面在后台，已暂停刷新（停留在 ${clock(receivedAt)}）` : status === 'offline' ? `网络离线（停留在 ${clock(receivedAt)}）` : error ? `刷新失败：${error.message}（停留在 ${clock(receivedAt)}）` : `正在刷新，停留在 ${clock(receivedAt)}`) : `最近同步 ${clock(receivedAt)}`}</p>
              </> : <p>{failed ? `读取失败：${error?.message ?? '网络离线'}` : '正在连接服务…'}</p>}
              <button type="button" className="host-open" onClick={changed}>立即刷新</button>
            </div>
          </details>
          <HostStatusBadge onExpired={onExpired} />
          <ConnectionStatus onExpired={onExpired} />
          <button type="button" className="icon-button topbar-refresh" aria-label="刷新服务状态" title="刷新服务状态" onClick={changed}><RefreshCw size={15} aria-hidden="true" /></button>
        </div>
      </header>
      <main className="app-content">
        <div className="app-content-inner">
          {expired ? <Callout tone="warning" action={{ label: '刷新页面', onClick: () => location.reload() }}>会话已失效，请刷新页面重新登录（或用数据目录 access-url 里的登录链接）。</Callout> : null}
          {error instanceof ApiError && error.status === 404 ? <Callout tone="warning" action={{ label: '刷新页面', onClick: () => location.reload() }}>服务版本已切换，请刷新以载入对应的页面。</Callout> : null}
          {state?.retired ? <Callout tone="error">当前进程已失去写入权，请重启服务以恢复写入。</Callout> : null}
          {failed && !state ? <Callout tone="error" action={{ label: '重试', onClick: changed }}>无法连接服务：{error?.message ?? '网络离线'}</Callout> : null}
          {stale && status !== 'paused' ? <Callout tone="warning" action={{ label: '刷新', onClick: changed }}>{status === 'offline' ? `网络离线（停留在 ${clock(receivedAt)}）` : error ? `刷新失败：${error.message}（停留在 ${clock(receivedAt)}）` : `正在刷新，下方仍是 ${clock(receivedAt)} 的结果`}</Callout> : null}
          {!expired && <TradeRequestsPanel />}
          <LazyBoundary key={current} what={crumb.page}>
            <Suspense fallback={<StatePanel kind="loading" title="加载中…" />}>
              {aster ? <div className="aster-desk"><div className="aster-module">{pageContent()}</div></div> : pageContent()}
            </Suspense>
          </LazyBoundary>
        </div>
      </main>
    </div>
    <AppDialogHost />
  </div>;
}
