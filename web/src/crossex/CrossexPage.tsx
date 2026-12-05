// 改编自 project-aggregation 工作台 modules/crossex/src/App.tsx（提交 7745181）。差异：没有工作台外壳（hub-bridge），
// 读取只在页面可见且在线时进行；接收行情监控带入的精确合约；接口改为
// /api/crossex/*，经 api.ts 发出（x-pa-executor 头，没有 CSRF 令牌），请求编号用 request-ids.ts；
// 设置页不填写或移除 API 密钥，未连接账户时顶部按钮是「账户设置」；内容区是 div.crossex-main（外壳已有 <main>）；页脚「源代码」
// 指向本仓库（运行版本的源代码）；交易写入异常后按原编号查权威回执，401 立即提示重新登录。
// 子页面地址为 #/crossex[/trade|/hedge|/orders|/settings]。
import './crossex.css';
import { lazy, Suspense, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { AlertCircle, AlertTriangle, ArrowLeftRight, RefreshCw, LayoutDashboard, CandlestickChart, ListOrdered, Settings2 } from 'lucide-react';
import { api, writeTradeRequest } from '../api.ts';
import { LazyBoundary } from '../LazyBoundary.tsx';
import { cleanHubQuery } from '../../../src/vendor/hub-navigation.mjs';
import { newRequestId } from '../request-ids.ts';
import { createLatestRead } from './latest-read.ts';
import { createServerClock, sourceIsStale, STATE_POLL_MS } from './freshness.ts';
import { readPollDelay, observeReadWake, usePageActivity } from './page-activity.ts';
import type { LiveBootstrap, LiveOrder, LivePreview, LiveState, PositionActionInput, PreviewInput } from './live-types.ts';
import { positionPreviewChanged } from './position-actions.ts';
import { BOOTSTRAP_REFRESH_MS, latestBootstrap, needsCatalog, parseBootstrap, readRetryDelay, stateReadPath } from './live-loading.ts';
import { time, venue } from './display.ts';
import { liveStatus, orderIsTerminal } from './live-display.ts';
import { cancelAccountReady, cancellationBlocked, currentCancelOrder, selectCancelOrder, UNSETTLED_ORDER_REASON } from './cancel-order.ts';
import type { CancelSelection } from './cancel-order.ts';
import { createPendingRequestStore, hasKnownLegacyConfirmation, readRequestStatus, readScopedRequestStatus, requestStorageKey, resolveRequestStatus, samePendingRequest } from './live-requests.ts';
import type { PendingRequest } from './live-requests.ts';
import { CROSSEX_API, CROSSEX_BOOTSTRAP_PATH, CROSSEX_SETTINGS_PATH, sessionExpired } from './crossex-api.ts';
import AccountOverview from './AccountOverview.tsx';
import PortfolioPanel from './PortfolioPanel.tsx';
import { useInstruments } from './live-market.ts';

const TradingTerminal = lazy(() => import('./TradingTerminal.tsx'));
const ManualHedgePanel = lazy(() => import('./ManualHedgePanel.tsx'));
const SettingsForm = lazy(() => import('./SettingsForm.tsx'));
const HistoryPanel = lazy(() => import('./HistoryPanel.tsx'));
const TradeReview = lazy(() => import('./TradeReview.tsx').then(m => ({ default: m.TradeReview })));
const CancelReview = lazy(() => import('./TradeReview.tsx').then(m => ({ default: m.CancelReview })));

import type { CrossexTab } from '../route-parse.ts';
export type { CrossexTab };
const tabs: [CrossexTab, string, typeof ArrowLeftRight][] = [['positions', '持仓', LayoutDashboard], ['trade', '交易', CandlestickChart], ['hedge', '对冲', ArrowLeftRight], ['orders', '订单', ListOrdered], ['settings', '设置', Settings2]];
export const crossexHref = (tab: CrossexTab) => tab === 'positions' ? '#/crossex' : `#/crossex/${tab}`;

export function CrossexPage({ tab, onExpired }: { tab: CrossexTab; onExpired: () => void }) {
  const hub = usePageActivity();
  const expired = useRef(onExpired); expired.current = onExpired;
  const [state, setState] = useState<LiveState | null>(null), [online, setOnline] = useState(false);
  const [bootstrap, setBootstrap] = useState<LiveBootstrap | null>(null), [bootstrapError, setBootstrapError] = useState(''), [bootstrapLoading, setBootstrapLoading] = useState(false);
  const [bootstrapRevision, setBootstrapRevision] = useState(0);
  const [error, setError] = useState(''), [readError, setReadError] = useState(''), [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<{ message: string; uncertain?: boolean } | null>(null);
  const [preview, setPreview] = useState<LivePreview | null>(null), [cancelSelection, setCancelSelection] = useState<CancelSelection | null>(null);
  const cancelAuthorization = useRef<CancelSelection | null>(null);
  const reviewCancel = useCallback((next: CancelSelection | null) => { cancelAuthorization.current = next; setCancelSelection(next); }, []);
  useLayoutEffect(() => { reviewCancel(null); return () => { cancelAuthorization.current = null; }; }, [tab, reviewCancel]);
  const [positionPreview, setPositionPreview] = useState<PositionActionInput | null>(null), [previewInvalidated, setPreviewInvalidated] = useState(false);
  const [confirmRejected, setConfirmRejected] = useState(false);
  const previewInput = useRef<PreviewInput | null>(null);
  const [requestStore] = useState(() => {
    let storage: Storage | null = null;
    try { storage = window.sessionStorage; } catch { /* The numbered write needs durable session storage. */ }
    return createPendingRequestStore(storage, requestStorageKey(location.pathname + '#/crossex'));
  });
  const [{ requests: pendingRequests, readable: requestStorageReadable, projectionPending }, setPendingRequests] = useState(() => requestStore.read());
  const syncRollbackSlot = useCallback(() => { requestStore.syncRollbackSlot(); setPendingRequests(requestStore.read()); }, [requestStore]);
  useEffect(() => { if (hub.readActive) syncRollbackSlot(); }, [hub.readActive, syncRollbackSlot]);
  const [now, setNow] = useState(0);
  const operationPending = useRef(false);
  const lifecycle = useRef({ active: hub.readActive, mutating: false, tab }); lifecycle.current.active = hub.readActive; lifecycle.current.tab = tab;
  const serverClock = useRef(createServerClock());
  const instruments = useInstruments(hub.readActive && needsCatalog(tab), hub.background);
  const bootstrapFailures = useRef(0), stateFailures = useRef(0);
  const bootstrapReader = useRef<ReturnType<typeof createLatestRead<LiveBootstrap>> | null>(null);
  if (!bootstrapReader.current) bootstrapReader.current = createLatestRead<LiveBootstrap>({
    canRead: () => lifecycle.current.active && !lifecycle.current.mutating,
    load: async signal => {
      setBootstrapLoading(true);
      return parseBootstrap(await api<unknown>(CROSSEX_BOOTSTRAP_PATH, { signal, timeoutMs: 8000 }));
    },
    onData: data => { bootstrapFailures.current = 0; setBootstrap(data); setBootstrapError(''); setBootstrapLoading(false); },
    onError: cause => { if (sessionExpired(cause)) expired.current(); bootstrapFailures.current++; setBootstrapLoading(false); setBootstrapError(cause instanceof Error && cause.name !== 'TimeoutError' ? cause.message : '读取连接信息超时，请重试。'); },
    timeoutMs: 8000,
  });
  const cancelBootstrap = useCallback(() => { bootstrapReader.current?.cancel(); setBootstrapLoading(false); }, []);
  const refreshBootstrap = useCallback(() => bootstrapReader.current!.refresh(), []);
  const loadBootstrap = tab === 'settings' || !bootstrap && !state;
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined, epoch = 0, stopped = false;
    const synchronize = () => {
      const version = ++epoch; clearTimeout(timer); cancelBootstrap();
      if (!loadBootstrap || !hub.readActive || busy || stopped) return;
      const poll = async () => {
        if (version !== epoch || stopped) return;
        await refreshBootstrap();
        if (version === epoch && !stopped) timer = setTimeout(poll, readPollDelay(bootstrapFailures.current ? readRetryDelay(bootstrapFailures.current) : BOOTSTRAP_REFRESH_MS, hub.background));
      };
      void poll();
    };
    synchronize(); const stopWake = observeReadWake(synchronize);
    return () => { stopped = true; epoch++; clearTimeout(timer); cancelBootstrap(); stopWake(); };
  }, [hub.readActive, hub.background, loadBootstrap, busy, bootstrapRevision, refreshBootstrap, cancelBootstrap]);
  const reader = useRef<ReturnType<typeof createLatestRead<LiveState & { requestStartedAt: number; requestedTab: CrossexTab }>> | null>(null);
  if (!reader.current) reader.current = createLatestRead<LiveState & { requestStartedAt: number; requestedTab: CrossexTab }>({
    canRead: () => lifecycle.current.active && lifecycle.current.tab !== 'settings' && !lifecycle.current.mutating,
    load: async signal => {
      const requestStartedAt = performance.now(), requestedTab = lifecycle.current.tab;
      const data = await api<LiveState>(stateReadPath(requestedTab), { signal, timeoutMs: 12_000 });
      if (!data.live) throw new Error('服务尚未提供完整实盘账户状态，请更新服务后重试');
      return { ...data, requestStartedAt, requestedTab };
    },
    onData: ({ requestStartedAt, requestedTab, ...data }) => {
      if (requestedTab !== lifecycle.current.tab) return;
      stateFailures.current = 0;
      serverClock.current.sample(data.now, requestStartedAt); setState(data); setOnline(true); setReadError(''); setNow(serverClock.current.now());
    },
    onError: cause => { if (sessionExpired(cause)) expired.current(); stateFailures.current++; setOnline(false); setReadError(cause instanceof Error ? cause.name === 'TimeoutError' ? '读取超时，保留上次数据；恢复连接后继续查询。' : cause.message : '连接中断，保留上次数据。'); },
  });
  const cancelRead = useCallback(() => reader.current?.cancel(), []);
  const refresh = useCallback((force = false) => reader.current!.refresh(force), []);
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined, epoch = 0, stopped = false;
    const synchronize = () => {
      setNow(serverClock.current.now());
      const version = ++epoch; clearTimeout(timer); cancelRead();
      if (!hub.readActive || tab === 'settings' || stopped) return;
      const poll = async () => { if (version !== epoch || stopped) return; const startedAt = performance.now(); await refresh(); if (version === epoch && !stopped) timer = setTimeout(poll, readPollDelay(stateFailures.current ? readRetryDelay(stateFailures.current) : Math.max(0, STATE_POLL_MS - (performance.now() - startedAt)), hub.background)); };
      void poll();
    };
    // Ageing the data every second re-renders the whole tree; skip it while the tab is hidden.
    const ageTimer = setInterval(() => { if (hub.readActive && !hub.background) setNow(serverClock.current.now()); }, 1000);
    synchronize(); const stopWake = observeReadWake(synchronize);
    return () => { stopped = true; epoch++; clearTimeout(timer); clearInterval(ageTimer); cancelRead(); stopWake(); };
  }, [hub.readActive, hub.background, tab, refresh, cancelRead]);
  const finishCheck = useCallback((pending: PendingRequest, result: ReturnType<typeof resolveRequestStatus>) => {
    if (!result.resolved) return false;
    if (!requestStore.remove(pending)) throw new Error('已核实原请求，浏览器暂时无法更新待核对记录。');
    setPendingRequests(requestStore.read());
    setNotice({ message: result.notSubmitted ? `服务已核实原请求 ${pending.id} 未提交。` : `已核实原请求 ${pending.id} 的结果，请核对订单与持仓。` });
    return true;
  }, [requestStore]);
  useEffect(() => {
    if (busy || operationPending.current || !online || !state) return;
    const matched = pendingRequests.find(pending => hasKnownLegacyConfirmation(pending, state.live, now));
    if (matched) {
      try { finishCheck(matched, { resolved: true, notSubmitted: false }); }
      catch (cause) { if (cause instanceof Error) setError(cause.message); }
    }
  }, [state, online, now, busy, pendingRequests, finishCheck]);
  useEffect(() => {
    if (!hub.readActive || busy || !pendingRequests.length) return;
    const controller = new AbortController();
    for (const pending of pendingRequests) {
      if (!pending.contract) continue;
      void readScopedRequestStatus(pending, controller.signal).then(result => {
        if (!controller.signal.aborted && !operationPending.current) finishCheck(pending, result);
      }).catch(cause => { if (!controller.signal.aborted && sessionExpired(cause)) expired.current(); });
    }
    return () => controller.abort();
  }, [pendingRequests, busy, hub.readActive, finishCheck]);
  const connectionInfo = latestBootstrap(bootstrap, state);

  async function runOperation<T>(perform: () => Promise<T>): Promise<T | null> {
    if (operationPending.current) return null;
    operationPending.current = true; lifecycle.current.mutating = true; cancelRead(); cancelBootstrap(); setBusy(true); setError(''); setNotice(null);
    try { return await perform(); }
    catch (cause) {
      if (sessionExpired(cause)) expired.current();
      setError(cause instanceof Error ? cause.message : '请求未完成，请稍后重试。');
      return null;
    } finally {
      lifecycle.current.mutating = false;
      try {
        if (lifecycle.current.tab === 'settings') setBootstrapRevision(value => value + 1);
        else await refresh(true);
      } finally { operationPending.current = false; setBusy(false); }
    }
  }

  async function mutate<T>(route: `/api/${string}`, input: object): Promise<T | null> {
    const administrative = route === CROSSEX_SETTINGS_PATH;
    if (administrative ? !connectionInfo : !state || tradingDisabled) return null;
    return runOperation(async () => {
      const data = await api<T>(route, { body: input, timeoutMs: 30_000, ...(administrative ? { method: 'PUT' as const } : {}) });
      if (administrative) setOnline(false);
      return data;
    });
  }

  async function dispatchPending(pending: PendingRequest, input: { orderId: string } | { previewId: string }) {
    const saved = requestStore.add(pending);
    setPendingRequests(requestStore.read());
    if (!saved) throw new Error('浏览器无法保存原请求编号，本次未发送。请允许会话存储后重试。');
    // A POST response may come from an intermediary. The original numbered GET settles the record.
    try { await writeTradeRequest(`${CROSSEX_API}/${pending.kind}`, { ...input, requestId: pending.id }, { timeoutMs: 30_000 }); }
    catch (cause) { if (sessionExpired(cause)) expired.current(); }
  }

  const go = (value: CrossexTab) => { location.hash = crossexHref(value); window.scrollTo(0, 0); };
  const queryPending = (pending: PendingRequest) => runOperation(async () => {
    if (!requestStore.read().requests.some(item => samePendingRequest(item, pending))) return;
    let result: ReturnType<typeof resolveRequestStatus>;
    try { result = pending.contract ? await readScopedRequestStatus(pending) : resolveRequestStatus(pending, await readRequestStatus(pending)); }
    catch (cause) {
      if (sessionExpired(cause)) expired.current();
      setNotice({ message: `请求 ${pending.id} 暂不可读，已保留原编号。`, uncertain: true });
      return;
    }
    if (!finishCheck(pending, result)) setNotice({ message: `请求 ${pending.id} 仍待核对，已保留原编号。`, uncertain: true });
  });
  const queryAccount = () => {
    const saved = requestStore.read();
    if (!saved.readable || saved.requests.length) return refresh(true);
    return runOperation(async () => {
      if (!connectionInfo) throw new Error('连接信息尚未读取，请重试读取连接信息。');
      await api(`${CROSSEX_API}/refresh`, { body: {}, timeoutMs: 30_000 });
      setNotice({ message: '已查询账户与订单状态。' });
    });
  };
  const previewGeneration = useRef(0);
  const clearHedgePreview = useCallback(() => {
    previewGeneration.current++;
    previewInput.current = null;
    setPreview(null); setPositionPreview(null); setPreviewInvalidated(false); setConfirmRejected(false);
  }, []);
  const previewOrder = async (input: PreviewInput) => {
    const generation = previewGeneration.current;
    const data = await mutate<LivePreview | { preview: LivePreview }>(`${CROSSEX_API}/preview`, input);
    if (generation !== previewGeneration.current) return false;
    if (data) { previewInput.current = input; setPreview('preview' in data ? data.preview : data); setPositionPreview(input.kind === 'position' ? input : null); setPreviewInvalidated(false); setConfirmRejected(false); }
    return !!data;
  };
  const closePreview = () => { setPreview(null); setConfirmRejected(false); };
  const repreviewOrder = async () => { if (previewInput.current) await previewOrder(previewInput.current); };
  const confirmOrder = async () => {
    if (!preview || positionPreviewInvalid || tradingDisabled || preview.legs.some(leg => !leg.reduceOnly) && openingDisabled) return;
    const attempted = await runOperation(async () => {
      const saved = requestStore.read();
      if (!saved.readable || saved.requests.length) throw new Error('请先核对原请求，本次委托未发送。');
      await dispatchPending({ version: 1, contract: 1, id: newRequestId(), kind: 'confirm' }, { previewId: preview.id });
      return true;
    });
    if (!attempted) { setConfirmRejected(true); return; }
    closePreview(); go('orders');
  };
  const confirmCancel = async () => {
    const selected = cancelAuthorization.current;
    if (!selected || operationPending.current || !cancelSelectionValid) return;
    await runOperation(async () => {
      const startedAt = performance.now();
      const current = await api<LiveState>(stateReadPath('orders'), { timeoutMs: 12_000 });
      const snapshotTime = current.now + (performance.now() - startedAt);
      if (cancelAuthorization.current !== selected || !lifecycle.current.active || document.hidden || !navigator.onLine || location.hash !== crossexHref('orders') ||
          !cancelAccountReady(current.live, snapshotTime)) throw new Error('当前账户状态或撤单授权已变化，请重新核对。');
      const order = currentCancelOrder(current.live, selected);
      if (!order) throw new Error('当前账户、连接或所选订单已变化，请重新核对。');
      const saved = requestStore.read();
      if (!saved.readable || cancellationBlocked(saved.requests, current.live, selected.target)) throw new Error('请先核对原撤单请求，本次未发送。');
      await dispatchPending({ version: 1, contract: 1, id: newRequestId(), kind: 'cancel', target: selected.target }, { orderId: order.id });
    });
    if (cancelAuthorization.current === selected) reviewCancel(null);
  };
  const initial = cleanHubQuery(history.state?.crossexImport) ?? {};
  const incomingId = tab === 'hedge' ? initial.importId : undefined;
  useLayoutEffect(clearHedgePreview, [tab, incomingId, clearHedgePreview]);
  const marketStale = sourceIsStale(state?.source, now, online);
  const live = state?.live;
  const accountStale = !online || !live || live.stale || live.partial || !live.asOf || now - live.asOf > 15_000 || live.asOf > now + 1000;
  const accountStatus = !live?.connection.configured ? live?.status || 'offline'
    : !online ? 'offline' : live.partial ? 'partial' : accountStale ? 'stale' : live.status;
  const tradingDisabled = busy || !live?.tradingAllowed || accountStale || !requestStorageReadable || pendingRequests.length > 0;
  const openingDisabled = tradingDisabled || !!state?.config.entryPaused;
  const cancelAccountVerified = online && cancelAccountReady(live, now);
  const mayCancelOrder = (order: LiveOrder) => {
    if (busy || !live || !cancelAccountVerified || !requestStorageReadable) return false;
    const selected = selectCancelOrder(live, order);
    return !!selected && !cancellationBlocked(pendingRequests, live, selected.target);
  };
  const cancelSelectionValid = !!cancelSelection && !!live && requestStorageReadable && cancelAccountVerified &&
    !cancellationBlocked(pendingRequests, live, cancelSelection.target) && !!currentCancelOrder(live, cancelSelection);
  const positionPreviewInvalid = !!preview && !!positionPreview && (previewInvalidated || !live || positionPreviewChanged(positionPreview, live));
  useEffect(() => { if (positionPreviewInvalid) setPreviewInvalidated(true); }, [positionPreviewInvalid]);
  // The clock re-renders this page every second; the orders and positions only change with an account read.
  const config = state?.config, orders = live?.orders, positions = live?.positions, pending = pendingRequests.length > 0;
  const revision = useMemo(() => JSON.stringify([config, pending, orders?.map(o => [o.id, o.status, o.filledQuantity]), positions?.map(p => [p.id, p.quantity])]), [config, pending, orders, positions]);
  const capacityContext = live && state ? { live: { ...live, stale: accountStale }, active: hub.readActive, background: hub.background,
    now, readNow: serverClock.current.now, revision } : null;
  const extraAlerts = live?.alerts.map(item => typeof item === 'string' ? item : item.message || item.reason).filter((item): item is string => !!item && !live.reasons.includes(item) && item !== live.connection.error) || [];
  const accountWarnings = live ? [
    ...(accountStale && live.connection.configured && !cancelAccountVerified ? [live.partial ? '账户数据不完整，保留上次已知数据，暂停交易。' : '账户数据待更新，保留上次已知数据，暂停交易。'] : []),
    ...live.reasons.map(reason => reason === UNSETTLED_ORDER_REASON && cancelAccountVerified ? '存在待核对订单。可单独撤销已核实的其他活动订单。' : reason),
    ...(live.connection.error ? [live.connection.error] : []),
  ].filter((item, index, all) => all.indexOf(item) === index) : [];
  // Every source here blocks or pauses trading (server reasons gate tradingAllowed; alerts carry no severity), so all stay fully visible.
  const alerts = [...accountWarnings, ...extraAlerts.filter(item => !accountWarnings.includes(item))];
  const counts: Partial<Record<CrossexTab, number>> = live ? { positions: live.positions.length, orders: live.orders.filter(order => !orderIsTerminal(order.status)).length } : {};

  return <div className="crossex-page"><div className="app hub-embedded"><header className="topbar"><a className="brand" href={crossexHref('positions')}><span className="brand-icon"><ArrowLeftRight size={21}/></span><h1>Gate <strong>CrossEx</strong></h1><span className="tag live-tag">LIVE</span></a>
    <nav aria-label="模块功能">{tabs.map(([id, label, Icon]) => <button key={id} type="button" aria-current={tab === id ? 'page' : undefined} onClick={() => go(id)}><Icon size={15}/>{label}{counts[id] != null && <span className="count" aria-hidden="true">{counts[id]}</span>}</button>)}</nav>
    <div className="header-actions"><span className={'connection-badge ' + (!accountStale && live?.connection.connected ? 'positive' : 'warning')}><i className={'status-dot ' + (!accountStale && live?.connection.connected ? 'live' : '')}/>{!connectionInfo ? '读取连接信息' : !connectionInfo.connection.configured ? '未连接账户' : accountStale ? '待同步' : '账户已连接'}</span><button type="button" className="icon-button" disabled={busy} onClick={() => { if (tab === 'settings') void refreshBootstrap(); else void refresh(true); }} aria-label="刷新页面状态"><RefreshCw size={15}/></button><button type="button" className="primary small" onClick={() => go('settings')}>{connectionInfo?.connection.configured ? '管理账户' : '账户设置'}</button></div>
  </header><div className="crossex-main">
    {(error || tab !== 'settings' && readError) && <div className="notice error" role="alert"><AlertCircle size={16}/><span>{error || readError}</span>{error && <button type="button" onClick={() => setError('')} aria-label="关闭操作提示">×</button>}</div>}
    {!requestStorageReadable && <div className="notice warning" role="alert">浏览器无法读取已保存的请求编号。请恢复会话存储后重新读取页面。</div>}
    {projectionPending.length > 0 && <div className="notice warning" role="status">
      <span>请求 {projectionPending.join('、')} 已核实，旧版记录待同步。</span>
      <button type="button" disabled={busy} onClick={syncRollbackSlot}>同步旧版记录</button>
    </div>}
    {pending && <section aria-label="待核对请求">{pendingRequests.map(request => <div key={`${request.contract ?? 'legacy'}:${request.kind}:${request.id}`} className="notice warning" role="status">
      <span>{request.kind === 'cancel' ? '撤单' : '委托'}待核对{request.target ? ` · UID ${request.target.accountId} · ${venue(request.target.exchange)} ${request.target.orderId}` : request.orderId ? ` · 订单 ${request.orderId}` : ''}<br/>请求 {request.id}</span>
      <button type="button" disabled={busy} onClick={() => void queryPending(request)} aria-label={`查询原请求 ${request.id}`}>查询原请求</button>
    </div>)}</section>}
    {notice && <div className={'notice ' + (notice.uncertain ? 'warning' : 'success')} role="status"><span>{notice.message}</span><button type="button" aria-label="关闭状态提示" onClick={() => setNotice(null)}>×</button></div>}
    {preview && <LazyBoundary key={preview.id} what="订单核对弹窗" className="notice error" onDismiss={closePreview} dismissLabel="关闭"><Suspense fallback={<div className="notice" role="status"><span>正在加载订单核对弹窗…</span><button type="button" onClick={closePreview} aria-label="取消订单核对">×</button></div>}><TradeReview key={preview.id} preview={preview} now={now} busy={busy} disabled={positionPreviewInvalid || (preview.legs.some(leg => !leg.reduceOnly) ? openingDisabled : tradingDisabled)} invalidReason={positionPreviewInvalid ? '持仓数量、方向或账户已变化，请关闭并重新预览。' : undefined} error={error} rejected={confirmRejected} close={closePreview} confirm={() => void confirmOrder()} repreview={live && String(live.connection.version) === String(preview.connectionVersion) ? () => void repreviewOrder() : undefined}/></Suspense></LazyBoundary>}
    {cancelSelection && <LazyBoundary key={cancelSelection.target.orderId} what="撤单核对弹窗" className="notice error" onDismiss={() => reviewCancel(null)} dismissLabel="关闭"><Suspense fallback={<div className="notice" role="status"><span>正在加载撤单核对弹窗…</span><button type="button" onClick={() => reviewCancel(null)} aria-label="取消撤单核对">×</button></div>}><CancelReview order={cancelSelection.order} target={cancelSelection.target} busy={busy} valid={cancelSelectionValid} close={() => reviewCancel(null)} confirm={() => void confirmCancel()}/></Suspense></LazyBoundary>}
    {tab === 'settings' && <LazyBoundary key="settings" what="账户设置" className="notice error"><Suspense fallback={<div className="empty panel loading-state" role="status"><p>正在加载账户设置…</p></div>}><SettingsForm config={connectionInfo?.config || null} connection={connectionInfo?.connection ?? null} limits={connectionInfo?.limits ?? null} ready={!!connectionInfo} loading={bootstrapLoading} loadError={bootstrapError} retry={() => void refreshBootstrap()} busy={busy} save={async input => !!await mutate(CROSSEX_SETTINGS_PATH, input)}/></Suspense></LazyBoundary>}
    {tab === 'settings' ? null : !state || !live ? <div className="empty panel loading-state"><p>{readError ? '账户状态尚未读取，可重试或先查看账户设置。' : '正在读取 Gate CrossEx 账户状态…'}</p><div className="filters"><button type="button" disabled={busy} onClick={() => void refresh(true)}>重试账户状态</button><button type="button" className="primary" onClick={() => go('settings')}>账户设置</button></div></div> : <>
      <div className="account-identity strip"><div>{alerts.length ? <span className="strip-alert warning"><AlertTriangle size={13}/>{alerts.length} 项提醒</span> : <span className="strip-quiet">无提醒</span>}<i className="strip-sep"/><span className="strip-brand">Gate CrossEx</span><strong>{live.connection.accountId ? 'UID ' + live.connection.accountId : live.connection.connected ? 'UID 未返回' : '账户尚未连接'}</strong><span>Key {live.connection.keySuffix ? '•••• ' + live.connection.keySuffix : '—'}</span><span>{live.connection.positionMode === 'SINGLE' ? '单向持仓' : live.connection.positionMode === 'DUAL' ? '双向持仓' : '持仓模式待查询'}</span><span className={accountStale ? 'warning' : 'positive'}>{liveStatus(accountStatus)}</span><i className="strip-sep"/><span>账户来源 {time(live.asOf)}</span></div><div><button type="button" className="text-button" disabled={busy || !live.connection.configured} onClick={() => void queryAccount()}><RefreshCw size={12}/>{busy ? '处理中…' : '查询账户与订单'}</button></div></div>
      {alerts.length > 0 && <ul className="strip-risks" role="status" aria-label="交易风险提示">{alerts.map(item => <li key={item}><AlertCircle size={13}/><span>{item}</span></li>)}</ul>}
      {state.config.entryPaused && (tab === 'trade' || tab === 'hedge') && <p className="inline-state warning">新开仓已暂停，可在设置中恢复；仍可手动平仓和撤单。</p>}
      {tab === 'positions' && <><AccountOverview live={live} stale={accountStale}/><PortfolioPanel positionFundingRates={state.positionFundingRates} now={now} fundingOpportunities={state.fundingOpportunities || []} marketStale={marketStale} live={{ ...live, stale: accountStale }} instruments={instruments.items} disabled={tradingDisabled || !!preview} preview={previewOrder} previewError={error} budget={state.config.notionalPerLeg} entryPaused={!!state.config.entryPaused} capacityContext={capacityContext!} catalogError={instruments.error} close={positions => previewOrder({ kind: 'close', positions })}/></>}
      {tab === 'trade' && <LazyBoundary key="trade" what="双边交易终端" className="notice error"><Suspense fallback={<div className="empty panel loading-state" role="status"><p>正在加载交易终端…</p></div>}><TradingTerminal instruments={instruments.items} catalogError={instruments.error} live={live} budget={state.config.notionalPerLeg} active={hub.readActive} background={hub.background} disabled={openingDisabled} preview={previewOrder} capacityContext={capacityContext!}/></Suspense></LazyBoundary>}
      {tab === 'hedge' && <LazyBoundary key="hedge" what="手动对冲与机会带入" className="notice error"><Suspense fallback={<div className="empty panel loading-state" role="status"><p>正在加载对冲面板…</p></div>}><ManualHedgePanel key={initial.importId ?? 'manual'} initial={initial} opportunities={state.opportunities || []} readNow={() => serverClock.current.now()} clearPreview={clearHedgePreview} instruments={instruments.items} catalogError={instruments.error} live={live} budget={state.config.notionalPerLeg} slippageBps={state.config.slippageBps} fx={state.fx} active={hub.readActive} background={hub.background} disabled={openingDisabled} fundingOpportunities={state.fundingOpportunities || []} now={now} monitorStale={marketStale} preview={previewOrder} capacityContext={capacityContext!}/></Suspense></LazyBoundary>}
      {tab === 'orders' && <LazyBoundary key="orders" what="历史订单" className="notice error"><Suspense fallback={<div className="empty panel loading-state" role="status"><p>正在加载订单列表…</p></div>}><HistoryPanel live={live} mayCancel={mayCancelOrder} querying={busy} query={() => void queryAccount()} cancel={order => { if (mayCancelOrder(order)) reviewCancel(selectCancelOrder(live, order)); }}/></Suspense></LazyBoundary>}

    </>}
    <footer className="app-footer"><span><i className="status-dot"/>手动实盘 · 北京时间 · 2 秒状态刷新</span><span><a href="https://github.com/hxx344/trading-platform" target="_blank" rel="noreferrer">源代码</a><b>·</b><a href="https://github.com/your-quantguy/gate-crossex" target="_blank" rel="noreferrer">参考 your-quantguy/gate-crossex</a><b>·</b><a href="https://www.gnu.org/licenses/agpl-3.0.html" target="_blank" rel="noreferrer">AGPL-3.0-only</a></span></footer>
  </div>
  </div></div>;
}
