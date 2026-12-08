// DEX 价差页（#/varlighter，docs/varlighter.md 第 10 节、docs/dexspread.md 第 7 节、docs/frontend.md《DEX 价差页》）。
// 工作台没有对应页面，骨架照 Ondo 页（wb-page、panel、callout）。页签：价差总览、标的详情、账户资产、实盘准备（v0.112.0 去掉模拟盘页签，策略信号直接驱动实盘）；
// 页签与配对键（场所:代码|场所:代码）在地址里，刷新或分享链接回到同一处。场所有 Var、Lighter RH、Lighter 主网与 Entropy，
// 开着的组合自动把同代码的市场配对，另有手动配对；同一代码在几个组合里是几行。
import './varlighter.css';
import { Suspense, lazy, memo, useCallback, useDeferredValue, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { LazyBoundary } from '../LazyBoundary.tsx';
import { useDialogGuard } from '../AppDialog.tsx';
import { Callout, StatePanel, TableEmpty } from '../StateViews.tsx';
import { useLiveResource } from '../use-live-resource.ts';
import { readFailure } from '../live-resource.ts';
import type { OrphanRow, PositionSummary, StateRow, StateView, VenueStatus } from '../../../src/varlighter/views.ts';
import { Badge, Metric, useWrite } from './parts.tsx';
import { DexCommandRecovery } from './DexCommandRecovery.tsx';
import { dexCommand } from './dex-trade-requests.ts';
import { RecordingPanel } from './RecordingPanel.tsx';
import {
  IDENTITY_LABELS, LIVE_STATE_LABELS, OVERVIEW_MODES, OVERVIEW_MODE_KEY, REGIME_LABELS, SIMPLE_SORT_KEYS, VARLIGHTER_AGENT_CHECK_TIMEOUT_MS, VARLIGHTER_BASE, VARLIGHTER_TABS, age, baselineMissing, blockedAtEntry, sampleStale, bps, comboShort, gateNote, type GateNote, costBreakdown, directionLabel, directionShort, directionSides, entryProgress, fundingAnnual, isLegacyUnlinked, isVarPair, matchesCombo, matchesQuery, overviewRowMatchesEnabled, pairModeBody, pairModeConfirmOptions, pairStrategyMode, plain,
  parseState, readOverviewMode, signal, signedUsd, sortRows, tone, usd, varLighterHref, venueShort, type ComboFilter, type OverviewMode, type PairStrategyMode, type SortKey, type VarLighterTab,
} from './varlighter-form.ts';

const loadArb = () => import('./VarLighterArb.tsx');
const loadScalp = () => import('./VarLighterScalp.tsx');
const loadMaker = () => import('./VarLighterMaker.tsx');
const loadDetail = () => import('./VarLighterDetail.tsx');
const loadAccounts = () => import('./VarLighterAccounts.tsx');
const loadLead = () => import('./VarLighterLead.tsx');
const loadOrderBench = () => import('./VarLighterOrderBench.tsx');
const loadReady = () => import('./VarLighterReady.tsx');

const VarLighterArb = lazy(() => loadArb().then(m => ({ default: m.VarLighterArb })));
const VarLighterScalp = lazy(() => loadScalp().then(m => ({ default: m.VarLighterScalp })));
const VarLighterMaker = lazy(() => loadMaker().then(m => ({ default: m.VarLighterMaker })));
const VarLighterDetail = lazy(() => loadDetail().then(m => ({ default: m.VarLighterDetail })));
const VarLighterAccounts = lazy(() => loadAccounts().then(m => ({ default: m.VarLighterAccounts })));
const VarLighterLead = lazy(() => loadLead().then(m => ({ default: m.VarLighterLead })));
const VarLighterOrderBench = lazy(() => loadOrderBench().then(m => ({ default: m.VarLighterOrderBench })));
const VarLighterReady = lazy(() => loadReady().then(m => ({ default: m.VarLighterReady })));

export const STATE_PATH = `${VARLIGHTER_BASE}/state`;
// 两腿都是行情流的配对启用后 5 秒一个样本，页面跟着 5 秒读一次；不依赖完整 state 的独立页签仅 30 秒低频刷新头部来源状态条。
export const STATE_REFRESH_MS = 5_000;
export const STATE_BACKGROUND_REFRESH_MS = 30_000;
const READ_TIMEOUT_MS = 15_000;
const INDEPENDENT_TABS = new Set<VarLighterTab>(['scalp', 'maker', 'accounts', 'lead', 'order-bench']);
const TAB_LABELS: Record<VarLighterTab, string> = Object.fromEntries(VARLIGHTER_TABS.map(item => [item.id, item.label])) as Record<VarLighterTab, string>;

/** 同一路径的订阅共用一次读取，各页签用同样的选项。 */
export function useVarLighterState(onExpired: () => void, intervalMs = STATE_REFRESH_MS) {
  return useLiveResource<StateView>(STATE_PATH, { intervalMs, timeoutMs: READ_TIMEOUT_MS, parse: parseState, onExpired });
}

export function VarLighterPage({ tab, symbol, onExpired }: { tab: VarLighterTab; symbol: string | null; onExpired: () => void }) {
  const independent = INDEPENDENT_TABS.has(tab);
  const live = useVarLighterState(onExpired, independent ? STATE_BACKGROUND_REFRESH_MS : STATE_REFRESH_MS);
  const { data, error, status, receivedAt } = live;
  const failure = readFailure(live);

  // 依赖 StateView 的懒加载子页签在首屏 /state 尚未返回时预先拉取对应 JS 分块，避免串行瀑布。
  useEffect(() => {
    if (data) return;
    if (tab === 'arb') void loadArb().catch(() => {});
    else if (tab === 'detail') void loadDetail().catch(() => {});
    else if (tab === 'ready') void loadReady().catch(() => {});
  }, [tab, data]);

  const tabLabel = TAB_LABELS[tab] ?? '子页面';
  const lazyTab = (node: ReactNode) => (
    <LazyBoundary key={tab} what={tabLabel} className="notice">
      <Suspense fallback={<StatePanel kind="loading" title={`加载${tabLabel}中…`} />}>
        {node}
      </Suspense>
    </LazyBoundary>
  );

  return <div className="vl-page" data-varlighter>
    <header className="wb-heading"><div><h1>DEX 价差</h1>
      <p>比较同一资产在 Var、Lighter RH、Lighter 主网、Entropy 与 XYZ 上的价格。在「价差总览」为配对选择策略模式（自适应 / 普通），系统会自动同步到实盘清单；实盘总开关打开后按信号下真实订单。</p></div>
      {data ? <Sources view={data} /> : null}</header>
    <nav className="vl-tabs" aria-label="DEX 价差页签">
      {VARLIGHTER_TABS.map(item => <a key={item.id} href={varLighterHref(item.id, item.id === 'detail' ? symbol : null)} aria-current={tab === item.id ? 'page' : undefined}>{item.label}</a>)}
    </nav>
    <DexCommandRecovery onChanged={live.refresh} onExpired={onExpired} />
    {failure && data
      ? <p className="vl-note err" role="status">刷新失败：{failure}（数据停留在 {receivedAt ? new Date(receivedAt).toLocaleTimeString() : '—'}）</p>
      : independent && (status === 'error' || status === 'offline')
        ? <p className="vl-note err" role="status">来源状态读取失败：{failure ?? '网络离线'}</p>
        : null}
    {tab === 'scalp' ? lazyTab(<VarLighterScalp onStateChanged={live.refresh} onExpired={onExpired} />)
      : tab === 'maker' ? lazyTab(<VarLighterMaker onStateChanged={live.refresh} onExpired={onExpired} />)
        : tab === 'accounts' ? lazyTab(<VarLighterAccounts onExpired={onExpired} />)
        : tab === 'lead' ? lazyTab(<VarLighterLead onExpired={onExpired} />)
          : tab === 'order-bench' ? lazyTab(<VarLighterOrderBench onExpired={onExpired} />)
            : !data
              ? status === 'error' || status === 'offline' ? <StatePanel kind="error" title="读取价差模块失败" detail={error?.message ?? '网络离线'} /> : <StatePanel kind="loading" title="加载中…" />
              : tab === 'overview' ? <Overview view={data} signalTime={status === 'ready' ? data.now : null} onChanged={live.refresh} />
                : tab === 'arb' ? lazyTab(<VarLighterArb stateView={data} onStateChanged={live.refresh} onExpired={onExpired} />)
                  : tab === 'detail' ? lazyTab(<VarLighterDetail view={data} symbol={symbol} onChanged={live.refresh} onExpired={onExpired} />)
                    : lazyTab(<VarLighterReady view={data} onChanged={live.refresh} onExpired={onExpired} />)}
  </div>;
}

function Sources({ view }: { view: StateView }) {
  const { var: varSource, venues } = view.sources, now = view.now;
  const varTone = varSource.error ? 'bad' : varSource.ok && now - varSource.ok < 180_000 ? 'ok' : 'warn';
  return <div className="vl-sources" aria-label="数据来源">
    {varSource.enabled !== false ? <span className={`vl-chip ${varTone}`} title={varSource.error ?? undefined}><i />Var {varSource.error ? '读取失败' : age(varSource.ok, now)}</span> : null}
    {venues.filter(item => item.enabled).map(item => <VenueChip key={item.venue} status={item} now={now} />)}
    {view.settings.global.paused ? <span className="vl-chip warn"><i />策略已暂停开仓</span> : null}
  </div>;
}

/** 一个场所一枚：行情流连接、盘口同步、目录读取失败合在一起，悬停看详情。 */
function VenueChip({ status, now }: { status: VenueStatus; now: number }) {
  const stream = status.stream;
  const staleDepth = status.depth.filter(item => item.at === null || item.error !== null || now - item.at > 180_000).length;
  const chipTone = !stream?.connected || status.catalog.error ? 'bad' : staleDepth ? 'warn' : 'ok';
  const detail = [stream?.lastError, status.catalog.error, staleDepth ? `${staleDepth} 个盘口未同步` : null].filter(Boolean).join('；');
  return <span className={`vl-chip ${chipTone}`} title={detail || undefined}><i />{status.name} {stream?.connected ? `${status.pairs} 对` : '未连接'}{status.depth.length ? ` · 盘口 ${status.depth.length - staleDepth}/${status.depth.length}` : ''}</span>;
}

function Overview({ view, signalTime, onChanged }: { view: StateView; signalTime: number | null; onChanged: () => Promise<void> }) {
  const dialog = useDialogGuard();
  const dialogRef = useRef(dialog);
  dialogRef.current = dialog;
  const [sort, setSort] = useState<{ key: SortKey; descending: boolean }>({ key: 'gap', descending: true });
  const [query, setQuery] = useState('');
  const [onlyEnabled, setOnlyEnabled] = useState(false);
  const [mode, setMode] = useState<OverviewMode>(() => { try { return readOverviewMode(localStorage.getItem(OVERVIEW_MODE_KEY)); } catch { return 'simple'; } });
  const orphanWrite = useWrite(), enableWrite = useWrite();
  const viewRef = useRef(view);
  viewRef.current = view;
  const writeBusyRef = useRef(enableWrite.busy);
  writeBusyRef.current = enableWrite.busy;
  const enableRunRef = useRef(enableWrite.run);
  enableRunRef.current = enableWrite.run;
  const onChangedRef = useRef(onChanged);
  onChangedRef.current = onChanged;
  const [combo, setCombo] = useState<ComboFilter>('all');
  const deferred = useDeferredValue(query);
  const rows = useMemo(
    () => sortRows(view.rows.filter(row => matchesQuery(row, deferred) && matchesCombo(row, combo) && (!onlyEnabled || overviewRowMatchesEnabled(row))), sort.key, sort.descending, signalTime),
    [view.rows, deferred, combo, onlyEnabled, sort.key, sort.descending, signalTime],
  );
  const { filters, multi, counts, hits, blocked } = useMemo(() => {
    const enabledCombos = (view.sources.combos ?? []).filter(item => item.enabled && item.pairs > 0);
    const customN = view.rows.filter(row => row.custom).length;
    const filterList: { id: ComboFilter; label: string }[] = [
      { id: 'all', label: '全部' },
      ...enabledCombos.map(item => ({ id: item.combo, label: comboShort(item.combo) })),
      ...(customN ? [{ id: 'custom' as const, label: '手动' }] : []),
    ];
    const idCounts = { verified: 0, review: 0, mismatch: 0 };
    for (const row of view.rows) idCounts[row.identity]++;
    // 样本过期的行不算机会，也不高亮：最后一个样本到过线不代表现在还在线上。
    const hitN = view.rows.filter(row => !isStale(row, signalTime) && (signal(row)?.gap ?? -1) >= 0).length;
    return {
      filters: filterList,
      multi: filterList.length > 2 || customN > 0,
      counts: idCounts,
      hits: hitN,
      blocked: blockedAtEntry(view.rows, signalTime),
    };
  }, [view.rows, view.sources.combos, signalTime]);
  const trading = view.trading;
  const simple = mode === 'simple';
  const changeMode = (next: OverviewMode) => {
    setMode(next);
    // 简洁视图没有的列不留作排序依据，否则表头上看不出按什么排。
    if (next === 'simple' && !SIMPLE_SORT_KEYS.includes(sort.key)) setSort({ key: 'gap', descending: true });
    try { localStorage.setItem(OVERVIEW_MODE_KEY, next); } catch { /* 浏览器未允许持久化。 */ }
  };
  const header = (key: SortKey, text: string, num = true, hint?: string) => <th className={num ? 'num' : undefined} title={hint} aria-sort={sort.key === key ? sort.descending ? 'descending' : 'ascending' : undefined}>
    <button type="button" aria-pressed={sort.key === key} onClick={() => setSort(current => ({ key, descending: current.key === key ? !current.descending : key !== 'symbol' && key !== 'kind' }))}>{text}{sort.key === key ? sort.descending ? ' ↓' : ' ↑' : ''}</button></th>;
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
        label,
        targetMode,
        currentMode,
        varPair,
        identity: row.identity,
        eligible: row.eligible,
        liveOn: liveOnBefore,
        wasInLive: viewRef.current.trading.pairs.includes(row.key),
      });
      if (confirmOpts) {
        const ok = await dialogRef.current.confirm(confirmOpts.message, {
          title: confirmOpts.title,
          confirmLabel: confirmOpts.confirmLabel,
          tone: confirmOpts.tone,
        });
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
          await dexCommand('pair-mode', pairModeBody(row.key, targetMode, {
            confirmSpec: confirmOpts?.confirmSpec,
            revision: baseRevision,
          }), VARLIGHTER_AGENT_CHECK_TIMEOUT_MS);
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
  const pairFoot = useMemo(() => [
    ...filters.slice(1).filter(item => item.id !== 'custom').map(item => `${item.label} ${(view.sources.combos ?? []).find(c => c.combo === item.id)?.pairs ?? 0}`),
    view.rows.some(row => row.custom) ? `手动 ${view.rows.filter(row => row.custom).length}` : '',
    counts.review ? `待确认 ${counts.review}` : '',
    counts.mismatch ? `规格不同 ${counts.mismatch}` : '',
  ].filter(Boolean).join(' · '), [filters, view.sources.combos, view.rows, counts.review, counts.mismatch]);
  return <>
    <section className="vl-metrics" aria-label="概览">
      <Metric label="开仓机会" value={signalTime === null ? '—' : `${hits} 个`} tone={hits ? 'up' : ''} accent={hits > 0} foot={signalTime === null ? '等待读取最新行情' : `${hits ? '价差偏离已到开仓线，表格里绿色高亮；含只采集、不下单的配对' : '暂时没有配对的偏离到开仓线'}${blocked ? ` · 已启用的里到线被挡 ${blocked} 个，原因见表格` : ''}`} />
      <Metric label="监控中的配对" value={`${view.rows.length} 个`} foot={pairFoot || '还没有配对'} />
      <Metric label="实盘今日净盈亏" value={signedUsd(trading.todayNetUsd)} tone={tone(trading.todayNetUsd)} foot={trading.on ? '实盘已打开 · 明细在实盘准备页' : '实盘关闭，不开新仓'} />
      <Metric label="实盘持仓" value={`${trading.open} 笔`} foot={`名义金额 ${usd(trading.openNotionalUsd, 0)}（含开仓中、平仓中、待处理）`} />
    </section>
    {view.orphans?.length ? <Orphans view={view} rows={view.orphans} write={orphanWrite} onChanged={onChanged} />
      : orphanWrite.message ? <div className="vl-actions"><Callout tone={orphanWrite.message.tone}>{orphanWrite.message.text}</Callout><button type="button" className="button secondary" onClick={orphanWrite.clear}>知道了</button></div> : null}
    <RecordingPanel record={view.sources.record} now={view.now} fresh={signalTime !== null} rows={view.rows} onChanged={onChanged} />
    <section className="panel" aria-label="价差总览">
      <div className="panel-heading"><h2>价差总览</h2><span className="muted">单位：基点（1 基点 = 0.01%）{view.firstSampleAt ? <span title={new Date(view.firstSampleAt).toLocaleString()}> · 数据自 {age(view.firstSampleAt, view.now)}开始采集</span> : ' · 还没有样本'}</span></div>
      <div className="vl-toolbar">
        <input type="search" value={query} onChange={event => setQuery(event.target.value)} placeholder="代码或名称" aria-label="筛选标的" />
        {filters.length > 2 ? <div className="vl-seg" role="group" aria-label="场所组合">
          {filters.map(item => <button type="button" key={item.id} aria-pressed={combo === item.id} onClick={() => setCombo(item.id)}>{item.label}</button>)}</div> : null}
        <label><input type="checkbox" checked={onlyEnabled} onChange={event => setOnlyEnabled(event.target.checked)} />只看已启用或有持仓</label>
        <span className="grow" />
        <div className="vl-seg" role="group" aria-label="表格视图">
          {OVERVIEW_MODES.map(item => <button type="button" key={item.id} aria-pressed={mode === item.id} title={item.hint} onClick={() => changeMode(item.id)}>{item.label}</button>)}</div>
        <span className="muted">{rows.length} / {view.rows.length}</span>
      </div>
      {enableWrite.message ? <div className="vl-actions vl-pause"><Callout tone={enableWrite.message.tone}>{enableWrite.message.text}</Callout></div> : null}
      {rows.length ? <div className="vl-table vl-overview"><table>
        {simple
          ? <thead><tr>{header('symbol', '标的', false)}<th title="一键切换策略模式，并自动同步双行情流配对到实盘白名单">策略模式</th>{header('mid', '当前价差', true, '两个场所同一资产的价格差')}{header('gap', '距开仓', false, '当前偏离对比开仓线，条满即达到开仓条件')}<th>操作方向</th>
            {header('cost', '交易成本', true, '开仓加平仓、两条腿合计，不含滑点；小字分列买卖价差（盘口成本）与往返手续费')}</tr></thead>
          : <thead><tr>{header('symbol', '标的', false)}<th title="一键切换策略模式，并自动同步双行情流配对到实盘白名单">策略模式</th>{header('kind', '类别 · 时段', false)}{header('mid', '中间价基差')}<th className="num">基线</th>{header('z', '偏离 σ')}
            <th className="num">卖 A / 买 A</th>{header('cost', '往返成本', true, '开仓加平仓、两条腿合计，不含滑点；小字分列买卖价差（盘口成本）与往返手续费')}{header('gap', '信号')}<th className="num">资金费（年化）</th>{header('samples', '24h 样本')}</tr></thead>}
        <tbody>{rows.map(row => simple
          ? <SimpleRow key={row.key} row={row} now={view.now} signalTime={signalTime} multi={multi} busy={busy} unlinked={isLegacyUnlinked(row, trading.pairs)} onChangeMode={onChangeMode} />
          : <Row key={row.key} row={row} now={view.now} signalTime={signalTime} multi={multi} busy={busy} unlinked={isLegacyUnlinked(row, trading.pairs)} onChangeMode={onChangeMode} />)}</tbody>
      </table></div> : <TableEmpty>{view.rows.length ? '没有符合筛选的配对' : view.sources.venues.some(item => item.catalog.ok) ? '开着的组合里还没有配对的报价；可在实盘准备页开启组合或添加手动配对' : '正在读取各场所的目录…'}</TableEmpty>}
      <details className="vl-help">
        <summary>这些数字怎么看</summary>
        {simple ? <dl>
          <dt>当前价差</dt><dd>同一资产在两个场所的价格差（配对里写在前面的场所相对后面的场所，有 Var 时 Var 在前），正数表示前面的更贵。下面的「平时」是近期同一时段的常见水平。</dd>
          <dt>策略模式</dt><dd>这里是所有配对的唯一启停入口。双实时行情流配对可在「关 / 自适应 / 普通」间一键切换：选中「自适应」或「普通」即自动纳入实盘白名单，在「实盘准备」打开实盘总开关后即可按信号下真实订单，无需再到另外两页重复勾选；停用时已有持仓仍照常平仓。含 Var 腿的配对只支持「仅采集」，仅做数据采样与回测。</dd>
          <dt>逐笔录制</dt><dd>可开关录制总开关或单独开关各场所（含 Binance 与 Arcus 参考腿）。打开后仅录制「已启用 / 仅采集」或尚有持仓、且规格一致的配对，包含按每分钟轮询时间戳落库的 Var 腿；关闭总开关会停止写入所有逐笔、信号与参考腿，已录历史保留。</dd>
          <dt>距开仓</dt><dd>现在的价差比平时偏了多少，对比这个标的的开仓线。进度条满了就到了开仓线，这一行会高亮；真正开仓前还要过风控与实盘限额，也只做该配对参数里允许的方向。数据超过 5 分钟没更新的行不高亮。</dd>
          <dt>操作方向</dt><dd>价差回到平时水平时能赚钱的做法：贵的一边卖出，便宜的一边买入。现在还没有偏离的配对不显示方向。</dd>
          <dt>交易成本</dt><dd>开仓加平仓、两条腿合计要付的成本（不含滑点），小字把它分成两项：「买卖价差」是两个场所买价与卖价之间的差，开仓和平仓各吃一次；「手续费」是两条腿开平共四次成交付给场所的费用。偏离要明显大于合计才有利润；买卖价差写「估算」的是按一档价估算，写「手续费未知」的合计只有买卖价差。</dd>
          <dt>还想看更多</dt><dd>右上角切到「完整」，可以看基线、偏离 σ、两个方向的可成交价差、资金费和样本数。</dd>
        </dl> : <p>有 Var 腿的每分钟一个 Var 报价、对齐对手腿当时的一档；两腿都是行情流的每 5 秒（未启用每 20 秒），已启用或有持仓的一档一有变化就判断开平仓。策略模式一列统一控制所有配对（双行情流切换「自适应」或「普通」后自动同步实盘白名单），信号列的入场阈值是当前生效的值。A 是配对键里的第一条腿（有 Var 时为 Var）。卖 A 价差 = A 买价 ÷（乘数 × B 卖价）− 1，买 A 价差 = A 卖价 ÷（乘数 × B 买价）− 1，按各配对名义金额取档（≤ 1000 美元用 1k 档）；往返成本 = 买卖价差（买 A 价差 − 卖 A 价差，两腿盘口的往返成本）+ 手续费（两腿开平四次成交，2 ×（A 费率 + B 费率）），不含滑点，小字分列这两项；
          已启用或有持仓的配对订阅行情流腿的完整盘口（WebSocket）算冲击，其余用一档价估算（标「估」）。信号列只比较允许开仓的方向，偏离减入场阈值达到 0 即到线。资金费只作参考，两腿都折成年化。上方的「逐笔录制」支持总开关与分场所开关；启用 Var 录制时，已开启「仅采集」且规格一致的 Var 配对也会按 60 秒轮询时间戳落库（优先按量询价，无有效询价时回退公开一档）。</p>}
      </details>
    </section>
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
      () => { void onChanged(); return `${label(row)} 已发出平仓，还没有平掉；进展在实盘准备页`; });
  };
  return <section className="panel" aria-label="失联的标的">
    <div className="panel-heading"><h2>失联的标的</h2><span className="muted">下架、规格改判或长时间无样本；没有新样本就不会自动止损或超时平仓，可停用或对实盘持仓发平仓</span></div>
    {write.message ? <div className="vl-actions"><Callout tone={write.message.tone}>{write.message.text}</Callout></div> : null}
    <div className="vl-table"><table>
      <thead><tr><th>标的</th><th>状态</th><th>最后样本</th><th /></tr></thead>
      <tbody>{rows.map(row => <tr key={row.key}>
        <td><span className="vl-symbol">{row.symbol}</span><small>{row.a && row.b ? `${row.a.name} ↔ ${row.b.name}` : row.key}</small></td>
        <td className="wrap">{row.reason}<small>{row.arb ? <Badge tone="info">自适应</Badge> : row.enabled ? <Badge tone="warn">已启用</Badge> : null} {row.position ? <>{directionShort(row.position.direction, row.a?.venue ?? null)} {row.position.state ? LIVE_STATE_LABELS[row.position.state] ?? row.position.state : '持有'} {positionPnl(row.position)}{row.position.state === 'stuck' ? <> · <a href={varLighterHref('ready')}>到实盘准备页处理</a></> : null}</> : null}</small></td>
        <td>{age(row.lastSampleAt, view.now)}</td>
        <td><div className="vl-actions">
          {row.enabled ? <button type="button" className="button secondary" disabled={write.busy !== null} onClick={() => disable(row)}>停用</button> : null}
          {row.position?.state === 'open' ? <button type="button" className="button secondary" disabled={write.busy !== null} onClick={() => void close(row)}>平掉实盘持仓</button> : null}
        </div></td>
      </tr>)}</tbody>
    </table></div>
  </section>;
}

/** 当天只写时刻，跨日带日期。 */
const clockOrDate = (at: number, now: number) => new Date(at).toDateString() === new Date(now).toDateString() ? new Date(at).toLocaleTimeString() : new Date(at).toLocaleString();
const isStale = sampleStale;

function SymbolCell({ row, multi, simple }: { row: StateRow; multi: boolean; simple: boolean }) {
  // 简洁视图只标出需要处理的规格状态；「已确认」不占位置。
  const confirmed = row.identity === 'review' && row.eligible;
  return <td><a className="vl-symbol" href={varLighterHref('detail', row.key)}>{row.symbol}</a>{multi ? <Badge tone={row.custom ? 'warn' : row.a.venue === 'var' ? 'info' : ''}>{venueShort(row.a.venue)}↔{venueShort(row.b.venue)}</Badge> : null}
    {row.identity !== 'verified' && !(simple && confirmed) ? <Badge tone={row.identity === 'mismatch' ? 'bad' : row.eligible ? 'ok' : 'warn'}>{confirmed ? '已确认' : IDENTITY_LABELS[row.identity]}</Badge> : null}
    <small>{simple ? [row.name, row.kindName].filter(Boolean).join(' · ') : row.name}</small></td>;
}
type EnableProps = { row: StateRow; now: number; signalTime: number | null; multi: boolean; busy: boolean; unlinked: boolean; onChangeMode: (row: StateRow, mode: PairStrategyMode) => void };
function EnableCell({ row, now, busy, unlinked, onChangeMode }: EnableProps) {
  const mode = pairStrategyMode(row);
  const varPair = isVarPair(row);
  const mismatchLocked = mode === 'off' && row.identity === 'mismatch';
  const options: { id: PairStrategyMode; label: string; hint: string }[] = varPair
    ? [
        { id: 'off', label: '关', hint: '停用采集跟踪' },
        { id: 'normal', label: '仅采集', hint: '含 Var 腿不上实盘，按推荐参数只采集与回测' },
      ]
    : [
        { id: 'off', label: '关', hint: '停用并移出实盘白名单（已有持仓照常平仓）' },
        { id: 'adaptive', label: '自适应', hint: '按滚动分位数、成本底线与资金费倾斜跑自适应套利并同步实盘白名单' },
        { id: 'normal', label: '普通', hint: '按普通策略（推荐参数自动配置）跑信号并同步实盘白名单' },
      ];
  return <td>
    {mismatchLocked
      ? <span className="vl-dim">规格不同</span>
      : <div className="vl-seg vl-mode-seg" role="group" aria-label={`${row.symbol} ${venueShort(row.a.venue)}↔${venueShort(row.b.venue)} 策略模式`}>
          {options.map(opt => (
            <button
              key={opt.id}
              type="button"
              className={mode === opt.id ? `is-${opt.id}` : undefined}
              aria-pressed={mode === opt.id}
              disabled={busy}
              title={opt.hint}
              onClick={() => onChangeMode(row, opt.id)}
            >
              {opt.label}
            </button>
          ))}
        </div>}
    <span className="vl-mode-badges">
      {row.arb ? <Badge tone={row.arbReady === false ? 'warn' : 'info'}>{row.arbReady === false ? '自适应·受阻' : '自适应'}</Badge>
        : row.enabled && row.auto ? <Badge tone={row.autoPending ? 'warn' : 'info'}>自动</Badge> : null}
      {row.position ? <Badge tone={row.position.state === 'stuck' ? 'bad' : 'info'}>{row.position.state && row.position.state !== 'open' ? LIVE_STATE_LABELS[row.position.state] : '持仓'}{row.position.clipCount && row.position.clipCount > 1 ? ` ×${row.position.clipCount}` : ''}</Badge> : null}
    </span>
    {row.position ? <small title={directionLabel(row.position.direction, row.a.venue, row.b.venue)}>{directionShort(row.position.direction, row.a.venue)} · {positionPnl(row.position) ?? '—'}</small>
      : unlinked ? <small className="vl-warn">尚未纳入实盘 <button type="button" className="vl-inline-link" disabled={busy} onClick={() => onChangeMode(row, mode)}>纳入实盘</button></small>
        : row.arb && row.arbReady === false ? <small className="vl-warn">自适应未就绪，暂不开仓</small>
          : row.enabled && row.autoPending ? <small className="vl-warn">样本不足，暂不开仓</small>
            : (row.enabled || row.arb) && row.cooldownUntil ? <small>冷却至 {clockOrDate(row.cooldownUntil, now)}</small>
              : mismatchLocked ? <small>两边合约规格不同</small>
                : row.identity === 'review' && !row.eligible ? <small>规格待确认（启用时弹窗核对）</small> : null}
  </td>;
}

function CostCell({ row }: { row: StateRow }) {
  const cost = costBreakdown(row);
  return <td className="num">{plain(cost.total)}<small className={cost.warn ? 'vl-warn' : undefined}>{cost.parts}</small></td>;
}

/** 到了开仓线的行高亮；到线却被挡住的另用警示色标出。 */
const rowClass = (reached: boolean, gate: GateNote | null): string | undefined => reached ? gate?.tone === 'bad' ? 'vl-hit vl-blocked' : 'vl-hit' : undefined;
/** 「为什么没开仓」：最多三行，全文与最近一次没开成在悬停提示里。 */
function GateLine({ note }: { note: GateNote | null }) {
  return note ? <small className={`vl-gate-note ${note.tone}`} title={note.title}>{note.text}</small> : null;
}

const SimpleRow = memo(function SimpleRow(props: EnableProps) {
  const { row, now, multi } = props;
  const progress = entryProgress(row);
  const stale = isStale(row, props.signalTime);
  const reached = !!progress?.reached && !stale;
  // 偏离不为正时按这个方向做，回到平时水平也赚不到，不给买卖提示。
  const sides = !stale && progress && progress.deviation > 0 ? directionSides(progress.direction, row.a.venue, row.b.venue) : null;
  const gate = gateNote(row, props.signalTime);
  return <tr className={rowClass(reached, gate)}>
    <SymbolCell row={row} multi={multi} simple />
    <EnableCell {...props} />
    <td className="num"><span className={`vl-value${stale ? ' vl-dim' : ''}`}>{bps(row.mid)}</span>
      {stale ? <small className="vl-warn">{row.sampleAt ? `${age(row.sampleAt, now)}的数据` : '暂无数据'}</small>
        : <small title={row.baseline ? `${row.baseline.fallback ? '全天' : REGIME_LABELS[row.baseline.regime]}基线，${row.baseline.samples} 个样本` : undefined}>{row.baseline ? `平时 ${bps(row.baseline.median)}` : baselineMissing(row, true)}</small>}</td>
    <td>{progress ? <div className={`vl-gap${reached ? ' reached' : stale ? ' stale' : ''}`}>
      <span>{props.signalTime === null ? '上次读数' : stale ? '样本已过期' : reached ? '已到开仓线' : `还差 ${plain(progress.short)}`}</span>
      <svg viewBox="0 0 100 6" preserveAspectRatio="none" role="img" aria-label={`偏离 ${plain(progress.deviation)} 基点，开仓线 ${plain(progress.entry)} 基点`}>
        <rect className="track" width="100" height="6" /><rect className="fill" width={Math.round(progress.ratio * 100)} height="6" /></svg>
      <small>偏离 {plain(progress.deviation)} / 开仓线 {plain(progress.entry)}</small>
    </div> : row.arb && row.arbReady === false ? <span className="vl-warn">暂未就绪</span> : <span className="vl-dim">数据不足</span>}<GateLine note={gate} /></td>
    <td>{sides ? <span className="vl-sides"><span className="vl-side sell">卖 {venueShort(sides.sell)}</span><span className="vl-side buy">买 {venueShort(sides.buy)}</span></span> : <span className="vl-dim">—</span>}</td>
    <CostCell row={row} />
  </tr>;
});

const Row = memo(function Row(props: EnableProps) {
  const { row, now, multi } = props;
  const hit = signal(row);
  const funding = fundingAnnual(row.aFunding, row.bFunding);
  const stale = isStale(row, props.signalTime);
  const gate = gateNote(row, props.signalTime);
  return <tr className={rowClass(!!hit && hit.gap >= 0 && !stale, gate)}>
    <SymbolCell row={row} multi={multi} simple={false} />
    <EnableCell {...props} />
    <td>{row.kindName}<small>{REGIME_LABELS[row.regime]}</small></td>
    <td className={`num ${stale ? 'vl-dim' : ''}`}>{bps(row.mid)}<small>{row.sampleAt ? age(row.sampleAt, now) : '无样本'}</small></td>
    <td className="num">{row.baseline ? <>{bps(row.baseline.median)} <span className="vl-dim">± {plain(row.baseline.sigma)}</span><small>{row.baseline.fallback ? '全天基线 · ' : `${REGIME_LABELS[row.baseline.regime]} · `}{row.baseline.samples} 个</small></> : <span className="vl-dim">{baselineMissing(row, false)}</span>}</td>
    <td className={`num ${row.z !== null && Math.abs(row.z) >= 2 ? 'vl-warn' : ''}`}>{row.z === null ? '—' : row.z.toFixed(1)}</td>
    <td className="num">{bps(row.sellA)} / {bps(row.buyA)}{row.estimated ? <Badge>估</Badge> : null}</td>
    <CostCell row={row} />
    <td className="num">{hit ? <><span className={stale ? 'vl-dim' : hit.gap >= 0 ? 'vl-up' : undefined}>{bps(hit.gap)}</span><small title={directionLabel(hit.direction, row.a.venue, row.b.venue)}>{stale ? '上次 ' : ''}{directionShort(hit.direction, row.a.venue)} {plain(hit.deviation)} / {plain(hit.entry)}</small></> : row.arb && row.arbReady === false ? <span className="vl-warn">暂未就绪</span> : '—'}<GateLine note={gate} /></td>
    <td className="num">{funding.a} / {funding.b}<small>{venueShort(row.a.venue)} / {venueShort(row.b.venue)}</small></td>
    <td className="num">{row.samples24h}</td>
  </tr>;
});
