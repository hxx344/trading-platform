// Bybit Options AI Proposal tab (#/options/ai): triggers headless `agy` analysis, displays live server-validated
// multi-leg / cross-expiry proposals, manages schedule & risk guardrails, and hands approved plans to OptionsPage's
// shared PlanDialog for manual live confirmation (never auto-executes).
import { useEffect, useId, useRef, useState } from 'react';
import { api, ApiError } from './api.ts';
import { money, normalizeTrackedGroups, payoffAt, payoffCurve, quantityText, signedMoney, strategyName, utcMinute, utcTime } from './options-form.ts';
import type { Plan } from './options-types.ts';
import {
  AI_ACTION_LABEL,
  AI_CONFIDENCE_LABEL,
  AI_DIRECTION_LABEL,
  AI_EFFORT_OPTIONS,
  AI_RISK_TYPE_LABEL,
  AI_RUN_STATUS_LABEL,
  AI_STATUS_LABEL,
  OPTIONS_AI_CANCEL_PATH,
  OPTIONS_AI_NOTICE_MS,
  OPTIONS_AI_NOTICE_PATH,
  OPTIONS_AI_PATH,
  OPTIONS_AI_REFRESH_PATH,
  OPTIONS_AI_SETTINGS_PATH,
  aiCanShowPayoff,
  clearNoticeOnError,
  aiCloseTargetLabel,
  aiDraftDirty,
  aiPayoffPreview,
  aiPlanBody,
  aiSettingsToDraft,
  formatDte,
  optionsAiIgnorePath,
  parseAiSettingsDraft,
  type AiSettingsDraft,
} from './options-ai-form.ts';
import type { AiSettings, AiTrackedGroupSummary, CustomComboEvaluation, OptionsAiNotice, OptionsAiView } from './options-ai-types.ts';
import { useLiveResource } from './use-live-resource.ts';

const IDLE_POLL_MS = 10_000;
const RUNNING_POLL_MS = 2_000;
const READ_TIMEOUT_MS = 10_000;
const WRITE_TIMEOUT_MS = 30_000;

const errorText = (error: unknown): string => error instanceof Error ? error.message : String(error);
const formatNum = (value: number | null | undefined, digits = 2): string =>
  value === null || value === undefined || !Number.isFinite(value) ? '--' : value.toLocaleString('en-US', { minimumFractionDigits: digits, maximumFractionDigits: digits });

function AiPayoffSvg({ evaluation }: { evaluation: CustomComboEvaluation }) {
  const clip = useId();
  const preview = aiPayoffPreview(evaluation);
  const curve = payoffCurve(preview);
  if (!curve) return null;
  const width = 600, height = 210, left = 48, right = 15, top = preview.unboundedLoss ? 38 : 18, bottom = 28;
  const pad = Math.max(50, (curve.max - curve.min) * 0.12), yMin = curve.min - pad, yMax = curve.max + pad;
  const x = (price: number) => left + (price - curve.low) / (curve.high - curve.low) * (width - left - right);
  const y = (pnl: number) => top + (yMax - pnl) / (yMax - yMin) * (height - top - bottom);
  const line = curve.samples.map(point => `${x(point.price).toFixed(1)},${y(point.pnl).toFixed(1)}`).join(' ');
  const zero = y(0), spot = preview.index;
  const atSpot = spot !== null ? payoffAt(spot, preview) : null;
  const uniqueStrikes = [...new Set(preview.legs.map(leg => leg.strike))].sort((a, b) => a - b);
  return <div className="ai-payoff-box">
    <div className="payoff-chart-wrap">
      <svg className="payoff-svg" viewBox={`0 0 ${width} ${height}`} role="img" aria-label="单到期日 AI 提案组合到期盈亏曲线（含预估手续费）">
        <defs><clipPath id={clip}><polygon points={`${line} ${x(curve.high).toFixed(1)},${zero.toFixed(1)} ${x(curve.low).toFixed(1)},${zero.toFixed(1)}`} /></clipPath></defs>
        {[0, 1, 2, 3, 4].map(step => {
          const pnl = yMin + (yMax - yMin) * step / 4;
          return <g key={step}><line className="grid" x1={left} x2={width - right} y1={y(pnl)} y2={y(pnl)} /><text className="axis" x={5} y={y(pnl) + 3}>{`${pnl >= 0 ? '+' : ''}${Math.round(pnl).toLocaleString('en-US')}`}</text></g>;
        })}
        <g clipPath={`url(#${clip})`}><rect className="profit-fill" x={left} y={top} width={width - left - right} height={Math.max(0, zero - top)} /><rect className="loss-fill" x={left} y={zero} width={width - left - right} height={Math.max(0, height - bottom - zero)} /></g>
        <line className="zero" x1={left} x2={width - right} y1={zero} y2={zero} />
        <polyline className="curve" points={line} />
        {uniqueStrikes.map(strike => <g key={strike}><line className="strike" x1={x(strike)} x2={x(strike)} y1={top} y2={height - bottom} /><text className="strike-label" x={x(strike)} y={height - 9}>{Math.round(strike).toLocaleString('en-US')}</text></g>)}
        {spot !== null && spot >= curve.low && spot <= curve.high ? <g><line className="spot" x1={x(spot)} x2={x(spot)} y1={top} y2={height - bottom} /><text className="spot-label" x={x(spot)} y={11}>BTC {Math.round(spot).toLocaleString('en-US')}</text></g> : null}
      </svg>
      {preview.unboundedLoss ? <p className="payoff-risk">含未对冲卖出 Call 腿，上方亏损无上限；绘图区仅展示有限价格范围。</p> : null}
    </div>
    <div className="payoff-stats">
      <div className="payoff-stat"><span>现价到期盈亏</span><strong className={atSpot !== null && atSpot >= 0 ? 'profit' : 'loss'}>{money(atSpot)}</strong></div>
      <div className="payoff-stat"><span>最大收益</span><strong className="profit">{evaluation.maxProfitUsd === null ? '无上限' : money(evaluation.maxProfitUsd)}</strong></div>
      <div className="payoff-stat"><span>最大亏损</span><strong className="loss">{evaluation.unboundedLoss ? '无上限' : money(evaluation.maxLossUsd)}</strong></div>
      <div className="payoff-stat"><span>盈亏平衡</span><strong>{curve.breakevens.length ? curve.breakevens.map(point => Math.round(point).toLocaleString('en-US')).join(' / ') : '--'}</strong></div>
    </div>
  </div>;
}

export function OptionsAiPane({ onExpired, onOpenPlan, onChanged }: {
  onExpired: () => void;
  onOpenPlan: (plan: Plan) => void;
  onChanged: () => void;
}) {
  const [isRunning, setIsRunning] = useState(false);
  const resource = useLiveResource<OptionsAiView>(OPTIONS_AI_PATH, {
    intervalMs: isRunning ? RUNNING_POLL_MS : IDLE_POLL_MS,
    timeoutMs: READ_TIMEOUT_MS,
    onExpired,
  });
  const data = resource.data;
  // The navigation's reminder is read every 30 s on its own; when this tab sees its proposal change (a new analysis,
  // executed, ignored, expired) it re-reads the reminder at once so the dot and the tab mark do not lag behind.
  const navNotice = useLiveResource<OptionsAiNotice>(OPTIONS_AI_NOTICE_PATH, { intervalMs: OPTIONS_AI_NOTICE_MS, clearOnError: clearNoticeOnError, onExpired });
  const refreshNotice = navNotice.refresh;
  const latestKey = data?.latest ? `${data.latest.proposal.id}:${data.latest.proposal.status}:${data.now >= data.latest.proposal.expiresAt}` : '';
  const seenLatest = useRef<string | null>(null);
  useEffect(() => {
    if (!data) return;
    if (seenLatest.current !== null && seenLatest.current !== latestKey) void refreshNotice();
    seenLatest.current = latestKey;
  }, [data, latestKey, refreshNotice]);
  const serverRunning = data?.running !== null && data?.running !== undefined;
  useEffect(() => { setIsRunning(serverRunning); }, [serverRunning]);

  const [busyAction, setBusyAction] = useState<'refresh' | 'cancel' | 'plan' | 'ignore' | 'save' | 'reload' | null>(null);
  const [notice, setNotice] = useState<{ tone: 'info' | 'error'; text: string } | null>(null);
  // Bind settings draft to the revision it started from so background polls never silently bypass optimistic locking (L089).
  const [editor, setEditor] = useState<{ baseRevision: number; baseSettings: AiSettings; draft: AiSettingsDraft } | null>(null);
  const [settingsError, setSettingsError] = useState<string | null>(null);
  const [settingsConflict, setSettingsConflict] = useState(false);

  const mountedRef = useRef(true);
  const planAbortRef = useRef<AbortController | null>(null);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      planAbortRef.current?.abort();
      planAbortRef.current = null;
    };
  }, []);

  const dirty = editor !== null && aiDraftDirty(editor.draft, editor.baseSettings);
  const dirtyRef = useRef(false);
  dirtyRef.current = dirty;
  const savingOrReloadingRef = useRef(false);
  savingOrReloadingRef.current = busyAction === 'save' || busyAction === 'reload';
  const remoteChanged = Boolean(editor && data && data.revision > editor.baseRevision);

  // Adopt server data on first load or when clean, idle, and strictly newer revision (never roll back after a save).
  useEffect(() => {
    if (!data) return;
    if (!editor || (!dirtyRef.current && !savingOrReloadingRef.current && data.revision > editor.baseRevision)) {
      setEditor({ baseRevision: data.revision, baseSettings: data.settings, draft: aiSettingsToDraft(data.settings) });
      setSettingsConflict(false);
    }
  }, [data, editor]);

  async function triggerRefresh() {
    setBusyAction('refresh');
    setNotice(null);
    try {
      const result = await api<{ started: true; runId: string }>(OPTIONS_AI_REFRESH_PATH, { body: {}, timeoutMs: WRITE_TIMEOUT_MS });
      if (!mountedRef.current) return;
      setIsRunning(true);
      setNotice({ tone: 'info', text: `已启动 agy 分析（编号 ${result.runId}），完成后将自动刷新提案卡片。` });
      void resource.refresh();
    } catch (error) {
      if (!mountedRef.current) return;
      setNotice({ tone: 'error', text: `未能启动分析：${errorText(error)}` });
      if (error instanceof ApiError && error.status === 401) onExpired();
    } finally { if (mountedRef.current) setBusyAction(null); }
  }

  async function triggerCancel(runId: string) {
    setBusyAction('cancel');
    setNotice(null);
    try {
      await api<{ cancelled: true; runId: string }>(OPTIONS_AI_CANCEL_PATH, { body: { runId }, timeoutMs: WRITE_TIMEOUT_MS });
      if (!mountedRef.current) return;
      setNotice({ tone: 'info', text: `已请求中止分析（${runId}）。` });
      void resource.refresh();
    } catch (error) {
      if (!mountedRef.current) return;
      setNotice({ tone: 'error', text: `未能中止分析：${errorText(error)}` });
      if (error instanceof ApiError && error.status === 401) onExpired();
      void resource.refresh();
    } finally { if (mountedRef.current) setBusyAction(null); }
  }

  async function preparePlanWithBody(body: Record<string, unknown>) {
    planAbortRef.current?.abort();
    const controller = new AbortController();
    planAbortRef.current = controller;
    setBusyAction('plan');
    setNotice(null);
    try {
      const created = await api<Plan>('/api/options/plans', { body, timeoutMs: WRITE_TIMEOUT_MS, signal: controller.signal });
      if (!mountedRef.current || controller.signal.aborted) return;
      onOpenPlan(created);
    } catch (error) {
      if (!mountedRef.current || controller.signal.aborted) return;
      setNotice({ tone: 'error', text: `方案未生成：${errorText(error)}` });
      if (error instanceof ApiError && error.status === 401) onExpired();
      void resource.refresh();
    } finally {
      if (planAbortRef.current === controller) planAbortRef.current = null;
      if (mountedRef.current) setBusyAction(null);
    }
  }

  async function prepareProposalPlan(targetGroupId?: string | null) {
    const latest = data?.latest?.proposal;
    if (!latest) return;
    const body = aiPlanBody(latest, targetGroupId);
    if (!body) return;
    await preparePlanWithBody(body);
  }

  async function prepareCloseGroup(groupId: string) {
    await preparePlanWithBody({ operation: 'close', groupId });
  }

  async function ignoreLatest() {
    const latest = data?.latest?.proposal;
    if (!latest) return;
    setBusyAction('ignore');
    setNotice(null);
    try {
      await api(optionsAiIgnorePath(latest.id), { body: {}, timeoutMs: WRITE_TIMEOUT_MS });
      if (!mountedRef.current) return;
      setNotice({ tone: 'info', text: `已忽略提案 ${latest.id} 并写入下次分析记忆。` });
      void resource.refresh();
      onChanged();
    } catch (error) {
      if (!mountedRef.current) return;
      setNotice({ tone: 'error', text: `忽略失败：${errorText(error)}` });
      if (error instanceof ApiError && error.status === 401) onExpired();
    } finally { if (mountedRef.current) setBusyAction(null); }
  }

  async function saveSettings() {
    if (!data || !editor || savingOrReloadingRef.current) return;
    const parsed = parseAiSettingsDraft(editor.draft, editor.baseRevision, data.hardLimits);
    if ('error' in parsed) { setSettingsError(parsed.error); return; }
    savingOrReloadingRef.current = true;
    setBusyAction('save');
    setSettingsError(null);
    setSettingsConflict(false);
    setNotice(null);
    try {
      const saved = await api<{ revision: number; settings: AiSettings }>(OPTIONS_AI_SETTINGS_PATH, { body: parsed.body, timeoutMs: WRITE_TIMEOUT_MS });
      if (!mountedRef.current) return;
      resource.commit({ ...data, revision: saved.revision, settings: saved.settings });
      setEditor({ baseRevision: saved.revision, baseSettings: saved.settings, draft: aiSettingsToDraft(saved.settings) });
      setNotice({ tone: 'info', text: 'AI 提案设置已保存。' });
      void resource.refresh();
    } catch (error) {
      if (!mountedRef.current) return;
      if (error instanceof ApiError && error.status === 409) setSettingsConflict(true);
      if (error instanceof ApiError && error.status === 401) onExpired();
      setSettingsError(errorText(error));
    } finally {
      savingOrReloadingRef.current = false;
      if (mountedRef.current) setBusyAction(null);
    }
  }

  async function reloadLatestSettings() {
    if (savingOrReloadingRef.current) return;
    savingOrReloadingRef.current = true;
    setBusyAction('reload');
    setSettingsError(null);
    try {
      const latest = await api<OptionsAiView>(OPTIONS_AI_PATH, { timeoutMs: READ_TIMEOUT_MS });
      if (!mountedRef.current) return;
      resource.commit(latest);
      setEditor({ baseRevision: latest.revision, baseSettings: latest.settings, draft: aiSettingsToDraft(latest.settings) });
      setSettingsConflict(false);
      setNotice({ tone: 'info', text: '已载入服务端最新 AI 提案设置。' });
    } catch (error) {
      if (!mountedRef.current) return;
      if (error instanceof ApiError && error.status === 401) onExpired();
      setSettingsError(`载入最新设置失败：${errorText(error)}`);
    } finally {
      savingOrReloadingRef.current = false;
      if (mountedRef.current) setBusyAction(null);
    }
  }

  const updateDraft = <K extends keyof AiSettingsDraft>(key: K, value: AiSettingsDraft[K]) => {
    setEditor(prev => prev ? { ...prev, draft: { ...prev.draft, [key]: value } } : prev);
    setSettingsError(null);
  };

  if (!data && resource.error) {
    return <div className="tab-pane"><section className="panel ai-panel"><div className="empty">AI 提案读取失败：{resource.error.message}</div></section></div>;
  }
  if (!data) {
    return <div className="tab-pane"><section className="panel ai-panel"><div className="empty" role="status">正在读取 AI 提案状态…</div></section></div>;
  }

  const latest = data.latest;
  const proposal = latest?.proposal ?? null;
  const live = latest?.live ?? null;
  const evaluation = live?.evaluation ?? null;
  const lastRun = data.runs[0] ?? null;
  const actionTone = proposal ? (proposal.output.action === 'open' ? 'open' : proposal.output.action === 'close' ? 'close' : 'hold') : 'hold';
  const showPayoff = proposal ? aiCanShowPayoff(proposal, evaluation) : false;
  const trackedGroups: AiTrackedGroupSummary[] = data.account.trackedGroups
    ?? normalizeTrackedGroups({ tracked: data.account.tracked }).map(group => ({ ...group, originProposal: null }));
  const totalTrackedLegs = trackedGroups.reduce((sum, group) => sum + group.legs.length, 0);

  return <div className="tab-pane ai-stack">
    <section className="panel ai-panel" aria-label="AI 提案控制栏">
      <div className="panel-h">
        <h2>AI 期权提案<span className="heading-detail">agy · 仅观察 Bybit 期权持仓 · 手动确认下单</span></h2>
        <div className="right ai-actions-row">
          {data.running
            ? <button type="button" className="button stop-execution" disabled={busyAction !== null} onClick={() => void triggerCancel(data.running!.runId)}>{busyAction === 'cancel' ? '正在中止…' : '中止分析'}</button>
            : <button type="button" className="button primary" disabled={busyAction !== null || !data.available || data.market.stale} onClick={() => void triggerRefresh()}>{busyAction === 'refresh' ? '正在启动…' : '立即分析'}</button>}
        </div>
      </div>
      <div className="ai-status-bar">
        <span className={`ai-pill ${data.running ? 'info' : !data.auth.ok || !data.available ? 'err' : 'ok'}`}>
          {data.running ? `分析中（${data.running.trigger === 'scheduled' ? '定时' : '手动'} · ${utcTime(data.running.startedAt).slice(6)} UTC）` : !data.available ? '存储异常' : !data.auth.ok ? '凭据过期' : '就绪 · agy'}
        </span>
        <span className="ai-pill">{data.settings.enabled ? `定时每 ${data.settings.intervalMinutes} 分钟${data.nextRunAt ? ` · 下次 ${utcMinute(data.nextRunAt)} UTC` : ''}` : '定时关闭 · 仅手动触发'}</span>
        <span className="ai-pill">{data.news.configured ? (data.news.available === false ? 'EQN 快讯暂不可用' : 'EQN 快讯已接入') : 'EQN 快讯未启用'}</span>
        <span className="ai-pill">Bybit {data.account.account} · {data.account.positionCount} 笔持仓{trackedGroups.length ? ` · 跟踪 ${trackedGroups.length} 组（${totalTrackedLegs} 腿）` : ' · 无跟踪策略'}</span>
        <span className="ai-pill">BTC 指数 {data.market.index ? formatNum(data.market.index, 0) : '--'}{data.market.stale ? ' · 行情旧' : ''}</span>
        {lastRun ? <span className="ai-pill">上次 {utcTime(lastRun.startedAt)} UTC · {AI_RUN_STATUS_LABEL[lastRun.status]}{lastRun.durationMs !== null ? ` (${(lastRun.durationMs / 1000).toFixed(1)}s)` : ''}</span> : null}
      </div>
      {notice ? <p className={`ai-notice${notice.tone === 'error' ? ' error' : ''}`} role="status">{notice.text}</p> : null}
      {!data.available ? <div className="ai-banner error" role="alert"><strong>AI 提案存储不可用</strong><p>{data.storeError ?? 'options-ai.sqlite 无法打开'}；原有 Bybit 期权交易不受影响。</p></div> : null}
      {!data.auth.ok ? <div className="ai-banner error" role="alert">
        <strong>agy 登录凭据已过期或未登录（定时分析已自动暂停）</strong>
        <p>{data.auth.message ?? '需要重新登录 Antigravity CLI 订阅账号。'}</p>
        <p className="ai-cmd-hint">请在服务器终端以服务用户重新登录：<code>sudo -u trading-platform HOME=/var/lib/trading-platform agy acp --login</code>，完成后点击右上角「立即分析」验证恢复。</p>
      </div> : null}
    </section>

    {trackedGroups.length ? <section className="panel ai-panel" aria-label="当前跟踪持仓组">
      <div className="panel-h">
        <h2>当前跟踪持仓组<span className="heading-detail">{trackedGroups.length} 组 · {totalTrackedLegs} 腿 · AI 提案允许继续新增不重叠组合</span></h2>
      </div>
      <div className="ai-tracked-grid">
        {trackedGroups.map(group => <div className="ai-tracked-item" key={group.groupId}>
          <div className="tracked-group-head">
            <div className="tracked-group-meta">
              <strong>#{group.groupId}</strong>
              <span>{strategyName(group.mode)}</span>
              {group.originProposal ? <span>来源「{group.originProposal.title}」</span> : group.aiProposalId ? <span>提案 #{group.aiProposalId}</span> : null}
              {group.acceptedAt ? <span>{utcMinute(group.acceptedAt)} UTC</span> : null}
            </div>
            <button type="button" className="button close-button tracked-group-close" disabled={data.account.busy || busyAction !== null} onClick={() => void prepareCloseGroup(group.groupId)}>平仓此组</button>
          </div>
          <div className="tracked-group-legs">
            {group.legs.map(leg => <span className="tracked-leg-chip" key={`${group.groupId}|${leg.symbol}|${leg.side}`}>
              <span className={`order-side ${leg.side === 'Buy' ? 'buy' : 'sell'}`}>{leg.side === 'Buy' ? '买' : '卖'}</span>
              <span>{quantityText(leg.size)} {leg.symbol}</span>
            </span>)}
          </div>
        </div>)}
      </div>
    </section> : null}

    <section className="panel ai-panel" aria-label="当前 AI 提案">
      <div className="panel-h">
        <h2>最新提案{proposal ? <span className="heading-detail">#{proposal.id}</span> : null}</h2>
        <div className="right ai-pill-group">
          {proposal ? <>
            <span className={`ai-pill action-${actionTone}`}>{AI_ACTION_LABEL[proposal.output.action]}</span>
            <span className="ai-pill">{AI_DIRECTION_LABEL[proposal.output.direction]} · {AI_CONFIDENCE_LABEL[proposal.output.confidence]}</span>
            {proposal.crossExpiry ? <span className="ai-pill info">跨到期日组合</span> : null}
            {proposal.riskType ? <span className={`ai-pill ${proposal.riskType === 'naked_short' ? 'warn' : 'ok'}`}>{AI_RISK_TYPE_LABEL[proposal.riskType]}</span> : null}
            <span className={`ai-pill ${proposal.status === 'active' ? 'ok' : proposal.status === 'invalid' ? 'err' : ''}`}>{AI_STATUS_LABEL[proposal.status]}</span>
          </> : null}
        </div>
      </div>

      {!proposal ? <div className="empty">暂无 AI 提案。点击右上角「立即分析」，系统将把当前 Bybit 多到期日期权链、BTC 实际波动率、本账户期权持仓与 EQN 快讯送入 agy 生成提案（绝不自动下单）。</div> : <div className="ai-card-body">
        <div className="ai-title-row">
          <div>
            <h3>{proposal.output.title}</h3>
            <p className="ai-submeta">
              策略：<b>{proposal.output.strategyLabel}</b> · 生成于 {utcMinute(proposal.createdAt)} UTC · 有效期至 {utcMinute(proposal.expiresAt)} UTC · 生成时指数 {proposal.snapshotIndex ? formatNum(proposal.snapshotIndex, 0) : '--'} USD
              {proposal.taskId ? <> · 已关联任务 <a href="#/options/orders">{proposal.taskId}</a></> : null}
            </p>
          </div>
        </div>

        <div className="ai-reasoning-grid">
          <article className="ai-text-box"><h4>市场判断</h4><p>{proposal.output.marketAssessment}</p></article>
          <article className="ai-text-box"><h4>核心逻辑</h4><p>{proposal.output.thesis}</p></article>
          <article className="ai-text-box"><h4>止盈条件</h4><p>{proposal.output.takeProfitCondition}</p></article>
          <article className="ai-text-box"><h4>认错 / 失效条件</h4><p>{proposal.output.invalidationCondition}</p></article>
        </div>
        <p className="ai-risk-note"><strong>风险提示：</strong>{proposal.output.riskNotes}</p>

        {proposal.output.action === 'close' ? <p className="ai-close-target"><strong>平仓目标：</strong>{aiCloseTargetLabel(proposal.output.closeGroupId)}</p> : null}

        {proposal.output.action === 'open' ? <>
          {evaluation ? <div className="ai-kpis">
            <article className="ai-kpi"><span>实时预估净额（含费）</span><strong className={evaluation.estimatedNetUsd >= 0 ? 'profit' : 'loss'}>{signedMoney(evaluation.estimatedNetUsd)}</strong><small>{evaluation.estimatedNetUsd < 0 ? '净支出组合' : '净收入组合'} · 费用 {money(evaluation.estimatedFeeUsd)}</small></article>
            <article className="ai-kpi"><span>保守最大亏损</span><strong className="loss">{evaluation.unboundedLoss ? '无上限' : money(evaluation.maxLossUsd)}</strong><small>{evaluation.hasNakedShort ? '含裸卖腿 · 按保证金上限拦截' : `上限 ${money(live?.effectiveLimits.maxRiskUsd)}`}</small></article>
            <article className="ai-kpi"><span>预留保证金</span><strong>{money(evaluation.estimatedMarginUsd)}</strong><small>上限 {money(live?.effectiveLimits.maxMarginUsd)}（含 {(evaluation.marginBufferPct * 100).toFixed(0)}% 缓冲）</small></article>
            <article className="ai-kpi"><span>组合结构</span><strong>{evaluation.legs.length} 腿 · {evaluation.crossExpiry ? '跨到期日' : '单到期日'}</strong><small>最近到期 {utcTime(evaluation.expiry).slice(0, 11)} UTC{evaluation.crossExpiry ? ` → 最远 ${utcTime(evaluation.maxExpiry).slice(0, 11)} UTC` : ''}</small></article>
          </div> : null}

          <div className="ai-table-wrap" tabIndex={0} role="region" aria-label="AI 提案合约腿明细，可横向滚动">
            <table className="ai-table">
              <thead><tr><th>方向</th><th>合约</th><th>到期 · DTE</th><th className="r">行权价</th><th className="r">数量</th><th className="r">Bid / Ask / Mark</th><th className="r">Δ / IV</th><th className="r">预估费</th><th>腿说明</th></tr></thead>
              <tbody>
                {proposal.output.legs.map(leg => {
                  const liveLeg = evaluation?.legs.find(item => item.symbol === leg.symbol) ?? null;
                  return <tr key={leg.symbol}>
                    <td><span className={`order-side ${leg.side === 'Buy' ? 'buy' : 'sell'}`}>{leg.side === 'Buy' ? '买入' : '卖出'}</span></td>
                    <td className="mono">{leg.symbol}</td>
                    <td className="mono">{liveLeg ? `${utcTime(liveLeg.expiry).slice(0, 11)} · ${formatDte(liveLeg.expiry, data.now)}` : '--'}</td>
                    <td className="r mono">{liveLeg ? liveLeg.strike.toLocaleString('en-US') : '--'}</td>
                    <td className="r mono">{quantityText(leg.qty)}</td>
                    <td className="r mono">{liveLeg ? `${formatNum(liveLeg.bid)} / ${formatNum(liveLeg.ask)} / ${formatNum(liveLeg.mark)}` : '--'}</td>
                    <td className="r mono">{liveLeg ? `${liveLeg.delta.toFixed(3)} / ${(liveLeg.iv * 100).toFixed(1)}%` : '--'}</td>
                    <td className="r mono">{liveLeg ? money(liveLeg.estimatedFeeUsd) : '--'}</td>
                    <td className="ai-msg-cell">{leg.rationale || '--'}</td>
                  </tr>;
                })}
              </tbody>
            </table>
          </div>

          {showPayoff && evaluation ? <AiPayoffSvg evaluation={evaluation} /> : evaluation?.crossExpiry ? <p className="ai-cross-note">跨到期日组合不绘制单到期日内在价值曲线；保守最大亏损按近月到期同步结清远月口径估算，若近月交割后继续持有远月仍存在二次波动与隐波路径风险，且不纳入「收益」页单一到期日综合曲线。</p> : null}
        </> : null}

        {proposal.validationErrors.length ? <div className="ai-banner error" role="status"><strong>生成时被服务端风控拦截</strong><ul>{proposal.validationErrors.map(item => <li key={item}>{item}</li>)}</ul></div> : null}
        {proposal.status !== 'invalid' && live && !live.executable && proposal.output.action !== 'hold' && proposal.output.action !== 'wait' && live.blockers.length ? <div className="ai-banner warn" role="status"><strong>当前暂不可带入下单</strong><ul>{live.blockers.map(item => <li key={item}>{item}</li>)}</ul></div> : null}

        <div className="ai-card-actions">
          {proposal.output.action === 'open' ? (
            <button type="button" className="button primary" disabled={!live?.executable || busyAction !== null} onClick={() => void prepareProposalPlan()}>
              {busyAction === 'plan' ? '正在生成固定方案…' : trackedGroups.length > 0 ? '带入确认框新增开仓' : '带入确认框开仓'}
            </button>
          ) : proposal.output.action === 'close' ? (
            proposal.output.closeGroupId === 'all' && trackedGroups.length > 1 ? (
              trackedGroups.map(group => (
                <button key={group.groupId} type="button" className="button primary" disabled={!live?.executable || busyAction !== null} onClick={() => void prepareProposalPlan(group.groupId)}>
                  {busyAction === 'plan' ? '正在生成固定方案…' : `带入确认框平仓 #${group.groupId}`}
                </button>
              ))
            ) : (
              <button type="button" className="button primary" disabled={!live?.executable || busyAction !== null} onClick={() => void prepareProposalPlan(proposal.output.closeGroupId === 'all' ? trackedGroups[0]?.groupId ?? null : proposal.output.closeGroupId ?? trackedGroups[0]?.groupId ?? null)}>
                {busyAction === 'plan' ? '正在生成固定方案…' : proposal.output.closeGroupId && proposal.output.closeGroupId !== 'all' ? `带入确认框平仓 #${proposal.output.closeGroupId}` : '带入确认框平仓'}
              </button>
            )
          ) : null}
          {proposal.status === 'active' || proposal.status === 'invalid' ? (
            <button type="button" className="button ghost" disabled={busyAction !== null} onClick={() => void ignoreLatest()}>
              {busyAction === 'ignore' ? '处理中…' : '忽略此提案'}
            </button>
          ) : null}
        </div>
      </div>}
    </section>

    {editor ? <details className="panel ai-panel ai-details">
      <summary className="panel-h ai-summary"><h2>AI 提案设置与风控边界</h2><span className="muted">修订 #{editor.baseRevision}{dirty ? ' · 有未保存修改' : ''}{remoteChanged ? ` · 远端已更新至 #${data.revision}` : ''}</span></summary>
      <div className="ai-details-body">
        {(settingsConflict || (remoteChanged && dirty)) ? <div className="ai-banner warn" role="status"><strong>服务端设置已被更新（当前编辑基于修订 #{editor.baseRevision}，远端为 #{data.revision}）</strong><p>为避免覆盖其他会话修改的风控边界，请先点「载入最新设置」后再重新确认保存。</p></div> : null}
        <div className="ai-form-grid">
          <label className="ai-check"><input type="checkbox" disabled={busyAction === 'save' || busyAction === 'reload'} checked={editor.draft.enabled} onChange={e => updateDraft('enabled', e.target.checked)} /><span>启用定时自动分析（只出提案，绝不自动下单）</span></label>
          <label className="ai-check"><input type="checkbox" disabled={busyAction === 'save' || busyAction === 'reload'} checked={editor.draft.notifyFeishu} onChange={e => updateDraft('notifyFeishu', e.target.checked)} /><span>新可执行提案推送飞书提醒</span></label>
          <label className="ai-check"><input type="checkbox" disabled={busyAction === 'save' || busyAction === 'reload'} checked={editor.draft.allowNakedShort} onChange={e => updateDraft('allowNakedShort', e.target.checked)} /><span>允许含裸卖腿提案（如风险逆转，仍受保证金上限拦截）</span></label>
          <label className="ai-field"><span>定时分析间隔（分钟，30–1440）</span><input type="text" inputMode="numeric" disabled={busyAction === 'save' || busyAction === 'reload'} value={editor.draft.intervalMinutes} onChange={e => updateDraft('intervalMinutes', e.target.value)} /></label>
          <label className="ai-field"><span>默认参考数量（BTC）</span><input type="text" inputMode="decimal" disabled={busyAction === 'save' || busyAction === 'reload'} value={editor.draft.defaultQty} onChange={e => updateDraft('defaultQty', e.target.value)} /></label>
          <label className="ai-field"><span>单次分析超时（秒，30–600）</span><input type="text" inputMode="numeric" disabled={busyAction === 'save' || busyAction === 'reload'} value={editor.draft.timeoutSeconds} onChange={e => updateDraft('timeoutSeconds', e.target.value)} /></label>
          <label className="ai-field"><span>AI 最大亏损上限（USD，留空用账户上限 {data.hardLimits.maxRiskUsd}）</span><input type="text" inputMode="decimal" disabled={busyAction === 'save' || busyAction === 'reload'} placeholder={String(data.hardLimits.maxRiskUsd)} value={editor.draft.maxRiskUsd} onChange={e => updateDraft('maxRiskUsd', e.target.value)} /></label>
          <label className="ai-field"><span>AI 保证金上限（USD，留空用账户上限 {data.hardLimits.maxMarginUsd}）</span><input type="text" inputMode="decimal" disabled={busyAction === 'save' || busyAction === 'reload'} placeholder={String(data.hardLimits.maxMarginUsd)} value={editor.draft.maxMarginUsd} onChange={e => updateDraft('maxMarginUsd', e.target.value)} /></label>
          <label className="ai-field"><span>模型名称（留空用 agy 默认模型）</span><input type="text" disabled={busyAction === 'save' || busyAction === 'reload'} placeholder="留空使用默认" value={editor.draft.model} onChange={e => updateDraft('model', e.target.value)} /></label>
          <label className="ai-field"><span>推理档位</span><select disabled={busyAction === 'save' || busyAction === 'reload'} value={editor.draft.effort} onChange={e => updateDraft('effort', e.target.value as AiSettingsDraft['effort'])}>{AI_EFFORT_OPTIONS.map(opt => <option key={opt.value || 'default'} value={opt.value}>{opt.label}</option>)}</select></label>
        </div>
        {settingsError ? <p className="loss" role="status">{settingsError}</p> : null}
        <div className="ai-card-actions">
          <button type="button" className="button primary" disabled={!dirty || busyAction !== null || !data.available} onClick={() => void saveSettings()}>{busyAction === 'save' ? '保存中…' : '保存设置'}</button>
          {(settingsConflict || remoteChanged)
            ? <button type="button" className="button ghost" disabled={busyAction !== null} onClick={() => void reloadLatestSettings()}>{busyAction === 'reload' ? '载入中…' : '载入最新设置'}</button>
            : <button type="button" className="button ghost" disabled={!dirty || busyAction !== null} onClick={() => { setEditor({ baseRevision: editor.baseRevision, baseSettings: editor.baseSettings, draft: aiSettingsToDraft(editor.baseSettings) }); setSettingsError(null); setSettingsConflict(false); }}>撤销修改</button>}
        </div>
      </div>
    </details> : null}

    <details className="panel ai-panel ai-details">
      <summary className="panel-h ai-summary"><h2>提案记忆、历史记录与运行日志</h2><span className="muted">{data.proposals.length} 条提案 · {data.runs.length} 次运行</span></summary>
      <div className="ai-details-body">
        <div className="ai-memory-box">
          <h4>当前注入下次分析的记忆摘要</h4>
          <p><strong>上次判断：</strong>{data.memory.lastThesis ?? '暂无'}</p>
          <p><strong>上次止盈：</strong>{data.memory.lastTakeProfit ?? '暂无'}</p>
          <p><strong>上次失效：</strong>{data.memory.lastInvalidation ?? '暂无'}</p>
        </div>
        <div className="ai-history-block">
          <h4>近期提案</h4>
          {data.proposals.length ? <div className="ai-table-wrap"><table className="ai-table">
            <thead><tr><th>时间 · UTC</th><th>动作</th><th>策略</th><th>合约腿</th><th>状态</th><th>任务</th></tr></thead>
            <tbody>{data.proposals.map(item => <tr key={item.id}>
              <td className="mono">{utcMinute(item.createdAt)}</td>
              <td>{AI_ACTION_LABEL[item.output.action]}</td>
              <td>{item.output.strategyLabel}{item.crossExpiry ? '（跨期）' : ''}</td>
              <td className="ai-msg-cell mono">{item.output.legs.length ? item.output.legs.map(l => `${l.side === 'Buy' ? 'B' : 'S'} ${l.qty} ${l.symbol}`).join(' / ') : item.output.action === 'close' ? (item.output.closeGroupId === 'all' ? '平仓全部' : item.output.closeGroupId ? `平仓 #${item.output.closeGroupId}` : '平仓') : '--'}</td>
              <td>{AI_STATUS_LABEL[item.status]}</td>
              <td className="mono">{item.taskId ?? '--'}</td>
            </tr>)}</tbody>
          </table></div> : <p className="muted">暂无历史提案</p>}
        </div>
        <div className="ai-history-block">
          <h4>近期运行日志</h4>
          {data.runs.length ? <div className="ai-table-wrap"><table className="ai-table">
            <thead><tr><th>时间 · UTC</th><th>触发</th><th>状态</th><th className="r">耗时</th><th className="r">期限 / 快讯</th><th>说明</th></tr></thead>
            <tbody>{data.runs.map(run => <tr key={run.id}>
              <td className="mono">{utcMinute(run.startedAt)}</td>
              <td>{run.trigger === 'scheduled' ? '定时' : '手动'}</td>
              <td>{AI_RUN_STATUS_LABEL[run.status]}</td>
              <td className="r mono">{run.durationMs !== null ? `${(run.durationMs / 1000).toFixed(1)}s` : '--'}</td>
              <td className="r mono">{run.chainExpiries} / {run.newsCount}</td>
              <td className="ai-msg-cell">{run.error ?? (run.proposalId ? `提案 ${run.proposalId}` : '--')}</td>
            </tr>)}</tbody>
          </table></div> : <p className="muted">暂无运行记录</p>}
        </div>
      </div>
    </details>
  </div>;
}
