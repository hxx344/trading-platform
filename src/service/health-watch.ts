import { randomUUID } from 'node:crypto';
import { countersFrom, type RuntimeCounters } from '../core/runtime-metrics.ts';
// The parts the trading service depends on but does not run itself: the public market process, the control process in
// front of the page, the DEX process and the perpetual collector's venues. A problem that lasts is posted to
// Feishu once (some repeat while they last) and its end is posted too. Nothing here decides readiness: /api/ready and
// the second server's heartbeat still only speak for this process, so restarting the market or control process during
// an upgrade never makes the executor look down.
import { dexStatus, type DexStatus } from '../dex/ipc.ts';
import { marketHealth } from '../market/ipc.ts';
import type { PerpetualStatusView } from '../monitor/perpetual.ts';
import { redactDiagnostic } from '../redact-diagnostic.ts';
import {
  createBackupHealthMonitor,
  defaultBackupStatusFile,
  type BackupHealthMonitor,
  type BackupHealthOptions,
  type BackupHealthView,
} from './backup-health.ts';
import type { IncidentRecorder, NoticeKind } from './dependency-history.ts';
import { lasted } from './feishu.ts';
import type { WatchStatus } from './watch.ts';

export const HEALTH_TICK_MS = 10_000;
/** The market or control process unreachable this long is posted. */
export const PROCESS_DOWN_AFTER_MS = 30_000;
/** The DEX process blocks its probe while a backtest runs (up to 120 s, docs/dexspread.md 11.7), so it gets longer. */
export const DEX_DOWN_AFTER_MS = 180_000;
/** A venue of the perpetual collector not live this long is posted, once (its end too). */
export const FEED_DOWN_AFTER_MS = 120_000;
/** While the market or control process stays down, the post is repeated this often. */
export const HEALTH_REPEAT_MS = 30 * 60_000;
const PROBE_TIMEOUT_MS = 3_000;
/**
 * Right after this service starts, a venue it has not yet tried shows as down (perpetual.ts starts every venue
 * connecting). For this long such a state is not recorded in the history:
 * it would carry on the last process's open event and add a short event per account on every restart. Kept below every
 * afterMs, so no alert falls inside it; the alerts themselves are not affected.
 */
export const STARTUP_GRACE_MS = 30_000;

export interface IncidentView { key: string; title: string; subject: string; problem: string; since: number; alerted: boolean; eventId?: string }
type Incident = IncidentView & { sentAt: number | null; owed: boolean; failing: boolean };

/** Persistent keyed notifier for restart-safe deduplication (e.g. backup status incidents). */
export type KeyedNotifier = (key: string, text: string) => { outboxId?: number | null; deduplicated?: boolean } | number | null | void;

/**
 * Open problems by key. observe() with a problem starts or keeps one, posting it once it has lasted afterMs (and again
 * every repeatMs, when given); observe() with null ends it, posting the recovery only if the problem had been posted.
 * A post counts only once notify() returned (the notifier queued it durably): one that throws leaves the incident as it
 * was, so the next observe() tries the same post again, and a recovery is never posted for an alert that was not.
 * The recorder (dependency-history.ts) is told what was seen and queued; it never throws into the watch.
 */
export function createIncidents({ notify, notifyKeyed, now = Date.now, log = line => process.stderr.write(`${line}\n`), recorder }: { notify: (text: string) => number | null | void; notifyKeyed?: KeyedNotifier; now?: () => number; log?: (line: string) => void; recorder?: IncidentRecorder }) {
  const open = new Map<string, Incident>();
  const startedAt = now();
  let recorderFailing = false;
  let keyedNotifier: KeyedNotifier | undefined = notifyKeyed;
  const record = (write: (target: IncidentRecorder) => void): void => {
    if (!recorder) return;
    try { write(recorder); recorderFailing = false; }
    catch (error) { if (!recorderFailing) log(`依赖故障历史记录出错（巡检照常）：${error instanceof Error ? error.message.slice(0, 160) : String(error)}`); recorderFailing = true; }
  };
  // One log line per incident while its posts keep failing (every 10 s otherwise), another once one goes through.
  const queued = (entry: Incident, text: string, kind: NoticeKind, dedupKey?: string): boolean => {
    try {
      let outboxId: number | null = null;
      let deduplicated = false;
      if (dedupKey && keyedNotifier) {
        const res = keyedNotifier(dedupKey, text);
        if (typeof res === 'number') outboxId = res;
        else if (res && typeof res === 'object') {
          outboxId = typeof res.outboxId === 'number' ? res.outboxId : null;
          deduplicated = Boolean(res.deduplicated);
        }
      } else {
        const id = notify(text);
        outboxId = typeof id === 'number' ? id : null;
      }
      const at = now();
      if (!deduplicated) record(target => target.notice(entry.key, kind, at, outboxId));
      if (entry.failing) log(`依赖巡检告警已恢复入队：${entry.title}，${entry.subject}`);
      entry.failing = false;
      return true;
    } catch (error) {
      if (!entry.failing) log(`依赖巡检告警未能入队，之后每轮重试：${entry.title}，${entry.subject}：${error instanceof Error ? error.message.slice(0, 160) : String(error)}`);
      entry.failing = true;
      return false;
    }
  };
  return {
    setKeyedNotifier(next: KeyedNotifier | undefined): void {
      keyedNotifier = next;
    },
    /** starting: the problem is only that the dependency has not been tried since this service started. */
    observe(
      key: string,
      title: string,
      subject: string,
      problem: string | null,
      {
        afterMs,
        repeatMs,
        starting = false,
        eventId,
        recoveryKey,
        recoveryDetail,
      }: {
        afterMs: number;
        repeatMs: number | null;
        starting?: boolean;
        eventId?: string;
        recoveryKey?: string;
        recoveryDetail?: string;
      },
    ): void {
      const at = now();
      let entry = open.get(key);
      if (problem === null) {
        record(target => target.healthy(key, at));
        // Kept open until its recovery is queued. An alert that came due but never got queued is posted now with its
        // recovery, so the problem is not lost because it ended before the queue came back.
        if (entry?.sentAt != null) {
          const recoveryText = entry.eventId
            ? `【${entry.title}恢复】${entry.subject}${recoveryDetail ? `：${recoveryDetail}` : ''}（原事件ID：${entry.eventId}，异常共约 ${lasted(Math.max(0, at - entry.since))}）`
            : `【${title}恢复】${subject}，异常共约 ${lasted(at - entry.since)}`;
          const dedupKey = entry.eventId ? `backup-recovery:${entry.eventId}:${recoveryKey ?? 'ok'}` : undefined;
          if (!queued(entry, recoveryText, 'recovery', dedupKey)) return;
        } else if (entry?.sentAt === null && entry.owed) {
          const lateText = entry.eventId
            ? `【${entry.title}（已恢复）】${entry.subject}：${entry.problem}${recoveryDetail ? `；${recoveryDetail}` : ''}（原事件ID：${entry.eventId}，共约 ${lasted(Math.max(0, at - entry.since))}，告警当时未能入队，现已恢复）`
            : `【${title}（已恢复）】${subject}：${entry.problem}，共约 ${lasted(at - entry.since)}，告警当时未能入队，现已恢复`;
          const dedupKey = entry.eventId ? `backup-late-recovery:${entry.eventId}:${recoveryKey ?? 'ok'}` : undefined;
          if (!queued(entry, lateText, 'late-recovery', dedupKey)) return;
        }
        if (entry) record(target => target.closed(key, at, 'handoff'));
        open.delete(key);
        return;
      }
      // If a keyed episode changes its stable eventId (e.g. recovered and failed again between ticks), start a fresh episode.
      if (entry && eventId && entry.eventId && entry.eventId !== eventId) {
        record(target => target.closed(key, at, 'handoff'));
        open.delete(key);
        entry = undefined;
      }
      const current = entry ?? { key, title, subject, problem, since: at, alerted: false, sentAt: null, owed: false, failing: false, ...(eventId ? { eventId } : {}) };
      current.title = title;
      current.subject = subject;
      current.problem = problem;
      if (eventId) current.eventId = eventId;
      open.set(key, current);
      if (!starting || at - startedAt >= Math.min(STARTUP_GRACE_MS, afterMs)) record(target => target.problem(key, title, subject, problem, current.since, at));
      if (current.sentAt === null) {
        if (at - current.since < afterMs) return;
        const duration = at - current.since;
        const alertText = current.eventId
          ? `【${title}】${subject}：${problem}${duration > 0 ? `，已持续约 ${lasted(duration)}` : ''}（事件ID：${current.eventId}）`
          : `【${title}】${subject}：${problem}，已持续约 ${lasted(duration)}`;
        const dedupKey = current.eventId ? `backup-alert:${current.eventId}` : undefined;
        if (!queued(current, alertText, 'alert', dedupKey)) { current.owed = true; return; }
        current.sentAt = at; current.alerted = true; current.owed = false;
      } else if (repeatMs !== null && at - current.sentAt >= repeatMs) {
        const repeatText = current.eventId
          ? `【${title}仍未恢复】${subject}：${problem}，已持续约 ${lasted(at - current.since)}（事件ID：${current.eventId}）`
          : `【${title}仍未恢复】${subject}：${problem}，已持续约 ${lasted(at - current.since)}`;
        if (queued(current, repeatText, 'repeat')) current.sentAt = at;
      }
    },
    /** Drops the problems under a key prefix without a recovery post: what they watched was switched off. */
    forget(prefix: string): void {
      const at = now();
      for (const key of [...open.keys()]) if (key.startsWith(prefix)) { record(target => target.closed(key, at, 'forgotten')); open.delete(key); }
    },
    /** Writes what the recorder collected this tick (one transaction); a failure stays with the recorder. */
    flush(): void { const at = now(); record(target => target.flush(at)); },
    view: (): IncidentView[] => [...open.values()].map(({ sentAt: _, owed: _owed, failing: _failing, ...item }) => item),
  };
}

export interface ProcessHealth {
  /** null before the first probe. */
  ok: boolean | null;
  checkedAt: number | null;
  lastOkAt: number | null;
  error: string | null;
  /** Restarts seen since this service started (market and DEX only: its instance id changed). */
  restarts: number;
  /** The DEX process's own figures from its status (docs/dexspread.md 11.7). */
  process?: DexStatus['process'];
}

/** One line of the page's connection badge (web/src/ConnectionStatus.tsx). */
export interface ConnectionView { id: string; label: string; state: 'ok' | 'warn' | 'down' | 'unknown'; detail: string }
/** A heartbeat that last got through longer ago than this shows as late. */
const HEARTBEAT_LATE_MS = 3 * 60_000;

export interface HealthWatchOptions {
  marketSocketPath?: string;
  /** The DEX spread process (docs/dexspread.md 第 11 节); its restarts and outages are posted like the market's. */
  dexSocketPath?: string;
  /** The browser port, when a separate control process listens on it. */
  controlPort?: number;
  /** The perpetual collector's status while it runs; null when there is none or it is switched off. */
  perpetual?: () => PerpetualStatusView | null;
  /** Queues a message durably and returns its outbox id (null: only logged); throws when it could not (health-watch then tries again on a later tick). */
  notify: (text: string) => number | null | void;
  /** Optional persistent deduplicating notifier keyed by stable incident ID (e.g. backup status alerts across restarts). */
  notifyKeyed?: KeyedNotifier;
  /** Optional read-only disaster-recovery backup status monitor (docs/backup.md #258). Defaults to auto-discovery in installed releases. */
  backup?: BackupHealthOptions | false;
  /** Keeps the incidents across restarts for the page's timeline (dependency-history.ts); absent: memory only, as before. */
  history?: IncidentRecorder;
  now?: () => number;
  log?: (line: string) => void;
  probeMarket?: (socketPath: string) => Promise<unknown>;
  probeDex?: (socketPath: string) => Promise<DexStatus>;
  probeControl?: (port: number, id: string) => Promise<void>;
}

const clip = (text: string, max = 160) => text.length > max ? `${text.slice(0, max)}…` : text;
const reason = (error: unknown) => clip(redactDiagnostic(error instanceof Error ? (error.cause instanceof Error ? `${error.message}（${error.cause.message}）` : error.message) : String(error)));
const FEED_STATUS: Record<string, string> = { connecting: '连接中', stale: '数据过期', error: '出错', disabled: '已停用', live: '正常' };

/** Any HTTP answer from the control port means the control process is up; only a refused, reset or silent connection is not. */
async function probeControlPort(port: number, id: string): Promise<void> {
  const response = await fetch(`http://127.0.0.1:${port}/api/ready?runtimeProbe=${id}`, { signal: AbortSignal.timeout(PROBE_TIMEOUT_MS), redirect: 'manual' });
  await response.body?.cancel();
}

export function createHealthWatch({ marketSocketPath, dexSocketPath, controlPort, perpetual, notify, notifyKeyed, backup, history, now = Date.now, log = line => process.stderr.write(`${line}\n`), probeMarket = marketHealth, probeDex = socket => dexStatus(socket), probeControl = probeControlPort }: HealthWatchOptions) {
  const incidents = createIncidents({ notify, ...(notifyKeyed ? { notifyKeyed } : {}), now, log, ...(history ? { recorder: history } : {}) });
  const initBackupMonitor = (cfg: BackupHealthOptions | false | undefined): BackupHealthMonitor | null => {
    if (cfg === false) return null;
    if (cfg !== undefined) return createBackupHealthMonitor({ ...cfg, now });
    const discovered = defaultBackupStatusFile();
    if (!discovered) return null;
    return createBackupHealthMonitor({ statusFile: discovered.path, requireRootOwner: discovered.requireRootOwner, now });
  };
  let backupMonitor: BackupHealthMonitor | null = initBackupMonitor(backup);
  let backupView: BackupHealthView | null = null;
  /** A market restart seen but not yet queued (retried on the next tick). */
  let restartPending: boolean | 'failing' = false;
  const blank = (): ProcessHealth => ({ ok: null, checkedAt: null, lastOkAt: null, error: null, restarts: 0 });
  const market = marketSocketPath ? blank() : null, control = controlPort !== undefined ? blank() : null;
  // Keep private counters out of the public runtime/status projection.
  let marketRuntime: RuntimeCounters | null = null, dexRuntime: RuntimeCounters | null = null;
  let marketInstance: string | null = null, marketBuild: string | null = null;
  const dex = dexSocketPath ? blank() : null;
  let dexInstance: string | null = null, dexBuild: string | null = null, dexRestartPending: boolean | 'failing' = false;
  const record = (row: ProcessHealth, error: unknown | null) => {
    row.checkedAt = now();
    row.ok = error === null;
    if (error === null) { row.lastOkAt = row.checkedAt; row.error = null; } else row.error = reason(error);
  };

  async function checkMarket(): Promise<void> {
    if (!market || !marketSocketPath) return;
    try {
      const status = await probeMarket(marketSocketPath) as { instance?: unknown; build?: unknown; process?: unknown; runtime?: unknown } | null;
      const instance = typeof status?.instance === 'string' ? status.instance : null;
      const build = typeof status?.build === 'string' && status.build ? status.build : null;
      const proc = status?.process && typeof status.process === 'object' ? status.process as Record<string, unknown> : null;
      record(market, null);
      marketRuntime = countersFrom(status?.runtime);
      if (proc && typeof proc.rss === 'number' && typeof proc.heapUsed === 'number' && (typeof proc.loopDelayMs === 'number' || proc.loopDelayMs === null)) {
        market.process = { rss: proc.rss, heapUsed: proc.heapUsed, loopDelayMs: proc.loopDelayMs };
      } else {
        delete market.process;
      }
      if (instance && marketInstance && instance !== marketInstance) {
        if (build && marketBuild && build !== marketBuild) {
          log('行情服务已切换至新版本实例（升级重启）');
        } else {
          market.restarts += 1;
          restartPending = true;
        }
      }
      if (instance) marketInstance = instance;
      if (build) marketBuild = build;
    } catch (error) { record(market, error); }
    // Outside the probe: a notifier that cannot queue is not a market that cannot be reached.
    if (restartPending) {
      try { notify('【行情服务已重启】公开行情进程（trading-platform-market）换了新实例，期间的行情订阅已重新建立；如非升级所致，请查看该服务日志'); restartPending = false; }
      catch (error) { if (restartPending !== 'failing') log(`行情服务重启通知未能入队，之后每轮重试：${reason(error)}`); restartPending = 'failing'; }
    }
    incidents.observe('market', '行情服务不可用', '公开行情进程（trading-platform-market）', market.ok ? null : `无法连接：${market.error}`, { afterMs: PROCESS_DOWN_AFTER_MS, repeatMs: HEALTH_REPEAT_MS });
  }

  async function checkDex(): Promise<void> {
    if (!dex || !dexSocketPath) return;
    try {
      const status = await probeDex(dexSocketPath);
      const build = typeof status.build === 'string' && status.build ? status.build : null;
      record(dex, null);
      dexRuntime = countersFrom(status.runtime);
      dex.process = status.process;
      if (dexInstance && status.instance !== dexInstance) {
        if (build && dexBuild && build !== dexBuild && !status.crash) {
          log('DEX 价差服务已切换至新版本实例（升级重启）');
        } else {
          dex.restarts += 1;
          dexRestartPending = true;
        }
      }
      dexInstance = status.instance;
      if (build) dexBuild = build;
    } catch (error) { record(dex, error); }
    if (dexRestartPending) {
      try { notify('【DEX 价差服务已重启】DEX 价差进程（trading-platform-dex）换了新实例，采集与模拟盘已重新开始；如非升级所致，请查看该服务日志（journalctl -u trading-platform-dex）'); dexRestartPending = false; }
      catch (error) { if (dexRestartPending !== 'failing') log(`DEX 价差服务重启通知未能入队，之后每轮重试：${reason(error)}`); dexRestartPending = 'failing'; }
    }
    incidents.observe('dex', 'DEX 价差服务不可用', 'DEX 价差进程（trading-platform-dex）', dex.ok ? null : `无法连接：${dex.error}；DEX 价差页面暂不可用，交易执行不受影响`, { afterMs: DEX_DOWN_AFTER_MS, repeatMs: HEALTH_REPEAT_MS });
  }

  // Only a counter returned via the private hop for this particular check counts.
  // Busy or legacy controls can answer HTTP without sending any counters.
  let controlRuntime: RuntimeCounters | null = null;
  let pending: { id: string; sample: RuntimeCounters | null } | null = null;
  function observeControl(raw: string, id: string | null) {
    if (!pending || pending.id !== id) return;
    try { pending.sample = countersFrom(JSON.parse(raw)); } catch { pending.sample = null; }
  }
  async function checkControl(): Promise<void> {
    if (!control || controlPort === undefined) return;
    const check = { id: randomUUID(), sample: null };
    pending = check;
    try {
      await probeControl(controlPort, check.id);
      controlRuntime = check.sample;
      record(control, null);
    } catch (error) {
      controlRuntime = null;
      record(control, error);
    } finally { pending = null; }
    incidents.observe('control', '页面控制面不可用', `控制面进程（trading-platform-control，端口 ${controlPort}）`, control.ok ? null : `无法连接：${control.error}；页面打不开，交易执行不受影响（探测经控制面转回本服务，本服务长时间繁忙时也会如此）`, { afterMs: PROCESS_DOWN_AFTER_MS, repeatMs: HEALTH_REPEAT_MS });
  }

  function checkFeeds(): void {
    const view = perpetual?.() ?? null;
    if (!view?.running) { incidents.forget('feed:'); return; }
    const at = now();
    for (const venue of view.venues) {
      const problem = venue.status === 'live' || venue.status === 'disabled' ? null
        : `${FEED_STATUS[venue.status] ?? venue.status}${venue.lastMessageAt ? `，最后一条消息在 ${lasted(Math.max(0, at - venue.lastMessageAt))}前` : '，尚未收到消息'}${venue.error ? `：${clip(redactDiagnostic(venue.error), 100)}` : ''}`;
      incidents.observe(`feed:${venue.id}`, '永续行情断流', `${venue.id}`, problem,
        { afterMs: FEED_DOWN_AFTER_MS, repeatMs: null, starting: venue.status === 'connecting' && venue.lastMessageAt === null && !venue.error });
    }
  }

  async function checkBackup(): Promise<void> {
    if (!backupMonitor) return;
    const { view, reports } = await backupMonitor.check();
    backupView = view;
    if (view.state === 'disabled') {
      incidents.forget('backup:');
      return;
    }
    for (const report of reports) {
      if (report.forget) {
        incidents.forget(report.key);
        continue;
      }
      incidents.observe(report.key, report.title, report.subject, report.problem, {
        afterMs: 0,
        repeatMs: null,
        ...(report.eventId ? { eventId: report.eventId } : {}),
        ...(report.recoveryKey ? { recoveryKey: report.recoveryKey } : {}),
        ...(report.recoveryDetail ? { recoveryDetail: report.recoveryDetail } : {}),
      });
    }
  }

  return {
    async tick(): Promise<void> {
      await Promise.all([checkMarket(), checkDex(), checkControl(), checkBackup()]);
      checkFeeds();
      incidents.flush();
    },
    configureBackup(config: { backup?: BackupHealthOptions | false; notifyKeyed?: KeyedNotifier }): void {
      if (config.notifyKeyed !== undefined) incidents.setKeyedNotifier(config.notifyKeyed);
      if (config.backup !== undefined) {
        backupMonitor = initBackupMonitor(config.backup);
        backupView = null;
        if (!backupMonitor) incidents.forget('backup:');
      }
    },
    observeControl,
    counters: () => ({ market: market?.ok ? marketRuntime : null, dex: dex?.ok ? dexRuntime : null, control: controlRuntime }),
    view: () => ({ market, ...(dex ? { dex } : {}), control, ...(backupView ? { backup: backupView } : {}), incidents: incidents.view() }),
    /** What the service is connected to, one line each, for the page's top bar; parts that are not set up are left out. */
    connections(heartbeat: WatchStatus | null): ConnectionView[] {
      const list: ConnectionView[] = [];
      const processLine = (id: string, label: string, row: ProcessHealth | null) => {
        if (!row) return;
        list.push({ id, label, state: row.ok === null ? 'unknown' : row.ok ? 'ok' : 'down',
          detail: row.ok === null ? '检测中' : row.ok ? `正常${row.restarts ? `（本次启动以来重启 ${row.restarts} 次）` : ''}` : `无法连接：${row.error ?? '未知原因'}` });
      };
      const appendProcess = (row: ProcessHealth | null) => {
        if (!row?.ok || !row.process) return;
        const line = list[list.length - 1]!, { rss, heapUsed, loopDelayMs } = row.process;
        line.detail += `；内存 ${Math.round(rss / 1048576)} MB（堆 ${Math.round(heapUsed / 1048576)} MB）${loopDelayMs === null ? '' : `，事件循环延迟 p99 ${Math.round(loopDelayMs)} ms`}`;
      };
      processLine('market', '行情服务', market);
      appendProcess(market);
      processLine('dex', 'DEX 价差服务', dex);
      appendProcess(dex);
      processLine('control', '页面控制面', control);
      const view = perpetual?.() ?? null;
      if (view?.running) {
        const active = view.venues.filter(venue => venue.status !== 'disabled'), live = active.filter(venue => venue.status === 'live');
        const others = active.filter(venue => venue.status !== 'live');
        list.push({ id: 'perpetual', label: '永续行情', state: !active.length ? 'unknown' : others.length === 0 ? 'ok' : live.length ? 'warn' : 'down',
          detail: `${live.length}/${active.length} 个交易所正常${others.length ? `；${others.map(venue => `${venue.id} ${FEED_STATUS[venue.status] ?? venue.status}`).join('、')}` : ''}` });
      }
      if (heartbeat) {
        const at = now(), late = heartbeat.lastOkAt === null || at - heartbeat.lastOkAt > HEARTBEAT_LATE_MS;
        list.push({ id: 'heartbeat', label: '副服务器心跳', state: heartbeat.failures === 0 && !late ? 'ok' : heartbeat.lastOkAt === null && heartbeat.failures === 0 ? 'unknown' : late ? 'down' : 'warn',
          detail: heartbeat.failures ? `连续 ${heartbeat.failures} 次推送失败：${clip(heartbeat.lastError ?? '未知原因', 100)}` : heartbeat.lastOkAt === null ? '尚未推送' : `上次送达在 ${lasted(Math.max(0, at - heartbeat.lastOkAt))}前` });
      }
      if (backupView && backupView.state !== 'disabled') {
        list.push({
          id: 'backup',
          label: '灾备备份',
          state: backupView.state === 'error' ? 'down' : backupView.state,
          detail: clip(backupView.summary, 200),
        });
      }
      return list;
    },
  };
}

export type HealthWatch = ReturnType<typeof createHealthWatch>;
