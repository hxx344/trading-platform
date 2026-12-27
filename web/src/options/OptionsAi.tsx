// Bybit Options AI Proposal tab (#/options/ai): triggers headless `agy` analysis, displays live server-validated
// multi-leg / cross-expiry proposals in a concise decision-first layout, manages schedule & risk guardrails, and
// hands approved plans to OptionsPage's shared PlanDialog for manual live confirmation (never auto-executes).
import './options-ai.css';
import { Fragment, useEffect, useId, useImperativeHandle, useLayoutEffect, useRef, useState } from 'react';
import { api, ApiError } from '../api.ts';
import { money, normalizeTrackedGroups, payoffAt, payoffCurve, quantityText, signedMoney, strategyName, utcMinute, utcTime } from './options-form.ts';
import type { PaneRefreshRef, Plan } from './options-types.ts';
import {
  AI_ACTION_LABEL,
  AI_CONFIDENCE_LABEL,
  AI_DIRECTION_LABEL,
  AI_EFFORT_OPTIONS,
  AI_RISK_TYPE_LABEL,
  AI_RUN_STATUS_LABEL,
  AI_STATUS_LABEL,
  OPTIONS_AI_CANCEL_PATH,
  OPTIONS_AI_PATH,
  OPTIONS_AI_REFRESH_PATH,
  OPTIONS_AI_SETTINGS_PATH,
  aiCanShowPayoff,
  aiCloseTargetLabel,
  aiDraftDirty,
  aiPayoffPreview,
  aiPlanAccess,
  aiPlanBody,
  aiProposalPlanBlocker,
  aiRefreshBlocker,
  aiSettingsSaveBlocker,
  aiSettingsToDraft,
  describeProposalTaskLink,
  effectiveAiProposalStatus,
  formatAiExpiryRemaining,
  formatAiLegLabel,
  formatAiSettingsSummary,
  formatAiSnapshotSummary,
  isPlaceholderNote,
  matchCloseTargetGroups,
  optionsAiIgnorePath,
  parseAiSettingsDraft,
  resolveProposalRun,
  summarizeProposalText,
  type AiSettingsDraft,
} from './options-ai-form.ts';
import type { AiSettings, AiTrackedGroupSummary, CustomComboEvaluation, OptionsAiView } from './options-ai-types.ts';
import { useLiveResource } from '../use-live-resource.ts';
import { optionsAiRead, useAiDeadline } from './options-ai-resource.ts';
import { readFailure } from '../live-resource.ts';

const IDLE_POLL_MS = 10_000;
const RUNNING_POLL_MS = 2_000;
const readAi = optionsAiRead<OptionsAiView>(OPTIONS_AI_PATH);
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

export function OptionsAiPane({ onExpired, onOpenPlan, onChanged, refreshRef, refreshNotice }: {
  onExpired: () => void;
  onOpenPlan: (plan: Plan) => void;
  onChanged: () => void;
  refreshRef: PaneRefreshRef;
  refreshNotice: () => Promise<void>;
}) {
  const [isRunning, setIsRunning] = useState(false);
  const resource = useLiveResource(OPTIONS_AI_PATH, {
    intervalMs: isRunning ? RUNNING_POLL_MS : IDLE_POLL_MS,
    read: readAi,
    onExpired,
  });
  useImperativeHandle(refreshRef, () => resource.refresh, [resource.refresh]);
  const data = resource.data;
  useAiDeadline(data?.requestedAt, data?.now, data?.latest?.proposal.expiresAt);
  const stale = resource.status !== 'ready' || !!resource.error;
  const staleReason = readFailure(resource) ?? (resource.status === 'paused' ? '页面已暂停同步' : '正在重新核对');
  const current = data?.latest;
  const { serverNow, activeId, canStart: canUseProposal } = aiPlanAccess(data, stale, Date.now());
  // The navigation's reminder is read every 30 s on its own; when this tab sees its proposal change (a new analysis,
  // executed, ignored, expired) it re-reads the reminder at once so the dot and the tab mark do not lag behind.
  const latestKey = current ? `${current.proposal.id}:${current.proposal.status}:${serverNow >= current.proposal.expiresAt}` : '';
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
  const [expandedProposals, setExpandedProposals] = useState<ReadonlySet<string>>(() => new Set());
  const toggleProposal = (proposalId: string) => {
    setExpandedProposals(prev => {
      const next = new Set(prev);
      if (next.has(proposalId)) next.delete(proposalId);
      else next.add(proposalId);
      return next;
    });
  };

  const mountedRef = useRef(true);
  const planRef = useRef<{ controller: AbortController; proposalId: string | null } | null>(null);
  // An independent group close has no proposal to invalidate.
  useLayoutEffect(() => {
    const plan = planRef.current;
    if (plan && (stale || (plan.proposalId !== null && plan.proposalId !== activeId))) plan.controller.abort();
  }, [stale, activeId]);
  useLayoutEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      planRef.current?.controller.abort();
      planRef.current = null;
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
      setNotice({ tone: 'info', text: `已启动 agy 分析（${result.runId}），完成后自动刷新。` });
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

  async function preparePlanWithBody(body: Record<string, unknown>, proposalId: string | null = null) {
    const expired = () => proposalId !== null && aiPlanAccess(data, stale, Date.now()).activeId !== proposalId;
    if (stale || expired()) return;
    planRef.current?.controller.abort();
    const controller = new AbortController();
    planRef.current = { controller, proposalId };
    setBusyAction('plan');
    setNotice(null);
    try {
      const created = await api<Plan>('/api/options/plans', { body, timeoutMs: WRITE_TIMEOUT_MS, signal: controller.signal });
      if (!mountedRef.current || controller.signal.aborted || expired()) return;
      onOpenPlan(created);
    } catch (error) {
      if (!mountedRef.current || controller.signal.aborted) return;
      setNotice({ tone: 'error', text: `方案未生成：${errorText(error)}` });
      if (error instanceof ApiError && error.status === 401) onExpired();
      void resource.refresh();
    } finally {
      if (planRef.current?.controller === controller) planRef.current = null;
      if (mountedRef.current) setBusyAction(null);
    }
  }

  async function prepareProposalPlan(targetGroupId?: string | null) {
    const latest = data?.latest?.proposal;
    if (!latest || !canUseProposal) return;
    const body = aiPlanBody(latest, targetGroupId);
    if (!body) return;
    await preparePlanWithBody(body, latest.id);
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
      void refreshNotice();
      if (!mountedRef.current) return;
      seenLatest.current = null;
      setNotice({ tone: 'info', text: `已忽略提案 #${latest.id}。` });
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

  function reloadLatestSettings() {
    if (savingOrReloadingRef.current) return;
    savingOrReloadingRef.current = true;
    setBusyAction('reload');
    setSettingsError(null);
    void resource.refresh();
  }

  // Adopt the result of the shared GET, so a settings reload cannot overwrite a newer poll or revive
  // an offline proposal. A failed reload leaves the user's draft intact.
  useEffect(() => {
    if (busyAction !== 'reload' || resource.status === 'loading') return;
    if (resource.status === 'ready' && data) {
      setEditor({ baseRevision: data.revision, baseSettings: data.settings, draft: aiSettingsToDraft(data.settings) });
      setSettingsConflict(false);
      setNotice({ tone: 'info', text: '已载入服务端最新设置。' });
    } else {
      setSettingsError(`载入最新设置失败：${staleReason}`);
    }
    setBusyAction(null);
  }, [busyAction, data, resource.status, staleReason]);

  const updateDraft = <K extends keyof AiSettingsDraft>(key: K, value: AiSettingsDraft[K]) => {
    setEditor(prev => prev ? { ...prev, draft: { ...prev.draft, [key]: value } } : prev);
    setSettingsError(null);
  };

  if (!data && (resource.error || resource.status === 'offline' || resource.status === 'paused')) {
    return <div className="tab-pane"><section className="panel ai-panel"><div className="empty">AI 提案读取失败：{staleReason}</div></section></div>;
  }
  if (!data) {
    return <div className="tab-pane"><section className="panel ai-panel"><div className="empty" role="status">正在读取 AI 提案状态…</div></section></div>;
  }

  const latest = data.latest;
  const proposal = latest?.proposal ?? null;
  const live = latest?.live ?? null;
  const evaluation = live?.evaluation ?? null;
  const lastRun = data.runs[0] ?? null;
  const action = proposal?.output.action ?? null;
  const actionTone = action === 'open' ? 'open' : action === 'close' ? 'close' : action === 'hold' ? 'hold' : 'wait';
  const showPayoff = proposal ? aiCanShowPayoff(proposal, evaluation) : false;
  const payoffCurveData = showPayoff && evaluation ? payoffCurve(aiPayoffPreview(evaluation)) : null;
  const trackedGroups: AiTrackedGroupSummary[] = data.account.trackedGroups
    ?? normalizeTrackedGroups({ tracked: data.account.tracked }).map(group => ({ ...group, originProposal: null }));
  const totalTrackedLegs = trackedGroups.reduce((sum, group) => sum + group.legs.length, 0);

  const expiryInfo = proposal ? formatAiExpiryRemaining(proposal.expiresAt, serverNow) : null;
  const effectiveStatus = proposal ? effectiveAiProposalStatus(proposal, serverNow) : null;
  const thesisSum = proposal ? summarizeProposalText(proposal.output.thesis, 110) : null;
  const marketSum = proposal ? summarizeProposalText(proposal.output.marketAssessment, 110) : null;
  const tpSum = proposal ? summarizeProposalText(proposal.output.takeProfitCondition, 64) : null;
  const invSum = proposal ? summarizeProposalText(proposal.output.invalidationCondition, 64) : null;
  const riskSum = proposal ? summarizeProposalText(proposal.output.riskNotes, 64) : null;
  const hasTp = proposal ? !isPlaceholderNote(proposal.output.takeProfitCondition) : false;
  const hasInv = proposal ? !isPlaceholderNote(proposal.output.invalidationCondition) : false;
  const hasRisk = proposal ? !isPlaceholderNote(proposal.output.riskNotes) : false;
  const hasMarket = proposal ? !isPlaceholderNote(proposal.output.marketAssessment) : false;
  const closeTargets = proposal ? matchCloseTargetGroups(proposal, trackedGroups) : [];
  const closeTargetIds = new Set(closeTargets.map(group => group.groupId));
  const isMultiCloseAll = action === 'close' && proposal?.output.closeGroupId === 'all' && trackedGroups.length > 1;
  const isNakedRisk = Boolean(evaluation?.hasNakedShort || proposal?.riskType === 'naked_short');

  const legRows = proposal ? proposal.output.legs.map(leg => {
    const liveLeg = evaluation?.legs.find(item => item.symbol === leg.symbol) ?? null;
    return {
      leg,
      liveLeg,
      label: formatAiLegLabel(leg.symbol, liveLeg?.expiry ?? null, liveLeg?.strike ?? null, data.now),
      note: summarizeProposalText(leg.rationale, 48),
    };
  }) : [];

  const waitTrigger = action === 'wait' ? (hasInv ? invSum : hasTp ? tpSum : null) : null;
  const waitSecondaryTp = action === 'wait' && hasInv && hasTp;
  const hasTruncatedLegacy = Boolean(
    thesisSum?.truncated
    || ((action === 'open' || action === 'hold') && ((hasTp && tpSum?.truncated) || (hasInv && invSum?.truncated)))
    || ((action === 'open' || action === 'close') && hasRisk && riskSum?.truncated)
    || (action === 'wait' && waitTrigger?.truncated)
    || legRows.some(row => row.note.truncated),
  );
  const showDetailsFold = Boolean(
    proposal && (
      hasMarket
      || hasTruncatedLegacy
      || (action === 'close' && (hasTp || hasInv))
      || ((action === 'hold' || action === 'wait') && hasRisk)
      || waitSecondaryTp
    ),
  );
  const takeawayText = thesisSum?.preview || marketSum?.preview || '';
  const showPrimaryCta = action === 'open' || (action === 'close' && !isMultiCloseAll);
  const canIgnore = proposal !== null && (proposal.status === 'active' || proposal.status === 'invalid');
  const refreshReason = aiRefreshBlocker({
    stale,
    staleReason,
    busyAction,
    available: data.available,
    storeError: data.storeError,
    marketStale: data.market.stale,
  });
  const cancelReason = busyAction === 'cancel' ? '正在中止分析' : busyAction !== null ? '另一项操作进行中' : stale ? staleReason : null;
  const proposalPlanReason = aiProposalPlanBlocker(data, stale, staleReason, Date.now(), busyAction);
  const ignoreReason = busyAction === 'ignore' ? '正在忽略提案' : busyAction !== null ? '另一项操作进行中' : stale ? staleReason : null;
  const trackedCloseReason = busyAction !== null ? '另一项操作进行中' : data.account.busy ? '有任务或订单未结束' : stale ? staleReason : null;
  const settingsSaveReason = aiSettingsSaveBlocker({ stale, staleReason, dirty, busyAction, available: data.available });
  const settingsRevertReason = busyAction !== null ? '另一项操作进行中' : !dirty ? '尚未修改设置' : null;

  return <div className="tab-pane ai-stack">
    <section className="panel ai-panel ai-toolbar-panel" aria-label="AI 提案控制栏">
      <div className="ai-toolbar-head">
        <div className="ai-toolbar-left">
          <div className="ai-toolbar-title">
            <h2>AI 期权提案</h2>
            <span className={`ai-pill ${stale ? 'warn' : data.running ? 'info' : !data.auth.ok || !data.available ? 'err' : 'ok'}`}>
              {resource.resuming ? resource.status === 'paused' ? '已暂停同步' : '上次快照' : stale ? '数据陈旧' : data.running
                ? `分析中 · ${data.running.trigger === 'scheduled' ? '定时' : '手动'} ${utcTime(data.running.startedAt).slice(6)} UTC`
                : !data.available ? '存储异常' : !data.auth.ok ? '凭据过期' : '就绪'}
            </span>
          </div>
          <div className="ai-status-bar">
            <span className={`ai-meta-chip${data.market.stale ? ' warn' : ''}`}>
              BTC {data.market.index ? formatNum(data.market.index, 0) : '--'}{data.market.stale ? ' · 行情旧' : ''}
            </span>
            <span className="ai-meta-chip">
              {trackedGroups.length
                ? `跟踪 ${trackedGroups.length} 组（${totalTrackedLegs} 腿）`
                : data.account.positionCount ? `${data.account.positionCount} 笔未跟踪持仓` : '当前空仓'}
            </span>
            <span className="ai-meta-chip">
              {data.settings.enabled
                ? `定时每 ${data.settings.intervalMinutes}m${data.nextRunAt ? ` · 下次 ${utcMinute(data.nextRunAt)} UTC` : ''}`
                : '仅手动触发'}
            </span>
          </div>
        </div>
        <div className="ai-actions-row">
          {data.running
            ? <button type="button" className="button stop-execution" disabled={cancelReason !== null} title={cancelReason ?? undefined} onClick={() => void triggerCancel(data.running!.runId)}>{busyAction === 'cancel' ? '正在中止…' : '中止分析'}</button>
            : <button type="button" className="button primary" disabled={refreshReason !== null} title={refreshReason ?? undefined} onClick={() => void triggerRefresh()}>{busyAction === 'refresh' ? '正在启动…' : '立即分析'}</button>}
        </div>
      </div>
      {stale && !resource.resuming ? <div className="ai-banner warn" role="status">{staleReason}。以下为上次同步的 AI 提案和持仓，刷新成功后才能带入确认框。</div> : null}
      {notice ? <p className={`ai-notice${notice.tone === 'error' ? ' error' : ''}`} role="status">{notice.text}</p> : null}
      {!data.available ? <div className="ai-banner error" role="alert"><strong>AI 提案存储不可用</strong><p>{data.storeError ?? 'options-ai.sqlite 无法打开'}；原有 Bybit 期权交易不受影响。</p></div> : null}
      {!data.auth.ok ? <div className="ai-banner error" role="alert">
        <strong>agy 登录凭据已过期或未登录（定时分析已自动暂停）</strong>
        <p>{data.auth.message ?? '需要重新登录 Antigravity CLI 订阅账号。'}</p>
        <p className="ai-cmd-hint">请在服务器终端以服务用户重新登录：<code>sudo -u trading-platform HOME=/var/lib/trading-platform agy acp --login</code>，完成后点击「立即分析」恢复。</p>
      </div> : null}
    </section>

    <section className="panel ai-panel ai-hero-panel" data-action={actionTone} data-status={effectiveStatus ?? 'empty'} aria-label="当前 AI 提案">
      {!proposal ? <div className="empty">暂无 AI 提案。点击右上角「立即分析」，系统将结合 Bybit 期权链与本账户持仓生成简洁提案（仅手动确认，绝不自动下单）。</div> : <div className="ai-card-body">
        <div className="ai-hero-head">
          <div className="ai-hero-main">
            <div className="ai-verdict-row">
              <span className={`ai-verdict-badge action-${actionTone}`}>{AI_ACTION_LABEL[proposal.output.action]}</span>
              {effectiveStatus ? <span className={`ai-pill ${effectiveStatus === 'active' ? 'ok' : effectiveStatus === 'invalid' || effectiveStatus === 'expired' ? 'err' : ''}`}>{AI_STATUS_LABEL[effectiveStatus]}</span> : null}
              {action === 'open' && proposal.riskType ? <span className={`ai-pill ${proposal.riskType === 'naked_short' ? 'warn' : proposal.riskType === 'calendar_covered' ? 'info' : ''}`}>{AI_RISK_TYPE_LABEL[proposal.riskType]}</span> : null}
            </div>
            <h3 className="ai-hero-title">{proposal.output.title}</h3>
            <p className="ai-submeta">
              <b>{proposal.output.strategyLabel}</b>
              <span>{AI_DIRECTION_LABEL[proposal.output.direction]} · {AI_CONFIDENCE_LABEL[proposal.output.confidence]}</span>
              {expiryInfo ? <span className={expiryInfo.expired ? 'loss' : ''}>{expiryInfo.text}</span> : null}
              <span>{utcMinute(proposal.createdAt)} UTC</span>
              {proposal.snapshotIndex ? <span>指数 {formatNum(proposal.snapshotIndex, 0)}</span> : null}
              <span className="mono">#{proposal.id}</span>
              {proposal.taskId ? <span>任务 <a href="#/options/orders">{proposal.taskId}</a></span> : null}
            </p>
          </div>
          {showPrimaryCta || canIgnore ? <div className="ai-hero-cta">
            {action === 'open' ? (
              <button type="button" className="button primary" disabled={!canUseProposal || busyAction !== null} title={(!canUseProposal || busyAction !== null) ? (proposalPlanReason ?? '当前暂不可带入下单') : undefined} onClick={() => void prepareProposalPlan()}>
                {busyAction === 'plan' ? '生成方案中…' : trackedGroups.length > 0 ? '带入确认框新增开仓' : '带入确认框开仓'}
              </button>
            ) : action === 'close' && !isMultiCloseAll ? (
              <button type="button" className="button primary" disabled={!canUseProposal || busyAction !== null} title={(!canUseProposal || busyAction !== null) ? (proposalPlanReason ?? '当前暂不可带入下单') : undefined} onClick={() => void prepareProposalPlan(proposal.output.closeGroupId === 'all' ? trackedGroups[0]?.groupId ?? null : proposal.output.closeGroupId ?? trackedGroups[0]?.groupId ?? null)}>
                {busyAction === 'plan' ? '生成方案中…' : proposal.output.closeGroupId && proposal.output.closeGroupId !== 'all' ? `带入确认框平仓 #${proposal.output.closeGroupId}` : '带入确认框平仓'}
              </button>
            ) : null}
            {canIgnore ? (
              <button type="button" className="button ghost" disabled={ignoreReason !== null} title={ignoreReason ?? undefined} onClick={() => void ignoreLatest()}>
                {busyAction === 'ignore' ? '处理中…' : '忽略此提案'}
              </button>
            ) : null}
          </div> : null}
        </div>

        {proposal.validationErrors.length ? <div className="ai-banner error" role="status"><strong>生成时被服务端风控拦截</strong><ul>{proposal.validationErrors.map(item => <li key={item}>{item}</li>)}</ul></div> : null}
        {proposal.status !== 'invalid' && live && !live.executable && (action === 'open' || action === 'close') && live.blockers.length ? <div className="ai-banner warn" role="status"><strong>当前暂不可带入下单</strong><ul>{live.blockers.map(item => <li key={item}>{item}</li>)}</ul></div> : null}

        {takeawayText ? <div className="ai-takeaway">
          <span className="ai-takeaway-label">核心结论</span>
          <p>{takeawayText}</p>
        </div> : null}

        {action === 'open' ? <>
          {evaluation ? <div className="ai-kpis">
            <article className="ai-kpi">
              <span>预估净额（含费）</span>
              <strong className={evaluation.estimatedNetUsd >= 0 ? 'profit' : 'loss'}>{signedMoney(evaluation.estimatedNetUsd)}</strong>
              <small>{evaluation.estimatedNetUsd < 0 ? '净支出' : '净收入'} · 费 {money(evaluation.estimatedFeeUsd)}</small>
            </article>
            <article className="ai-kpi">
              <span>{evaluation.crossExpiry ? '结构与到期' : '最大收益'}</span>
              {evaluation.crossExpiry ? (
                <>
                  <strong>{evaluation.legs.length} 腿 · 跨到期日</strong>
                  <small>{utcTime(evaluation.expiry).slice(0, 11)} → {utcTime(evaluation.maxExpiry).slice(0, 11)} UTC</small>
                </>
              ) : (
                <>
                  <strong className="profit">{evaluation.maxProfitUsd === null ? '无上限' : money(evaluation.maxProfitUsd)}</strong>
                  <small>{payoffCurveData && payoffCurveData.breakevens.length ? `盈亏平衡 ${payoffCurveData.breakevens.map(p => Math.round(p).toLocaleString('en-US')).join(' / ')}` : `${evaluation.legs.length} 腿 · ${utcTime(evaluation.expiry).slice(0, 11)} UTC`}</small>
                </>
              )}
            </article>
            <article className="ai-kpi">
              <span>保守最大亏损</span>
              <strong className="loss">{evaluation.unboundedLoss ? '无上限' : money(evaluation.maxLossUsd)}</strong>
              <small>{evaluation.hasNakedShort ? '含裸卖 · 按保证金拦截' : `上限 ${money(live?.effectiveLimits.maxRiskUsd)}`}</small>
            </article>
            <article className="ai-kpi">
              <span>预留保证金</span>
              <strong>{money(evaluation.estimatedMarginUsd)}</strong>
              <small>上限 {money(live?.effectiveLimits.maxMarginUsd)}（含 {(evaluation.marginBufferPct * 100).toFixed(0)}% 缓冲）</small>
            </article>
          </div> : null}

          <div className="ai-table-wrap" tabIndex={0} role="region" aria-label="AI 提案合约腿明细，可横向滚动">
            <table className="ai-table ai-legs-table">
              <thead><tr><th>方向</th><th>合约与用途</th><th className="r">数量</th><th className="r">参考价 / 买一卖一</th><th className="r">Δ / IV</th></tr></thead>
              <tbody>
                {legRows.map(({ leg, liveLeg, label, note }) => <tr key={leg.symbol}>
                  <td><span className={`order-side ${leg.side === 'Buy' ? 'buy' : 'sell'}`}>{leg.side === 'Buy' ? '买入' : '卖出'}</span></td>
                  <td className="ai-leg-cell">
                    <div className="ai-leg-main">
                      <strong>{label.title}</strong>
                      {label.dte ? <span className="ai-leg-dte">{label.dte}</span> : null}
                    </div>
                    {label.subtitle ? <div className="ai-leg-sub mono">{label.subtitle}</div> : null}
                    {note.preview ? <div className="ai-leg-note">{note.preview}</div> : null}
                  </td>
                  <td className="r mono">{quantityText(leg.qty)}</td>
                  <td className="r mono">
                    {liveLeg ? <>
                      <div className="ai-price-main">{formatNum(liveLeg.mark)}</div>
                      <div className="ai-price-sub">{formatNum(liveLeg.bid)} / {formatNum(liveLeg.ask)}</div>
                    </> : '--'}
                  </td>
                  <td className="r mono">{liveLeg ? `${liveLeg.delta.toFixed(2)} / ${(liveLeg.iv * 100).toFixed(1)}%` : '--'}</td>
                </tr>)}
              </tbody>
            </table>
          </div>

          {hasTp || hasInv || hasRisk ? <div className="ai-rules-strip">
            {hasTp && tpSum ? <div className="ai-rule-row"><span className="ai-rule-tag tp">止盈</span><p>{tpSum.preview}</p></div> : null}
            {hasInv && invSum ? <div className="ai-rule-row"><span className="ai-rule-tag inv">失效</span><p>{invSum.preview}</p></div> : null}
            {hasRisk && riskSum ? <div className={`ai-rule-row${isNakedRisk ? ' warn' : ''}`}><span className={`ai-rule-tag ${isNakedRisk ? 'warn' : 'risk'}`}>风险</span><p>{riskSum.preview}</p></div> : null}
          </div> : null}

          {showPayoff && evaluation ? <AiPayoffSvg evaluation={evaluation} /> : evaluation?.crossExpiry ? <p className="ai-cross-note">跨到期日组合不画单到期盈亏图；保守最大亏损按近月到期同步结清估算，不纳入收益页单到期综合曲线。</p> : null}
        </> : null}

        {action === 'close' ? <>
          <div className="ai-close-target">
            <div className="ai-close-target-head"><strong>平仓目标：</strong><span>{aiCloseTargetLabel(proposal.output.closeGroupId)}</span></div>
            {closeTargets.length ? <div className="ai-close-target-list">
              {closeTargets.map(group => <div className="ai-close-target-row" key={group.groupId}>
                <div className="ai-close-target-info">
                  <div className="tracked-group-meta">
                    <strong>#{group.groupId}</strong>
                    <span>{strategyName(group.mode)}</span>
                    {group.originProposal ? <span>「{group.originProposal.title}」</span> : null}
                  </div>
                  <div className="tracked-group-legs">
                    {group.legs.map(leg => <span className="tracked-leg-chip" key={`${group.groupId}|${leg.symbol}|${leg.side}`}>
                      <span className={`order-side ${leg.side === 'Buy' ? 'buy' : 'sell'}`}>{leg.side === 'Buy' ? '买' : '卖'}</span>
                      <span>{quantityText(leg.size)} {leg.symbol}</span>
                    </span>)}
                  </div>
                </div>
                {isMultiCloseAll ? <button type="button" className="button primary ai-inline-cta" disabled={!canUseProposal || busyAction !== null} title={(!canUseProposal || busyAction !== null) ? (proposalPlanReason ?? '当前暂不可带入下单') : undefined} onClick={() => void prepareProposalPlan(group.groupId)}>
                  {busyAction === 'plan' ? '生成方案中…' : `带入确认框平仓 #${group.groupId}`}
                </button> : null}
              </div>)}
            </div> : null}
          </div>
          {hasRisk && riskSum ? <div className="ai-rules-strip"><div className="ai-rule-row"><span className="ai-rule-tag risk">风险</span><p>{riskSum.preview}</p></div></div> : null}
        </> : null}

        {action === 'hold' && (hasTp || hasInv) ? <div className="ai-rules-strip">
          {hasTp && tpSum ? <div className="ai-rule-row"><span className="ai-rule-tag tp">止盈</span><p>{tpSum.preview}</p></div> : null}
          {hasInv && invSum ? <div className="ai-rule-row"><span className="ai-rule-tag inv">失效</span><p>{invSum.preview}</p></div> : null}
        </div> : null}

        {action === 'wait' && waitTrigger ? <div className="ai-rules-strip">
          <div className="ai-rule-row"><span className="ai-rule-tag watch">观察条件</span><p>{waitTrigger.preview}</p></div>
        </div> : null}

        {showDetailsFold ? <details className="ai-subfold">
          <summary><span>{hasTruncatedLegacy ? '展开完整分析与市场研判' : '查看市场研判'}</span><span className="muted">按需展开</span></summary>
          <div className="ai-subfold-body">
            {hasMarket && marketSum ? <div className="ai-fold-item"><h4>市场判断</h4><p>{marketSum.full}</p></div> : null}
            {thesisSum?.truncated ? <div className="ai-fold-item"><h4>完整核心逻辑</h4><p>{thesisSum.full}</p></div> : null}
            {hasTp && tpSum && (tpSum.truncated || action === 'close' || waitSecondaryTp) ? <div className="ai-fold-item"><h4>止盈条件</h4><p>{tpSum.full}</p></div> : null}
            {hasInv && invSum && (invSum.truncated || action === 'close') ? <div className="ai-fold-item"><h4>认错 / 失效条件</h4><p>{invSum.full}</p></div> : null}
            {hasRisk && riskSum && (riskSum.truncated || action === 'hold' || action === 'wait') ? <div className="ai-fold-item"><h4>风险提示</h4><p>{riskSum.full}</p></div> : null}
            {legRows.some(row => row.note.truncated) ? <div className="ai-fold-item">
              <h4>合约腿完整说明</h4>
              <ul>{legRows.filter(row => row.note.full).map(row => <li key={row.leg.symbol}><span className="mono">{row.leg.symbol}</span>：{row.note.full}</li>)}</ul>
            </div> : null}
          </div>
        </details> : null}
      </div>}
    </section>

    {trackedGroups.length ? <section className="panel ai-panel" aria-label="当前跟踪持仓组">
      <div className="panel-h">
        <h2>当前跟踪持仓组<span className="heading-detail">{trackedGroups.length} 组 · {totalTrackedLegs} 腿 · 支持新增不重叠组合</span></h2>
      </div>
      <div className="ai-tracked-grid">
        {trackedGroups.map(group => {
          const targeted = closeTargetIds.has(group.groupId);
          return <div className={`ai-tracked-item${targeted ? ' is-target' : ''}`} key={group.groupId}>
            <div className="tracked-group-head">
              <div className="tracked-group-meta">
                <strong>#{group.groupId}</strong>
                <span>{strategyName(group.mode)}</span>
                {targeted ? <span className="ai-pill warn">提案建议平仓</span> : null}
                {group.originProposal ? <span>来源「{group.originProposal.title}」</span> : group.aiProposalId ? <span>提案 #{group.aiProposalId}</span> : null}
                {group.acceptedAt ? <span>{utcMinute(group.acceptedAt)} UTC</span> : null}
              </div>
              <button type="button" className="button close-button tracked-group-close" disabled={trackedCloseReason !== null} title={trackedCloseReason ?? undefined} onClick={() => void prepareCloseGroup(group.groupId)}>平仓此组</button>
            </div>
            <div className="tracked-group-legs">
              {group.legs.map(leg => <span className="tracked-leg-chip" key={`${group.groupId}|${leg.symbol}|${leg.side}`}>
                <span className={`order-side ${leg.side === 'Buy' ? 'buy' : 'sell'}`}>{leg.side === 'Buy' ? '买' : '卖'}</span>
                <span>{quantityText(leg.size)} {leg.symbol}</span>
              </span>)}
            </div>
          </div>;
        })}
      </div>
    </section> : null}

    {editor ? <details className="panel ai-panel ai-details">
      <summary className="panel-h ai-summary"><h2>AI 提案设置与风控边界</h2><span className="muted">{formatAiSettingsSummary(editor.baseSettings, editor.baseRevision)}{dirty ? ' · 有未保存修改' : ''}{remoteChanged ? ` · 远端已更新至 #${data.revision}` : ''}</span></summary>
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
          <button type="button" className="button primary" disabled={settingsSaveReason !== null} title={settingsSaveReason ?? undefined} onClick={() => void saveSettings()}>{busyAction === 'save' ? '保存中…' : '保存设置'}</button>
          {(settingsConflict || remoteChanged)
            ? <button type="button" className="button ghost" disabled={busyAction !== null} title={busyAction !== null ? '另一项操作进行中' : undefined} onClick={() => void reloadLatestSettings()}>{busyAction === 'reload' ? '载入中…' : '载入最新设置'}</button>
            : <button type="button" className="button ghost" disabled={settingsRevertReason !== null} title={settingsRevertReason ?? undefined} onClick={() => { setEditor({ baseRevision: editor.baseRevision, baseSettings: editor.baseSettings, draft: aiSettingsToDraft(editor.baseSettings) }); setSettingsError(null); setSettingsConflict(false); }}>撤销修改</button>}
        </div>
      </div>
    </details> : null}

    <details className="panel ai-panel ai-details">
      <summary className="panel-h ai-summary"><h2>运行状态、记忆与历史记录</h2><span className="muted">{data.proposals.length} 条提案 · {data.runs.length} 次运行</span></summary>
      <div className="ai-details-body">
        <div className="ai-runtime-meta">
          <span className="ai-pill">Bybit {data.account.account} · {data.account.positionCount} 笔持仓</span>
          <span className="ai-pill">{data.news.configured ? (data.news.available === false ? 'EQN 快讯暂不可用' : 'EQN 快讯已接入') : 'EQN 快讯未启用'}</span>
          <span className="ai-pill">{lastRun ? `上次 ${utcTime(lastRun.startedAt)} UTC · ${AI_RUN_STATUS_LABEL[lastRun.status]}${lastRun.durationMs !== null ? ` (${(lastRun.durationMs / 1000).toFixed(1)}s)` : ''}` : '尚无运行记录'}</span>
          <span className="ai-pill">{data.provider}{data.settings.model ? ` · ${data.settings.model}` : ''}</span>
        </div>
        <div className="ai-memory-box">
          <h4>下次分析参考记忆</h4>
          <p><strong>上次判断：</strong>{data.memory.lastThesis ?? '暂无'}</p>
          <p><strong>上次止盈：</strong>{data.memory.lastTakeProfit ?? '暂无'}</p>
          <p><strong>上次失效：</strong>{data.memory.lastInvalidation ?? '暂无'}</p>
        </div>
        <div className="ai-history-block">
          <h4>近期提案</h4>
          {data.proposals.length ? <div className="ai-table-wrap" tabIndex={0} role="region" aria-label="近期 AI 提案历史表，可横向滚动"><table className="ai-table ai-proposals-table">
            <thead><tr><th>时间 · UTC</th><th>动作</th><th>策略</th><th>合约腿</th><th>状态</th><th>任务</th><th>详情</th></tr></thead>
            <tbody>{data.proposals.map(item => {
              const expanded = expandedProposals.has(item.id);
              const detailId = `ai-proposal-detail-${item.id}`;
              const rowStatus = effectiveAiProposalStatus(item, serverNow);
              const snapshotInfo = formatAiSnapshotSummary(item.snapshotIndex, item.snapshotAt);
              const runInfo = resolveProposalRun(item, data.runs);
              const taskInfo = describeProposalTaskLink(item);
              const refTime = item.snapshotAt ?? item.createdAt;
              return <Fragment key={item.id}>
                <tr className={expanded ? 'ai-history-row is-expanded' : 'ai-history-row'}>
                  <td className="mono">{utcMinute(item.createdAt)}</td>
                  <td>{AI_ACTION_LABEL[item.output.action]}</td>
                  <td>{item.output.strategyLabel}{item.crossExpiry ? '（跨期）' : ''}</td>
                  <td className="ai-msg-cell mono">{item.output.legs.length ? item.output.legs.map(l => `${l.side === 'Buy' ? 'B' : 'S'} ${l.qty} ${l.symbol}`).join(' / ') : item.output.action === 'close' ? (item.output.closeGroupId === 'all' ? '平仓全部' : item.output.closeGroupId ? `平仓 #${item.output.closeGroupId}` : '平仓') : '--'}</td>
                  <td>{AI_STATUS_LABEL[rowStatus]}</td>
                  <td className="mono">{item.taskId ? <a href="#/options/orders">{item.taskId}</a> : '--'}</td>
                  <td><button type="button" className="ai-history-toggle" aria-expanded={expanded} aria-controls={detailId} aria-label={`${expanded ? '收起' : '展开'}提案 #${item.id} 详情`} onClick={() => toggleProposal(item.id)}>{expanded ? '收起' : '展开'}</button></td>
                </tr>
                {expanded ? <tr className="ai-history-detail-row">
                  <td colSpan={7} className="ai-history-detail-cell">
                    <div id={detailId} className="ai-history-detail" role="region" aria-label={`历史提案 #${item.id} 完整只读详情`}>
                      <div className="ai-history-detail-head">
                        <div className="ai-verdict-row">
                          <span className={`ai-verdict-badge action-${item.output.action}`}>{AI_ACTION_LABEL[item.output.action]}</span>
                          <span className={`ai-pill ${rowStatus === 'active' ? 'ok' : rowStatus === 'invalid' || rowStatus === 'expired' ? 'err' : ''}`}>{AI_STATUS_LABEL[rowStatus]}</span>
                          {item.riskType ? <span className={`ai-pill ${item.riskType === 'naked_short' ? 'warn' : item.riskType === 'calendar_covered' ? 'info' : ''}`}>{AI_RISK_TYPE_LABEL[item.riskType]}</span> : null}
                          {item.crossExpiry ? <span className="ai-pill info">跨到期日</span> : null}
                          <span className="ai-pill">{item.trigger === 'scheduled' ? '定时触发' : '手动触发'}</span>
                          <span className="ai-pill">只读记录</span>
                        </div>
                        <h5 className="ai-history-detail-title">{item.output.title || item.output.strategyLabel}</h5>
                        <p className="ai-submeta">
                          <b>{item.output.strategyLabel}</b>
                          <span>{AI_DIRECTION_LABEL[item.output.direction]} · {AI_CONFIDENCE_LABEL[item.output.confidence]}</span>
                          <span className="mono">#{item.id}</span>
                          <span>创建 {utcMinute(item.createdAt)} UTC</span>
                          <span>有效至 {utcMinute(item.expiresAt)} UTC</span>
                          {item.executedAt ? <span>提交执行 {utcMinute(item.executedAt)} UTC</span> : null}
                          {item.ignoredAt ? <span>已忽略 {utcMinute(item.ignoredAt)} UTC</span> : null}
                        </p>
                      </div>

                      {item.validationErrors.length ? <div className="ai-banner error" role="status">
                        <strong>生成时风控拦截原因</strong>
                        <ul>{item.validationErrors.map(err => <li key={err}>{err}</li>)}</ul>
                      </div> : null}

                      {item.output.action === 'close' ? <div className="ai-history-section">
                        <h6>平仓目标</h6>
                        <p>{aiCloseTargetLabel(item.output.closeGroupId)}</p>
                      </div> : null}

                      <div className="ai-history-detail-grid">
                        <div className="ai-history-section">
                          <h6>市场判断</h6>
                          <p>{item.output.marketAssessment.trim() || '未记录'}</p>
                        </div>
                        <div className="ai-history-section">
                          <h6>核心逻辑</h6>
                          <p>{item.output.thesis.trim() || '未记录'}</p>
                        </div>
                        <div className="ai-history-section">
                          <h6>止盈条件</h6>
                          <p>{item.output.takeProfitCondition.trim() || '未记录'}</p>
                        </div>
                        <div className="ai-history-section">
                          <h6>失效 / 认错条件</h6>
                          <p>{item.output.invalidationCondition.trim() || '未记录'}</p>
                        </div>
                        <div className="ai-history-section ai-history-section-wide">
                          <h6>风险提示</h6>
                          <p>{item.output.riskNotes.trim() || '未记录'}</p>
                        </div>
                      </div>

                      {item.output.legs.length ? <div className="ai-history-section">
                        <h6>合约腿与理由（{item.output.legs.length} 腿）</h6>
                        <ul className="ai-history-legs">
                          {item.output.legs.map(leg => {
                            const label = formatAiLegLabel(leg.symbol, null, null, refTime);
                            return <li key={`${item.id}|${leg.symbol}|${leg.side}`}>
                              <div className="ai-history-leg-head">
                                <span className={`order-side ${leg.side === 'Buy' ? 'buy' : 'sell'}`}>{leg.side === 'Buy' ? '买入' : '卖出'}</span>
                                <strong className="mono">{quantityText(leg.qty)} BTC</strong>
                                <span className="mono">{label.title}</span>
                                {label.subtitle ? <span className="ai-history-leg-sym mono">{label.subtitle}</span> : null}
                                {label.dte ? <span className="ai-leg-dte">生成时 DTE {label.dte}</span> : null}
                              </div>
                              <p className="ai-history-leg-rationale">{leg.rationale.trim() || '未填写理由'}</p>
                            </li>;
                          })}
                        </ul>
                      </div> : null}

                      <div className="ai-history-provenance">
                        <div className="ai-history-prov-item">
                          <span>生成时指数快照</span>
                          <strong className="mono">{snapshotInfo.hasSnapshot ? `BTC ${snapshotInfo.indexText}` : snapshotInfo.indexText}</strong>
                          <small>快照时间：{snapshotInfo.atText}（原始盘口与历史上限未单独归档，不以当前行情或设置回填）</small>
                        </div>
                        <div className="ai-history-prov-item">
                          <span>关联执行任务</span>
                          <strong className="mono">{taskInfo.taskId ? <a href="#/options/orders">{taskInfo.taskId}</a> : '无'}</strong>
                          <small>{taskInfo.note}</small>
                        </div>
                        <div className="ai-history-prov-item">
                          <span>关联分析运行</span>
                          <div className="ai-history-run-line">
                            <strong className="mono">{item.runId}</strong>
                            {runInfo.found
                              ? <span className={`ai-pill ${runInfo.run.status === 'succeeded' ? 'ok' : runInfo.run.status === 'failed' || runInfo.run.status === 'auth_expired' ? 'err' : ''}`}>{AI_RUN_STATUS_LABEL[runInfo.run.status]}</span>
                              : <span className="ai-pill warn">{runInfo.missingLabel}</span>}
                          </div>
                          <small>{runInfo.found
                            ? `${runInfo.run.trigger === 'scheduled' ? '定时' : '手动'} · ${utcMinute(runInfo.run.startedAt)} UTC${runInfo.run.durationMs !== null ? ` · ${(runInfo.run.durationMs / 1000).toFixed(1)}s` : ''} · ${runInfo.run.provider}${runInfo.run.model ? ` / ${runInfo.run.model}` : ''} · 期限 ${runInfo.run.chainExpiries} / 快讯 ${runInfo.run.newsCount}${runInfo.run.error ? ` · ${runInfo.run.error}` : ''}`
                            : '关联运行记录已从近期运行列表清理，仅保留提案本身已存档字段。'}</small>
                        </div>
                      </div>
                    </div>
                  </td>
                </tr> : null}
              </Fragment>;
            })}</tbody>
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
