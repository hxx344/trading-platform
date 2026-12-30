import { useState } from 'react';
import { Activity, ArrowLeftRight, ChevronDown, ChevronRight, History, Rows3, Search, ShieldCheck, SlidersHorizontal, Wallet, WalletCards } from 'lucide-react';
import { VENUE_NAMES, type Venue } from '../../../src/contracts.ts';
import type { NativePair } from '../../../src/native-contracts.ts';
import type { NativePortfolioView, NativeUnmatchedPosition } from '../../../src/dual-leg/native-portfolio.ts';
import { normalizeNativeSymbol } from '../../../src/live/native-symbols.ts';
import { focusSpreadSection, SpreadVenue } from '../SpreadDesk.tsx';
import { formatNativeQty, nativeLegLive, nativeReadState } from './native-spread-form.ts';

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

export function NativeWorkspaceNav({ pairs, rules, jobs, adl, attention }: {
  pairs: number; rules: number; jobs: number; adl: boolean; attention: number;
}) {
  return <nav className="ns-route" aria-label="原生跨所工作区">
    {([
      ['details', '行情', Activity], ['ticket', '委托', Rows3], ['positions', '持仓', Wallet, pairs],
      ['rules', '规则', SlidersHorizontal, rules], ['jobs', '任务', History, jobs], ['assets', '资产', WalletCards],
      ['adl', 'ADL', ShieldCheck],
    ] as const).map(([id, label, Icon, count]) => id === 'adl' && !adl ? null :
      <button key={id} className="spread-shortcut" type="button" aria-controls={'native-' + id}
        onClick={() => id === 'ticket' ? focusNativeTicket() : focusSpreadSection('native-' + id)}>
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

// 仅定位同一快照中的明细行。筛选、查看持仓不切换正在编辑或预览的委托。
export function NativePositionIndex({ portfolio, rules, selected, stale }: {
  portfolio: NativePortfolioView; rules: RuleLink[]; selected: NativePair; stale: boolean;
}) {
  const [query, search] = useState('');
  const [filter, select] = useState<keyof typeof groups>('all');
  const [expanded, expand] = useState(false);
  const { pairs, unmatched } = portfolio;
  const total = pairs.length + unmatched.length + rules.length;
  if (!total) return null;
  const symbol = normalizeNativeSymbol(selected.symbol);
  const matches = (item: NativePair) => item.symbol === symbol
    && item.longVenue === selected.longVenue && item.shortVenue === selected.shortVenue;
  const term = query.trim().toLowerCase();
  const include = (group: keyof typeof groups, name: string, ...venues: Venue[]) =>
    (filter === 'all' || filter === group) && [name, ...venues.map(v => VENUE_NAMES[v])].some(value => value.toLowerCase().includes(term));
  const entries = [
    ...pairs.flatMap(pair => {
      if (!include('pair', pair.symbol, pair.longVenue, pair.shortVenue)) return [];
      const live = nativeLegLive(portfolio, pair.long, stale) && nativeLegLive(portfolio, pair.short, stale);
      const issue = pair.adlStatus === 'pending' ? 'ADL 处理中' : !live ? '持仓待核'
        : pair.netQuantity !== '0' ? '两腿不等量' : pair.rulePhase === 'review' ? '规则待核' : null;
      return [<button type="button" key={pair.id} data-match={matches(pair)} onClick={() => focusSpreadSection('native-pair-' + pair.id)}>
        <strong>{pair.symbol}</strong><span className={issue ? 'ns-warn-text' : ''}>{issue ?? (pair.ruleId ? '规则持仓' : '配对')}</span>
        <NativeDirections {...pair} />
        <small>配对量 {formatNativeQty(pair.matchedQuantity)} {pair.base}{pair.crossSettlement && ' · 跨币结算'}</small>
        <ChevronRight size={15} aria-hidden="true" />
      </button>];
    }),
    ...unmatched.flatMap((leg, index) => {
      if (!include('single', leg.symbol, leg.venue)) return [];
      const live = nativeLegLive(portfolio, leg, stale);
      return [<button key={singleRowKey(leg)} type="button" onClick={() => focusSpreadSection('native-single-' + index)}>
        <strong>{leg.symbol}</strong><span className={live && leg.manual ? '' : 'ns-warn-text'}>
          {!live ? '持仓待核' : leg.manual ? '手动持仓' : '单腿待核'}</span>
        <span className="ns-directions"><Direction venue={leg.venue} side={leg.side} />{leg.accountId}</span>
        <small>未配对 {formatNativeQty(leg.quantity)} {leg.base}</small><ChevronRight size={15} aria-hidden="true" />
      </button>];
    }),
    ...rules.flatMap(({ id, ticket, status, review }) => !include('rule', ticket.symbol, ticket.longVenue, ticket.shortVenue) ? [] :
      [<button key={'rule-' + id} type="button" data-match={matches(ticket)} onClick={() => focusSpreadSection('native-rule-' + id)}>
        <strong>{ticket.symbol}</strong><span className={review ? 'ns-warn-text' : ''}>规则</span>
        <NativeDirections {...ticket} />
        <small>{status}{stale && ' · 上次状态'}</small><ChevronRight size={15} aria-hidden="true" />
      </button>]),
  ];
  return <aside className="ns-index" aria-label="持仓与规则速查">
    <h2>持仓与规则 <small>{total}</small></h2>
    <button type="button" className="ns-index-toggle" aria-expanded={expanded} aria-controls="native-index"
      onClick={() => expand(!expanded)}>
      <Search size={16} aria-hidden="true" />持仓与规则
      <small>{pairs.length} 组配对 · {unmatched.length} 条单腿 · {rules.length} 条规则</small>
      <ChevronDown size={15} aria-hidden="true" />
    </button>
    <div id="native-index" data-expanded={expanded}>
      <label className="ns-search"><Search size={16} aria-hidden="true" />
        <input type="search" placeholder="搜索合约或交易所" aria-label="搜索合约或交易所" value={query} onChange={e => search(e.target.value)} />
      </label>
      <div role="group" aria-label="速查范围">
        {(Object.keys(groups) as (keyof typeof groups)[]).map(key =>
          <button type="button" key={key} aria-pressed={filter === key} onClick={() => select(key)}>{groups[key]}</button>)}
      </div>
      <div className="ns-index-items">
        {entries.length ? entries : <div>没有匹配的记录
          <button className="spread-shortcut" type="button" onClick={() => { search(''); select('all'); }}>清除筛选</button>
        </div>}
      </div>
    </div>
  </aside>;
}
