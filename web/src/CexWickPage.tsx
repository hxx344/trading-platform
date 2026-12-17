// CEX 接针（Gate + Bitget -> Binance 同步对冲）交易页（#/cex-wick，docs/cex-wick.md、docs/frontend.md）.
import './varlighter/varlighter.css';
import './cex-wick.css';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { CexWickSetupView } from '../../src/cex-wick/setup.ts';
import type { CexWickThreadView } from '../../src/cex-wick/http.ts';
import type { WickStateView, VenueStateView } from '../../src/cex-wick/engine.ts';
import type { WickLegRoleTotal, WickOrderDetailRow, WickPositionOrdersView } from '../../src/cex-wick/order-detail.ts';
import type { QuoteSlotSummary } from '../../src/cex-wick/quoter.ts';
import type { WickTelemetrySummary } from '../../src/cex-wick/store.ts';
import type {
  CatchVenueId,
  UniverseSnapshot,
  WickConfig,
  WickEngineStatus,
  WickMode,
  WickPositionRecord,
  WickRecordingExportResult,
  WickRecordingExportTable,
  WickRecordingSessionRow,
  WickRecordingSummary,
} from '../../src/cex-wick/types.ts';
import { api, writeTradeRequest } from './api.ts';
import { useDialogGuard } from './AppDialog.tsx';
import { AccountCredentialsCard, CexWickSetupPanel } from './CexWickSetup.tsx';
import { DomainTradeRecovery } from './DomainTradeRecovery.tsx';
import { confirmedDomainTrade, scopedStopQuestion, submitDomainTrade } from './domain-trade-requests.ts';
import { Callout, StatePanel, TableEmpty } from './StateViews.tsx';
import { readFailure, type ResourceSnapshot } from './live-resource.ts';
import { useLiveResource } from './use-live-resource.ts';
import { Badge, EquityChart, Metric, stampMsText, stampText, useWrite } from './varlighter/parts.tsx';
import {
  BUDGET_STATE_LABELS,
  buildHistoryPath,
  buildRecordingSamplePath,
  canOperateWick,
  canStartLive,
  CATCH_VENUE_LABELS,
  catchVenueLabel,
  cexWickHref,
  DIRECTION_LABELS,
  draftFromConfig,
  filterUniverseEntries,
  fmtAge,
  fmtBps,
  fmtDateTime,
  fmtFeeRatePct,
  fmtNum,
  fmtPct,
  fmtRemaining,
  fmtSignedUsd,
  fmtUsd,
  hasActiveWickEngine,
  liveStartConfirmText,
  parseRecordingSample,
  POSITION_STATUS_LABELS,
  POSITION_STATUS_TONES,
  RECORDING_EVENT_LABELS,
  RECORDING_TABLE_LABELS,
  SOURCE_KIND_LABELS,
  STATUS_TONES,
  validateDraft,
  venueHealthLabel,
  venueHealthTone,
  WICK_STATUS_LABELS,
  type CexWickStatePayload,
  type CexWickTab,
  type RecordingSampleFilter,
  type WickConfigDraft,
  type WickVenueDraft,
} from './cex-wick-form.ts';

type WriteHandle = ReturnType<typeof useWrite>;

const STATE_PATH = '/api/cex-wick/state';
const UNIVERSE_PATH = '/api/cex-wick/universe';

const TABS: { id: CexWickTab; label: string }[] = [
  { id: 'overview', label: '总览' },
  { id: 'universe', label: '选币与挂单网' },
  { id: 'settings', label: '参数与风控' },
  { id: 'history', label: '历史与录制' },
];

const STATUS_DOT: Record<'ok' | 'warn' | 'err' | 'info' | 'muted', string> = {
  ok: 'ok',
  warn: 'warn',
  err: 'bad',
  info: 'info',
  muted: '',
};

const BADGE_MAP: Record<'ok' | 'warn' | 'err' | 'info' | 'muted', 'ok' | 'warn' | 'bad' | 'info' | ''> = {
  ok: 'ok',
  warn: 'warn',
  err: 'bad',
  info: 'info',
  muted: '',
};

const VENUE_IDS: readonly CatchVenueId[] = ['gate', 'bitget'];

interface HistoryPayload {
  items: WickPositionRecord[];
  hasMore: boolean;
  mode: WickMode | 'all';
  venue: CatchVenueId | 'all';
  nextBefore: string | null;
}

export function CexWickPage({ tab, onExpired }: { tab: CexWickTab; onExpired: () => void }) {
  const [fastPoll, setFastPoll] = useState(false);
  const live = useLiveResource<CexWickStatePayload>(STATE_PATH, {
    intervalMs: fastPoll ? 1_500 : 2_500,
    timeoutMs: 10_000,
    onExpired,
  });
  const payload = live.data;
  const pollStale = Boolean(payload && (live.status === 'error' || live.status === 'offline'));
  const activeState = hasActiveWickEngine(payload) ? payload : null;

  useEffect(() => {
    const busy = activeState
      ? activeState.status === 'running'
        || activeState.status === 'shadow'
        || activeState.status === 'pausing'
        || activeState.status === 'draining'
        || activeState.positions.length > 0
      : false;
    setFastPoll(busy);
  }, [activeState]);

  const write = useWrite();
  const [universeReloadKey, setUniverseReloadKey] = useState(0);
  const [historyReloadKey, setHistoryReloadKey] = useState(0);
  const [autoOpenSetup, setAutoOpenSetup] = useState(false);

  const openLiveSetup = useCallback(() => {
    setAutoOpenSetup(true);
    if (typeof window !== 'undefined') window.location.hash = cexWickHref('settings');
  }, []);

  const clearAutoOpenSetup = useCallback(() => {
    setAutoOpenSetup(false);
  }, []);

  const refreshStateOnly = useCallback(async () => {
    await live.refresh();
  }, [live]);

  const refreshAll = useCallback(async () => {
    await live.refresh();
    setUniverseReloadKey(n => n + 1);
    setHistoryReloadKey(n => n + 1);
  }, [live]);

  const statusTone = activeState ? STATUS_TONES[activeState.status] : 'muted';
  const statusText = activeState
    ? activeState.observeOnly && activeState.status === 'stopped'
      ? '观察待启动'
      : WICK_STATUS_LABELS[activeState.status]
    : payload?.setup.stage === 'starting'
      ? payload.setup.observeOnly
        ? '观察初始化中'
        : '初始化核对中'
      : payload?.setup.error
        ? '接入异常'
        : '待配置账户';

  return <div className="vl-page cw-page" data-cex-wick>
    <header className="wb-heading">
      <div>
        <h1>CEX 接针</h1>
        {activeState ? (
          activeState.observeOnly ? (
            <div className="cw-account-bar" data-cex-wick-observe-bar>
              <span>
                运行模式：<strong>免 API 观察模式</strong>（Gate + Bitget 公开行情 · 模拟盘与录制）
              </span>
              <span>
                实盘账户：<strong>未接入</strong>（不可启动实盘下单）
              </span>
            </div>
          ) : (
            <div className="cw-account-bar">
              <span>
                Gate：
                <strong>
                  {activeState.account.gateName
                    ? `${activeState.account.gateName} (${activeState.account.gateAccountIdMasked ?? '—'})`
                    : '未接入'}
                </strong>
              </span>
              <span>
                Bitget：
                <strong>
                  {activeState.account.bitgetName
                    ? `${activeState.account.bitgetName} (${SOURCE_KIND_LABELS[activeState.account.bitgetSource ?? 'dedicated']} · ${activeState.account.bitgetAccountIdMasked ?? '—'})`
                    : '未接入'}
                </strong>
              </span>
              <span>
                Binance 对冲：
                <strong>
                  {activeState.account.binanceSource === 'oil' ? '复用 oil' : '独立'} ({activeState.account.binanceAccountIdMasked || '—'})
                </strong>
              </span>
              <span>
                BN 可用 / 权益：
                <strong className="cw-mono">
                  {fmtUsd(activeState.balances.binanceAvailableUsd)} / {fmtUsd(activeState.balances.binanceEquityUsd)}
                </strong>
              </span>
            </div>
          )
        ) : (
          <p className="muted">Gate + Bitget 双所并行接针 + 共享 Binance 永续同步对冲</p>
        )}
      </div>
      <div className="vl-sources">
        <span className={`vl-chip ${STATUS_DOT[statusTone]}`}>
          <i aria-hidden="true" />
          {statusText}
          {activeState ? ` · v${activeState.configRevision}` : ''}
        </span>
      </div>
    </header>

    {activeState ? (
      <nav className="vl-tabs" aria-label="CEX 接针页签">
        {TABS.map(item => (
          <a
            key={item.id}
            href={cexWickHref(item.id)}
            aria-current={tab === item.id ? 'page' : undefined}
          >
            {item.label}
          </a>
        ))}
      </nav>
    ) : null}

    {payload && 'legacyAsterNotice' in payload && payload.legacyAsterNotice?.exists && payload.legacyAsterNotice.unsettled ? (
      <Callout tone="warning">
        <strong>旧版遗留提醒（非阻塞）</strong>：检测到数据目录保留的旧 `aster-wick.sqlite` 仍有未结清记录（
        {payload.legacyAsterNotice.reasons.join('；')}）。新 CEX 接针独立使用 `cex-wick.sqlite`，互不影响。
      </Callout>
    ) : null}

    {activeState ? (
      <DomainTradeRecovery
        domain="cex-wick"
        onAcknowledged={() => {
          write.clear();
          void refreshAll();
        }}
      />
    ) : null}

    {write.message ? (
      <Callout tone={write.message.tone} action={{ label: '知道了', onClick: write.clear }}>
        {write.message.text}
      </Callout>
    ) : null}

    {pollStale ? (
      <Callout tone="warning" action={{ label: '立即重试', onClick: () => void refreshAll() }}>
        <strong>状态轮询中断（{live.error?.message ?? '网络离线'}）</strong>：当前展示的为上次轮询快照，为避免误操作已锁定常规启停与配置写入。
      </Callout>
    ) : null}

    {!payload ? (
      live.status === 'error' || live.status === 'offline'
        ? <StatePanel kind="error" title="读取 CEX 接针模块失败" detail={live.error?.message ?? '网络离线或模块未挂载'} />
        : <StatePanel kind="loading" title="加载 CEX 接针状态…" />
    ) : !activeState ? (
      <CexWickSetupPanel setup={payload.setup} onChanged={refreshStateOnly} />
    ) : (
      <>
        {tab === 'overview' ? <OverviewTab state={activeState} setup={payload.setup} write={write} refreshAll={refreshAll} onExpired={onExpired} onOpenLiveSetup={openLiveSetup} pollStale={pollStale} /> : null}
        {tab === 'universe' ? <UniverseTab state={activeState} reloadKey={universeReloadKey} onExpired={onExpired} /> : null}
        {tab === 'settings' ? <SettingsTab state={activeState} setup={payload.setup} write={write} onRefresh={refreshAll} onSetupChanged={refreshStateOnly} pollStale={pollStale} autoOpenSetup={autoOpenSetup} onConsumedAutoOpenSetup={clearAutoOpenSetup} /> : null}
        {tab === 'history' ? <HistoryTab state={activeState} reloadKey={historyReloadKey} onExpired={onExpired} /> : null}
      </>
    )}
  </div>;
}

// ---- Overview Tab ----------------------------------------------------------------------------------

function OverviewTab({
  state,
  setup,
  write,
  refreshAll,
  onExpired,
  onOpenLiveSetup,
  pollStale,
}: {
  state: WickStateView & CexWickThreadView;
  setup: CexWickSetupView;
  write: WriteHandle;
  refreshAll: () => Promise<void>;
  onExpired: () => void;
  onOpenLiveSetup: () => void;
  pollStale: boolean;
}) {
  const dialog = useDialogGuard();
  const [detailPos, setDetailPos] = useState<WickPositionRecord | null>(null);
  const opGate = canOperateWick(state);
  const liveReady = canStartLive({ observeOnly: state.observeOnly, setup });
  const isStopped = state.status === 'stopped';
  const isShadow = state.status === 'shadow';
  const isLive = state.status === 'running';
  const isPaused = state.status === 'paused';
  const isHalted = state.status === 'halted';

  const startMode = async (mode: WickMode, clearHalt = false) => {
    if (write.busyRef.current !== null) return;
    if (mode === 'live') {
      const ok = await dialog.confirm(liveStartConfirmText(state), {
        title: '确认启动 CEX 接针实盘',
        confirmLabel: '确认启动实盘',
        tone: 'danger',
      });
      if (!ok || !dialog.isAlive()) return;
    }
    void write.run(
      `start-${mode}`,
      () => submitDomainTrade<WickStateView>(
        'cex-wick',
        'start',
        requestId => writeTradeRequest('/api/cex-wick/start', {
          requestId,
          mode,
          confirmLive: mode === 'live',
          clearHalt,
          expectedRevision: state.configRevision,
          expectedSessionId: state.sessionId,
        }, { timeoutMs: 45_000 }),
        { accepts: reply => typeof reply?.status === 'string' },
      ),
      res => {
        void refreshAll();
        if (res.state === 'recovered') return confirmedDomainTrade(res.requestId);
        return mode === 'live' ? '已启动 CEX 接针实盘模式' : '已启动 CEX 接针模拟盘（真实逐笔 + 75ms 对冲校准）';
      },
    );
  };

  const pause = () => {
    if (write.busyRef.current !== null) return;
    void write.run(
      'pause',
      () => submitDomainTrade<WickStateView>(
        'cex-wick',
        'pause',
        requestId => writeTradeRequest('/api/cex-wick/pause', { requestId, expectedSessionId: state.sessionId }),
        { accepts: reply => typeof reply?.status === 'string' },
      ),
      res => {
        void refreshAll();
        return res.state === 'recovered' ? confirmedDomainTrade(res.requestId) : '已发出暂停指令：撤回空闲挂单，保留在途对冲/平仓';
      },
    );
  };

  const stop = () => {
    if (write.busyRef.current !== null) return;
    void write.run(
      'stop',
      () => submitDomainTrade<WickStateView>(
        'cex-wick',
        'stop',
        requestId => writeTradeRequest('/api/cex-wick/stop', { requestId, expectedSessionId: state.sessionId }),
        {
          accepts: reply => typeof reply?.status === 'string',
          stop: {
            target: state.sessionId,
            visible: () => state.status !== 'stopped',
            current: async () => {
              const fresh = await api<CexWickStatePayload>(STATE_PATH);
              return hasActiveWickEngine(fresh) && fresh.sessionId === state.sessionId && fresh.status !== 'stopped';
            },
            confirmFirst: true,
            confirm: original => dialog.confirm(
              scopedStopQuestion(original, '确认优雅退场并停止当前 CEX 接针会话？未平仓位将尽量以 Maker 收口后停机。'),
              { title: '确认停止 CEX 接针', confirmLabel: '确认停止', tone: 'danger' },
            ),
          },
        },
      ),
      res => {
        if (res.state === 'cancelled') return { tone: 'warning', text: '已取消停止操作' };
        void refreshAll();
        return res.state === 'recovered' ? confirmedDomainTrade(res.requestId) : '已触发优雅退场停机';
      },
    );
  };

  const emergencyCancel = async () => {
    if (write.busyRef.current !== null) return;
    const ok = await dialog.confirm(
      '紧急撤单并熔断停机！将立即撤回 Gate 与 Bitget 全部接针挂单并进入 halted 状态，请在核查两所仓位后再恢复。',
      { title: '确认急停全撤', confirmLabel: '立即急停全撤', tone: 'danger' },
    );
    if (!ok || !dialog.isAlive()) return;
    void write.run(
      'emergency',
      () => submitDomainTrade<WickStateView>(
        'cex-wick',
        'emergency-cancel',
        requestId => writeTradeRequest('/api/cex-wick/emergency-cancel', { requestId, expectedSessionId: state.sessionId }),
        { accepts: reply => typeof reply?.status === 'string' },
      ),
      res => {
        void refreshAll();
        return res.state === 'recovered' ? confirmedDomainTrade(res.requestId) : '已执行急停全撤并进入暂停/熔断状态';
      },
    );
  };

  const toggleVenue = async (venue: CatchVenueId) => {
    if (write.busyRef.current !== null) return;
    const current = state.config.venues[venue];
    const nextEnabled = !current.enabled;
    const label = CATCH_VENUE_LABELS[venue];
    if (!nextEnabled && !isStopped) {
      const ok = await dialog.confirm(
        `确认在运行中关闭「${label}」接针腿？系统将撤回 ${label} 上的新接针挂单并停止在该所开新仓，已在途持仓仍会继续对冲与平仓。`,
        { title: `关闭 ${label} 接针`, confirmLabel: '确认关闭', tone: 'danger' },
      );
      if (!ok || !dialog.isAlive()) return;
    }
    const nextConfig: WickConfig = {
      ...state.config,
      venues: {
        ...state.config.venues,
        [venue]: { ...current, enabled: nextEnabled },
      },
    };
    void write.run(
      `toggle-${venue}`,
      () => submitDomainTrade<WickStateView>(
        'cex-wick',
        'config',
        requestId => writeTradeRequest('/api/cex-wick/config', {
          requestId,
          expectedRevision: state.configRevision,
          config: nextConfig,
        }),
        { accepts: reply => typeof reply?.configRevision === 'number' },
      ),
      res => {
        void refreshAll();
        return res.state === 'recovered' ? confirmedDomainTrade(res.requestId) : `已${nextEnabled ? '开启' : '关闭'} ${label} 接针腿`;
      },
    );
  };

  const forceUnwind = async (pos: WickPositionRecord) => {
    if (write.busyRef.current !== null) return;
    const ok = await dialog.confirm(
      `确认对 ${catchVenueLabel(pos.venue)} · ${pos.symbol}（仓位 ${pos.id}）执行紧急双向市价/IOC 平仓？`,
      { title: '确认紧急强平', confirmLabel: '立即平仓', tone: 'danger' },
    );
    if (!ok || !dialog.isAlive()) return;
    void write.run(
      `unwind-${pos.id}`,
      () => submitDomainTrade<WickPositionRecord>(
        'cex-wick',
        'unwind',
        requestId => writeTradeRequest(`/api/cex-wick/positions/${encodeURIComponent(pos.id)}/unwind`, {
          requestId,
          expectedSessionId: state.sessionId,
        }),
        { accepts: reply => typeof reply?.id === 'string' },
      ),
      res => {
        void refreshAll();
        return res.state === 'recovered' ? confirmedDomainTrade(res.requestId) : `已提交 ${catchVenueLabel(pos.venue)} ${pos.symbol} 强平请求`;
      },
    );
  };

  const dismissAttention = async (pos: WickPositionRecord) => {
    if (write.busyRef.current !== null) return;
    const ok = await dialog.confirm(
      `确认已人工在 ${catchVenueLabel(pos.venue)} 与 Binance 核清 ${pos.symbol}（${pos.id}）敞口，并将其移出待核对列表？`,
      { title: '确认人工闭环', confirmLabel: '标记已核清', tone: 'danger' },
    );
    if (!ok || !dialog.isAlive()) return;
    void write.run(
      `dismiss-${pos.id}`,
      () => submitDomainTrade<WickPositionRecord>(
        'cex-wick',
        'dismiss',
        requestId => writeTradeRequest(`/api/cex-wick/positions/${encodeURIComponent(pos.id)}/dismiss`, {
          requestId,
          note: '页面人工核清关闭',
        }),
        { accepts: reply => typeof reply?.id === 'string' },
      ),
      res => {
        void refreshAll();
        return res.state === 'recovered' ? confirmedDomainTrade(res.requestId) : `已关闭待核对仓位 ${pos.symbol}`;
      },
    );
  };

  const cooldownRemaining = fmtRemaining(state.lossCooldownUntil, state.updatedAt);

  return <div className="cw-stack" data-cex-wick-overview>
    {state.observeOnly ? (
      <Callout
        tone="info"
        action={!setup.managed && setup.canManage ? { label: '接入实盘账户', onClick: onOpenLiveSetup } : undefined}
      >
        <strong>免 API 观察模式</strong>：无需配置交易所 API 密钥，可直接启动 Gate + Bitget 公开行情模拟盘、查看选币与挂单网、采集盘口与逐笔录制。启动实盘前需先接入账户凭据
        {!setup.managed && !setup.canManage ? '（请先停止当前模拟盘后再前往设置页接入）' : ''}。
      </Callout>
    ) : null}

    {state.recoveryNotice ? (
      <Callout tone={state.recoveryNotice.kind === 'blocked' ? 'warning' : 'info'}>
        <strong>重启恢复提示</strong>：{state.recoveryNotice.message}
      </Callout>
    ) : null}

    {isHalted ? (
      <Callout tone="error">
        <strong>策略已熔断停机（halted）</strong>：{state.haltReason ?? '触发风控上限或未知状态异常'}。请先核查下方待核对仓位与交易所挂单后再清零重启。
      </Callout>
    ) : null}

    {isPaused ? (
      <Callout tone="warning">
        <strong>已暂停开新单</strong>：{state.pauseReason ?? '人工暂停'}
        {cooldownRemaining ? `（冷静剩余约 ${cooldownRemaining}）` : ''}
      </Callout>
    ) : null}

    {state.wsOutageGuarded ? (
      <Callout tone="warning">
        <strong>行情或私有推流断连保护中</strong>：已撤回异常场馆的空闲挂单，连续稳定恢复后自动复挂。
      </Callout>
    ) : null}

    {state.marginGuarded ? (
      <Callout tone="warning">
        <strong>保证金保留保护中</strong>：可用保证金低于配置最低保留比例，暂停挂出新单。
      </Callout>
    ) : null}

    <section className="panel">
      <div className="section-head">
        <div>
          <h2>控制台与全局开关</h2>
          <span className="small-note cw-mono">
            会话 {state.sessionId} · 数据库代次 {state.readGeneration} · 更新 {fmtDateTime(state.updatedAt)}
          </span>
        </div>
        <div className="cw-actions">
          {(isStopped || isPaused) ? (
            <button
              type="button"
              className={state.observeOnly ? 'button primary' : 'button secondary'}
              disabled={!opGate.ok || pollStale || write.busy !== null}
              onClick={() => void startMode('shadow')}
              data-action-start-shadow
            >
              启动模拟盘
            </button>
          ) : null}
          {(isStopped || isPaused || isShadow) ? (
            <button
              type="button"
              className={state.observeOnly ? 'button secondary' : 'button primary'}
              disabled={!liveReady || !opGate.ok || pollStale || write.busy !== null}
              title={!liveReady ? '免 API 观察模式不可启动实盘，请先接入实盘账户凭据' : undefined}
              onClick={() => void startMode('live')}
              data-action-start-live
            >
              启动实盘
            </button>
          ) : null}
          {isHalted ? (
            <>
              <button
                type="button"
                className={state.observeOnly ? 'button primary' : 'button secondary'}
                disabled={pollStale || Boolean(state.thread && (!state.thread.running || !state.thread.ready || state.thread.restarting)) || write.busy !== null}
                onClick={() => void startMode('shadow', true)}
                data-action-resume-shadow
              >
                清零恢复模拟盘
              </button>
              <button
                type="button"
                className={state.observeOnly ? 'button secondary' : 'button primary'}
                disabled={!liveReady || pollStale || Boolean(state.thread && (!state.thread.running || !state.thread.ready || state.thread.restarting)) || write.busy !== null}
                title={!liveReady ? '免 API 观察模式不可启动实盘，请先接入实盘账户凭据' : undefined}
                onClick={() => void startMode('live', true)}
                data-action-resume-live
              >
                清零恢复实盘
              </button>
            </>
          ) : null}
          {(isShadow || isLive) ? (
            <button type="button" className="button secondary" disabled={pollStale || write.busy !== null} onClick={pause} data-action-pause>
              暂停接针
            </button>
          ) : null}
          {!isStopped ? (
            <>
              <button type="button" className="button secondary" disabled={pollStale || write.busy !== null} onClick={stop} data-action-stop>
                优雅停止
              </button>
              <button type="button" className="button danger" disabled={write.busy !== null} onClick={() => void emergencyCancel()} data-action-emergency>
                急停全撤
              </button>
            </>
          ) : null}
        </div>
      </div>

      <div className="panel-body cw-stack">
        {!opGate.ok && !isHalted ? <Callout tone="warning">{opGate.reason}</Callout> : null}

        <div className="cw-kpi-grid">
          <Metric
            label="今日实盘净盈亏"
            value={fmtSignedUsd(state.todayStats.live.netPnlUsd)}
            foot={`${state.todayStats.live.trades} 笔 · 胜 ${state.todayStats.live.wins} / 负 ${state.todayStats.live.losses}`}
            tone={state.todayStats.live.netPnlUsd > 0 ? 'ok' : state.todayStats.live.netPnlUsd < 0 ? 'bad' : ''}
          />
          <Metric
            label="今日模拟盘净盈亏"
            value={fmtSignedUsd(state.todayStats.shadow.netPnlUsd)}
            foot={`${state.todayStats.shadow.trades} 笔 · ${state.config.shadowHedgeDelayMs}ms + ${state.config.shadowHedgeSlipBps}bps 校准`}
            tone={state.todayStats.shadow.netPnlUsd > 0 ? 'ok' : state.todayStats.shadow.netPnlUsd < 0 ? 'bad' : ''}
          />
          <Metric
            label="在途挂单 / 持仓"
            value={`${state.activeQuotes.length} 档 / ${state.positions.length} 仓`}
            foot={state.attentionPositions.length > 0 ? `待人工核对：${state.attentionPositions.length} 笔` : '待人工核对：0 笔'}
            accent={state.attentionPositions.length > 0}
            tone={state.attentionPositions.length > 0 ? 'bad' : ''}
          />
          <Metric
            label="全局占用保证金 / 录制"
            value={fmtUsd(state.marginBudget.occupiedQuoteMarginUsd + state.marginBudget.positionMarginUsd)}
            foot={
              state.recording.enabled
                ? `录制 ${state.recording.written.events} 事件 · ${state.recording.written.trades} 成交`
                : '行情录制已关闭'
            }
          />
        </div>
      </div>
    </section>

    <div className="cw-venue-grid">
      {VENUE_IDS.map(venueId => (
        <VenueStatusCard
          key={venueId}
          venueState={state.venues[venueId]}
          venueError={state.universe.venueErrors?.[venueId] ?? null}
          mode={state.mode}
          status={state.status}
          busy={pollStale || write.busy !== null}
          onToggle={() => void toggleVenue(venueId)}
          onOpenLiveSetup={onOpenLiveSetup}
        />
      ))}
    </div>

    {state.attentionPositions.length > 0 ? (
      <section className="panel" data-cex-wick-attention>
        <div className="section-head">
          <h2>待人工核对仓位（{state.attentionPositions.length}）</h2>
          <span className="small-note">存在单边对冲超时、部分残余或未知回执，请核查交易所持仓</span>
        </div>
        <div className="table-wrap">
          <table className="data cw-table">
            <thead>
              <tr>
                <th>场所</th>
                <th>合约</th>
                <th>模式 / 方向</th>
                <th>接针量 / 均价</th>
                <th>对冲量 / 均价</th>
                <th>残余量</th>
                <th>异常原因</th>
                <th>操作</th>
              </tr>
            </thead>
            <tbody>
              {state.attentionPositions.map(pos => (
                <tr key={pos.id} className="cw-row-attention">
                  <td><Badge tone="info">{catchVenueLabel(pos.venue)}</Badge></td>
                  <td className="cw-mono"><strong>{pos.symbol}</strong></td>
                  <td>{pos.mode === 'live' ? '实盘' : '模拟'} · {DIRECTION_LABELS[pos.direction]}</td>
                  <td className="cw-mono">{pos.catchQty} @ {pos.catchAvgPrice}</td>
                  <td className="cw-mono">{pos.binanceQty} @ {pos.binanceAvgPrice ?? '—'}</td>
                  <td className="cw-mono cw-neg">{pos.residualQty}</td>
                  <td><p className="cw-reason">{pos.attentionReason ?? '请核实两所订单'}</p></td>
                  <td>
                    <div className="cw-actions">
                      <button type="button" className="button danger" disabled={write.busy !== null} onClick={() => void forceUnwind(pos)}>
                        紧急强平
                      </button>
                      <button type="button" className="button secondary" disabled={write.busy !== null} onClick={() => void dismissAttention(pos)}>
                        标记核清
                      </button>
                      <button type="button" className="button secondary" onClick={() => setDetailPos(pos)}>
                        明细
                      </button>
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>
    ) : null}

    <section className="panel" data-cex-wick-positions>
      <div className="section-head">
        <h2>在途持仓（{state.positions.length}）</h2>
        <span className="small-note">Binance L1/公共馈送：{state.health.binanceFeed.connected ? `已连接 · ${fmtAge(state.health.binanceFeed.lastMessageAgeMs)}` : '重连中'}</span>
      </div>
      {state.positions.length === 0 ? (
        <TableEmpty>当前无在途接针持仓</TableEmpty>
      ) : <div className="table-wrap">
        <table className="data cw-table">
          <thead>
            <tr>
              <th>场所</th>
              <th>合约</th>
              <th>模式</th>
              <th>方向</th>
              <th>状态</th>
              <th>接针均价 × 数量</th>
              <th>Binance 均价 × 数量</th>
              <th>入场价差</th>
              <th>净盈亏预估 / 开仓时间</th>
              <th>操作</th>
            </tr>
          </thead>
          <tbody>
            {state.positions.map(pos => (
              <tr key={pos.id}>
                <td><Badge tone="info">{catchVenueLabel(pos.venue)}</Badge></td>
                <td className="cw-mono"><strong>{pos.symbol}</strong></td>
                <td>{pos.mode === 'live' ? '实盘' : '模拟'}</td>
                <td>{DIRECTION_LABELS[pos.direction]}</td>
                <td>
                  <Badge tone={BADGE_MAP[POSITION_STATUS_TONES[pos.status]]}>
                    {POSITION_STATUS_LABELS[pos.status]}
                  </Badge>
                </td>
                <td className="cw-mono">{pos.catchAvgPrice} × {pos.catchQty}</td>
                <td className="cw-mono">{pos.binanceAvgPrice ?? '—'} × {pos.binanceQty}</td>
                <td className="cw-mono">{fmtBps(pos.entrySpreadBps)}</td>
                <td className="cw-mono">{pos.netPnlUsd ? fmtSignedUsd(pos.netPnlUsd) : fmtDateTime(pos.openedAt)}</td>
                <td>
                  <div className="cw-actions">
                    {pos.status !== 'closed' ? (
                      <button type="button" className="button secondary" disabled={write.busy !== null} onClick={() => void forceUnwind(pos)}>
                        手动平仓
                      </button>
                    ) : null}
                    <button type="button" className="button secondary" onClick={() => setDetailPos(pos)}>
                      明细
                    </button>
                  </div>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>}
    </section>

    <section className="panel" data-cex-wick-quotes>
      <div className="section-head">
        <h2>活跃远档挂单网（{state.activeQuotes.length}）</h2>
        <span className="small-note">Binance 锚定动态偏移 · PostOnly / GTX</span>
      </div>
      {state.activeQuotes.length === 0 ? (
        <TableEmpty>暂无挂单</TableEmpty>
      ) : <div className="table-wrap">
        <table className="data cw-table">
          <thead>
            <tr>
              <th>场所</th>
              <th>合约</th>
              <th>方向</th>
              <th>挂单价格</th>
              <th>数量</th>
              <th>目标偏离</th>
              <th>当前偏离</th>
              <th>状态</th>
            </tr>
          </thead>
          <tbody>
            {state.activeQuotes.map((slot: QuoteSlotSummary) => (
              <tr key={`${slot.venue}:${slot.symbol}:${slot.side}:${slot.tier}`}>
                <td><Badge tone="info">{catchVenueLabel(slot.venue)}</Badge></td>
                <td className="cw-mono"><strong>{slot.symbol}</strong></td>
                <td>{slot.side === 'buy' ? '挂买单（接跌针）' : '挂卖单（接涨针）'}</td>
                <td className="cw-mono">{slot.price ?? '—'}</td>
                <td className="cw-mono">{slot.qty ?? '—'}</td>
                <td className="cw-mono">{fmtBps(slot.targetBps)}</td>
                <td className="cw-mono">{fmtBps(slot.liveDistanceBps)}</td>
                <td><Badge>{slot.status}</Badge></td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>}
    </section>

    {detailPos ? (
      <PositionOrdersPanel key={detailPos.id} position={detailPos} onClose={() => setDetailPos(null)} onExpired={onExpired} />
    ) : null}
  </div>;
}

function VenueStatusCard({
  venueState,
  venueError,
  mode,
  status,
  busy,
  onToggle,
  onOpenLiveSetup,
}: {
  venueState: VenueStateView;
  venueError?: string | null;
  mode: WickMode;
  status: WickEngineStatus;
  busy: boolean;
  onToggle: () => void;
  onOpenLiveSetup: () => void;
}) {
  const tone = venueHealthTone(venueState, mode, status, venueError);
  const label = CATCH_VENUE_LABELS[venueState.venue];
  const observeVenue = venueState.liveReady === false;
  const pubStatusText = !venueState.enabled
    ? '已开关关闭'
    : venueState.publicFeedHealth.connected
      ? `公有 连 (${fmtAge(venueState.publicFeedHealth.lastMessageAgeMs)})`
      : venueError && status !== 'stopped'
        ? '未订阅（选币异常）'
        : venueState.publicFeedHealth.subscribedCount === 0 && status !== 'stopped'
          ? '未订阅（无候选标的）'
          : '公有 断';
  return <section className="panel" data-venue-card={venueState.venue}>
    <div className="section-head">
      <div className="cw-venue-title">
        <h2>{label} 接针腿</h2>
        <Badge tone={BADGE_MAP[tone]}>{venueHealthLabel(venueState, mode, status, venueError)}</Badge>
        {venueState.configured ? (
          <span className="small-note cw-mono">
            {observeVenue
              ? '公开观察 · 免 API'
              : `${venueState.accountName ?? label} · ${SOURCE_KIND_LABELS[venueState.source ?? 'dedicated']}`}
          </span>
        ) : null}
      </div>
      {venueState.configured ? (
        <button
          type="button"
          className={venueState.enabled ? 'button secondary' : 'button primary'}
          disabled={busy}
          onClick={onToggle}
          data-venue-toggle={venueState.venue}
        >
          {venueState.enabled ? `关闭 ${label}` : `开启 ${label}`}
        </button>
      ) : null}
    </div>
    <div className="panel-body">
      {!venueState.configured ? (
        <p className="muted">
          尚未接入 {label} 账户，如需使用请前往
          {' '}<a className="cw-link" href={cexWickHref('settings')} onClick={e => { e.preventDefault(); onOpenLiveSetup(); }}>参数与风控 → 更换账户</a>{' '}
          补配。
        </p>
      ) : (
        <>
          {venueError && venueState.enabled && status !== 'stopped' ? (
            <Callout tone="warning">
              <strong>{label} 选币异常</strong>：{venueError}
            </Callout>
          ) : null}
          <div className="cw-venue-metrics">
            <div className="cw-kv">
              <span>可用余额 / 权益保证金</span>
              <strong className="cw-mono">
                {observeVenue
                  ? '免 API 观察模式'
                  : `${fmtUsd(venueState.availableUsd)} / ${fmtUsd(venueState.marginUsd)}${venueState.freeRatio !== null ? ` (${fmtPct(venueState.freeRatio * 100, 1)})` : ''}`}
              </strong>
            </div>
            <div className="cw-kv">
              <span>活跃挂单 / 在途持仓</span>
              <strong className="cw-mono">
                {venueState.activeOrders} 单 ({fmtUsd(venueState.activeOrderNotionalUsd, 0)}) / {venueState.openPositions} 仓
              </strong>
            </div>
            <div className="cw-kv">
              <span>今日净盈亏（当前模式）</span>
              <strong className={`cw-mono ${venueState.dailyStats.netPnlUsd > 0 ? 'cw-pos' : venueState.dailyStats.netPnlUsd < 0 ? 'cw-neg' : ''}`}>
                {fmtSignedUsd(venueState.dailyStats.netPnlUsd)} · {venueState.dailyStats.trades} 笔
              </strong>
            </div>
            <div className="cw-kv">
              <span>{observeVenue || mode === 'shadow' ? 'WS 公开行情' : 'WS 行情 / 私有推流'}</span>
              <strong className="cw-mono">
                {pubStatusText}
                {observeVenue
                  ? '（免 API）'
                  : mode === 'shadow'
                    ? '（模拟盘无需私有流）'
                    : ` · 私有 ${venueState.privateStreamHealth.connected ? '连' : '断'}`}
              </strong>
            </div>
            <div className="cw-kv">
              <span>保证金预算占用</span>
              <strong className="cw-mono">
                挂单 {fmtUsd(venueState.budgetSummary.occupiedQuoteMarginUsd, 0)} / 持仓 {fmtUsd(venueState.budgetSummary.positionMarginUsd, 0)}
                {venueState.budgetSummary.skippedSymbols > 0 ? ` · 跳过 ${venueState.budgetSummary.skippedSymbols}` : ''}
              </strong>
            </div>
            <div className="cw-kv">
              <span>断连 / 低保证金计数</span>
              <strong className="cw-mono">
                断连 {venueState.publicFeedHealth.outageCount} 次 · 降档杠杆 {venueState.budgetSummary.degradedLeverageSymbols} 币
              </strong>
            </div>
          </div>
        </>
      )}
    </div>
  </section>;
}

// ---- Universe Tab ----------------------------------------------------------------------------------

function UniverseTab({
  state,
  reloadKey,
  onExpired,
}: {
  state: WickStateView;
  reloadKey: number;
  onExpired: () => void;
}) {
  const [venueFilter, setVenueFilter] = useState<CatchVenueId | 'all'>('all');
  const [query, setQuery] = useState('');
  const [excludedOpen, setExcludedOpen] = useState(false);
  const [excludedShowAll, setExcludedShowAll] = useState(false);
  const res = useLiveResource<UniverseSnapshot>(UNIVERSE_PATH, { intervalMs: 10_000, timeoutMs: 10_000, onExpired });
  const refreshUniverse = res.refresh;
  const prevReloadKeyRef = useRef(reloadKey);

  useEffect(() => {
    if (reloadKey !== prevReloadKeyRef.current) {
      prevReloadKeyRef.current = reloadKey;
      void refreshUniverse();
    }
  }, [reloadKey, refreshUniverse]);

  const data = res.data;
  const activeRows = useMemo(
    () => (data ? filterUniverseEntries(data.active, venueFilter, query) : []),
    [data, venueFilter, query],
  );
  const excludedRows = useMemo(() => {
    if (!data) return [];
    const q = query.trim().toUpperCase();
    return data.excluded.filter(item => {
      if (venueFilter !== 'all' && item.venue !== 'shared' && item.venue !== venueFilter) return false;
      if (!q) return true;
      return item.symbol.includes(q) || item.reason.toUpperCase().includes(q);
    });
  }, [data, venueFilter, query]);

  return <div className="cw-stack" data-cex-wick-universe>
    {!data ? (
      res.status === 'error' || res.status === 'offline'
        ? <StatePanel kind="error" title="读取选币池失败" detail={res.error?.message} />
        : <StatePanel kind="loading" title="加载双所选币池…" />
    ) : (
      <>
        {data.error ? <Callout tone="warning">最近一轮选币刷新异常：{data.error}</Callout> : null}
        {data.venueErrors?.gate ? <Callout tone="warning">Gate 选币出错：{data.venueErrors.gate}</Callout> : null}
        {data.venueErrors?.bitget ? <Callout tone="warning">Bitget 选币出错：{data.venueErrors.bitget}</Callout> : null}

        {data.l205BlockedSymbols.length > 0 ? (
          <Callout tone="info">
            <strong>L205 同账户防撞已隔离 {data.l205BlockedSymbols.length} 个合约</strong>：
            <span className="cw-mono">{data.l205BlockedSymbols.join(', ')}</span>
          </Callout>
        ) : null}

        <section className="panel">
          <div className="section-head">
            <div>
              <h2>双所入选标的池（{activeRows.length} / {data.active.length}）</h2>
              <span className="small-note cw-mono">
                上次扫描 {fmtDateTime(data.scannedAt)} · Gate {state.universe.byVenueCount.gate} / Bitget {state.universe.byVenueCount.bitget}
              </span>
            </div>
            <div className="cw-toolbar">
              <div className="cw-seg" role="group" aria-label="按接针交易所筛选">
                {(['all', 'gate', 'bitget'] as const).map(v => (
                  <button
                    key={v}
                    type="button"
                    className={`table-toggle${venueFilter === v ? ' active' : ''}`}
                    aria-pressed={venueFilter === v}
                    onClick={() => setVenueFilter(v)}
                  >
                    {v === 'all' ? '全部所' : CATCH_VENUE_LABELS[v]}
                  </button>
                ))}
              </div>
              <input
                type="search"
                className="cw-input cw-search"
                placeholder="筛选币种（如 WIF）"
                value={query}
                onChange={e => setQuery(e.target.value)}
                data-universe-search
              />
              <button type="button" className="button secondary" onClick={() => void res.refresh()}>
                刷新
              </button>
            </div>
          </div>

          {activeRows.length === 0 ? (
            <TableEmpty>当前筛选条件下无候选标的</TableEmpty>
          ) : <div className="table-wrap">
            <table className="data cw-table">
              <thead>
                <tr>
                  <th>场所</th>
                  <th>合约</th>
                  <th>档位</th>
                  <th>评分</th>
                  <th>接针 24h 额</th>
                  <th>±50bps 深度(接/BN)</th>
                  <th>实时基差</th>
                  <th>资金费率(接/BN)</th>
                  <th>杠杆 / 预算状态</th>
                </tr>
              </thead>
              <tbody>
                {activeRows.map(item => (
                  <tr key={item.venueKey}>
                    <td><Badge tone="info">{catchVenueLabel(item.venue)}</Badge></td>
                    <td className="cw-mono"><strong>{item.symbol}</strong></td>
                    <td><Badge tone={item.tier === 'A' ? 'ok' : item.tier === 'B' ? 'info' : 'warn'}>{item.tier}</Badge></td>
                    <td className="cw-mono">{item.score.toFixed(1)}</td>
                    <td className="cw-mono">{fmtUsd(item.catchVol24hUsd, 0)}</td>
                    <td className="cw-mono">{fmtUsd(item.catchDepth50BpsUsd, 0)} / {fmtUsd(item.binanceDepth50BpsUsd, 0)}</td>
                    <td className="cw-mono">
                      {fmtBps(item.liveBasisBps)}
                      {item.basisPaused ? ' ⚠基差暂停' : ''}
                    </td>
                    <td className="cw-mono">
                      {fmtPct(item.catchFundingRatePct, 3)} / {fmtPct(item.binanceFundingRatePct, 3)}
                      {item.fundingPaused ? ' ⚠费率冻结' : ''}
                    </td>
                    <td>
                      <span className="cw-mono">
                        {item.effectiveLeverage ? `${item.effectiveLeverage}x` : '—'}
                        {item.leverageDegraded ? ' (降档)' : ''}
                      </span>{' '}
                      <Badge tone={item.budgetState === 'quoting' ? 'ok' : item.budgetState === 'budget_skipped' ? 'bad' : 'warn'}>
                        {item.budgetState ? BUDGET_STATE_LABELS[item.budgetState] : '—'}
                      </Badge>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>}
        </section>

        <section className="panel">
          <details className="cw-disclosure" onToggle={e => setExcludedOpen(e.currentTarget.open)}>
            <summary className="section-head">
              <span>已排除合约清单（{excludedRows.length}）</span>
              <span className="cw-disclosure-cue">点击展开查看过滤明细</span>
            </summary>
            {excludedOpen ? (excludedRows.length === 0 ? (
              <TableEmpty>无排除记录</TableEmpty>
            ) : <>
              <div className="table-wrap">
                <table className="data cw-table">
                  <thead>
                    <tr>
                      <th>场所</th>
                      <th>合约</th>
                      <th>分类</th>
                      <th>排除原因</th>
                    </tr>
                  </thead>
                  <tbody>
                    {(excludedShowAll ? excludedRows : excludedRows.slice(0, 100)).map((item, idx) => (
                      <tr key={`${item.venue}:${item.symbol}:${idx}`}>
                        <td>{item.venue === 'shared' ? '共享' : catchVenueLabel(item.venue)}</td>
                        <td className="cw-mono">{item.symbol}</td>
                        <td><Badge>{item.category}</Badge></td>
                        <td>{item.reason}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
              {excludedRows.length > 100 && (
                <div className="cw-toolbar">
                  <button type="button" className="button secondary" onClick={() => setExcludedShowAll(v => !v)}>
                    {excludedShowAll ? '仅看前 100 条' : `显示全部 ${excludedRows.length} 条`}
                  </button>
                </div>
              )}
            </>) : null}
          </details>
        </section>
      </>
    )}
  </div>;
}

// ---- Settings Tab ----------------------------------------------------------------------------------

function SettingsTab({
  state,
  setup,
  write,
  onRefresh,
  onSetupChanged,
  pollStale,
  autoOpenSetup,
  onConsumedAutoOpenSetup,
}: {
  state: WickStateView;
  setup: CexWickSetupView;
  write: WriteHandle;
  onRefresh: () => Promise<void>;
  onSetupChanged: () => Promise<void>;
  pollStale: boolean;
  autoOpenSetup: boolean;
  onConsumedAutoOpenSetup: () => void;
}) {
  const [draft, setDraft] = useState<WickConfigDraft>(() => draftFromConfig(state.config));
  const [dirty, setDirty] = useState(false);
  const [serverUpdatedWhileDirty, setServerUpdatedWhileDirty] = useState(false);
  const baseRevisionRef = useRef(state.configRevision);

  useEffect(() => {
    if (!dirty) {
      setDraft(draftFromConfig(state.config));
      baseRevisionRef.current = state.configRevision;
      setServerUpdatedWhileDirty(false);
    } else if (state.configRevision !== baseRevisionRef.current) {
      setServerUpdatedWhileDirty(true);
    }
  }, [dirty, state.config, state.configRevision]);

  const patchShared = <K extends keyof WickConfigDraft>(key: K, value: WickConfigDraft[K]) => {
    setDirty(true);
    setDraft(prev => ({ ...prev, [key]: value }));
  };

  const patchVenue = <K extends keyof WickVenueDraft>(venue: CatchVenueId, key: K, value: WickVenueDraft[K]) => {
    setDirty(true);
    setDraft(prev => ({
      ...prev,
      venues: {
        ...prev.venues,
        [venue]: { ...prev.venues[venue], [key]: value },
      },
    }));
  };

  const reloadServerDraft = () => {
    setDraft(draftFromConfig(state.config));
    baseRevisionRef.current = state.configRevision;
    setDirty(false);
    setServerUpdatedWhileDirty(false);
  };

  const validation = useMemo(() => validateDraft(draft), [draft]);

  const handleSave = (event: React.FormEvent) => {
    event.preventDefault();
    if (!validation.ok || pollStale || write.busyRef.current !== null) return;
    const expectedRev = baseRevisionRef.current;
    void write.run(
      'save-config',
      async () => {
        const res = await submitDomainTrade<WickStateView>(
          'cex-wick',
          'config',
          requestId => writeTradeRequest('/api/cex-wick/config', {
            requestId,
            expectedRevision: expectedRev,
            config: validation.config,
          }),
          { accepts: reply => typeof reply?.configRevision === 'number' },
        );
        try { await onRefresh(); } catch { /* ignore refresh failure after save */ }
        return res;
      },
      res => {
        if (res.state === 'cancelled') return { tone: 'warning', text: '已取消保存参数' };
        if (res.state === 'submitted') {
          setDraft(draftFromConfig(res.value.config));
          baseRevisionRef.current = res.value.configRevision;
        }
        setDirty(false);
        setServerUpdatedWhileDirty(false);
        return res.state === 'recovered' ? confirmedDomainTrade(res.requestId) : '策略与双所参数已保存生效';
      },
    );
  };

  return <div className="cw-stack" data-cex-wick-settings>
    <section className="panel">
      <div className="section-head">
        <div>
          <h2>策略、场馆与风控参数</h2>
          <span className="small-note cw-mono">当前参数版本 v{state.configRevision} · 全局字段 + Gate / Bitget 分馆参数</span>
        </div>
        <div className="cw-actions">
          {dirty ? (
            <button type="button" className="button secondary" onClick={reloadServerDraft}>
              还原未保存修改
            </button>
          ) : null}
        </div>
      </div>
      <div className="panel-body">
        <form className="cw-form-sections" data-cex-wick-config-form onSubmit={handleSave}>
          {serverUpdatedWhileDirty ? (
            <Callout
              tone="warning"
              action={{ label: '载入最新配置', onClick: reloadServerDraft }}
            >
              后台参数版本已更新（当前 v{state.configRevision}），您有未保存的本地编辑草稿；点击“载入最新配置”可放弃当前编辑并同步。
            </Callout>
          ) : null}

          {!validation.ok ? (
            <Callout tone="error">
              <strong>参数校验未通过</strong>：{validation.error}
            </Callout>
          ) : null}

          {VENUE_IDS.map(venueId => (
            <VenueConfigFieldset
              key={venueId}
              venue={venueId}
              draft={draft.venues[venueId]}
              onChange={(key, val) => patchVenue(venueId, key, val)}
            />
          ))}

          <fieldset className="cw-fieldset">
            <legend>选币、价差基差与动量撤单保护（共享）</legend>
            <div className="cw-grid">
              <FieldInput label="扫描间隔（秒）" value={draft.scanIntervalSec} onChange={v => patchShared('scanIntervalSec', v)} />
              <FieldInput label="Binance 最小 24h 额（USD）" value={draft.minBinanceVol24hUsd} onChange={v => patchShared('minBinanceVol24hUsd', v)} />
              <FieldInput label="最大开盘价差偏离（%）" value={draft.maxPriceDivergencePct} onChange={v => patchShared('maxPriceDivergencePct', v)} />
              <FieldInput label="实时基差暂停阈值（bps）" value={draft.maxLiveBasisBps} onChange={v => patchShared('maxLiveBasisBps', v)} />
              <FieldInput label="最大资金费率绝对值（%）" value={draft.maxAbsFundingRatePct} onChange={v => patchShared('maxAbsFundingRatePct', v)} />
              <FieldInput label="结算前停挂窗口（分）" value={draft.fundingFreezeMin} onChange={v => patchShared('fundingFreezeMin', v)} />
              <FieldInput label="逆向逼近撤单阈值（bps）" value={draft.shrinkTriggerBps} onChange={v => patchShared('shrinkTriggerBps', v)} />
              <FieldInput label="正向扩张重挂阈值（bps）" value={draft.expandTriggerBps} onChange={v => patchShared('expandTriggerBps', v)} />
              <FieldInput label="最小挂单驻留（ms）" value={draft.minRestMs} onChange={v => patchShared('minRestMs', v)} />
              <FieldInput label="每分钟改撤上限" value={draft.maxRestRefreshPerMin} onChange={v => patchShared('maxRestRefreshPerMin', v)} />
              <FieldInput label="1 秒急波保护（bps）" value={draft.momentum1sBps} onChange={v => patchShared('momentum1sBps', v)} />
              <FieldInput label="5 秒急波保护（bps）" value={draft.momentum5sBps} onChange={v => patchShared('momentum5sBps', v)} />
              <FieldInput label="动量冷却（秒）" value={draft.momentumCooldownSec} onChange={v => patchShared('momentumCooldownSec', v)} />
              <FieldInput label="BTC 1m 急波阈值（bps）" value={draft.btc1mCrashBps} onChange={v => patchShared('btc1mCrashBps', v)} />
              <FieldInput label="BTC 急波额外加宽（bps）" value={draft.btcCrashExtraBps} onChange={v => patchShared('btcCrashExtraBps', v)} />
              <FieldInput label="Binance 盘口有效期（ms）" value={draft.bookFreshnessMs} onChange={v => patchShared('bookFreshnessMs', v)} />
              <FieldInput label="币种盘口超期兜底（ms）" value={draft.symbolBookFreshnessMs} onChange={v => patchShared('symbolBookFreshnessMs', v)} />
              <label className="cw-check">
                <input type="checkbox" checked={draft.excludeTopCaps} onChange={e => patchShared('excludeTopCaps', e.target.checked)} />
                <span>排除高流动性主流大盘币（BTC/ETH/SOL 等）</span>
              </label>
              <label className="cw-check">
                <input type="checkbox" checked={draft.allowMultiplier} onChange={e => patchShared('allowMultiplier', e.target.checked)} />
                <span>允许识别 1000PEPE 等倍率前缀映射</span>
              </label>
            </div>
          </fieldset>

          <fieldset className="cw-fieldset">
            <legend>Binance 对冲、Day-1 模拟校准、平仓与全局风控</legend>
            <div className="cw-grid">
              <FieldInput label="一轮 IOC 滑点保护（bps）" value={draft.hedgeSlip1Bps} onChange={v => patchShared('hedgeSlip1Bps', v)} />
              <FieldInput label="二轮 IOC 滑点保护（bps）" value={draft.hedgeSlip2Bps} onChange={v => patchShared('hedgeSlip2Bps', v)} />
              <FieldInput label="对冲最大允许点差（bps）" value={draft.hedgeMaxSpreadBps} onChange={v => patchShared('hedgeMaxSpreadBps', v)} />
              <FieldInput label="模拟对冲网络延时（ms）" value={draft.shadowHedgeDelayMs} onChange={v => patchShared('shadowHedgeDelayMs', v)} />
              <FieldInput label="模拟对冲额外滑点（bps）" value={draft.shadowHedgeSlipBps} onChange={v => patchShared('shadowHedgeSlipBps', v)} />
              <label className="cw-field">
                <span>平仓方式</span>
                <select
                  className="cw-input"
                  value={draft.unwindMode}
                  onChange={e => patchShared('unwindMode', e.target.value as WickConfig['unwindMode'])}
                >
                  <option value="maker_first">Maker 挂单优先 + 超时转双向 IOC（推荐）</option>
                  <option value="bilateral_ioc">立即双向 IOC 收口</option>
                </select>
              </label>
              <FieldInput label="回归目标价差（bps）" value={draft.exitTargetBps} onChange={v => patchShared('exitTargetBps', v)} />
              <FieldInput label="最小收口捕捉比例（0.2–1）" value={draft.exitCaptureRatio} onChange={v => patchShared('exitCaptureRatio', v)} />
              <FieldInput label="最长持仓时间（分）" value={draft.maxHoldMinutes} onChange={v => patchShared('maxHoldMinutes', v)} />
              <FieldInput label="Maker 平仓超时（秒）" value={draft.makerUnwindTimeoutSec} onChange={v => patchShared('makerUnwindTimeoutSec', v)} />
              <FieldInput label="结算前强平退出（分）" value={draft.preFundingCloseMin} onChange={v => patchShared('preFundingCloseMin', v)} />
              <FieldInput label="全局双所合计持仓上限（USD）" value={draft.maxTotalNotionalUsd} onChange={v => patchShared('maxTotalNotionalUsd', v)} />
              <FieldInput label="全局同时活跃币种上限（挂单+持仓）" value={draft.maxActiveSymbols} onChange={v => patchShared('maxActiveSymbols', v)} />
              <FieldInput label="单日最大亏损熔断（USD）" value={draft.dailyLossLimitUsd} onChange={v => patchShared('dailyLossLimitUsd', v)} />
              <FieldInput label="连续亏损冷静阈值（笔）" value={draft.maxConsecutiveLosses} onChange={v => patchShared('maxConsecutiveLosses', v)} />
              <FieldInput label="连亏冷静时长（分）" value={draft.lossPauseMinutes} onChange={v => patchShared('lossPauseMinutes', v)} />
              <FieldInput label="单边裸露限额（USD）" value={draft.maxNakedExposureUsd} onChange={v => patchShared('maxNakedExposureUsd', v)} />
              <FieldInput label="单边裸露转人工超时（秒）" value={draft.maxNakedDurationSec} onChange={v => patchShared('maxNakedDurationSec', v)} />
              <FieldInput label="录制保留天数（1–30）" value={draft.shadowRecordingRetentionDays} onChange={v => patchShared('shadowRecordingRetentionDays', v)} />
              <label className="cw-check">
                <input type="checkbox" checked={draft.hedgeMarketFallback} onChange={e => patchShared('hedgeMarketFallback', e.target.checked)} />
                <span>IOC 失败允许市价兜底对冲</span>
              </label>
              <label className="cw-check">
                <input type="checkbox" checked={draft.shadowRecordingEnabled} onChange={e => patchShared('shadowRecordingEnabled', e.target.checked)} />
                <span>开启模拟盘实况行情/事件录制</span>
              </label>
            </div>
            <div className="cw-grid cw-grid-2">
              <FieldInput label="强制白名单（逗号分隔，如 WIF, BONK）" value={draft.allowlistText} onChange={v => patchShared('allowlistText', v)} />
              <FieldInput label="手动黑名单（逗号分隔）" value={draft.denylistText} onChange={v => patchShared('denylistText', v)} />
            </div>
          </fieldset>

          <div className="cw-actions">
            <button
              type="submit"
              className="button primary"
              disabled={!validation.ok || pollStale || write.busy !== null}
              data-save-config
            >
              {write.busy === 'save-config' ? '保存中…' : '保存并应用策略参数'}
            </button>
          </div>
        </form>
      </div>
    </section>

    <AccountCredentialsCard
      setup={setup}
      write={write}
      onChanged={onSetupChanged}
      defaultOpen={autoOpenSetup}
      onConsumedDefaultOpen={onConsumedAutoOpenSetup}
    />
  </div>;
}

type CexWickPageProps = { setup: Parameters<typeof AccountCredentialsCard>[0]['setup'] };

function VenueConfigFieldset({
  venue,
  draft,
  onChange,
}: {
  venue: CatchVenueId;
  draft: WickVenueDraft;
  onChange: <K extends keyof WickVenueDraft>(key: K, value: WickVenueDraft[K]) => void;
}) {
  const title = CATCH_VENUE_LABELS[venue];
  return <fieldset className="cw-fieldset" data-venue-config={venue}>
    <legend>{title} 场馆参数与三档梯度</legend>
    <div className="cw-grid">
      <label className="cw-check">
        <input
          type="checkbox"
          checked={draft.enabled}
          onChange={e => onChange('enabled', e.target.checked)}
          data-config-venue-enabled={venue}
        />
        <span>启用 {title} 接针挂单</span>
      </label>
      <FieldInput label={`${title} 最多选币数`} value={draft.maxSymbols} onChange={v => onChange('maxSymbols', v)} />
      <FieldInput label={`${title} 最小 24h 成交额（USD）`} value={draft.minVol24hUsd} onChange={v => onChange('minVol24hUsd', v)} />
      <FieldInput label={`${title} 最小 ±50bps 深度`} value={draft.minDepth50BpsUsd} onChange={v => onChange('minDepth50BpsUsd', v)} />
      <FieldInput label={`${title} 最大盘口点差（bps）`} value={draft.maxSpreadBps} onChange={v => onChange('maxSpreadBps', v)} />
      <FieldInput label={`${title} 最小 24h 成交笔数`} value={draft.minTrades24h} onChange={v => onChange('minTrades24h', v)} />
      <FieldInput label={`${title} 杠杆（1–20x）`} value={draft.leverage} onChange={v => onChange('leverage', v)} />
      <FieldInput label={`${title} 场所持仓上限（USD）`} value={draft.maxTotalNotionalUsd} onChange={v => onChange('maxTotalNotionalUsd', v)} />
      <FieldInput label={`${title} 同时活跃币种上限（挂单+持仓）`} value={draft.maxActiveSymbols} onChange={v => onChange('maxActiveSymbols', v)} />
      <FieldInput label={`${title} 最低可用保证金比`} value={draft.minFreeMarginRatio} onChange={v => onChange('minFreeMarginRatio', v)} />
      <FieldInput label={`${title} Maker 费率（%，如 0.02）`} value={draft.makerFeeRatePct} onChange={v => onChange('makerFeeRatePct', v)} />
      <FieldInput label={`${title} Taker 费率（%，如 0.05）`} value={draft.takerFeeRatePct} onChange={v => onChange('takerFeeRatePct', v)} />
      <FieldInput label={`${title} A 档最低 50bps 深度`} value={draft.tierAMinDepth50BpsUsd} onChange={v => onChange('tierAMinDepth50BpsUsd', v)} />
      <FieldInput label={`${title} A 档 5k 最大滑点（bps）`} value={draft.tierAMaxSlip5kBps} onChange={v => onChange('tierAMaxSlip5kBps', v)} />
      <FieldInput label={`${title} A 档偏离（bps）`} value={draft.tierABps} onChange={v => onChange('tierABps', v)} />
      <FieldInput label={`${title} A 档单笔额（USD）`} value={draft.tierANotionalUsd} onChange={v => onChange('tierANotionalUsd', v)} />
      <FieldInput label={`${title} A 档单币侧上限`} value={draft.tierAMaxSymbolSideUsd} onChange={v => onChange('tierAMaxSymbolSideUsd', v)} />
      <FieldInput label={`${title} B 档最低 50bps 深度`} value={draft.tierBMinDepth50BpsUsd} onChange={v => onChange('tierBMinDepth50BpsUsd', v)} />
      <FieldInput label={`${title} B 档 2k 最大滑点（bps）`} value={draft.tierBMaxSlip2kBps} onChange={v => onChange('tierBMaxSlip2kBps', v)} />
      <FieldInput label={`${title} B 档偏离（bps）`} value={draft.tierBBps} onChange={v => onChange('tierBBps', v)} />
      <FieldInput label={`${title} B 档单笔额（USD）`} value={draft.tierBNotionalUsd} onChange={v => onChange('tierBNotionalUsd', v)} />
      <FieldInput label={`${title} B 档单币侧上限`} value={draft.tierBMaxSymbolSideUsd} onChange={v => onChange('tierBMaxSymbolSideUsd', v)} />
      <FieldInput label={`${title} C 档最低 50bps 深度`} value={draft.tierCMinDepth50BpsUsd} onChange={v => onChange('tierCMinDepth50BpsUsd', v)} />
      <FieldInput label={`${title} C 档 500u 最大滑点（bps）`} value={draft.tierCMaxSlip500Bps} onChange={v => onChange('tierCMaxSlip500Bps', v)} />
      <FieldInput label={`${title} C 档偏离（bps）`} value={draft.tierCBps} onChange={v => onChange('tierCBps', v)} />
      <FieldInput label={`${title} C 档单笔额（0 禁用）`} value={draft.tierCNotionalUsd} onChange={v => onChange('tierCNotionalUsd', v)} />
      <FieldInput label={`${title} C 档单币侧上限`} value={draft.tierCMaxSymbolSideUsd} onChange={v => onChange('tierCMaxSymbolSideUsd', v)} />
    </div>
  </fieldset>;
}

function FieldInput({ label, value, onChange }: { label: string; value: string; onChange: (value: string) => void }) {
  return <label className="cw-field">
    <span>{label}</span>
    <input type="text" className="cw-input cw-mono" value={value} onChange={e => onChange(e.target.value)} />
  </label>;
}

// ---- History & Recording Tab -----------------------------------------------------------------------

function HistoryTab({
  state,
  reloadKey,
  onExpired,
}: {
  state: WickStateView;
  reloadKey: number;
  onExpired: () => void;
}) {
  const [venueFilter, setVenueFilter] = useState<CatchVenueId | 'all'>('all');
  const [modeFilter, setModeFilter] = useState<WickMode | 'all'>('all');
  const [hours, setHours] = useState<number>(24);
  const [extraItems, setExtraItems] = useState<WickPositionRecord[]>([]);
  const [nextBefore, setNextBefore] = useState<string | null>(null);
  const [hasMore, setHasMore] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [loadMoreError, setLoadMoreError] = useState<string | null>(null);
  const [detailPos, setDetailPos] = useState<WickPositionRecord | null>(null);
  const filterGenRef = useRef(0);
  const loadMoreAbortRef = useRef<AbortController | null>(null);

  const historyPath = useMemo(
    () => buildHistoryPath({ mode: modeFilter, venue: venueFilter, limit: 30 }),
    [modeFilter, venueFilter],
  );
  const telemetryPath = `/api/cex-wick/telemetry?hours=${hours}&mode=${modeFilter}`;

  const histRes = useLiveResource<HistoryPayload>(historyPath, { intervalMs: 15_000, timeoutMs: 10_000, onExpired });
  const telRes = useLiveResource<WickTelemetrySummary>(telemetryPath, { intervalMs: 15_000, timeoutMs: 10_000, onExpired });
  const refreshHist = histRes.refresh;
  const refreshTel = telRes.refresh;
  const prevReloadKeyRef = useRef(reloadKey);

  useEffect(() => {
    filterGenRef.current += 1;
    loadMoreAbortRef.current?.abort();
    loadMoreAbortRef.current = null;
    setExtraItems([]);
    setNextBefore(null);
    setHasMore(false);
    setLoadingMore(false);
    setLoadMoreError(null);
  }, [historyPath]);

  useEffect(() => () => { loadMoreAbortRef.current?.abort(); }, []);

  useEffect(() => {
    if (histRes.data && extraItems.length === 0) {
      setNextBefore(histRes.data.nextBefore);
      setHasMore(histRes.data.hasMore);
    }
  }, [histRes.data, extraItems.length]);

  useEffect(() => {
    if (reloadKey !== prevReloadKeyRef.current) {
      prevReloadKeyRef.current = reloadKey;
      void refreshHist();
      void refreshTel();
    }
  }, [reloadKey, refreshHist, refreshTel]);

  const rows = useMemo(() => {
    const first = histRes.data?.items ?? [];
    if (extraItems.length === 0) return first;
    const seen = new Set(first.map(x => x.id));
    return [...first, ...extraItems.filter(x => !seen.has(x.id))];
  }, [histRes.data, extraItems]);

  const loadMore = async () => {
    if (!nextBefore || loadingMore) return;
    loadMoreAbortRef.current?.abort();
    const ctrl = new AbortController();
    loadMoreAbortRef.current = ctrl;
    const gen = filterGenRef.current;
    setLoadingMore(true);
    setLoadMoreError(null);
    try {
      const page = await api<HistoryPayload>(
        buildHistoryPath({ mode: modeFilter, venue: venueFilter, limit: 30, before: nextBefore }),
        { signal: ctrl.signal },
      );
      if (ctrl.signal.aborted || gen !== filterGenRef.current) return;
      setExtraItems(prev => [...prev, ...page.items]);
      setNextBefore(page.nextBefore);
      setHasMore(page.hasMore);
    } catch (cause) {
      if (ctrl.signal.aborted || gen !== filterGenRef.current) return;
      setLoadMoreError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      if (gen === filterGenRef.current) setLoadingMore(false);
    }
  };

  const tel = telRes.data;
  const curvePoints = useMemo(
    () => (tel?.equityCurve ?? []).map(pt => ({ t: pt.at, net: pt.cumNetPnlUsd })),
    [tel],
  );

  return <div className="cw-stack" data-cex-wick-history>
    <section className="panel">
      <div className="section-head">
        <div>
          <h2>多所链路延时与校准统计（近 {hours}h）</h2>
          <span className="small-note">含 `shadowHedgeDelayMs` 逆向漂移统计（avgAdverseSelectionBps）与 VIP0 净盈亏曲线</span>
        </div>
        <div className="cw-toolbar">
          <div className="cw-seg" role="group" aria-label="时间窗">
            {[6, 24, 72].map(h => (
              <button
                key={h}
                type="button"
                className={`table-toggle${hours === h ? ' active' : ''}`}
                aria-pressed={hours === h}
                onClick={() => setHours(h)}
              >
                {h}h
              </button>
            ))}
          </div>
          <div className="cw-seg" role="group" aria-label="交易模式">
            {(['all', 'live', 'shadow'] as const).map(m => (
              <button
                key={m}
                type="button"
                className={`table-toggle${modeFilter === m ? ' active' : ''}`}
                aria-pressed={modeFilter === m}
                onClick={() => setModeFilter(m)}
                data-history-mode={m}
              >
                {m === 'all' ? '全部模式' : m === 'live' ? '实盘' : '模拟'}
              </button>
            ))}
          </div>
          <div className="cw-seg" role="group" aria-label="接针场馆">
            {(['all', 'gate', 'bitget'] as const).map(v => (
              <button
                key={v}
                type="button"
                className={`table-toggle${venueFilter === v ? ' active' : ''}`}
                aria-pressed={venueFilter === v}
                onClick={() => setVenueFilter(v)}
                data-history-venue={v}
              >
                {v === 'all' ? '全部所' : CATCH_VENUE_LABELS[v]}
              </button>
            ))}
          </div>
        </div>
      </div>

      <div className="panel-body cw-stack">
        {!tel ? (
          <StatePanel kind={telRes.status === 'error' ? 'error' : 'loading'} title={telRes.status === 'error' ? '读取延时统计失败' : '加载延时与收益曲线…'} detail={telRes.error?.message} />
        ) : (
          <>
            <div className="cw-kpi-grid">
              <Metric label="对冲总次数" value={String(tel.hedgeCount)} foot={`Gate ${tel.byVenue.gate.hedgeCount} / Bitget ${tel.byVenue.bitget.hedgeCount}`} />
              <Metric
                label="P50 / P90 往返延时"
                value={`${tel.p50RoundTripMs ?? '—'} / ${tel.p90RoundTripMs ?? '—'} ms`}
                foot={`Gate P50 ${tel.byVenue.gate.p50RoundTripMs ?? '—'}ms · Bitget P50 ${tel.byVenue.bitget.p50RoundTripMs ?? '—'}ms`}
              />
              <Metric
                label="均值逆向漂移 / 对冲滑点"
                value={`${fmtBps(tel.avgAdverseSelectionBps, 2)} / ${fmtBps(tel.avgSlipBps, 2)}`}
                foot={`动量撤单 ${tel.momentumCancelCount} · GTX 拒单 ${tel.gtxRejectCount}`}
              />
              <Metric
                label="WS 断连与急撤次数"
                value={`${tel.wsOutageCount} / ${tel.cancelCount}`}
                foot={`P50 接针推流延时 ${tel.p50WsDelayMs ?? '—'} ms`}
              />
            </div>

            {curvePoints.length >= 2 ? (
              <div className="cw-chart-wrap">
                <EquityChart points={curvePoints} label="CEX 接针累计净盈亏走势" />
              </div>
            ) : (
              <p className="muted">平仓笔数不足 2 笔，暂无净收益曲线。</p>
            )}
          </>
        )}
      </div>
    </section>

    <section className="panel">
      <div className="section-head">
        <h2>已平仓历史记录</h2>
        <span className="small-note">含四腿 VIP0 手续费净收益及 `adverseSelectionBps`</span>
      </div>
      {rows.length === 0 ? (
        <TableEmpty>当前筛选条件下无已平仓记录</TableEmpty>
      ) : <div className="table-wrap">
        <table className="data cw-table">
          <thead>
            <tr>
              <th>场所</th>
              <th>合约</th>
              <th>模式</th>
              <th>方向</th>
              <th>接针开/平均价</th>
              <th>BN 开/平均价</th>
              <th>入/出价差</th>
              <th>逆向漂移</th>
              <th>净盈亏（费后）</th>
              <th>平仓时间</th>
              <th>操作</th>
            </tr>
          </thead>
          <tbody>
            {rows.map(pos => {
              const net = pos.netPnlUsd ? Number(pos.netPnlUsd) : null;
              return <tr key={pos.id}>
                <td><Badge tone="info">{catchVenueLabel(pos.venue)}</Badge></td>
                <td className="cw-mono"><strong>{pos.symbol}</strong></td>
                <td>{pos.mode === 'live' ? '实盘' : '模拟'}</td>
                <td>{DIRECTION_LABELS[pos.direction]}</td>
                <td className="cw-mono">{pos.catchAvgPrice} / {pos.catchCloseAvgPrice ?? '—'}</td>
                <td className="cw-mono">{pos.binanceAvgPrice ?? '—'} / {pos.binanceCloseAvgPrice ?? '—'}</td>
                <td className="cw-mono">{fmtBps(pos.entrySpreadBps)} / {fmtBps(pos.exitSpreadBps)}</td>
                <td className="cw-mono">{fmtBps(pos.adverseSelectionBps, 2)}</td>
                <td className={`cw-mono ${net !== null ? (net > 0 ? 'cw-pos' : net < 0 ? 'cw-neg' : '') : ''}`}>
                  {fmtSignedUsd(pos.netPnlUsd)}
                  {pos.feesUsd ? <small className="muted">（费 {fmtUsd(pos.feesUsd)}）</small> : null}
                </td>
                <td className="cw-mono">{fmtDateTime(pos.closedAt)}</td>
                <td>
                  <button type="button" className="button secondary" onClick={() => setDetailPos(pos)}>
                    订单证据
                  </button>
                </td>
              </tr>;
            })}
          </tbody>
        </table>
      </div>}
      {loadMoreError ? (
        <div className="panel-body">
          <Callout tone="error">{loadMoreError}</Callout>
        </div>
      ) : null}
      {hasMore ? (
        <div className="panel-body cw-load-more cw-actions">
          <button type="button" className="button secondary" disabled={loadingMore} onClick={() => void loadMore()}>
            {loadingMore ? '加载中…' : '加载更早记录'}
          </button>
        </div>
      ) : null}
    </section>

    <RecordingExplorerPanel state={state} onExpired={onExpired} />

    {detailPos ? (
      <PositionOrdersPanel key={detailPos.id} position={detailPos} onClose={() => setDetailPos(null)} onExpired={onExpired} />
    ) : null}
  </div>;
}

function RecordingReadStatus({ label, resource, manual }: { label: string; resource: ResourceSnapshot<unknown>; manual?: boolean }) {
  const failure = readFailure(resource);
  if (failure) return <Callout tone={resource.data ? 'warning' : 'error'}>
    {label}读取失败，{manual ? failure.replace(/稍后自动重试$/, '请重新查询') : failure}
    {resource.data ? '。当前显示上次结果，数据可能已过期。' : ''}
  </Callout>;
  if (resource.status === 'ready') return null;
  return <span className="small-note">{resource.data ? `正在更新${label}，当前显示上次结果` : `正在读取${label}…`}</span>;
}

function RecordingExplorerPanel({ state, onExpired }: { state: WickStateView; onExpired: () => void }) {
  const [expanded, setExpanded] = useState(false);
  const [filter, setFilter] = useState<RecordingSampleFilter>({ table: 'events', venue: 'all', symbol: '' });
  const { table, venue, symbol } = filter;
  const required = table === 'books' || table === 'trades';
  const sample = buildRecordingSamplePath(filter);
  const [samplePath, setSamplePath] = useState<string | null>(null);
  const summary = useLiveResource<WickRecordingSummary>('/api/cex-wick/recording/summary?hours=24', {
    enabled: expanded,
    intervalMs: 30_000,
    timeoutMs: 10_000,
    onExpired,
  });
  const sessions = useLiveResource<WickRecordingSessionRow[]>('/api/cex-wick/recording/sessions?limit=15', {
    enabled: expanded,
    intervalMs: 30_000,
    timeoutMs: 10_000,
    onExpired,
    parse(raw) {
      if (!Array.isArray(raw)) throw new Error('录制会话格式异常');
      return raw;
    },
  });
  // 样本仅按点击读取。清空路径会撤销订阅，同时丢弃在途响应和上次结果。
  const samples = useLiveResource<WickRecordingExportResult>(samplePath ?? '', {
    enabled: expanded && samplePath !== null,
    intervalMs: null,
    timeoutMs: 15_000,
    onExpired,
    parse: raw => parseRecordingSample(raw, table),
  });
  const exportRes = samples.data;
  const exporting = samplePath !== null && samples.status === 'loading';
  const changeFilter = (patch: Partial<RecordingSampleFilter>) => {
    setSamplePath(null);
    const next = { ...filter, ...patch };
    if (next.table !== 'books' && next.venue === 'binance') next.venue = 'all';
    setFilter(next);
  };

  const querySample = () => {
    if (!expanded || !sample.ok || exporting) return;
    if (samplePath === sample.path) void samples.refresh();
    else setSamplePath(sample.path);
  };

  return <section className="panel" data-cex-wick-recording>
    <details className="cw-disclosure" onToggle={e => {
      setExpanded(e.currentTarget.open);
      if (!e.currentTarget.open) setSamplePath(null);
    }}>
      <summary className="section-head">
        <div>
          <span>模拟盘实况录制数据（{state.recording.dbFile}）</span>
          <span className="small-note cw-mono">
            {summary.data
              ? `近 24 小时 · 事件 ${summary.data.counts.events} · 逐笔 ${summary.data.counts.trades} · 盘口 ${summary.data.counts.books} · 扫描 ${summary.data.counts.scans} · 截至 ${fmtDateTime(summary.data.toAt)}`
              : expanded ? null : '点击展开查看会话与样本'}
          </span>
        </div>
        <span className="cw-disclosure-cue">{expanded ? '收起详情' : '展开详情'}</span>
      </summary>
      <div className="panel-body cw-stack">
        <RecordingReadStatus label="录制统计" resource={summary} />
        {summary.data?.topSymbols?.length ? (
          <div className="table-wrap">
            <table className="data cw-table">
              <thead>
                <tr>
                  <th>场所</th>
                  <th>合约</th>
                  <th>插针触发</th>
                  <th>最大偏离 bps</th>
                  <th>急波撤单</th>
                  <th>模拟成交</th>
                  <th>模拟平仓</th>
                </tr>
              </thead>
              <tbody>
                {summary.data.topSymbols.map(row => (
                  <tr key={`${row.venue}:${row.symbol}`}>
                    <td><Badge tone="info">{catchVenueLabel(row.venue)}</Badge></td>
                    <td className="cw-mono">
                      <button
                        type="button"
                        className="button secondary"
                        onClick={() => changeFilter({ venue: row.venue, symbol: row.symbol })}
                        data-recording-pick-symbol={row.symbol}
                      >
                        {row.symbol}
                      </button>
                    </td>
                    <td className="cw-mono">{row.spikes}</td>
                    <td className="cw-mono">{fmtBps(row.maxSpikeBps)}</td>
                    <td className="cw-mono">{row.momentumCancels}</td>
                    <td className="cw-mono">{row.shadowFills}</td>
                    <td className="cw-mono">{row.shadowCloses}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : summary.data ? <TableEmpty>最近 24 小时暂无模拟盘录制热点标的。</TableEmpty> : null}

        <RecordingReadStatus label="录制会话" resource={sessions} />
        {sessions.data?.length ? (
          <div className="table-wrap">
            <table className="data cw-table">
              <thead>
                <tr>
                  <th>会话编号</th>
                  <th>开始时间</th>
                  <th>结束时间</th>
                  <th>启动 / 结束原因</th>
                  <th>参数代次</th>
                </tr>
              </thead>
              <tbody>
                {sessions.data.map(s => (
                  <tr key={s.id}>
                    <td className="cw-mono">{s.sessionId}</td>
                    <td className="cw-mono">{fmtDateTime(s.startedAt)}</td>
                    <td className="cw-mono">{fmtDateTime(s.endedAt)}</td>
                    <td>{s.startReason} / {s.endReason ?? '运行中'}</td>
                    <td className="cw-mono">v{s.configRevision}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : sessions.data ? <TableEmpty>暂无录制会话。</TableEmpty> : null}

        <div className="cw-toolbar">
          <select
            className="cw-input"
            value={table}
            onChange={e => changeFilter({ table: e.target.value as WickRecordingExportTable })}
            aria-label="录制表"
            data-recording-table
          >
            {(Object.keys(RECORDING_TABLE_LABELS) as WickRecordingExportTable[]).map(t => (
              <option key={t} value={t}>{RECORDING_TABLE_LABELS[t]}</option>
            ))}
          </select>
          <select
            className="cw-input"
            value={venue}
            onChange={e => changeFilter({ venue: e.target.value as RecordingSampleFilter['venue'] })}
            aria-label="录制场所"
            data-recording-venue
          >
            <option value="all" disabled={required}>{required ? '请选择场所' : '全部场所'}</option>
            <option value="gate">Gate</option>
            <option value="bitget">Bitget</option>
            <option value="binance" disabled={table !== 'books'}>Binance（仅限盘口）</option>
          </select>
          <input
            type="text"
            className="cw-input cw-mono"
            value={symbol}
            onChange={e => changeFilter({ symbol: e.target.value })}
            placeholder={required ? '必填合约（如 WIFUSDT）' : '可选合约筛选（如 WIFUSDT）'}
            aria-label="录制合约"
            data-recording-symbol
          />
          <button
            type="button"
            className="button secondary"
            disabled={exporting || !sample.ok}
            onClick={querySample}
            data-recording-query
          >
            {exporting ? '查询中…' : '查看最近 50 条样本'}
          </button>
        </div>

        {!sample.ok ? <span className="small-note">{sample.error}</span> : null}
        {samplePath ? <RecordingReadStatus label="录制样本" resource={samples} manual /> : null}

        {exportRes ? (
          exportRes.items.length === 0 ? (
            <TableEmpty>当前条件下暂无样本。</TableEmpty>
          ) : <div className="table-wrap">
            <table className="data cw-table" data-recording-samples>
              <thead>
                <tr>
                  <th>{table === 'scans' ? '扫描时间' : table === 'events' ? '事件时间' : '接收时间'}</th>
                  <th>
                    {RECORDING_TABLE_LABELS[table]}（最近 {exportRes.items.length} 条，按时间倒序）· 查询于 {fmtDateTime(samples.receivedAt)}
                    {table === 'scans' && (venue !== 'all' || symbol.trim()) ? ' · 仅统计符合筛选条件的合约' : ''}
                  </th>
                </tr>
              </thead>
              <tbody>
                {exportRes.items.map((item, idx) => {
                  const rec = item as Record<string, unknown>;
                  const time = table === 'scans' ? rec.scannedAt : table === 'events' ? rec.at : rec.recvMs;
                  const kind = typeof rec.kind === 'string' ? (RECORDING_EVENT_LABELS[rec.kind] ?? rec.kind) : RECORDING_TABLE_LABELS[table];
                  return <tr key={idx}>
                    <td className="cw-mono">{typeof time === 'number' ? stampMsText(time) : '—'}</td>
                    <td className="cw-mono">{table === 'scans'
                      ? `入选 ${rec.activeCount} · 排除 ${rec.excludedCount} · L205 隔离 ${rec.l205Count}${rec.error ? ` · ${rec.error}` : ''}`
                      : `${kind} · ${JSON.stringify(item).slice(0, 180)}`}</td>
                  </tr>;
                })}
              </tbody>
            </table>
          </div>
        ) : null}
      </div>
    </details>
  </section>;
}

// ---- Per-Position Order Evidence Panel -------------------------------------------------------------

function PositionOrdersPanel({
  position,
  onClose,
  onExpired,
}: {
  position: WickPositionRecord;
  onClose: () => void;
  onExpired: () => void;
}) {
  const [leg, setLeg] = useState<'catch' | 'binance'>('catch');
  const url = `/api/cex-wick/positions/${encodeURIComponent(position.id)}/orders?leg=${leg}&limit=30&mode=${position.mode}`;
  const res = useLiveResource<WickPositionOrdersView>(url, { intervalMs: 15_000, timeoutMs: 10_000, onExpired });
  const view = res.data;

  return <section className="panel" data-cex-wick-order-detail>
    <div className="section-head">
      <div>
        <h2>仓位逐笔订单证据：{catchVenueLabel(position.venue)} · {position.symbol}</h2>
        <span className="small-note cw-mono">
          仓位 {position.id} · 接针费率 Maker {fmtFeeRatePct(position.catchMakerFeeRate)} / Taker {fmtFeeRatePct(position.catchTakerFeeRate)} · Binance Taker{' '}
          {fmtFeeRatePct(position.binanceTakerFeeRate)}
        </span>
      </div>
      <div className="cw-actions">
        <div className="cw-seg" role="group" aria-label="按腿筛选">
          <button
            type="button"
            className={`table-toggle${leg === 'catch' ? ' active' : ''}`}
            aria-pressed={leg === 'catch'}
            onClick={() => setLeg('catch')}
          >
            {catchVenueLabel(position.venue)} 接针腿
          </button>
          <button
            type="button"
            className={`table-toggle${leg === 'binance' ? ' active' : ''}`}
            aria-pressed={leg === 'binance'}
            onClick={() => setLeg('binance')}
          >
            Binance 对冲腿
          </button>
        </div>
        <button type="button" className="button secondary" onClick={onClose}>
          关闭明细
        </button>
      </div>
    </div>

    <div className="panel-body cw-stack">
      {!view ? (
        <StatePanel kind={res.status === 'error' ? 'error' : 'loading'} title={res.status === 'error' ? '加载订单证据失败' : '加载订单证据…'} detail={res.error?.message} />
      ) : (
        <>
          {view.gaps.length > 0 ? (
            <Callout tone="warning">
              <ul>{view.gaps.map(g => <li key={g}>{g}</li>)}</ul>
            </Callout>
          ) : null}

          {view.totals.length > 0 ? (
            <div className="cw-kpi-grid">
              {view.totals.map((t: WickLegRoleTotal) => (
                <Metric
                  key={t.role}
                  label={`${t.role} (${t.count} 笔)`}
                  value={`成交 ${fmtNum(t.filledQty)}`}
                  foot={`仓位记账 ${fmtNum(t.positionQty)} · ${t.matches ? '账实一致' : '存在差额'}`}
                  tone={t.matches ? 'ok' : 'bad'}
                />
              ))}
            </div>
          ) : null}

          {view.items.length === 0 ? (
            <TableEmpty>本腿暂无订单记录</TableEmpty>
          ) : <div className="table-wrap">
            <table className="data cw-table">
              <thead>
                <tr>
                  <th>场所 / 角色</th>
                  <th>本地单号 / 交易所单号</th>
                  <th>方向 / 类型</th>
                  <th>委托价 × 量</th>
                  <th>成交量 × 均价</th>
                  <th>手续费</th>
                  <th>状态</th>
                  <th>时间</th>
                </tr>
              </thead>
              <tbody>
                {view.items.map((row: WickOrderDetailRow) => (
                  <tr key={row.clientOrderId}>
                    <td>{catchVenueLabel(row.venue)} · {row.role}</td>
                    <td className="cw-mono">{row.clientOrderId} / {row.venueOrderId ?? '—'}</td>
                    <td>{row.side} · {row.orderType ?? '—'}</td>
                    <td className="cw-mono">{row.price ?? '市价'} × {row.qty}</td>
                    <td className="cw-mono">{row.filledQty} × {row.avgPrice ?? '—'}</td>
                    <td className="cw-mono">{fmtUsd(row.feeUsd, 4)} ({row.feeSource})</td>
                    <td><Badge tone={row.terminal ? 'ok' : 'warn'}>{row.status}</Badge></td>
                    <td className="cw-mono">{stampText(row.placedAt)} / {row.closedAt ? stampMsText(row.closedAt) : '—'}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>}
        </>
      )}
    </div>
  </section>;
}
