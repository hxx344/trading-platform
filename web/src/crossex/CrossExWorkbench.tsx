import { useLayoutEffect, useRef, useState } from 'react';
import {
  ArrowRightLeft, Check, ChevronRight, Circle, CirclePause, History, Layers, Pause,
  Plus, RefreshCw, PanelsTopLeft, Search, Settings, Square, TriangleAlert, ClipboardList,
} from 'lucide-react';
import type { PairConfig, PortfolioRow, PortfolioView, State, Venue } from '../../../src/crossex/types.ts';
import { baseCoinOf } from '../../../src/crossex/pair.ts';
import { clock } from '../labels.ts';
import { useListFilters } from '../shared/use-list-filters.ts';
import { currentTaskAccount } from './crossex-display.ts';
import { canAddToPair, formatDecimal, VENUE } from './crossex-form.ts';
import { useDeskJump } from './desk-navigation.ts';
import { portfolioTitle, type PortfolioItem } from './portfolio-form.ts';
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
  setChartHost: (host: HTMLDivElement | null) => void;
  setTaskHost: (host: HTMLDivElement | null) => void;
  onTrade: () => void;
  onDetails: () => void;
  onSettings: () => void;
  onHistory: () => void;
  onEarnings: () => void;
  onRisk: () => void;
}

type Selected = Props & { item: PortfolioItem };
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

function Instrument({ state, item, vm, setChartHost, onRisk, onEarnings, onTrade }: Selected) {
  const { row } = item;
  const { pair } = row;
  const unavailable = vm.unavailable || vm.switchingShort;
  const fresh = !unavailable && currentTaskAccount(state, vm.now);
  const { legs, status, funding, confirmed, pnl, pnlNote } = workbenchPosition(state, item, vm.now, unavailable);
  const same = baseCoinOf(pair.legA.symbol) === baseCoinOf(pair.legB.symbol);
  return <section className="cxw-instrument" aria-label="组合行情与持仓">
    <div className="cxw-line cxw-title">
      <h2>{pairName(pair).replace(/\s*\/\s*/g, ' / ')} <small>永续</small></h2>
      <small title="账户快照时间">{unavailable ? '等待更新' : clock(state.now) + ' 更新'}</small>
    </div>
    <button type="button" className="cxw-pair" onClick={onTrade} title="查看两所盘口与委托">
      <Venues pair={pair} /><span>{pair.ratioMode === 'qty' ? '数量' : '名义'}　<b>1:{pair.ratio}</b></span>
    </button>
    <div className="cxw-market" ref={setChartHost}>
      <div className="cxw-metric cxw-placeholder"><span>开仓价差</span><strong>—</strong></div>
      <div className="cxw-metric cxw-notional"><span>持仓名义 (USD)</span><strong>{fresh ? amount(row.exposureUsd) : '—'}</strong></div>
      <div className="cxw-metric cxw-pnl"><span>浮动盈亏 (USD){pnlNote && ' · ' + pnlNote}</span>
        <strong className={tone(pnl)}>{signed(pnl)}</strong></div>
      <div className="cxw-wait muted">等待所选组合的行情与持仓…</div>
    </div>
    <div className="cxw-positions">
      <div className="cxw-line"><h3>双腿持仓</h3>
        <button type="button" className="cxw-link" onClick={onRisk}>持仓详情 <ChevronRight size={15} aria-hidden="true" /></button>
      </div>
      <table aria-label="双腿持仓">
        <thead><tr><th>交易所</th><th>方向</th><th>数量{same && ' (' + baseCoinOf(pair.legA.symbol) + ')'}</th><th>名义 (USD)</th><th>浮盈 (USD)</th></tr></thead>
        <tbody>{legs.map(({ leg, qty, shared, notional, pnl, pnlNote }) => <tr key={leg.symbol}>
          <th scope="row"><Exchange venue={leg.venue} />{shared && <small>共享</small>}</th>
          <td><Direction leg={leg} /></td><td>{signed(qty, 18)}{!same && ' ' + baseCoinOf(leg.symbol)}</td>
          <td>{amount(notional)}</td><td className={tone(pnl)}>{signed(pnl)}{pnlNote && <small> · {pnlNote}</small>}</td>
        </tr>)}</tbody>
      </table>
      <div className="cxw-line cxw-balance">
        <span className={!confirmed || status.endsWith('偏离') ? 'cx-warn' : status === '两腿已配平' ? 'cx-up' : ''}>
          {status === '两腿已配平' && <Check size={17} aria-hidden="true" />}{status}</span>
        <button type="button" onClick={onEarnings} title="查看组合收益、开仓均价与实际价差">
          资金费净额 <b className={tone(funding)}>{signed(funding, 4)} USD</b></button>
      </div>
      {item.held && <div ref={vm.setBoardExitHost} />}
    </div>
  </section>;
}

function Inspector({ vm, state, item, onTrade, onHistory, onRisk, onEarnings, setTaskHost }: Selected) {
  const jump = useDeskJump();
  const { row, job, issue, attention } = item;
  const ready = !vm.switchingPair && !vm.switchingShort;
  const active = ready && job && job.id === state.job?.id && job.status === state.job.status;
  const canTrade = ready && !vm.marketOnly && !vm.busy && !vm.unavailable && !state.autoRecovering
    && !!currentTaskAccount(state, vm.now) && canAddToPair(row);
  return <aside className="cxw-inspector" aria-label="组合操作">
    <nav className="cxw-nav" aria-label="所选组合">
      <button type="button" aria-pressed="true" onClick={() => active && jump('.cx-progress')} aria-disabled={!active}>当前任务</button>
      <button type="button" onClick={onTrade}>委托</button>
      <button type="button" onClick={onHistory}>记录</button>
    </nav>
    <div className="cxw-task">
      {(row.adl || row.rebalance || row.dividendOwned) && <button type="button" className="cxw-link" onClick={onRisk}>
        {[row.adl && 'ADL 保护', row.rebalance && '自动调仓', row.dividendOwned && '除息持仓'].filter(Boolean).join(' · ')}
      </button>}
      {attention && <button type="button" className="cx-warn" disabled={!ready}
        onClick={() => state.job ? jump('.cx-progress') : onRisk}>{issue || '需核对'} · {row.notice || '查看详情'}</button>}
      {active ? <>
        <div className="cxw-active" ref={setTaskHost} />
        <button className="cxw-task-fallback cxw-link" type="button" onClick={() => jump('.cx-progress')}>查看任务详情</button>
      </> : <div className="cxw-empty">
        <h3>{!ready || job ? '正在读取任务…' : '暂无进行中任务'}</h3>
        <button type="button" className="cxw-link" disabled={!ready} onClick={onEarnings}>组合收益与开仓均价 <ChevronRight size={16} aria-hidden="true" /></button>
      </div>}
    </div>
    <div className="cxw-actions">
      <h3>持仓操作</h3>
      <div>
        <button type="button" className="cxw-outline" disabled={!canTrade || vm.additionDisabled}
          onClick={() => { vm.fillAddition(row); jump('.cx-ticket', row.key); }}>加仓</button>
        <button type="button" className="cxw-outline" disabled={!canTrade}
          onClick={() => { vm.fillClose(row); jump('.cx-ticket'); }}>平仓</button>
      </div>
      {job ? <small>请先处理当前任务</small> : !canTrade && <button type="button" className="cxw-link"
        disabled={!ready} onClick={attention || item.held ? onRisk : onTrade}>{attention || item.held ? '核对持仓与风险' : '查看盘口与委托'}</button>}
    </div>
  </aside>;
}

const filters = { all: '全部', held: '有仓', running: '运行中', attention: '需关注' } as const;

export function CrossExWorkbench(props: Props) {
  const { vm, state, portfolio, current, history, onSettings, onHistory, onEarnings, onDetails, onTrade } = props;
  const [custom, setCustom] = useState(false);
  const [past, setPast] = useState(false);
  const [search, setSearch] = useState('');
  const [searchOpen, setSearchOpen] = useState(false);
  const [{ filter }, change] = useListFilters('crossex.workbench', { filter: ['all', 'held', 'running', 'attention'] });
  const [folded, setFolded] = useState(false);
  const [compact, setCompact] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const node = ref.current!;
    const observer = new ResizeObserver(([entry]) => {
      if (entry.contentRect.width) setCompact(entry.contentRect.width < 930);
    });
    observer.observe(node);
    return () => observer.disconnect();
  }, []);
  const account = vm.unavailable ? null : currentTaskAccount(state, vm.now);
  const groups = {
    all: current, held: current.filter(item => item.held), running: current.filter(item => item.job?.status === 'running'),
    attention: current.filter(item => item.attention),
  };
  const query = search.trim().toLowerCase();
  const visible = groups[filter].filter(({ row }) => portfolioTitle(row.pair).toLowerCase().includes(query));
  const selected = visible.find(item => item.row.key === vm.activeKey);
  const newPair = <button type="button" className="cxw-primary" disabled={vm.busy} aria-expanded={custom}
    onClick={() => setCustom(!custom)}><Plus size={20} aria-hidden="true" />新建组合</button>;
  const details = selected && !past && (!compact || !folded) && <>
    <Instrument key={selected.row.key} {...props} item={selected} />
    <Inspector {...props} item={selected} />
  </>;
  const noSelection = !current.length ? '暂无当前组合' : !visible.length ? '没有匹配的组合' : '选择一个组合查看行情和任务';
  return <div className="cx-workbench" ref={ref} data-compact={compact} tabIndex={-1}>
    <header className="cxw-top">
      <strong><svg viewBox="0 0 32 32" fill="none" stroke="currentColor" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <path d="M3 15 8 10Q10 8 13 8H29L24 3M29 8l-5 5M29 17l-5 5q-2 2-5 2H3l5 5M3 24l5-5" />
      </svg>CrossEx</strong>
      {!compact && <nav className="cxw-nav" aria-label="CrossEx 导航">
        <button type="button" aria-pressed="true" onClick={() => { setPast(false); setSearch(''); change({ filter: 'all' }); }}>组合工作台</button>
        <button type="button" onClick={onHistory}>账户记录</button>
        <button type="button" onClick={onSettings}>设置</button>
      </nav>}
      <span className="cxw-connection">{vm.unavailable ? '待刷新' : vm.marketOnly ? '只读行情' : account ? '已连接' : '账户待刷新'}</span>
      {!compact && <button type="button" className="cxw-link" onClick={onDetails} title="详细面板" aria-label="详细面板"><PanelsTopLeft size={19} aria-hidden="true" /></button>}
      <button type="button" disabled={vm.busy} aria-label="刷新" onClick={() => void vm.resource.refresh()}><RefreshCw size={19} aria-hidden="true" /></button>
      <button type="button" className="cxw-halt" disabled={vm.stopBusy} onClick={() => void vm.changePortfolio({ action: 'halt' })}>
        <Square size={16} aria-hidden="true" />全部急停</button>
    </header>
    <div className="cxw-totals">
      <dl>
        <div><dt>账户净值 (USD)</dt><dd>{amount(account?.equity)}</dd></div>
        <div><dt title="本组可用保证金 · USD">可用保证金</dt><dd>{amount(account?.available)}</dd></div>
        <div><dt title="全户预留 · USD">保证金预留</dt><dd>{amount(portfolio.reservedUsd)}</dd></div>
        <div><dt>运行中</dt><dd>{groups.running.length}</dd></div>
        <div><dt>需关注</dt><dd className={groups.attention.length ? 'cx-warn' : ''}>{groups.attention.length}</dd></div>
      </dl>
      {newPair}
    </div>
    {custom && <PairPicker pair={vm.activePair} disabled={vm.busy} onClose={() => setCustom(false)}
      onSelect={pair => { vm.selectPair(pair); onTrade(); }} />}
    <div className="cxw-grid">
      <section className="cxw-list" aria-label={past ? '历史组合' : '当前组合'}>
        <div className="cxw-line cxw-list-title">
          <h2>{past ? '历史组合' : '当前组合'} <span>{past ? history.length : current.length}</span></h2>
          <button type="button" onClick={() => setPast(!past)}><History size={16} aria-hidden="true" />{past ? '当前组合' : '历史组合'}</button>
          {compact && !past && <button type="button" aria-label="搜索组合" aria-expanded={searchOpen}
            onClick={() => { setSearchOpen(!searchOpen); setSearch(''); }}><Search size={18} aria-hidden="true" /></button>}
        </div>
        {!past && <>
          {(!compact || searchOpen || search) && <label className="cxw-search">
            <Search size={16} aria-hidden="true" />
            <input type="search" aria-label="搜索币种或交易所" placeholder="搜索币种或交易所" value={search}
              onChange={e => setSearch(e.target.value)} />
          </label>}
          <div className="cxw-tabs" role="group" aria-label="组合筛选">
            {(Object.keys(filters) as (keyof typeof filters)[]).map(key => <button type="button"
              key={key} aria-pressed={filter === key} onClick={() => change({ filter: key })}>
              {filters[key]} {groups[key].length}</button>)}
          </div>
        </>}
        <div className="cxw-items">
          {past ? history.length ? history.map(row => <button type="button" className="cxw-past" key={row.key}
            disabled={vm.busy} onClick={() => { vm.selectPair(row.pair); onEarnings(); }}>{portfolioTitle(row.pair)}</button>)
            : <p className="muted">暂无历史组合</p>
            : visible.length ? visible.map(item => <article key={item.row.key} data-selected={item === selected}>
              <Summary item={item} vm={vm} expanded={item === selected && (!compact || !folded)} onClick={() => {
                setFolded(compact && item === selected && !folded);
                if (item !== selected) vm.selectPair(item.row.pair);
              }} />
              {compact && item === selected && details}
            </article>) : <div className="cxw-empty"><span>{noSelection}</span>
              {current.length > 0 && <button type="button" className="cxw-link"
                onClick={() => { setSearch(''); change({ filter: 'all' }); }}>清除筛选</button>}
            </div>}
        </div>
        <button type="button" className="cxw-outline cxw-pause" disabled={vm.stopBusy}
          onClick={() => void vm.changePortfolio({ action: 'pause-opens' })}><Pause size={15} fill="currentColor" aria-hidden="true" />暂停全部开仓</button>
      </section>
      {!compact && (details || <section className="cxw-empty">
        <h2>{past ? '选择历史组合查看收益和任务记录' : noSelection}</h2>
        <button className="cxw-link" type="button" onClick={onDetails}>打开详细面板 <ChevronRight size={16} aria-hidden="true" /></button>
      </section>)}
    </div>
    {compact && <nav className="cxw-bottom" aria-label="工作台快捷入口">
      <button type="button" onClick={onDetails}><Layers size={17} aria-hidden="true" />详细面板</button>
      <button type="button" onClick={onTrade}><ArrowRightLeft size={17} aria-hidden="true" />委托</button>
      <button type="button" onClick={onHistory}><ClipboardList size={17} aria-hidden="true" />记录</button>
      <button type="button" onClick={onSettings}><Settings size={17} aria-hidden="true" />设置</button>
    </nav>}
  </div>;
}
