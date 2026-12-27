// DEX 价差子模块「下单测速」（#/varlighter/order-bench，docs/dexspread.md 第 26 节）：
// - 通过远价 Buy IOC 零成交探针在实盘连接器与 nonce 队列上实测下单提交与确认延时；
// - Entropy 自动附带 userAbstraction 账户模式（unifiedAccount vs default/disabled）对照；
// - 结果写入 varlighter.sqlite 的 state 键，最多保留最近 30 次对比。
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { LoaderCircle, Play, RefreshCw, Square, Trash2 } from 'lucide-react';
import { readOrderBenchReceipt } from '../../../src/dex/order-bench-receipt.ts';
import { api } from '../api.ts';
import { useDialogGuard } from '../AppDialog.tsx';
import { Callout, StatePanel, TableEmpty } from '../StateViews.tsx';
import { readFailure } from '../live-resource.ts';
import { useCoarseNow, useLiveResource } from '../use-live-resource.ts';
import type { OrderBenchMethod, OrderBenchPendingView, OrderBenchReceiptView, OrderBenchRunView, OrderBenchVenue, OrderBenchVenueView, OrderBenchView } from '../../../src/varlighter/views.ts';
import { Badge, Metric, stampMsText, stampText, useWrite } from './parts.tsx';
import { dexCommand, submitDexCommand } from './dex-trade-requests.ts';
import { VARLIGHTER_BASE, age, price, usd, varLighterHref } from './varlighter-form.ts';
import {
  DEFAULT_ORDER_BENCH_FORM,
  ORDER_BENCH_DEFAULT_CANCEL_DELAY_MS,
  ORDER_BENCH_MAX_CANCEL_DELAY_MS,
  ORDER_BENCH_MAX_COUNT,
  ORDER_BENCH_MAX_INTERVAL_MS,
  ORDER_BENCH_MAX_NOTIONAL_USD,
  ORDER_BENCH_MAX_OFFSET_BPS,
  ORDER_BENCH_METHODS,
  ORDER_BENCH_METHOD_LABELS,
  ORDER_BENCH_MIN_CANCEL_DELAY_MS,
  ORDER_BENCH_MIN_INTERVAL_MS,
  ORDER_BENCH_MIN_OFFSET_BPS,
  benchClassificationBadge,
  benchMethodLabel,
  benchStatusBadge,
  defaultBenchSymbol,
  entropyAccountModeBadge,
  entropyAccountModeShort,
  formatBenchMs,
  formatSignedBenchMs,
  isFreshBenchMarket,
  orderBenchConfirmText,
  orderBenchRequestStore,
  orderBenchRunConfirmed,
  parseOrderBenchView,
  previewProbeOrder,
  validateOrderBenchForm,
  type OrderBenchForm,
} from './varlighter-order-bench-form.ts';

const ORDER_BENCH_PATH = `${VARLIGHTER_BASE}/order-bench`;
const IDLE_REFRESH_MS = 5_000;
const RUNNING_REFRESH_MS = 1_000;
const READ_TIMEOUT_MS = 15_000;
const requests = orderBenchRequestStore(() => window.sessionStorage);

function requireReceipt(value: unknown, requestId: string): OrderBenchReceiptView {
  const receipt = readOrderBenchReceipt(value, requestId);
  if (!receipt) throw new Error('下单测速应答缺少匹配的受理编号');
  return receipt;
}

export function VarLighterOrderBench({ onExpired }: { onExpired: () => void }) {
  const [fastPoll, setFastPoll] = useState(false);
  const live = useLiveResource<OrderBenchView>(ORDER_BENCH_PATH, {
    intervalMs: fastPoll ? RUNNING_REFRESH_MS : IDLE_REFRESH_MS,
    timeoutMs: READ_TIMEOUT_MS,
    parse: parseOrderBenchView,
    onExpired,
  });
  const data = live.data;
  const failure = readFailure(live);
  const liveReady = live.status === 'ready';
  const clockNow = useCoarseNow(1_000, live.receivedAt);
  // P1-10：以单调时钟 + 本地墙钟较大值追踪快照已过时长，避免轮询失败、离线或系统回拨时钟时旧报价仍显示新鲜。
  const receivedAnchorRef = useRef<{ receivedAt: number | null; mono: number | null }>({ receivedAt: null, mono: null });
  if (receivedAnchorRef.current.receivedAt !== live.receivedAt) {
    receivedAnchorRef.current = {
      receivedAt: live.receivedAt,
      mono: live.receivedAt === null ? null : (typeof performance !== 'undefined' ? performance.now() : null),
    };
  }
  const computeExtraAgeMs = (nowWall: number): number => {
    const { receivedAt, mono } = receivedAnchorRef.current;
    if (receivedAt === null) return Infinity;
    const wallElapsed = Math.max(0, nowWall - receivedAt);
    const monoElapsed = mono !== null && typeof performance !== 'undefined'
      ? Math.max(0, performance.now() - mono)
      : 0;
    return Math.max(wallElapsed, monoElapsed);
  };
  const extraAgeMs = computeExtraAgeMs(clockNow);
  const write = useWrite();
  const dialog = useDialogGuard();

  const [form, setForm] = useState<OrderBenchForm>(DEFAULT_ORDER_BENCH_FORM);
  const [selectedRunId, setSelectedRunId] = useState<string | null>(null);
  const [verifiedHigh, setVerifiedHigh] = useState('');
  const [savedRequest, setSavedRequest] = useState(requests.read);
  const [recoveredRunId, setRecoveredRunId] = useState<string | null>(null);
  const requestId = typeof savedRequest === 'object' ? savedRequest?.id : undefined;
  const receipt = useLiveResource<OrderBenchReceiptView>(`${ORDER_BENCH_PATH}/request-status?requestId=${encodeURIComponent(requestId ?? '')}`, {
    enabled: Boolean(requestId && write.busy !== 'start'),
    intervalMs: null,
    timeoutMs: READ_TIMEOUT_MS,
    parse: raw => requireReceipt(raw, requestId ?? ''),
    onExpired,
  });
  const accepted = receipt.status === 'ready' ? receipt.data : null;
  const confirmed = accepted && orderBenchRunConfirmed(data, accepted) ? accepted : null;
  const clearRequest = useCallback((expected: string) => {
    requests.clear(expected);
    setSavedRequest(requests.read());
  }, []);
  const clearWriteMessage = write.clear;
  useEffect(() => {
    if (!requestId || !confirmed) return;
    setSelectedRunId(confirmed.runId);
    setRecoveredRunId(confirmed.runId);
    clearWriteMessage();
    clearRequest(requestId);
  }, [clearRequest, clearWriteMessage, confirmed, requestId]);

  useEffect(() => {
    setFastPoll(Boolean(data?.active));
  }, [data?.active]);

  const activeRun = data?.active ?? null;
  const venues = data?.venues ?? [];
  const selectedVenueView = useMemo(
    () => venues.find(item => item.venue === form.venue) ?? venues[0] ?? null,
    [venues, form.venue],
  );

  // 初始化或切换场所后自动补齐当前场所可用的默认标的（优先新鲜 NVDA）。
  useEffect(() => {
    if (!selectedVenueView) return;
    if (form.symbol && selectedVenueView.markets.some(m => m.symbol === form.symbol)) return;
    const nextSym = defaultBenchSymbol(selectedVenueView);
    if (nextSym !== form.symbol) setForm(current => ({ ...current, symbol: nextSym }));
  }, [selectedVenueView, form.symbol]);

  const selectedMarket = useMemo(
    () => selectedVenueView?.markets.find(m => m.symbol === form.symbol) ?? null,
    [selectedVenueView, form.symbol],
  );
  const preview = useMemo(
    () => previewProbeOrder(form.venue, selectedMarket, form.offsetBps, extraAgeMs),
    [form.venue, selectedMarket, form.offsetBps, extraAgeMs],
  );
  const startProblem = data?.keysProblem ?? (data?.legacy ? '请先核对旧版测速记录' : null);
  const validation = useMemo(
    () => validateOrderBenchForm(form, selectedVenueView, startProblem, Boolean(activeRun), extraAgeMs, liveReady),
    [form, selectedVenueView, startProblem, activeRun, extraAgeMs, liveReady],
  );

  // 确认弹窗期间可能轮询刷新过盘口、断网或任务状态，引用最新快照二次核对后再发请求。
  const formRef = useRef(form);
  formRef.current = form;
  const venuesRef = useRef(venues);
  venuesRef.current = venues;
  const keysProblemRef = useRef(startProblem);
  keysProblemRef.current = startProblem;
  const activeRunRef = useRef(activeRun);
  activeRunRef.current = activeRun;
  const liveReadyRef = useRef(liveReady);
  liveReadyRef.current = liveReady;
  const writeBusyRef = useRef(write.busy);
  writeBusyRef.current = write.busy;

  const forgetRequest = async () => {
    const expected = requestId ?? (savedRequest === 'invalid' ? savedRequest : null);
    if (!expected || writeBusyRef.current !== null) return;
    if (!await dialog.confirm('已通过测速历史、原账户订单与持仓核对这次请求？清除待查标记后可再次发起新的测速。', {
      title: '清除测速待查标记', confirmLabel: '已核对，清除标记', tone: 'danger',
    })) return;
    if (dialog.isAlive() && writeBusyRef.current === null) clearRequest(expected);
  };
  const recovery = savedRequest && (
    <section className="panel" aria-label="下单测速请求核对">
      <div className="panel-heading"><h2>下单测速请求核对</h2></div>
      <div className="vl-bench-pending">
        {requestId ? <p>请求编号 <code>{requestId}</code></p> : null}
        <p role="status">{savedRequest === 'unavailable' ? '无法读取本站的会话存储。请允许会话存储后刷新。'
          : savedRequest === 'invalid' ? '本地测速编号无法读取，请先手动核对测速历史和原账户。'
          : write.busy === 'start' ? '正在等待测速受理应答。'
          : accepted ? '已查到原请求受理记录，正在核对测速结果。'
          : receipt.status === 'loading' ? '正在按原编号查询。'
          : '暂未确认测速结果。旧版服务可能不支持原号查询，可在测速历史与原账户核对。'}</p>
        <div className="vl-actions vl-bench-head-actions">
          {requestId ? <button type="button" className="button secondary" disabled={write.busy !== null || receipt.status === 'loading'} onClick={() => { void receipt.refresh(); void live.refresh(); }}>查询原请求</button> : null}
          {savedRequest !== 'unavailable' ? <button type="button" className="button secondary" disabled={write.busy !== null} onClick={() => void forgetRequest()}>核对后清除标记</button> : null}
        </div>
      </div>
    </section>
  );

  if (!data) {
    return <>{recovery}{failure
      ? <StatePanel kind="error" title="读取下单测速失败" detail={failure} />
      : <StatePanel kind="loading" title="加载下单测速中…" />}</>;
  }

  const displayedRun: OrderBenchRunView | null = activeRun
    ?? (selectedRunId ? data.history.find(item => item.id === selectedRunId) ?? null : null)
    ?? data.history[0]
    ?? null;
  const busy = write.busy !== null;

  const setVenue = (venue: OrderBenchVenue) => {
    const view = venues.find(item => item.venue === venue) ?? null;
    setForm(current => ({
      ...current,
      venue,
      probeType: venue === 'entropy' ? current.probeType : 'far_ioc',
      symbol: defaultBenchSymbol(view, extraAgeMs),
    }));
  };

  const setProbeType = (probeType: OrderBenchMethod) => {
    if (form.venue !== 'entropy' && probeType === 'far_alo_cancel') return;
    setForm(current => ({ ...current, probeType }));
  };

  const handleStart = async () => {
    if (!validation.ok || !liveReadyRef.current || savedRequest !== null || writeBusyRef.current !== null) return;
    const confirmedBody = validation.body;
    const msg = orderBenchConfirmText(validation.venueView.name, validation.market, confirmedBody, validation.preview);
    if (!await dialog.confirm(msg, { title: '确认启动下单测速', confirmLabel: '确认发送探针', tone: 'danger' })) return;
    if (!dialog.isAlive() || writeBusyRef.current !== null) return;

    const latestVenue = venuesRef.current.find(item => item.venue === formRef.current.venue) ?? null;
    const recheck = validateOrderBenchForm(
      formRef.current,
      latestVenue,
      keysProblemRef.current,
      Boolean(activeRunRef.current),
      computeExtraAgeMs(Date.now()),
      liveReadyRef.current,
    );
    if (!recheck.ok) {
      void dialog.alert(recheck.error, { title: '测速条件已变化', tone: 'warning' });
      return;
    }
    if (
      recheck.body.venue !== confirmedBody.venue
      || recheck.body.symbol !== confirmedBody.symbol
      || recheck.body.probeType !== confirmedBody.probeType
      || recheck.body.cancelDelayMs !== confirmedBody.cancelDelayMs
      || recheck.body.count !== confirmedBody.count
      || recheck.body.intervalMs !== confirmedBody.intervalMs
      || recheck.body.offsetBps !== confirmedBody.offsetBps
    ) {
      void dialog.alert('测速标的或参数在确认期间已更新，已取消启动，请核对后再试', { title: '参数已变更', tone: 'warning' });
      return;
    }

    setRecoveredRunId(null);
    void write.run(
      'start',
      () => submitDexCommand('order-bench-start', { ...recheck.body }),
      ({ receipt: ack, result }) => {
        const view = result.state === 'available' ? parseOrderBenchView(result.value) : null;
        if (view) live.commit(view);
        else void live.refresh();
        setSelectedRunId(ack.reference.id);
        return `已受理 ${recheck.venueView.name} ${recheck.market.symbol} 下单测速（${recheck.body.count} 笔）`;
      },
    );
  };

  const handleStop = () => {
    if (!activeRun || busy) return;
    const runId = activeRun.id;
    void write.run(
      'stop',
      () => dexCommand<OrderBenchView>('order-bench-stop', { runId }),
      res => {
        live.commit(res);
        return '已发送停止下单测速指令，将在当前在途探针结束后收尾';
      },
    );
  };

  const handleClear = async () => {
    if (activeRun || !data.history.length || writeBusyRef.current !== null) return;
    if (!await dialog.confirm(`清空最近 ${data.history.length} 条下单测速历史记录？该操作不可撤销，不影响实盘成交。`, {
      title: '清空下单测速历史',
      confirmLabel: '确认清空',
      tone: 'danger',
    })) return;
    if (!dialog.isAlive() || writeBusyRef.current !== null || activeRunRef.current) return;

    void write.run(
      'clear',
      () => api<OrderBenchView>(`${ORDER_BENCH_PATH}/clear`, { body: {} }),
      res => {
        live.commit(res);
        setSelectedRunId(null);
        return '已清空下单测速历史';
      },
    );
  };

  const handlePending = async (item: OrderBenchPendingView, action: 'reconcile' | 'cancel' | 'manual') => {
    if (writeBusyRef.current !== null) return;
    if (action === 'manual' && !await dialog.confirm(`已在原账户核对 ${item.venue} ${item.symbol} 订单 ${item.clientId}，并已处理对应成交与持仓？确认后将解除这笔订单的阻塞。`, {
      title: '人工结清测速单', confirmLabel: '已核对并结清', tone: 'danger',
    })) return;
    if (action === 'cancel' && !await dialog.confirm(`向 ${item.venue} 发起撤单并核对 ${item.symbol} 挂单 ${item.clientId}？若撤单确认零成交将自动结清；若已成交请在原账户处理敞口后人工结清。`, {
      title: '撤单并核对测速单', confirmLabel: '确认撤单并核对', tone: 'danger',
    })) return;
    if (!dialog.isAlive() || writeBusyRef.current !== null) return;
    const body = {
      venue: item.venue,
      symbol: item.symbol,
      clientId: item.clientId,
      ...(action === 'manual' ? { confirm: String(item.clientId) } : {}),
      ...(action === 'cancel' ? { cancel: true } : {}),
    };
    void write.run(
      `pending-${action}-${item.clientId}`,
      () => dexCommand<OrderBenchView>(action === 'manual' ? 'order-bench-settle' : 'order-bench-reconcile', body),
      res => {
        live.commit(res);
        const still = res.pending.find(p => p.clientId === item.clientId);
        if (!still) return '该测速单已结清';
        return still.status === 'filled' ? '已核实成交，请在原账户处理敞口后人工结清' : '该测速单仍待核对，请刷新或前往原账户处理';
      },
    );
  };

  const gap = data.legacy;
  const verified = gap?.lastClientId === null ? (/^\d+$/.test(verifiedHigh.trim()) ? Number(verifiedHigh) : undefined) : gap?.knownHighWater;
  const canSettleGap = !!gap && verified !== undefined && Number.isSafeInteger(verified) && verified >= gap.knownHighWater && verified < 2 ** 48;
  const settleLegacy = async () => {
    if (!gap || !canSettleGap || writeBusyRef.current !== null) return;
    if (!await dialog.confirm(`已核对旧版测速使用过的所有交易账户，逐笔检查订单、成交和持仓，并处理了敞口？确认最高自编号为 ${verified}。`, {
      title: '结清旧版测速记录', confirmLabel: '已核对所有原账户', tone: 'danger',
    })) return;
    if (!dialog.isAlive() || writeBusyRef.current !== null) return;
    const body = { legacy: true, ...gap, highWater: verified, confirm: String(verified) };
    void write.run('legacy', () => dexCommand<OrderBenchView>('order-bench-settle', body), res => {
      live.commit(res); setVerifiedHigh(''); return '旧版测速记录已人工结清';
    });
  };

  return <>
    {recovery}
    {recoveredRunId ? <Callout tone="success">已按原请求编号找回测速，运行结果见下方记录。</Callout> : null}
    {failure ? (
      <p className="vl-note err" role="status">
        刷新失败：{failure}（停留在 {live.receivedAt ? new Date(live.receivedAt).toLocaleTimeString() : '—'}）
      </p>
    ) : null}

    <Callout tone="warning">
      下单测速会复用实盘连接器与 nonce 队列发送真实远价买单探针（三场所支持「远价 Buy IOC」，Entropy 另支持「远价 Buy ALO 挂单→驻留撤单→链上时间戳核对」；买一折让 100–500 基点、单笔上限 ${data.maxNotionalUsd}、严禁在有同标的实盘持仓时运行）。
      设计为零成交；若发生意外成交或结果未知会立即中止并触发告警，不计入 <code>entropy_cost</code>。
    </Callout>

    {data.keysProblem ? <Callout tone="error">{data.keysProblem}</Callout> : null}

    {gap && <section className="panel" aria-label="旧版测速记录待核对">
      <div className="panel-heading"><h2>旧版测速记录待核对</h2></div>
      <div className="vl-bench-pending">
        <strong>所有场所已暂停新开仓和测速</strong>
        <p>从自编号 {gap.firstClientId}{gap.lastClientId !== null ? ` 至 ${gap.lastClientId}` : ' 起'} 缺少部分订单记录。请在旧版测速使用过的每个账户核对订单、成交和持仓，处理对应敞口。</p>
        {gap.lastClientId === null && <label>核实后的最高自编号（至少 {gap.knownHighWater}）
          <input inputMode="numeric" value={verifiedHigh} onChange={event => setVerifiedHigh(event.target.value)} />
        </label>}
        <div className="vl-toolbar">
          <button
            type="button"
            className="button danger"
            disabled={busy || !canSettleGap}
            title={busy ? '测速请求处理中，请稍候' : !canSettleGap ? `请先填写不小于 ${gap.knownHighWater} 的有效最高自编号` : undefined}
            onClick={() => void settleLegacy()}
          >结清旧版测速记录</button>
        </div>
      </div>
    </section>}

    {data.pending?.length > 0 && <section className="panel" aria-label="待核对测速单">
      <div className="panel-heading"><h2>待核对测速单</h2></div>
      {data.pending.map(item => <div className="vl-bench-pending" key={item.clientId}>
        <strong>{venues.find(v => v.venue === item.venue)?.name ?? item.venue} · {item.symbol}</strong>
        <p>订单 {item.clientId} · {stampText(item.sentAt)} · 买入 {item.qty}，限价 {price(item.limit)}</p>
        <p>原账户指纹 {item.accountHash ?? '旧记录未保存'} · {item.status === 'filled' ? `已成交 ${item.filledQty ?? '数量待核实'}` : '结果待核对'}</p>
        <div className="vl-actions vl-bench-head-actions">
          <button
            type="button"
            className="button secondary"
            disabled={busy || activeRun?.venue === item.venue || !item.accountHash}
            title={busy ? '测速请求处理中，请稍候' : activeRun?.venue === item.venue ? '该场所正在运行测速，请先等待完成或停止' : !item.accountHash ? '旧记录缺少账户指纹，请到交易所核实后人工结清' : undefined}
            onClick={() => void handlePending(item, 'reconcile')}
          >查询原订单</button>
          {item.venue === 'entropy' && item.status !== 'filled' ? (
            <button
              type="button"
              className="button secondary"
              disabled={busy || activeRun?.venue === item.venue || !item.accountHash}
              title={busy ? '测速请求处理中，请稍候' : activeRun?.venue === item.venue ? '该场所正在运行测速，请先等待完成或停止' : !item.accountHash ? '旧记录缺少账户指纹，请到交易所核实后人工结清' : undefined}
              onClick={() => void handlePending(item, 'cancel')}
            >撤单并核对</button>
          ) : null}
          <button
            type="button"
            className="button danger"
            disabled={busy || activeRun?.venue === item.venue}
            title={busy ? '测速请求处理中，请稍候' : activeRun?.venue === item.venue ? '该场所正在运行测速，请先等待完成或停止' : undefined}
            onClick={() => void handlePending(item, 'manual')}
          >人工结清</button>
        </div>
      </div>)}
    </section>}

    <section className="vl-bench-venues" aria-label="各场所测速就绪状态">
      {data.venues.map(venue => <VenueReadyCard key={venue.venue} venue={venue} activeVenue={activeRun?.venue ?? null} extraAgeMs={extraAgeMs} />)}
    </section>

    <section className="panel" aria-label="发起下单测速">
      <div className="panel-heading">
        <h2>发起下单测速</h2>
        <span className="muted">
          {form.venue === 'entropy' && form.probeType === 'far_alo_cancel'
            ? 'Entropy 远价 Buy ALO 挂单 + cancelByCloid 撤单（reduceOnly: false）'
            : 'Buy IOC（reduceOnly: false）'}
          {' '}· 历史上限 {data.historyLimit} 次 · <a href={varLighterHref('settings')}>管理实盘凭据 →</a>
        </span>
      </div>

      <div className="vl-toolbar">
        <div className="vl-seg" role="group" aria-label="选择测速场所">
          {data.venues.map(item => (
            <button
              type="button"
              key={item.venue}
              disabled={Boolean(activeRun)}
              aria-pressed={form.venue === item.venue}
              onClick={() => setVenue(item.venue)}
            >
              {item.name}
            </button>
          ))}
        </div>
        {form.venue === 'entropy' ? (
          <div className="vl-seg" role="group" aria-label="选择测速方式">
            {ORDER_BENCH_METHODS.map(method => (
              <button
                type="button"
                key={method}
                disabled={Boolean(activeRun)}
                aria-pressed={form.probeType === method}
                onClick={() => setProbeType(method)}
              >
                {ORDER_BENCH_METHOD_LABELS[method]}
              </button>
            ))}
          </div>
        ) : null}
        <span className="grow" />
        <button type="button" className="button secondary" onClick={() => void live.refresh()}>
          <RefreshCw size={14} aria-hidden="true" />
          刷新状态
        </button>
      </div>

      <div className="vl-bench-form">
        <label className="vl-field">
          标的
          <select
            value={form.symbol}
            disabled={Boolean(activeRun) || !selectedVenueView?.markets.length}
            onChange={event => setForm(current => ({ ...current, symbol: event.target.value }))}
          >
            {selectedVenueView?.markets.length
              ? selectedVenueView.markets.map(m => (
                  <option key={m.symbol} value={m.symbol}>
                    {m.symbol}{m.bid !== null && m.ask !== null ? ` · ${price(m.bid)} / ${price(m.ask)}${isFreshBenchMarket(m, extraAgeMs) ? '' : '（过期）'}` : ' · 暂无报价'}
                  </option>
                ))
              : <option value="">暂无可用标的</option>}
          </select>
          <small>
            {selectedMarket
              ? `步长精度 价${selectedMarket.priceDecimals}/量${selectedMarket.sizeDecimals} · 最小名义 $${selectedMarket.minQuote}${selectedMarket.quoteAgeMs !== null ? (Number.isFinite(extraAgeMs) ? ` · 行情 ${Math.round((selectedMarket.quoteAgeMs + extraAgeMs) / 1000)}s 前` : ' · 行情时间未知') : ''}`
              : '等待场所市场目录与盘口流就绪'}
          </small>
        </label>

        <label className="vl-field">
          探针次数（次）
          <input
            inputMode="numeric"
            value={form.count}
            disabled={Boolean(activeRun)}
            onChange={event => setForm(current => ({ ...current, count: event.target.value }))}
          />
          <small>1 到 {data.maxCount} 次；第 1 笔通常含冷启动建连，第 2 笔起反映稳态</small>
        </label>

        <label className="vl-field">
          发送间隔（毫秒）
          <input
            inputMode="numeric"
            value={form.intervalMs}
            disabled={Boolean(activeRun)}
            onChange={event => setForm(current => ({ ...current, intervalMs: event.target.value }))}
          />
          <small>{ORDER_BENCH_MIN_INTERVAL_MS} 到 {ORDER_BENCH_MAX_INTERVAL_MS} ms，错开节流窗口</small>
        </label>

        <label className="vl-field">
          偏离买一（基点）
          <input
            inputMode="numeric"
            value={form.offsetBps}
            disabled={Boolean(activeRun)}
            onChange={event => setForm(current => ({ ...current, offsetBps: event.target.value }))}
          />
          <small>{ORDER_BENCH_MIN_OFFSET_BPS} 到 {ORDER_BENCH_MAX_OFFSET_BPS} 基点（买一向下折让，如 300 = -3%）</small>
        </label>

        {form.venue === 'entropy' && form.probeType === 'far_alo_cancel' ? (
          <label className="vl-field">
            撤单前驻留（毫秒）
            <input
              inputMode="numeric"
              value={form.cancelDelayMs}
              disabled={Boolean(activeRun)}
              onChange={event => setForm(current => ({ ...current, cancelDelayMs: event.target.value }))}
            />
            <small>{ORDER_BENCH_MIN_CANCEL_DELAY_MS} 到 {ORDER_BENCH_MAX_CANCEL_DELAY_MS} ms（默认 {ORDER_BENCH_DEFAULT_CANCEL_DELAY_MS} ms，挂入簿后再撤单）</small>
          </label>
        ) : null}

        <label className="vl-field vl-bench-note-field">
          备注（可选，最多 60 字）
          <input
            value={form.note}
            maxLength={60}
            disabled={Boolean(activeRun)}
            placeholder="例如：切换手动分账后对比"
            onChange={event => setForm(current => ({ ...current, note: event.target.value }))}
          />
          <small>用于区分统一账户 / 标准账户或网络改动前后的对比记录</small>
        </label>
      </div>

      <div className={`vl-bench-preview${preview.ok ? '' : ' warn'}`}>
        {preview.ok
          ? <>
              单笔预览：买一 <strong>{price(preview.bid)}</strong> →{' '}
              {form.venue === 'entropy' && form.probeType === 'far_alo_cancel'
                ? <>远价 Buy ALO 挂单限价 <strong>{price(preview.limit)}</strong>（驻留 {form.cancelDelayMs} ms 后撤单）</>
                : <>远价 Buy IOC 限价 <strong>{price(preview.limit)}</strong></>}
              ，数量 <strong>{price(preview.qty)}</strong>，估算名义 <strong>{usd(preview.notionalUsd)}</strong>
              <span className="muted">（远低于安全上限 ${ORDER_BENCH_MAX_NOTIONAL_USD}）</span>
            </>
          : <span>无法发单：{preview.reason}</span>}
      </div>

      <div className="vl-actions">
        {!activeRun ? (
          <button
            type="button"
            className="button primary"
            disabled={!validation.ok || busy || savedRequest !== null}
            title={busy ? '测速请求处理中，请稍候' : savedRequest !== null ? '存在待核对的原测速请求，请先在顶部完成核对' : !validation.ok ? validation.error : undefined}
            onClick={() => void handleStart()}
          >
            {write.busy === 'start' ? <LoaderCircle size={14} className="spin" aria-hidden="true" /> : <Play size={14} aria-hidden="true" />}
            开始下单测速
          </button>
        ) : (
          <button
            type="button"
            className="button danger"
            disabled={busy}
            title={busy ? '停止请求发送中，请稍候' : undefined}
            onClick={handleStop}
          >
            {write.busy === 'stop' ? <LoaderCircle size={14} className="spin" aria-hidden="true" /> : <Square size={14} aria-hidden="true" />}
            停止测速（已完成 {activeRun.probes.length} / {activeRun.count}）
          </button>
        )}
        {!activeRun && !validation.ok ? <span className="vl-note err">{validation.error}</span> : null}
        {write.message ? <Callout tone={write.message.tone}>{write.message.text}</Callout> : null}
      </div>
    </section>

    <RunDetailPanel run={displayedRun} now={data.now} isActive={Boolean(activeRun && displayedRun?.id === activeRun.id)} />

    <section className="panel" aria-label="历史下单测速对比">
      <div className="panel-heading">
        <h2>历史对比（最近 {data.history.length} / {data.historyLimit} 次）</h2>
        <div className="vl-actions vl-bench-head-actions">
          <span className="muted">点击行可下方查看逐笔探针明细与冷/温拆分</span>
          <button
            type="button"
            className="button secondary"
            disabled={busy || Boolean(activeRun) || !data.history.length}
            onClick={() => void handleClear()}
          >
            <Trash2 size={14} aria-hidden="true" />
            清空历史
          </button>
        </div>
      </div>
      {data.history.length ? <div className="vl-table"><table>
        <thead>
          <tr>
            <th>时间</th>
            <th>场所 · 标的</th>
            <th>模式 / 连接</th>
            <th className="num">基线 RTT</th>
            <th className="num">提交耗时 P50</th>
            <th className="num">确认 P50 / P90</th>
            <th className="num">首单 / 预热</th>
            <th className="num">成功 / 拒单 / 异常</th>
            <th>状态</th>
            <th>备注</th>
          </tr>
        </thead>
        <tbody>
          {data.history.map(run => {
            const st = benchStatusBadge(run.status);
            const modeBadge = run.venue === 'entropy' ? entropyAccountModeBadge(run.accountMode) : null;
            const selected = displayedRun?.id === run.id;
            const anom = run.summary.filledCount + run.summary.unknownCount;
            return <tr key={run.id} className={`vl-bench-row${selected ? ' vl-bench-active-row' : ''}`} onClick={event => {
              if (!(event.target as HTMLElement).closest('button, a, input, select')) setSelectedRunId(run.id);
            }}>
              <td>
                <button
                  type="button"
                  className="vl-bench-select-btn"
                  aria-pressed={selected}
                  aria-label={`选择测速记录 ${stampText(run.startedAt)} · ${run.venueName} ${run.symbol}`}
                  onClick={() => setSelectedRunId(run.id)}
                >
                  {stampText(run.startedAt)}
                </button>
                <small>{age(run.startedAt, data.now)}</small>
              </td>
              <td>
                <span className="vl-symbol">
                  {run.venueName} · {run.symbol}
                  {run.method === 'far_alo_cancel' ? <> <Badge tone="info">ALO 挂撤</Badge></> : null}
                </span>
                <small>
                  折让 {run.offsetBps} bps · {run.probes.length}/{run.count} 笔
                  {run.method === 'far_alo_cancel' ? ` · 驻留 ${run.cancelDelayMs ?? ORDER_BENCH_DEFAULT_CANCEL_DELAY_MS} ms` : ''}
                </small>
              </td>
              <td>
                {run.venue === 'entropy'
                  ? <>{modeBadge ? <Badge tone={modeBadge.tone}>{modeBadge.label}</Badge> : <span className="vl-dim">未知</span>}{run.entropyWsReady !== null && run.entropyWsReady !== undefined ? <small>{run.entropyWsReady ? '下单 WS 就绪' : '下单走 HTTP'}</small> : null}</>
                  : <Badge tone={run.privateWsSubscribed ? 'ok' : 'warn'}>{run.privateWsSubscribed ? '私有 WS 已订阅' : 'REST 轮询确认'}</Badge>}
              </td>
              <td className="num">{formatBenchMs(run.infoRttMs)}</td>
              <td className="num">
                {run.method === 'far_alo_cancel'
                  ? <>挂 {formatBenchMs(run.summary.placeAckMs?.p50)}<small>撤 {formatBenchMs(run.summary.cancelAckMs?.p50)}</small></>
                  : formatBenchMs(run.summary.httpMs?.p50)}
              </td>
              <td className="num">
                {run.method === 'far_alo_cancel'
                  ? <>链挂 {formatSignedBenchMs(run.summary.placeSendToChainMs?.p50)}<small>链撤 {formatSignedBenchMs(run.summary.cancelSendToChainMs?.p50)}</small></>
                  : <>{formatBenchMs(run.summary.totalMs?.p50)}{run.summary.totalMs ? <small>P90 {run.summary.totalMs.p90} ms</small> : null}</>}
              </td>
              <td className="num">
                {formatBenchMs(run.summary.coldTotalMs)}
                <small>预热 {formatBenchMs(run.summary.warmMedianTotalMs)}</small>
              </td>
              <td className="num">
                <span className="vl-up">{run.summary.okCount}</span> / <span className={run.summary.rejectedCount ? 'vl-warn' : 'vl-dim'}>{run.summary.rejectedCount}</span> / <span className={anom ? 'vl-down' : 'vl-dim'}>{anom}</span>
              </td>
              <td><Badge tone={st.tone}>{st.label}</Badge></td>
              <td className="wrap">{run.note || <span className="vl-dim">—</span>}</td>
            </tr>;
          })}
        </tbody>
      </table></div> : <TableEmpty>还没有下单测速记录；配置参数后点上方「开始下单测速」即可获取首次基线与逐笔耗时</TableEmpty>}
    </section>
  </>;
}

function VenueReadyCard({ venue, activeVenue, extraAgeMs }: { venue: OrderBenchVenueView; activeVenue: OrderBenchVenue | null; extraAgeMs: number }) {
  const modeBadge = venue.venue === 'entropy' ? entropyAccountModeBadge(venue.accountMode) : null;
  const freshCount = venue.markets.filter(m => isFreshBenchMarket(m, extraAgeMs)).length;
  return <section className="panel vl-bench-venue" aria-label={`${venue.name} 测速就绪`}>
    <div className="vl-bench-venue-head">
      <strong>{venue.name}</strong>
      <span>
        {activeVenue === venue.venue ? <Badge tone="info">测速中</Badge> : null}
        <Badge tone={venue.hasKey ? 'ok' : 'warn'}>{venue.hasKey ? '已录凭据' : '未录凭据'}</Badge>
      </span>
    </div>
    <div className="vl-bench-venue-meta">
      {venue.venue === 'entropy'
        ? <><span>账户模式：{modeBadge ? <Badge tone={modeBadge.tone}>{modeBadge.label}</Badge> : <span className="vl-dim">待探测（运行一次测速或等待账户读取）</span>}</span>
            <small>下单通道：<Badge tone={venue.entropyWsReady ? 'ok' : ''}>{venue.entropyWsReady ? 'WS 就绪' : '按需连接'}</Badge></small></>
        : <span>私有回报流：<Badge tone={venue.privateWsSubscribed ? 'ok' : ''}>{venue.privateWsSubscribed ? 'WS 已订阅' : '按需启用'}</Badge></span>}
      <small>可用标的 {venue.markets.length} 个（报价新鲜 {freshCount} 个）</small>
      {venue.venueProblem ? <small className="vl-warn">不可测速：{venue.venueProblem}</small> : null}
    </div>
  </section>;
}

function RunDetailPanel({ run, now, isActive }: { run: OrderBenchRunView | null; now: number; isActive: boolean }) {
  if (!run) {
    return <section className="panel" aria-label="本次测速详情">
      <div className="panel-heading"><h2>测速明细</h2><span className="muted">运行或选择一条历史记录后显示分段延时与逐笔回执</span></div>
      <TableEmpty>暂无选中的下单测速任务</TableEmpty>
    </section>;
  }
  const st = benchStatusBadge(run.status);
  const modeBadge = run.venue === 'entropy' ? entropyAccountModeBadge(run.accountMode) : null;
  const { summary } = run;
  const anom = summary.filledCount + summary.unknownCount;
  const isAlo = run.method === 'far_alo_cancel';
  const cal = summary.makerCalibration ?? null;

  return <section className="panel" aria-label="本次测速详情">
    <div className="panel-heading">
      <div className="vl-bench-detail-title">
        <h2>{isActive ? '实时测速中' : '测速详情'}：{run.venueName} · {run.symbol}</h2>
        <Badge tone={isAlo ? 'info' : ''}>{benchMethodLabel(run.method)}</Badge>
        <Badge tone={st.tone}>{st.label}</Badge>
        {modeBadge ? <Badge tone={modeBadge.tone}>{modeBadge.label}</Badge> : null}
      </div>
      <span className="muted">
        开始 {stampMsText(run.startedAt)}（{age(run.startedAt, now)}）· 折让 {run.offsetBps} bps
        {isAlo ? ` · 驻留 ${run.cancelDelayMs ?? ORDER_BENCH_DEFAULT_CANCEL_DELAY_MS} ms` : ''}
        {' '}· 进度 {run.probes.length} / {run.count}
        {run.note ? ` · ${run.note}` : ''}
      </span>
    </div>

    {(run.unexpectedFill || run.unknownOutcome) ? (
      <div className="vl-actions vl-pause">
        <Callout tone="error">{run.error ?? '测速触发高危异常并已中止，请立即核对交易所账户与持仓'}</Callout>
      </div>
    ) : run.error ? (
      <div className="vl-actions vl-pause">
        <Callout tone="warning">{run.error}</Callout>
      </div>
    ) : null}

    {isAlo ? (
      <>
        <div className="vl-metrics inset">
          <Metric
            label="公共接口基线"
            value={formatBenchMs(run.infoRttMs)}
            foot={`POST /info perpDexs${typeof run.setupMs === 'number' && Number.isFinite(run.setupMs) ? ` · 启动预热 ${formatBenchMs(run.setupMs)}` : ''}`}
          />
          <Metric
            label="挂单受理 P50"
            value={formatBenchMs(summary.placeAckMs?.p50)}
            foot={summary.placeAckMs ? `P90 ${summary.placeAckMs.p90} · 准备 P50 ${formatBenchMs(summary.placePrepMs?.p50)}${summary.submitTransports ? ` · WS ${summary.submitTransports.ws} / HTTP ${summary.submitTransports.http}` : ''}` : '暂无成功探针'}
          />
          <Metric
            label="撤单全链路 P50"
            value={formatBenchMs(summary.cancelAckMs?.p50)}
            foot={summary.cancelAckMs ? `P90 ${summary.cancelAckMs.p90} · 准备 P50 ${formatBenchMs(summary.cancelPrepMs?.p50)}（${summary.cancelAckMs.min}–${summary.cancelAckMs.max} ms）` : '暂无成功探针'}
          />
          <Metric
            label="链上生效 P50（挂 / 撤）"
            value={`${formatSignedBenchMs(summary.placeSendToChainMs?.p50)} / ${formatSignedBenchMs(summary.cancelSendToChainMs?.p50)}`}
            foot={summary.chainCoverage
              ? `回执 ${formatSignedBenchMs(summary.placeChainToAckMs?.p50)} / ${formatSignedBenchMs(summary.cancelChainToAckMs?.p50)} · 链上覆盖 ${summary.chainCoverage.covered}/${summary.chainCoverage.total}`
              : '等待 orderStatus 链上时间戳'}
          />
          <Metric
            label="探针分布"
            value={`${summary.okCount} / ${summary.attempted}`}
            tone={anom > 0 ? 'down' : summary.okCount > 0 ? 'up' : ''}
            foot={`正常挂撤 ${summary.okCount} · 前置拒绝 ${summary.rejectedCount} · 异常 ${anom}`}
          />
          <Metric
            label="Entropy 账户模式"
            value={entropyAccountModeShort(run.accountMode)}
            foot={`${run.accountModeLabel ?? run.accountMode ?? 'userAbstraction 状态'}${run.entropyWsReady === true ? ' · 下单 WS 就绪' : run.entropyWsReady === false ? ' · 下单走 HTTP' : ''}`}
          />
        </div>

        {cal ? (
          <div className={`vl-bench-calibration${cal.clockSkewSuspected ? ' warn' : ''}`} aria-label="预测挂单模拟盘延时校准建议">
            <div className="vl-bench-cal-head">
              <strong>预测挂单模拟盘延时参数建议</strong>
              <span className="muted">
                样本 {cal.sampleCount} 笔 · 链上时间戳 {cal.chainSampleCount} 笔
                {cal.clockSkewSuspected ? ' · 检测到时钟偏移已自动回退 RTT 估算' : ''}
              </span>
            </div>
            <div className="vl-bench-cal-grid">
              <div><span>挂单生效 <code>simPlaceLatencyMs</code></span><strong>{formatBenchMs(cal.simPlaceLatencyMs)}</strong></div>
              <div><span>撤单生效 <code>simCancelLatencyMs</code></span><strong>{formatBenchMs(cal.simCancelLatencyMs)}</strong></div>
              <div><span>成交通知 <code>simFillNotifyMs</code></span><strong>{formatBenchMs(cal.simFillNotifyMs)}</strong></div>
              <div><span>对冲下单 <code>simHedgeLatencyMs</code></span><strong>参考 Lighter/RH IOC P50</strong></div>
            </div>
            <small>{cal.note}</small>
          </div>
        ) : null}

        {run.probes.length ? <div className="vl-table"><table>
          <thead>
            <tr>
              <th className="num">#</th>
              <th>发送时刻</th>
              <th className="num">买一</th>
              <th className="num">限价 / 数量</th>
              <th className="num" title="ALO 挂单提交受理耗时（附准备耗时）">挂单受理</th>
              <th className="num" title="cancelByCloid 从发起到确认撤销的全链路耗时（含重试）">撤单受理</th>
              <th className="num" title="链上挂单时间拆解：发包到上链 / 上链到收到回执">链上挂单（发→链 / 链→回）</th>
              <th className="num" title="链上撤单时间拆解：发包到上链 / 上链到收到回执">链上撤单（发→链 / 链→回）</th>
              <th>分类</th>
              <th>回执与自编号</th>
            </tr>
          </thead>
          <tbody>
            {run.probes.map(probe => {
              const badge = benchClassificationBadge(probe.classification);
              return <tr key={probe.seq}>
                <td className="num">{probe.seq}</td>
                <td>{stampMsText(probe.sentAt)}</td>
                <td className="num">{price(probe.bid)}<small>卖一 {price(probe.ask)}</small></td>
                <td className="num">{price(probe.limit)}<small>{price(probe.qty)} · {usd(probe.notionalUsd)}</small></td>
                <td className="num">{formatBenchMs(probe.placeAckMs)}<small>准备 {formatBenchMs(probe.placePrepMs)}</small></td>
                <td className="num">{formatBenchMs(probe.cancelAckMs)}<small>{probe.cancelAttempts ? `尝试 ${probe.cancelAttempts} 次` : '未发撤单'}</small></td>
                <td className="num">{formatSignedBenchMs(probe.placeSendToChainMs)} / {formatSignedBenchMs(probe.placeChainToAckMs)}</td>
                <td className="num">{formatSignedBenchMs(probe.cancelSendToChainMs)} / {formatSignedBenchMs(probe.cancelChainToAckMs)}</td>
                <td><Badge tone={badge.tone}>{badge.label}</Badge></td>
                <td className="wrap">
                  {probe.status}
                  <small>
                    clientId {probe.clientId}
                    {probe.cloid ? ` · ${probe.cloid.slice(0, 10)}…` : ''}
                    {probe.chainStatus ? ` · 链态 ${probe.chainStatus}` : ''}
                  </small>
                </td>
              </tr>;
            })}
          </tbody>
        </table></div> : <TableEmpty>{isActive ? '正在执行基线探测与第 1 笔远价 ALO 挂撤探针…' : '本次运行没有记录到已发送的探针'}</TableEmpty>}
      </>
    ) : (
      <>
        <div className="vl-metrics inset">
          <Metric
            label="公共接口基线"
            value={formatBenchMs(run.infoRttMs)}
            foot={`${run.venue === 'entropy' ? 'POST /info perpDexs（排除纯网络 RTT）' : 'GET orderBookDetails'}${typeof run.setupMs === 'number' && Number.isFinite(run.setupMs) ? ` · 启动预热 ${formatBenchMs(run.setupMs)}` : ''}`}
          />
          <Metric
            label="提交耗时 P50"
            value={formatBenchMs(summary.httpMs?.p50)}
            foot={summary.httpMs ? `P90 ${summary.httpMs.p90} · 均值 ${summary.httpMs.mean} ms（${summary.httpMs.min}–${summary.httpMs.max}）${summary.submitTransports ? ` · WS ${summary.submitTransports.ws} / HTTP ${summary.submitTransports.http}` : ''}` : '暂无成功探针'}
          />
          <Metric
            label="全链路确认 P50"
            value={formatBenchMs(summary.totalMs?.p50)}
            foot={summary.totalMs ? `P90 ${summary.totalMs.p90} ms${summary.prepMs ? ` · 准备 P50 ${formatBenchMs(summary.prepMs.p50)}` : ''} · 同步 ${summary.confirmSources.sync} / WS ${summary.confirmSources.ws} / REST ${summary.confirmSources.rest}` : '暂无成功探针'}
          />
          <Metric
            label="首单 vs 预热中位"
            value={`${formatBenchMs(summary.coldTotalMs)} / ${formatBenchMs(summary.warmMedianTotalMs)}`}
            foot={summary.warmMedianHttpMs !== null ? `预热提交中位 ${summary.warmMedianHttpMs} ms` : '仅 1 笔或暂无预热样本'}
          />
          <Metric
            label="探针分布"
            value={`${summary.okCount} / ${summary.attempted}`}
            tone={anom > 0 ? 'down' : summary.okCount > 0 ? 'up' : ''}
            foot={`正常零成交 ${summary.okCount} · 前置拒绝 ${summary.rejectedCount} · 异常 ${anom}`}
          />
          <Metric
            label={run.venue === 'entropy' ? 'Entropy 账户模式' : 'Lighter 回报通道'}
            value={run.venue === 'entropy' ? entropyAccountModeShort(run.accountMode) : (run.privateWsSubscribed ? '私有 WS 已订阅' : 'REST 轮询')}
            foot={run.venue === 'entropy'
              ? `${run.accountModeLabel ?? run.accountMode ?? 'userAbstraction 状态'}${run.entropyWsReady === true ? ' · 下单 WS 就绪' : run.entropyWsReady === false ? ' · 下单走 HTTP' : ''}`
              : '发送与撤单确认通道'}
          />
        </div>

        {run.probes.length ? <div className="vl-table"><table>
          <thead>
            <tr>
              <th className="num">#</th>
              <th>发送时刻</th>
              <th className="num">买一</th>
              <th className="num">限价 / 数量</th>
              <th className="num">名义</th>
              <th className="num" title="含前置校验、意图落盘、排队、签名与发包前复核">准备</th>
              <th className="num" title="从实际发包（WS send / HTTP fetch）到收到受理回执">提交</th>
              <th className="num" title="从单笔探针开始准备到最终确认的完整耗时">总确认</th>
              <th>提交 / 确认</th>
              <th>分类</th>
              <th>回执与自编号</th>
            </tr>
          </thead>
          <tbody>
            {run.probes.map(probe => {
              const badge = benchClassificationBadge(probe.classification);
              return <tr key={probe.seq}>
                <td className="num">{probe.seq}</td>
                <td>{stampMsText(probe.sentAt)}</td>
                <td className="num">{price(probe.bid)}<small>卖一 {price(probe.ask)}</small></td>
                <td className="num">{price(probe.limit)}<small>{price(probe.qty)}</small></td>
                <td className="num">{usd(probe.notionalUsd)}</td>
                <td className="num">{formatBenchMs(probe.prepMs)}</td>
                <td className="num">{formatBenchMs(probe.httpMs)}</td>
                <td className="num">{formatBenchMs(probe.totalMs)}</td>
                <td>{probe.submitTransport ? `${probe.submitTransport.toUpperCase()} / ` : ''}{probe.confirmSource ?? '—'}</td>
                <td><Badge tone={badge.tone}>{badge.label}</Badge></td>
                <td className="wrap">{probe.status}<small>clientId {probe.clientId}{probe.cloid ? ` · ${probe.cloid.slice(0, 10)}…` : ''}</small></td>
              </tr>;
            })}
          </tbody>
        </table></div> : <TableEmpty>{isActive ? '正在执行基线探测与第 1 笔远价 IOC 探针…' : '本次运行没有记录到已发送的探针'}</TableEmpty>}
      </>
    )}
  </section>;
}
