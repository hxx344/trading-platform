// Aster 接针 + Binance 同步对冲页（#/aster-wick，docs/aster-wick.md、docs/frontend.md）。
// 零内联样式与脚本（满足严格 CSP）；复用了 varlighter.css 与 parts.tsx 的基础卡片/徽章/图表部件。
import './varlighter/varlighter.css';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { AlertTriangle, CheckCircle2, ChevronDown, ChevronRight, Download, Pause, Play, RefreshCw, Save, ShieldAlert, Square } from 'lucide-react';
import type { WickStateView } from '../../src/aster-wick/engine.ts';
import type { AsterWickSetupView } from '../../src/aster-wick/setup.ts';
import type { WickTelemetrySummary } from '../../src/aster-wick/store.ts';
import type { UniverseSnapshot, WickConfig, WickMode, WickPositionRecord, WickRecordingExportResult } from '../../src/aster-wick/types.ts';
import type { QuoteSlotSummary } from '../../src/aster-wick/quoter.ts';
import type { WickLegRoleTotal, WickOrderDetailRow, WickPositionOrdersView } from '../../src/aster-wick/order-detail.ts';
import { api, ApiError } from './api.ts';
import { useDialogGuard } from './AppDialog.tsx';
import { AccountCredentialsCard, AsterWickSetupPanel } from './AsterWickSetup.tsx';
import { DomainTradeRecovery } from './DomainTradeRecovery.tsx';
import { confirmedDomainTrade, scopedStopQuestion, submitDomainTrade } from './domain-trade-requests.ts';
import { Callout, StatePanel, TableEmpty } from './StateViews.tsx';
import { useLiveResource } from './use-live-resource.ts';
import { Badge, EquityChart, Metric, useWrite } from './varlighter/parts.tsx';
import { tradeRequestWritePath } from '../../src/trade-request.ts';
import {
  ASTER_WICK_BASE,
  ASTER_WICK_TABS,
  applyBalancedL1Preset,
  asterWickHref,
  BUDGET_STATE_LABELS,
  BUDGET_STATE_TONES,
  configToDraft,
  DIRECTION_LABELS,
  emergencyCancelConfirmText,
  ENGINE_STATUS_LABELS,
  ENGINE_STATUS_TONES,
  EXCLUDED_CATEGORY_LABELS,
  formatBps,
  formatBytes,
  formatCompactUsd,
  formatDuration,
  formatMs,
  formatSignedUsd,
  formatUsd,
  isEngineReadyState,
  itemsToJsonl,
  liveStartBlocker,
  liveStartConfirmText,
  POSITION_STATUS_LABELS,
  POSITION_STATUS_TONES,
  recordingExportUrl,
  saveConfigBody,
  sessionActionBody,
  shortAddress,
  startBody,
  validateDraft,
  type AsterWickStatePayload,
  type AsterWickTab,
  type WickConfigDraft,
} from './aster-wick-form.ts';

type UniverseView = UniverseSnapshot & { activeQuotes: QuoteSlotSummary[]; at: number };
type HistoryView = { items: WickPositionRecord[]; nextBefore: string | null };
type CursorState = string | null | undefined;
type Write = ReturnType<typeof useWrite>;

const STATE_PATH = `${ASTER_WICK_BASE}/state`;
const UNIVERSE_PATH = `${ASTER_WICK_BASE}/universe`;

const stamp = (at: number | null) => at ? new Date(at).toLocaleString([], { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', second: '2-digit' }) : '—';

export function AsterWickPage({ tab, onExpired }: { tab: AsterWickTab; onExpired: () => void }) {
  const [fastPoll, setFastPoll] = useState(false);
  const live = useLiveResource<AsterWickStatePayload>(STATE_PATH, { intervalMs: fastPoll ? 1_500 : 2_500, timeoutMs: 10_000, onExpired });
  const state = isEngineReadyState(live.data) ? live.data : null;
  const setup = live.data?.setup ?? null;
  useEffect(() => {
    setFastPoll(setup?.stage === 'starting');
  }, [setup?.stage]);
  const telemetry = useLiveResource<WickTelemetrySummary>(`${ASTER_WICK_BASE}/telemetry?hours=24`, {
    intervalMs: tab === 'overview' ? 10_000 : null,
    timeoutMs: 10_000,
    enabled: state !== null && tab === 'overview',
    onExpired,
  });
  const write = useWrite();
  const liveError = live.error?.message ?? null;

  const refreshAll = useCallback(async () => {
    if (state !== null && tab === 'overview') await Promise.all([live.refresh(), telemetry.refresh()]);
    else await live.refresh();
  }, [live, telemetry, state, tab]);

  const refreshStateOnly = useCallback(async () => {
    await live.refresh();
  }, [live]);

  return <div className="vl-page aw-page" data-aster-wick>
    <header className="wb-heading">
      <div>
        <h1>Aster 接针</h1>
        <p>以 Binance 实时盘口 + 平滑基差为锚，在 Aster 活跃山寨币双边远档挂 GTX 接针单，成交后毫秒级在 Binance 同步对冲，待价差回归或超时平仓。</p>
      </div>
      {state ? <StatusChips state={state} /> : null}
    </header>

    {state ? (
      <nav className="vl-tabs" aria-label="Aster 接针页签">
        {ASTER_WICK_TABS.map(item => (
          <a key={item.id} href={asterWickHref(item.id)} aria-current={tab === item.id ? 'page' : undefined}>{item.label}</a>
        ))}
      </nav>
    ) : null}

    {live.error && (state || setup) ? (
      <p className="vl-note err" role="status">刷新失败：{live.error.message}（停留在 {live.receivedAt ? new Date(live.receivedAt).toLocaleTimeString() : '—'}）</p>
    ) : null}

    {state ? <DomainTradeRecovery domain="aster-wick" onAcknowledged={() => { write.clear(); void refreshAll(); }} /> : null}
    {write.message ? <Callout tone={write.message.tone} action={{ label: '知道了', onClick: write.clear }}>{write.message.text}</Callout> : null}

    {!state ? (
      setup ? (
        <AsterWickSetupPanel setup={setup} write={write} onChanged={refreshStateOnly} />
      ) : live.status === 'error' || live.status === 'offline' ? (
        <StatePanel kind="error" title="读取 Aster 接针模块失败" detail={live.error?.message ?? '网络离线或模块未启用'} />
      ) : (
        <StatePanel kind="loading" title="加载 Aster 接针状态…" />
      )
    ) : tab === 'overview' ? (
      <OverviewTab state={state} telemetry={telemetry.data} liveError={liveError} write={write} onChanged={refreshAll} />
    ) : tab === 'universe' ? (
      <UniverseTab state={state} onExpired={onExpired} />
    ) : tab === 'settings' ? (
      <SettingsTab state={state} setup={setup} liveError={liveError} write={write} onChanged={refreshAll} onCredentialsChanged={refreshStateOnly} />
    ) : (
      <HistoryTab onExpired={onExpired} />
    )}
  </div>;
}

function StatusChips({ state }: { state: WickStateView }) {
  const engineTone = ENGINE_STATUS_TONES[state.status];
  const fh = state.feedHealth;
  const wsOk = fh.connected && !state.wsOutageGuarded;
  const wsTone = state.status === 'stopped' ? '' : wsOk ? 'ok' : 'bad';
  const wsRoutes = (fh.targetConnections ?? 1) > 1 ? `${fh.activeConnections}/${fh.targetConnections} 路 · ` : '';
  const wsTitle = fh.lastError
    ?? (fh.connected
      ? `${fh.transport === 'direct' ? '直连无压缩 TCP_NODELAY' : '标准 WebSocket'} · 排队 P50 ${formatMs(fh.exchangeQueueMs?.p50)} · 到达 P50 ${formatMs(fh.rawLagMs?.p50)}`
      : undefined);
  const astTone = state.mode === 'shadow' || state.status === 'stopped' ? '' : state.asterStreamHealthy ? 'ok' : 'bad';
  const rec = state.recording;
  const recChip = state.status === 'shadow'
    ? rec.error
      ? { tone: 'bad', label: '录制异常', title: rec.error }
      : rec.full
        ? { tone: 'warn', label: '录制暂停（空间不足）', title: '录制库或磁盘可用空间达到上限' }
        : rec.active
          ? { tone: 'ok', label: '实盘录制中', title: `保留 ${rec.retentionDays} 天` }
          : !rec.enabled
            ? { tone: '', label: '录制已关闭', title: '可在「参数与风控」开启' }
            : { tone: 'warn', label: '录制待机', title: undefined }
    : null;
  return <div className="vl-sources" aria-label="引擎健康状态">
    <span className={`vl-chip ${engineTone}`}><i />{ENGINE_STATUS_LABELS[state.status]}</span>
    {recChip ? <span className={`vl-chip ${recChip.tone}`} title={recChip.title}><i />{recChip.label}</span> : null}
    <span className={`vl-chip ${wsTone}`} title={wsTitle}>
      <i />Binance WS {fh.connected ? `${wsRoutes}${fh.subscribedCount} 币 · ${formatMs(fh.lastMessageAgeMs)}` : '未连接'}
    </span>
    <span className={`vl-chip ${astTone}`}><i />Aster 用户流 {state.asterStreamHealthy ? '正常' : '未连'}</span>
    <span className="vl-chip info"><i />{state.binanceSource === 'oil' ? 'L205 共用隔离' : '独立 Binance'}</span>
  </div>;
}

function OverviewTab({ state, telemetry, liveError, write, onChanged }: {
  state: WickStateView;
  telemetry: WickTelemetrySummary | null;
  liveError: string | null;
  write: Write;
  onChanged: () => Promise<void>;
}) {
  const dialog = useDialogGuard();
  const [dismissedRecoveryAt, setDismissedRecoveryAt] = useState<number | null>(null);
  const [exportingTable, setExportingTable] = useState<'events' | 'scans' | null>(null);
  const [exportNote, setExportNote] = useState<{ tone: 'info' | 'err'; text: string } | null>(null);
  const exportAbortRef = useRef<AbortController | null>(null);
  useEffect(() => () => { exportAbortRef.current?.abort(); }, []);
  const stateRef = useRef(state);
  stateRef.current = state;
  const writeBusyRef = useRef(write.busy);
  writeBusyRef.current = write.busy;
  const liveErrorRef = useRef(liveError);
  liveErrorRef.current = liveError;

  const blocker = liveStartBlocker(state);
  const shadowBlocker = state.status === 'running'
    ? '实盘运行中，请先暂停或停止后再切换影子观测'
    : state.positions.some(p => p.mode === 'live')
      ? '存在未平仓的实盘仓位，暂不能切换至影子观测'
      : null;
  const running = state.status === 'running' || state.status === 'shadow';
  const coolingPaused = state.status === 'paused' && state.lossCooldownUntil !== null;
  const canPause = running || coolingPaused;
  const isLive = state.mode === 'live' && state.status === 'running';

  const doStart = async (mode: WickMode) => {
    const seen = stateRef.current;
    if (writeBusyRef.current !== null || liveErrorRef.current !== null) return;
    if (mode === 'live') {
      const block = liveStartBlocker(seen);
      if (block) {
        void dialog.alert(block, { title: '暂不能启动实盘', tone: 'warning' });
        return;
      }
      const ok = await dialog.confirm(liveStartConfirmText(seen), { title: '确认启动 Aster 接针实盘', confirmLabel: '确认启动实盘', tone: 'danger' });
      if (!ok || !dialog.isAlive()) return;
    } else {
      if (seen.status === 'running' || seen.positions.some(p => p.mode === 'live')) return;
      if (seen.status === 'halted') {
        const ok = await dialog.confirm(`当前处于异常停机状态（${seen.haltReason ?? '未知'}），确认解除停机并启动影子模式？`, {
          title: '解除停机并启动影子观测',
          confirmLabel: '确认启动影子',
          tone: 'default',
        });
        if (!ok || !dialog.isAlive()) return;
      }
    }
    if (writeBusyRef.current !== null) return;
    if (liveErrorRef.current !== null) {
      void dialog.alert('状态刷新失败，无法确认当前风控与仓位状态，已取消启动，请待连接恢复后重试。', { title: '状态已过期', tone: 'warning' });
      return;
    }
    const latest = stateRef.current;
    const unchanged = latest.configRevision === seen.configRevision
      && latest.status === seen.status
      && latest.sessionId === seen.sessionId
      && latest.haltReason === seen.haltReason
      && latest.mode === seen.mode
      && (mode !== 'live' || liveStartBlocker(latest) === null)
      && (mode !== 'shadow' || !latest.positions.some(p => p.mode === 'live'));
    if (!unchanged) {
      void dialog.alert('运行状态或风控参数在确认期间已发生变化，已取消启动，请核对最新状态后再试。', { title: '状态已变更', tone: 'warning' });
      return;
    }
    void write.run(`start-${mode}`, () => submitDomainTrade('aster-wick', 'start', requestId =>
      api<WickStateView>(tradeRequestWritePath(`${ASTER_WICK_BASE}/start`), {
        body: startBody(requestId, mode, {
          confirmLive: mode === 'live',
          clearHalt: seen.status === 'halted',
          expectedRevision: seen.configRevision,
          expectedSessionId: seen.sessionId,
        }),
      }), { accepts: ans => ans?.status === (mode === 'live' ? 'running' : 'shadow') }), result => {
      void onChanged();
      return result.state === 'recovered' ? confirmedDomainTrade(result.requestId) : `已启动${mode === 'live' ? '实盘模式' : '影子观测模式'}`;
    });
  };

  const doPause = () => {
    const seen = stateRef.current;
    if (writeBusyRef.current !== null) return;
    const cancellingCooldown = seen.status === 'paused' && seen.lossCooldownUntil !== null;
    void write.run('pause', () => submitDomainTrade('aster-wick', 'pause', requestId =>
      api<WickStateView>(tradeRequestWritePath(`${ASTER_WICK_BASE}/pause`), { body: sessionActionBody(requestId, seen.sessionId) }), {
      accepts: ans => (cancellingCooldown
        ? (ans?.status === 'paused' && ans.lossCooldownUntil === null) || ans?.status === 'stopped'
        : ans?.status === 'paused' || ans?.status === 'stopped'),
      stop: {
        target: `pause:${seen.sessionId}`,
        visible: dialog.isAlive,
        current: async () => {
          const latest = await api<WickStateView>(STATE_PATH);
          return dialog.isAlive()
            && latest.sessionId === seen.sessionId
            && (latest.status === 'running' || latest.status === 'shadow' || (latest.status === 'paused' && latest.lossCooldownUntil !== null));
        },
        confirm: original => dialog.confirm(scopedStopQuestion(original, cancellingCooldown ? '确认取消连亏自动恢复并保持人工暂停？' : '确认暂停开新单并撤回接针挂单？'), {
          title: cancellingCooldown ? '确认再次取消自动恢复' : '确认再次暂停开新单', confirmLabel: '确认暂停', tone: 'danger',
        }),
      },
    }), result => {
      if (result.state === 'cancelled') return '已取消再次暂停。';
      void onChanged();
      return result.state === 'recovered'
        ? confirmedDomainTrade(result.requestId)
        : cancellingCooldown ? '已取消连亏自动恢复，保持人工暂停' : '已暂停开新单并撤回接针挂单';
    });
  };

  const doStop = () => {
    const seen = stateRef.current;
    if (writeBusyRef.current !== null) return;
    void write.run('stop', () => submitDomainTrade('aster-wick', 'stop', requestId =>
      api<WickStateView>(tradeRequestWritePath(`${ASTER_WICK_BASE}/stop`), { body: sessionActionBody(requestId, seen.sessionId) }), {
      accepts: ans => ans?.status === 'stopped' || ans?.status === 'paused',
      stop: {
        target: `stop:${seen.sessionId}`,
        visible: dialog.isAlive,
        current: async () => {
          const latest = await api<WickStateView>(STATE_PATH);
          return dialog.isAlive() && latest.sessionId === seen.sessionId && latest.status !== 'stopped' && latest.status !== 'halted';
        },
        confirm: original => dialog.confirm(scopedStopQuestion(original, '确认停止当前 Aster 接针会话？'), {
          title: '确认再次停止', confirmLabel: '确认停止', tone: 'danger',
        }),
      },
    }), result => {
      if (result.state === 'cancelled') return '已取消再次停止。';
      void onChanged();
      return result.state === 'recovered' ? confirmedDomainTrade(result.requestId) : '已执行停止请求';
    });
  };

  const doEmergencyCancel = () => {
    const seen = stateRef.current;
    if (writeBusyRef.current !== null) return;
    void write.run('emergency', () => submitDomainTrade('aster-wick', 'emergency-cancel', requestId =>
      api<WickStateView>(tradeRequestWritePath(`${ASTER_WICK_BASE}/emergency-cancel`), {
        body: sessionActionBody(requestId, seen.sessionId, { reason: '页面触发急停全撤' }),
      }), {
      accepts: ans => ans?.status === 'halted',
      stop: {
        target: `emergency:${seen.sessionId}`,
        visible: dialog.isAlive,
        checkFirst: true,
        confirmFirst: true,
        current: async () => {
          const latest = await api<WickStateView>(STATE_PATH);
          return dialog.isAlive() && latest.sessionId === seen.sessionId && (latest.status !== 'halted' || latest.exposure.activeQuotesCount > 0);
        },
        confirm: original => dialog.confirm(scopedStopQuestion(original, emergencyCancelConfirmText(stateRef.current)), {
          title: original ? '确认再次急停全撤' : '急停全撤确认',
          confirmLabel: '立即全撤并停机',
          tone: 'danger',
        }),
      },
    }), result => {
      if (result.state === 'cancelled') return '已取消急停全撤。';
      void onChanged();
      return result.state === 'recovered' ? confirmedDomainTrade(result.requestId) : '已触发急停全撤并切换至停机状态';
    });
  };

  const doForceUnwind = (pos: WickPositionRecord) => {
    const seen = stateRef.current;
    if (writeBusyRef.current !== null) return;
    void write.run(`unwind-${pos.id}`, () => submitDomainTrade('aster-wick', 'unwind', requestId =>
      api<WickPositionRecord>(tradeRequestWritePath(`${ASTER_WICK_BASE}/positions/${pos.id}/unwind`), {
        body: sessionActionBody(requestId, seen.sessionId),
      }), {
      accepts: ans => Boolean(ans?.id),
      stop: {
        target: `unwind:${seen.sessionId}:${pos.id}`,
        visible: dialog.isAlive,
        checkFirst: true,
        confirmFirst: true,
        current: async () => {
          const latest = await api<WickStateView>(STATE_PATH);
          const target = latest.positions.find(p => p.id === pos.id);
          return dialog.isAlive()
            && latest.sessionId === seen.sessionId
            && target !== undefined
            && target.asterQty === pos.asterQty
            && target.status !== 'attention'
            && target.status !== 'closed'
            && target.status !== 'hedging';
        },
        confirm: original => dialog.confirm(
          scopedStopQuestion(original, `确认立刻按双边 IOC 强制平仓 ${pos.symbol}（Aster 数量 ${pos.asterQty}）？`),
          { title: original ? '确认再次手工强平' : '手工强平确认', confirmLabel: '立即强平', tone: 'danger' },
        ),
      },
    }), result => {
      if (result.state === 'cancelled') return '已取消手工强平。';
      void onChanged();
      return result.state === 'recovered' ? confirmedDomainTrade(result.requestId) : `${pos.symbol} 已发起强平`;
    });
  };

  const doDismissAttention = async (pos: WickPositionRecord) => {
    if (writeBusyRef.current !== null || liveErrorRef.current !== null) return;
    const ok = await dialog.confirm(
      `确认已在 Aster 与 Binance 交易所核实 ${pos.symbol} 的实际持仓并完成人工处置？归档后该仓位将移出异常列表，并允许重新启动策略。`,
      { title: '人工核对归档', confirmLabel: '已核实并归档', tone: 'danger' },
    );
    if (!ok || !dialog.isAlive() || writeBusyRef.current !== null) return;
    if (!stateRef.current.positions.some(p => p.id === pos.id && p.status === 'attention')) {
      void dialog.alert('该异常仓位状态已变更，请刷新核对。', { title: '状态已变更', tone: 'warning' });
      return;
    }
    void write.run(`dismiss-${pos.id}`, () => submitDomainTrade('aster-wick', 'dismiss', requestId =>
      api<WickPositionRecord>(tradeRequestWritePath(`${ASTER_WICK_BASE}/positions/${pos.id}/dismiss`), {
        body: { requestId, note: '页面核实归档' },
      }), { accepts: ans => ans?.status === 'closed' }), result => {
      void onChanged();
      return result.state === 'recovered' ? confirmedDomainTrade(result.requestId) : `${pos.symbol} 异常仓位已归档`;
    });
  };

  const doExportRecording = async (table: 'events' | 'scans') => {
    if (exportingTable !== null) return;
    exportAbortRef.current?.abort();
    const ctrl = new AbortController();
    exportAbortRef.current = ctrl;
    setExportingTable(table);
    setExportNote(null);
    const label = table === 'events' ? '决策与插针事件' : '选币快照';
    try {
      const fromAt = Date.now() - 24 * 3_600_000;
      const pageLimit = table === 'scans' ? 200 : 1_000;
      const items: unknown[] = [];
      let after: string | null = null;
      let truncated = false;
      for (let page = 0; page < 20; page++) {
        const res: WickRecordingExportResult = await api<WickRecordingExportResult>(recordingExportUrl(table, fromAt, after, pageLimit), {
          signal: ctrl.signal,
          timeoutMs: 15_000,
        });
        items.push(...res.items);
        if (!res.nextAfter) {
          after = null;
          break;
        }
        after = res.nextAfter;
        if (page === 19) truncated = true;
      }
      if (ctrl.signal.aborted) return;
      if (items.length === 0) {
        setExportNote({ tone: 'info', text: `近 24 小时暂无${label}录制记录。` });
        return;
      }
      const blob = new Blob([itemsToJsonl(items)], { type: 'application/x-ndjson;charset=utf-8' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `aster-wick-${table}-24h.jsonl`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 1_000);
      setExportNote({
        tone: 'info',
        text: `已导出 ${items.length} 条${label}（JSONL）${truncated ? `；仅截断前 ${(20 * pageLimit).toLocaleString('en-US')} 条，完整数据请在服务器备份 SQLite` : ''}。`,
      });
    } catch (error) {
      if (ctrl.signal.aborted) return;
      setExportNote({ tone: 'err', text: `导出${label}失败：${error instanceof Error ? error.message : String(error)}` });
    } finally {
      if (exportAbortRef.current === ctrl) exportAbortRef.current = null;
      setExportingTable(null);
    }
  };

  const winRate = state.todayStats.total > 0 ? `${Math.round((state.todayStats.wins / state.todayStats.total) * 100)}%` : '—';
  const rec = state.recording;
  const recBadge = rec.error
    ? { tone: 'bad' as const, label: '异常' }
    : rec.full
      ? { tone: 'warn' as const, label: '空间上限暂停' }
      : rec.active
        ? { tone: 'ok' as const, label: '录制中' }
        : !rec.enabled
          ? { tone: '' as const, label: '已关闭' }
          : { tone: 'info' as const, label: '待机（仅影子运行写入）' };

  return <div className="aw-stack">
    {state.recoveryNotice && dismissedRecoveryAt !== state.recoveryNotice.at ? (
      <Callout
        tone={state.recoveryNotice.kind === 'resumed' ? 'info' : 'warning'}
        action={{ label: '知道了', onClick: () => setDismissedRecoveryAt(state.recoveryNotice!.at) }}
      >
        <strong>{state.recoveryNotice.kind === 'resumed' ? '服务重启已自动恢复' : '重启自动恢复已拦截'}</strong>
        ：{state.recoveryNotice.message}（{stamp(state.recoveryNotice.at)}）
      </Callout>
    ) : null}
    {state.status === 'halted' ? (
      <Callout tone="error"><strong>策略已熔断停机（halted）</strong>：{state.haltReason ?? '发生严重风控或对冲异常'}。请先核实下方异常仓位，处置完毕后再重新启动。</Callout>
    ) : null}
    {state.status === 'paused' && state.pauseReason ? (
      <Callout tone="warning"><strong>已暂停开新单</strong>：{state.pauseReason}{state.lossCooldownUntil ? `（预计 ${stamp(state.lossCooldownUntil)} 自动恢复）` : ''}</Callout>
    ) : null}
    {state.mode === 'live' && state.marginGuarded ? (
      <Callout tone="warning">
        Aster 可用保证金比例低于风控下限（{Math.round(state.config.minAsterFreeMarginRatio * 100)}%），已暂停新开挂单并按评分从低到高收缩挂单；高分币种挂单与在途持仓平仓不受影响。
      </Callout>
    ) : null}
    {state.wsOutageGuarded ? (
      <Callout tone="warning">行情或用户推送流刚发生中断，已撤回全部接针挂单；稳定连续 10 秒后自动恢复复挂。</Callout>
    ) : null}

    <section className="panel">
      <div className="panel-heading">
        <h2>总控与账户边界</h2>
        <div className="wb-toolbar">
          <button type="button" className="button secondary" disabled={write.busy !== null || state.status === 'shadow' || shadowBlocker !== null || liveError !== null} title={shadowBlocker ?? undefined} onClick={() => void doStart('shadow')}>
            <Play size={14} aria-hidden="true" />启动影子观测
          </button>
          <button type="button" className="button primary" disabled={write.busy !== null || isLive || blocker !== null || liveError !== null} title={blocker ?? undefined} onClick={() => void doStart('live')}>
            <Play size={14} aria-hidden="true" />启动实盘
          </button>
          <button type="button" className="button secondary" disabled={write.busy !== null || !canPause} title={coolingPaused ? '取消连亏到期自动恢复，转为人工暂停' : undefined} onClick={doPause}>
            <Pause size={14} aria-hidden="true" />{coolingPaused ? '取消自动恢复' : '暂停开新单'}
          </button>
          <button type="button" className="button secondary" disabled={write.busy !== null || state.status === 'stopped' || state.status === 'halted'} onClick={doStop}>
            <Square size={14} aria-hidden="true" />停止
          </button>
          <button type="button" className="button danger" disabled={write.busy !== null || (state.status === 'halted' && state.exposure.activeQuotesCount === 0)} onClick={doEmergencyCancel}>
            <ShieldAlert size={14} aria-hidden="true" />急停全撤
          </button>
        </div>
      </div>
      <div className="panel-body aw-account-bar">
        <span>Aster 专用账户：<strong>{state.asterAccountName}</strong>（<code className="aw-mono">{shortAddress(state.asterAccountId)}</code>）</span>
        <span>Binance 对冲腿：<strong>{state.binanceSource === 'oil' ? '复用 oil 统一账户' : '独立 Binance'}</strong>（<code className="aw-mono">***{state.binanceAccountId.slice(-4)}</code> · {state.binanceAccountMode}）</span>
        <span>平仓模式：<strong>{state.config.unwindMode === 'maker_first' ? '方案 A · Maker 优先' : '方案 B · 双边 IOC'}</strong></span>
        <span>
          Binance 行情源：
          <strong>
            {state.feedHealth.transport === 'direct' ? '直连无压缩' : '标准 WS'}
            {(state.feedHealth.targetConnections ?? 0) > 0 ? ` ${state.feedHealth.activeConnections}/${state.feedHealth.targetConnections} 路` : ''}
          </strong>
          {state.feedHealth.exchangeQueueMs || state.feedHealth.rawLagMs ? (
            <>
              （排队 P50/P90 <code className="aw-mono">{formatMs(state.feedHealth.exchangeQueueMs?.p50)} / {formatMs(state.feedHealth.exchangeQueueMs?.p90)}</code>
              {' · '}到达 <code className="aw-mono">{formatMs(state.feedHealth.rawLagMs?.p50)} / {formatMs(state.feedHealth.rawLagMs?.p90)}</code>
              {typeof state.feedHealth.dedupDropped === 'number' ? (
                <> · 去重 <code className="aw-mono">{state.feedHealth.dedupDropped}</code> · 量变快路径 <code className="aw-mono">{state.feedHealth.priceUnchangedTicks ?? 0}</code></>
              ) : null}）
            </>
          ) : null}
        </span>
        <span>会话编号：<code className="aw-mono">{state.sessionId}</code></span>
      </div>
      {!isLive && blocker ? <p className="vl-note">暂不能启动实盘：{blocker}</p> : null}
    </section>

    <div className="aw-kpi-grid">
      <Metric
        label="Aster 可用保证金"
        value={formatUsd(state.balances.asterAvailableUsd, 0)}
        foot={
          state.marginBudget.active
            ? `可用 ${state.balances.asterFreeRatio === null ? '—' : `${Math.round(state.balances.asterFreeRatio * 100)}%`}（底线 ${Math.round(state.config.minAsterFreeMarginRatio * 100)}%）· ${state.marginGuarded || state.marginBudget.balanceStale ? `留存上限 ${formatUsd(state.marginBudget.occupiedQuoteMarginUsd, 0)}/${formatUsd(state.marginBudget.retainBudgetUsd, 0)}${state.marginBudget.balanceStale ? ' · 余额过期' : ''}` : `预算 ${formatUsd(state.marginBudget.occupiedQuoteMarginUsd, 0)}/${formatUsd(state.marginBudget.enterBudgetUsd, 0)}`}${state.marginBudget.quoteMarginFactor === 2 ? ' · 2x系数' : ''}${state.marginBudget.degradedLeverageSymbols > 0 ? ` · 降档 ${state.marginBudget.degradedLeverageSymbols} 币` : ''} · BN ${formatUsd(state.balances.binanceAvailableUsd, 0)}`
            : `Aster 可用占比 ${state.balances.asterFreeRatio === null ? '—' : `${Math.round(state.balances.asterFreeRatio * 100)}%`} · 最低保留 ${Math.round(state.config.minAsterFreeMarginRatio * 100)}% · BN 可用 ${formatUsd(state.balances.binanceAvailableUsd, 0)}`
        }
        tone={state.marginGuarded || state.marginBudget.balanceStale ? 'down' : ''}
      />
      <div className={state.exposure.attentionCount > 0 ? 'aw-metric-danger' : undefined}>
        <Metric
          label="在途持仓 / 挂单敞口"
          value={formatUsd(state.exposure.openPositionsNotionalUsd, 0)}
          foot={`持仓 ${state.exposure.openPositionsCount} 笔 (${state.exposure.activePositionSymbols.length}/${state.config.maxActiveSymbols} 币) · 挂单 ${state.exposure.activeQuotesCount} 张 (${formatCompactUsd(state.exposure.activeQuotesNotionalUsd)})${state.exposure.attentionCount > 0 ? ` · 待核对 ${state.exposure.attentionCount} 笔` : ''}`}
          tone={state.exposure.attentionCount > 0 ? 'down' : ''}
        />
      </div>
      <Metric
        label={`今日（UTC）已实现净盈亏（${state.mode === 'live' ? '实盘' : '影子'}）`}
        value={formatSignedUsd(state.todayStats.netPnlUsd)}
        foot={`${state.todayStats.total} 笔（胜率 ${winRate} · 连亏 ${state.todayStats.consecutiveLosses}/${state.config.maxConsecutiveLosses}）`}
        tone={state.todayStats.netPnlUsd > 0 ? 'up' : state.todayStats.netPnlUsd < 0 ? 'down' : ''}
      />
      <Metric
        label="24h 对冲延时（P50 / P90）"
        value={`${formatMs(telemetry?.p50RoundTripMs)} / ${formatMs(telemetry?.p90RoundTripMs)}`}
        foot={`样本 ${telemetry?.hedgeCount ?? 0} 笔 · 均滑点 ${formatBps(telemetry?.avgSlipBps)} · 动量撤单 ${telemetry?.momentumCancelCount ?? 0}`}
      />
    </div>

    <section className="panel">
      <div className="panel-heading">
        <h2>影子实盘录制（<code className="aw-mono">{rec.dbFile}</code>）</h2>
        <div className="wb-toolbar">
          <button type="button" className="button secondary" disabled={exportingTable !== null} onClick={() => void doExportRecording('events')}>
            <Download size={14} aria-hidden="true" />{exportingTable === 'events' ? '导出中…' : '导出近 24h 事件'}
          </button>
          <button type="button" className="button secondary" disabled={exportingTable !== null} onClick={() => void doExportRecording('scans')}>
            <Download size={14} aria-hidden="true" />{exportingTable === 'scans' ? '导出中…' : '导出近 24h 选币'}
          </button>
        </div>
      </div>
      <div className="panel-body aw-account-bar">
        <span>状态：<Badge tone={recBadge.tone}>{recBadge.label}</Badge></span>
        <span>保留期：<strong>{rec.retentionDays} 天</strong></span>
        <span>录制库 / 磁盘可用：<strong className="aw-mono">{formatBytes(rec.bytes)} / {formatBytes(rec.freeBytes)}</strong></span>
        <span>
          本会话写入：<strong className="aw-mono">盘口 {rec.written.books} · 成交 {rec.written.trades} · 事件 {rec.written.events} · 选币 {rec.written.scans}</strong>
          {rec.pending > 0 ? <> · 待落盘 <span className="aw-mono">{rec.pending}</span></> : null}
          {rec.dropped > 0 ? <> · 丢弃 <span className="aw-mono">{rec.dropped}</span></> : null}
        </span>
        <span>最近落盘：<strong className="aw-mono">{stamp(rec.lastWriteAt)}</strong></span>
      </div>
      {rec.error ? <p className="vl-note err">录制提示：{rec.error}（不影响影子撮合，自动退避重试）</p> : null}
      {exportNote ? <p className={`vl-note${exportNote.tone === 'err' ? ' err' : ''}`}>{exportNote.text}</p> : null}
      <p className="vl-note">仅影子模式开启且独立线程落盘，实盘绝不写入。高密盘口与逐笔成交表请在服务器安全热备后离线分析：<code className="aw-mono">sqlite3 {rec.dbFile} ".backup /tmp/wick-rec.sqlite"</code></p>
    </section>

    <section className="panel">
      <div className="panel-heading">
        <h2><AlertTriangle size={15} aria-hidden="true" />在途持仓与待核对（{state.positions.length}）</h2>
        <span className="muted">实盘待人工核对（attention）须人工在两所核对后归档</span>
      </div>
      {state.positions.length === 0 ? (
        <TableEmpty>当前无在途接针持仓，等待 Aster 远档接针成交。</TableEmpty>
      ) : (
        <div className="table-wrap">
          <table className="data aw-table">
            <thead>
              <tr>
                <th>标的 / 模式</th>
                <th>方向</th>
                <th>状态</th>
                <th>Aster 成交（量 / 均价）</th>
                <th>Binance 对冲（量 / 均价）</th>
                <th>入场毛价差</th>
                <th>持仓时长</th>
                <th>说明 / 操作</th>
              </tr>
            </thead>
            <tbody>
              {state.positions.map(pos => (
                <tr key={pos.id} className={pos.status === 'attention' ? 'aw-row-attention' : undefined}>
                  <td>
                    <strong>{pos.symbol}</strong>{' '}
                    <Badge tone={pos.mode === 'live' ? 'ok' : 'info'}>{pos.mode === 'live' ? '实盘' : '影子'}</Badge>
                  </td>
                  <td>{DIRECTION_LABELS[pos.direction]}</td>
                  <td><Badge tone={POSITION_STATUS_TONES[pos.status]}>{POSITION_STATUS_LABELS[pos.status]}</Badge></td>
                  <td className="aw-mono">{pos.asterQty} @ {pos.asterAvgPrice}</td>
                  <td className="aw-mono">{pos.binanceQty} @ {pos.binanceAvgPrice ?? '—'}</td>
                  <td className="aw-mono">{formatBps(pos.entrySpreadBps)}</td>
                  <td>{formatDuration(state.updatedAt - pos.openedAt)}</td>
                  <td>
                    {pos.attentionReason ? <p className="aw-reason">{pos.attentionReason}</p> : null}
                    <div className="aw-actions">
                      {pos.status === 'attention' ? (
                        <button type="button" className="button secondary" disabled={write.busy !== null || liveError !== null} onClick={() => void doDismissAttention(pos)}>
                          <CheckCircle2 size={13} aria-hidden="true" />核实归档
                        </button>
                      ) : (
                        <button
                          type="button"
                          className="button danger"
                          disabled={write.busy !== null || pos.status === 'hedging'}
                          title={pos.status === 'hedging' ? '对冲腿仍在执行中，请等待对冲完成后再操作' : undefined}
                          onClick={() => doForceUnwind(pos)}
                        >
                          一键强平
                        </button>
                      )}
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>

    <section className="panel">
      <div className="panel-heading">
        <h2>当前活动接针挂单（展示前 12 条，共 {state.activeQuotes.length} 条）</h2>
        <a className="aw-link" href={asterWickHref('universe')}>查看完整挂单网 →</a>
      </div>
      {state.activeQuotes.length === 0 ? (
        <TableEmpty>当前没有挂出的接针单。</TableEmpty>
      ) : (
        <div className="table-wrap">
          <table className="data aw-table">
            <thead>
              <tr>
                <th>标的</th>
                <th>方向</th>
                <th>挂单价</th>
                <th>数量</th>
                <th>目标偏离</th>
                <th>当前实时距离</th>
                <th>状态</th>
              </tr>
            </thead>
            <tbody>
              {state.activeQuotes.slice(0, 12).map(q => (
                <tr key={`${q.symbol}-${q.side}-${q.tier}`}>
                  <td><strong>{q.symbol}</strong></td>
                  <td><Badge tone={q.side === 'buy' ? 'ok' : 'bad'}>{q.side === 'buy' ? '买接下针' : '卖接上针'}</Badge></td>
                  <td className="aw-mono">{q.price ?? '—'}</td>
                  <td className="aw-mono">{q.qty ?? '—'}</td>
                  <td className="aw-mono">{q.targetBps !== null ? `${q.targetBps} bps` : '—'}</td>
                  <td className="aw-mono">{q.liveDistanceBps !== null ? `${q.liveDistanceBps} bps` : '—'}</td>
                  <td><Badge>{q.status}</Badge></td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>
  </div>;
}

function UniverseTab({ state, onExpired }: { state: WickStateView; onExpired: () => void }) {
  const res = useLiveResource<UniverseView>(UNIVERSE_PATH, { intervalMs: 5_000, timeoutMs: 10_000, onExpired });
  const [tierFilter, setTierFilter] = useState<'ALL' | 'A' | 'B' | 'C'>('ALL');
  const [search, setSearch] = useState('');
  const [excludedOpen, setExcludedOpen] = useState(false);
  const initOpenRef = useRef(false);
  const data = res.data;

  useEffect(() => {
    if (!initOpenRef.current && data) {
      initOpenRef.current = true;
      if (data.excluded.some(e => e.category === 'l205')) setExcludedOpen(true);
    }
  }, [data]);

  const quotesBySymbol = useMemo(() => {
    const map = new Map<string, QuoteSlotSummary[]>();
    for (const q of data?.activeQuotes ?? []) {
      const list = map.get(q.symbol) ?? [];
      list.push(q);
      map.set(q.symbol, list);
    }
    return map;
  }, [data]);

  const filtered = useMemo(() => {
    const term = search.trim().toUpperCase();
    return (data?.active ?? []).filter(item => {
      if (tierFilter !== 'ALL' && item.tier !== tierFilter) return false;
      if (term && !item.symbol.includes(term)) return false;
      return true;
    });
  }, [data, tierFilter, search]);

  if (!data) {
    return res.status === 'error' || res.status === 'offline'
      ? <StatePanel kind="error" title="读取选币池失败" detail={res.error?.message} />
      : <StatePanel kind="loading" title="加载选币池与挂单网…" />;
  }

  const l205List = data.excluded.filter(e => e.category === 'l205');
  const otherExcluded = data.excluded.filter(e => e.category !== 'l205');

  return <div className="aw-stack">
    {res.error ? (
      <p className="vl-note err" role="status">选币池刷新失败：{res.error.message}（停留在 {res.receivedAt ? new Date(res.receivedAt).toLocaleTimeString() : '—'}）</p>
    ) : null}
    {data.error ? <Callout tone="warning">最近一轮选币刷新出错：{data.error}</Callout> : null}
    <section className="panel">
      <div className="panel-heading">
        <h2>活跃接针标的池（{filtered.length} / {data.active.length}，上限 {state.config.maxSymbols}）</h2>
        <div className="wb-toolbar">
          <input className="aw-input aw-search" type="search" placeholder="筛选币种（如 ALGO）" value={search} onChange={e => setSearch(e.target.value)} aria-label="筛选币种" />
          <div className="vl-seg" role="group" aria-label="按档位筛选">
            {(['ALL', 'A', 'B', 'C'] as const).map(k => (
              <button key={k} type="button" aria-pressed={tierFilter === k} onClick={() => setTierFilter(k)}>
                {k === 'ALL' ? '全部' : `${k} 档`}
              </button>
            ))}
          </div>
          <button type="button" className="button secondary" onClick={() => void res.refresh()}><RefreshCw size={14} aria-hidden="true" />刷新</button>
        </div>
      </div>
      <p className="panel-note">
        最近扫描：{stamp(data.scannedAt)} · 活动挂单共 {data.activeQuotes.length} 张 · 已自动避让 L205 冲突标的 {data.l205BlockedSymbols.length} 个
        {state.marginBudget.active
          ? ` · ${state.marginGuarded || state.marginBudget.balanceStale ? `留存占用 ${formatUsd(state.marginBudget.occupiedQuoteMarginUsd, 0)} / ${formatUsd(state.marginBudget.retainBudgetUsd, 0)}${state.marginBudget.balanceStale ? '（余额过期）' : ''}` : `预算占用 ${formatUsd(state.marginBudget.occupiedQuoteMarginUsd, 0)} / ${formatUsd(state.marginBudget.enterBudgetUsd, 0)}`}${state.marginBudget.skippedSymbols > 0 ? ` · 预算已满 ${state.marginBudget.skippedSymbols} 币` : ''}${state.marginBudget.trimmedSymbols > 0 ? ` · 预算收缩 ${state.marginBudget.trimmedSymbols} 币` : ''}${state.marginBudget.degradedLeverageSymbols > 0 ? ` · 杠杆降档 ${state.marginBudget.degradedLeverageSymbols} 币` : ''}`
          : ''}
      </p>
      {filtered.length === 0 ? (
        <TableEmpty>暂无符合条件的选币标的（启动影子或实盘后自动刷新选币池）。</TableEmpty>
      ) : (
        <div className="table-wrap">
          <table className="data aw-table">
            <thead>
              <tr>
                <th>标的</th>
                <th>档位</th>
                <th>有效杠杆</th>
                <th>Binance 50bps 深度</th>
                <th>Aster 50bps 深度</th>
                <th>BN 滑点</th>
                <th>实时 / EMA 基差</th>
                <th>资金费（AS / BN）</th>
                <th>风控 / 预算状态</th>
                <th>活动挂单</th>
              </tr>
            </thead>
            <tbody>
              {filtered.map(u => {
                const qs = quotesBySymbol.get(u.symbol) ?? [];
                const cooling = u.momentumCoolingUntil !== null && u.momentumCoolingUntil > data.at;
                return <tr key={u.symbol}>
                  <td><strong>{u.symbol}</strong></td>
                  <td><Badge tone={u.tier === 'A' ? 'ok' : u.tier === 'B' ? 'info' : 'warn'}>{u.tier} 档</Badge></td>
                  <td className="aw-mono">
                    {u.effectiveLeverage != null ? (
                      <>
                        {u.effectiveLeverage}x
                        {u.leverageDegraded ? <> <Badge tone="warn">降档</Badge></> : null}
                      </>
                    ) : u.budgetState === 'leverage_pending' ? (
                      <Badge tone="info">确认中</Badge>
                    ) : '—'}
                  </td>
                  <td className="aw-mono">{formatCompactUsd(u.binanceDepth50BpsUsd)}</td>
                  <td className="aw-mono">{formatCompactUsd(u.asterDepth50BpsUsd)}</td>
                  <td className="aw-mono">{u.binanceSlipBps.toFixed(1)} bps</td>
                  <td className="aw-mono">{formatBps(u.liveBasisBps)} / {formatBps(u.emaBasisBps)}</td>
                  <td className="aw-mono">{u.asterFundingRatePct.toFixed(3)}% / {u.binanceFundingRatePct.toFixed(3)}%</td>
                  <td>
                    {u.basisPaused ? <Badge tone="warn">基差暂停</Badge>
                      : u.fundingPaused ? <Badge tone="warn">费率冻结</Badge>
                        : cooling ? <Badge tone="warn">动量冷却</Badge>
                          : u.budgetState ? <Badge tone={BUDGET_STATE_TONES[u.budgetState]}>{BUDGET_STATE_LABELS[u.budgetState]}</Badge>
                            : <Badge tone="ok">正常挂单</Badge>}
                  </td>
                  <td className="aw-mono">
                    {qs.length === 0 ? '—' : qs.map(q => `${q.side === 'buy' ? 'B' : 'S'}:${q.price}`).join(' · ')}
                  </td>
                </tr>;
              })}
            </tbody>
          </table>
        </div>
      )}
    </section>

    <details className="panel aw-disclosure" open={excludedOpen} onToggle={e => setExcludedOpen(e.currentTarget.open)}>
      <summary className="panel-heading">
        <h2>被自动隔离 / 剔除的标的（L205 隔离 {l205List.length} 个 · 其他过滤 {otherExcluded.length} 个）</h2>
        <span className="aw-disclosure-cue">
          {excludedOpen ? <><ChevronDown size={14} aria-hidden="true" />收起</> : <><ChevronRight size={14} aria-hidden="true" />展开</>}
        </span>
      </summary>
      <div className="panel-body">
        {data.excluded.length === 0 ? (
          <p className="muted">本轮扫描无被剔除的重合标的。</p>
        ) : (
          <div className="table-wrap">
            <table className="data aw-table">
              <thead>
                <tr><th>标的</th><th>分类</th><th>剔除 / 隔离原因</th></tr>
              </thead>
              <tbody>
                {[...l205List, ...otherExcluded].map(item => (
                  <tr key={`${item.category}-${item.symbol}`}>
                    <td><strong>{item.symbol}</strong></td>
                    <td><Badge tone={item.category === 'l205' ? 'warn' : ''}>{EXCLUDED_CATEGORY_LABELS[item.category]}</Badge></td>
                    <td>{item.reason}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </details>
  </div>;
}

function SettingsTab({ state, setup, liveError, write, onChanged, onCredentialsChanged }: {
  state: WickStateView;
  setup: AsterWickSetupView | null;
  liveError: string | null;
  write: Write;
  onChanged: () => Promise<void>;
  onCredentialsChanged: () => Promise<void>;
}) {
  const [base, setBase] = useState<{ rev: number; cfg: WickConfig }>(() => ({ rev: state.configRevision, cfg: state.config }));
  const [draft, setDraft] = useState<WickConfigDraft>(() => configToDraft(state.config));
  const [dirty, setDirty] = useState(false);
  const draftRef = useRef(draft);
  draftRef.current = draft;

  useEffect(() => {
    if (!dirty && state.configRevision !== base.rev) {
      setBase({ rev: state.configRevision, cfg: state.config });
      setDraft(configToDraft(state.config));
    }
  }, [state.config, state.configRevision, dirty, base.rev]);

  const setField = <K extends keyof WickConfigDraft>(key: K, value: WickConfigDraft[K]) => {
    setDirty(true);
    setDraft(prev => ({ ...prev, [key]: value }));
  };

  const validation = useMemo(() => validateDraft(draft, base.cfg), [draft, base.cfg]);
  const hasConflict = dirty && state.configRevision !== base.rev;

  const reset = () => {
    setBase({ rev: state.configRevision, cfg: state.config });
    setDraft(configToDraft(state.config));
    setDirty(false);
  };

  const applyPreset = () => {
    setDirty(true);
    setDraft(prev => applyBalancedL1Preset(prev));
  };

  const save = () => {
    if (!validation.ok || write.busy !== null || hasConflict || liveError !== null) return;
    const expectedRev = base.rev;
    const submittedDraft = draft;
    const submittedCfg = validation.config;
    void write.run('save-config', () => submitDomainTrade('aster-wick', 'config', requestId =>
      api<WickStateView>(tradeRequestWritePath(`${ASTER_WICK_BASE}/config`), {
        body: saveConfigBody(requestId, expectedRev, submittedCfg),
      }), { accepts: ans => typeof ans?.configRevision === 'number' && ans.configRevision > expectedRev }), result => {
      if (result.state === 'submitted') {
        setBase({ rev: result.value.configRevision, cfg: result.value.config });
        if (draftRef.current === submittedDraft) {
          setDraft(configToDraft(result.value.config));
          setDirty(false);
        }
      } else if (result.state === 'recovered' && draftRef.current === submittedDraft) {
        setDirty(false);
      }
      void onChanged();
      return result.state === 'recovered' ? confirmedDomainTrade(result.requestId) : '参数与风控配置已保存并即时生效';
    });
  };

  return <div className="aw-stack">
    {hasConflict ? (
      <Callout tone="warning" action={{ label: '重新加载最新配置', onClick: reset }}>
        <strong>配置修订已变更</strong>：当前服务端已是修订 #{state.configRevision}，而本页草稿基于修订 #{base.rev}。请重新加载最新配置后再修改，避免覆盖其他会话的变更。
      </Callout>
    ) : null}
    {!validation.ok ? (
      <Callout tone="error"><strong>参数校验未通过</strong>：{validation.errors.join('；')}</Callout>
    ) : null}
    <section className="panel">
      <div className="panel-heading">
        <h2>参数与风控设置（当前修订 #{state.configRevision}{dirty ? ` · 编辑自 #${base.rev}` : ''}）</h2>
        <div className="wb-toolbar">
          <button type="button" className="button secondary" disabled={hasConflict || write.busy !== null} onClick={applyPreset}>填入：均衡扩容 · 单档推荐</button>
          <button type="button" className="button secondary" disabled={!dirty || write.busy !== null} onClick={reset}>放弃修改</button>
          <button type="button" className="button primary" disabled={!dirty || !validation.ok || hasConflict || liveError !== null || write.busy !== null} onClick={save}>
            <Save size={14} aria-hidden="true" />保存配置
          </button>
        </div>
      </div>

      <div className="panel-body aw-form-sections">
        <fieldset className="aw-fieldset">
          <legend>1. 自动选币门槛</legend>
          <div className="aw-grid">
            <label className="aw-field"><span>最大监控币数 (1–80)</span><input className="aw-input" value={draft.maxSymbols} onChange={e => setField('maxSymbols', e.target.value)} /></label>
            <label className="aw-field"><span>选币刷新周期 (秒)</span><input className="aw-input" value={draft.scanIntervalSec} onChange={e => setField('scanIntervalSec', e.target.value)} /></label>
            <label className="aw-field"><span>Aster 24h 最低量 ($)</span><input className="aw-input" value={draft.minAsterVol24hUsd} onChange={e => setField('minAsterVol24hUsd', e.target.value)} /></label>
            <label className="aw-field"><span>Binance 24h 最低量 ($)</span><input className="aw-input" value={draft.minBinanceVol24hUsd} onChange={e => setField('minBinanceVol24hUsd', e.target.value)} /></label>
            <label className="aw-field"><span>A 档 50bps 最低深度 ($)</span><input className="aw-input" value={draft.tierAMinDepth50BpsUsd} onChange={e => setField('tierAMinDepth50BpsUsd', e.target.value)} /></label>
            <label className="aw-field"><span>A 档 5k 最大滑点 (bps)</span><input className="aw-input" value={draft.tierAMaxSlip5kBps} onChange={e => setField('tierAMaxSlip5kBps', e.target.value)} /></label>
            <label className="aw-field"><span>B 档 50bps 最低深度 ($)</span><input className="aw-input" value={draft.tierBMinDepth50BpsUsd} onChange={e => setField('tierBMinDepth50BpsUsd', e.target.value)} /></label>
            <label className="aw-field"><span>B 档 2k 最大滑点 (bps)</span><input className="aw-input" value={draft.tierBMaxSlip2kBps} onChange={e => setField('tierBMaxSlip2kBps', e.target.value)} /></label>
            <label className="aw-field"><span>C 档 50bps 最低深度 ($)</span><input className="aw-input" value={draft.tierCMinDepth50BpsUsd} onChange={e => setField('tierCMinDepth50BpsUsd', e.target.value)} /></label>
            <label className="aw-field"><span>C 档 500 最大滑点 (bps)</span><input className="aw-input" value={draft.tierCMaxSlip500Bps} onChange={e => setField('tierCMaxSlip500Bps', e.target.value)} /></label>
            <label className="aw-field"><span>基差暂停阈值 (bps)</span><input className="aw-input" value={draft.maxLiveBasisBps} onChange={e => setField('maxLiveBasisBps', e.target.value)} /></label>
            <label className="aw-field"><span>资金费绝对值上限 (%)</span><input className="aw-input" value={draft.maxAbsFundingRatePct} onChange={e => setField('maxAbsFundingRatePct', e.target.value)} /></label>
            <label className="aw-check"><input type="checkbox" checked={draft.excludeTopCaps} onChange={e => setField('excludeTopCaps', e.target.checked)} />排除主流大币（BTC/ETH/SOL 等）</label>
            <label className="aw-check"><input type="checkbox" checked={draft.allowMultiplier} onChange={e => setField('allowMultiplier', e.target.checked)} />允许两所同名 1000* 倍数合约</label>
          </div>
        </fieldset>

        <fieldset className="aw-fieldset">
          <legend>2. A / B / C 档单档挂单与动量保护</legend>
          <p className="vl-note">每币种仅在单档双边铺网（实盘按评分高到低分配保证金预算；目标杠杆受限的币种自动降档并按实际杠杆计入预算）。C 档金额填 0 可整档禁用 C 档。</p>
          <div className="aw-grid">
            <label className="aw-field"><span>A 档挂单偏离 (bps)</span><input className="aw-input" value={draft.tierABps} onChange={e => setField('tierABps', e.target.value)} /></label>
            <label className="aw-field"><span>A 档单笔金额 ($)</span><input className="aw-input" value={draft.tierAUsd} onChange={e => setField('tierAUsd', e.target.value)} /></label>
            <label className="aw-field"><span>A 档单币单侧上限 ($)</span><input className="aw-input" value={draft.tierAMaxSideUsd} onChange={e => setField('tierAMaxSideUsd', e.target.value)} /></label>
            <label className="aw-field"><span>目标杠杆倍数</span><input className="aw-input" value={draft.leverage} onChange={e => setField('leverage', e.target.value)} /></label>

            <label className="aw-field"><span>B 档挂单偏离 (bps)</span><input className="aw-input" value={draft.tierBBps} onChange={e => setField('tierBBps', e.target.value)} /></label>
            <label className="aw-field"><span>B 档单笔金额 ($)</span><input className="aw-input" value={draft.tierBUsd} onChange={e => setField('tierBUsd', e.target.value)} /></label>
            <label className="aw-field"><span>B 档单币单侧上限 ($)</span><input className="aw-input" value={draft.tierBMaxSideUsd} onChange={e => setField('tierBMaxSideUsd', e.target.value)} /></label>
            <label className="aw-field"><span>逆向逼近急撤 (bps)</span><input className="aw-input" value={draft.shrinkTriggerBps} onChange={e => setField('shrinkTriggerBps', e.target.value)} /></label>

            <label className="aw-field"><span>C 档挂单偏离 (bps)</span><input className="aw-input" value={draft.tierCBps} onChange={e => setField('tierCBps', e.target.value)} /></label>
            <label className="aw-field"><span>C 档单笔金额 ($, 0禁用C档)</span><input className="aw-input" value={draft.tierCUsd} onChange={e => setField('tierCUsd', e.target.value)} /></label>
            <label className="aw-field"><span>C 档单币单侧上限 ($)</span><input className="aw-input" value={draft.tierCMaxSideUsd} onChange={e => setField('tierCMaxSideUsd', e.target.value)} /></label>
            <label className="aw-field"><span>远离惰性改挂 (bps)</span><input className="aw-input" value={draft.expandTriggerBps} onChange={e => setField('expandTriggerBps', e.target.value)} /></label>

            <label className="aw-field"><span>1 秒动量撤单 (bps)</span><input className="aw-input" value={draft.momentum1sBps} onChange={e => setField('momentum1sBps', e.target.value)} /></label>
            <label className="aw-field"><span>5 秒动量撤单 (bps)</span><input className="aw-input" value={draft.momentum5sBps} onChange={e => setField('momentum5sBps', e.target.value)} /></label>
            <label className="aw-field"><span>动量撤单冷却 (秒)</span><input className="aw-input" value={draft.momentumCooldownSec} onChange={e => setField('momentumCooldownSec', e.target.value)} /></label>
            <label className="aw-field"><span>BTC 1 分钟熔断 (bps)</span><input className="aw-input" value={draft.btc1mCrashBps} onChange={e => setField('btc1mCrashBps', e.target.value)} /></label>
          </div>
        </fieldset>

        <fieldset className="aw-fieldset">
          <legend>3. 对冲与回归平仓</legend>
          <div className="aw-grid">
            <label className="aw-field">
              <span>平仓默认方式</span>
              <select className="aw-input" value={draft.unwindMode} onChange={e => setField('unwindMode', e.target.value as 'maker_first' | 'bilateral_ioc')}>
                <option value="maker_first">方案 A：Aster GTX Maker 优先 + Binance IOC 秒跟（推荐）</option>
                <option value="bilateral_ioc">方案 B：回归达标双边直接 IOC 快平</option>
              </select>
            </label>
            <label className="aw-field"><span>回归止盈价差 (bps)</span><input className="aw-input" value={draft.exitTargetBps} onChange={e => setField('exitTargetBps', e.target.value)} /></label>
            <label className="aw-field"><span>收益收回触发比例 (%)</span><input className="aw-input" value={draft.exitCaptureRatioPct} onChange={e => setField('exitCaptureRatioPct', e.target.value)} /></label>
            <label className="aw-field"><span>最长持仓强平 (分钟)</span><input className="aw-input" value={draft.maxHoldMinutes} onChange={e => setField('maxHoldMinutes', e.target.value)} /></label>
            <label className="aw-field"><span>Maker 平仓超时转 IOC (秒)</span><input className="aw-input" value={draft.makerUnwindTimeoutSec} onChange={e => setField('makerUnwindTimeoutSec', e.target.value)} /></label>
            <label className="aw-field"><span>对冲一轮滑点 (bps)</span><input className="aw-input" value={draft.hedgeSlip1Bps} onChange={e => setField('hedgeSlip1Bps', e.target.value)} /></label>
            <label className="aw-field"><span>对冲二轮滑点 (bps)</span><input className="aw-input" value={draft.hedgeSlip2Bps} onChange={e => setField('hedgeSlip2Bps', e.target.value)} /></label>
            <label className="aw-field"><span>市价兜底点差上限 (bps)</span><input className="aw-input" value={draft.hedgeMaxSpreadBps} onChange={e => setField('hedgeMaxSpreadBps', e.target.value)} /></label>
            <label className="aw-check"><input type="checkbox" checked={draft.hedgeMarketFallback} onChange={e => setField('hedgeMarketFallback', e.target.checked)} />第 3 轮允许 MARKET 强制锁仓兜底</label>
          </div>
        </fieldset>

        <fieldset className="aw-fieldset">
          <legend>4. 全局风控与熔断</legend>
          <div className="aw-grid">
            <label className="aw-field"><span>总在途名义上限 ($)</span><input className="aw-input" value={draft.maxTotalNotionalUsd} onChange={e => setField('maxTotalNotionalUsd', e.target.value)} /></label>
            <label className="aw-field"><span>最大同时活跃持仓币数</span><input className="aw-input" value={draft.maxActiveSymbols} onChange={e => setField('maxActiveSymbols', e.target.value)} /></label>
            <label className="aw-field"><span>当日累计亏损熔断 ($)</span><input className="aw-input" value={draft.dailyLossLimitUsd} onChange={e => setField('dailyLossLimitUsd', e.target.value)} /></label>
            <label className="aw-field"><span>连亏自动暂停次数</span><input className="aw-input" value={draft.maxConsecutiveLosses} onChange={e => setField('maxConsecutiveLosses', e.target.value)} /></label>
            <label className="aw-field"><span>连亏暂停时长 (分钟)</span><input className="aw-input" value={draft.lossPauseMinutes} onChange={e => setField('lossPauseMinutes', e.target.value)} /></label>
            <label className="aw-field"><span>单币裸露熔断阈值 ($)</span><input className="aw-input" value={draft.maxNakedExposureUsd} onChange={e => setField('maxNakedExposureUsd', e.target.value)} /></label>
            <label className="aw-field"><span>裸露容忍时长 (秒)</span><input className="aw-input" value={draft.maxNakedDurationSec} onChange={e => setField('maxNakedDurationSec', e.target.value)} /></label>
            <label className="aw-field"><span>Aster 最低保留可用保证金 (%, 10–90)</span><input className="aw-input" value={draft.minAsterFreeMarginRatioPct} onChange={e => setField('minAsterFreeMarginRatioPct', e.target.value)} /></label>
          </div>
        </fieldset>

        <fieldset className="aw-fieldset">
          <legend>5. 手工黑白名单（逗号或空格分隔，如 ALGO, PENGU）</legend>
          <div className="aw-grid aw-grid-2">
            <label className="aw-field"><span>优先白名单（仍受 L205 与同价校验约束）</span><input className="aw-input" value={draft.allowlistText} onChange={e => setField('allowlistText', e.target.value)} placeholder="如：ALGOUSDT, STRKUSDT" /></label>
            <label className="aw-field"><span>永久黑名单</span><input className="aw-input" value={draft.denylistText} onChange={e => setField('denylistText', e.target.value)} placeholder="如：BULLAUSDT" /></label>
          </div>
        </fieldset>

        <fieldset className="aw-fieldset">
          <legend>6. 影子实盘录制（仅影子模式生效，实盘绝不写入）</legend>
          <div className="aw-grid aw-grid-2">
            <label className="aw-check">
              <input type="checkbox" checked={draft.shadowRecordingEnabled} onChange={e => setField('shadowRecordingEnabled', e.target.checked)} />
              影子模式自动开启实盘录制（双所盘口、Aster 逐笔成交、选币快照与策略决策）
            </label>
            <label className="aw-field">
              <span>录制数据保留天数 (1–30 天)</span>
              <input className="aw-input" value={draft.shadowRecordingRetentionDays} onChange={e => setField('shadowRecordingRetentionDays', e.target.value)} />
            </label>
          </div>
          <p className="vl-note">数据写入独立库 aster-wick-recording.sqlite（独立后台线程、单库 8 GiB / 磁盘剩余 2 GiB 自动保护），不阻塞撮合，也不修改交易主库。</p>
        </fieldset>
      </div>
    </section>
    {setup ? <AccountCredentialsCard setup={setup} write={write} onChanged={onCredentialsChanged} /> : null}
  </div>;
}

function HistoryTab({ onExpired }: { onExpired: () => void }) {
  const [hours, setHours] = useState<number>(24);
  const [mode, setMode] = useState<'all' | 'live' | 'shadow'>('all');
  const [extraItems, setExtraItems] = useState<WickPositionRecord[]>([]);
  const [nextBefore, setNextBefore] = useState<CursorState>(undefined);
  const [loadingMore, setLoadingMore] = useState(false);
  const [loadMoreError, setLoadMoreError] = useState<string | null>(null);
  const [detail, setDetail] = useState<WickPositionRecord | null>(null);
  const loadGenRef = useRef(0);
  const loadAbortRef = useRef<AbortController | null>(null);

  const telPath = `${ASTER_WICK_BASE}/telemetry?hours=${hours}&mode=${mode}`;
  const histPath = `${ASTER_WICK_BASE}/history?limit=30&mode=${mode}`;
  const tel = useLiveResource<WickTelemetrySummary>(telPath, { intervalMs: 10_000, timeoutMs: 10_000, onExpired });
  const hist = useLiveResource<HistoryView>(histPath, { intervalMs: 10_000, timeoutMs: 10_000, onExpired });

  useEffect(() => {
    loadGenRef.current += 1;
    loadAbortRef.current?.abort();
    loadAbortRef.current = null;
    setExtraItems([]);
    setNextBefore(undefined);
    setLoadingMore(false);
    setLoadMoreError(null);
    setDetail(null);
  }, [mode]);

  useEffect(() => () => {
    loadGenRef.current += 1;
    loadAbortRef.current?.abort();
  }, []);

  const items = useMemo(() => {
    const out: WickPositionRecord[] = [];
    const seen = new Set<string>();
    for (const row of [...(hist.data?.items ?? []), ...extraItems]) {
      if (seen.has(row.id)) continue;
      seen.add(row.id);
      out.push(row);
    }
    return out;
  }, [hist.data, extraItems]);

  const cursor: string | null = nextBefore !== undefined ? nextBefore : (hist.data?.nextBefore ?? null);

  const loadMore = async () => {
    if (cursor === null || loadingMore) return;
    const gen = loadGenRef.current;
    loadAbortRef.current?.abort();
    const ac = new AbortController();
    loadAbortRef.current = ac;
    setLoadingMore(true);
    setLoadMoreError(null);
    try {
      const qs = new URLSearchParams({ limit: '30', mode, before: cursor });
      const page = await api<HistoryView>(`${ASTER_WICK_BASE}/history?${qs}`, { signal: ac.signal, timeoutMs: 10_000 });
      if (ac.signal.aborted || gen !== loadGenRef.current) return;
      setExtraItems(prev => {
        const seen = new Set(prev.map(i => i.id));
        const merged = [...prev];
        for (const item of page.items) {
          if (!seen.has(item.id)) {
            seen.add(item.id);
            merged.push(item);
          }
        }
        return merged;
      });
      setNextBefore(page.nextBefore);
    } catch (error) {
      if (ac.signal.aborted || gen !== loadGenRef.current) return;
      if (error instanceof ApiError && error.status === 401) {
        onExpired();
        return;
      }
      setLoadMoreError(error instanceof Error ? error.message : '加载更多历史记录失败');
    } finally {
      if (gen === loadGenRef.current) setLoadingMore(false);
    }
  };

  const chartPoints = useMemo(() => {
    const raw = tel.data?.equityCurve ?? [];
    if (!raw.length) return [];
    const first = raw[0]!;
    return [{ t: first.at - 60_000, net: 0 }, ...raw.map(p => ({ t: p.at, net: p.cumNetPnlUsd }))];
  }, [tel.data]);

  return <div className="aw-stack">
    {tel.error ? <p className="vl-note err" role="status">遥测数据刷新失败：{tel.error.message}</p> : null}
    {hist.error ? <p className="vl-note err" role="status">历史流水刷新失败：{hist.error.message}</p> : null}
    <section className="panel">
      <div className="panel-heading">
        <h2>累计净盈亏曲线与对冲延时遥测</h2>
        <div className="wb-toolbar">
          <div className="vl-seg" role="group" aria-label="时间范围">
            {([6, 24, 72, 168] as const).map(h => (
              <button key={h} type="button" aria-pressed={hours === h} onClick={() => setHours(h)}>
                {h === 168 ? '7 天' : `${h}h`}
              </button>
            ))}
          </div>
          <div className="vl-seg" role="group" aria-label="模式筛选">
            {([['all', '全部'], ['live', '实盘'], ['shadow', '影子']] as const).map(([m, label]) => (
              <button key={m} type="button" aria-pressed={mode === m} onClick={() => setMode(m)}>
                {label}
              </button>
            ))}
          </div>
        </div>
      </div>
      <div className="panel-body">
        <div className="aw-kpi-grid">
          <Metric label="对冲样本" value={String(tel.data?.hedgeCount ?? 0)} foot={`均滑点 ${formatBps(tel.data?.avgSlipBps)}`} />
          <Metric label="对冲往返 P50 / P90" value={`${formatMs(tel.data?.p50RoundTripMs)} / ${formatMs(tel.data?.p90RoundTripMs)}`} foot={`最大 ${formatMs(tel.data?.maxRoundTripMs)}`} />
          <Metric label="Aster WS 推送 P50" value={formatMs(tel.data?.p50WsDelayMs)} foot={`WS 断连 ${tel.data?.wsOutageCount ?? 0} 次`} />
          <Metric label="挂撤与动量事件" value={`${tel.data?.cancelCount ?? 0} / ${tel.data?.momentumCancelCount ?? 0}`} foot={`GTX -5022 拒单 ${tel.data?.gtxRejectCount ?? 0} 次`} />
        </div>
        {chartPoints.length >= 2 ? (
          <div className="vl-chart small aw-chart-wrap">
            <EquityChart points={chartPoints} label="Aster 接针累计净盈亏走势" />
          </div>
        ) : (
          <p className="muted">所选时间窗口内暂无已平仓记录，暂不绘制曲线。</p>
        )}
      </div>
    </section>

    <section className="panel">
      <div className="panel-heading">
        <h2>历史已平仓位明细（{items.length}）</h2>
      </div>
      {items.length === 0 ? (
        <TableEmpty>暂无已平仓历史记录。</TableEmpty>
      ) : (
        <>
          <div className="table-wrap">
            <table className="data aw-table">
              <thead>
                <tr>
                  <th>平仓时间</th>
                  <th>模式</th>
                  <th>标的</th>
                  <th>方向</th>
                  <th>数量</th>
                  <th>入场 / 出场价差</th>
                  <th>毛利</th>
                  <th title="按原委托类型估算：Aster GTX 免手续费，IOC 和市价单按 0.04%，Binance 双腿按 0.04%">估算手续费</th>
                  <th>净盈亏</th>
                  <th>持仓时长</th>
                  <th>委托</th>
                </tr>
              </thead>
              <tbody>
                {items.map(row => {
                  const net = Number(row.netPnlUsd ?? '0');
                  return <tr key={row.id}>
                    <td className="aw-mono">{stamp(row.closedAt)}</td>
                    <td><Badge tone={row.mode === 'live' ? 'ok' : 'info'}>{row.mode === 'live' ? '实盘' : '影子'}</Badge></td>
                    <td><strong>{row.symbol}</strong></td>
                    <td>{row.direction === 'long_aster' ? '接下针' : '接上针'}</td>
                    <td className="aw-mono">{row.asterQty}</td>
                    <td className="aw-mono">{formatBps(row.entrySpreadBps)} → {formatBps(row.exitSpreadBps)}</td>
                    <td className="aw-mono">{formatSignedUsd(row.realizedPnlUsd)}</td>
                    <td className="aw-mono">
                      {row.feesUsd === null ? '待核对' : row.asterCloseNotional == null
                        ? <span title="旧账本保留的估算金额，逐单费率来源缺证">{formatUsd(row.feesUsd)}（旧估算）</span>
                        : formatUsd(row.feesUsd)}
                    </td>
                    <td className={`aw-mono ${net > 0 ? 'aw-pos' : net < 0 ? 'aw-neg' : ''}`}>{formatSignedUsd(row.netPnlUsd)}</td>
                    <td>{row.closedAt ? formatDuration(row.closedAt - row.openedAt) : '—'}</td>
                    <td>
                      <button type="button" className="button secondary" aria-pressed={detail?.id === row.id} onClick={() => setDetail(detail?.id === row.id ? null : row)}>
                        {detail?.id === row.id ? '收起' : '查看委托'}
                      </button>
                    </td>
                  </tr>;
                })}
              </tbody>
            </table>
          </div>
          {loadMoreError ? <p className="vl-note err" role="status">加载更多失败：{loadMoreError}</p> : null}
          {cursor !== null ? (
            <div className="panel-body aw-load-more">
              <button type="button" className="button secondary" disabled={loadingMore} onClick={() => void loadMore()}>
                {loadingMore ? '加载中…' : '加载更多历史记录'}
              </button>
            </div>
          ) : null}
        </>
      )}
    </section>
    {detail ? <PositionOrdersPanel key={detail.id} position={detail} onClose={() => setDetail(null)} onExpired={onExpired} /> : null}
  </div>;
}

type LegKey = WickPositionOrdersView['leg'];
const ORDER_PAGE_SIZE = 20;
const LEG_LABELS: Record<LegKey, string> = { aster: 'Aster 腿（接针与回归平仓委托）', binance: 'Binance 腿（对冲与平仓委托）' };
const ROLE_LABELS: Record<LegKey, Record<string, string>> = {
  aster: { catch: '接针', unwind: '回归平仓' },
  binance: { hedge: '对冲', unwind: '平仓对冲' },
};
const POSITION_FIELD_LABELS: Record<WickLegRoleTotal['positionField'], string> = {
  asterQty: 'Aster 开仓数量', asterClosedQty: 'Aster 已平数量', binanceQty: 'Binance 对冲数量', binanceClosedQty: 'Binance 已平数量',
};
const ORDER_STATUS_LABELS: Record<string, string> = {
  new: '挂单中', 'partially-filled': '部分成交', filled: '全部成交', canceling: '撤单中', canceled: '已撤', expired: '已过期',
  rejected: '已拒绝', unknown: '结果未知', inflight: '在途', partial: '部分成交',
};
const ACCOUNTING_LABELS: Record<WickOrderDetailRow['accounting'], [string, 'ok' | 'warn' | 'bad' | 'info']> = {
  complete: ['已记账', 'ok'], partial: ['部分记账', 'warn'], pending: ['待记账', 'warn'], unknown: ['缺证', 'bad'],
};

function feeText(row: WickOrderDetailRow): string {
  switch (row.feeSource) {
    case 'estimated': return `${formatUsd(row.feeUsd, 4)}（按费率估算）`;
    case 'simulated': return `${formatUsd(row.feeUsd, 4)}（模拟）`;
    case 'not_recorded': return '未逐单记录';
    case 'missing': return '未知（缺证）';
    default: return '—';
  }
}

function PositionOrdersPanel({ position, onClose, onExpired }: { position: WickPositionRecord; onClose: () => void; onExpired: () => void }) {
  return <section className="panel" aria-label="仓位委托明细">
    <div className="panel-heading">
      <h2>仓位委托明细 · {position.symbol} · {position.mode === 'live' ? '实盘' : '影子'}</h2>
      <button type="button" className="button secondary" onClick={onClose}>关闭</button>
    </div>
    <div className="panel-body">
      <p className="muted">只读本地账本，不向交易所查询或下单。平仓 {stamp(position.closedAt)}，仓位编号 <span className="aw-mono">{position.id}</span>。</p>
    </div>
    <LegOrders position={position} leg="aster" onExpired={onExpired} />
    <LegOrders position={position} leg="binance" onExpired={onExpired} />
  </section>;
}

function LegOrders({ position, leg, onExpired }: { position: WickPositionRecord; leg: LegKey; onExpired: () => void }) {
  const [view, setView] = useState<WickPositionOrdersView | null>(null);
  const [rows, setRows] = useState<WickOrderDetailRow[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const abortRef = useRef<AbortController | null>(null);
  // The parent re-renders on every history poll; keeping onExpired out of the deps stops that from refetching page one.
  const expiredRef = useRef(onExpired);
  expiredRef.current = onExpired;

  const load = useCallback(async (after: string | null) => {
    abortRef.current?.abort();
    const ac = new AbortController();
    abortRef.current = ac;
    setLoading(true);
    setError(null);
    try {
      const qs = new URLSearchParams({ leg, limit: String(ORDER_PAGE_SIZE), mode: position.mode });
      if (after) qs.set('after', after);
      const page = await api<WickPositionOrdersView>(`${ASTER_WICK_BASE}/positions/${position.id}/orders?${qs}`, { signal: ac.signal, timeoutMs: 10_000 });
      if (ac.signal.aborted) return;
      setView(page);
      setRows(prev => {
        const base = after ? prev : [];
        const seen = new Set(base.map(r => r.clientOrderId));
        return [...base, ...page.items.filter(r => !seen.has(r.clientOrderId))];
      });
    } catch (err) {
      if (ac.signal.aborted) return;
      if (err instanceof ApiError && err.status === 401) { expiredRef.current(); return; }
      setError(err instanceof Error ? err.message : '读取委托明细失败');
    } finally {
      if (!ac.signal.aborted) setLoading(false);
    }
  }, [leg, position.id, position.mode]);

  useEffect(() => {
    void load(null);
    return () => { abortRef.current?.abort(); };
  }, [load]);

  return <div className="panel-body aw-stack">
    <h3>{LEG_LABELS[leg]}</h3>
    {error ? <p className="vl-note err" role="status">{view ? '加载更多失败' : '读取失败'}：{error}{view ? null : <> <button type="button" className="button secondary" disabled={loading} onClick={() => void load(null)}>重新读取</button></>}</p> : null}
    {view ? <>
      <div className="table-wrap">
        <table className="data aw-table">
          <thead>
            <tr>
              <th>角色</th><th>委托数</th><th>委托成交合计</th><th>已记账合计</th><th>成交金额合计</th><th>仓位汇总</th><th>对平</th>
            </tr>
          </thead>
          <tbody>
            {view.totals.map(t => <tr key={t.role}>
              <td>{ROLE_LABELS[leg][t.role] ?? t.role}</td>
              <td className="aw-mono">{t.count}</td>
              <td className="aw-mono">{t.filledQty}</td>
              <td className="aw-mono">{t.accountedQty ?? '未逐单记录'}</td>
              <td className="aw-mono">{t.filledNotional === null ? `未知（${t.missingNotionalCount} 笔缺证）` : formatUsd(t.filledNotional, 4)}</td>
              <td className="aw-mono" title={POSITION_FIELD_LABELS[t.positionField]}>{t.positionQty}</td>
              <td>{t.matches ? <Badge tone="ok">一致</Badge> : <Badge tone="bad">{t.comparedQty} ≠ {t.positionQty}</Badge>}</td>
            </tr>)}
          </tbody>
        </table>
      </div>
      {view.gaps.length ? <Callout tone="warning"><ul>{view.gaps.map(text => <li key={text}>{text}</li>)}</ul></Callout> : null}
      {rows.length === 0 ? <TableEmpty>该腿没有关联委托记录。</TableEmpty> : (
        <div className="table-wrap">
          <table className="data aw-table">
            <thead>
              <tr>
                <th>角色</th><th>原委托编号</th><th>交易所编号</th><th>方向 / 类型</th><th>下单时间</th><th>回报时间</th><th>状态</th>
                <th>委托 / 成交数量</th><th>成交均价</th><th>成交金额</th><th>已记账</th><th>费用</th>
              </tr>
            </thead>
            <tbody>
              {rows.map(r => {
                const [accLabel, accTone] = ACCOUNTING_LABELS[r.accounting];
                return <tr key={r.clientOrderId}>
                  <td>{ROLE_LABELS[leg][r.role] ?? r.role}{r.attempt !== null ? ` #${r.attempt}` : ''}</td>
                  <td className="aw-mono">{r.clientOrderId}</td>
                  <td className="aw-mono">{r.venueOrderId ?? '—'}</td>
                  <td>{r.side === 'buy' ? '买' : '卖'} · {r.orderType ?? '—'}</td>
                  <td className="aw-mono">{stamp(r.placedAt)}</td>
                  <td className="aw-mono">{stamp(r.reportAt)}</td>
                  <td>
                    {ORDER_STATUS_LABELS[r.status] ?? r.status}{' '}
                    {r.terminal ? null : <Badge tone="warn">{r.needsStatusCheck ? '待核实终态' : '未确认终态'}</Badge>}
                  </td>
                  <td className="aw-mono">{r.qty} / {r.filledQty}</td>
                  <td className="aw-mono">{r.avgPrice ?? (r.filledNotional === '0' ? '—' : '未知')}</td>
                  <td className="aw-mono">{r.filledNotional === null ? '未知（缺证）' : formatUsd(r.filledNotional, 4)}</td>
                  <td>
                    <Badge tone={accTone}>{accLabel}</Badge>
                    <span className="aw-mono"> {[r.accountedQty, r.accountedNotional !== null ? formatUsd(r.accountedNotional, 4) : '金额缺证'].filter(part => part !== null).join(' / ')}</span>
                  </td>
                  <td className="aw-mono">{feeText(r)}</td>
                </tr>;
              })}
            </tbody>
          </table>
        </div>
      )}
      {view.nextAfter !== null ? (
        <div className="aw-load-more">
          <button type="button" className="button secondary" disabled={loading} onClick={() => void load(view.nextAfter)}>
            {loading ? '加载中…' : '加载更多委托'}
          </button>
        </div>
      ) : null}
    </> : loading ? <p className="muted">读取委托明细…</p> : null}
  </div>;
}
