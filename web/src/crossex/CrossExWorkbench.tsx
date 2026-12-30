import { useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import {
  Activity, ArrowRightLeft, ChartLine, CheckCircle2, ChevronDown, ChevronRight, Circle, CirclePause,
  History, Pause, Plus, RefreshCw, PanelsTopLeft, Search, Settings, ShieldCheck, Square, TriangleAlert, X,
} from 'lucide-react';
import { flushSync } from 'react-dom';
import type { PairConfig, PortfolioRow, PortfolioView, State, Venue } from '../../../src/crossex/types.ts';
import { PAIR_PRESETS } from '../../../src/crossex/pair.ts';
import { LazyBoundary } from '../LazyBoundary.tsx';
import { PairEarnings, PairFundingSummary } from './CrossExInsights.tsx';
import { entryBasisView } from './desk-insights.ts';
import { WorkbenchTrend } from './WorkbenchTrend.tsx';
import { WorkbenchRecords, type RecordTab } from './WorkbenchRecords.tsx';
import './workbench.css';
import { useListFilters } from '../shared/use-list-filters.ts';
import { currentTaskAccount } from './crossex-display.ts';
import { formatDecimal, VENUE } from './crossex-form.ts';
import { DeskJump } from './desk-navigation.ts';
import { portfolioItem, portfolioTitle, type PortfolioItem } from './portfolio-form.ts';
import { currentSpread, itemStatus, pairName, workbenchPosition } from './workbench-view.ts';
import type { CrossExVM } from './use-crossex.ts';
import { PairPicker } from './CrossExPairBar.tsx';
import { VenueMark } from './VenueMark.tsx';

interface Props {
  state: State;
  portfolio: PortfolioView;
  vm: CrossExVM;
  current: PortfolioItem[];
  history: PortfolioRow[];
  setLiveHost: (host: HTMLDivElement | null) => void;
  setCarryHost: (host: HTMLDivElement | null) => void;
  setTaskHost: (host: HTMLDivElement | null) => void;
  onSettings: (open: boolean) => void;
  onSearch: (query: string) => void;
  onRecords: (open: boolean) => void;
  onDetails: () => void;
  onExpired: () => void;
  search: string;
  settings: ReactNode;
  management: ReactNode;
  quotes: ReactNode;
  progress: ReactNode;
  risk: ReactNode;
  retired: boolean;
}

function amount(n?: string | null) {
  const value = formatDecimal(n, 2);
  if (value === '—' || value.includes('e')) return value;
  const [whole, fraction = ''] = value.split('.');
  return whole + '.' + fraction.padEnd(2, '0');
}
const signed = (n?: string | null, digits = 2) => formatDecimal(n, digits, { signed: true });
const tone = (n?: string | null) => Number(n) > 0 ? 'cx-up' : Number(n) < 0 ? 'cx-down' : '';

function Exchange({ venue }: { venue: Venue }) {
  return <span className="cxw-exchange">
    {venue === 'BYBIT' ? <span className="cxw-bybit" aria-hidden="true">BYB<i>I</i>T</span> : <VenueMark venue={venue} />}
    {VENUE[venue]}
  </span>;
}

function Direction({ leg }: { leg: PairConfig['legA'] }) {
  return leg.side === 'LONG' ? <b className="cx-up">多</b> : <b className="cx-down">空</b>;
}

function Venues({ pair }: { pair: PairConfig }) {
  return <span className="cxw-venues">
    <span><Exchange venue={pair.legA.venue} /><Direction leg={pair.legA} /></span>
    <ArrowRightLeft size={17} aria-hidden="true" />
    <span><Exchange venue={pair.legB.venue} /><Direction leg={pair.legB} /></span>
  </span>;
}

function Summary({ item, vm, expanded, onClick }: {
  item: PortfolioItem; vm: CrossExVM; expanded: boolean; onClick: () => void;
}) {
  const { row, job, attention } = item;
  const value = currentSpread(row, vm.now, vm.unavailable);
  const Icon = attention ? TriangleAlert : job?.status === 'paused' ? CirclePause : Circle;
  return <button className="cxw-summary" type="button" aria-pressed={expanded} disabled={vm.busy && !expanded}
    aria-label={'查看 ' + portfolioTitle(row.pair) + ' · ' + itemStatus(item)} onClick={onClick}>
    <strong>{pairName(row.pair)}</strong>
    <span className={attention || job?.status === 'paused' ? 'cx-warn' : job ? 'cxw-accent' : ''}>
      <Icon size={15} fill={!attention && job?.status === 'running' ? 'currentColor' : 'none'} aria-hidden="true" />
      {itemStatus(item)}
    </span>
    <Venues pair={row.pair} />
    <b className={tone(value)}>{value == null ? '—' : signed(value) + ' bp'}</b>
    {(item.issue || row.pair.ratio !== '1' || row.pair.ratioMode !== 'qty') &&
      <small>{item.issue || (row.pair.ratioMode === 'qty' ? '数量' : '名义') + ' 1:' + row.pair.ratio}</small>}
  </button>;
}

const filters = { all: '全部', held: '有仓', running: '运行中', attention: '需关注' } as const;
const tools = { trade: '委托', task: '任务', risk: '风险' } as const;
const screens = { overview: '总览', ...tools };
const icons = { overview: ChartLine, trade: ArrowRightLeft, task: Activity, risk: ShieldCheck };
const dialogs = { list: '切换组合', create: '新建组合', settings: '账户与杠杆', manage: '组合管理' };
type Tool = keyof typeof tools;
type Screen = keyof typeof screens;
type Sheet = keyof typeof dialogs;

function Drawer({ name, close, children }: { name: Sheet; close: () => void; children: ReactNode }) {
  const ref = useRef<HTMLDialogElement>(null);
  useLayoutEffect(() => {
    const node = ref.current!;
    node.showModal();
    return () => node.close();
  }, []);
  return <dialog ref={ref} className="cxw-drawer" data-sheet={name} aria-label={dialogs[name]}
    onCancel={e => { e.preventDefault(); close(); }}>
    <header className="cxw-line"><h2>{dialogs[name]}</h2>
      <button type="button" onClick={close} aria-label="关闭面板"><X size={20} aria-hidden="true" /></button>
    </header>
    {children}
  </dialog>;
}

// 筛选只改变候选列表。草稿、盘口、任务与收益始终按完整快照的 activeKey 核对。
export function CrossExWorkbench(props: Props) {
  const { vm, state, portfolio, current, history, search, onSearch, onDetails, onExpired, onRecords, onSettings } = props;
  const [sheet, setSheet] = useState<Sheet | null>(null);
  const [past, setPast] = useState(false);
  const [tab, select] = useState<RecordTab>('positions');
  const [income, setIncome] = useState(false);
  const [screen, setScreen] = useState<Screen>('overview');
  const [panel, setPanel] = useState<Tool>();
  const [compact, setCompact] = useState(() => window.innerWidth < 960);
  const [{ filter }, change] = useListFilters('crossex.workbench', { filter: ['all', 'held', 'running', 'attention'] });
  const ref = useRef<HTMLDivElement>(null);
  const taskDetails = useRef<HTMLDetailsElement>(null);
  const inspector = useRef<HTMLDivElement>(null);
  const previousJob = useRef(state.job?.id);
  const feedback = useRef({ banner: vm.banner, notice: state.notice, error: state.accountError });
  useLayoutEffect(() => {
    const prev = feedback.current;
    feedback.current = { banner: vm.banner, notice: state.notice, error: state.accountError };
    if (!sheet || sheet === 'list' || sheet === 'create') return;
    if ((vm.banner && vm.banner !== prev.banner) || (state.accountError && state.accountError !== prev.error)
      || (state.notice && state.notice !== prev.notice)) {
      setSheet(null);
      onSettings(false);
      ref.current?.closest('.cx-desk')?.scrollIntoView({ block: 'start' });
    }
  }, [vm.banner, state.accountError, state.notice, sheet, onSettings]);
  const ready = !vm.switchingPair && !vm.switchingShort;
  const account = ready && !vm.unavailable ? currentTaskAccount(state, vm.now) : null;
  const row = portfolio.pairs.find(r => r.key === vm.activeKey);
  const item = row && portfolioItem(row);
  const active = ready && item?.job && item.job.id === state.job?.id && item.job.status === state.job.status;
  const tool = compact && screen !== 'overview' ? screen : panel ?? (active ? 'task' : item?.attention ? 'risk' : 'trade');
  const overview = !compact || screen === 'overview';
  const position = item && workbenchPosition(state, item, vm.now, !account);
  const entry = row && entryBasisView(row, !!position?.confirmed);
  const pair = vm.activePair;
  const showChart = overview && !income && (!sheet || sheet === 'list') && !props.retired && ready && !vm.mainBlocked;
  const groups = {
    all: current, held: current.filter(item => item.held), running: current.filter(item => item.job?.status === 'running'),
    attention: current.filter(item => item.attention),
  };
  const query = search.trim().toLowerCase();
  const visible = groups[filter].filter(({ row }) => portfolioTitle(row.pair).toLowerCase().includes(query));
  const previous = history.filter(row => portfolioTitle(row.pair).toLowerCase().includes(query));
  useLayoutEffect(() => {
    const node = ref.current!;
    const observer = new ResizeObserver(([entry]) => {
      if (entry.contentRect.width) setCompact(entry.contentRect.width < 960);
    });
    observer.observe(node);
    return () => observer.disconnect();
  }, []);
  useLayoutEffect(() => {
    onRecords(overview && (tab === 'orders' || tab === 'trades'));
    return () => onRecords(false);
  }, [onRecords, overview, tab]);
  useLayoutEffect(() => {
    if (!ready) return;
    if (state.job?.id && previousJob.current !== state.job.id && active) {
      setPanel('task');
      setScreen(current => current === 'trade' ? 'task' : current);
    }
    previousJob.current = state.job?.id;
  }, [state.job?.id, ready, active]);
  useLayoutEffect(() => {
    inspector.current?.scrollTo(0, 0);
  }, [vm.activeKey, tool]);
  function open(next: Sheet | null) {
    setSheet(next);
    onSettings(next === 'settings');
  }
  function navigate(next: Screen) {
    setScreen(next);
    if (next !== 'overview') setPanel(next);
    if (compact) ref.current?.scrollIntoView({ block: 'start' });
  }
  function choose(next: PairConfig, mode: 'current' | 'history' | 'new') {
    vm.selectPair(next);
    open(null);
    setPanel(mode === 'new' ? 'trade' : undefined);
    setScreen(mode === 'new' ? 'trade' : 'overview');
    setIncome(mode === 'history');
    select('positions');
    if (compact) ref.current?.scrollIntoView({ block: 'start' });
  }
  function jump(selector: string) {
    const task = selector === '.cx-progress' || selector === '.cx-opening-history';
    flushSync(() => navigate(task ? 'task' : selector === '.cx-ticket' ? 'trade' : 'risk'));
    if (task && taskDetails.current) taskDetails.current.open = true;
    const target = ref.current?.querySelector<HTMLElement>(selector);
    target?.focus({ preventScroll: true });
    target?.scrollIntoView({ block: 'nearest' });
  }
  const list = <section className="cxw-list" aria-label={past ? '历史组合' : '当前组合'}>
    <div className="cxw-line cxw-list-title">
      <h2>{past ? '历史组合' : '组合'} <span>{past ? history.length : current.length}</span></h2>
      <button type="button" disabled={vm.busy} title="新建组合" aria-label="新建组合" onClick={() => open('create')}>
        <Plus size={20} aria-hidden="true" />{compact && '新建'}</button>
    </div>
    <label className="cxw-search"><Search size={16} aria-hidden="true" />
      <input type="search" aria-label="搜索币种或交易所" placeholder="搜索币种或交易所" value={search}
        onChange={e => onSearch(e.target.value)} />
    </label>
    {!past && <div className="cxw-tabs" role="group" aria-label="组合筛选">
      {(Object.keys(filters) as (keyof typeof filters)[]).map(key => <button type="button" key={key}
        aria-pressed={filter === key} onClick={() => change({ filter: key })}>{filters[key]}
        {key === 'attention' && !!groups.attention.length && <b className="cx-warn">{groups.attention.length}</b>}</button>)}
    </div>}
    <div className="cxw-items">
      {past ? previous.map(row => <button type="button" className="cxw-past" key={row.key} disabled={vm.busy}
        onClick={() => choose(row.pair, 'history')}>{portfolioTitle(row.pair)}</button>)
        : visible.map(candidate => <article key={candidate.row.key} data-selected={candidate.row.key === vm.activeKey}>
          <Summary item={candidate} vm={vm} expanded={candidate.row.key === vm.activeKey} onClick={() => {
            if (candidate.row.key === vm.activeKey) open(null);
            else choose(candidate.row.pair, 'current');
          }} />
        </article>)}
      {!(past ? previous : visible).length && <div className="cxw-empty">
        <span>{past && !history.length ? '暂无历史组合' : !past && !current.length ? '暂无当前组合' : '没有匹配的组合'}</span>
        {query || (!past && filter !== 'all') ? <button type="button" className="cxw-link"
          onClick={() => { onSearch(''); change({ filter: 'all' }); }}>清除筛选</button>
          : <button type="button" className="cxw-link" onClick={() => open('create')}>新建组合</button>}
      </div>}
    </div>
    <footer>
      <button type="button" onClick={() => setPast(!past)}><History size={15} aria-hidden="true" />{past ? '当前组合' : '历史组合'}</button>
      <button type="button" className="cxw-outline" disabled={vm.stopBusy}
        onClick={() => void vm.changePortfolio({ action: 'pause-opens' })}><Pause size={14} aria-hidden="true" />暂停全部开仓</button>
    </footer>
  </section>;
  const showRisk = () => navigate('risk');
  const nav = (mobile: boolean) => <nav className={mobile ? 'cxw-bottom' : 'cxw-nav'} aria-label={mobile ? '工作台快捷入口' : '所选组合'}>
    {(Object.keys(mobile ? screens : tools) as Screen[]).map(key => {
      const Icon = icons[key];
      return <button type="button" key={key} aria-pressed={key === (mobile ? screen : tool)}
        onClick={() => navigate(key)}>{mobile && <Icon size={19} aria-hidden="true" />}
        {key === 'trade' && vm.marketOnly ? '盘口' : screens[key]}
        {key === 'task' && !!active && <i className="cxw-dot" aria-hidden="true" title={itemStatus(item!)} />}
      </button>;
    })}
  </nav>;
  return <DeskJump.Provider value={jump}><div className="cx-workbench" ref={ref} data-compact={compact} tabIndex={-1}>
    <header className="cxw-top">
      <strong><ArrowRightLeft size={22} aria-hidden="true" />CrossEx</strong>
      {!compact && <>
        <span>账户净值 <b>{amount(account?.equity)}</b> USD</span>
        <span title="本组可用，已扣除其他组合预留">可用保证金 <b>{amount(account?.available)}</b> USD</span>
      </>}
      <span className="cxw-connection" data-ready={!!account}>{vm.marketOnly ? '只读行情' : account ? '已连接' : '待刷新'}</span>
      <button type="button" aria-label="详细面板" title="详细面板" onClick={onDetails}><PanelsTopLeft size={17} aria-hidden="true" /></button>
      {!compact && <button type="button" disabled={vm.busy} aria-label="刷新" onClick={() => void vm.resource.refresh()}><RefreshCw size={16} aria-hidden="true" /></button>}
      <button type="button" aria-label="设置" title="账户与组合设置" onClick={() => open('settings')}><Settings size={18} aria-hidden="true" /></button>
      <button type="button" className="cxw-halt" disabled={vm.stopBusy} onClick={() => void vm.changePortfolio({ action: 'halt' })}>
        <Square size={15} aria-hidden="true" />{compact ? '急停' : '全部急停'}</button>
    </header>
    <div className="cxw-grid">
      {!compact && list}
      <section className="cxw-instrument" aria-label="组合行情与持仓">
        <div className="cxw-title">
          <button type="button" className="cxw-pair" title={portfolioTitle(pair)} onClick={() => open(compact ? 'list' : 'manage')}
            aria-label={compact ? '切换组合' : '组合管理'}><strong>{pairName(pair)}</strong><ChevronDown size={16} aria-hidden="true" /></button>
          <Venues pair={pair} />
          {(!compact || pair.ratio !== '1' || pair.ratioMode !== 'qty') &&
            <small>{pair.ratioMode === 'qty' ? '' : '名义 '}1:{pair.ratio}</small>}
          {!compact && <button className={position?.status === '两腿已配平' ? 'cx-up' : item?.attention ? 'cx-warn' : ''}
            type="button" onClick={showRisk}>{position?.status === '两腿已配平' && <CheckCircle2 size={15} aria-hidden="true" />}
            {position?.status ?? (ready ? '新组合' : '切换中')}</button>}
        </div>
        <div className="cxw-market">
          <div className="cxw-prices" ref={props.setLiveHost} />
          <div className="cxw-metric cxw-entry" title={entry?.note ?? '已核实成交加权均价折算'}>
            <span>实际开仓</span><strong className={entry?.spreadTone}>{entry?.spreadText ?? '—'}</strong>
          </div>
        </div>
        {item?.attention && <button type="button" className="cxw-attention cx-warn" onClick={() => navigate(active ? 'task' : 'risk')}>
          <TriangleAlert size={15} aria-hidden="true" />{item.issue || '需核对'} · {item.row.notice || '查看委托与持仓'} <ChevronRight size={14} aria-hidden="true" />
        </button>}
        {overview && (income ? <div className="cxw-income">
          <div className="cxw-line"><button type="button" className="cxw-link" onClick={() => setIncome(false)}>
            <ChartLine size={16} aria-hidden="true" />返回价格与价差</button><h3>收益明细</h3></div>
          {ready && !vm.marketOnly && <>
            {row && (row.revision > 0 || row.job || row.realizedByCoin !== undefined || row.entryBasis)
              ? <PairEarnings key={row.key} row={row} vm={vm} state={state} onExpired={onExpired} />
              : <PairFundingSummary row={row} vm={vm} state={state} />}
            <div ref={props.setCarryHost} />
          </>}
        </div> : <>
          {showChart ? <LazyBoundary key={vm.activeKey} what="成交行情" className="panel-note err">
            <WorkbenchTrend pair={pair} onExpired={onExpired} />
          </LazyBoundary> : <div className="cxw-empty" role="status">{vm.mainBlocked ? '合约规格待确认' : '等待所选组合的行情与持仓…'}</div>}
          <div className="cxw-balance">
            <div><small>持仓浮盈{position?.pnlNote && ' · ' + position.pnlNote}</small>
              <b className={tone(position?.pnl)}>{signed(position?.pnl)} USD</b></div>
            <div><small>资金费净额</small><b className={tone(position?.funding)}>{signed(position?.funding, 4)} USD</b></div>
            {item?.held && !vm.marketOnly && <div className="cxw-estimate" ref={vm.setBoardExitHost} />}
            {!vm.marketOnly && <button type="button" className="cxw-link" onClick={() => setIncome(true)}>
              收益明细 <ChevronRight size={14} aria-hidden="true" /></button>}
          </div>
        </>)}
      </section>
      <aside className="cxw-inspector" aria-label="组合操作" hidden={compact && overview}>
        {!compact && nav(false)}
        <div className="cxw-scroll" ref={inspector}>
          <div hidden={tool !== 'trade'} className="cxw-trade">{props.quotes}</div>
          <div hidden={tool !== 'task'} className="cxw-task">
            {!ready ? <small>核对本组任务…</small> : !state.job ? <div className="cxw-empty">暂无进行中任务</div> : <>
              {active && <div className="cxw-active" ref={props.setTaskHost} />}
              {!active && <small className="muted">暂无进行中任务</small>}
              <details ref={taskDetails} key={state.job.id} open={state.job.status === 'review' || !!item?.attention} className="cxw-task-details">
                <summary>任务记录与执行详情</summary>
                {props.progress}
              </details>
            </>}
          </div>
          <div hidden={tool !== 'risk'} className="cxw-risk">
            <div className="cxw-line"><h3>持仓风险</h3><button className="cxw-link" type="button" onClick={() => open('settings')}>账户与杠杆</button></div>
            <div className="cxw-line"><span>本组可用 <b>{amount(account?.available)}</b> USD</span>
              <button type="button" className="cxw-link" onClick={() => open('manage')}>组合限额</button></div>
            {ready ? props.risk : <small>核对持仓中…</small>}
          </div>
        </div>
      </aside>
      {overview && <WorkbenchRecords tab={tab} select={select} state={state} vm={vm} item={item} position={position}
        onExpired={onExpired} onRisk={showRisk} />}
    </div>
    {compact && nav(true)}
    {sheet && <Drawer key={sheet} name={sheet} close={() => open(null)}>
      {sheet === 'list' ? list : sheet === 'create' ? <>
        <div className="cx-preset-row">{PAIR_PRESETS.map(p => <button key={p.id} type="button" disabled={vm.busy}
          onClick={() => choose(p, 'new')}>{p.label}</button>)}</div>
        <PairPicker pair={pair} disabled={vm.busy} onClose={() => open(null)} onSelect={pair => choose(pair, 'new')} />
      </> : <>
        <div className="cxw-nav"><button type="button" aria-pressed={sheet === 'settings'} onClick={() => open('settings')}>账户与杠杆</button>
          <button type="button" aria-pressed={sheet === 'manage'} onClick={() => open('manage')}>组合管理</button>
          <button type="button" onClick={() => void vm.resource.refresh()} disabled={vm.busy}>刷新</button>
        </div>
        {sheet === 'settings' ? props.settings : props.management}
      </>}
    </Drawer>}
  </div></DeskJump.Provider>;
}
