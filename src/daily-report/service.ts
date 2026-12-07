// Coordinator for platform-wide daily AI reports: single-flight generation, UTC+8 scheduled loop (default 12:00),
// bounded failure retry, isolated SQLite persistence & yesterday delta memory, auth-expiry handling, and dedicated
// Feishu daily-report robot delivery (never falling back to alert or scheduled-summary robots).
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { ContractError, exactKeys } from '../contracts.ts';
import { describe } from '../live/values.ts';
import { createAgyCliRunner, type AiRunner } from '../ai/agy-runner.ts';
import { sendFeishu } from '../service/feishu.ts';
import { dailyReportCard, dailyReportTestCard } from './card.ts';
import { collectDailyReportContext, type DailyReportCollectors } from './collector.ts';
import { buildDailyReportPrompt } from './prompt.ts';
import { createDailyReportRobotStore, type DailyReportRobotStore, type DailyReportRobotView } from './robot-store.ts';
import {
  SCHEDULE_GRACE_MS,
  chinaDateOf,
  chinaDueAt,
  nextScheduledAt,
  okDailyReportAuth,
  parseDailyReportOutput,
  parseDailyReportSettingsInput,
  type DailyReportAuthStatus,
  type DailyReportMemory,
  type DailyReportMemoryDay,
  type DailyReportRecord,
  type DailyReportRunRecord,
  type DailyReportScheduleState,
  type DailyReportSettings,
  type DailyReportStatus,
  type DailyReportTrigger,
} from './schema.ts';
import type { DailyReportStore } from './store.ts';

export const DAILY_REPORT_TICK_MS = 15_000;
const MANUAL_COOLDOWN_MS = 15_000;
const WARMUP_MS = 90_000;
const RETRY_DELAY_MS = 5 * 60_000;
const MAX_DAILY_SCHEDULE_ATTEMPTS = 2;

export interface DailyReportSummaryItem {
  id: string;
  reportDate: string;
  createdAt: number;
  trigger: DailyReportTrigger;
  overallStatus: DailyReportStatus;
  headline: string;
  deliveryStatus: DailyReportRecord['deliveryStatus'];
  deliveredAt: number | null;
  deliveryError: string | null;
  adjustedUsd: number | null;
  dailyChangeUsd: number | null;
  dailyChangePct: number | null;
  netWorthStatus: DailyReportRecord['facts']['netWorth']['status'];
}

export interface DailyReportView {
  available: boolean;
  storeError: string | null;
  provider: string;
  bin: string;
  revision: number;
  settings: DailyReportSettings;
  auth: DailyReportAuthStatus;
  robot: DailyReportRobotView;
  running: { runId: string; trigger: DailyReportTrigger; reportDate: string; startedAt: number } | null;
  nextRunAt: number | null;
  schedule: DailyReportScheduleState;
  latest: DailyReportRecord | null;
  reports: DailyReportSummaryItem[];
  runs: DailyReportRunRecord[];
  memory: DailyReportMemory;
  now: number;
}

export interface DailyReportServiceOptions {
  store: DailyReportStore;
  dir: string;
  collectors: DailyReportCollectors;
  robotStore?: DailyReportRobotStore;
  runner?: AiRunner;
  fetchImpl?: (url: string, init: RequestInit) => Promise<Response>;
  /** Fault-only system notification (e.g. agy auth expiry). Never used to deliver report cards. */
  notifyFault?: (text: string) => void;
  log?: (line: string) => void;
  now?: () => number;
  newId?: () => string;
  manualCooldownMs?: number;
  warmupMs?: number;
}

const toSummaryItem = (record: DailyReportRecord): DailyReportSummaryItem => ({
  id: record.id,
  reportDate: record.reportDate,
  createdAt: record.createdAt,
  trigger: record.trigger,
  overallStatus: record.output.overallStatus,
  headline: record.output.headline,
  deliveryStatus: record.deliveryStatus,
  deliveredAt: record.deliveredAt,
  deliveryError: record.deliveryError,
  adjustedUsd: record.facts.netWorth.adjustedUsd,
  dailyChangeUsd: record.facts.netWorth.dailyChangeUsd,
  dailyChangePct: record.facts.netWorth.dailyChangePct,
  netWorthStatus: record.facts.netWorth.status,
});

export function createDailyReportService(options: DailyReportServiceOptions) {
  const {
    store,
    dir,
    collectors,
    fetchImpl,
    notifyFault = () => undefined,
    log = line => process.stderr.write(`${line}\n`),
    now = Date.now,
    newId = () => randomUUID().replaceAll('-', ''),
    manualCooldownMs = MANUAL_COOLDOWN_MS,
    warmupMs = WARMUP_MS,
  } = options;

  const robotStore = options.robotStore ?? createDailyReportRobotStore(dir, { now });
  const runner: AiRunner = options.runner ?? createAgyCliRunner({ workDir: join(dir, 'daily-report-work'), now });
  const startedAt = now();

  let shutdown = false;
  const shutdownController = new AbortController();
  let activeRun: {
    runId: string;
    trigger: DailyReportTrigger;
    reportDate: string;
    startedAt: number;
    controller: AbortController;
    promise: Promise<void>;
  } | null = null;
  let lastManualAt = -Infinity;
  const sendingReportIds = new Set<string>();

  function safeStoreWrite(label: string, write: () => void): boolean {
    try {
      write();
      return true;
    } catch (error) {
      log(`AI 每日汇报：${label}写入失败：${describe(error)}`);
      return false;
    }
  }

  function updateMemoryWith(record: DailyReportRecord, at: number): void {
    const prev = store.loadMemory();
    const dayEntry: DailyReportMemoryDay = {
      date: record.reportDate,
      overallStatus: record.output.overallStatus,
      adjustedUsd: record.facts.netWorth.adjustedUsd,
      dailyChangeUsd: record.facts.netWorth.dailyChangeUsd,
      headline: record.output.headline,
    };
    const mergedDays = [dayEntry, ...prev.recentDays.filter(item => item.date !== record.reportDate)].slice(0, 7);
    const openRisks: string[] = [];
    if (record.output.systemHealth.status !== 'healthy') {
      openRisks.push(`系统(${record.output.systemHealth.status})：${record.output.systemHealth.summary.slice(0, 120)}`);
    }
    for (const sec of record.output.strategySections) {
      if (sec.status !== 'healthy') {
        openRisks.push(`${sec.module}(${sec.status})：${sec.summary.slice(0, 120)}`);
      }
    }
    if (record.output.riskNotes && openRisks.length < 6) {
      openRisks.push(record.output.riskNotes.slice(0, 160));
    }
    const openActions = record.output.actionItems
      .filter(item => item.priority === 'high' || item.priority === 'medium')
      .map(item => `[${item.priority}] ${item.title}：${item.detail.slice(0, 100)}`)
      .slice(0, 6);

    safeStoreWrite('昨日记忆', () => store.saveMemory({
      updatedAt: at,
      lastReportDate: record.reportDate,
      lastOverallStatus: record.output.overallStatus,
      lastHeadline: record.output.headline,
      openRisks: openRisks.slice(0, 8),
      openActions,
      recentDays: mergedDays,
    }, at));
  }

  async function deliverCard(
    record: DailyReportRecord,
    { allowSkipped, signal }: { allowSkipped: boolean; signal?: AbortSignal },
  ): Promise<DailyReportRecord> {
    const { secret, error: fileError } = robotStore.readSecret();
    const at = now();
    if (!secret) {
      const reason = fileError ?? '尚未配置独立的飞书日报机器人';
      if (!allowSkipped) {
        throw new ContractError(400, 'robot_not_configured', reason);
      }
      const updated: DailyReportRecord = {
        ...record,
        deliveryStatus: fileError ? 'failed' : 'skipped',
        deliveryError: reason,
      };
      safeStoreWrite('日报投递状态', () => store.saveReport(updated));
      return updated;
    }

    const card = dailyReportCard(record, at);
    try {
      await sendFeishu(secret, { msg_type: 'interactive', card }, { ...(fetchImpl ? { fetchImpl } : {}), now, signal: signal ?? shutdownController.signal });
      const deliveredAt = now();
      const updated: DailyReportRecord = {
        ...record,
        deliveryStatus: 'sent',
        deliveredAt,
        deliveryError: null,
        deliveryAttempts: record.deliveryAttempts + 1,
      };
      safeStoreWrite('日报投递成功状态', () => store.saveReport(updated));
      log(`AI 每日汇报：已推送至独立飞书日报机器人（${record.reportDate}，编号 ${record.id}）`);
      return updated;
    } catch (error) {
      const message = error instanceof Error ? error.message.slice(0, 200) : '发送失败';
      const updated: DailyReportRecord = {
        ...record,
        deliveryStatus: 'failed',
        deliveryError: message,
        deliveryAttempts: record.deliveryAttempts + 1,
      };
      safeStoreWrite('日报投递失败状态', () => store.saveReport(updated));
      log(`AI 每日汇报：飞书推送失败（${record.reportDate}，编号 ${record.id}）：${message}`);
      return updated;
    }
  }

  function handleAuthExpired(message: string, at: number): void {
    const prev = store.loadAuthStatus();
    const nextEpisode = prev.ok ? prev.episode + 1 : Math.max(1, prev.episode);
    const nextAuth: DailyReportAuthStatus = {
      ok: false,
      since: prev.ok ? at : (prev.since ?? at),
      message,
      episode: nextEpisode,
    };
    safeStoreWrite('凭据过期状态', () => store.saveAuthStatus(nextAuth));
    safeStoreWrite('暂停定时汇报', () => store.forceDisableSchedule(at));
    const notifyState = store.loadNotifyState();
    if (notifyState.lastAuthAlertEpisode < nextEpisode) {
      safeStoreWrite('凭据告警去重状态', () => store.saveNotifyState({ ...notifyState, lastAuthAlertEpisode: nextEpisode }));
      try {
        notifyFault('【AI 每日汇报】agy 凭据已过期或未登录，定时汇报已自动暂停。请在服务器以 trading-platform 用户执行 `sudo -u trading-platform HOME=/var/lib/trading-platform agy acp --login` 后在页面手动生成一次恢复。');
      } catch { /* best effort */ }
    }
  }

  function recordScheduleAttempt(reportDate: string, succeeded: boolean, at: number): void {
    const prev = store.loadScheduleState();
    if (succeeded) {
      safeStoreWrite('定时排程状态', () => store.saveScheduleState({
        lastScheduledDate: reportDate,
        lastAttemptDate: reportDate,
        attemptCount: prev.lastAttemptDate === reportDate ? prev.attemptCount + 1 : 1,
        retryAfter: null,
      }));
    } else {
      const attempts = prev.lastAttemptDate === reportDate ? prev.attemptCount + 1 : 1;
      safeStoreWrite('定时重试状态', () => store.saveScheduleState({
        ...prev,
        lastAttemptDate: reportDate,
        attemptCount: attempts,
        retryAfter: attempts < MAX_DAILY_SCHEDULE_ATTEMPTS ? at + RETRY_DELAY_MS : null,
      }));
    }
  }

  async function executeRun(runId: string, trigger: DailyReportTrigger, reportDate: string, controller: AbortController, runStartedAt: number): Promise<void> {
    const { settings } = store.loadSettings();
    const runRecord: DailyReportRunRecord = {
      id: runId,
      trigger,
      reportDate,
      startedAt: runStartedAt,
      finishedAt: null,
      status: 'running',
      durationMs: null,
      provider: runner.provider,
      model: settings.model,
      reportId: null,
      error: null,
      promptBytes: 0,
      collectedSources: 0,
      degradedSources: 0,
    };
    safeStoreWrite('运行开始日志', () => store.saveRun(runRecord));

    try {
      const collected = await collectDailyReportContext(collectors, {
        includeNews: settings.includeNews,
        includeOpportunities: settings.includeOpportunities,
        now: runStartedAt,
        signal: controller.signal,
      });
      if (controller.signal.aborted) {
        const finishedAt = now();
        safeStoreWrite('取消运行日志', () => store.saveRun({
          ...runRecord,
          status: 'cancelled',
          finishedAt,
          durationMs: Math.max(0, finishedAt - runStartedAt),
          error: '生成已取消',
        }));
        return;
      }

      const memory = store.loadMemory();
      const { prompt, promptBytes } = buildDailyReportPrompt({
        collected,
        memory,
        settings,
        now: runStartedAt,
      });
      runRecord.promptBytes = promptBytes;
      runRecord.collectedSources = collected.facts.moduleCounts.enabled;
      runRecord.degradedSources = collected.facts.moduleCounts.degraded + collected.facts.moduleCounts.unavailable;

      const result = await runner.run({
        runId,
        prompt,
        schema: (await import('./schema.ts')).DAILY_REPORT_JSON_SCHEMA,
        timeoutMs: settings.timeoutSeconds * 1000,
        model: settings.model,
        effort: settings.effort,
        signal: controller.signal,
      });

      const finishedAt = now();
      if (controller.signal.aborted || shutdown) {
        safeStoreWrite('取消运行日志', () => store.saveRun({
          ...runRecord,
          status: 'cancelled',
          finishedAt,
          durationMs: Math.max(0, finishedAt - runStartedAt),
          error: '生成已取消',
        }));
        return;
      }
      if (!result.ok) {
        const status: DailyReportRunRecord['status'] = result.kind === 'cancelled'
          ? 'cancelled'
          : result.kind === 'auth_expired'
            ? 'auth_expired'
            : 'failed';
        safeStoreWrite('运行失败日志', () => store.saveRun({
          ...runRecord,
          status,
          finishedAt,
          durationMs: result.durationMs,
          error: result.message,
        }));
        if (result.kind === 'auth_expired') {
          handleAuthExpired(result.message, finishedAt);
        } else if (trigger === 'scheduled' && result.kind !== 'cancelled') {
          recordScheduleAttempt(reportDate, false, finishedAt);
        }
        log(`AI 每日汇报：本次生成未完成（${status}）：${result.message}`);
        return;
      }

      let output;
      try {
        output = parseDailyReportOutput(result.output, collected.facts.reportDate);
      } catch (parseError) {
        const msg = describe(parseError);
        safeStoreWrite('输出校验失败日志', () => store.saveRun({
          ...runRecord,
          status: 'failed',
          finishedAt,
          durationMs: result.durationMs,
          error: msg,
        }));
        if (trigger === 'scheduled') recordScheduleAttempt(reportDate, false, finishedAt);
        log(`AI 每日汇报：模型输出校验失败：${msg}`);
        return;
      }

      // Re-read latest settings right before persistence/delivery (L089/L091) so disabling Feishu mid-run takes effect.
      const latestSettings = store.loadSettings().settings;
      const reportId = newId().slice(0, 16);
      const record: DailyReportRecord = {
        id: reportId,
        runId,
        reportDate: collected.facts.reportDate,
        createdAt: finishedAt,
        trigger,
        provider: runner.provider,
        model: settings.model,
        effort: settings.effort,
        facts: collected.facts,
        output,
        deliveryStatus: latestSettings.sendFeishu ? 'pending' : 'skipped',
        deliveredAt: null,
        deliveryError: latestSettings.sendFeishu ? null : '设置已关闭自动推送飞书',
        deliveryAttempts: 0,
      };

      const saved = safeStoreWrite('日报归档', () => store.saveReport(record));
      if (!saved) {
        safeStoreWrite('写库失败运行日志', () => store.saveRun({
          ...runRecord,
          status: 'failed',
          finishedAt,
          durationMs: result.durationMs,
          error: '日报写入 daily-report.sqlite 失败',
        }));
        if (trigger === 'scheduled') recordScheduleAttempt(reportDate, false, finishedAt);
        return;
      }

      // Clear any previous auth_expired status on first successful run.
      const prevAuth = store.loadAuthStatus();
      if (!prevAuth.ok) {
        safeStoreWrite('恢复凭据状态', () => store.saveAuthStatus(okDailyReportAuth(prevAuth.episode)));
      }
      updateMemoryWith(record, finishedAt);
      if (trigger === 'scheduled') recordScheduleAttempt(reportDate, true, finishedAt);

      safeStoreWrite('运行成功日志', () => store.saveRun({
        ...runRecord,
        status: 'succeeded',
        finishedAt,
        durationMs: result.durationMs,
        reportId,
        error: null,
      }));

      if (latestSettings.sendFeishu && !controller.signal.aborted && !shutdown) {
        sendingReportIds.add(record.id);
        try {
          await deliverCard(record, { allowSkipped: true, signal: controller.signal });
        } finally {
          sendingReportIds.delete(record.id);
        }
      }
    } catch (error) {
      const finishedAt = now();
      const message = describe(error);
      safeStoreWrite('异常运行日志', () => store.saveRun({
        ...runRecord,
        status: controller.signal.aborted ? 'cancelled' : 'failed',
        finishedAt,
        durationMs: Math.max(0, finishedAt - runStartedAt),
        error: message,
      }));
      if (trigger === 'scheduled' && !controller.signal.aborted) {
        recordScheduleAttempt(reportDate, false, finishedAt);
      }
      log(`AI 每日汇报：运行异常：${message}`);
    } finally {
      if (activeRun?.runId === runId) activeRun = null;
    }
  }

  function startRun(trigger: DailyReportTrigger): { started: true; runId: string; reportDate: string } {
    if (shutdown) throw new ContractError(409, 'shutting_down', '服务正在停止');
    if (activeRun) throw new ContractError(409, 'daily_report_busy', '已有正在生成的每日汇报，请等待完成或先中止');
    if (!store.available) throw new ContractError(503, 'daily_report_store_unavailable', store.error ?? '每日汇报存储不可用');
    const at = now();
    if (trigger === 'manual' && at - lastManualAt < manualCooldownMs) {
      const waitSec = Math.ceil((manualCooldownMs - (at - lastManualAt)) / 1000);
      throw new ContractError(409, 'daily_report_cooldown', `请等待 ${waitSec} 秒后再手动触发生成`);
    }
    const runId = newId().slice(0, 16);
    const reportDate = chinaDateOf(at);
    const controller = new AbortController();
    if (trigger === 'manual') lastManualAt = at;
    const entry = { runId, trigger, reportDate, startedAt: at, controller, promise: Promise.resolve() };
    activeRun = entry;
    entry.promise = executeRun(runId, trigger, reportDate, controller, at).catch(error => {
      if (activeRun?.runId === runId) activeRun = null;
      log(`AI 每日汇报异常中止：${describe(error)}`);
    });
    return { started: true, runId, reportDate };
  }

  function cancelRun(body: unknown): { cancelled: true; runId: string } {
    const raw = exactKeys(body, ['runId']);
    if (typeof raw.runId !== 'string' || !raw.runId.trim()) {
      throw new ContractError(400, 'invalid_run_id', '缺少有效的运行编号 runId');
    }
    if (!activeRun) throw new ContractError(409, 'daily_report_idle', '当前没有正在生成的每日汇报');
    if (activeRun.runId !== raw.runId.trim()) {
      throw new ContractError(409, 'run_mismatch', '要中止的运行编号与当前运行不一致，请刷新后核对');
    }
    activeRun.controller.abort();
    return { cancelled: true, runId: activeRun.runId };
  }

  function saveSettings(body: unknown) {
    const parsed = parseDailyReportSettingsInput(body);
    return store.saveSettings(parsed.settings, parsed.expectedRevision, now());
  }

  async function saveRobot(body: unknown) {
    const view = await robotStore.save(body);
    log('AI 每日汇报：已更新独立飞书日报机器人配置');
    return view;
  }

  async function removeRobot() {
    const view = await robotStore.remove();
    log('AI 每日汇报：已移除独立飞书日报机器人配置');
    return view;
  }

  async function testRobot(): Promise<{ ok: true; sentAt: number }> {
    const { secret, error: fileError } = robotStore.readSecret();
    if (!secret) {
      throw new ContractError(400, 'robot_not_configured', fileError ?? '请先保存独立的飞书日报机器人 Webhook');
    }
    const at = now();
    const card = dailyReportTestCard(at);
    try {
      await sendFeishu(secret, { msg_type: 'interactive', card }, { ...(fetchImpl ? { fetchImpl } : {}), now, signal: shutdownController.signal });
    } catch (error) {
      throw new ContractError(502, 'feishu_send_failed', error instanceof Error ? error.message.slice(0, 200) : '测试卡片发送失败');
    }
    log('AI 每日汇报：独立飞书日报机器人测试卡片发送成功');
    return { ok: true, sentAt: now() };
  }

  async function resendReport(reportId: string): Promise<DailyReportRecord> {
    if (!store.available) throw new ContractError(503, 'daily_report_store_unavailable', store.error ?? '每日汇报存储不可用');
    const record = store.getReport(reportId);
    if (!record) throw new ContractError(404, 'report_not_found', '未找到指定的日报记录');
    if (sendingReportIds.has(reportId)) {
      throw new ContractError(409, 'delivery_in_progress', '该日报正在推送中，请稍候');
    }
    sendingReportIds.add(reportId);
    try {
      const updated = await deliverCard(record, { allowSkipped: false });
      if (updated.deliveryStatus !== 'sent') {
        throw new ContractError(502, 'feishu_send_failed', updated.deliveryError ?? '重发飞书卡片失败');
      }
      return updated;
    } finally {
      sendingReportIds.delete(reportId);
    }
  }

  function getReport(reportId: string): DailyReportRecord {
    if (!store.available) throw new ContractError(503, 'daily_report_store_unavailable', store.error ?? '每日汇报存储不可用');
    const record = store.getReport(reportId);
    if (!record) throw new ContractError(404, 'report_not_found', '未找到指定的日报记录');
    return record;
  }

  async function tick(): Promise<void> {
    if (shutdown || activeRun || !store.available) return;
    const at = now();
    if (at - startedAt < warmupMs) return;
    const { settings } = store.loadSettings();
    if (!settings.enabled) return;
    const auth = store.loadAuthStatus();
    if (!auth.ok) return;

    const today = chinaDateOf(at);
    const schedule = store.loadScheduleState();
    if (schedule.lastScheduledDate === today) return;

    const dueAt = chinaDueAt(today, settings.scheduleHourUtc8, settings.scheduleMinuteUtc8);
    if (at < dueAt || at > dueAt + SCHEDULE_GRACE_MS) return;

    if (schedule.lastAttemptDate === today) {
      if (schedule.attemptCount >= MAX_DAILY_SCHEDULE_ATTEMPTS) return;
      if (schedule.retryAfter !== null && at < schedule.retryAfter) return;
    }

    try {
      startRun('scheduled');
    } catch (error) {
      log(`AI 每日汇报定时触发跳过：${describe(error)}`);
    }
  }

  function view(): DailyReportView {
    const at = now();
    const { revision, settings } = store.loadSettings();
    const auth = store.loadAuthStatus();
    const schedule = store.loadScheduleState();
    const reports = store.listReports(30);
    const runs = store.listRuns(20);
    const memory = store.loadMemory();
    const robot = robotStore.view();
    const nextRunAt = settings.enabled && auth.ok
      ? nextScheduledAt(at, settings.scheduleHourUtc8, settings.scheduleMinuteUtc8, schedule.lastScheduledDate, SCHEDULE_GRACE_MS, schedule, MAX_DAILY_SCHEDULE_ATTEMPTS)
      : null;

    return {
      available: store.available,
      storeError: store.error,
      provider: runner.provider,
      bin: runner.bin,
      revision,
      settings,
      auth,
      robot,
      running: activeRun ? {
        runId: activeRun.runId,
        trigger: activeRun.trigger,
        reportDate: activeRun.reportDate,
        startedAt: activeRun.startedAt,
      } : null,
      nextRunAt,
      schedule,
      latest: reports[0] ?? null,
      reports: reports.map(toSummaryItem),
      runs,
      memory,
      now: at,
    };
  }

  function abort(): void {
    shutdown = true;
    shutdownController.abort();
    activeRun?.controller.abort();
  }

  async function close(): Promise<void> {
    abort();
    if (activeRun) {
      const running = activeRun;
      await running.promise.catch(() => undefined);
    }
    store.close();
  }

  return {
    view,
    getReport,
    refresh: () => startRun('manual'),
    cancel: cancelRun,
    saveSettings,
    saveRobot,
    removeRobot,
    testRobot,
    resendReport,
    tick,
    abort,
    close,
  };
}

export type DailyReportService = ReturnType<typeof createDailyReportService>;
