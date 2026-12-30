// Feishu alert infrastructure, outboxes, scheduled summary, crash startup notice, and alert console views
// extracted from src/service/main.ts. Registers all opened SQLite outboxes/settings onto ServiceLifecycle.
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { clearCrashRecord, crashReportKey, readCrashRecord } from '../crash-guard.ts';
import type { Executor } from '../executor.ts';
import type { AlertHooks, AlertRobot } from '../monitor/alerts.ts';
import { redactDiagnostic } from '../redact-diagnostic.ts';
import { openAlertFallback } from './alert-fallback.ts';
import { openAlertPolicy } from './alert-policy.ts';
import type { FeishuSecret, ServiceConfig, ServiceSecrets } from './config.ts';
import { MONITOR_OUTBOX_FILE, sendFeishu, type EventRow, type Notifier, type NotifierOptions, type RenderPendingAlerts } from './feishu.ts';
import { openAlertSettings, type AlertCategory, type AlertGroup } from './feishu-alerts.ts';
import { buildDirectAlertPayload, buildTextAlertPayload, type FeishuCard } from './feishu-card.ts';
import type { ServiceLifecycle } from './lifecycle.ts';
import type { OilRuntime } from './oil.ts';
import type { OptionsSupervisor } from './options.ts';
import type { Summary, SummaryInput, SummaryModule, SummaryOptions } from './summary.ts';
import { oilJobCounts, oilSection, optionsSection, readSection } from './summary-modules.ts';

const FINAL_FLUSH_MS = 5_000;

/** 独立行情告警出站队列（notify-monitor.sqlite）的开启条件：覆盖行情监控、期权 IV 监控、Apyx 监控、币种阶段研判与跨所资金费套利监控。 */
export function shouldOpenMonitorOutbox(input: {
  hasMonitor: boolean;
  hasOptionsIv: boolean;
  hasApyx: boolean;
  hasTokenRegime?: boolean;
  hasOnchainDiscount?: boolean;
  hasFundingArb?: boolean;
  hasFeishuMonitor: boolean;
  outboxExists: boolean;
}): boolean {
  return (input.hasMonitor || input.hasOptionsIv || input.hasApyx || Boolean(input.hasTokenRegime) || Boolean(input.hasOnchainDiscount) || Boolean(input.hasFundingArb))
    && (input.hasFeishuMonitor || input.outboxExists);
}

/**
 * Where the market alerts go (M-3b): secrets.json `feishuMonitor` with its own outbox when set, else the ASTER robot
 * `feishu` in notify.sqlite. Delivery is read from the outbox each alert was queued in, whatever the robot is now; an
 * outbox that could not be opened throws, which the alert service shows and retries.
 */
export function marketAlertHooks({ secrets, notifier, monitorOutbox, monitorOutboxError, send }: {
  secrets: Pick<ServiceSecrets, 'feishu' | 'feishuMonitor'>;
  notifier: Pick<Notifier, 'notify' | 'notifyRepeating' | 'delivery'>;
  monitorOutbox: Pick<Notifier, 'notify' | 'notifyRepeating' | 'delivery'> | null;
  monitorOutboxError: string | null;
  send: (secret: FeishuSecret, text: string, opportunityReceipt?: boolean) => Promise<unknown>;
}): AlertHooks {
  const robot = secrets.feishuMonitor
    ? { name: 'feishuMonitor' as const, secret: secrets.feishuMonitor }
    : secrets.feishu
      ? { name: 'feishu' as const, secret: secrets.feishu }
      : null;
  const outboxOf = (name: AlertRobot): Pick<Notifier, 'notify' | 'notifyRepeating' | 'delivery'> => {
    if (name === 'feishu') return notifier;
    if (!monitorOutbox) throw new Error(`${MONITOR_OUTBOX_FILE} 无法打开：${monitorOutboxError ?? '文件不存在'}`);
    return monitorOutbox;
  };
  return {
    notify: text => robot ? outboxOf(robot.name).notify(text) : null,
    notifyRepeating: (key, text) => { if (robot) outboxOf(robot.name).notifyRepeating(key, text); },
    delivery: (ids, name) => outboxOf(name).delivery(ids),
    robot: () => robot?.name ?? null,
    test: async text => { if (robot) await send(robot.secret, text); },
    sendOpportunity: async (text, beforeSend) => {
      if (!robot) throw new Error('未配置行情飞书机器人');
      beforeSend();
      await send(robot.secret, text, true);
    },
  };
}

/** Reads executor event rows from SQLite with explicit field validation (eliminating unsafe double casts). */
export function readExecutorEventRows(db: DatabaseSync, after: number, limit: number): EventRow[] {
  const rows = db.prepare('SELECT seq, type, at, json, job_id AS jobId FROM events WHERE seq > ? ORDER BY seq LIMIT ?').all(after, limit);
  const result: EventRow[] = [];
  for (const row of rows) {
    if (typeof row.seq !== 'number' || typeof row.type !== 'string' || typeof row.at !== 'number' || typeof row.json !== 'string') continue;
    result.push({
      seq: row.seq,
      type: row.type,
      at: row.at,
      json: row.json,
      jobId: typeof row.jobId === 'string' ? row.jobId : null,
    });
  }
  return result;
}

export interface MonitorRobot {
  readonly name: string;
  readonly secret: FeishuSecret;
  queue(text: string, card?: FeishuCard, category?: AlertCategory, onceKeys?: readonly string[], renderPending?: RenderPendingAlerts): boolean;
  sendTextTest(text: string): Promise<void>;
  sendDirectTest(text: string, card?: FeishuCard): Promise<void>;
}

export interface AlertInfraInput {
  readonly config: ServiceConfig;
  readonly secrets: ServiceSecrets;
  readonly dir: string;
  readonly db: DatabaseSync;
  readonly executor: Executor;
  readonly oil?: OilRuntime;
  readonly options?: OptionsSupervisor;
  readonly hasOptionsIv: boolean;
  readonly hasApyx: boolean;
  readonly hasTokenRegime: boolean;
  readonly hasOnchainDiscount?: boolean;
  readonly hasFundingArb: boolean;
  readonly notifyFetch?: (url: string, init: RequestInit) => Promise<Response>;
  readonly chainArbNotificationExpiry: (key: string, text: string) => number | null;
  readonly alertGroups: () => ReadonlySet<AlertGroup>;
  readonly lifecycle: ServiceLifecycle;
  readonly createNotifier: (options: NotifierOptions) => Notifier;
  readonly createSummary: (options: SummaryOptions) => Summary;
  readonly log: (line: string) => void;
}

export function createAlertInfra(input: AlertInfraInput) {
  const {
    config, secrets, dir, db, executor, oil, options,
    hasOptionsIv, hasApyx, hasTokenRegime, hasOnchainDiscount, hasFundingArb,
    notifyFetch, chainArbNotificationExpiry, alertGroups,
    lifecycle, createNotifier, createSummary, log,
  } = input;

  let notifierRef: Notifier | null = null;
  const alertSettings = openAlertSettings(join(dir, 'notify.sqlite'), {
    robot: secrets.feishu !== null,
    groups: alertGroups,
    onChange: text => {
      if (notifierRef) notifierRef.notify(text, undefined, { bypassPolicy: true, internalNotice: true });
      else log(text);
    },
  });
  lifecycle.register('alertSettings.close', () => alertSettings.close());

  const alertPolicy = openAlertPolicy(join(dir, 'notify.sqlite'), {
    onChange: text => {
      if (notifierRef) notifierRef.notify(text, undefined, { bypassPolicy: true, internalNotice: true });
      else log(text);
    },
  });
  lifecycle.register('alertPolicy.close', () => alertPolicy.close());

  const alertFallback = openAlertFallback(dir, { ...(notifyFetch ? { fetchImpl: notifyFetch } : {}) });
  lifecycle.register('alertFallback.close', () => alertFallback.close());

  const notifier = createNotifier({
    file: join(dir, 'notify.sqlite'),
    feishu: secrets.feishu,
    alertEnabled: category => alertSettings.enabled(category),
    policy: alertPolicy,
    fallback: alertFallback,
    minSendGapMs: notifyFetch ? 0 : 1_200,
    ...(notifyFetch ? { fetchImpl: notifyFetch } : {}),
    chainArbNotificationExpiry: secrets.feishuMonitor ? undefined : chainArbNotificationExpiry,
    events: (after, limit) => readExecutorEventRows(db, after, limit),
    latestSeq: () => (db.prepare('SELECT COALESCE(MAX(seq), 0) AS seq FROM events').get() as { seq: number }).seq,
    ...(oil ? { job: (id: string) => executor.jobView(id) } : {}),
  });
  lifecycle.register('notifier.close', () => notifier.close());

  const intervalMinutes = config.summary?.intervalMinutes ?? 60;
  const summaryModules = (): SummaryModule[] => [
    ...(oil ? [readSection('原油', () => oilSection({ accounts: oil.market.positionsView().accounts, jobs: oilJobCounts(db) }))] : []),
    ...(options ? [readSection('期权', () => optionsSection(options))] : []),
  ];
  const collect = (): SummaryInput => ({ intervalMinutes, modules: summaryModules() });
  const summaryRobot = secrets.feishuScheduled
    ? { secret: secrets.feishuScheduled, kind: 'scheduled' as const }
    : secrets.feishu
      ? { secret: secrets.feishu, kind: 'event' as const }
      : null;
  const summary = createSummary({
    file: join(dir, 'notify.sqlite'),
    intervalMinutes,
    robot: summaryRobot,
    collect,
    ...(notifyFetch ? { fetchImpl: notifyFetch } : {}),
  });
  lifecycle.register('summary.close', () => summary.close());

  let monitorOutbox: Notifier | null = null;
  let monitorOutboxError: string | null = null;
  if (shouldOpenMonitorOutbox({
    hasMonitor: Boolean(config.monitor),
    hasOptionsIv,
    hasApyx,
    hasTokenRegime,
    hasOnchainDiscount,
    hasFundingArb,
    hasFeishuMonitor: Boolean(secrets.feishuMonitor),
    outboxExists: existsSync(join(dir, MONITOR_OUTBOX_FILE)),
  })) {
    try {
      monitorOutbox = createNotifier({
        file: join(dir, MONITOR_OUTBOX_FILE),
        feishu: secrets.feishuMonitor ?? null,
        alertEnabled: category => alertSettings.enabled(category),
        ...(notifyFetch ? { fetchImpl: notifyFetch } : {}),
        chainArbNotificationExpiry,
        events: () => [],
        latestSeq: () => 0,
      });
      const openedOutbox = monitorOutbox;
      lifecycle.register('monitorOutbox.close', () => openedOutbox.close());
    } catch (error) {
      monitorOutboxError = error instanceof Error ? error.message.slice(0, 200) : String(error);
      log(`行情告警的出站队列（${MONITOR_OUTBOX_FILE}）无法打开，行情告警暂停入队：${monitorOutboxError}`);
    }
  }

  const checkpointOutboxes = (): void => {
    try { notifier.checkpointPassive?.(); } catch { /* best effort */ }
    try { monitorOutbox?.checkpointPassive?.(); } catch { /* best effort */ }
  };

  lifecycle.registerFlush('notifier.flush', () => Promise.race([
    Promise.allSettled([notifier.flush(), monitorOutbox?.flush()]).then(() => { checkpointOutboxes(); }),
    new Promise(resolve => setTimeout(resolve, FINAL_FLUSH_MS).unref()),
  ]));

  const buildMonitorRobot = (secret: FeishuSecret, name: string, target: Notifier): MonitorRobot => ({
    name,
    secret,
    queue: (text, card, category, onceKeys, renderPending) => target.enqueue(text, {
      card, category, ...(onceKeys?.length ? { onceKeys, renderPending } : {}),
    }).accepted,
    sendTextTest: text => sendFeishu(
      secret,
      buildTextAlertPayload(text, Date.now(), { redact: redactDiagnostic }),
      { ...(notifyFetch ? { fetchImpl: notifyFetch } : {}) },
    ).then(() => undefined),
    sendDirectTest: (text, card) => sendFeishu(
      secret,
      buildDirectAlertPayload(text, card, Date.now(), { redact: redactDiagnostic }),
      { ...(notifyFetch ? { fetchImpl: notifyFetch } : {}) },
    ).then(() => undefined),
  });

  const monitorRobot: MonitorRobot | null = secrets.feishuMonitor && monitorOutbox
    ? buildMonitorRobot(secrets.feishuMonitor, '行情告警机器人', monitorOutbox)
    : secrets.feishu
      ? buildMonitorRobot(secrets.feishu, '主告警机器人', notifier)
      : null;

  // 币种阶段与资金费按各自出站库的 once 表去重。已配置行情机器人时，不能因开库失败改投主库或按未配置消费。
  const monitorOutboxHooks = (category: (text: string, card?: FeishuCard) => AlertCategory) => {
    if (secrets.feishuMonitor && !monitorOutbox) {
      return { monitorRobotName: '行情告警机器人', monitorOutboxAvailable: false, monitorNotify: () => false, monitorSendTest: undefined };
    }
    return {
      monitorRobotName: monitorRobot?.name ?? null,
      monitorNotify: monitorRobot
        ? (text: string, card?: FeishuCard, eventKeys?: readonly string[], renderPending?: RenderPendingAlerts) =>
          monitorRobot.queue(text, card, category(text, card), eventKeys, renderPending)
        : undefined,
      monitorSendTest: monitorRobot?.sendDirectTest,
    };
  };

  const buildMarketAlertHooks = (): AlertHooks => marketAlertHooks({
    secrets,
    notifier,
    monitorOutbox,
    monitorOutboxError,
    send: (secret, text, opportunityReceipt) => sendFeishu(
      secret,
      buildTextAlertPayload(text, Date.now(), { redact: redactDiagnostic }),
      { fetchImpl: notifyFetch, opportunityReceipt },
    ),
  });

  const emitStartupNotices = (oilText: string, warnings: readonly string[], earlyFaults: string[]): void => {
    const crash = readCrashRecord(dir);
    alertPolicy.beginStartup({ hadCrash: Boolean(crash) });
    if (crash) {
      notifier.notifyOnce(
        crashReportKey(crash),
        `【服务上次异常退出】北京时间 ${new Date(crash.at + 8 * 3600_000).toISOString().slice(0, 19).replace('T', ' ')}，${crash.kind === 'unhandledRejection' ? '未处理的 Promise 拒绝' : '未捕获的异常'}：${crash.message}${crash.stack ? `（${crash.stack.split('\n').slice(0, 3).join(' ← ')}）` : ''}。已由 systemd 重启，进行中的委托按启动核对处理`,
        'service-fault',
      );
      clearCrashRecord(dir);
    }
    notifier.notify(`【服务启动】交易服务已启动${oilText}`, 'service-lifecycle');
    for (const text of warnings) notifier.notify(`【配置未生效】${text}`, 'service-fault');
    notifierRef = notifier;
    for (const text of earlyFaults.splice(0)) {
      try { notifier.notify(text, 'job-fault'); } catch { /* 已写过日志，补发失败不影响启动 */ }
    }
  };

  const recordStoppingNotice = (reason: string, detail: string, isUpdateRestart: boolean): void => {
    const text = reason === 'signal'
      ? '【服务停止】收到停止信号，正常退出'
      : `【服务异常停止】${detail || reason}。请查看服务日志和运行状态`;
    try { notifier.poll(); } catch { /* A failed event read must not suppress the stop alert. */ }
    if (reason === 'signal') {
      const { sendStopAlert } = alertPolicy.recordGracefulStop({ isUpdateRestart });
      if (sendStopAlert) {
        try { notifier.notify(text, 'service-lifecycle', { bypassPolicy: true, internalNotice: true }); } catch { /* best effort */ }
      } else {
        log(`告警：${text}（重启合并窗口已抑制独立停服推送）`);
      }
    } else {
      try { notifier.notify(text, 'service-fault', { bypassPolicy: true }); } catch { /* best effort */ }
    }
  };

  const feishuAlertsView = {
    view: () => alertSettings.view(),
    save: (body: unknown) => alertSettings.save(body),
    console: () => {
      const unacked = alertPolicy.listUnacked({ limit: 50 });
      return {
        policy: alertPolicy.view(),
        unacked: unacked.items,
        unackedCounts: unacked.counts,
        recentHistory: alertPolicy.listRecentHistory(30),
        fallback: alertFallback.view(),
      };
    },
    policyView: () => alertPolicy.view(),
    savePolicy: (body: unknown) => alertPolicy.save(body),
    unacked: (query: Parameters<typeof alertPolicy.listUnacked>[0]) => alertPolicy.listUnacked(query),
    ack: (body: unknown, sid: string) => alertPolicy.ack(body, sid),
    fallbackView: () => alertFallback.view(),
    saveFallback: (body: unknown) => alertFallback.save(body),
    testFallback: (body: unknown, signal: AbortSignal) => alertFallback.test(body, signal),
    removeFallback: (body: unknown) => alertFallback.remove(body),
  };

  return {
    alertSettings,
    alertPolicy,
    alertFallback,
    notifier,
    summary,
    monitorOutbox,
    monitorOutboxError,
    checkpointPassive: checkpointOutboxes,
    monitorRobot,
    monitorOutboxHooks,
    buildMarketAlertHooks,
    emitStartupNotices,
    recordStoppingNotice,
    feishuAlertsView,
  };
}

export type AlertInfraRuntime = ReturnType<typeof createAlertInfra>;
