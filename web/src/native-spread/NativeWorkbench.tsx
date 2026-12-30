import { useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { flushSync } from 'react-dom';
import { Activity, ArrowLeftRight, ChartLine, ChevronDown, ChevronRight, History, Plus, Rows3, Search, ShieldCheck, SlidersHorizontal, Wallet, WalletCards } from 'lucide-react';
import { VENUE_NAMES, type Venue } from '../../../src/contracts.ts';
import type { NativePair } from '../../../src/native-contracts.ts';
import type { NativePortfolioView, NativeUnmatchedPosition } from '../../../src/dual-leg/native-portfolio.ts';
import { normalizeNativeSymbol } from '../../../src/live/native-symbols.ts';
import { focusSpreadSection, SpreadVenue } from '../SpreadDesk.tsx';
import { JOB_STATUS } from '../dual-leg/trading-shared.tsx';
import type { OilJob } from '../dual-leg/oil-types.ts';
import { formatNativePercent, formatNativePrice, formatNativeQty, nativeLegLive, nativeReadState, nativePair } from './native-spread-form.ts';
import '../crossex/workbench.css';

export function positionsSynced(portfolio: NativePortfolioView, stale: boolean) {
  return portfolio.accounts.length > 0 && portfolio.summary.complete && portfolio.accounts.every(account =>
    nativeReadState(account.positions, stale, portfolio.now, 2 * portfolio.readEveryMs + portfolio.timeoutMs) === 'live');
}

export function focusNativeTicket() {
  focusSpreadSection(document.getElementById('native-preview') ? 'native-preview' : 'native-ticket');
}

export function singleRowKey(leg: NativeUnmatchedPosition) {
  return `${leg.assetClass}:${leg.base}:${leg.venue}:${leg.accountId}:${leg.venueSymbol}:${leg.side}:${leg.marginMode ?? ''}`;
}

export function NativeWorkspaceNav({ pairs, rules, jobs, adl, attention, navigate }: {
  pairs: number; rules: number; jobs: number; adl: boolean; attention: number; navigate: (screen: NativeScreen) => void;
}) {
  return <nav className="ns-route" aria-label="原生跨所工作区">
    {([
      ['details', '行情', Activity], ['ticket', '委托', Rows3], ['positions', '持仓', Wallet, pairs],
      ['rules', '规则', SlidersHorizontal, rules], ['jobs', '任务', History, jobs], ['assets', '资产', WalletCards],
      ['adl', 'ADL', ShieldCheck],
    ] as const).map(([id, label, Icon, count]) => id === 'adl' && !adl ? null :
      <button key={id} className="spread-shortcut" type="button" aria-controls={'native-' + id}
        onClick={() => id === 'ticket' ? navigate('trade') : id === 'details' ? navigate('overview') : focusSpreadSection('native-' + id)}>
        <Icon size={15} aria-hidden="true" />{label}
        {!!count && <small title={id === 'positions' ? '配对组数' : id === 'rules' ? '未结束规则' : '任务记录'}>{count}</small>}
      </button>)}
    {!!attention && <button className="spread-shortcut ns-attention-link" type="button" aria-label="查看待人工处理提醒"
      onClick={() => focusSpreadSection('native-attention')}>待核 {attention}</button>}
  </nav>;
}

function Direction({ venue, side }: { venue: Venue; side: 'long' | 'short' }) {
  const name = VENUE_NAMES[venue];
  return <span><SpreadVenue venue={venue} name={name} />{name} <b data-side={side}>{side === 'long' ? '多' : '空'}</b></span>;
}

export function NativeDirections({ longVenue, shortVenue }: Omit<NativePair, 'symbol'>) {
  return <span className="ns-directions">
    <Direction venue={longVenue} side="long" /><ArrowLeftRight size={14} aria-hidden="true" />
    <Direction venue={shortVenue} side="short" />
  </span>;
}

const groups = { all: '全部', pair: '配对', single: '单腿', rule: '规则' };
type RuleLink = { id: string; ticket: NativePair; status: string; review: boolean };

const screens = {
  overview: ['总览', ChartLine], trade: ['委托', ArrowLeftRight], task: ['任务', Activity], risk: ['风险', ShieldCheck],
} as const;
type NativeScreen = keyof typeof screens;

export function useNativeScreen() {
  const [screen, setScreen] = useState<NativeScreen>('overview');
  const navigate = (next: NativeScreen) => {
    flushSync(() => setScreen(next));
    if (next === 'trade') focusNativeTicket();
    else focusSpreadSection(next === 'overview' ? 'native-details' : 'native-' + next);
  };
  return { screen, setScreen, navigate };
}

function selectedPair(selected: NativePair, item: NativePair) {
  return normalizeNativeSymbol(selected.symbol) === item.symbol
    && item.longVenue === selected.longVenue && item.shortVenue === selected.shortVenue;
}

type WorkspaceProps = {
  portfolio: NativePortfolioView; rules: RuleLink[]; jobs: OilJob[]; selected: NativePair; stale: boolean;
  screen: NativeScreen; navigate: (screen: NativeScreen) => void; locked: boolean;
  choose: (pair: NativePair) => void; market: ReactNode; records: ReactNode; children: ReactNode;
};

export function NativeWorkspace(props: WorkspaceProps) {
  const { portfolio, rules, selected, stale, screen, navigate, jobs } = props;
  const ref = useRef<HTMLDivElement>(null);
  const [compact, setCompact] = useState(() => window.innerWidth < 960);
  useLayoutEffect(() => {
    const observer = new ResizeObserver(([entry]) => {
      if (entry.contentRect.width) setCompact(entry.contentRect.width < 960);
    });
    observer.observe(ref.current!);
    return () => observer.disconnect();
  }, []);
  const tool = screen === 'overview' ? 'trade' : screen;
  const symbol = normalizeNativeSymbol(selected.symbol);
  const tasks = jobs.filter(job => job.legs.length === 2 && ['long', 'short'].every(side =>
    job.legs.some(leg => leg.side === side && leg.symbol === symbol && leg.venue === (side === 'long' ? selected.longVenue : selected.shortVenue))));
  const plans = rules.filter(rule => selectedPair(selected, rule.ticket));
  const pairs = portfolio.pairs.filter(pair => pair.tradableNative && selectedPair(selected, pair));
  const nav = <nav className={compact ? 'cxw-bottom' : 'cxw-nav'} aria-label={compact ? '工作台快捷入口' : '所选组合'}>
    {(Object.keys(screens) as NativeScreen[]).map(key => {
      const [label, Icon] = screens[key];
      return !compact && key === 'overview' ? null :
        <button type="button" key={key} aria-pressed={key === (compact ? screen : tool)} onClick={() => navigate(key)}>
          {compact && <Icon size={19} aria-hidden="true" />}{label}
          {key === 'task' && (plans.length > 0 || tasks.some(job => job.locked)) && <i className="cxw-dot" aria-hidden="true" />}
        </button>;
    })}
  </nav>;
  return <div ref={ref} className="cx-workbench ns-workspace-box" data-compact={compact}>
    <div className="cxw-grid ns-workspace">
      <NativePositionIndex {...props} />
      {props.market}
      <aside className="cxw-inspector" aria-label="组合操作">
        {!compact && nav}
        <div className="cxw-scroll">
          <div hidden={tool !== 'trade'}>{props.children}</div>
          {tool === 'task' && <section id="native-task" tabIndex={-1} className="cxw-task">
            <h3>本组任务</h3>
            {stale && <small className="ns-warn-text">上次状态 · 等待刷新</small>}
            {!tasks.length && !plans.length && <div className="cxw-empty">本组暂无任务和运行规则</div>}
            {plans.map(rule => <button key={rule.id} type="button" className="cxw-link"
              onClick={() => focusSpreadSection('native-rule-' + rule.id)}>规则 {rule.id.slice(0, 8)} · {rule.status} <ChevronRight size={14} /></button>)}
            {tasks.map(job => <div className="cxw-line" key={job.id}>
              <span>{job.action === 'open' ? '开仓' : '平仓'} · {job.id.slice(0, 8)}</span>
              <b>{JOB_STATUS[job.status] ?? job.status}</b>
            </div>)}
            <button className="cxw-outline" type="button" onClick={() => focusSpreadSection('native-jobs')}>全部任务与历史</button>
            <button className="cxw-link" type="button" onClick={() => focusSpreadSection('native-rules')}>管理自动规则</button>
          </section>}
          {tool === 'risk' && <section id="native-risk" tabIndex={-1} className="cxw-risk">
            <h3>持仓风险</h3>
            {!pairs.length && <small>{positionsSynced(portfolio, stale) ? '本组暂无配对持仓' : '持仓待同步'}</small>}
            {pairs.map(pair => <div className="ns-risk" key={pair.id}>
              <strong>{pair.symbol} · 配对 {formatNativeQty(pair.matchedQuantity)} {pair.base}</strong>
              {(!nativeLegLive(portfolio, pair.long, stale) || !nativeLegLive(portfolio, pair.short, stale)) &&
                <small className="ns-warn-text">上次持仓 · 等待刷新</small>}
              {pair.netQuantity !== '0' && <small className="ns-warn-text">净敞口 {formatNativeQty(pair.netQuantity)} {pair.base}</small>}
              {[pair.long, pair.short].map(leg => <div key={leg.venue}>
                <b>{VENUE_NAMES[leg.venue]} · {leg === pair.long ? '多' : '空'}</b>
                <p>均价 {formatNativePrice(leg.entryPrice)} · 强平价 {formatNativePrice(leg.liquidationPrice)} {leg.quoteCurrency}</p>
              </div>)}
              <span>开仓 {formatNativePercent(pair.entrySpreadPercent, true)} · 标记 {formatNativePercent(pair.markSpreadPercent, true)}</span>
              <button className="cxw-link" type="button" onClick={() => focusSpreadSection('native-pair-' + pair.id)}>查看持仓明细</button>
            </div>)}
            <button className="cxw-outline" type="button" onClick={() => focusSpreadSection('native-positions')}>全部持仓与未配对腿</button>
            <button className="cxw-link" type="button" onClick={() => focusSpreadSection('native-assets')}>资产与保证金</button>
          </section>}
        </div>
      </aside>
      {props.records}
    </div>
    {compact && nav}
  </div>;
}

// 仅定位同一快照中的明细行。筛选、查看持仓不切换正在编辑或预览的委托。
function NativePositionIndex({ portfolio, rules, selected, stale, locked, choose, navigate }: WorkspaceProps) {
  const [query, search] = useState('');
  const [filter, select] = useState<keyof typeof groups>('all');
  const [expanded, expand] = useState(false);
  const { pairs, unmatched } = portfolio;
  const total = pairs.length + unmatched.length + rules.length;
  const matches = (item: NativePair) => selectedPair(selected, item);
  const switchButton = (item: NativePair) => {
    const pair = nativePair(item.symbol, item.longVenue, item.shortVenue);
    return pair && !matches(pair) && <button className="cxw-link ns-select" type="button" disabled={locked || stale}
      onClick={() => { choose(pair); expand(false); }}>切换至此组合</button>;
  };
  const term = query.trim().toLowerCase();
  const include = (group: keyof typeof groups, name: string, ...venues: Venue[]) =>
    (filter === 'all' || filter === group) && [name, ...venues.map(v => VENUE_NAMES[v])].some(value => value.toLowerCase().includes(term));
  const entries = [
    ...pairs.flatMap(pair => {
      if (!include('pair', pair.symbol, pair.longVenue, pair.shortVenue)) return [];
      const live = nativeLegLive(portfolio, pair.long, stale) && nativeLegLive(portfolio, pair.short, stale);
      const issue = pair.adlStatus === 'pending' ? 'ADL 处理中' : !live ? '持仓待核'
        : pair.netQuantity !== '0' ? '两腿不等量' : pair.rulePhase === 'review' ? '规则待核' : null;
      return [<article key={pair.id} data-selected={pair.tradableNative && matches(pair)}>
        <button type="button" className="cxw-summary" onClick={() => focusSpreadSection('native-pair-' + pair.id)}>
        <strong>{pair.symbol}</strong><span className={issue ? 'ns-warn-text' : ''}>{issue ?? (pair.ruleId ? '规则持仓' : '配对')}</span>
        <NativeDirections {...pair} />
        <small>配对量 {formatNativeQty(pair.matchedQuantity)} {pair.base}{pair.crossSettlement && ' · 跨币结算'}</small>
        <ChevronRight size={15} aria-hidden="true" />
      </button>{pair.tradableNative && switchButton(pair)}</article>];
    }),
    ...unmatched.flatMap((leg, index) => {
      if (!include('single', leg.symbol, leg.venue)) return [];
      const live = nativeLegLive(portfolio, leg, stale);
      return [<article key={singleRowKey(leg)}><button className="cxw-summary" type="button" onClick={() => focusSpreadSection('native-single-' + index)}>
        <strong>{leg.symbol}</strong><span className={live && leg.manual ? '' : 'ns-warn-text'}>
          {!live ? '持仓待核' : leg.manual ? '手动持仓' : '单腿待核'}</span>
        <span className="ns-directions"><Direction venue={leg.venue} side={leg.side} />{leg.accountId}</span>
        <small>未配对 {formatNativeQty(leg.quantity)} {leg.base}</small><ChevronRight size={15} aria-hidden="true" />
      </button></article>];
    }),
    ...rules.flatMap(({ id, ticket, status, review }) => !include('rule', ticket.symbol, ticket.longVenue, ticket.shortVenue) ? [] :
      [<article key={'rule-' + id} data-selected={matches(ticket)}>
        <button className="cxw-summary" type="button" onClick={() => focusSpreadSection('native-rule-' + id)}>
        <strong>{ticket.symbol}</strong><span className={review ? 'ns-warn-text' : ''}>规则</span>
        <NativeDirections {...ticket} />
        <small>{status}{stale && ' · 上次状态'}</small><ChevronRight size={15} aria-hidden="true" />
      </button>{switchButton(ticket)}</article>]),
  ];
  return <aside className="cxw-list ns-index" aria-label="持仓与规则速查">
    <div className="cxw-line cxw-list-title">
      <h2>组合 <span>{total}</span></h2>
      <button type="button" className="cxw-link" onClick={() => navigate('trade')}><Plus size={15} />自选双腿</button>
    </div>
    <button type="button" className="ns-index-toggle" aria-expanded={expanded} aria-controls="native-index"
      aria-label={'持仓与规则 · 切换组合 · ' + (normalizeNativeSymbol(selected.symbol) ?? '未选合约')}
      onClick={() => expand(!expanded)}>
      <strong>{normalizeNativeSymbol(selected.symbol) ?? '选择合约'}</strong>
      <ChevronDown size={15} aria-hidden="true" />
      <NativeDirections {...selected} />
    </button>
    <div id="native-index" data-expanded={expanded}>
      <label className="ns-search"><Search size={16} aria-hidden="true" />
        <input type="search" placeholder="搜索合约或交易所" aria-label="搜索合约或交易所" value={query} onChange={e => search(e.target.value)} />
      </label>
      <div role="group" className="cxw-tabs" aria-label="速查范围">
        {(Object.keys(groups) as (keyof typeof groups)[]).map(key =>
          <button type="button" key={key} aria-pressed={filter === key} onClick={() => select(key)}>{groups[key]}</button>)}
      </div>
      <div className="cxw-items ns-index-items">
        {entries.length ? entries : !total && !term && filter === 'all' ? <div className="cxw-empty">
          <span>{positionsSynced(portfolio, stale) ? '暂无持仓和运行规则' : '等待持仓与规则'}</span>
          <button className="cxw-link" type="button" onClick={() => navigate('trade')}>选择合约与方向</button>
        </div> : <div>没有匹配的记录
          <button className="spread-shortcut" type="button" onClick={() => { search(''); select('all'); }}>清除筛选</button>
        </div>}
      </div>
    </div>
  </aside>;
}
