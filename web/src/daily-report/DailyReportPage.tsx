// Platform-wide daily AI report page (#/daily-report): displays archived reports with server-exact net-worth daily
// changes, manages the dedicated Feishu daily-report robot (webhook + optional secret + test card), controls UTC+8
// daily scheduling with optimistic locking (L089), and supports manual trigger / cancellation.
import { ChevronDown } from 'lucide-react';
import { useCallback, useEffect, useRef, useState } from 'react';
import './daily-report.css';
import { api, ApiError } from '../api.ts';
import { useDialogGuard } from '../AppDialog.tsx';
import { readFailure } from '../live-resource.ts';
import { StatePanel } from '../StateViews.tsx';
import { useLiveResource } from '../use-live-resource.ts';
import {
  DAILY_DELIVERY_LABEL,
  DAILY_EFFORT_OPTIONS,
  DAILY_PRIORITY_LABEL,
  DAILY_REPORT_CANCEL_PATH,
  DAILY_REPORT_PATH,
  DAILY_REPORT_ROBOT_PATH,
  DAILY_REPORT_ROBOT_REMOVE_PATH,
  DAILY_REPORT_ROBOT_TEST_PATH,
  DAILY_REPORT_RUN_PATH,
  DAILY_REPORT_SETTINGS_PATH,
  DAILY_RUN_STATUS_LABEL,
  DAILY_STATUS_LABEL,
  DAILY_STATUS_TONE,
  dailyDraftDirty,
  dailyMarketHeading,
  dailyReportDetailPath,
  dailyReportResendPath,
  dailySettingsToDraft,
  emptyRobotDraft,
  formatChinaDateTime,
  formatDuration,
  formatPct,
  formatScheduleUtc8,
  formatUsd,
  hasDailyMarketContent,
  isDailyReportQuiet,
  parseDailyRobotDraft,
  parseDailySettingsDraft,
  partitionDailyStrategySections,
  sortDailyActionItems,
  type DailyReportSettingsDraft,
  type DailyRobotDraft,
} from './daily-report-form.ts';
import type { DailyReportRecord, DailyReportSettings, DailyReportView } from './daily-report-types.ts';

const IDLE_POLL_MS = 10_000;
const RUNNING_POLL_MS = 2_000;
const READ_TIMEOUT_MS = 10_000;
const WRITE_TIMEOUT_MS = 30_000;

const errorText = (error: unknown): string => error instanceof Error ? error.message : String(error);

export function DailyReportPage({ onExpired }: { onExpired: () => void }) {
  const dialog = useDialogGuard();
  const [isRunning, setIsRunning] = useState(false);
  const resource = useLiveResource<DailyReportView>(DAILY_REPORT_PATH, {
    intervalMs: isRunning ? RUNNING_POLL_MS : IDLE_POLL_MS,
    timeoutMs: READ_TIMEOUT_MS,
    onExpired,
  });
  const data = resource.data;
  const serverRunning = Boolean(data?.running);
  useEffect(() => { setIsRunning(serverRunning); }, [serverRunning]);

  const [busy, setBusy] = useState<'run' | 'cancel' | 'save-settings' | 'reload-settings' | 'save-robot' | 'test-robot' | 'remove-robot' | 'resend' | 'load-report' | null>(null);
  const [notice, setNotice] = useState<{ tone: 'info' | 'error'; text: string } | null>(null);

  // Selected archived report (null means follow `data.latest`).
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [selectedRecord, setSelectedRecord] = useState<DailyReportRecord | null>(null);
  const selectedIdRef = useRef<string | null>(null);
  selectedIdRef.current = selectedId;

  // Optimistic-locked settings editor (L089).
  const [editor, setEditor] = useState<{ baseRevision: number; baseSettings: DailyReportSettings; draft: DailyReportSettingsDraft } | null>(null);
  const [settingsError, setSettingsError] = useState<string | null>(null);
  const [settingsConflict, setSettingsConflict] = useState(false);

  // Dedicated robot editor.
  const [robotDraft, setRobotDraft] = useState<DailyRobotDraft>(() => emptyRobotDraft(false, false));
  const [robotInit, setRobotInit] = useState(false);
  const [robotPanelOpen, setRobotPanelOpen] = useState(true);
  const [robotError, setRobotError] = useState<string | null>(null);

  const mountedRef = useRef(true);
  const busyRef = useRef<typeof busy>(null);
  const settingsEditSeqRef = useRef(0);
  const reportAbortRef = useRef<AbortController | null>(null);
  const reloadAbortRef = useRef<AbortController | null>(null);
  const selectSeqRef = useRef(0);
  const setBusySync = useCallback((next: typeof busy) => {
    busyRef.current = next;
    setBusy(next);
  }, []);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      busyRef.current = null;
      selectSeqRef.current += 1;
      reportAbortRef.current?.abort();
      reportAbortRef.current = null;
      reloadAbortRef.current?.abort();
      reloadAbortRef.current = null;
    };
  }, []);

  const cancelReportLoad = useCallback(() => {
    selectSeqRef.current += 1;
    reportAbortRef.current?.abort();
    reportAbortRef.current = null;
    if (busyRef.current === 'load-report') busyRef.current = null;
    setBusy(prev => (prev === 'load-report' ? null : prev));
  }, []);

  const dirty = editor !== null && dailyDraftDirty(editor.draft, editor.baseSettings);
  const dirtyRef = useRef(false);
  dirtyRef.current = dirty;
  const savingSettingsRef = useRef(false);
  savingSettingsRef.current = busy === 'save-settings' || busy === 'reload-settings';
  const remoteChanged = Boolean(editor && data && data.revision > editor.baseRevision);

  useEffect(() => {
    if (!data) return;
    if (!robotInit) {
      setRobotDraft(emptyRobotDraft(data.robot.configured, data.robot.hasSecret));
      setRobotPanelOpen(!data.robot.configured || Boolean(data.robot.error));
      setRobotInit(true);
    } else {
      // If another session removed the robot or cleared its secret while this form was open,
      // normalize disabled checkbox/select states without discarding any typed webhook/secret.
      setRobotDraft(prev => {
        const nextKeepWebhook = data.robot.configured ? prev.keepWebhook : false;
        const canKeepSecret = data.robot.configured && data.robot.hasSecret;
        const nextSecretMode = !canKeepSecret && prev.secretMode !== 'set' ? 'set' : prev.secretMode;
        if (nextKeepWebhook === prev.keepWebhook && nextSecretMode === prev.secretMode) return prev;
        return { ...prev, keepWebhook: nextKeepWebhook, secretMode: nextSecretMode };
      });
    }
    if (savingSettingsRef.current) return;
    if (!editor || (!dirtyRef.current && data.revision > editor.baseRevision)) {
      setEditor({
        baseRevision: data.revision,
        baseSettings: data.settings,
        draft: dailySettingsToDraft(data.settings),
      });
      setSettingsConflict(false);
    }
  }, [data, editor, robotInit]);

  // Keep selectedRecord fresh if latest was updated and matches selectedId.
  useEffect(() => {
    if (!data) return;
    if (selectedId && data.latest && data.latest.id === selectedId) {
      setSelectedRecord(data.latest);
    }
  }, [data, selectedId]);

  const activeReport: DailyReportRecord | null = selectedId
    ? (selectedRecord?.id === selectedId ? selectedRecord : data?.latest ?? null)
    : (data?.latest ?? null);

  const handleAuthError = useCallback((error: unknown): boolean => {
    if (error instanceof ApiError && error.status === 401) {
      onExpired();
      return true;
    }
    return false;
  }, [onExpired]);

  const scrollToReportTop = () => {
    document.querySelector('[data-daily-report-detail]')?.scrollIntoView({ behavior: 'smooth', block: 'start' });
  };

  const handleSelectReport = useCallback(async (id: string) => {
    if (busyRef.current !== null && busyRef.current !== 'load-report') return;
    cancelReportLoad();
    if (data?.latest && data.latest.id === id) {
      setSelectedId(null);
      setSelectedRecord(null);
      scrollToReportTop();
      return;
    }
    const seq = ++selectSeqRef.current;
    const controller = new AbortController();
    reportAbortRef.current = controller;
    setBusySync('load-report');
    setNotice(null);
    try {
      const record = await api<DailyReportRecord>(dailyReportDetailPath(id), {
        signal: controller.signal,
        timeoutMs: READ_TIMEOUT_MS,
      });
      if (!mountedRef.current || seq !== selectSeqRef.current) return;
      setSelectedId(record.id);
      setSelectedRecord(record);
      scrollToReportTop();
    } catch (error) {
      if (!mountedRef.current || seq !== selectSeqRef.current || controller.signal.aborted) return;
      if (handleAuthError(error)) return;
      setNotice({ tone: 'error', text: `读取历史日报失败：${errorText(error)}` });
    } finally {
      if (reportAbortRef.current === controller) reportAbortRef.current = null;
      if (mountedRef.current && seq === selectSeqRef.current && busyRef.current === 'load-report') {
        setBusySync(null);
      }
    }
  }, [cancelReportLoad, data?.latest, handleAuthError, setBusySync]);

  const handleReturnLatest = useCallback(() => {
    cancelReportLoad();
    setSelectedId(null);
    setSelectedRecord(null);
  }, [cancelReportLoad]);

  const handleRun = async () => {
    if (busyRef.current !== null && busyRef.current !== 'load-report') return;
    cancelReportLoad();
    setBusySync('run');
    setNotice(null);
    try {
      const reply = await api<{ started: true; runId: string; reportDate: string }>(DAILY_REPORT_RUN_PATH, { body: {}, timeoutMs: WRITE_TIMEOUT_MS });
      if (!mountedRef.current) return;
      setSelectedId(null);
      setSelectedRecord(null);
      setNotice({ tone: 'info', text: `已启动 ${reply.reportDate} 每日汇报生成（运行编号 ${reply.runId}），完成后将自动刷新归档。` });
      void resource.refresh();
    } catch (error) {
      if (!mountedRef.current) return;
      if (handleAuthError(error)) return;
      setNotice({ tone: 'error', text: `触发生成失败：${errorText(error)}` });
    } finally {
      busyRef.current = null;
      if (mountedRef.current) setBusy(null);
    }
  };

  const handleCancel = async () => {
    if (!data?.running || (busyRef.current !== null && busyRef.current !== 'load-report')) return;
    cancelReportLoad();
    setBusySync('cancel');
    setNotice(null);
    try {
      await api(DAILY_REPORT_CANCEL_PATH, { body: { runId: data.running.runId }, timeoutMs: WRITE_TIMEOUT_MS });
      if (!mountedRef.current) return;
      setNotice({ tone: 'info', text: '已请求中止当前每日汇报生成。' });
      void resource.refresh();
    } catch (error) {
      if (!mountedRef.current) return;
      if (handleAuthError(error)) return;
      setNotice({ tone: 'error', text: `中止失败：${errorText(error)}` });
    } finally {
      busyRef.current = null;
      if (mountedRef.current) setBusy(null);
    }
  };

  const handleSaveSettings = async () => {
    if (!editor || busyRef.current !== null) return;
    const parsed = parseDailySettingsDraft(editor.draft, editor.baseRevision);
    if (!parsed.ok) {
      setSettingsError(parsed.error);
      return;
    }
    const saveSeq = settingsEditSeqRef.current;
    setBusySync('save-settings');
    setSettingsError(null);
    setSettingsConflict(false);
    setNotice(null);
    try {
      const reply = await api<{ revision: number; settings: DailyReportSettings }>(DAILY_REPORT_SETTINGS_PATH, {
        body: parsed.body,
        timeoutMs: WRITE_TIMEOUT_MS,
      });
      if (!mountedRef.current) return;
      setEditor(prev => ({
        baseRevision: reply.revision,
        baseSettings: reply.settings,
        draft: settingsEditSeqRef.current === saveSeq || !prev ? dailySettingsToDraft(reply.settings) : prev.draft,
      }));
      if (data) {
        resource.commit({ ...data, revision: reply.revision, settings: reply.settings });
      }
      setNotice({ tone: 'info', text: `每日汇报设置已保存（${reply.settings.enabled ? `每日 ${formatScheduleUtc8(reply.settings.scheduleHourUtc8, reply.settings.scheduleMinuteUtc8)}` : '定时已关闭'}）。` });
      void resource.refresh();
    } catch (error) {
      if (!mountedRef.current) return;
      if (handleAuthError(error)) return;
      if (error instanceof ApiError && error.status === 409 && error.code === 'config_changed') {
        setSettingsConflict(true);
        void resource.refresh();
      }
      setSettingsError(errorText(error));
    } finally {
      busyRef.current = null;
      if (mountedRef.current) setBusy(null);
    }
  };

  const handleReloadSettings = async () => {
    if (busyRef.current !== null) return;
    reloadAbortRef.current?.abort();
    const controller = new AbortController();
    reloadAbortRef.current = controller;
    setBusySync('reload-settings');
    setSettingsError(null);
    setSettingsConflict(false);
    try {
      const fresh = await api<DailyReportView>(DAILY_REPORT_PATH, {
        signal: controller.signal,
        timeoutMs: READ_TIMEOUT_MS,
      });
      if (!mountedRef.current || controller.signal.aborted) return;
      resource.commit(fresh);
      settingsEditSeqRef.current += 1;
      setEditor({
        baseRevision: fresh.revision,
        baseSettings: fresh.settings,
        draft: dailySettingsToDraft(fresh.settings),
      });
    } catch (error) {
      if (!mountedRef.current || controller.signal.aborted) return;
      if (handleAuthError(error)) return;
      setSettingsError(errorText(error));
    } finally {
      if (reloadAbortRef.current === controller) reloadAbortRef.current = null;
      busyRef.current = null;
      if (mountedRef.current) setBusy(null);
    }
  };

  const handleSaveRobot = async () => {
    if (busyRef.current !== null) return;
    const configured = Boolean(data?.robot.configured);
    const hasSecret = Boolean(data?.robot.hasSecret);
    const parsed = parseDailyRobotDraft(robotDraft, configured, hasSecret);
    if (!parsed.ok) {
      setRobotError(parsed.error);
      return;
    }
    setBusySync('save-robot');
    setRobotError(null);
    setNotice(null);
    try {
      const saved = await api<DailyReportView['robot']>(DAILY_REPORT_ROBOT_PATH, { body: parsed.body, timeoutMs: WRITE_TIMEOUT_MS });
      if (!mountedRef.current) return;
      setRobotDraft(emptyRobotDraft(saved.configured, saved.hasSecret));
      if (data) {
        resource.commit({ ...data, robot: saved });
      }
      setNotice({ tone: 'info', text: `独立飞书日报机器人已保存（${saved.webhookMasked ?? '已配置'}），建议点击「发送测试卡片」验证。` });
      void resource.refresh();
    } catch (error) {
      if (!mountedRef.current) return;
      if (handleAuthError(error)) return;
      setRobotError(errorText(error));
    } finally {
      busyRef.current = null;
      if (mountedRef.current) setBusy(null);
    }
  };

  const handleTestRobot = async () => {
    if (busyRef.current !== null) return;
    setBusySync('test-robot');
    setRobotError(null);
    setNotice(null);
    try {
      await api(DAILY_REPORT_ROBOT_TEST_PATH, { body: {}, timeoutMs: WRITE_TIMEOUT_MS });
      if (!mountedRef.current) return;
      setNotice({ tone: 'info', text: '测试卡片已发送至独立飞书日报机器人，请在对应飞书群核对。' });
    } catch (error) {
      if (!mountedRef.current) return;
      if (handleAuthError(error)) return;
      setRobotError(`测试卡片发送失败：${errorText(error)}`);
    } finally {
      busyRef.current = null;
      if (mountedRef.current) setBusy(null);
    }
  };

  const handleRemoveRobot = async () => {
    if (busyRef.current !== null) return;
    const confirmed = await dialog.confirm(
      '确认移除独立的飞书日报机器人？移除后每日汇报仍会生成并留档，但不再推送飞书。',
      { title: '移除独立飞书日报机器人', confirmLabel: '确认移除', tone: 'danger' },
    );
    if (!confirmed || !dialog.isAlive() || busyRef.current !== null) return;
    setBusySync('remove-robot');
    setRobotError(null);
    setNotice(null);
    try {
      const removed = await api<DailyReportView['robot']>(DAILY_REPORT_ROBOT_REMOVE_PATH, { body: {}, timeoutMs: WRITE_TIMEOUT_MS });
      if (!mountedRef.current) return;
      setRobotDraft(emptyRobotDraft(false, false));
      if (data) {
        resource.commit({ ...data, robot: removed });
      }
      setNotice({ tone: 'info', text: '已移除独立飞书日报机器人配置。' });
      void resource.refresh();
    } catch (error) {
      if (!mountedRef.current) return;
      if (handleAuthError(error)) return;
      setRobotError(errorText(error));
    } finally {
      busyRef.current = null;
      if (mountedRef.current) setBusy(null);
    }
  };

  const handleResend = async (reportId: string) => {
    if (busyRef.current !== null) return;
    setBusySync('resend');
    setNotice(null);
    try {
      const updated = await api<DailyReportRecord>(dailyReportResendPath(reportId), { body: {}, timeoutMs: WRITE_TIMEOUT_MS });
      if (!mountedRef.current) return;
      if (selectedIdRef.current === updated.id) setSelectedRecord(updated);
      setNotice({ tone: 'info', text: `已将 ${updated.reportDate} 日报重新推送至独立飞书日报机器人。` });
      void resource.refresh();
    } catch (error) {
      if (!mountedRef.current) return;
      if (handleAuthError(error)) return;
      setNotice({ tone: 'error', text: `重发飞书卡片失败：${errorText(error)}` });
      // Backend persists deliveryStatus='failed' and deliveryError on push failure; sync view & selected archive
      // under reportAbortRef + selectSeqRef before unlocking controls so no stale response can split state (L089).
      void resource.refresh();
      if (selectedIdRef.current === reportId && selectedIdRef.current !== data?.latest?.id) {
        reportAbortRef.current?.abort();
        const seq = ++selectSeqRef.current;
        const controller = new AbortController();
        reportAbortRef.current = controller;
        try {
          const fresh = await api<DailyReportRecord>(dailyReportDetailPath(reportId), {
            signal: controller.signal,
            timeoutMs: READ_TIMEOUT_MS,
          });
          if (mountedRef.current && seq === selectSeqRef.current && selectedIdRef.current === fresh.id) {
            setSelectedRecord(fresh);
          }
        } catch {
          // Best-effort sync; notice already surfaces the resend failure.
        } finally {
          if (reportAbortRef.current === controller) reportAbortRef.current = null;
        }
      }
    } finally {
      busyRef.current = null;
      if (mountedRef.current) setBusy(null);
    }
  };

  const failure = readFailure(resource);

  if (!data) {
    if (failure) {
      return <StatePanel kind="error" title="读取每日汇报失败" detail={failure} />;
    }
    return <StatePanel kind="loading" title="加载 AI 每日汇报…" />;
  }

  const nw = activeReport?.facts.netWorth ?? null;
  const noDailyBaseline = Boolean(nw?.status === 'ok' && (nw.noSnapshot || nw.dailyChangeUsd === null));
  const sortedActions = activeReport ? sortDailyActionItems(activeReport.output.actionItems) : [];
  const partitionedStrategies = activeReport
    ? partitionDailyStrategySections(activeReport.output.strategySections, activeReport.output.formatVersion)
    : { primary: [], foldedHealthy: [] };
  const activeOutput = activeReport?.output ?? null;
  const execSummaryText = activeOutput?.executiveSummary.trim() ?? '';
  const nwSummaryText = activeOutput?.netWorthSummary.trim() ?? '';
  const yesterdayText = activeOutput?.yesterdayComparison.trim() ?? '';
  const riskNoteText = activeOutput?.riskNotes.trim() ?? '';
  const showSystemInMain = Boolean(activeOutput && activeOutput.systemHealth.status !== 'healthy');
  const hasFoldedSystem = Boolean(
    activeOutput
    && activeOutput.systemHealth.status === 'healthy'
    && (activeOutput.systemHealth.summary.trim() || activeOutput.systemHealth.highlights.length > 0),
  );
  const foldedRoutineCount = partitionedStrategies.foldedHealthy.length + (hasFoldedSystem ? 1 : 0);
  const showMarketSection = Boolean(activeOutput && hasDailyMarketContent(activeOutput.marketAndNews));
  const marketOpps = activeOutput ? activeOutput.marketAndNews.opportunities.filter(s => s.trim().length > 0) : [];
  const marketNews = activeOutput ? activeOutput.marketAndNews.newsHighlights.filter(s => s.trim().length > 0) : [];
  const quietReport = Boolean(activeOutput && isDailyReportQuiet(activeOutput));
  const executionReview = activeReport?.facts.executionReview ?? [];
  const pnlAttribution = activeReport?.facts.pnlAttribution ?? [];
  const strategyOverview = activeReport?.facts.strategyOverview ?? [];
  const hasOverviewWarning = strategyOverview.some(item => item.status === 'warning' || item.status === 'degraded');
  const hasAnyMainBody = Boolean(
    execSummaryText
    || nwSummaryText
    || yesterdayText
    || sortedActions.length > 0
    || executionReview.length > 0
    || showSystemInMain
    || partitionedStrategies.primary.length > 0
    || showMarketSection
    || riskNoteText,
  );
  const hasLiveDelta = Boolean(
    nw?.status === 'ok'
    && !noDailyBaseline
    && nw.adjustedUsd !== null
    && nw.liveAdjustedUsd !== null
    && Math.abs(nw.liveAdjustedUsd - nw.adjustedUsd) >= 0.01,
  );
  const updateDraft = (patch: Partial<DailyReportSettingsDraft>) => {
    settingsEditSeqRef.current += 1;
    setSettingsError(null);
    setEditor(prev => (prev ? { ...prev, draft: { ...prev.draft, ...patch } } : prev));
  };

  return <div className="feature-stack dr-stack" data-daily-report>
    <section className="panel dr-panel" data-daily-report-detail>
      <div className="section-head">
        <div>
          <h2>AI 每日汇报</h2>
          <p className="muted">复用服务器无头 agy 聚合全平台只读快照（含资产账本总净值日变动）并推送至独立飞书日报机器人。</p>
        </div>
        <div className="dr-actions-row">
          <button
            type="button"
            className="button primary"
            disabled={!data.available || Boolean(data.running) || busy !== null}
            title={!data.available ? '每日汇报存储不可用' : data.running ? '已有汇报任务正在生成中' : busy !== null ? '操作处理中，请稍候' : undefined}
            onClick={() => void handleRun()}
          >
            {busy === 'run' ? '提交中…' : data.running ? '生成中…' : '立即生成'}
          </button>
          {data.running ? (
            <button
              type="button"
              className="button secondary"
              disabled={busy !== null}
              onClick={() => void handleCancel()}
            >
              {busy === 'cancel' ? '中止中…' : '中止生成'}
            </button>
          ) : null}
          <button type="button" className="button secondary" disabled={busy !== null} onClick={() => void resource.refresh()}>刷新</button>
        </div>
      </div>

      <div className="dr-panel-body">
        <div className="dr-status-bar">
          <span className={`dr-pill ${data.settings.enabled ? 'ok' : ''}`}>
            {data.settings.enabled ? `定时开启 · 每日 ${formatScheduleUtc8(data.settings.scheduleHourUtc8, data.settings.scheduleMinuteUtc8)}` : `定时关闭（默认 ${formatScheduleUtc8(data.settings.scheduleHourUtc8, data.settings.scheduleMinuteUtc8)}）`}
          </span>
          <span className={`dr-pill ${data.robot.configured ? 'ok' : 'warn'}`}>
            {data.robot.configured ? `独立日报机器人 ${data.robot.webhookMasked ?? '已配置'}${data.robot.hasSecret ? ' · 已签名' : ''}` : '独立日报机器人未配置'}
          </span>
          <span className={`dr-pill ${data.auth.ok ? 'ok' : 'err'}`}>
            {data.auth.ok ? `agy 凭据正常（${data.provider}）` : 'agy 凭据过期'}
          </span>
          {data.nextRunAt ? <span className="dr-pill info">下次定时：{formatChinaDateTime(data.nextRunAt)} UTC+8</span> : null}
          {data.running ? <span className="dr-pill info">运行中：{data.running.runId}（{data.running.trigger === 'scheduled' ? '定时' : '手动'}）</span> : null}
        </div>

        {failure ? (
          <div className="dr-banner warn">当前展示为上次缓存数据（刷新失败：{failure}）。</div>
        ) : null}

        {!data.available ? (
          <div className="dr-banner error">
            <strong>每日汇报存储不可用</strong>
            <p>{data.storeError ?? 'daily-report.sqlite 无法打开，历史归档与设置暂不可用。'}</p>
          </div>
        ) : null}

        {!data.auth.ok ? (
          <div className="dr-banner error">
            <strong>agy 凭据已过期或未登录（定时汇报已自动暂停）</strong>
            <p>{data.auth.message ?? '请重新登录服务器 agy 账号。'}</p>
            <p className="dr-cmd-hint">
              请在服务器执行：<code>sudo -u trading-platform HOME=/var/lib/trading-platform agy acp --login</code>，完成后点击上方「立即生成」即可恢复。
            </p>
          </div>
        ) : null}

        {data.robot.error ? (
          <div className="dr-banner warn">
            <strong>独立日报机器人凭据文件异常</strong>
            <p>{data.robot.error}</p>
          </div>
        ) : !data.robot.configured ? (
          <div className="dr-banner warn">
            <strong>尚未配置独立的飞书日报机器人</strong>
            <p>日报绝不复用告警机器人或定时摘要机器人。请在下方「独立飞书日报机器人」面板填入专用群 Webhook 并测试连通。</p>
          </div>
        ) : null}

        {notice ? <div className={`dr-notice ${notice.tone === 'error' ? 'error' : ''}`}>{notice.text}</div> : null}
      </div>
    </section>

    <section className="panel dr-panel" data-daily-report-detail>
      <div className="section-head">
        <div>
          <h2>{activeReport ? `日报详情 · ${activeReport.reportDate}` : '最新日报'}</h2>
          {activeReport ? (
            <p className="muted">
              生成于 {formatChinaDateTime(activeReport.createdAt)} UTC+8 · {activeReport.trigger === 'scheduled' ? '定时触发' : '手动触发'}
              {activeReport.model ? ` · 模型 ${activeReport.model}` : ''}
              {selectedId ? ' · 正在查看历史归档' : ''}
            </p>
          ) : (
            <p className="muted">尚未生成过日报，可点击上方「立即生成」测试首份汇报。</p>
          )}
        </div>
        {activeReport ? (
          <div className="dr-actions-row">
            <span className={`dr-pill ${DAILY_STATUS_TONE[activeReport.output.overallStatus]}`}>
              {DAILY_STATUS_LABEL[activeReport.output.overallStatus]}
            </span>
            <span className={`dr-pill ${activeReport.deliveryStatus === 'sent' ? 'ok' : activeReport.deliveryStatus === 'failed' ? 'err' : ''}`}>
              {DAILY_DELIVERY_LABEL[activeReport.deliveryStatus]}
            </span>
            <button
              type="button"
              className="button secondary"
              disabled={!data.robot.configured || busy !== null}
              title={!data.robot.configured ? '请先在下方配置独立飞书日报机器人' : busy !== null ? '操作处理中，请稍候' : undefined}
              onClick={() => void handleResend(activeReport.id)}
            >
              {busy === 'resend' ? '推送中…' : '重发到飞书'}
            </button>
            {selectedId ? (
              <button type="button" className="button secondary" disabled={busy !== null} onClick={handleReturnLatest}>回到最新</button>
            ) : null}
          </div>
        ) : null}
      </div>

      {activeReport ? (
        <div className="dr-report-body">
          {activeReport.deliveryError ? (
            <div className={`dr-banner ${activeReport.deliveryStatus === 'failed' ? 'error' : 'warn'}`}>
              飞书投递说明：{activeReport.deliveryError}
            </div>
          ) : null}

          <div className="dr-kpis">
            <div className="dr-kpi">
              <span>{noDailyBaseline ? '当前实时账本净值（USD）' : '调整后总净值（USD）'}</span>
              <strong>{nw?.status === 'ok' ? formatUsd(nw.adjustedUsd) : '不可用'}</strong>
              <small>
                {nw?.status === 'ok'
                  ? hasLiveDelta
                    ? `快照口径 ${nw.snapshotDate ?? '--'} · 实时 ${formatUsd(nw.liveAdjustedUsd)}`
                    : `持有 ${formatUsd(nw.heldUsd)} · 出金 ${formatUsd(nw.withdrawnUsd)}`
                  : nw?.status === 'disabled'
                    ? '未配置资产账本'
                    : nw?.status === 'not_imported'
                      ? '资产账本尚未导入'
                      : nw?.error ?? '读取失败'}
              </small>
            </div>
            <div className="dr-kpi">
              <span>较前日净值变动（USD）</span>
              <strong className={nw?.status === 'ok' && nw.dailyChangeUsd !== null ? (nw.dailyChangeUsd > 0 ? 'profit' : nw.dailyChangeUsd < 0 ? 'loss' : '') : ''}>
                {nw?.status === 'ok' ? (noDailyBaseline ? '无基线' : `${formatUsd(nw.dailyChangeUsd, true)} (${formatPct(nw.dailyChangePct)})`) : '--'}
              </strong>
              <small>
                {nw?.status === 'ok' && !noDailyBaseline && nw.previousDate
                  ? `对比 ${nw.previousDate} → ${nw.snapshotDate}${nw.gapDays && nw.gapDays > 1 ? `（跨 ${nw.gapDays} 天）` : ''}`
                  : nw?.status === 'ok' && nw.noSnapshot
                    ? '尚无资产日快照，仅展示当前账本估值'
                    : nw?.status === 'ok' && noDailyBaseline && nw.snapshotDate
                      ? `仅有单日快照（${nw.snapshotDate}），尚无对比基线`
                      : '暂无对比基线'}
              </small>
            </div>
            <div className="dr-kpi">
              <span>日变动归因（USD）</span>
              <strong>{nw?.status === 'ok' ? formatUsd(nw.knownPositionChangeUsd, true) : '--'}</strong>
              <small>
                {nw?.status === 'ok'
                  ? `资金流 ${nw.knownCashFlowUsd !== null ? formatUsd(nw.knownCashFlowUsd, true) : nw.cashFlowStatus === 'none' ? '0.00' : '--'} · 未解释 ${formatUsd(nw.unexplainedUsd, true)}`
                  : '未解释差额不命名为交易收益'}
              </small>
            </div>
            <div className="dr-kpi">
              <span>全平台采集覆盖</span>
              <strong>{activeReport.facts.moduleCounts.ok} / {activeReport.facts.moduleCounts.enabled} 正常</strong>
              <small>
                近 24h 问题日志 {activeReport.facts.problemLogCount24h} 条 · 依赖告警 {activeReport.facts.dependencyIncidentsOpen} 项
              </small>
            </div>
          </div>

          {nw?.status === 'ok' && (noDailyBaseline || nw.staleSnapshot || nw.partial || hasLiveDelta) ? (
            <div className="dr-banner warn">
              净值口径提醒：
              {nw.noSnapshot ? '资产账本尚未生成历史日快照，当前总净值来自账本实时汇总，暂无日变动基线。' : ''}
              {!nw.noSnapshot && noDailyBaseline ? `资产账本仅有单日快照（${nw.snapshotDate}），尚无前日对比基线，当前数值为账本实时估值。` : ''}
              {!noDailyBaseline && nw.staleSnapshot ? `最新资产快照日为 ${nw.snapshotDate}（非今日 ${nw.todayDate}）。` : ''}
              {hasLiveDelta ? `当前账本实时调整后总净值为 ${formatUsd(nw.liveAdjustedUsd)} USD，与快照口径存在时点差。` : ''}
              {nw.partial ? '部分资产估值缺失；未解释差额包含未登记资金流、估值与周期证据缺口，非交易收益。' : ''}
            </div>
          ) : null}

          <div className="dr-headline-box">
            <div className="dr-headline-head">
              <h3>{activeReport.output.headline}</h3>
              {sortedActions.length === 0 ? (
                <span className="dr-pill ok">✓ 今日无需操作</span>
              ) : (
                <span className={`dr-pill ${sortedActions.some(a => a.priority === 'high') ? 'err' : 'warn'}`}>
                  待处理 {sortedActions.length} 项
                </span>
              )}
            </div>
            {execSummaryText ? <p>{execSummaryText}</p> : null}
          </div>

          {nwSummaryText || yesterdayText ? (
            <div className={nwSummaryText && yesterdayText ? 'dr-two-col' : 'dr-single-col'}>
              {nwSummaryText ? (
                <div className="dr-text-box">
                  <h4>盈亏归因与口径</h4>
                  <p>{nwSummaryText}</p>
                </div>
              ) : null}
              {yesterdayText ? (
                <div className="dr-text-box">
                  <h4>较昨日变化（Delta）</h4>
                  <p>{yesterdayText}</p>
                </div>
              ) : null}
            </div>
          ) : null}

          {sortedActions.length > 0 ? (
            <div className="dr-section-block">
              <h4>今日待办（{sortedActions.length}）</h4>
              <div className="dr-action-list">
                {sortedActions.map((item, idx) => (
                  <div key={`${item.title}-${idx}`} className="dr-action-card">
                    <span className={`dr-pill ${item.priority === 'high' ? 'err' : item.priority === 'medium' ? 'warn' : ''}`}>
                      {DAILY_PRIORITY_LABEL[item.priority]}
                    </span>
                    <div className="dr-action-content">
                      <strong>{item.title}</strong>
                      <p>{item.detail}</p>
                    </div>
                  </div>
                ))}
              </div>
            </div>
          ) : !hasAnyMainBody ? (
            <div className={`dr-quiet-bar ${quietReport ? 'ok' : ''}`}>
              全平台平稳运行，无新增异常、恶化项或高优先级交易窗口。
            </div>
          ) : null}

          {executionReview.length > 0 ? (
            <div className="dr-section-block" data-dr-execution-review>
              <h4>异常成交 / 滑点 / 残腿复盘（{executionReview.length}）</h4>
              <div className="dr-action-list">
                {executionReview.map((item, idx) => (
                  <div key={`${item.module}-${item.kind}-${idx}`} className="dr-action-card">
                    <span className={`dr-pill ${item.severity === 'high' ? 'err' : 'warn'}`}>
                      {item.severity === 'high' ? '高优' : '关注'}
                    </span>
                    <div className="dr-action-content">
                      <strong>{item.label}（{item.count}）</strong>
                      <p>{item.summary}</p>
                    </div>
                  </div>
                ))}
              </div>
            </div>
          ) : null}

          {showSystemInMain ? (
            <div className="dr-text-box">
              <div className="dr-box-head">
                <h4>系统异常与告警</h4>
                <span className={`dr-pill ${DAILY_STATUS_TONE[activeReport.output.systemHealth.status]}`}>
                  {DAILY_STATUS_LABEL[activeReport.output.systemHealth.status]}
                </span>
              </div>
              {activeReport.output.systemHealth.summary.trim() ? <p>{activeReport.output.systemHealth.summary}</p> : null}
              {activeReport.output.systemHealth.highlights.length > 0 ? (
                <ul className="dr-bullet-list">
                  {activeReport.output.systemHealth.highlights.map((h, idx) => <li key={idx}>{h}</li>)}
                </ul>
              ) : null}
            </div>
          ) : null}

          {partitionedStrategies.primary.length > 0 ? (
            <div className="dr-section-block">
              <h4>{activeReport.output.formatVersion === 2 ? '重点策略变动' : '异常与重点模块'}</h4>
              <div className="dr-strategy-grid">
                {partitionedStrategies.primary.map((sec, idx) => (
                  <div key={`${sec.module}-${idx}`} className="dr-text-box">
                    <div className="dr-box-head">
                      <h4>{sec.module}</h4>
                      <span className={`dr-pill ${DAILY_STATUS_TONE[sec.status]}`}>{DAILY_STATUS_LABEL[sec.status]}</span>
                    </div>
                    <p>{sec.summary}</p>
                    {sec.keyMetrics.length > 0 ? (
                      <div className="dr-metric-tags">
                        {sec.keyMetrics.map((m, mIdx) => <span key={mIdx} className="dr-pill">{m}</span>)}
                      </div>
                    ) : null}
                  </div>
                ))}
              </div>
            </div>
          ) : null}

          {pnlAttribution.length > 0 ? (
            <div className="dr-section-block" data-dr-pnl-attribution>
              <h4>分策略可用盈亏归因（各策略原口径）</h4>
              <div className="dr-table-wrap">
                <table className="dr-table">
                  <thead>
                    <tr>
                      <th>策略</th>
                      <th>统计口径</th>
                      <th className="r">净盈亏（USD）</th>
                      <th className="r">已实现</th>
                      <th className="r">浮盈</th>
                      <th className="r">资金费</th>
                      <th>说明</th>
                    </tr>
                  </thead>
                  <tbody>
                    {pnlAttribution.map((row, idx) => (
                      <tr key={`${row.module}-${idx}`}>
                        <td>{row.label}</td>
                        <td>{row.window}</td>
                        <td className={`r mono ${row.netUsd !== null ? (row.netUsd > 0 ? 'profit' : row.netUsd < 0 ? 'loss' : '') : ''}`}>
                          {formatUsd(row.netUsd, true)}
                        </td>
                        <td className={`r mono ${row.realizedUsd !== null ? (row.realizedUsd > 0 ? 'profit' : row.realizedUsd < 0 ? 'loss' : '') : ''}`}>{formatUsd(row.realizedUsd, true)}</td>
                        <td className={`r mono ${row.unrealizedUsd !== null ? (row.unrealizedUsd > 0 ? 'profit' : row.unrealizedUsd < 0 ? 'loss' : '') : ''}`}>{formatUsd(row.unrealizedUsd, true)}</td>
                        <td className={`r mono ${row.fundingUsd !== null ? (row.fundingUsd > 0 ? 'profit' : row.fundingUsd < 0 ? 'loss' : '') : ''}`}>{formatUsd(row.fundingUsd, true)}</td>
                        <td className="dr-msg-cell">{row.note ?? '--'}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          ) : null}

          {showMarketSection ? (
            <div className="dr-text-box">
              <h4>{dailyMarketHeading(activeReport.output.marketAndNews)}</h4>
              {activeReport.output.marketAndNews.summary.trim() ? <p>{activeReport.output.marketAndNews.summary}</p> : null}
              {marketOpps.length > 0 ? (
                <ul className="dr-bullet-list">
                  {marketOpps.map((item, idx) => <li key={`o-${idx}`}>机会：{item}</li>)}
                </ul>
              ) : null}
              {marketNews.length > 0 ? (
                <ul className="dr-bullet-list">
                  {marketNews.map((item, idx) => <li key={`n-${idx}`}>快讯：{item}</li>)}
                </ul>
              ) : null}
            </div>
          ) : null}

          {riskNoteText ? <p className="dr-risk-note">风险提示：{riskNoteText}</p> : null}

          {strategyOverview.length > 0 ? (
            <details className="dr-sub-details" open={hasOverviewWarning} data-dr-strategy-overview>
              <summary>跨策略状态概览（{strategyOverview.length} 个已启用模块）</summary>
              <div className="dr-strategy-grid">
                {strategyOverview.map(item => (
                  <div key={item.id} className="dr-text-box">
                    <div className="dr-box-head">
                      <h4>{item.label}</h4>
                      <span className={`dr-pill ${item.status === 'ok' ? 'ok' : item.status === 'warning' ? 'warn' : item.status === 'degraded' ? 'err' : ''}`}>
                        {item.status === 'ok' ? '运行中' : item.status === 'warning' ? '需关注' : item.status === 'degraded' ? '降级' : '空闲'}
                      </span>
                    </div>
                    <p>{item.summary}</p>
                  </div>
                ))}
              </div>
            </details>
          ) : null}

          {foldedRoutineCount > 0 ? (
            <details className="dr-sub-details">
              <summary>已折叠的正常模块与系统状态（{foldedRoutineCount} 项）</summary>
              <div className="dr-folded-stack">
                {hasFoldedSystem ? (
                  <div className="dr-text-box">
                    <div className="dr-box-head">
                      <h4>系统健康</h4>
                      <span className="dr-pill ok">{DAILY_STATUS_LABEL.healthy}</span>
                    </div>
                    {activeReport.output.systemHealth.summary.trim() ? <p>{activeReport.output.systemHealth.summary}</p> : null}
                    {activeReport.output.systemHealth.highlights.length > 0 ? (
                      <ul className="dr-bullet-list">
                        {activeReport.output.systemHealth.highlights.map((h, idx) => <li key={idx}>{h}</li>)}
                      </ul>
                    ) : null}
                  </div>
                ) : null}
                {partitionedStrategies.foldedHealthy.length > 0 ? (
                  <div className="dr-strategy-grid">
                    {partitionedStrategies.foldedHealthy.map((sec, idx) => (
                      <div key={`${sec.module}-${idx}`} className="dr-text-box">
                        <div className="dr-box-head">
                          <h4>{sec.module}</h4>
                          <span className="dr-pill ok">{DAILY_STATUS_LABEL.healthy}</span>
                        </div>
                        <p>{sec.summary}</p>
                        {sec.keyMetrics.length > 0 ? (
                          <div className="dr-metric-tags">
                            {sec.keyMetrics.map((m, mIdx) => <span key={mIdx} className="dr-pill">{m}</span>)}
                          </div>
                        ) : null}
                      </div>
                    ))}
                  </div>
                ) : null}
              </div>
            </details>
          ) : null}

          <details className="dr-sub-details">
            <summary>查看本次采集源覆盖明细（{activeReport.facts.sources.length} 项）</summary>
            <div className="dr-table-wrap">
              <table className="dr-table">
                <thead>
                  <tr><th>采集源</th><th>状态</th><th>说明</th></tr>
                </thead>
                <tbody>
                  {activeReport.facts.sources.map(src => (
                    <tr key={src.id}>
                      <td>{src.label}</td>
                      <td>
                        <span className={`dr-pill ${src.status === 'ok' ? 'ok' : src.status === 'degraded' ? 'warn' : src.status === 'unavailable' ? 'err' : ''}`}>
                          {src.status === 'ok' ? '正常' : src.status === 'degraded' ? '降级' : src.status === 'unavailable' ? '不可用' : '未启用'}
                        </span>
                      </td>
                      <td className="dr-msg-cell">{src.note ?? '--'}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </details>
        </div>
      ) : (
        <p className="muted">还没有日报归档。配置好独立飞书日报机器人后，可先点「立即生成」查看效果，再开启每日 12:00 UTC+8 自动汇报。</p>
      )}
    </section>

    <details
      className="panel dr-panel dr-details"
      open={robotPanelOpen}
      onToggle={e => setRobotPanelOpen(e.currentTarget.open)}
    >
      <summary className="section-head dr-summary">
        <div>
          <h2>独立飞书日报机器人</h2>
          <p className="muted">专用群自定义机器人，单独存放在数据目录 <code>daily-report-robot.json</code>（权限 600），与告警/定时摘要机器人完全隔离。</p>
        </div>
        <span className="dr-summary-right">
          <span className={`dr-pill ${data.robot.configured ? 'ok' : 'warn'}`}>
            {data.robot.configured ? '已配置' : '未配置'}
          </span>
          <ChevronDown size={15} className="dr-chevron" aria-hidden="true" />
        </span>
      </summary>
      <div className="dr-details-body">
        {data.robot.configured ? (
          <div className="dr-kv-line">
            <span>当前 Webhook：<code>{data.robot.webhookMasked}</code></span>
            <span>签名校验：{data.robot.hasSecret ? '已启用' : '未启用'}</span>
            {data.robot.updatedAt ? <span>更新时间：{formatChinaDateTime(Date.parse(data.robot.updatedAt))} UTC+8</span> : null}
          </div>
        ) : null}

        <div className="dr-form-grid">
          {data.robot.configured ? (
            <label className="dr-check">
              <input
                type="checkbox"
                checked={robotDraft.keepWebhook}
                onChange={e => {
                  setRobotError(null);
                  setRobotDraft(prev => ({ ...prev, keepWebhook: e.target.checked }));
                }}
              />
              <span>保留现有 Webhook 地址（仅修改或清除签名密钥）</span>
            </label>
          ) : null}

          <label className="dr-field dr-span-2">
            <span>飞书 / Lark 自定义机器人 Webhook 地址</span>
            <input
              type="url"
              placeholder="https://open.feishu.cn/open-apis/bot/v2/hook/..."
              disabled={data.robot.configured && robotDraft.keepWebhook}
              value={robotDraft.webhook}
              onChange={e => {
                setRobotError(null);
                setRobotDraft(prev => ({ ...prev, webhook: e.target.value }));
              }}
            />
          </label>

          <label className="dr-field">
            <span>签名密钥处理</span>
            <select
              value={robotDraft.secretMode}
              onChange={e => {
                setRobotError(null);
                setRobotDraft(prev => ({ ...prev, secretMode: e.target.value as DailyRobotDraft['secretMode'] }));
              }}
            >
              {data.robot.configured && data.robot.hasSecret ? <option value="keep">保留原签名密钥</option> : null}
              <option value="set">设置或留空（无签名）</option>
              {data.robot.configured && data.robot.hasSecret ? <option value="clear">清除现有签名密钥</option> : null}
            </select>
          </label>

          {robotDraft.secretMode === 'set' ? (
            <label className="dr-field dr-span-2">
              <span>签名密钥 Secret（可选，若飞书群机器人开启签名校验请填写）</span>
              <input
                type="password"
                autoComplete="new-password"
                placeholder="留空表示未开启签名校验"
                value={robotDraft.secret}
                onChange={e => {
                  setRobotError(null);
                  setRobotDraft(prev => ({ ...prev, secret: e.target.value }));
                }}
              />
            </label>
          ) : null}
        </div>

        {robotError ? <div className="dr-notice error">{robotError}</div> : null}

        <div className="dr-actions-row">
          <button type="button" className="button primary" disabled={busy !== null} onClick={() => void handleSaveRobot()}>
            {busy === 'save-robot' ? '保存中…' : '保存机器人'}
          </button>
          <button type="button" className="button secondary" disabled={!data.robot.configured || busy !== null} title={!data.robot.configured ? '请先保存 Webhook 后再测试' : undefined} onClick={() => void handleTestRobot()}>
            {busy === 'test-robot' ? '发送中…' : '发送测试卡片'}
          </button>
          {data.robot.configured ? (
            <button type="button" className="button danger" disabled={busy !== null} onClick={() => void handleRemoveRobot()}>
              {busy === 'remove-robot' ? '移除中…' : '移除机器人'}
            </button>
          ) : null}
        </div>
      </div>
    </details>

    <details className="panel dr-panel dr-details">
      <summary className="section-head dr-summary">
        <div>
          <h2>定时计划与模型设置</h2>
          <p className="muted">默认每天 12:00 UTC+8 执行；支持微调时间、内容开关与模型参数。</p>
        </div>
        <span className="dr-summary-right">
          <span className="dr-pill">版本 r{data.revision}</span>
          <ChevronDown size={15} className="dr-chevron" aria-hidden="true" />
        </span>
      </summary>
      {editor ? (
        <div className="dr-details-body">
          {remoteChanged || settingsConflict ? (
            <div className="dr-banner warn">
              <span>设置已被其他会话更新（当前服务端版本 r{data.revision}）。</span>
              <button type="button" className="button secondary" disabled={busy !== null} onClick={() => void handleReloadSettings()}>
                {busy === 'reload-settings' ? '载入中…' : '载入最新设置'}
              </button>
            </div>
          ) : null}

          <div className="dr-form-grid">
            <label className="dr-check">
              <input
                type="checkbox"
                checked={editor.draft.enabled}
                onChange={e => updateDraft({ enabled: e.target.checked })}
              />
              <span>开启每日自动生成汇报（默认每天 12:00 UTC+8）</span>
            </label>

            <label className="dr-check">
              <input
                type="checkbox"
                checked={editor.draft.sendFeishu}
                onChange={e => updateDraft({ sendFeishu: e.target.checked })}
              />
              <span>生成完成后自动推送飞书卡片到独立日报机器人</span>
            </label>

            <label className="dr-check">
              <input
                type="checkbox"
                checked={editor.draft.includeOpportunities}
                onChange={e => updateDraft({ includeOpportunities: e.target.checked })}
              />
              <span>纳入行情监控、合约资金费与 Var 筛选机会摘要</span>
            </label>

            <label className="dr-check">
              <input
                type="checkbox"
                checked={editor.draft.includeNews}
                onChange={e => updateDraft({ includeNews: e.target.checked })}
              />
              <span>纳入近 24 小时 EQN 快讯（默认仅提炼强相关事件，防注入隔离）</span>
            </label>

            <label className="dr-field">
              <span>定时小时（UTC+8，0–23）</span>
              <input
                type="number"
                min={0}
                max={23}
                value={editor.draft.scheduleHourUtc8}
                onChange={e => updateDraft({ scheduleHourUtc8: e.target.value })}
              />
            </label>

            <label className="dr-field">
              <span>定时分钟（0–59）</span>
              <input
                type="number"
                min={0}
                max={59}
                value={editor.draft.scheduleMinuteUtc8}
                onChange={e => updateDraft({ scheduleMinuteUtc8: e.target.value })}
              />
            </label>

            <label className="dr-field">
              <span>单次超时（秒，60–600）</span>
              <input
                type="number"
                min={60}
                max={600}
                value={editor.draft.timeoutSeconds}
                onChange={e => updateDraft({ timeoutSeconds: e.target.value })}
              />
            </label>

            <label className="dr-field">
              <span>模型名（可选，留空跟随 agy 默认）</span>
              <input
                type="text"
                placeholder="留空使用默认模型"
                value={editor.draft.model}
                onChange={e => updateDraft({ model: e.target.value })}
              />
            </label>

            <label className="dr-field">
              <span>推理档位</span>
              <select
                value={editor.draft.effort}
                onChange={e => updateDraft({ effort: e.target.value as '' | 'low' | 'medium' | 'high' | 'xhigh' | 'max' })}
              >
                {DAILY_EFFORT_OPTIONS.map(opt => <option key={opt.value} value={opt.value}>{opt.label}</option>)}
              </select>
            </label>
          </div>

          {settingsError ? <div className="dr-notice error">{settingsError}</div> : null}

          <div className="dr-actions-row">
            <button type="button" className="button primary" disabled={!dirty || !data.available || busy !== null} title={!data.available ? '每日汇报存储不可用' : !dirty ? '尚未修改定时与模型参数' : undefined} onClick={() => void handleSaveSettings()}>
              {busy === 'save-settings' ? '保存中…' : '保存设置'}
            </button>
            <button
              type="button"
              className="button secondary"
              disabled={!dirty || busy !== null}
              title={!dirty ? '当前无待撤销的修改' : undefined}
              onClick={() => {
                settingsEditSeqRef.current += 1;
                setEditor(prev => prev ? { ...prev, draft: dailySettingsToDraft(prev.baseSettings) } : prev);
                setSettingsError(null);
              }}
            >
              撤销修改
            </button>
          </div>
        </div>
      ) : null}
    </details>

    <details className="panel dr-panel dr-details">
      <summary className="section-head dr-summary">
        <div>
          <h2>历史日报归档、昨日记忆与运行日志</h2>
          <p className="muted">保留最近 90 份日报与 60 条运行记录；点击任意历史日报可在上方查看全文。</p>
        </div>
        <span className="dr-summary-right">
          <span className="dr-pill">{data.reports.length} 份归档</span>
          <ChevronDown size={15} className="dr-chevron" aria-hidden="true" />
        </span>
      </summary>
      <div className="dr-details-body">
        <div className="dr-history-block">
          <h4>历史日报归档</h4>
          {data.reports.length ? (
            <div className="dr-table-wrap">
              <table className="dr-table">
                <thead>
                  <tr>
                    <th>日期</th>
                    <th>生成时间 (UTC+8)</th>
                    <th>评级</th>
                    <th className="r">总净值 (USD)</th>
                    <th className="r">日变动 (USD)</th>
                    <th>投递状态</th>
                    <th>一句话结论</th>
                    <th>操作</th>
                  </tr>
                </thead>
                <tbody>
                  {data.reports.map(item => (
                    <tr key={item.id} className={activeReport?.id === item.id ? 'dr-row-active' : ''}>
                      <td className="mono">{item.reportDate}</td>
                      <td className="mono">{formatChinaDateTime(item.createdAt)}</td>
                      <td><span className={`dr-pill ${DAILY_STATUS_TONE[item.overallStatus]}`}>{DAILY_STATUS_LABEL[item.overallStatus]}</span></td>
                      <td className="r mono">{item.netWorthStatus === 'ok' ? formatUsd(item.adjustedUsd) : '--'}</td>
                      <td className={`r mono ${item.dailyChangeUsd !== null ? (item.dailyChangeUsd > 0 ? 'profit' : item.dailyChangeUsd < 0 ? 'loss' : '') : ''}`}>
                        {item.netWorthStatus === 'ok'
                          ? (item.dailyChangeUsd === null ? '无基线' : `${formatUsd(item.dailyChangeUsd, true)} (${formatPct(item.dailyChangePct)})`)
                          : '--'}
                      </td>
                      <td><span className={`dr-pill ${item.deliveryStatus === 'sent' ? 'ok' : item.deliveryStatus === 'failed' ? 'err' : ''}`}>{DAILY_DELIVERY_LABEL[item.deliveryStatus]}</span></td>
                      <td className="dr-msg-cell">{item.headline}</td>
                      <td>
                        <button type="button" className="button secondary" disabled={busy !== null} onClick={() => void handleSelectReport(item.id)}>
                          {activeReport?.id === item.id ? '当前' : '查看'}
                        </button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ) : <p className="muted">暂无历史日报。</p>}
        </div>

        <div className="dr-memory-box">
          <h4>多日数值基线与降噪追踪记忆（用于下一份日报 Delta 与防复读）</h4>
          {data.memory.lastReportDate ? (
            <>
              <p>上次基准日：{data.memory.lastReportDate} · {data.memory.lastOverallStatus ? DAILY_STATUS_LABEL[data.memory.lastOverallStatus] : '--'} · {data.memory.lastHeadline ?? '--'}</p>
              {data.memory.metricsSnapshot ? (
                <p>
                  结构化指标基线：{data.memory.metricsSnapshot.reportDate}
                  {data.memory.prevDayMetricsSnapshot ? `（前日保留基线 ${data.memory.prevDayMetricsSnapshot.reportDate}）` : ''}
                </p>
              ) : null}
              {data.memory.trackedItems && data.memory.trackedItems.length > 0 ? (
                <div className="dr-tracked-list">
                  {data.memory.trackedItems.map(item => (
                    <div key={item.key} className="dr-tracked-row">
                      <span className={`dr-pill ${item.cooldownUntilDate ? '' : item.severity === 'high' ? 'err' : item.severity === 'medium' ? 'warn' : ''}`}>
                        {item.cooldownUntilDate ? '冷却降噪' : DAILY_PRIORITY_LABEL[item.severity]}
                      </span>
                      <span className="dr-tracked-title">
                        {item.title}{item.lastMetric ? `（${item.lastMetric}）` : ''}
                      </span>
                      <span className="dr-pill info">
                        首次 {item.firstSeenDate.slice(5)} · 持续 {item.daysOpen} 天
                      </span>
                    </div>
                  ))}
                </div>
              ) : (
                <>
                  {data.memory.openRisks.length ? <p>未结风险：{data.memory.openRisks.join('；')}</p> : null}
                  {data.memory.openActions.length ? <p>待办动作：{data.memory.openActions.join('；')}</p> : null}
                </>
              )}
            </>
          ) : <p>尚无历史记忆，生成第一份日报后自动建立对比基线。</p>}
        </div>

        <div className="dr-history-block">
          <h4>最近运行日志</h4>
          {data.runs.length ? (
            <div className="dr-table-wrap">
              <table className="dr-table">
                <thead>
                  <tr>
                    <th>开始时间 (UTC+8)</th>
                    <th>触发</th>
                    <th>状态</th>
                    <th className="r">耗时</th>
                    <th className="r">采集源</th>
                    <th className="r">提示词</th>
                    <th>备注 / 错误</th>
                  </tr>
                </thead>
                <tbody>
                  {data.runs.map(run => (
                    <tr key={run.id}>
                      <td className="mono">{formatChinaDateTime(run.startedAt)}</td>
                      <td>{run.trigger === 'scheduled' ? '定时' : '手动'}</td>
                      <td>
                        <span className={`dr-pill ${run.status === 'succeeded' ? 'ok' : run.status === 'running' ? 'info' : run.status === 'cancelled' ? 'warn' : 'err'}`}>
                          {DAILY_RUN_STATUS_LABEL[run.status]}
                        </span>
                      </td>
                      <td className="r mono">{formatDuration(run.durationMs)}</td>
                      <td className="r mono">{run.collectedSources}{run.degradedSources ? ` (${run.degradedSources}降级)` : ''}</td>
                      <td className="r mono">{run.promptBytes ? `${(run.promptBytes / 1024).toFixed(1)} KB` : '--'}</td>
                      <td className="dr-msg-cell">{run.error ?? (run.reportId ? `日报 ${run.reportId}` : '--')}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ) : <p className="muted">暂无运行记录。</p>}
        </div>
      </div>
    </details>
  </div>;
}
