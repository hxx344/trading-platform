import { lazy, Suspense, useContext, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { Columns2, Layers, X } from 'lucide-react';
import { type Route } from '../route-parse.ts';
import { tabHref } from '../workspace-nav.ts';
import { nativeSpreadHref } from '../native-pair-route.ts';
import { NativeTabContext } from '../native-spread/native-tab-draft.ts';
import { StatePanel } from '../StateViews.tsx';
import { LazyBoundary } from '../LazyBoundary.tsx';
import { DeskSelection, type Channel, type DeskStatus, type Selection } from './selection.ts';
import { DeskOverlay } from './active.ts';
import { CrossTabContext } from './cross-tab.ts';
import './arbitrage.css';

const Native = lazy(() => import('../native-spread/NativeSpreadPage.tsx'));
const Cross = lazy(() => import('../crossex/CrossExPage.tsx').then(m => ({ default: m.CrossExPage })));
const Comparison = lazy(() => import('./panels.ts').then(m => ({ default: m.Comparison })));
const Overview = lazy(() => import('./panels.ts').then(m => ({ default: m.Overview })));
const Transfer = lazy(() => import('./panels.ts').then(m => ({ default: m.Transfer })));

type Props = {
  route: Extract<Route, { page: Channel }>;
  native: boolean;
  nativeWritable: boolean;
  cross: boolean;
  hasPerpetualMonitor: boolean;
  hasVarScreener: boolean;
  retired: boolean;
  onExpired: () => void;
};
const names = { 'native-spread': '原生跨所', crossex: 'CrossEx' };
const titles = { overview: '持仓、任务与记录', compare: '双通道对比', transfer: '切换通道' };

function Overlay({ title, onClose, children }: { title: string; onClose: () => void; children: ReactNode }) {
  const ref = useRef<HTMLDialogElement>(null);
  useLayoutEffect(() => {
    const el = ref.current!;
    el.showModal();
    return () => el.close();
  }, []);
  return <dialog ref={ref} aria-label={title} className="arb-dialog"
    onCancel={e => { e.preventDefault(); onClose(); }}>
    <header><h2>{title}</h2><button type="button" aria-label="关闭窗口" onClick={onClose}><X size={18} /></button></header>
    <LazyBoundary what={title}>
      <Suspense fallback={<StatePanel kind="loading" title="正在核对通道数据…" />}>{children}</Suspense>
    </LazyBoundary>
  </dialog>;
}

export default function ArbitrageDesk({ route, native, nativeWritable, cross, onExpired, retired, hasPerpetualMonitor, hasVarScreener }: Props) {
  const [desk, publish] = useState<DeskStatus | null>(null);
  const selection = desk?.selection ?? null;
  // A denied directory read revokes draft revisions. Keep side panels and navigation out of any in-flight command.
  const wait = desk?.busy
    ? (route.page === 'crossex' ? 'CrossEx 请求处理中，请稍后再切换或对比' : '原生跨所请求处理中，请稍后再切换或对比')
    : undefined;
  const [panel, show] = useState<keyof typeof titles | null>(null);
  const [revision, reset] = useState(0);
  const nativeTab = useContext(NativeTabContext);
  const crossTab = useContext(CrossTabContext);
  const href = tabHref(route);
  const [resume] = useState(() => route.page === 'crossex' && (crossTab?.resumeHref === href || crossTab?.transferHref === href));
  const [selected, select] = useState(() => {
    if (route.page !== 'crossex' || !crossTab) return;
    if (crossTab.focus && !route.contracts) return crossTab.focus;
    // A tab click restores its last actual selection. A verified channel transfer
    // may restore plain inputs for the imported pair, never redirect the URL to another pair.
    if (crossTab.resumeHref === href && crossTab.lastHref === href) return crossTab.lastPair;
  });
  useLayoutEffect(() => {
    if (crossTab) { crossTab.focus = undefined; crossTab.resumeHref = crossTab.transferHref = null; }
  }, [crossTab]);
  const channel = route.page;
  const enabled = channel === 'crossex' ? cross : native;
  const target = channel === 'crossex' ? 'native-spread' : 'crossex';
  const both = native && cross && !retired;
  const close = () => show(null);
  function go(href: string) {
    close();
    if (location.hash === href) reset(n => n + 1);
    else location.hash = href;
  }
  function choose(next: Channel) {
    if (next === channel) return close();
    if (!enabled) return go('#/' + next);
    show('transfer');
  }
  function open(item: Selection) {
    if (wait) return;
    if (item.channel === 'native-spread' && native) {
      if (nativeTab) nativeTab.resumeHref = null;
      go(nativeSpreadHref(item.pair));
    }
    if (item.channel === 'crossex' && cross && crossTab) {
      // A portfolio row can have a short A leg or a custom ratio. Keep that exact
      // engine-owned pair in memory, never encode an approximation in a spread URL.
      crossTab.resumeHref = crossTab.transferHref = null;
      if (route.page === 'crossex' && !route.contracts) {
        crossTab.focus = undefined;
        select(item.pair);
        reset(n => n + 1);
        return close();
      }
      crossTab.focus = item.pair;
      go('#/crossex');
    }
  }
  const dialog = !retired && panel && <Overlay title={titles[panel]} onClose={close}>
    {panel === 'overview' ? <Overview native={native} cross={cross} busyReason={wait} onExpired={onExpired} onOpen={open} />
      : !both ? <p role="status">两通道均启用后可核对组合。</p>
      : wait ? <p role="status">{wait}</p>
      : panel === 'transfer' ? <Transfer selection={selection} target={target} onExpired={onExpired} go={go} />
      : selection ? <Comparison selection={selection} onExpired={onExpired} onSelect={choose} />
      : <p role="status">当前组合尚未核实，无法对比。</p>}
  </Overlay>;
  const inQuotes = enabled && channel === 'crossex' && !!selection;
  return <div className="arb-desk" data-channel={channel}>
    <div className="arb-toolbar">
      <nav aria-label="套利通道">
        {(['native-spread', 'crossex'] as const).map(key => {
          const off = !(key === 'crossex' ? cross : native);
          const reason = key !== channel ? wait : undefined;
          return <button key={key} type="button" aria-pressed={key === channel} disabled={off || retired || !!reason}
            title={reason} aria-description={reason}
            onClick={() => choose(key)}>{names[key]}{off && <small>已关闭</small>}</button>;
        })}
      </nav>
      <button type="button" onClick={() => show('compare')} disabled={!both || !selection || !!wait}
        aria-label="双通道对比" aria-description={wait} title={wait ?? (both ? '比较相同数量的两腿开仓成本' : '需要同时启用原生跨所与 CrossEx')}>
        <Columns2 size={16} aria-hidden="true" />{wait ? '请求处理中' : '双通道对比'}</button>
      <button type="button" disabled={retired} onClick={() => show('overview')}>
        <Layers size={16} aria-hidden="true" />持仓与任务</button>
    </div>
    <DeskSelection value={publish}><DeskOverlay value={inQuotes ? dialog : null}>
      <LazyBoundary key={revision} what={names[channel]}>
        <Suspense fallback={<StatePanel kind="loading" title={'正在加载' + names[channel] + '…'} />}>
          {!enabled ? <StatePanel kind="empty" title={names[channel] + '已关闭'} detail="请选择已启用的通道，或在设置中重新开启。">
            <a className="button primary" href="#/settings">前往模块开关</a>
          </StatePanel> : route.page === 'native-spread'
            ? <Native writable={nativeWritable} pair={route.pair} hasPerpetualMonitor={hasPerpetualMonitor} hasVarScreener={hasVarScreener} onExpired={onExpired} />
            : <Cross contracts={route.contracts} selected={selected} resume={resume} retired={retired} onExpired={onExpired} />}
        </Suspense>
      </LazyBoundary>
    </DeskOverlay></DeskSelection>
    {!inQuotes && dialog}
  </div>;
}
