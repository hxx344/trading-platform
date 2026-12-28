// DEX 价差页（#/varlighter，docs/varlighter.md 第 10 节、docs/dexspread.md 第 7 节、docs/frontend.md《DEX 价差页》）。
// v0.237.0 精简为总览（配对表，唯一的启停入口）、实盘（总开关、持仓、成交）、设置（凭据、参数、配对、录制、采集）、自适应套利；v0.238.0 加回预测挂单与下单测速；
// 资产页签（各实盘账户的资产与权益、盈亏曲线，docs/dexspread.md 第 75 节）。
// 页签在地址里，刷新或分享链接回到同一处；已去掉的子页地址回到总览。
import './varlighter.css';
import { Suspense, lazy, memo, useCallback, useDeferredValue, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { useListFilters } from '../shared/use-list-filters.ts';
import { LazyBoundary } from '../LazyBoundary.tsx';
import { clock } from '../labels.ts';
import { useDialogGuard } from '../AppDialog.tsx';
import { Callout, StatePanel, TableEmpty } from '../StateViews.tsx';
import { useLiveResource } from '../use-live-resource.ts';
import { readFailure } from '../live-resource.ts';
import type { OrphanRow, PositionSummary, StateRow, StateView } from '../../../src/varlighter/views.ts';
import { Badge, useWrite } from './parts.tsx';
import { OverviewChart } from './OverviewChart.tsx';
import { DexCommandRecovery } from './DexCommandRecovery.tsx';
import { dexCommand } from './dex-trade-requests.ts';
import {
  IDENTITY_LABELS, LIVE_STATE_LABELS, OVERVIEW_PAGE_SIZE, VARLIGHTER_AGENT_CHECK_TIMEOUT_MS, VARLIGHTER_BASE, VARLIGHTER_TABS, age, baselineMissing, bps, directionShort, directionSides, entryProgress, gateNote, isLegacyUnlinked, isVarPair,
  matchesQuery, overviewRowMatchesEnabled, paginateOverviewRows, pairModeBody, pairModeConfirmOptions, pairStrategyMode, parseState, plain, sampleStale, signal, signedUsd, sortRows, varLighterHref, venueShort,
  type PairStrategyMode, type VarLighterTab,
} from './varlighter-form.ts';

const loadArb = () => import('./VarLighterArb.tsx');
const loadReady = () => import('./VarLighterReady.tsx');
const loadLive = () => import('./VarLighterLive.tsx');
const loadMaker = () => import('./VarLighterMaker.tsx');
const loadOrderBench = () => import('./VarLighterOrderBench.tsx');
const loadAccounts = () => import('./VarLighterAccounts.tsx');
const VarLighterArb = lazy(() => loadArb().then(m => ({ default: m.VarLighterArb })));
const VarLighterReady = lazy(() => loadReady().then(m => ({ default: m.VarLighterReady })));
const VarLighterLive = lazy(() => loadLive().then(m => ({ default: m.VarLighterLive })));
const VarLighterMaker = lazy(() => loadMaker().then(m => ({ default: m.VarLighterMaker })));
const VarLighterOrderBench = lazy(() => loadOrderBench().then(m => ({ default: m.VarLighterOrderBench })));
const VarLighterAccounts = lazy(() => loadAccounts().then(m => ({ default: m.VarLighterAccounts })));

const STATE_PATH = `${VARLIGHTER_BASE}/state`;
// 两腿都是行情流的配对启用后 5 秒一个样本，页面跟着 5 秒读一次；自适应套利、预测挂单、下单测速与资产自己读数据，页头状态 30 秒刷新一次即可。
const STATE_REFRESH_MS = 5_000;
const STATE_BACKGROUND_REFRESH_MS = 30_000;
const INDEPENDENT_TABS = new Set<VarLighterTab>(['arb', 'maker', 'order-bench', 'accounts']);
const READ_TIMEOUT_MS = 15_000;
const TAB_LABELS = Object.fromEntries(VARLIGHTER_TABS.map(item => [item.id, item.label])) as Record<VarLighterTab, string>;

/** 同一路径的订阅共用一次读取，各页签用同样的选项。 */
function useVarLighterState(onExpired: () => void, intervalMs = STATE_REFRESH_MS, enabled = true) {
  return useLiveResource<StateView>(STATE_PATH, { intervalMs, timeoutMs: READ_TIMEOUT_MS, parse: parseState, enabled, onExpired });
}

export function VarLighterPage({ tab, enabled, onExpired }: { tab: VarLighterTab; enabled?: boolean | null; onExpired: () => void }) {
  const independent = INDEPENDENT_TABS.has(tab);
  // While /api/shell is still pending (enabled === null), wait before polling /api/varlighter/* so disabled mode emits zero 404s.
  const shellPending = enabled === null;
  const active = enabled === undefined ? true : enabled === true;
  const live = useVarLighterState(onExpired, independent ? STATE_BACKGROUND_REFRESH_MS : STATE_REFRESH_MS, active);
  const { data, error, status, receivedAt } = live;
  const failure = readFailure(live);

  // 懒加载的页签在首屏 /state 返回前预取 JS 分块，避免串行瀑布。
  useEffect(() => {
    if (!active || data) return;
    if (tab === 'ready') void loadLive().catch(() => {});
    else if (tab === 'settings') void loadReady().catch(() => {});
  }, [tab, data, active]);

  if (enabled === false) {
    return <div className="vl-page" data-varlighter>
      <header className="wb-heading"><div><h1>DEX 价差</h1></div></header>
      <StatePanel
        kind="empty"
        title="DEX 价差服务未开启"
        detail="当前未开启内建 DEX 价差服务（config.json 中已关闭或服务单元已屏蔽）。如需启用，请移除配置中的禁用项后重新部署。"
      />
    </div>;
  }

  if (shellPending) {
    return <div className="vl-page" data-varlighter>
      <header className="wb-heading"><div><h1>DEX 价差</h1></div></header>
      <StatePanel kind="loading" title="读取模块状态中…" />
    </div>;
  }

  const lazyTab = (node: ReactNode) => (
    <LazyBoundary key={tab} what={TAB_LABELS[tab]} className="notice">
      <Suspense fallback={<StatePanel kind="loading" title={`加载${TAB_LABELS[tab]}中…`} />}>{node}</Suspense>
    </LazyBoundary>
  );

  return <div className="vl-page" data-varlighter>
    <header className="wb-heading"><div><h1>DEX 价差</h1></div>{data ? <Health view={data} /> : null}</header>
    <nav className="vl-tabs" aria-label="DEX 价差页签">
      {VARLIGHTER_TABS.map(item => <a key={item.id} href={varLighterHref(item.id)} aria-current={tab === item.id ? 'page' : undefined}>{item.label}</a>)}
    </nav>
    <DexCommandRecovery onChanged={live.refresh} onExpired={onExpired} />
    {failure && data ? <p className="vl-note err" role="status">刷新失败：{failure}（数据停留在 {clock(receivedAt)}）</p> : null}
    {tab === 'arb' ? lazyTab(<VarLighterArb stateView={data ?? undefined} stateFailure={failure} onStateChanged={live.refresh} onExpired={onExpired} />)
      : tab === 'maker' ? lazyTab(<VarLighterMaker onStateChanged={live.refresh} onExpired={onExpired} />)
      : tab === 'order-bench' ? lazyTab(<VarLighterOrderBench onExpired={onExpired} />)
      : tab === 'accounts' ? lazyTab(<VarLighterAccounts onExpired={onExpired} />)
      : !data
      ? status === 'error' || status === 'offline' ? <StatePanel kind="error" title="读取价差模块失败" detail={error?.message ?? '网络离线'} /> : <StatePanel kind="loading" title="加载中…" />
      : tab === 'overview' ? <Overview view={data} signalTime={status === 'ready' ? data.now : null} onChanged={live.refresh} onExpired={onExpired} />
        : tab === 'ready' ? lazyTab(<VarLighterLive part="live" stateView={data} onStateChanged={live.refresh} onExpired={onExpired} />)
          : lazyTab(<VarLighterReady view={data} fresh={status === 'ready'} onChanged={live.refresh} onExpired={onExpired} />)}
  </div>;
}

/** 页头只留一枚数据状态：全部正常时一个绿点，有问题时写几项，悬停看明细（明细在「设置 · 采集状态」）。 */
function Health({ view }: { view: StateView }) {
  const now = view.now, issues: string[] = [];
  let broken = false;
  const varSource = view.sources.var;
  if (varSource.enabled !== false && (varSource.error || !varSource.ok || now - varSource.ok >= 180_000)) { issues.push(`Var ${varSource.error ? `读取失败：${varSource.error}` : '报价过期'}`); broken ||= Boolean(varSource.error); }
  for (const venue of view.sources.venues.filter(item => item.enabled)) {
    const staleDepth = venue.depth.filter(item => item.at === null || item.error !== null || now - item.at > 180_000).length;
    if (!venue.stream?.connected) { issues.push(`${venue.name} 行情流未连接`); broken = true; }
    if (venue.catalog.error) { issues.push(`${venue.name} 目录读取失败`); broken = true; }
    if (staleDepth) issues.push(`${venue.name} ${staleDepth} 个盘口未同步`);
  }
  if (view.settings.global.paused) issues.push('策略已暂停开仓');
  const tone = !issues.length ? 'ok' : broken ? 'bad' : 'warn';
  return <div className="vl-sources" aria-label="数据来源"><span className={`vl-chip ${tone}`} title={issues.join('\n') || undefined}><i />{issues.length ? `${issues.length} 项异常` : '数据正常'}</span></div>;
}

function Overview({ view, signalTime, onChanged, onExpired }: { view: StateView; signalTime: number | null; onChanged: () => Promise<void>; onExpired: () => void }) {
  const dialog = useDialogGuard();
  const dialogRef = useRef(dialog);
  dialogRef.current = dialog;
  const [filters, change] = useListFilters('dex.overview', {
    query: '', onlyEnabled: false, sort: ['gap', 'symbol', 'mid'], descending: true,
  });
  const { query, onlyEnabled, sort, descending } = filters;
  const [page, setPage] = useState(1);
  const orphanWrite = useWrite(), enableWrite = useWrite();
  const viewRef = useRef(view);
  viewRef.current = view;
  const writeBusyRef = useRef(enableWrite.busy);
  writeBusyRef.current = enableWrite.busy;
  const enableRunRef = useRef(enableWrite.run);
  enableRunRef.current = enableWrite.run;
  const onChangedRef = useRef(onChanged);
  onChangedRef.current = onChanged;
  const deferred = useDeferredValue(query);
  const rows = useMemo(
    () => sortRows(view.rows.filter(row => matchesQuery(row, deferred) && (!onlyEnabled || overviewRowMatchesEnabled(row))), sort, descending, signalTime),
    [view.rows, deferred, onlyEnabled, sort, descending, signalTime],
  );
  useEffect(() => { setPage(1); }, [deferred, onlyEnabled]);
  const paged = useMemo(
    () => paginateOverviewRows(rows, page, OVERVIEW_PAGE_SIZE, view.trading.pairs),
    [rows, page, view.trading.pairs],
  );
  // 保留完整配对键，防止排行刷新时切走用户正在查看的同名配对。
  const [selectedKey, setSelectedKey] = useState<string | null>(null);
  const selected = rows.find(item => item.key === selectedKey) ?? paged.visibleRows[0] ?? rows[0];
  const currentKey = selected?.key;
  useEffect(() => { if (currentKey) setSelectedKey(currentKey); }, [currentKey]);
  const showPair = useCallback((key: string) => {
    setSelectedKey(key);
    if (matchMedia('(max-width:960px)').matches) document.querySelector('.vl-inspector')?.scrollIntoView({ block: 'start' });
  }, []);
  // 样本过期的行不算机会：最后一个样本到过线不代表现在还在线上。
  const hits = useMemo(() => view.rows.filter(row => !sampleStale(row, signalTime) && (signal(row)?.gap ?? -1) >= 0).length, [view.rows, signalTime]);
  const trading = view.trading;
  const header = (key: typeof sort, text: string, num = true) => <th className={num ? 'num' : undefined} aria-sort={sort === key ? descending ? 'descending' : 'ascending' : undefined}>
    <button type="button" aria-pressed={sort === key} onClick={() => change({ sort: key, descending: sort === key ? !descending : key !== 'symbol' })}>{text}{sort === key ? descending ? ' ↓' : ' ↑' : ''}</button></th>;
  const onChangeMode = useCallback((row: StateRow, targetMode: PairStrategyMode) => {
    void (async () => {
      if (writeBusyRef.current !== null) return;
      const currentMode = pairStrategyMode(row);
      const unlinked = isLegacyUnlinked(row, viewRef.current.trading.pairs);
      if (targetMode === currentMode && !unlinked) return;
      if (row.identity === 'mismatch' && targetMode !== 'off') return;
      const varPair = isVarPair(row);
      if (varPair && targetMode === 'adaptive') return;
      const label = `${row.symbol}（${venueShort(row.a.venue)}↔${venueShort(row.b.venue)}）`;
      const baseRevision = viewRef.current.settings.revision;
      const liveOnBefore = viewRef.current.trading.on;
      const confirmOpts = pairModeConfirmOptions({
        label, targetMode, currentMode, varPair, identity: row.identity, eligible: row.eligible, liveOn: liveOnBefore, wasInLive: viewRef.current.trading.pairs.includes(row.key),
      });
      if (confirmOpts) {
        const ok = await dialogRef.current.confirm(confirmOpts.message, { title: confirmOpts.title, confirmLabel: confirmOpts.confirmLabel, tone: confirmOpts.tone });
        if (!ok || !dialogRef.current.isAlive() || writeBusyRef.current !== null) return;
        if (viewRef.current.trading.on !== liveOnBefore) {
          void dialogRef.current.alert('实盘总开关状态在确认期间已变化，请核对后再试', { title: '状态已变更', tone: 'warning' });
          return;
        }
      }
      const latestRow = viewRef.current.rows.find(item => item.key === row.key);
      if (!latestRow) return;
      void enableRunRef.current(
        `mode:${row.key}`,
        async () => {
          await dexCommand('pair-mode', pairModeBody(row.key, targetMode, { confirmSpec: confirmOpts?.confirmSpec, revision: baseRevision }), VARLIGHTER_AGENT_CHECK_TIMEOUT_MS);
          await onChangedRef.current().catch(() => {});
        },
        () => {
          if (targetMode === 'off') return `${label} 已停用${latestRow.position ? '，已有实盘持仓照常平仓' : ''}`;
          if (varPair) return `${label} 已开启仅采集（含 Var 腿不上实盘）`;
          const modeName = targetMode === 'adaptive' ? '自适应套利' : '普通策略';
          return `${label} 已设为「${modeName}」${liveOnBefore ? '，已同步实盘白名单并按信号下单' : '，已同步入实盘清单（打开实盘总开关后下单）'}`;
        },
      );
    })();
  }, []);
  const busy = enableWrite.busy !== null;
  return <>
    <div className="vl-sources vl-summary" aria-label="概览">
      <span className={`vl-chip ${trading.on ? 'ok' : 'warn'}`}><i />实盘{trading.on ? '运行中' : '关闭'}</span>
      <span className="vl-chip">今日 {signedUsd(trading.todayNetUsd)}</span>
      <span className="vl-chip">持仓 {trading.open} 笔</span>
      <span className={`vl-chip ${hits ? 'ok' : ''}`}><i />开仓机会 {signalTime === null ? '—' : hits}</span>
    </div>
    {view.orphans?.length ? <Orphans view={view} rows={view.orphans} write={orphanWrite} onChanged={onChanged} />
      : orphanWrite.message ? <div className="vl-actions"><Callout tone={orphanWrite.message.tone}>{orphanWrite.message.text}</Callout><button type="button" className="button secondary" onClick={orphanWrite.clear}>知道了</button></div> : null}
    <div className="vl-overview-layout">
    <section className="panel vl-pair-list" aria-label="价差总览">
      <div className="vl-toolbar">
        <h2>配对列表</h2>
        <span className="muted">{rows.length} / {view.rows.length} · 单位基点</span>
        <span className="grow" />
        <input type="search" value={query} onChange={event => change({ query: event.target.value })} placeholder="搜索代码" aria-label="筛选标的" />
        <label><input type="checkbox" checked={onlyEnabled} onChange={event => change({ onlyEnabled: event.target.checked })} />只看已启用</label>
      </div>
      {enableWrite.message ? <div className="vl-actions vl-pause"><Callout tone={enableWrite.message.tone}>{enableWrite.message.text}</Callout></div> : null}
      {rows.length ? <>
        <div className="vl-table vl-overview"><table>
          <thead><tr>{header('symbol', '标的', false)}<th>策略</th>{header('mid', '价差')}{header('gap', '距开仓', false)}</tr></thead>
          <tbody>{paged.visibleRows.map(row => <PairRow key={row.key} row={row} now={view.now} signalTime={signalTime} selected={row.key === currentKey} onSelect={showPair} busy={busy} unlinked={isLegacyUnlinked(row, trading.pairs)} onChangeMode={onChangeMode} />)}</tbody>
        </table></div>
        {paged.paginated ? <div className="vl-pagination" role="navigation" aria-label="配对列表分页">
          <span className="muted">
            第 {paged.page} / {paged.totalPages} 页 · 本页 {paged.visibleRows.length} 对{paged.pinnedCount > 0 ? `（含置顶持仓/告警 ${paged.pinnedCount} 对）` : ''}
          </span>
          <div className="vl-actions">
            <button type="button" className="button secondary" disabled={paged.page <= 1} onClick={() => setPage(p => Math.max(1, p - 1))}>上一页</button>
            <button type="button" className="button secondary" disabled={paged.page >= paged.totalPages} onClick={() => setPage(p => Math.min(paged.totalPages, p + 1))}>下一页</button>
          </div>
        </div> : null}
      </> : <TableEmpty>{view.rows.length ? '没有符合筛选的配对' : view.sources.venues.some(item => item.catalog.ok) ? '还没有配对的报价；可在「设置」开启自动配对或添加手动配对' : '正在读取各场所的目录…'}</TableEmpty>}
    </section>
    {selected && <OverviewChart key={`${view.startedAt}:${view.settings.revision}`} row={selected} signalTime={signalTime} onExpired={onExpired} />}
    </div>
  </>;
}

const positionPnl = ({ pnlBps, estimated }: PositionSummary): string | null =>
  pnlBps === null ? null : `${bps(pnlBps)} 基点${estimated ? '（估算）' : ''}`;

/** 已启用或有持仓、但已失联的键（下架、规格改判、长时间无样本）：可停用，实盘持仓可手动平仓。 */
function Orphans({ view, rows, write, onChanged }: { view: StateView; rows: OrphanRow[]; write: ReturnType<typeof useWrite>; onChanged: () => Promise<void> }) {
  const dialog = useDialogGuard();
  const rowsRef = useRef(rows);
  rowsRef.current = rows;
  const writeBusyRef = useRef(write.busy);
  writeBusyRef.current = write.busy;
  const label = (row: OrphanRow) => `${row.symbol}（${row.a && row.b ? `${venueShort(row.a.venue)}↔${venueShort(row.b.venue)}` : row.key}）`;
  const disable = (row: OrphanRow) => {
    void write.run(`disable:${row.key}`, async () => {
      await dexCommand('pair-mode', pairModeBody(row.key, 'off', { revision: view.settings.revision }), VARLIGHTER_AGENT_CHECK_TIMEOUT_MS);
      await onChanged().catch(() => {});
    }, () => `${label(row)} 已停用`);
  };
  const close = async (row: OrphanRow) => {
    if (writeBusyRef.current !== null) return;
    const id = row.position?.state === 'open' ? row.position.id : null;
    if (!id) return;
    if (!await dialog.confirm(`${label(row)}：${row.reason}。按两腿此刻的一档只减仓平掉这笔实盘持仓？没有报价时会等待、告警，最后转人工处理。`, { title: '平掉实盘持仓', confirmLabel: '确认平仓', tone: 'danger' })) return;
    if (!dialog.isAlive() || writeBusyRef.current !== null || !rowsRef.current.some(item => item.key === row.key && item.position?.id === id && item.position.state === 'open')) return;
    void write.run(`close:${row.key}`, () => dexCommand('live-close', { id }),
      () => { void onChanged(); return `${label(row)} 已发出平仓，还没有平掉；进展在实盘页`; });
  };
  return <section className="panel" aria-label="失联的标的">
    <div className="panel-heading"><h2>失联的标的</h2><span className="muted">下架、规格改判或长时间无样本，不会自动止损</span></div>
    {write.message ? <div className="vl-actions"><Callout tone={write.message.tone}>{write.message.text}</Callout></div> : null}
    <div className="vl-table"><table>
      <thead><tr><th>标的</th><th>状态</th><th>最后样本</th><th /></tr></thead>
      <tbody>{rows.map(row => <tr key={row.key}>
        <td><span className="vl-symbol">{row.symbol}</span><small>{row.a && row.b ? `${row.a.name} ↔ ${row.b.name}` : row.key}</small></td>
        <td className="wrap">{row.reason}<small>{row.position ? <>{directionShort(row.position.direction, row.a?.venue ?? null)} {row.position.state ? LIVE_STATE_LABELS[row.position.state] ?? row.position.state : '持有'} {positionPnl(row.position)}{row.position.state === 'stuck' ? <> · <a href={varLighterHref('ready')}>到实盘页处理</a></> : null}</> : null}</small></td>
        <td>{age(row.lastSampleAt, view.now)}</td>
        <td><div className="vl-actions">
          {row.enabled ? <button type="button" className="button secondary" disabled={write.busy !== null} onClick={() => disable(row)}>停用</button> : null}
          {row.position?.state === 'open' && !(row.position.clipCount && row.position.clipCount > 1) ? <button type="button" className="button secondary" disabled={write.busy !== null} onClick={() => void close(row)}>平仓</button> : null}
        </div></td>
      </tr>)}</tbody>
    </table></div>
  </section>;
}

type RowProps = { row: StateRow; now: number; signalTime: number | null; busy: boolean; unlinked: boolean; onChangeMode: (row: StateRow, mode: PairStrategyMode) => void };

/** 策略：关 / 自适应 / 普通（含 Var 腿的只有 关 / 仅采集），下面一行写持仓或为什么还不能开仓。 */
function ModeCell({ row, busy, unlinked, onChangeMode }: RowProps) {
  const mode = pairStrategyMode(row);
  const mismatchLocked = mode === 'off' && row.identity === 'mismatch';
  const options: { id: PairStrategyMode; label: string }[] = isVarPair(row)
    ? [{ id: 'off', label: '关' }, { id: 'normal', label: '仅采集' }]
    : [{ id: 'off', label: '关' }, { id: 'adaptive', label: '自适应' }, { id: 'normal', label: '普通' }];
  const note = row.position
    ? <small>{row.position.state && row.position.state !== 'open' ? LIVE_STATE_LABELS[row.position.state] : '持仓'} {directionShort(row.position.direction, row.a.venue)} · {positionPnl(row.position) ?? '—'}</small>
    : unlinked ? <small className="vl-warn">尚未纳入实盘 <button type="button" className="vl-inline-link" disabled={busy} onClick={() => onChangeMode(row, mode)}>纳入</button></small>
      : row.arb && row.arbReady === false ? <small className="vl-warn">自适应未就绪</small>
        : row.enabled && row.autoPending ? <small className="vl-warn">样本不足</small>
          : null;
  return <td>
    {mismatchLocked ? <span className="vl-dim">规格不同</span>
      : <div className="vl-seg vl-mode-seg" role="group" aria-label={`${row.symbol} ${venueShort(row.a.venue)}↔${venueShort(row.b.venue)} 策略模式`}>
        {options.map(opt => <button key={opt.id} type="button" className={mode === opt.id ? `is-${opt.id}` : undefined} aria-pressed={mode === opt.id} disabled={busy} onClick={() => onChangeMode(row, opt.id)}>{opt.label}</button>)}
      </div>}
    {note}
  </td>;
}

const PairRow = memo(function PairRow(props: RowProps & { selected: boolean; onSelect: (key: string) => void }) {
  const { row, now, signalTime } = props;
  const progress = entryProgress(row);
  const stale = sampleStale(row, signalTime);
  const reached = !!progress?.reached && !stale;
  // 偏离不为正时按这个方向做，回到平时水平也赚不到，不给买卖提示。
  const sides = !stale && progress && progress.deviation > 0 ? directionSides(progress.direction, row.a.venue, row.b.venue) : null;
  const gate = gateNote(row, signalTime);
  const flagged = row.identity === 'mismatch' || (row.identity === 'review' && !row.eligible);
  return <tr data-selected={props.selected} className={reached ? gate?.tone === 'bad' ? 'vl-hit vl-blocked' : 'vl-hit' : undefined}>
    <td><button type="button" className="vl-pair-pick" aria-pressed={props.selected}
        aria-label={`查看 ${row.symbol} ${venueShort(row.a.venue)}↔${venueShort(row.b.venue)} 走势`} onClick={() => props.onSelect(row.key)}>
        <span className="vl-symbol">{row.symbol}</span>
        <small>{venueShort(row.a.venue)}↔{venueShort(row.b.venue)}{row.custom ? ' · 手动' : ''}</small>
      </button>
      {flagged ? <Badge tone={row.identity === 'mismatch' ? 'bad' : 'warn'}>{IDENTITY_LABELS[row.identity]}</Badge> : null}</td>
    <ModeCell {...props} />
    <td className="num"><span className={stale ? 'vl-dim' : undefined}>{bps(row.mid)}</span>
      {stale ? <small className="vl-warn">{row.sampleAt ? `${age(row.sampleAt, now)}的数据` : '暂无数据'}</small>
        : <small>{row.baseline ? `平时 ${bps(row.baseline.median)}` : baselineMissing(row, true)}</small>}</td>
    <td>{progress ? <div className={`vl-gap${reached ? ' reached' : stale ? ' stale' : ''}`}>
      <span>{signalTime === null ? '上次读数' : stale ? '样本已过期' : reached ? '已到开仓线' : `还差 ${plain(progress.short)}`}{sides ? ` · 卖 ${venueShort(sides.sell)} 买 ${venueShort(sides.buy)}` : ''}</span>
      <svg viewBox="0 0 100 6" preserveAspectRatio="none" role="img" aria-label={`偏离 ${plain(progress.deviation)} 基点，开仓线 ${plain(progress.entry)} 基点`}>
        <rect className="track" width="100" height="6" /><rect className="fill" width={Math.round(progress.ratio * 100)} height="6" /></svg>
    </div> : <span className="vl-dim">数据不足</span>}
      {gate ? <small className={`vl-gate-note ${gate.tone}`} title={gate.title}>{gate.text}</small> : null}</td>
  </tr>;
});
