import {
  Activity, ArrowLeftRight, BarChart3, BellRing, CalendarClock, ChevronRight, Coins, Compass, Cpu, FileText,
  FlaskConical, Gauge, History, KeyRound, Landmark, Layers, LayoutGrid, Link2, Lock, Menu, Newspaper, OctagonAlert,
  PanelLeftClose, PanelLeftOpen, Percent, Plus, Scale, ScrollText, Search, Server, Settings2, ShieldCheck, Sigma,
  SlidersHorizontal, TrendingUp, Wallet, Waves, X, Zap, type LucideIcon,
} from 'lucide-react';
import { memo, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { NativeTabContext } from './native-spread/native-tab-draft.ts';
import type { Route } from './route.ts';
import { CommandPalette } from './CommandPalette.tsx';
import { UpdateStatus } from './operations/UpdateStatus.tsx';
import { TickerTape } from './TickerTape.tsx';
import { CrossTabContext } from './arbitrage/cross-tab.ts';
import { entryOf, navEntries, tabPage, tabHref, workspaceGroups, workspaceLabels, type NavEntry, type WorkspaceId } from './workspace-nav.ts';

const ICONS: Record<NavEntry, LucideIcon> = { overview: Gauge, analytics: BarChart3, 'native-spread': ArrowLeftRight, crossex: ArrowLeftRight, 'native-accounts': KeyRound, asset: Wallet, positions: Layers, 'daily-report': FileText, monitor: Activity, perpetual: TrendingUp, news: Newspaper, 'var-screener': SlidersHorizontal, 'token-regime': Compass, oil: ArrowLeftRight, hynix: Cpu, goldoil: Scale, varlighter: Waves, 'exdiv-arb': CalendarClock, fundingbook: Percent, 'funding-arb': Scale, options: Sigma, mev: Zap, 'chain-arb': Link2, 'onchain-discount': OctagonAlert, apyx: Landmark, 'cap-yt': Coins, replay: History, 'feishu-alerts': BellRing, status: Server, logs: ScrollText, crowdsec: ShieldCheck, audit: Lock, settings: Settings2 };

const RAIL: Record<WorkspaceId, [string, LucideIcon]> = {
  overview: ['总览', Gauge], market: ['行情', Activity], trading: ['交易', ArrowLeftRight],
  strategy: ['策略', SlidersHorizontal], options: ['期权', Sigma], onchain: ['链上', Link2],
  research: ['研究室', FlaskConical], system: ['系统', Settings2],
};
const SIDEBAR_KEY = 'tp:sidebar-collapsed:v1';
const TICKER_COLLAPSED_KEY = 'tp:ticker-tape-collapsed:v1';
const MOBILE = '(max-width: 760px)';
function compactByDefault() {
  try { return localStorage.getItem(SIDEBAR_KEY) !== '0'; } catch { return true; }
}
function tickerCollapsedByDefault() {
  try { return localStorage.getItem(TICKER_COLLAPSED_KEY) === '1'; } catch { return false; }
}

type DockProps = { route: Route; available: ReadonlySet<NavEntry> };
type PageTab = { page: NavEntry; href: string };

/** One shortcut per module, including the last visited subroute. Never render inactive desks. */
const OpenPages = memo(function OpenPages({ route, available }: DockProps) {
  const nativeTab = useContext(NativeTabContext);
  const crossTab = useContext(CrossTabContext);
  const page = entryOf(route);
  const href = tabHref(route);
  const [tabs, setTabs] = useState<PageTab[]>(() => [{ page, href }]);
  const active = useRef<HTMLAnchorElement>(null);
  const refocus = useRef(false);
  useLayoutEffect(() => {
    setTabs(prev => {
      const index = prev.findIndex(tab => tab.page === page);
      if (index === -1) return [...prev, { page, href }];
      if (prev[index]!.href === href) return prev;
      return prev.map(tab => tab.page === page ? { page, href } : tab);
    });
  }, [page, href]);
  const visible = tabs.flatMap(tab => {
    if (tab.page === page) return [tab];
    if (tab.page !== 'native-spread') return available.has(tab.page) ? [tab] : [];
    const target = tab.href.startsWith('#/crossex') ? 'crossex' : 'native-spread';
    if (available.has(target)) return [tab];
    const fallback = target === 'crossex' ? 'native-spread' : 'crossex';
    return available.has(fallback) ? [{ page: tab.page, href: navEntries[fallback].href }] : [];
  });
  const order = visible.map(tab => tab.page).join(',');
  useLayoutEffect(() => {
    const link = active.current;
    if (!link) return;
    if (refocus.current) link.focus({ preventScroll: true });
    refocus.current = false;
    // Scroll only the tab strip. scrollIntoView would also move the page on a refresh.
    const item = link.parentElement!, strip = item.parentElement!;
    const bounds = item.getBoundingClientRect(), viewport = strip.getBoundingClientRect();
    if (bounds.right > viewport.right) strip.scrollLeft += bounds.right - viewport.right;
    else if (bounds.left < viewport.left) strip.scrollLeft -= viewport.left - bounds.left;
  }, [page, order]);
  function resume(tab: PageTab) {
    if (nativeTab) nativeTab.resumeHref = tab.href.startsWith('#/native-spread') ? tab.href : null;
    if (crossTab) crossTab.resumeHref = tab.href.startsWith('#/crossex') ? tab.href : null;
  }
  function close(tab: PageTab, index: number) {
    const next = visible[index + 1] ?? visible[index - 1];
    if (!next) return;
    refocus.current = true;
    setTabs(prev => prev.filter(item => item.page !== tab.page));
    if (tab.page === 'native-spread') {
      if (nativeTab) { nativeTab.draft = null; nativeTab.resumeHref = null; }
      crossTab?.clear();
    }
    if (tab.page === page) { resume(next); location.hash = next.href; }
  }
  return <nav className="open-pages" aria-label="已打开的页面">
    {visible.map((tab, index) => {
      const Icon = ICONS[tab.page], selected = page === tab.page, title = navEntries[tab.page].text;
      return <div className={selected ? 'page-tab selected' : 'page-tab'} key={tab.page}
        onMouseDown={visible.length > 1 ? e => { if (e.button === 1) e.preventDefault(); } : undefined}
        onAuxClick={visible.length > 1 ? e => { if (e.button === 1) { e.preventDefault(); close(tab, index); } } : undefined}>
        <a href={tab.href} ref={selected ? active : null} aria-current={selected ? 'page' : undefined}
          onClick={event => {
            if (!selected && event.button === 0 && !event.ctrlKey && !event.metaKey && !event.shiftKey && !event.altKey) resume(tab);
          }}
          title={workspaceLabels[navEntries[tab.page].workspace] + ' / ' + title}>
          <Icon size={16} aria-hidden="true" />{title}
        </a>
        {visible.length > 1 && <button type="button" aria-label={'关闭标签 ' + title} onClick={() => close(tab, index)}><X size={14} aria-hidden="true" /></button>}
      </div>;
    })}
  </nav>;
});

type Props = DockProps & {
  onExpired: () => void; tokenNotice: string | null;
  /** A pending AI proposal that differs from the options holdings (GET /api/options/ai/notice), or null. */
  optionsNotice?: string | null;
  tickerSupported?: boolean;
  onOpenKillSwitch?: () => void;
  tradingModeBar?: ReactNode;
  statusBar: ReactNode; children: ReactNode;
};
type MenuSection = WorkspaceId | 'all';

const TerminalSidebar = memo(function TerminalSidebar({
  groups, route, compact, activeSection, tokenNotice, optionsNotice, onExpired,
  toggleSidebar, closeMenu, show, setMenu,
}: {
  groups: ReturnType<typeof workspaceGroups>; route: Route; compact: boolean; activeSection: MenuSection | null;
  tokenNotice: string | null; optionsNotice: string | null; onExpired: () => void;
  toggleSidebar: () => void; closeMenu: () => void; show: (section: MenuSection, trigger: HTMLElement) => void;
  setMenu: (section: MenuSection | null) => void;
}) {
  const sidebar = useRef<HTMLElement>(null);
  const current = navEntries[route.page];
  useEffect(() => {
    if (!activeSection) return;
    const drawer = matchMedia(MOBILE);
    const panel = drawer.matches ? sidebar.current : sidebar.current?.querySelector('.module-drawer');
    const controls = () => Array.from(panel?.querySelectorAll<HTMLElement>('a[href],button:not(:disabled)') ?? [])
      .filter(item => item.getClientRects().length > 0 && getComputedStyle(item).visibility !== 'hidden');
    const items = controls();
    (items.find(el => el.getAttribute('aria-current') === 'page') ?? items[0])?.focus({ preventScroll: false });
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') { event.preventDefault(); closeMenu(); }
      if (event.key === 'Tab') {
        const list = controls();
        if (event.shiftKey && document.activeElement === list[0]) { event.preventDefault(); list.at(-1)?.focus(); }
        else if (!event.shiftKey && document.activeElement === list.at(-1)) { event.preventDefault(); list[0]?.focus(); }
      }
    };
    document.addEventListener('keydown', onKey);
    drawer.addEventListener('change', closeMenu);
    window.addEventListener('hashchange', closeMenu);
    return () => {
      document.removeEventListener('keydown', onKey);
      drawer.removeEventListener('change', closeMenu);
      window.removeEventListener('hashchange', closeMenu);
    };
  }, [activeSection, closeMenu]);
  return <aside ref={sidebar} className={`sidebar${activeSection ? ' open' : ''}`}>
    <div className="sidebar-head">
      <button type="button" className="sidebar-toggle" aria-label={compact ? '展开侧栏' : '收起侧栏'} title={compact ? '展开侧栏' : '收起侧栏'} onClick={toggleSidebar}>
        <BrandMark />{compact ? <PanelLeftOpen size={18} /> : <PanelLeftClose size={18} />}
      </button>
      <strong>统一交易平台</strong>
      <button className="close-drawer" type="button" onClick={closeMenu} aria-label="收起导航"><X size={20} /></button>
    </div>
    <div className="workspace-rail" role="navigation" aria-label="工作区">
      {groups.map(group => {
        const [sectionName, SectionIcon] = RAIL[group.id];
        const single = group.entries.length === 1 ? group.entries[0] : null;
        const Icon = single ? ICONS[single] : SectionIcon;
        const label = single === 'daily-report' ? '日报' : single === 'perpetual' ? '价差' : single === 'news' ? '快讯'
          : single === 'var-screener' ? '筛选' : single === 'token-regime' ? '研判' : sectionName;
        const dotNotice = group.id === 'system' ? tokenNotice : group.id === 'options' ? optionsNotice : null;
        const contents = <><Icon size={21} aria-hidden="true" />{label}{dotNotice && <span className="nav-dot" data-nav-dot={group.id} role="img" aria-label={dotNotice} />}</>;
        const hint = dotNotice ? ' · ' + dotNotice : '';
        const cls = current.workspace === group.id ? 'rail-item active' : 'rail-item';
        return single ? <a key={group.id} className={cls} href={navEntries[single].href} title={navEntries[single].text + hint}
          aria-label={navEntries[single].text + hint} aria-current={entryOf(route) === tabPage(single) ? 'page' : undefined} onClick={closeMenu}>{contents}</a>
          : <button type="button" className={cls} key={group.id} title={group.label + hint} aria-label={group.label + hint} aria-expanded={activeSection === group.id}
            aria-controls="module-list" onClick={e => show(group.id, e.currentTarget)}>{contents}</button>;
      })}
    </div>
    <div className="module-drawer" id="module-list">
      {activeSection && <div className="drawer-heading">
        <strong>{activeSection === 'all' ? '全部模块' : workspaceLabels[activeSection]}</strong>
        <button type="button" onClick={closeMenu} aria-label="收起模块列表"><X size={16} /></button>
      </div>}
      <nav aria-label="主导航">
        {groups.filter(group => !activeSection || activeSection === 'all' || activeSection === group.id).map(group =>
          <div className="nav-group" role="group" aria-label={group.label} key={group.id}>
            <div className="nav-label" aria-hidden="true">{group.label}</div>
            {group.entries.map(entry => {
              const Icon = ICONS[entry], active = tabPage(entry) === entryOf(route);
              const notice = entry === 'settings' ? tokenNotice : entry === 'options' ? optionsNotice : null;
              return <a key={entry} href={navEntries[entry].href} title={navEntries[entry].text} className={`nav-item${active ? ' active' : ''}`}
                aria-current={active ? 'page' : undefined} onClick={activeSection ? closeMenu : undefined}>
                <Icon size={16} aria-hidden="true" />
                <span className="nav-text">{navEntries[entry].text}{notice && <small className="nav-notice" {...(entry === 'settings' ? { 'data-read-token-nav': true } : { 'data-options-ai-nav': true })}>{notice}</small>}</span>
              </a>;
            })}
          </div>)}
      </nav>
      {activeSection && activeSection !== 'all' && <button type="button" className="all-modules" onClick={() => setMenu('all')}>
        <LayoutGrid size={16} />全部模块<ChevronRight size={15} />
      </button>}
    </div>
    <div className="sidebar-update"><UpdateStatus onExpired={onExpired} onOpen={activeSection ? closeMenu : undefined} /></div>
  </aside>;
});

const TerminalMobileQuick = memo(function TerminalMobileQuick({
  route, available, activeSection, tokenNotice, optionsNotice, onOpenKillSwitch, show,
}: {
  route: Route; available: ReadonlySet<NavEntry>; activeSection: MenuSection | null;
  tokenNotice: string | null; optionsNotice: string | null;
  onOpenKillSwitch?: () => void;
  show: (section: MenuSection, trigger: HTMLElement) => void;
}) {
  const current = navEntries[route.page];
  const shortLink = (page: NavEntry, name: string) => {
    if (!available.has(page)) return null;
    const Icon = ICONS[page];
    return <a href={navEntries[page].href} aria-current={route.page === page ? 'page' : undefined}><Icon size={20} aria-hidden="true" />{name}</a>;
  };
  return <nav className="mobile-quick" aria-label="快捷导航">
    {shortLink('overview', '总览')}
    {shortLink('asset', '资产')}
    {shortLink('monitor', '行情') ?? shortLink('perpetual', '价差')}
    <button type="button" aria-expanded={activeSection === 'trading'} className={current.workspace === 'trading' ? 'active' : ''} onClick={e => show('trading', e.currentTarget)}><ArrowLeftRight size={20} />交易</button>
    {onOpenKillSwitch && <button type="button" className="mobile-kill-switch" data-kill-switch-trigger="mobile" aria-label="全局急停" onClick={onOpenKillSwitch}><OctagonAlert size={19} aria-hidden="true" />急停</button>}
    <button type="button" aria-expanded={activeSection === 'all'} onClick={e => show('all', e.currentTarget)}><LayoutGrid size={19} aria-hidden="true" />更多{(tokenNotice || optionsNotice) && <span className="nav-dot" role="img" aria-label={[tokenNotice, optionsNotice].filter(Boolean).join(' · ') || '有待处理提示'} />}</button>
  </nav>;
});

const TerminalTopbar = memo(function TerminalTopbar({
  route, available, compact, activeSection, paletteOpen, tickerSupported, tickerCollapsed, tickerUnavailable,
  onOpenKillSwitch, tradingModeBar, statusBar, show, openPalette, expandTicker,
}: {
  route: Route;
  available: ReadonlySet<NavEntry>;
  compact: boolean;
  activeSection: MenuSection | null;
  paletteOpen: boolean;
  tickerSupported: boolean;
  tickerCollapsed: boolean;
  tickerUnavailable: boolean;
  onOpenKillSwitch?: () => void;
  tradingModeBar?: ReactNode;
  statusBar: ReactNode;
  show: (section: MenuSection, trigger: HTMLElement) => void;
  openPalette: () => void;
  expandTicker: () => void;
}) {
  const current = navEntries[route.page];
  return <header className="topbar">
    <div className="breadcrumb">
      <button type="button" className="icon-button mobile-menu" aria-label="打开导航" aria-expanded={Boolean(activeSection)} onClick={e => show('all', e.currentTarget)}>
        <Menu size={20} aria-hidden="true" />
      </button>
      <strong>{current.text}</strong>
    </div>
    <strong className="terminal-name">统一交易平台</strong>
    <OpenPages route={route} available={available} />
    {compact && <button type="button" aria-label="打开全部模块" title="打开全部模块" className="icon-button module-launcher"
      aria-expanded={activeSection === 'all'} onClick={e => show('all', e.currentTarget)}><Plus size={18} /></button>}
    <button
      type="button"
      className="cmd-trigger"
      data-cmd-trigger=""
      aria-label="打开快捷命令面板（Ctrl+K）"
      aria-haspopup="dialog"
      aria-expanded={paletteOpen}
      title="快捷跳转与命令搜索（Ctrl+K 或 /）"
      onClick={openPalette}
    >
      <Search size={14} aria-hidden="true" />
      <span className="cmd-trigger-text">速搜</span>
      <kbd className="cmd-trigger-kbd">Ctrl+K</kbd>
    </button>
    {tradingModeBar}
    <a className="icon-button alert-shortcut" href="#/feishu-alerts" title="飞书告警" aria-label="飞书告警"><BellRing size={17} /></a>
    {onOpenKillSwitch && <button type="button" className="kill-switch-top" data-kill-switch-trigger="topbar" aria-label="全局急停" title="一键全局急停（暂停全部自动策略并撤销在途挂单）" onClick={onOpenKillSwitch}><OctagonAlert size={15} aria-hidden="true" /><span>急停</span></button>}
    <div className="topbar-right">
      {statusBar}
      {tickerSupported && tickerCollapsed && !tickerUnavailable ? (
        <button type="button" className="icon-button ticker-restore" aria-label="展开行情滚动条" title="展开行情滚动条" onClick={expandTicker}>
          <TrendingUp size={15} aria-hidden="true" />
        </button>
      ) : null}
      <span className="desk-context">{workspaceLabels[current.workspace]}<ChevronRight size={13} />{current.text}</span>
    </div>
  </header>;
});

export const TerminalShell = memo(function TerminalShell({ route, available, tokenNotice, optionsNotice = null, tickerSupported = false, onExpired, onOpenKillSwitch, tradingModeBar, statusBar, children }: Props) {
  const groups = useMemo(() => workspaceGroups(available), [available]);
  const [compact, setCompact] = useState(compactByDefault);
  const [tickerCollapsed, setTickerCollapsed] = useState(tickerCollapsedByDefault);
  const [tickerUnavailable, setTickerUnavailable] = useState(false);
  const [menu, setMenu] = useState<MenuSection | null>(null);
  const [paletteOpen, setPaletteOpen] = useState(false);
  const opener = useRef<HTMLElement | null>(null);
  const menuRef = useRef<MenuSection | null>(null);
  menuRef.current = menu;
  const openPalette = useCallback(() => setPaletteOpen(true), []);
  const closeMenu = useCallback(() => {
    setMenu(null);
    opener.current?.focus({ preventScroll: true });
    opener.current = null;
  }, []);
  const toggleSidebar = useCallback(() => {
    setMenu(null);
    setCompact(prev => {
      const next = !prev;
      try { localStorage.setItem(SIDEBAR_KEY, next ? '1' : '0'); } catch { /* unavailable storage */ }
      return next;
    });
  }, []);
  const collapseTicker = useCallback(() => {
    setTickerCollapsed(true);
    try { localStorage.setItem(TICKER_COLLAPSED_KEY, '1'); } catch { /* unavailable storage */ }
  }, []);
  const expandTicker = useCallback(() => {
    setTickerCollapsed(false);
    try { localStorage.setItem(TICKER_COLLAPSED_KEY, '0'); } catch { /* unavailable storage */ }
  }, []);
  const handleTickerUnavailable = useCallback(() => { setTickerUnavailable(true); }, []);
  useEffect(() => {
    setTickerUnavailable(false);
  }, [tickerSupported]);
  useEffect(() => {
    if (paletteOpen && menuRef.current) {
      setMenu(null);
      opener.current = null;
    }
  }, [paletteOpen]);
  const show = useCallback((section: MenuSection, trigger: HTMLElement) => {
    if (menuRef.current === section) {
      setMenu(null);
      opener.current?.focus({ preventScroll: true });
      opener.current = null;
      return;
    }
    opener.current = trigger;
    setMenu(section);
  }, []);
  const activeSection = menu && (menu === 'all' || groups.some(group => group.id === menu)) ? menu : null;
  useEffect(() => {
    if (menu && !activeSection) closeMenu();
  }, [menu, activeSection, closeMenu]);

  const tickerHidden = !tickerSupported || tickerCollapsed || tickerUnavailable;
  return <div className={`app-shell${compact ? ' sidebar-collapsed' : ''}${tickerHidden ? ' ticker-collapsed' : ''}`}>
    {activeSection && <button className="nav-backdrop" type="button" tabIndex={-1} aria-label="关闭导航" onClick={closeMenu} />}
    <TerminalSidebar
      groups={groups} route={route} compact={compact} activeSection={activeSection}
      tokenNotice={tokenNotice} optionsNotice={optionsNotice} onExpired={onExpired}
      toggleSidebar={toggleSidebar} closeMenu={closeMenu} show={show} setMenu={setMenu}
    />
    <div className="workspace">
      <TerminalTopbar
        route={route}
        available={available}
        compact={compact}
        activeSection={activeSection}
        paletteOpen={paletteOpen}
        tickerSupported={tickerSupported}
        tickerCollapsed={tickerCollapsed}
        tickerUnavailable={tickerUnavailable}
        onOpenKillSwitch={onOpenKillSwitch}
        tradingModeBar={tradingModeBar}
        statusBar={statusBar}
        show={show}
        openPalette={openPalette}
        expandTicker={expandTicker}
      />
      {children}
      {!tickerHidden ? (
        <TickerTape
          available={available}
          onCollapse={collapseTicker}
          onUnavailable={handleTickerUnavailable}
          onExpired={onExpired}
        />
      ) : null}
    </div>
    <TerminalMobileQuick
      route={route} available={available} activeSection={activeSection}
      tokenNotice={tokenNotice} optionsNotice={optionsNotice} onOpenKillSwitch={onOpenKillSwitch} show={show}
    />
    <CommandPalette
      available={available}
      currentPage={route.page}
      open={paletteOpen}
      onOpenChange={setPaletteOpen}
      onOpenKillSwitch={onOpenKillSwitch}
    />
  </div>;
});

function BrandMark() {
  return <svg aria-hidden="true" className="brand-mark" viewBox="0 0 36 32" width="34" height="32" fill="currentColor">
    <path d="M1 20 10 13 10 25 1 32Z" /><path d="M13 12 22 5 22 22 13 29Z" /><path d="M25 7 34 0 34 19 25 26Z" />
  </svg>;
}
