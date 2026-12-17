// CEX 接针总览页签：控制台启停、Gate/Bitget 场馆状态卡、待核对仓位、在途持仓与活跃远档挂单网。
import { useState } from 'react';
import type { VenueStateView, WickStateView } from '../../../src/cex-wick/engine.ts';
import type { CexWickThreadView } from '../../../src/cex-wick/http.ts';
import type { QuoteSlotSummary } from '../../../src/cex-wick/quoter.ts';
import type { CexWickSetupView } from '../../../src/cex-wick/setup.ts';
import type {
  CatchVenueId,
  WickConfig,
  WickEngineStatus,
  WickMode,
  WickPositionRecord,
} from '../../../src/cex-wick/types.ts';
import { api, writeTradeRequest } from '../api.ts';
import { useDialogGuard } from '../AppDialog.tsx';
import { confirmedDomainTrade, scopedStopQuestion, submitDomainTrade } from '../domain-trade-requests.ts';
import { Callout, TableEmpty } from '../StateViews.tsx';
import { Badge, Metric } from '../varlighter/parts.tsx';
import {
  canOperateWick,
  canStartLive,
  CATCH_VENUE_LABELS,
  catchVenueLabel,
  cexWickHref,
  DIRECTION_LABELS,
  fmtAge,
  fmtBps,
  fmtDateTime,
  fmtPct,
  fmtRemaining,
  fmtSignedUsd,
  fmtUsd,
  hasActiveWickEngine,
  liveStartConfirmText,
  POSITION_STATUS_LABELS,
  POSITION_STATUS_TONES,
  SOURCE_KIND_LABELS,
  venueHealthLabel,
  venueHealthTone,
  type CexWickStatePayload,
} from '../cex-wick-form.ts';
import {
  BADGE_MAP,
  PositionOrdersPanel,
  STATE_PATH,
  VENUE_IDS,
  type WriteHandle,
} from './CexWickShared.tsx';

export function OverviewTab({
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
