// The scheduled summary card: one Feishu card per period with a short section per module (summary-modules.ts: oil,
// options). The ASTER pair parts (balances, positions, transfer and ADL per pair) went with the pairs (docs/pair-removal.md).
// It goes to the scheduled robot (secrets.feishuScheduled), or the alert robot when there is none, as the workbench's
// single-robot mode did. The schedule is kept in notify.sqlite: a restart keeps the next due time, missed periods are
// skipped rather than sent in a burst, and a send that keeps failing gives up on its period after three tries. The
// interval comes from config.json until it is set on the 设置 page, which then wins; the page can also ask for a card now.
// A service with no module section sends nothing.
import { DatabaseSync, type StatementSync } from 'node:sqlite';
import { DEFAULT_SQLITE_JOURNAL_SIZE_LIMIT, runPassiveCheckpoint, type WalCheckpointResult } from '../core/sqlite-base.ts';
import type { FeishuSecret } from './config.ts';
import { FeishuSendError, sendFeishu } from './feishu.ts';
import { MIN_SUMMARY_MINUTES } from './alert-policy.ts';
import { redactDiagnostic } from '../redact-diagnostic.ts';
import { reject } from '../contracts.ts';

/** The first card after a fresh start, once the modules have been read. */
export const FIRST_SUMMARY_MS = 2 * 60_000;
const RETRY_MS = 60_000;
const CHECKPOINT_EVERY_MS = 10 * 60_000;
const RATE_LIMIT_BACKOFF_BASE_MS = 5 * 60_000;
const RATE_LIMIT_BACKOFF_MAX_MS = 30 * 60_000;
const TRIES = 3;

export interface SummaryInput {
  intervalMinutes: number;
  /** One line each from other modules, shown above the footer. */
  extraLines?: string[];
  /** The configured oil and options modules (disabled ones are not configured). */
  modules?: SummaryModule[];
}
/** A module's section: its state, the last good read and its job counts only, never amounts (no sum across currencies). */
export type SummaryModule = { name: string; failed: string } | {
  name: string; status: string; running: boolean;
  /** The last good read; null: none yet (or unknown while the module is not running). */
  readAt: number | null; staleAfterMs: number;
  /** The latest read failed; readAt keeps the one before. */
  readError: string | null;
  /** null: unknown (the module is not running). */
  unfinished: number | null; review: number | null;
  note?: string;
};

const text = (value: unknown, limit = 64): string => typeof value === 'string' && value.trim() ? value.replace(/\s+/g, ' ').trim().slice(0, limit) : '待同步';
const label = (content: string, size = 'normal', color = 'default') => ({ tag: 'div', text: { tag: 'plain_text', content, text_size: size, text_color: color } });
/** Clock time in UTC+8, as the workbench's subtitle. */
const china = (at: number): Date => new Date(at + 8 * 3_600_000);
const two = (value: number): string => String(value).padStart(2, '0');

const stamp = (at: number): string => { const t = china(at); return `${two(t.getUTCMonth() + 1)}-${two(t.getUTCDate())} ${two(t.getUTCHours())}:${two(t.getUTCMinutes())}:${two(t.getUTCSeconds())} UTC+8`; };
const ago = (ms: number): string => {
  const seconds = Math.max(0, Math.round(ms / 1000));
  return seconds < 120 ? `${seconds} 秒前` : seconds < 7_200 ? `${Math.round(seconds / 60)} 分钟前` : `${Math.round(seconds / 3_600)} 小时前`;
};

function moduleBlock(module: SummaryModule, now: number): unknown[] {
  if ('failed' in module) return [label(`${text(module.name, 24)}  |  读取失败`, 'heading', 'orange'), label(`摘要读取失败：${text(module.failed, 160)}`, 'normal', 'orange')];
  const elements: unknown[] = [label(`${text(module.name, 24)}  |  ${text(module.status, 80)}`, 'heading', module.running ? 'default' : 'orange')];
  if (module.readAt === null) elements.push(label(module.running ? '尚未成功读取' : '最后成功读取 未知', 'notation', 'orange'));
  else if (now - module.readAt > module.staleAfterMs) elements.push(label(`数据过期：最后成功读取 ${stamp(module.readAt)}（${ago(now - module.readAt)}）`, 'normal', 'orange'));
  else elements.push(label(`最后成功读取 ${stamp(module.readAt)}（${ago(now - module.readAt)}）`, 'notation'));
  if (module.readError) elements.push(label(`最近一次读取失败：${text(module.readError, 160)}`, 'normal', 'orange'));
  const count = (value: number | null) => value === null ? '未知' : String(value);
  elements.push(label(`未结束任务 ${count(module.unfinished)} · 待人工核对 ${count(module.review)}${module.note ? `（${text(module.note, 60)}）` : ''}`, 'normal', module.review ? 'orange' : 'default'));
  return elements;
}

/** The card (Feishu card JSON 2.0) for `input` at `now`. */
export function summaryCard(input: SummaryInput, now: number): Record<string, unknown> {
  const modules = (input.modules ?? []).flatMap((module, index) => [...(index ? [{ tag: 'hr' }] : []), ...moduleBlock(module, now)]);
  const day = new Date(now).toISOString().slice(0, 10);
  const tail: unknown[] = [{ tag: 'hr' }, label(`UTC 日期 ${day} · 每 ${input.intervalMinutes} 分钟`, 'notation', 'grey')];
  for (const line of (input.extraLines ?? []).toReversed()) tail.splice(1, 0, label(text(line, 200), 'normal'));
  return {
    schema: '2.0', config: { summary: { content: '定时运行摘要' } },
    header: { template: 'turquoise', title: { tag: 'plain_text', content: '运行摘要' }, subtitle: { tag: 'plain_text', content: stamp(now) } },
    body: { direction: 'vertical', padding: '16px', vertical_spacing: '12px', elements: [...modules, ...tail] },
  };
}

export interface SummaryOptions {
  /** notify.sqlite: the schedule sits next to the alert outbox. */
  file: string;
  /** config.json's value: used until the page sets one. 0: off. */
  intervalMinutes: number;
  robot: { secret: FeishuSecret; kind: 'scheduled' | 'event' } | null;
  collect(): SummaryInput;
  now?: () => number;
  fetchImpl?: (url: string, init: RequestInit) => Promise<Response>;
  log?: (line: string) => void;
}

export { MIN_SUMMARY_MINUTES };
export const MAX_SUMMARY_MINUTES = 1_440;
const MIN_SUMMARY_MS = MIN_SUMMARY_MINUTES * 60_000;
const ROBOT_NAME = { scheduled: '定时机器人', event: '告警机器人' } as const;

/** 旧配置或旧库里低于安全下限的非零间隔平滑按 15 分钟执行，防止触发飞书 code 11233 限流。 */
function clampSummaryIntervalMs(rawMs: number): number {
  if (rawMs <= 0) return 0;
  return Math.max(MIN_SUMMARY_MS, rawMs);
}

export function createSummary({ file, intervalMinutes, robot, collect, now = Date.now, fetchImpl, log = line => process.stderr.write(`${line}\n`) }: SummaryOptions) {
  const db = new DatabaseSync(file);
  const configInterval = intervalMinutes * 60_000;
  type Row = { nextDueAt: number; intervalMs: number; pageIntervalMs: number | null; attempts: number; retryAt: number | null; lastSentAt: number | null; lastSentRobot: 'scheduled' | 'event' | null; robot: string | null; lastError: string | null; lastErrorAt: number | null };
  const first = (interval: number): number => Math.min(FIRST_SUMMARY_MS, interval);
  const startedAt = now();
  // The first minutes after a start (a clock set back before the start does not stretch them).
  const warming = (at: number, interval: number): boolean => at >= startedAt && at < startedAt + first(interval);
  const rawIntervalOf = (row: Row): number => row.pageIntervalMs ?? configInterval;
  const intervalOf = (row: Row): number => clampSummaryIntervalMs(rawIntervalOf(row));
  let readStmt!: StatementSync;
  const stmtCache = new Map<string, StatementSync>();
  const prepareCached = (sql: string): StatementSync => {
    let stmt = stmtCache.get(sql);
    if (!stmt) {
      stmt = db.prepare(sql);
      if (stmtCache.size < 32) stmtCache.set(sql, stmt);
    }
    return stmt;
  };
  try {
    db.exec(`PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL; PRAGMA busy_timeout=2000; PRAGMA cache_size=-256; PRAGMA temp_store=FILE; PRAGMA journal_size_limit=${DEFAULT_SQLITE_JOURNAL_SIZE_LIMIT};
      CREATE TABLE IF NOT EXISTS summary_schedule (id INTEGER PRIMARY KEY CHECK (id = 1), next_due_at INTEGER NOT NULL, interval_ms INTEGER NOT NULL,
        attempts INTEGER NOT NULL DEFAULT 0, retry_at INTEGER, last_sent_at INTEGER, last_error TEXT, last_error_at INTEGER);`);
    // Added in v0.10.1, after the table: the page's interval (null: follow config.json), the robot the schedule was made
    // for and the one the last card went to. v0.10.0 names its columns and ignores these.
    const columns = new Set((db.prepare('PRAGMA table_info(summary_schedule)').all() as { name: string }[]).map(column => column.name));
    for (const [name, type] of [['page_interval_ms', 'INTEGER'], ['robot', 'TEXT'], ['last_sent_robot', 'TEXT']] as const) {
      if (!columns.has(name)) db.exec(`ALTER TABLE summary_schedule ADD COLUMN ${name} ${type}`);
    }
    readStmt = db.prepare(`SELECT next_due_at AS nextDueAt, interval_ms AS intervalMs, page_interval_ms AS pageIntervalMs, attempts, retry_at AS retryAt,
      last_sent_at AS lastSentAt, last_sent_robot AS lastSentRobot, robot, last_error AS lastError, last_error_at AS lastErrorAt FROM summary_schedule WHERE id = 1`);
    // A fresh schedule sends its first card soon after start, and so does one whose robot changed (a card to the new group
    // instead of waiting a whole period); a changed interval starts over one interval from now.
    const existing = db.prepare('SELECT 1 FROM summary_schedule WHERE id = 1').get();
    const initialInterval = clampSummaryIntervalMs(configInterval);
    if (!existing) {
      if (configInterval > 0 && configInterval < MIN_SUMMARY_MS) {
        log(`定时运行摘要配置间隔 ${intervalMinutes} 分钟低于安全下限 ${MIN_SUMMARY_MINUTES} 分钟，已按 ${MIN_SUMMARY_MINUTES} 分钟执行以防飞书限流`);
      }
      db.prepare('INSERT INTO summary_schedule (id, next_due_at, interval_ms, robot) VALUES (1, ?, ?, ?)').run(startedAt + first(initialInterval), initialInterval, robot?.kind ?? null);
    } else {
      const row = readStmt.get() as Row, raw = rawIntervalOf(row), interval = intervalOf(row);
      if (raw > 0 && raw < MIN_SUMMARY_MS) {
        log(`定时运行摘要已存间隔 ${Math.round(raw / 60_000)} 分钟低于安全下限 ${MIN_SUMMARY_MINUTES} 分钟，已按 ${MIN_SUMMARY_MINUTES} 分钟执行以防飞书限流`);
      }
      // A new robot, or a schedule that was off, starts like a fresh one (also when the interval changed with it).
      const fresh = interval > 0 && ((robot !== null && row.robot !== robot.kind) || row.intervalMs <= 0);
      if (fresh || row.intervalMs !== interval) db.prepare('UPDATE summary_schedule SET next_due_at = ?, interval_ms = ?, attempts = 0, retry_at = NULL WHERE id = 1').run(startedAt + (fresh ? first(interval) : interval), interval);
      db.prepare('UPDATE summary_schedule SET robot = ? WHERE id = 1').run(robot?.kind ?? null);
    }
  } catch (error) {
    try { db.close(); } catch { /* preserve open/init error */ }
    throw error;
  }
  const read = (): Row => readStmt.get() as Row;
  let sending = false;
  let rateLimitStreak = 0;
  let rateLimitedUntil: number | null = null;
  let checkpointAt = startedAt + CHECKPOINT_EVERY_MS;

  async function tick(): Promise<void> {
    if (sending) return;
    const at = now();
    if (at >= checkpointAt || at < checkpointAt - CHECKPOINT_EVERY_MS) {
      runPassiveCheckpoint(db);
      checkpointAt = at + CHECKPOINT_EVERY_MS;
    }
    if (!robot) return;
    const row = read();
    const interval = intervalOf(row);
    if (interval <= 0) return;
    // A clock that ran ahead and came back would push the next card out by the jump; start the grid over from now.
    if (row.nextDueAt - at > interval) { prepareCached('UPDATE summary_schedule SET next_due_at = ?, retry_at = NULL WHERE id = 1').run(at + interval); return; }
    // Right after a start the positions and balances are still being read: a period that fell due while the service was
    // down waits as long as a fresh schedule would, so the card on the way back carries numbers rather than 待同步.
    if (warming(at, interval) || at < row.nextDueAt || (row.retryAt !== null && at < row.retryAt)) return;
    // The period this send belongs to; the ones missed while the service was down are skipped.
    const periodAt = row.nextDueAt + Math.floor((at - row.nextDueAt) / interval) * interval;
    const boundary = periodAt + interval;
    // The schedule moves on only if the page did not change it while the card was on its way.
    const advance = (sql: string, ...values: (number | string | null)[]) =>
      prepareCached(`UPDATE summary_schedule SET ${sql} WHERE id = 1 AND next_due_at = ? AND interval_ms = ?`).run(...values, row.nextDueAt, row.intervalMs);
    sending = true;
    try {
      const input = collect();
      // No oil or options section: nothing to report, the period passes without a post.
      const modules = input.modules ?? [];
      if (!modules.length) { advance('next_due_at = ?, attempts = 0, retry_at = NULL', boundary); return; }
      await sendFeishu(robot.secret, { msg_type: 'interactive', card: summaryCard({ ...input, intervalMinutes: interval / 60_000 }, at) }, { now, ...(fetchImpl ? { fetchImpl } : {}) });
      rateLimitStreak = 0;
      rateLimitedUntil = null;
      prepareCached('UPDATE summary_schedule SET last_sent_at = ?, last_sent_robot = ? WHERE id = 1').run(now(), robot.kind);
      advance('next_due_at = ?, attempts = 0, retry_at = NULL', boundary);
      log(`定时运行摘要已发送（${modules.map(module => module.name).join('、')}，${ROBOT_NAME[robot.kind]}）`);
    } catch (error) {
      const reason = error instanceof Error ? redactDiagnostic(error.message).slice(0, 200) : '未知错误';
      const rateLimited = error instanceof FeishuSendError && error.rateLimited;
      const attempts = row.attempts + 1;
      const giveUp = attempts >= TRIES;
      const failNow = now();
      prepareCached('UPDATE summary_schedule SET last_error = ?, last_error_at = ? WHERE id = 1').run(reason, failNow);
      if (rateLimited) {
        const exp = Math.min(RATE_LIMIT_BACKOFF_MAX_MS, RATE_LIMIT_BACKOFF_BASE_MS * (2 ** Math.min(rateLimitStreak, 3)));
        const backoffMs = Math.min(RATE_LIMIT_BACKOFF_MAX_MS, Math.max(exp, error.retryAfterMs ?? 0));
        rateLimitStreak += 1;
        rateLimitedUntil = failNow + backoffMs;
        if (giveUp) advance('next_due_at = ?, attempts = 0, retry_at = NULL', Math.max(boundary, failNow + backoffMs));
        else advance('attempts = ?, retry_at = ?', attempts, failNow + backoffMs);
        log(`定时运行摘要触发飞书限流（第 ${attempts} 次）：${reason}；已退避 ${Math.ceil(backoffMs / 60_000)} 分钟${giveUp ? '（本期不再重试）' : ''}`);
      } else {
        if (giveUp) advance('next_due_at = ?, attempts = 0, retry_at = NULL', boundary);
        else advance('attempts = ?, retry_at = ?', attempts, failNow + RETRY_MS);
        log(`定时运行摘要发送失败（第 ${attempts} 次）：${reason}${giveUp ? '；本期不再重试，下期照常' : `；${RETRY_MS / 1000} 秒后重试`}`);
      }
    } finally { sending = false; }
  }

  function status() {
    const row = read(), interval = intervalOf(row);
    const enabled = robot !== null && interval > 0;
    const currentNow = now();
    return {
      enabled, intervalMinutes: interval / 60_000, configIntervalMinutes: intervalMinutes, minIntervalMinutes: MIN_SUMMARY_MINUTES, fromPage: row.pageIntervalMs !== null,
      robot: robot?.kind ?? null,
      nextDueAt: enabled ? Math.max(row.nextDueAt, row.retryAt ?? 0, warming(currentNow, interval) ? startedAt + first(interval) : 0) : null,
      lastSentAt: row.lastSentAt, lastSentRobot: row.lastSentRobot,
      lastError: row.lastError && redactDiagnostic(row.lastError), lastErrorAt: row.lastErrorAt,
      rateLimitedUntil: rateLimitedUntil !== null && currentNow < rateLimitedUntil ? rateLimitedUntil : null,
    };
  }

  return {
    tick,
    /** For the status and settings pages. */
    status,
    /** The page's interval, kept over config.json from now on; the next card comes one interval from now (0: off). */
    setInterval(minutes: number) {
      if (!Number.isInteger(minutes) || (minutes !== 0 && (minutes < MIN_SUMMARY_MINUTES || minutes > MAX_SUMMARY_MINUTES))) {
        reject('summary_interval', `间隔须为 0（关闭）或 ${MIN_SUMMARY_MINUTES}–${MAX_SUMMARY_MINUTES} 的整数分钟（不低于 ${MIN_SUMMARY_MINUTES} 分钟以防飞书限流）`);
      }
      const interval = minutes * 60_000;
      prepareCached('UPDATE summary_schedule SET page_interval_ms = ?, interval_ms = ?, next_due_at = ?, attempts = 0, retry_at = NULL WHERE id = 1').run(interval, interval, now() + interval);
      log(`定时运行摘要间隔已在页面改为${minutes ? ` ${minutes} 分钟` : '关闭'}`);
      return status();
    },
    /** One card as soon as the loop next looks (within seconds); the periods then count from it. A card already on its
     * way or already due is that card: asking again does not add a second. */
    sendNow() {
      const row = read();
      if (!robot) reject('summary_no_robot', '未配置飞书机器人，无法发送');
      if (intervalOf(row) <= 0) reject('summary_off', '定时运行摘要已关闭，先设置间隔');
      if (sending || (row.nextDueAt <= now() && row.retryAt === null)) return status();
      prepareCached('UPDATE summary_schedule SET next_due_at = ?, attempts = 0, retry_at = NULL WHERE id = 1').run(now());
      return status();
    },
    journalSizeLimitBytes: (): number => Number((prepareCached('PRAGMA journal_size_limit').get() as { journal_size_limit?: number } | undefined)?.journal_size_limit ?? -1),
    checkpointPassive: (): WalCheckpointResult => runPassiveCheckpoint(db),
    close: (): void => {
      stmtCache.clear();
      if (db.isOpen) db.close();
    },
  };
}
export type Summary = ReturnType<typeof createSummary>;
