import { useEffect, useRef, useState } from 'react';
import { api, ApiError } from './api.ts';
import { useDialogGuard } from './AppDialog.tsx';
import { formatNumber as fmt } from './number-format.ts';
import { tradeRequestWritePath } from '../../src/trade-request.ts';
import { scopedStopQuestion, submitDomainTrade } from './domain-trade-requests.ts';
import { DomainTradeRecovery } from './DomainTradeRecovery.tsx';
import { useLiveResource } from './use-live-resource.ts';
import { clock, stamp } from './labels.ts';
import {
  UNWIND_ORDER_STATE_LABELS, UNWIND_PREFS_STORAGE_KEY, UNWIND_STATUS_LABELS, clearSymbolUnwindPrefs,
  defaultUnwindDraft, formatSpreadSummary, legFillReconcile, mergePairUnwindPrefs, orderAveragePriceText, parseStoredUnwindPrefs,
  parseUnwindPreviewBody, resolveDefaultUnwindSymbol, resolveUnwindDraft, saveLastUnwindSymbol, saveSymbolUnwindPrefs,
  serializeStoredUnwindPrefs, sideTag, unwindConfirmText, unwindDraftEquals, unwindTaskOrdersPath,
  type StoredUnwindPrefs, type UnwindDraft, type UnwindPreviewView, type UnwindStateView, type UnwindTaskOrdersView, type UnwindTaskView,
} from './unwind-form.ts';
import type { AdlPairView, PairView } from './types.ts';

type ScopedDraft = {
  pairId: string;
  marker: string;
  value: UnwindDraft;
};

function readStoredUnwindPrefs(): { prefs: StoredUnwindPrefs; readable: boolean } {
  try {
    return { prefs: parseStoredUnwindPrefs(localStorage.getItem(UNWIND_PREFS_STORAGE_KEY)), readable: true };
  } catch {
    return { prefs: parseStoredUnwindPrefs(null), readable: false };
  }
}

function writeStoredUnwindPrefs(prefs: StoredUnwindPrefs): void {
  try {
    localStorage.setItem(UNWIND_PREFS_STORAGE_KEY, serializeStoredUnwindPrefs(prefs));
  } catch {
    /* 浏览器未允许持久化或容量不足时仅本次打开有效 */
  }
}

function statusTone(status: UnwindTaskView['status']): string {
  if (status === 'running' || status === 'completed') return 'mint';
  if (status === 'halted' || status === 'pausing' || status === 'stopping') return 'amber';
  return 'muted';
}

function legLabel(task: UnwindTaskView, leg: 'sellLong' | 'buyShort'): string {
  const tag = sideTag(task[leg].pairSide);
  return leg === 'sellLong' ? `${tag} 平多卖出` : `${tag} 平空买入`;
}

type UnwindAnswer = { duplicate: boolean; task: UnwindTaskView };
const acceptsUnwind = (answer: UnwindAnswer, pairId: string) => typeof answer?.duplicate === 'boolean'
  && typeof answer.task?.id === 'string' && answer.task.pairId === pairId
  && typeof answer.task.status === 'string' && Object.hasOwn(UNWIND_STATUS_LABELS, answer.task.status);

const canEndTask = (status: UnwindTaskView['status']) => status !== 'completed' && status !== 'canceled' && status !== 'stopping';

function ActiveTaskView({
  task, orders, pairEnabled, hasOpenAdl, stale, onRefresh,
}: {
  task: UnwindTaskView;
  orders: UnwindStateView['activeOrders'];
  pairEnabled: boolean;
  hasOpenAdl: boolean;
  stale: boolean;
  onRefresh: () => void;
}) {
  const dialog = useDialogGuard();
  const [busy, setBusy] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const busyRef = useRef(false);
  const spreadSummary = formatSpreadSummary(task);
  const tif = task.config.timeInForce === 'HIDDEN' ? 'HIDDEN' : 'GTX';
  const sourceTag = task.market?.source === 'ws' ? ' · WS 实时' : task.market?.source === 'rest' ? ' · REST 兜底' : '';
  const canPause = task.status === 'running';
  const canResume = (task.status === 'paused' || task.status === 'halted') && pairEnabled && !hasOpenAdl;
  const canCancel = canEndTask(task.status);
  const currentStatus = useRef(task.status);
  currentStatus.current = task.status;

  const runAction = async (op: 'pause' | 'resume' | 'cancel') => {
    if (busyRef.current) return;
    busyRef.current = true;
    setBusy(true);
    setActionError(null);
    try {
      const result = await submitDomainTrade('aster-gtx', op, requestId =>
        api<UnwindAnswer>(tradeRequestWritePath(`/api/aster/unwind/${encodeURIComponent(task.id)}/${op}`), { body: { requestId }, timeoutMs: 25_000 }), {
        accepts: answer => acceptsUnwind(answer, task.pairId) && answer.task.id === task.id,
        stop: op === 'resume' ? undefined : {
          target: task.id,
          visible: () => dialog.isAlive() && (op === 'pause' ? currentStatus.current === 'running' : canEndTask(currentStatus.current)),
          current: async () => {
            const latest = await api<UnwindStateView>(`/api/aster/unwind/state?pairId=${encodeURIComponent(task.pairId)}`);
            const active = latest?.activeTask;
            return dialog.isAlive() && latest?.available === true && latest.pairId === task.pairId && active?.id === task.id
              && (op === 'pause' ? active.status === 'running' : canEndTask(active.status));
          },
          confirmFirst: op === 'cancel',
          confirm: original => dialog.confirm(scopedStopQuestion(original, op === 'cancel'
            ? `确认结束 ${task.symbol} 双边拆单任务？将撤销该任务在途的 ${tif} 挂单，保留已成交部分。`
            : `确认暂停 ${task.symbol} 双边拆单任务并撤销该任务的在途挂单？`), {
            title: op === 'cancel' ? '确认结束拆单任务' : '确认再次暂停拆单任务',
            confirmLabel: op === 'cancel' ? '结束任务' : '暂停任务', tone: 'danger',
          }),
        },
      });
      if (result.state !== 'cancelled' && dialog.isAlive()) onRefresh();
    } catch (error) {
      if (dialog.isAlive()) setActionError(error instanceof Error ? error.message : String(error));
    } finally {
      busyRef.current = false;
      if (dialog.isAlive()) setBusy(false);
    }
  };

  const openOrders = orders.filter(o => !o.settled);
  const spreadDigits = (() => {
    const idx = task.tickSize.indexOf('.');
    return idx >= 0 ? Math.min(8, Math.max(4, task.tickSize.length - idx - 1)) : 4;
  })();
  const extSpread = task.market?.extBid && task.market?.extAsk
    ? (Number(task.market.extAsk) - Number(task.market.extBid)).toFixed(spreadDigits).replace(/\.?0+$/, '')
    : '—';

  return <div className="unwind-active" data-unwind-task={task.id}>
    <div className="pair-adl-summary unwind-summary">
      <div>
        <span className="muted">合约与状态</span>
        <strong>{task.symbol} · {tif} · <span className={statusTone(task.status)}>{UNWIND_STATUS_LABELS[task.status]}</span></strong>
      </div>
      <div>
        <span className="muted">{tif === 'HIDDEN' ? '外部盘口（隐藏单不扣己方）' : '外部盘口（去己方）'}</span>
        <strong>{task.market?.extBid ?? '—'} / {task.market?.extAsk ?? '—'}</strong>
        <small className="muted">点差 {extSpread} {task.quoteAsset}{task.market?.markPrice ? ` · 标记价 ${task.market.markPrice}` : ''}{task.market ? ` · ${clock(task.market.at)}${sourceTag}` : ''}</small>
      </div>
      <div>
        <span className="muted">当前净偏差 / 上限</span>
        <strong>{task.netFilledGap} / {task.config.maxImbalanceQty}</strong>
        <small className="muted">单笔 {task.config.clipQty} · 间距 {task.config.minGapTicks} tick{task.config.markGuard !== false ? ' · 标记价保护' : ''}</small>
      </div>
      <div>
        <span className="muted">{sideTag(task.sellLong.pairSide)} 平多（卖出 {task.sellLong.account}）</span>
        <strong>{task.sellLong.filledQty} / {task.sellLong.targetQty}</strong>
        <small className="muted">均价 {task.sellLong.avgPrice ?? '—'} · 实盘持仓 {task.sellLong.actualQty}</small>
      </div>
      <div>
        <span className="muted">{sideTag(task.buyShort.pairSide)} 平空（买入 {task.buyShort.account}）</span>
        <strong>{task.buyShort.filledQty} / {task.buyShort.targetQty}</strong>
        <small className="muted">均价 {task.buyShort.avgPrice ?? '—'} · 实盘持仓 {task.buyShort.actualQty}</small>
      </div>
      <div>
        <span className="muted">已匹配平仓价差</span>
        <strong className={spreadSummary.tone}>{spreadSummary.text}</strong>
        <small className="muted">双边匹配 {task.realizedMatchedQty}</small>
      </div>
    </div>

    <div className="execution-live-state">
      {task.reason ? <p className={task.status === 'halted' ? 'danger' : 'amber'}>{task.reason}</p> : null}
      {task.sellLong.pauseReason ? <p className="muted">平多挂单：{task.sellLong.pauseReason}</p> : null}
      {task.buyShort.pauseReason ? <p className="muted">平空挂单：{task.buyShort.pauseReason}</p> : null}
      {actionError ? <p className="message message-error" role="alert">{actionError}</p> : null}
      <div className="form-actions">
        {canPause ? <button type="button" className="button secondary" data-slot="button" data-unwind-pause={task.id} disabled={busy || stale} onClick={() => void runAction('pause')}>暂停撤单</button> : null}
        {canResume ? <button type="button" className="button primary" data-slot="button" data-unwind-resume={task.id} disabled={busy || stale} onClick={() => void runAction('resume')}>继续运行</button> : null}
        {canCancel ? <button type="button" className="button danger" data-slot="button" data-unwind-cancel={task.id} disabled={busy || stale} onClick={() => void runAction('cancel')}>结束任务</button> : null}
      </div>
    </div>

    <div className="table-scroll">
      <table aria-label="在途与最近拆单委托">
        <thead>
          <tr>
            <th>时间</th>
            <th>腿</th>
            <th className="number">限价</th>
            <th className="number">数量</th>
            <th className="number">已成交</th>
            <th>状态</th>
            <th>说明</th>
          </tr>
        </thead>
        <tbody>
          {(openOrders.length ? openOrders : orders.slice(0, 8)).length
            ? (openOrders.length ? openOrders : orders.slice(0, 8)).map(order => <tr key={order.clientOrderId}>
              <td>{clock(order.updatedAt)}</td>
              <td>{legLabel(task, order.leg)}</td>
              <td className="number">{order.price}</td>
              <td className="number">{order.quantity}</td>
              <td className="number">{order.filledQuantity}{order.averagePrice ? ` @ ${order.averagePrice}` : ''}</td>
              <td>{UNWIND_ORDER_STATE_LABELS[order.state]}</td>
              <td>{order.note ?? '—'}</td>
            </tr>)
            : <tr><td colSpan={7} className="muted">暂无挂单记录</td></tr>}
        </tbody>
      </table>
    </div>

    {orders.length > 0 ? <details className="disclosure unwind-orders-history">
      <summary>全部拆单委托明细（显示最近 {orders.length} 笔）</summary>
      <div className="table-scroll">
        <table aria-label="全部拆单委托">
          <thead>
            <tr><th>时间</th><th>单号</th><th>腿</th><th className="number">限价</th><th className="number">数量</th><th className="number">成交</th><th>状态</th><th>备注</th></tr>
          </thead>
          <tbody>
            {orders.map(order => <tr key={order.clientOrderId}>
              <td>{stamp(order.preparedAt)}</td>
              <td>{order.clientOrderId.slice(0, 12)}</td>
              <td>{legLabel(task, order.leg)}</td>
              <td className="number">{order.price}</td>
              <td className="number">{order.quantity}</td>
              <td className="number">{order.filledQuantity}{order.averagePrice ? ` @ ${order.averagePrice}` : ''}</td>
              <td>{UNWIND_ORDER_STATE_LABELS[order.state]}</td>
              <td>{order.note ?? '—'}</td>
            </tr>)}
          </tbody>
        </table>
      </div>
    </details> : null}
  </div>;
}

const UNAVAILABLE_CODES = new Set(['unwind_task_unavailable', 'unwind_unavailable', 'unwind_task_corrupt']);
// Must stay referentially stable: useLiveResource resubscribes when this option changes.
const clearOnAnyError = () => true;

function parseTaskOrders(taskId: string) {
  return (raw: unknown): UnwindTaskOrdersView => {
    const view = raw as UnwindTaskOrdersView | null;
    if (view?.available !== true || view.task?.id !== taskId || !Array.isArray(view.orders) || !Number.isSafeInteger(view.total)) {
      throw new Error('应答缺少可核对的逐笔委托');
    }
    return view;
  };
}

function TaskOrdersView({ task, onExpired }: { task: UnwindTaskView; onExpired: () => void }) {
  // Each entry is the cursor that opened that page; the first page has none.
  const [cursors, setCursors] = useState<(string | null)[]>([null]);
  const cursor = cursors[cursors.length - 1] ?? null;
  const live = useLiveResource<UnwindTaskOrdersView>(unwindTaskOrdersPath(task.id, cursor), {
    intervalMs: null,
    parse: parseTaskOrders(task.id),
    clearOnError: clearOnAnyError,
    onExpired,
  });
  const data = live.data;
  const error = live.error;
  const unavailable = error instanceof ApiError && error.code !== undefined && UNAVAILABLE_CODES.has(error.code);
  const view = data?.task ?? task;

  return <div className="unwind-task-orders" data-unwind-orders={task.id}>
    <div className="unwind-task-orders-head">
      <strong>{stamp(task.createdAt)} · {task.symbol} 逐笔委托</strong>
      <span className="muted">只读本地记录，结束任务保留 {data?.retentionDays ?? 90} 天</span>
    </div>
    {unavailable ? <p className="message message-error" role="alert">逐笔委托不可用：{error.message}</p>
      : error ? <p className="message message-error" role="alert">读取逐笔委托失败：{error.message}</p> : null}
    {!data && !error ? <p className="muted unwind-task-orders-note">正在读取逐笔委托…</p> : null}
    {data ? <>
      <div className="pair-adl-summary unwind-summary">
        {(['sellLong', 'buyShort'] as const).map(leg => {
          const totals = data.legTotals?.[leg] ?? null;
          const verdict = legFillReconcile(view[leg].filledQty, totals?.filledQty);
          return <div key={leg} data-unwind-leg-total={leg} data-unwind-reconcile={verdict}>
            <span className="muted">{legLabel(view, leg)}</span>
            <strong>逐笔合计 {totals ? totals.filledQty : '未知'} / 任务汇总 {view[leg].filledQty}</strong>
            <small className={verdict === 'mismatch' ? 'amber' : 'muted'}>
              {verdict === 'match' ? '两数一致' : verdict === 'mismatch' ? '两数不一致，均按原记录显示' : '逐笔合计未知'}
              {totals ? ` · ${totals.orders} 笔委托 · ${totals.filledOrders} 笔有成交` : ''}
              {totals?.unsettledOrders ? ` · ${totals.unsettledOrders} 笔未结清` : ''}
              {totals?.missingPriceOrders ? ` · ${totals.missingPriceOrders} 笔缺均价` : ''}
            </small>
          </div>;
        })}
        <div>
          <span className="muted">委托总数 / 状态</span>
          <strong>{data.total} 笔 · {UNWIND_STATUS_LABELS[view.status]}</strong>
          <small className="muted">{data.legTotalsNote ?? `第 ${cursors.length} 页 · 每页 ${data.limit} 笔 · 按创建时间倒序`}</small>
        </div>
      </div>
      <div className="table-scroll">
        <table aria-label={`${task.symbol} 拆单逐笔委托`}>
          <thead>
            <tr>
              <th>创建时间</th><th>原委托编号</th><th>腿</th><th>方式</th><th className="number">限价</th><th className="number">数量</th>
              <th className="number">累计成交</th><th className="number">成交均价</th><th>终态</th><th>结算</th><th>发送时间</th><th>说明</th>
            </tr>
          </thead>
          <tbody>
            {data.orders.length ? data.orders.map(order => <tr key={order.clientOrderId} data-unwind-order={order.clientOrderId}>
              <td>{stamp(order.createdAt)}</td>
              <td className="unwind-order-id">{order.clientOrderId}<small className="muted">交易所单号 {order.orderId ?? '未知'} · {order.account}</small></td>
              <td>{legLabel(view, order.leg)}</td>
              <td>{order.timeInForce ?? 'GTX'}</td>
              <td className="number">{order.price}</td>
              <td className="number">{order.quantity}</td>
              <td className="number">{order.filledQuantity}</td>
              <td className="number">{orderAveragePriceText(order)}</td>
              <td>{UNWIND_ORDER_STATE_LABELS[order.state] ?? '未知'}</td>
              <td>{order.settled ? '已结算' : '未结算'}</td>
              <td>{order.sentAt ? stamp(order.sentAt) : '未知'}</td>
              <td>{order.note ?? '—'}</td>
            </tr>)
              : <tr><td colSpan={12} className="muted">{data.total ? '本页没有委托' : '该任务没有委托记录'}</td></tr>}
          </tbody>
        </table>
      </div>
    </> : null}
    <div className="form-actions unwind-task-orders-pager">
      <button type="button" className="button secondary" data-slot="button" data-unwind-orders-prev={task.id}
        disabled={cursors.length <= 1} onClick={() => setCursors(list => list.slice(0, -1))}>上一页</button>
      <button type="button" className="button secondary" data-slot="button" data-unwind-orders-next={task.id}
        disabled={!data?.nextCursor} onClick={() => { const next = data?.nextCursor; if (next) setCursors(list => [...list, next]); }}>下一页</button>
      {error ? <button type="button" className="button secondary" data-slot="button" onClick={() => void live.refresh()}>重新读取</button> : null}
    </div>
  </div>;
}

export function PairUnwindPanel({
  pair, adl, stale, onChanged, onExpired,
}: {
  pair: PairView;
  adl: AdlPairView | null;
  stale: boolean;
  onChanged: () => void;
  onExpired: () => void;
}) {
  const dialog = useDialogGuard();
  const [hasActiveHint, setHasActiveHint] = useState(false);
  const path = `/api/aster/unwind/state?pairId=${encodeURIComponent(pair.id)}`;
  const live = useLiveResource<UnwindStateView>(path, {
    intervalMs: hasActiveHint ? 2_000 : 5_000,
    onExpired,
  });

  const data = live.data;
  const activeTask = data?.activeTask ?? null;
  useEffect(() => {
    setHasActiveHint(Boolean(activeTask && (activeTask.status === 'running' || activeTask.status === 'pausing' || activeTask.status === 'stopping')));
  }, [activeTask?.id, activeTask?.status]);

  const candidates = data?.candidates ?? [];
  const recentTasks = data?.recentTasks ?? [];
  const latestPairTaskId = recentTasks[0]?.id ?? null;
  const currentMarker = `${activeTask?.id ?? ''}|${latestPairTaskId ?? ''}`;
  const currentScope = useRef({ pairId: pair.id, marker: currentMarker });
  currentScope.current = { pairId: pair.id, marker: currentMarker };
  const [scopedDraft, setScopedDraft] = useState<ScopedDraft | null>(null);
  const [prefs, setPrefs] = useState<StoredUnwindPrefs>(() => readStoredUnwindPrefs().prefs);
  const prefsRef = useRef<StoredUnwindPrefs>(prefs);
  const [busy, setBusy] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);
  const busyRef = useRef(false);
  const [expandedTaskId, setExpandedTaskId] = useState<string | null>(null);

  const commitPrefs = (buildNext: (base: StoredUnwindPrefs) => StoredUnwindPrefs) => {
    const built = buildNext(prefsRef.current);
    if (built === prefsRef.current) return;
    const disk = readStoredUnwindPrefs();
    const next = disk.readable ? mergePairUnwindPrefs(disk.prefs, built, pair.id) : built;
    prefsRef.current = next;
    writeStoredUnwindPrefs(next);
    setPrefs(next);
  };

  useEffect(() => {
    const onStorage = (event: StorageEvent) => {
      if (event.key !== UNWIND_PREFS_STORAGE_KEY && event.key !== null) return;
      const disk = readStoredUnwindPrefs();
      if (!disk.readable) return;
      prefsRef.current = disk.prefs;
      setPrefs(disk.prefs);
    };
    window.addEventListener('storage', onStorage);
    return () => window.removeEventListener('storage', onStorage);
  }, []);

  // 切换配对、或活动/历史任务代次变化时清除内存草稿，避免旧草稿覆盖新任务参数或默认持仓估算。
  useEffect(() => {
    setScopedDraft(null);
    setFormError(null);
  }, [pair.id, currentMarker]);

  const draft = scopedDraft && scopedDraft.pairId === pair.id && scopedDraft.marker === currentMarker
    ? scopedDraft.value
    : null;
  const draftCandidate = draft ? candidates.find(c => c.symbol === draft.symbol) ?? null : null;
  const defaultSymbol = resolveDefaultUnwindSymbol({ pairId: pair.id, candidates, recentTasks, prefs });
  const selectedCandidate = draftCandidate ?? candidates.find(c => c.symbol === defaultSymbol) ?? candidates[0] ?? null;
  const symbolTaskId = selectedCandidate ? (recentTasks.find(t => t.symbol === selectedCandidate.symbol)?.id ?? null) : null;
  const resolved = resolveUnwindDraft({ pairId: pair.id, candidate: selectedCandidate, recentTasks, prefs });
  const form = (draft && (!selectedCandidate || draft.symbol === selectedCandidate.symbol)) ? draft : resolved.draft;
  const isDefault = !selectedCandidate || unwindDraftEquals(form, defaultUnwindDraft(selectedCandidate));
  const edit = (patch: Partial<UnwindDraft>) => {
    const nextDraft: UnwindDraft = { ...form, ...patch, symbol: selectedCandidate?.symbol ?? form.symbol };
    setScopedDraft({ pairId: pair.id, marker: currentMarker, value: nextDraft });
    setFormError(null);
    if (data && selectedCandidate) {
      commitPrefs(base => saveSymbolUnwindPrefs(base, pair.id, nextDraft, symbolTaskId, latestPairTaskId));
    }
  };
  const resetToDefault = () => {
    if (!selectedCandidate) return;
    const nextDraft = defaultUnwindDraft(selectedCandidate);
    setScopedDraft(null);
    setFormError(null);
    if (data) {
      commitPrefs(base => (symbolTaskId
        ? saveSymbolUnwindPrefs(base, pair.id, nextDraft, symbolTaskId, latestPairTaskId)
        : clearSymbolUnwindPrefs(base, pair.id, selectedCandidate.symbol, latestPairTaskId)));
    }
  };

  const hasOpenAdl = Boolean(adl?.incident || data?.hasOpenAdl);
  const startBlocked = !data?.available ? (data?.error ?? '拆单模块尚未就绪')
    : !pair.enabled ? '配对未启用，请先启用配对'
      : hasOpenAdl ? '配对正在处理 ADL 事件，暂不能启动拆单'
        : !candidates.length ? '两侧子账号暂未同时持有同一合约的相反方向仓位'
          : null;

  const submitPreviewAndStart = async () => {
    if (busyRef.current || stale || startBlocked) return;
    const effectiveDraft: UnwindDraft = { ...form, symbol: selectedCandidate?.symbol ?? form.symbol };
    const body = parseUnwindPreviewBody(pair.id, effectiveDraft);
    if ('error' in body) { setFormError(body.error); return; }

    busyRef.current = true;
    setBusy(true);
    setFormError(null);
    try {
      const preview = await api<UnwindPreviewView>('/api/aster/unwind/preview', { body, timeoutMs: 20_000 });
      if (!dialog.isAlive() || preview?.pairId !== pair.id || preview.symbol !== body.symbol) return;
      if (typeof preview.previewId !== 'string' || !preview.previewId || !Number.isFinite(preview.expiresAt)) throw new Error('应答缺少可核对的预览');
      const result = await submitDomainTrade('aster-gtx', 'start', requestId =>
        api<UnwindAnswer>(tradeRequestWritePath('/api/aster/unwind/start'), { body: { requestId, previewId: preview.previewId }, timeoutMs: 20_000 }), {
        accepts: answer => acceptsUnwind(answer, preview.pairId) && answer.task.symbol === preview.symbol,
        preview: {
          id: preview.previewId,
          current: async () => {
            const latest = await api<UnwindStateView>(path);
            const scope = currentScope.current;
            return dialog.isAlive() && scope.pairId === pair.id && scope.marker === currentMarker && latest?.pairId === pair.id
              && latest.available === true && latest.pairEnabled === true && latest.hasOpenAdl === false && latest.activeTask === null
              && Array.isArray(latest.recentTasks) && (latest.recentTasks[0]?.id ?? null) === latestPairTaskId;
          },
          confirm: original => dialog.confirm(original
            ? `原请求 ${original} 的受理结果未知，将继续保留原编号。请核对本次新预览。\n\n${unwindConfirmText(preview)}`
            : unwindConfirmText(preview), { title: `确认启动双边挂单平仓 · ${preview.symbol}`, confirmLabel: '确认启动' }),
        },
      });
      if (result.state !== 'cancelled' && dialog.isAlive()) {
        if (result.state === 'submitted') {
          if (data && selectedCandidate) commitPrefs(base => saveSymbolUnwindPrefs(base, pair.id, effectiveDraft, symbolTaskId, latestPairTaskId));
          setScopedDraft(null);
        }
        void live.refresh();
        onChanged();
      }
    } catch (error) {
      if (dialog.isAlive()) setFormError(error instanceof Error ? error.message : String(error));
    } finally {
      busyRef.current = false;
      if (dialog.isAlive()) setBusy(false);
    }
  };

  return <section className="panel pair-unwind-panel" aria-label="双边挂单平仓（错价挂单）" data-unwind-pair={pair.id}>
    <DomainTradeRecovery domain="aster-gtx" onAcknowledged={() => { setFormError(null); void live.refresh(); onChanged(); }} />
    <div className="section-head">
      <div>
        <h2>双边挂单平仓（错价挂单）</h2>
        <span className="muted">支持 Post-Only (GTX) 与隐藏单 (HIDDEN)，100ms WS 盘口实时联动、标记价防毒流与防自成交</span>
      </div>
      <span className="small-note">{activeTask ? UNWIND_STATUS_LABELS[activeTask.status] : data?.available ? '空闲' : '不可用'}</span>
    </div>

    {live.error ? <p className="message message-error" role="alert">读取拆单状态失败：{live.error.message}</p> : null}

    {activeTask ? <ActiveTaskView
      key={activeTask.id}
      task={activeTask}
      orders={data?.activeOrders ?? []}
      pairEnabled={pair.enabled}
      hasOpenAdl={hasOpenAdl}
      stale={stale}
      onRefresh={() => { void live.refresh(); onChanged(); }}
    /> : <form className="pair-settings-form form-stack" data-unwind-form={pair.id} onSubmit={event => { event.preventDefault(); void submitPreviewAndStart(); }}>
      <fieldset className="settings-form-grid">
        <legend>发起双边拆单平仓</legend>
        <label htmlFor={`${pair.id}-unwind-symbol`}>
          目标合约
          <select id={`${pair.id}-unwind-symbol`} data-slot="select-trigger" data-unwind-field="symbol"
            value={selectedCandidate?.symbol ?? ''} disabled={busy || !candidates.length}
            onChange={event => {
              const next = candidates.find(c => c.symbol === event.target.value) ?? null;
              if (next && data) {
                commitPrefs(base => saveLastUnwindSymbol(base, pair.id, next.symbol, latestPairTaskId));
              }
              setScopedDraft(null);
              setFormError(null);
            }}>
            {candidates.length
              ? candidates.map(c => <option key={c.symbol} value={c.symbol}>
                {c.symbol} · {sideTag(c.longPairSide)} 多 {c.longQty} / {sideTag(c.shortPairSide)} 空 {c.shortQty}（净差 {c.initialGap}）
              </option>)
              : <option value="">无双边反向持仓</option>}
          </select>
          <small>只列出两侧子账号同时持有相反方向的合约。</small>
        </label>

        <label htmlFor={`${pair.id}-unwind-mode`}>
          平仓模式
          <select id={`${pair.id}-unwind-mode`} data-slot="select-trigger" data-unwind-field="mode"
            value={form.mode} disabled={busy}
            onChange={event => edit({ mode: event.target.value === 'symmetric' ? 'symmetric' : 'flatten', ...(event.target.value === 'flatten' ? { targetQty: '' } : {}) })}>
            <option value="flatten">双边全平（含初始持仓差额）</option>
            <option value="symmetric">对称减仓（两边各平相同数量）</option>
          </select>
          <small>全平会自动先通过落后侧买/卖单拉平初始差额。</small>
        </label>

        <label htmlFor={`${pair.id}-unwind-tif`}>
          挂单方式
          <select id={`${pair.id}-unwind-tif`} data-slot="select-trigger" data-unwind-field="timeInForce"
            value={form.timeInForce} disabled={busy}
            onChange={event => edit({ timeInForce: event.target.value === 'HIDDEN' ? 'HIDDEN' : 'GTX' })}>
            <option value="GTX">GTX 仅挂单（Post-Only，默认）</option>
            <option value="HIDDEN">HIDDEN 隐藏单（盘口不可见，无 Post-Only）</option>
          </select>
          <small>{form.timeInForce === 'HIDDEN'
            ? '盘口不可见且不做己方深度扣除；与 GTX 互斥，无 Post-Only 保护，在途跳穿可能直接吃单。'
            : '默认推荐：盘口跳穿会由交易所免费拒单，绝不主动吃单并自动扣除己方挂单深度。'}</small>
        </label>

        <label htmlFor={`${pair.id}-unwind-mark-guard`}>
          标记价防毒流
          <select id={`${pair.id}-unwind-mark-guard`} data-slot="select-trigger" data-unwind-field="markGuard"
            value={form.markGuard ? 'on' : 'off'} disabled={busy}
            onChange={event => edit({ markGuard: event.target.value !== 'off' })}>
            <option value="on">开启（按实时标记价约束报价，默认）</option>
            <option value="off">关闭（仅按外部盘口报价）</option>
          </select>
          <small>防止挂单站到标记价不利一侧被套利盘抢单；无标记价流时回退盘口中点约束。</small>
        </label>

        {form.mode === 'symmetric' ? <label htmlFor={`${pair.id}-unwind-target`}>
          对称平仓目标量
          <input id={`${pair.id}-unwind-target`} data-slot="input" data-unwind-field="targetQty" type="text" inputMode="decimal"
            placeholder="留空取两腿较小持仓" value={form.targetQty} disabled={busy}
            onChange={event => edit({ targetQty: event.target.value })} />
          <small>每侧各自平掉这么多（留空自动取两腿较小值）。</small>
        </label> : null}

        <label htmlFor={`${pair.id}-unwind-clip`}>
          单笔挂单量
          <input id={`${pair.id}-unwind-clip`} data-slot="input" data-unwind-field="clipQty" type="text" inputMode="decimal"
            value={form.clipQty} disabled={busy} onChange={event => edit({ clipQty: event.target.value })} />
          <small>每次每侧最大挂单量，建议控制在盘口一档以内。</small>
        </label>

        <label htmlFor={`${pair.id}-unwind-imbalance`}>
          最大允许净敞口
          <input id={`${pair.id}-unwind-imbalance`} data-slot="input" data-unwind-field="maxImbalanceQty" type="text" inputMode="decimal"
            value={form.maxImbalanceQty} disabled={busy} onChange={event => edit({ maxImbalanceQty: event.target.value })} />
          <small>一侧领先成交达到该值时暂停领先侧，只追平落后侧。</small>
        </label>

        <label htmlFor={`${pair.id}-unwind-improve`}>
          内缩跳动点 <span>0–5 tick</span>
          <input id={`${pair.id}-unwind-improve`} data-slot="input" data-unwind-field="improveTicks" type="text" inputMode="numeric"
            value={form.improveTicks} disabled={busy} onChange={event => edit({ improveTicks: event.target.value })} />
          <small>平衡时相对外部买一/卖一向盘口内缩的档数。</small>
        </label>

        <label htmlFor={`${pair.id}-unwind-skew`}>
          落后侧追平档数 <span>0–10 tick</span>
          <input id={`${pair.id}-unwind-skew`} data-slot="input" data-unwind-field="skewTicks" type="text" inputMode="numeric"
            value={form.skewTicks} disabled={busy} onChange={event => edit({ skewTicks: event.target.value })} />
          <small>出现净偏差时落后侧按比例追平、领先侧退至外部盘口后排排队。</small>
        </label>

        <label htmlFor={`${pair.id}-unwind-gap`}>
          最小防自成交间距 <span>1–50 tick</span>
          <input id={`${pair.id}-unwind-gap`} data-slot="input" data-unwind-field="minGapTicks" type="text" inputMode="numeric"
            value={form.minGapTicks} disabled={busy} onChange={event => edit({ minGapTicks: event.target.value })} />
          <small>双边同时挂单时，卖单价 − 买单价至少保持这么多个跳动点。</small>
        </label>

        <label htmlFor={`${pair.id}-unwind-interval`}>
          轮询间隔 <span>秒</span>
          <input id={`${pair.id}-unwind-interval`} data-slot="input" data-unwind-field="intervalSec" type="text" inputMode="decimal"
            value={form.intervalSec} disabled={busy} onChange={event => edit({ intervalSec: event.target.value })} />
          <small>1.5 至 30 秒，仅使用普通请求额度，不占用 ADL 预留。</small>
        </label>
      </fieldset>

      {startBlocked ? <p className="muted">{startBlocked}</p> : null}
      {formError ? <p className="message message-error" role="alert">{formError}</p> : null}
      <div className="form-actions">
        <button type="submit" className="button primary" data-slot="button" data-unwind-preview={pair.id}
          disabled={busy || stale || Boolean(startBlocked)} title={startBlocked ?? undefined}>
          {busy ? '正在获取实时盘口…' : '预览并启动拆单'}
        </button>
        <button type="button" className="button secondary" data-slot="button" data-unwind-reset={pair.id}
          disabled={busy || !selectedCandidate || isDefault} title="恢复按当前持仓估算的默认参数"
          onClick={resetToDefault}>
          恢复默认
        </button>
      </div>
    </form>}

    {data?.recentTasks.length ? <details className="disclosure unwind-recent-tasks">
      <summary>历史拆单记录（最近 {data.recentTasks.length} 次）</summary>
      <div className="table-scroll">
        <table aria-label="历史拆单任务">
          <thead>
            <tr><th>时间</th><th>合约</th><th>模式</th><th className="number">平多成交</th><th className="number">平空成交</th><th>实现价差</th><th>状态</th><th>逐笔</th></tr>
          </thead>
          <tbody>
            {data.recentTasks.map(item => <tr key={item.id} data-unwind-history={item.id}>
              <td>{stamp(item.createdAt)}</td>
              <td>{item.symbol}</td>
              <td>{item.config.mode === 'flatten' ? '全平' : '对称'} · {item.config.timeInForce ?? 'GTX'}</td>
              <td className="number">{fmt(item.sellLong.filledQty)} @ {item.sellLong.avgPrice ?? '—'}</td>
              <td className="number">{fmt(item.buyShort.filledQty)} @ {item.buyShort.avgPrice ?? '—'}</td>
              <td>{formatSpreadSummary(item).text}</td>
              <td>{UNWIND_STATUS_LABELS[item.status]}</td>
              <td>
                <button type="button" className="button secondary" data-slot="button" data-unwind-orders-toggle={item.id}
                  aria-expanded={expandedTaskId === item.id}
                  onClick={() => setExpandedTaskId(current => (current === item.id ? null : item.id))}>
                  {expandedTaskId === item.id ? '收起' : '展开'}
                </button>
              </td>
            </tr>)}
          </tbody>
        </table>
      </div>
      {(() => {
        const expanded = data.recentTasks.find(item => item.id === expandedTaskId);
        return expanded ? <TaskOrdersView key={expanded.id} task={expanded} onExpired={onExpired} /> : null;
      })()}
    </details> : null}
  </section>;
}
