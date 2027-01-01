import { useState } from 'react';
import { Search } from 'lucide-react';
import { currentTaskAccount } from '../crossex/crossex-display.ts';
import { DEFAULT_DRAFT } from '../crossex/crossex-drafts.ts';
import { useCrossExRead } from '../crossex/use-crossex-read.ts';
import { validSessionScope } from '../domain-trade-requests.ts';
import { LazyBoundary } from '../LazyBoundary.tsx';
import { readAccessDenied, readFailure, type ResourceSnapshot } from '../live-resource.ts';
import { advanceNativePortfolio, nativeReadState } from '../native-spread/native-spread-form.ts';
import { useDiscardNativeDraftOnDenial } from '../native-spread/native-tab-draft.ts';
import { Callout } from '../StateViews.tsx';
import { useCoarseNow, useLiveResource } from '../use-live-resource.ts';
import { useActiveCross } from './active.ts';
import { crossRows, nativeRows, sections, type NativeSnapshot, type OverviewRow, type Section } from './overview.ts';
import type { Channel, Selection } from './selection.ts';
import './overview.css';

interface Props {
  native: boolean;
  cross: boolean;
  busyReason?: string;
  onExpired: () => void;
  onOpen: (selection: Selection) => void;
}

const sources = { all: '全部通道', 'native-spread': '原生跨所', crossex: 'CrossEx' };
type Filter = Pick<Props, 'busyReason' | 'onExpired' | 'onOpen'> & { section: Section; term: string };
const time = new Intl.DateTimeFormat('zh-CN', {
  timeZone: 'Asia/Shanghai', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false,
});

function Group({ source, rows, section, term, busyReason, onOpen, resource, locked, note }: Filter & {
  source: Channel; rows: OverviewRow[]; resource: ResourceSnapshot<unknown>; locked?: string; note?: string;
}) {
  const blocked = readFailure(resource) || (resource.status !== 'ready' || resource.resuming ? '正在核对最新状态…' : locked);
  const list = rows.filter(row => [row.title, row.detail, row.status].some(s => s.toLowerCase().includes(term)));
  return <section className="arb-group" aria-label={sources[source] + sections[section]}>
    <h3>{sources[source]} {!blocked && <small>{list.length} 条</small>}</h3>
    {blocked && <Callout tone={resource.status === 'loading' ? 'info' : 'warning'}>{blocked}</Callout>}
    {!blocked && note && <p>{note}</p>}
    {!blocked && !list.length && !note && <p>{term ? '没有匹配项' : '当前快照暂无' + sections[section]}</p>}
    {!blocked && list.map(({ id, title, status, attention, detail, at, selection }) =>
      <article key={id}>
        <div><strong>{title}</strong><small>{detail}</small></div>
        <div data-attention={!!attention}>{status}{at && Number.isFinite(at) ? <small>{time.format(at)}</small> : null}</div>
        {selection && <button className="button secondary" type="button" disabled={!!busyReason} title={busyReason}
          aria-label={`查看${sources[source]}组合 ${title}`}
          onClick={() => onOpen(selection)}>查看组合</button>}
      </article>)}
  </section>;
}

function NativeGroup(props: Filter) {
  const resource = useLiveResource<NativeSnapshot>('/api/native-spread/state', { intervalMs: 3000, onExpired: props.onExpired });
  useDiscardNativeDraftOnDenial(resource.error);
  const { data, receivedAt } = resource;
  const now = useCoarseNow(1000, receivedAt);
  const portfolio = data?.portfolio && advanceNativePortfolio(data.portfolio, receivedAt, now);
  const locked = !data || readAccessDenied(resource.error) ? '原生执行状态不可用'
    : receivedAt == null || now - receivedAt > 12_000 ? '原生执行状态已过期' : undefined;
  const incomplete = portfolio && (!portfolio.summary.complete || portfolio.accounts.some(account =>
    nativeReadState(account.positions, false, portfolio.now, 2 * portfolio.readEveryMs + portfolio.timeoutMs) !== 'live'));
  const note = data?.error || (props.section !== 'positions' ? undefined : !data?.venues.length ? '尚未绑定原生交易账户'
    : !portfolio ? '暂无持仓快照' : incomplete ? '部分账户持仓待核，数量为最近读数' : undefined);
  return <Group {...props} source="native-spread" resource={resource} locked={locked} note={note}
    rows={data && !locked ? nativeRows({ ...data, portfolio }, props.section) : []} />;
}

type CrossRead = Pick<ReturnType<typeof useCrossExRead>, 'resource' | 'state' | 'switching' | 'stale' | 'now'>;
function CrossGroup({ read, routineKey, ...props }: Filter & { read: CrossRead; routineKey?: string }) {
  const { resource, state, now } = read;
  const locked = !state || readAccessDenied(resource.error) || !validSessionScope(state.sessionScope) ? 'CrossEx 会话待核'
    : read.switching ? '正在核对组合…' : read.stale ? 'CrossEx 快照已过期' : undefined;
  const note = !state?.configured ? '尚未连接 CrossEx 专户' : state.accountError ||
    (!currentTaskAccount(state, now) ? '账户快照待核' : !state.portfolio ? '仅有单任务视图，无法核对全部组合' : undefined);
  return <Group {...props} source="crossex" resource={resource} locked={locked} note={note}
    rows={state && !locked ? crossRows(state, props.section, now, routineKey) : []} />;
}

function ReadCrossGroup(props: Filter) {
  const read = useCrossExRead(DEFAULT_DRAFT, false, props.onExpired, false, false);
  return <CrossGroup {...props} read={read} />;
}

export function Overview({ native, cross, busyReason, onExpired, onOpen }: Props) {
  const active = useActiveCross();
  const [section, choose] = useState<Section>('positions');
  const [source, filter] = useState<keyof typeof sources>('all');
  const [query, search] = useState('');
  const selected = native && cross ? source : 'all';
  const props = { section, term: query.trim().toLowerCase(), busyReason, onExpired, onOpen };
  return <div className="arb-overview">
    <div className="arb-filters">
      <div role="group" aria-label="记录类型">
        {(Object.keys(sections) as Section[]).map(key =>
          <button type="button" key={key} aria-pressed={section === key} onClick={() => choose(key)}>{sections[key]}</button>)}
      </div>
      {native && cross && <div role="group" aria-label="通道筛选">
        {(Object.keys(sources) as (keyof typeof sources)[]).map(key =>
          <button type="button" key={key} aria-pressed={source === key} onClick={() => filter(key)}>{sources[key]}</button>)}
      </div>}
      <label><Search size={16} aria-hidden="true" />
        <input type="search" value={query} aria-label="筛选合约、交易所或状态" placeholder="合约、交易所或状态"
          onChange={event => search(event.target.value)} /></label>
    </div>
    <p>{section === 'positions' ? '原生按账户配对。CrossEx 按组合账本列示，正数表示做多，负数表示做空。'
      : section === 'tasks' ? '请回原通道核查和操作。时间为北京时间。'
      : '仅列原生近期结束的规则和任务，以及 CrossEx 各组合当前保留的已结束任务。时间为北京时间。'}</p>
    {native && selected !== 'crossex' && <LazyBoundary what="原生跨所记录">
      <NativeGroup {...props} />
    </LazyBoundary>}
    {cross && selected !== 'native-spread' && <LazyBoundary what="CrossEx 记录">
      {active ? <CrossGroup {...props} read={active} routineKey={active.routine ? active.activeKey : undefined} />
        : <ReadCrossGroup {...props} />}
    </LazyBoundary>}
  </div>;
}
