import { lazy, Suspense, useState, type ReactNode } from 'react';
import { ChevronDown, SlidersHorizontal } from 'lucide-react';
import { baseCoinOf, PAIR_PRESETS, pairKey, quoteCoinOf, samePair } from '../../../src/crossex/pair.ts';
import type { PairConfig, PortfolioRow } from '../../../src/crossex/types.ts';
import { LazyBoundary } from '../LazyBoundary.tsx';
import { VENUE } from './crossex-form.ts';
import { VenueMark } from './VenueMark.tsx';
import { portfolioTitle } from './portfolio-form.ts';

const CrossExCustomPairPanel = lazy(() => import('./CrossExCustomPairPanel.tsx').then(m => ({ default: m.CrossExCustomPairPanel })));

export function CrossExPairBar({ pair, history, disabled, onSelect, children }: {
  pair: PairConfig;
  history: PortfolioRow[];
  disabled: boolean;
  onSelect: (next: PairConfig) => void;
  children: ReactNode;
}) {
  const [open, setOpen] = useState<'presets' | 'custom' | 'history' | null>(null);
  const { legA, legB } = pair;
  const sameBase = baseCoinOf(legA.symbol) === baseCoinOf(legB.symbol);
  const sameQuote = quoteCoinOf(legA.symbol) === quoteCoinOf(legB.symbol);
  const title = sameBase && sameQuote ? baseCoinOf(legA.symbol) + ' / ' + quoteCoinOf(legA.symbol)
    : [legA, legB].map(leg => baseCoinOf(leg.symbol) + (sameQuote ? '' : '/' + quoteCoinOf(leg.symbol))).join(' × ');

  return <header className="cx-header" aria-label="双腿组合切换">
    <div className="cx-instrument">
      <h1>{title}</h1>
      {[legA, legB].map(leg => <span key={leg.symbol} className={leg.side === 'LONG' ? 'cx-up' : 'cx-down'}>
        <VenueMark venue={leg.venue} /><b>{leg.side === 'LONG' ? '多' : '空'}</b> {VENUE[leg.venue]}{!sameBase && ' ' + baseCoinOf(leg.symbol)}
      </span>)}
      <small>1:{pair.ratio} {pair.ratioMode === 'notional' ? '名义' : '数量'}</small>
    </div>
    <div className="toolbar cx-pair-tools">
      <button className="button secondary" type="button" disabled={disabled} aria-expanded={open === 'presets'}
        onClick={() => setOpen(open === 'presets' ? null : 'presets')}>
        切换组合 <ChevronDown size={14} aria-hidden="true" />
      </button>
      <button type="button" className="button secondary" disabled={disabled} aria-expanded={open === 'custom'}
        onClick={() => setOpen(open === 'custom' ? null : 'custom')}>
        <SlidersHorizontal size={14} aria-hidden="true" /> 自定义
      </button>
      {history.length > 0 && <button className="button secondary" type="button" disabled={disabled} aria-expanded={open === 'history'}
        onClick={() => setOpen(open === 'history' ? null : 'history')}>
        历史组合 {history.length} <ChevronDown size={14} aria-hidden="true" />
      </button>}
    </div>
    {children}
    {open === 'history' && history.length > 0 && <div className="cx-preset-row cx-past-pairs" role="group" aria-label="历史组合">
      {history.map(row => <button key={row.key} type="button" disabled={disabled} aria-pressed={samePair(row.pair, pair)}
        onClick={() => { setOpen(null); onSelect(row.pair); }}>
        {portfolioTitle(row.pair)}{row.saved && ' · 已收藏'}
      </button>)}
    </div>}
    {open === 'presets' && <div className="cx-preset-row">
      {PAIR_PRESETS.map(p => (
        <button key={p.id} type="button" disabled={disabled} aria-pressed={samePair(p, pair)}
          onClick={() => { setOpen(null); onSelect(p); }}>{p.label}</button>
      ))}
    </div>}
    {open === 'custom' && <PairPicker pair={pair} disabled={disabled} onSelect={onSelect} onClose={() => setOpen(null)} />}
  </header>;
}

export function PairPicker({ pair, disabled, onSelect, onClose }: {
  pair: PairConfig; disabled: boolean; onSelect: (next: PairConfig) => void; onClose: () => void;
}) {
  return <LazyBoundary what="自定义双腿选择器" className="panel-note err" onDismiss={onClose} dismissLabel="关闭">
    <Suspense fallback={<small className="muted" role="status">正在载入自定义组合目录…</small>}>
      <fieldset className="cx-picker" disabled={disabled}>
        <CrossExCustomPairPanel key={pairKey(pair)} pair={pair} onSelect={onSelect} onClose={onClose} />
      </fieldset>
    </Suspense>
  </LazyBoundary>;
}
