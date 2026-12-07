// Dedicated Feishu custom robot credential store for the daily AI report (<dataDir>/daily-report-robot.json).
// Completely isolated from secrets.json (`feishu` / `feishuScheduled` / `feishuMonitor`):
// - Strict FEISHU_HOOK allowlist (prevents SSRF) and FEISHU_SECRET_RE validation
// - Serialized save/remove queue + atomic 0o600 write via temp file + fsync + rename (no rename/unlink revival race)
// - L207 disk identity check via lstatSync (dev:ino:mode:mtimeNs:size) + explicit symlink refusal on every platform
// - Never exposes full webhook URL or signing secret in views, logs, or errors.
import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync } from 'node:fs';
import { open, rename, unlink } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { ContractError, exactSecretKeys } from '../contracts.ts';
import { FEISHU_HOOK, FEISHU_SECRET_RE, type FeishuSecret } from '../service/config.ts';

export const DAILY_REPORT_ROBOT_FILE = 'daily-report-robot.json';
const MAX_BYTES = 4_096;

interface SavedRobot {
  version: 1;
  webhook: string;
  secret: string | null;
  updatedAt: string;
}

export interface DailyReportRobotView {
  configured: boolean;
  webhookMasked: string | null;
  hasSecret: boolean;
  updatedAt: string | null;
  error: string | null;
}

export interface DailyReportRobotStore {
  view(): DailyReportRobotView;
  readSecret(): { secret: FeishuSecret | null; error: string | null };
  save(body: unknown): Promise<DailyReportRobotView>;
  remove(): Promise<DailyReportRobotView>;
}

type BigStat = { dev: bigint; ino: bigint; mode: bigint; mtimeNs: bigint; size: bigint };
const stamp = (stat: BigStat): string => `${stat.dev}:${stat.ino}:${stat.mode}:${stat.mtimeNs}:${stat.size}`;

function lstatIdentity(file: string): { identity: string; symlink: boolean; regular: boolean } {
  try {
    const meta = lstatSync(file, { bigint: true });
    return {
      identity: stamp(meta),
      symlink: meta.isSymbolicLink(),
      regular: meta.isFile(),
    };
  } catch {
    return { identity: '', symlink: false, regular: false };
  }
}

export function maskFeishuWebhook(webhook: string): string {
  try {
    const parsed = new URL(webhook);
    const tail = parsed.pathname.slice(-4);
    return `${parsed.origin}/open-apis/bot/v2/hook/****${tail}`;
  } catch {
    return '****';
  }
}

function parseSaved(content: string): SavedRobot {
  const raw = JSON.parse(content) as Partial<SavedRobot>;
  if (
    !raw || typeof raw !== 'object' || Array.isArray(raw)
    || raw.version !== 1
    || typeof raw.webhook !== 'string' || !FEISHU_HOOK.test(raw.webhook)
    || (raw.secret !== null && (typeof raw.secret !== 'string' || !FEISHU_SECRET_RE.test(raw.secret)))
    || typeof raw.updatedAt !== 'string' || !Number.isFinite(Date.parse(raw.updatedAt))
  ) {
    throw new Error('invalid');
  }
  return { version: 1, webhook: raw.webhook, secret: raw.secret, updatedAt: raw.updatedAt };
}

function readDisk(file: string, meta0: { identity: string; symlink: boolean; regular: boolean }): { saved: SavedRobot | null; error: string | null; retry?: true } {
  if (!meta0.identity) return { saved: null, error: null };
  if (meta0.symlink || !meta0.regular) {
    return { saved: null, error: '日报机器人凭据文件无效（符号链接或非普通文件），已忽略；请重新保存' };
  }
  const changed = { saved: null, error: '日报机器人凭据文件正在变更，请稍后刷新', retry: true as const };
  let fd: number | undefined;
  let content: string;
  try {
    const flags = constants.O_RDONLY
      | (process.platform !== 'win32' && typeof constants.O_NONBLOCK === 'number' ? constants.O_NONBLOCK : 0)
      | (typeof constants.O_NOFOLLOW === 'number' ? constants.O_NOFOLLOW : 0);
    fd = openSync(file, flags);
    const meta = fstatSync(fd, { bigint: true });
    if (stamp(meta) !== meta0.identity) return changed;
    if (!meta.isFile() || meta.size > MAX_BYTES) {
      return { saved: null, error: '日报机器人凭据文件无效（不是普通文件或过大），已忽略；请重新保存' };
    }
    if (process.platform !== 'win32' && (meta.mode & 0o077n)) {
      return { saved: null, error: '日报机器人凭据文件权限不是 600，已忽略；请重新保存' };
    }
    content = readFileSync(fd, 'utf8');
    const after = lstatIdentity(file);
    if (after.symlink || !after.regular || after.identity !== meta0.identity) return changed;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code;
    if (code === 'ELOOP') {
      return { saved: null, error: '日报机器人凭据文件为符号链接，已拒绝读取；请移除后重新保存' };
    }
    return changed;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
  try {
    return { saved: parseSaved(content), error: null };
  } catch {
    return { saved: null, error: '日报机器人凭据文件内容无效，已忽略；请重新保存' };
  }
}

async function writeAtomic(file: string, next: SavedRobot, expectIdentity: string): Promise<string> {
  const temp = `${file}.${randomUUID()}.tmp`;
  let handle: Awaited<ReturnType<typeof open>> | null = null;
  try {
    handle = await open(temp, 'wx', 0o600);
    await handle.writeFile(`${JSON.stringify(next)}\n`, 'utf8');
    await handle.sync();
    const written = stamp(await handle.stat({ bigint: true }));
    await handle.close();
    handle = null;
    if (lstatIdentity(file).identity !== expectIdentity) {
      throw new ContractError(409, 'robot_changed', '日报机器人文件在保存期间被改动，请刷新后重试');
    }
    await rename(temp, file);
    return written;
  } finally {
    await handle?.close().catch(() => undefined);
    await unlink(temp).catch(() => undefined);
  }
}

/** Creates an isolated, serialized disk-backed store for the dedicated daily-report Feishu robot. */
export function createDailyReportRobotStore(dir: string, { now = Date.now }: { now?: () => number } = {}): DailyReportRobotStore {
  const file = join(dir, DAILY_REPORT_ROBOT_FILE);
  let cachedIdentity = '';
  let cachedSaved: SavedRobot | null = null;
  let cachedError: string | null = null;
  let writeChain: Promise<void> = Promise.resolve();

  function enqueue<T>(fn: () => Promise<T>): Promise<T> {
    const run = writeChain.then(fn, fn);
    writeChain = run.then(() => undefined, () => undefined);
    return run;
  }

  function syncFromDisk(): { saved: SavedRobot | null; error: string | null; identity: string } {
    const meta = lstatIdentity(file);
    if (!meta.identity) {
      cachedIdentity = '';
      cachedSaved = null;
      cachedError = null;
      return { saved: null, error: null, identity: '' };
    }
    if (meta.identity === cachedIdentity) {
      return { saved: cachedSaved, error: cachedError, identity: meta.identity };
    }
    const loaded = readDisk(file, meta);
    if (loaded.retry) {
      return { saved: null, error: loaded.error, identity: meta.identity };
    }
    cachedIdentity = meta.identity;
    cachedSaved = loaded.saved;
    cachedError = loaded.error;
    return { saved: cachedSaved, error: cachedError, identity: meta.identity };
  }

  const toView = (saved: SavedRobot | null, error: string | null): DailyReportRobotView => ({
    configured: saved !== null,
    webhookMasked: saved ? maskFeishuWebhook(saved.webhook) : null,
    hasSecret: saved !== null && saved.secret !== null,
    updatedAt: saved?.updatedAt ?? null,
    error,
  });

  return {
    view() {
      const { saved, error } = syncFromDisk();
      return toView(saved, error);
    },
    readSecret() {
      const { saved, error } = syncFromDisk();
      return { secret: saved ? { webhook: saved.webhook, secret: saved.secret } : null, error };
    },
    save(body: unknown) {
      return enqueue(async () => {
        const raw = exactSecretKeys(body, [], ['webhook', 'secret', 'keepWebhook', 'keepSecret', 'clearSecret']);
        const { saved: existing, identity } = syncFromDisk();

        for (const flag of ['keepWebhook', 'keepSecret', 'clearSecret'] as const) {
          if (raw[flag] !== undefined && typeof raw[flag] !== 'boolean') {
            throw new ContractError(400, 'invalid_robot', `${flag} 须为布尔值`);
          }
        }
        const keepWebhook = raw.keepWebhook === true;
        const keepSecret = raw.keepSecret === true;
        const clearSecret = raw.clearSecret === true;
        if (keepSecret && clearSecret) {
          throw new ContractError(400, 'invalid_robot', 'keepSecret 与 clearSecret 不能同时为 true');
        }
        const hasNewSecret = raw.secret !== undefined && raw.secret !== null && raw.secret !== '';
        if (keepSecret && hasNewSecret) {
          throw new ContractError(400, 'invalid_robot', '保留原签名密钥时请勿同时提交新密钥');
        }
        if (clearSecret && hasNewSecret) {
          throw new ContractError(400, 'invalid_robot', '清除签名密钥时请勿同时提交新密钥');
        }

        let webhook: string;
        if (keepWebhook) {
          if (!existing) throw new ContractError(400, 'invalid_robot', '尚未配置日报机器人，请填写完整 Webhook 地址');
          if (raw.webhook !== undefined && raw.webhook !== null && raw.webhook !== '') {
            throw new ContractError(400, 'invalid_robot', '保留原 Webhook 时请勿同时提交新地址');
          }
          webhook = existing.webhook;
        } else {
          if (typeof raw.webhook !== 'string' || !FEISHU_HOOK.test(raw.webhook.trim())) {
            throw new ContractError(400, 'invalid_robot', 'Webhook 须为飞书或 Lark 自定义机器人的 https 地址');
          }
          webhook = raw.webhook.trim();
        }

        let secret: string | null;
        if (clearSecret) {
          secret = null;
        } else if (keepSecret) {
          if (!existing || !existing.secret) {
            throw new ContractError(400, 'invalid_robot', '当前未保存有效签名密钥，请填写新签名密钥或选择清除');
          }
          secret = existing.secret;
        } else if (!hasNewSecret) {
          secret = null;
        } else if (typeof raw.secret === 'string' && FEISHU_SECRET_RE.test(raw.secret.trim())) {
          secret = raw.secret.trim();
        } else {
          throw new ContractError(400, 'invalid_robot', '签名密钥格式无效（须为 1–128 位可见 ASCII 字符或留空）');
        }

        const next: SavedRobot = {
          version: 1,
          webhook,
          secret,
          updatedAt: new Date(now()).toISOString(),
        };
        const written = await writeAtomic(file, next, identity);
        cachedIdentity = written;
        cachedSaved = next;
        cachedError = null;
        return toView(next, null);
      });
    },
    remove() {
      return enqueue(async () => {
        try {
          await unlink(file);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
            throw new ContractError(503, 'robot_remove_failed', '移除日报机器人文件失败，请稍后重试');
          }
        }
        cachedIdentity = '';
        cachedSaved = null;
        cachedError = null;
        return toView(null, null);
      });
    },
  };
}
