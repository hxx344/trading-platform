// Monitor M-3d: the Variational session token the page saves, as the workbench's modules/monitor/server/variational-session.mjs
// (8470785). Kept in <data>/monitor-variational-session.json (service account, 600, written to a temporary file and renamed).
// Changed from the workbench: a file that cannot be read does not stop the monitor (the workbench refuses to start it); it is
// left alone, logged, and shown on the form until the page saves a new token over it. Errors are ContractErrors for the
// HTTP layer; a save is logged with its revision and declared expiry, never the token.
// M-3d-2: the file may also be replaced by the workbench import (src/monitor/variational-import-writer.ts); each use of the
// token and each status read compares the file's identity (device, inode, mode, mtime, size) and re-reads it once it changed; a
// token taken on this way gets a revision above any this process used.
import { closeSync, constants, fstatSync, openSync, readFileSync, statSync } from 'node:fs';
import { open, rename, unlink } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { ContractError } from '../contracts.ts';
import {
  VARIATIONAL_ADDRESS_PATTERN, VARIATIONAL_EXPIRY_MARGIN_MS, extractVariationalAddress, refreshVariationalToken,
  requestVariational, validateVariationalLlToken, variationalReasonNote, variationalTokenAddress, variationalTokenExpiry, type VariationalFetcher,
} from '../vendor/variational-market.mjs';
import { anySignal } from '../any-signal.mjs';

export const VARIATIONAL_SESSION_FILE = 'monitor-variational-session.json';
/** Two saves this close together are refused: each one asks Variational once. */
export const VARIATIONAL_SAVE_INTERVAL_MS = 3_000;
/** Larger files are refused, here and in the workbench (whose file the import reads under the same rule). */
export const VARIATIONAL_SESSION_MAX_BYTES = 16_384;
export const VARIATIONAL_REFRESH_LEAD_MS = 120_000;
export const VARIATIONAL_REFRESH_WINDOW_MS = 28_000;
export const VARIATIONAL_REFRESH_SAME_RETRY_MS = 5_000;
export const VARIATIONAL_REFRESH_BLOCKED_MS = 300_000;
export const VARIATIONAL_REFRESH_BACKOFF_MS = [30_000, 60_000, 120_000, 300_000] as const;
export const VARIATIONAL_REFRESH_REJECTED_COOLDOWN_MS = 15_000;
export const VARIATIONAL_REFRESH_POLL_MS = 15_000;
const ACCOUNT_SYNC_RETRY_MS = [1_000, 5_000, 15_000] as const;
const DELETED_DISK_REASON = 'Var token 文件已被删除，继续用内存中的 token。';

export type VariationalStatus = 'missing' | 'expired' | 'ready' | 'rejected' | 'unavailable';
export type VariationalRefreshStatus = 'disabled' | 'ready' | 'rejected' | 'unavailable';
export interface VariationalAutoRefreshView {
  configured: boolean; status: VariationalRefreshStatus; updatedAt: string | null; expiresAt: string | null; lastRefreshedAt: string | null; error: string;
}
export interface VariationalSessionView {
  available: true; configured: boolean; revision: number; expiresAt: string | null; updatedAt: string | null; status: VariationalStatus; error: string;
  autoRefresh: VariationalAutoRefreshView;
  accountSync?: 'retrying' | 'failed';
}
export interface SavedVariationalSession {
  version: 1; revision: number; token: string; updatedAt: string | null;
  llToken?: string; address?: string; llUpdatedAt?: string; llExpiresAt?: string; lastRefreshedAt?: string;
}
type Saved = SavedVariationalSession;

export interface VariationalSessionTiming {
  leadMs?: number; windowMs?: number; sameRetryMs?: number; blockedMs?: number;
  backoffMs?: readonly number[]; rejectedCooldownMs?: number; pollMs?: number;
}
interface LoopContext { stopped(): boolean; pause(ms: number): Promise<void> }

function compactSaved(saved: Saved): Saved {
  return {
    version: 1,
    revision: saved.revision,
    token: saved.token,
    updatedAt: saved.updatedAt,
    ...(saved.llToken ? { llToken: saved.llToken } : {}),
    ...(saved.address ? { address: saved.address } : {}),
    ...(saved.llUpdatedAt ? { llUpdatedAt: saved.llUpdatedAt } : {}),
    ...(saved.llExpiresAt ? { llExpiresAt: saved.llExpiresAt } : {}),
    ...(saved.lastRefreshedAt ? { lastRefreshedAt: saved.lastRefreshedAt } : {}),
  };
}

const optionalDate = (value: unknown): string | undefined => {
  if (value === undefined) return undefined;
  if (typeof value !== 'string' || !Number.isFinite(Date.parse(value))) throw new Error();
  return value;
};

const pathProblems = new Map([
  ['ELOOP', '保存的 Var 会话路径存在循环符号链接，请修复路径。'],
  ['ENOTDIR', '保存的 Var 会话路径中有目录被替换为普通文件，请修复路径。'],
]);

/** Reads the saved token; a bad file gives an empty state and the reason (shown on the form, never its content). */
export function readVariationalSessionFile(file: string, identity = variationalFileIdentity(file)): { state: Saved; problem: string; retry?: true } {
  const empty: Saved = { version: 1, revision: 0, token: '', updatedAt: null };
  const pathProblem = pathProblems.get(identity);
  if (pathProblem) return { state: empty, problem: pathProblem };
  const changed = { state: empty, problem: '保存的 Var token 文件正在变更，请稍后刷新。', retry: true as const };
  let descriptor: number | undefined;
  let content: string;
  try {
    descriptor = openSync(file, constants.O_RDONLY | constants.O_NONBLOCK);
    const metadata = fstatSync(descriptor, { bigint: true });
    if (stamp(metadata) !== identity) return changed;
    if (!metadata.isFile() || metadata.size > VARIATIONAL_SESSION_MAX_BYTES) return { state: empty, problem: '保存的 Var token 文件无效（不是普通文件或过大），已忽略；请重新保存 token。' };
    if (metadata.mode & 0o077n) return { state: empty, problem: '保存的 Var token 文件权限不是 600，已忽略；请重新保存 token。' };
    content = readFileSync(descriptor, 'utf8');
    if (variationalFileIdentity(file) !== identity) return changed;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code ?? '';
    if (code === 'ENOENT') return identity ? changed : { state: empty, problem: '' };
    if (pathProblems.has(code)) return changed; // The path changed after stat. Recheck its identity.
    return { state: empty, problem: '保存的 Var token 文件暂时无法读取，稍后会重试。', retry: true };
  } finally {
    if (descriptor !== undefined) closeSync(descriptor);
  }
  try {
    const saved = JSON.parse(content) as Partial<Saved>;
    if (!saved || typeof saved !== 'object' || Array.isArray(saved) || saved.version !== 1 || !Number.isSafeInteger(saved.revision) || (saved.revision as number) < 1 || typeof saved.updatedAt !== 'string' || !Number.isFinite(Date.parse(saved.updatedAt))) throw new Error();
    variationalTokenExpiry(saved.token);
    const llToken = saved.llToken === undefined ? undefined : validateVariationalLlToken(saved.llToken);
    let address: string | undefined;
    if (saved.address !== undefined) {
      if (typeof saved.address !== 'string' || !VARIATIONAL_ADDRESS_PATTERN.test(saved.address)) throw new Error();
      address = saved.address;
    }
    const llUpdatedAt = optionalDate(saved.llUpdatedAt);
    const llExpiresAt = optionalDate(saved.llExpiresAt);
    const lastRefreshedAt = optionalDate(saved.lastRefreshedAt);
    return {
      state: compactSaved({
        version: 1, revision: saved.revision as number, token: saved.token as string, updatedAt: saved.updatedAt,
        llToken, address, llUpdatedAt, llExpiresAt, lastRefreshedAt,
      }),
      problem: '',
    };
  } catch {
    return { state: empty, problem: '保存的 Var token 文件无法读取或内容无效，已忽略；请重新保存 token。' };
  }
}

type BigStat = { dev: bigint; ino: bigint; mode: bigint; mtimeNs: bigint; size: bigint };
const stamp = (stat: BigStat): string => `${stat.dev}:${stat.ino}:${stat.mode}:${stat.mtimeNs}:${stat.size}`;
/** A valid file stamp, a permanent path error, or '' for a missing/temporarily unreadable file. */
export function variationalFileIdentity(file: string): string {
  try { return stamp(statSync(file, { bigint: true })); }
  catch (error) {
    const code = (error as NodeJS.ErrnoException).code ?? '';
    return pathProblems.has(code) ? code : '';
  }
}

/**
 * Writes `next` to a temporary file and renames it over `file`; returns the identity of what it wrote (taken from the open
 * file, so a rename by someone else right after does not pass for this one). With `expect`, the rename is given up when the
 * file's identity is no longer that (someone else wrote it since it was read).
 */
export async function writeVariationalSessionFile(file: string, next: Saved, expect?: string, beforeCommit?: () => void): Promise<string> {
  const temporary = `${file}.${randomUUID()}.tmp`;
  let handle: Awaited<ReturnType<typeof open>> | null = null;
  try {
    handle = await open(temporary, 'wx', 0o600);
    await handle.writeFile(`${JSON.stringify(next)}\n`, 'utf8');
    await handle.sync();
    const written = stamp(await handle.stat({ bigint: true }));
    await handle.close(); handle = null;
    if (expect !== undefined && variationalFileIdentity(file) !== expect) throw new Error('Var token 文件在判断后被改动（可能是页面刚保存过），未写入');
    beforeCommit?.();
    await rename(temporary, file);
    return written;
  } finally { await handle?.close().catch(() => undefined); await unlink(temporary).catch(() => undefined); }
}

export interface VariationalTradingCredentials {
  token: string;
  address: string | null;
  rawAddress: string | null;
  revision: number;
  credentialVersion: number;
  expiresAt: number;
}

export interface VariationalTradingView extends VariationalSessionView {
  addressMasked: string | null;
  credentialVersion: number;
  canRemove: boolean;
}

export type VariationalAccountTarget =
  | { action: 'unregister' }
  | { action: 'wait' }
  | { action: 'register'; address: string; credentialVersion: number };

export function createVariationalSession({ dir, fetcher, now = Date.now, log = line => process.stderr.write(`${line}\n`), timing = {}, initialBinding, beforeSave, onChange }: {
  dir: string; fetcher: VariationalFetcher; now?: () => number; log?: (line: string) => void; timing?: VariationalSessionTiming;
  initialBinding?: { address: string; credentialVersion: number };
  beforeSave?: (nextAddress: string | null, willChangeBinding: boolean) => void; onChange?: (target: VariationalAccountTarget) => void;
}) {
  const leadMs = timing.leadMs ?? VARIATIONAL_REFRESH_LEAD_MS;
  const windowMs = timing.windowMs ?? VARIATIONAL_REFRESH_WINDOW_MS;
  const sameRetryMs = timing.sameRetryMs ?? VARIATIONAL_REFRESH_SAME_RETRY_MS;
  const blockedMs = timing.blockedMs ?? VARIATIONAL_REFRESH_BLOCKED_MS;
  const backoffMs = timing.backoffMs?.length ? timing.backoffMs : VARIATIONAL_REFRESH_BACKOFF_MS;
  const rejectedCooldownMs = timing.rejectedCooldownMs ?? VARIATIONAL_REFRESH_REJECTED_COOLDOWN_MS;
  const pollMs = timing.pollMs ?? VARIATIONAL_REFRESH_POLL_MS;

  const file = join(dir, VARIATIONAL_SESSION_FILE);
  const initialIdentity = variationalFileIdentity(file);
  const loaded = readVariationalSessionFile(file, initialIdentity);
  let state = loaded.state, problem = loaded.problem, queue: Promise<unknown> = Promise.resolve(), lastAttempt = -Infinity, lastManualRefresh = -Infinity;
  // The file's identity when last read or written, whether a valid file is currently present on disk (L207),
  // and whether the page's save is writing it (then it is not re-read).
  let seen = initialIdentity, diskReady = Boolean(loaded.state.token) && !loaded.problem, saving = false, refreshProblem = '';
  let retryRead = loaded.retry === true;
  let changingBinding = false;
  let credentialAddress = initialBinding?.address.toLowerCase() ?? null;
  let credentialEpoch = initialBinding?.credentialVersion ?? 0;
  const rememberTradingAddress = (address: string | null): void => {
    if (!address || credentialAddress === address) return;
    credentialAddress = address;
    credentialEpoch = Math.max(1, credentialEpoch + 1);
  };
  let lastMeAddress: { token: string; address: string } | null = loaded.state.token && loaded.state.address ? { token: loaded.state.token, address: loaded.state.address } : null;
  // The last reader's verdict on the current revision ('' until one has been reported).
  let observation: '' | 'ready' | 'rejected' | 'unavailable' = '', observationReason = '';
  let llObservation: '' | 'rejected' | 'unavailable' = '', llObservationReason = '', lastLoggedLlFailure = '';
  let backoffStep = 0, nextRefreshAt = 0, lastRejectedTriggerAt = -Infinity;
  let inFlightRefresh: { revision: number; promise: Promise<RefreshOutcome> } | null = null;
  type RefreshOutcome =
    | { ok: true; rotated: boolean; revision: number }
    | { ok: false; rejected: boolean; message: string; reason: 'not_configured' | 'aborted' | 'rejected' | 'unavailable' };
  let wakeLoop: (() => void) | null = null;
  let accountSync: { failures: number; retryAt: number | null } | null = null;
  let syncingAccount = false;
  if (problem) log(`行情监控：${problem}`);
  const stopping = new AbortController();
  const wake = () => { const trigger = wakeLoop; wakeLoop = null; trigger?.(); };
  const resetRefreshState = () => {
    llObservation = ''; llObservationReason = ''; lastLoggedLlFailure = '';
    backoffStep = 0; nextRefreshAt = 0; lastRejectedTriggerAt = -Infinity;
  };

  const syncAccount = (): void => {
    const attempt = accountSync;
    if (!onChange || !attempt || attempt.retryAt === null || attempt.retryAt > now()
      || syncingAccount || saving || stopping.signal.aborted) return;
    syncingAccount = true;
    try {
      const target = currentAccountTarget();
      onChange(target);
      if (accountSync !== attempt) return;
      accountSync = null;
      if (attempt.failures && target.action !== 'wait') log('行情监控：Variational 执行账户已同步。');
    } catch {
      if (accountSync !== attempt) return;
      const delay = ACCOUNT_SYNC_RETRY_MS[attempt.failures];
      accountSync = { failures: attempt.failures + 1, retryAt: delay === undefined ? null : now() + delay };
      if (!attempt.failures) log('行情监控：Variational 执行账户同步失败，后台将重试。');
      if (delay === undefined) log('行情监控：Variational 执行账户同步失败，自动重试已结束。');
    } finally {
      syncingAccount = false;
    }
  };

  const accountChanged = (): void => {
    if (!onChange || stopping.signal.aborted) return;
    // A synchronous observer can re-read the file and discover another change. Process that state on the loop.
    accountSync = { failures: 0, retryAt: now() + (syncingAccount ? ACCOUNT_SYNC_RETRY_MS[0] : 0) };
    syncAccount();
    wake();
  };

  /** Takes on a token written by someone else (the workbench import) once the file changed; a bad file leaves the current one. */
  const refresh = (): void => {
    if (saving) return;
    const current = variationalFileIdentity(file);
    if (current === seen && !retryRead) return;
    seen = current;
    const next = readVariationalSessionFile(file, current);
    const wasRetrying = retryRead;
    retryRead = next.retry === true;
    const wasDiskReady = diskReady;
    if (next.problem || !next.state.token) {
      diskReady = false;
      if (!state.token) problem = next.problem;
      const reason = next.problem || DELETED_DISK_REASON;
      if (reason !== refreshProblem) { refreshProblem = reason; log(`行情监控：${reason}`); }
      if (wasDiskReady || (wasRetrying && !retryRead)) accountChanged();
      return;
    }
    const prevRaw = resolvedRawAddress()?.toLowerCase() ?? null;
    const prevUsable = readTradingCredentials() !== null;
    diskReady = true;
    refreshProblem = '';
    if (next.state.token === state.token && next.state.llToken === state.llToken && next.state.address === state.address) {
      if (!wasDiskReady) accountChanged();
      return;
    }
    // Revisions key the readers' shared results: a different token never takes a revision this process has used (the import
    // writes 1 over a bad or deleted file, and may race a save to the same number).
    const tokenChanged = next.state.token !== state.token;
    state = next.state.revision > state.revision ? next.state : { ...next.state, revision: state.revision + 1 };
    const nextRaw = resolvedRawAddress()?.toLowerCase() ?? null;
    rememberTradingAddress(nextRaw);
    problem = '';
    if (tokenChanged || observation !== 'rejected') { observation = ''; observationReason = ''; }
    resetRefreshState();
    log(`行情监控：已载入数据目录中的 Var token（版本 ${state.revision}，声明到期 ${new Date(variationalTokenExpiry(state.token)).toISOString()}${state.llToken ? '，已启用自动续期' : ''}）`);
    if (prevRaw !== nextRaw || (!prevUsable && nextRaw)) accountChanged();
  };
  const resolvedRawAddress = (): string | null => {
    if (!state.token) return null;
    if (state.address && VARIATIONAL_ADDRESS_PATTERN.test(state.address)) return state.address;
    if (lastMeAddress && lastMeAddress.token === state.token && VARIATIONAL_ADDRESS_PATTERN.test(lastMeAddress.address)) return lastMeAddress.address;
    return variationalTokenAddress(state.token);
  };
  if (diskReady) rememberTradingAddress(resolvedRawAddress()?.toLowerCase() ?? null);
  const readTradingCredentials = (): VariationalTradingCredentials | null => {
    if (!diskReady || !state.token) return null;
    const expiry = variationalTokenExpiry(state.token);
    if (expiry <= now() + VARIATIONAL_EXPIRY_MARGIN_MS || observation === 'rejected') return null;
    const rawAddress = resolvedRawAddress();
    return {
      token: state.token,
      address: rawAddress ? rawAddress.toLowerCase() : null,
      rawAddress,
      revision: state.revision,
      credentialVersion: Math.max(1, credentialEpoch),
      expiresAt: expiry,
    };
  };
  const tradingCredentials = (): VariationalTradingCredentials | null => {
    refresh();
    // An in-progress file write defers adopting new state, but cannot defer revocation.
    if (saving && variationalFileIdentity(file) !== seen) return null;
    return readTradingCredentials();
  };
  const currentAccountTarget = (): VariationalAccountTarget => {
    if (!diskReady) return { action: retryRead ? 'wait' : 'unregister' };
    const creds = readTradingCredentials();
    return creds?.address
      ? { action: 'register', address: creds.address, credentialVersion: creds.credentialVersion }
      : { action: 'wait' };
  };
  const maskAddress = (address: string | null): string | null => {
    if (!address) return null;
    const lower = address.toLowerCase();
    return lower.length > 10 ? `${lower.slice(0, 6)}…${lower.slice(-4)}` : lower;
  };
  const status = (): VariationalStatus => {
    if (!state.token) return 'missing';
    if (variationalTokenExpiry(state.token) <= now() + VARIATIONAL_EXPIRY_MARGIN_MS) return 'expired';
    return observation || 'ready';
  };
  const autoRefreshView = (): VariationalAutoRefreshView => {
    const lastRefreshedAt = state.lastRefreshedAt ?? null;
    if (!state.llToken) return { configured: false, status: 'disabled', updatedAt: null, expiresAt: null, lastRefreshedAt, error: '' };
    const updatedAt = state.llUpdatedAt ?? state.updatedAt ?? null;
    const expiresAt = state.llExpiresAt ?? null;
    if (llObservation === 'rejected') {
      return { configured: true, status: 'rejected', updatedAt, expiresAt, lastRefreshedAt, error: 'vr-ll-token 已失效，请重新保存 token；到期前无法自动续期。' };
    }
    if (expiresAt && Date.parse(expiresAt) <= now()) {
      return { configured: true, status: 'rejected', updatedAt, expiresAt, lastRefreshedAt, error: 'vr-ll-token 已过期，请重新保存 token；到期前无法自动续期。' };
    }
    if (!diskReady) {
      return { configured: true, status: 'unavailable', updatedAt, expiresAt, lastRefreshedAt, error: refreshProblem || 'Var token 文件已被删除或无效，自动续期已暂停；请重新保存 token。' };
    }
    if (llObservation === 'unavailable') {
      return { configured: true, status: 'unavailable', updatedAt, expiresAt, lastRefreshedAt, error: `自动续期暂不可用${variationalReasonNote(llObservationReason)}，后台将自动重试。` };
    }
    return { configured: true, status: 'ready', updatedAt, expiresAt, lastRefreshedAt, error: '' };
  };
  const view = (): VariationalSessionView => {
    refresh();
    const current = status();
    const diskProblem = !diskReady && refreshProblem ? refreshProblem : '';
    const error = pathProblems.get(seen) || problem || diskProblem || (current === 'expired' ? 'Var token 已过期，请更新；公开行情不受影响。' : current === 'rejected' ? 'Variational 未通过会话认证，请更新 token；公开行情不受影响。' : current === 'unavailable' ? `认证行情暂不可用${variationalReasonNote(observationReason)}，后台将自动重试；公开行情不受影响。` : '');
    const syncStatus = accountSync ? (accountSync.retryAt === null ? 'failed' : 'retrying') : undefined;
    const syncMessage = syncStatus === 'retrying' ? 'Variational 执行账户尚待同步，后台将重试。'
      : syncStatus === 'failed' ? 'Variational 执行账户同步失败，自动重试已结束。' : '';
    return {
      available: true, configured: Boolean(state.token), revision: state.revision,
      expiresAt: state.token ? new Date(variationalTokenExpiry(state.token)).toISOString() : null, updatedAt: state.updatedAt, status: current,
      error: [error, syncMessage].filter(Boolean).join(' '),
      autoRefresh: autoRefreshView(),
      ...(syncStatus ? { accountSync: syncStatus } : {}),
    };
  };

  const performRefresh = async (): Promise<RefreshOutcome> => {
    refresh();
    if (!diskReady) {
      return { ok: false, rejected: false, message: 'Var token 文件已被删除或无效，无法保存续期结果，请重新保存 token。', reason: 'unavailable' };
    }
    if (!state.llToken) {
      return { ok: false, rejected: false, message: '尚未配置 vr-ll-token，无法自动续期。', reason: 'not_configured' };
    }
    if (inFlightRefresh && inFlightRefresh.revision === state.revision) return inFlightRefresh.promise;
    const snap = {
      revision: state.revision, token: state.token, llToken: state.llToken, address: state.address, llExpiresAt: state.llExpiresAt, seen,
    };
    const recordUnavailable = (message: string, delay: number) => {
      nextRefreshAt = now() + delay;
      llObservation = 'unavailable'; llObservationReason = message;
      if (lastLoggedLlFailure !== message) {
        lastLoggedLlFailure = message;
        log(`行情监控：Var 自动续期暂不可用${variationalReasonNote(message)}。`);
      }
    };
    const entry: NonNullable<typeof inFlightRefresh> = {
      revision: snap.revision,
      promise: (async (): Promise<RefreshOutcome> => {
        const ask = (carriedToken: string | null) => refreshVariationalToken(
          { token: carriedToken, llToken: snap.llToken!, address: snap.address },
          { fetcher, signal: anySignal([stopping.signal], 12_000), now },
        );
        let refreshed: Awaited<ReturnType<typeof refreshVariationalToken>>;
        try {
          try {
            refreshed = await ask(snap.token || null);
          } catch (error) {
            const first = error as { rejected?: boolean };
            if (first?.rejected === true && snap.token && !stopping.signal.aborted && (refresh(), diskReady && state.revision === snap.revision)) {
              refreshed = await ask(null);
            } else {
              throw error;
            }
          }
        } catch (error) {
          if (stopping.signal.aborted) return { ok: false, rejected: false, message: 'Var 自动续期已停止。', reason: 'aborted' };
          const failure = error as { message?: string; rejected?: boolean; blocked?: boolean; variational?: boolean };
          const rejected = failure?.rejected === true;
          const blocked = failure?.blocked === true;
          const message = rejected
            ? 'vr-ll-token 已失效，请重新保存 token；到期前无法自动续期。'
            : (failure?.variational && failure.message ? failure.message : 'Variational 自动续期暂不可用，请稍后重试。');
          refresh();
          if (state.revision === snap.revision && state.llToken === snap.llToken) {
            if (rejected) {
              llObservation = 'rejected'; llObservationReason = ''; nextRefreshAt = 0;
              if (lastLoggedLlFailure !== 'rejected') {
                lastLoggedLlFailure = 'rejected';
                log('行情监控：Var 自动续期凭据（vr-ll-token）已失效，请重新保存 token。');
              }
            } else {
              const delay = blocked ? blockedMs : backoffMs[Math.min(backoffStep, backoffMs.length - 1)]!;
              if (!blocked) backoffStep = Math.min(backoffStep + 1, backoffMs.length - 1);
              recordUnavailable(message, delay);
            }
          }
          return { ok: false, rejected, message, reason: rejected ? 'rejected' : 'unavailable' };
        }

        const rotatedLl = Boolean(refreshed.llToken && refreshed.llToken !== snap.llToken);
        const rotatedToken = refreshed.token !== snap.token;
        const rotatedAddress = Boolean(refreshed.address && refreshed.address !== snap.address);
        const updatedLlExpiry = Boolean(
          refreshed.llExpiresAt && (!snap.llExpiresAt || Math.abs(Date.parse(refreshed.llExpiresAt) - Date.parse(snap.llExpiresAt)) >= 60_000),
        );

        // Only newly minted tokens must clear the 30 s margin; same-token responses inside the 28 s window remain valid until exp.
        const requiredMinExpiry = rotatedToken ? now() + VARIATIONAL_EXPIRY_MARGIN_MS : now();
        if (refreshed.expiresAt <= requiredMinExpiry) {
          const message = rotatedToken ? 'Variational 返回的续期 token 已过期。' : 'Variational 未返回有效的新 token。';
          refresh();
          if (state.revision === snap.revision && state.llToken === snap.llToken) {
            const delay = backoffMs[Math.min(backoffStep, backoffMs.length - 1)]!;
            backoffStep = Math.min(backoffStep + 1, backoffMs.length - 1);
            recordUnavailable(message, delay);
          }
          return { ok: false, rejected: false, message, reason: 'unavailable' };
        }

        if (!rotatedToken && !rotatedLl && !rotatedAddress && !updatedLlExpiry) {
          refresh();
          if (state.revision === snap.revision && state.llToken === snap.llToken) {
            if (llObservation === 'unavailable') log('行情监控：Var 自动续期已恢复。');
            llObservation = ''; llObservationReason = ''; lastLoggedLlFailure = '';
            backoffStep = 0; nextRefreshAt = 0;
          }
          return { ok: true, rotated: false, revision: snap.revision };
        }

        const commit = queue.then(async (): Promise<RefreshOutcome> => {
          refresh();
          if (!diskReady) {
            return { ok: false, rejected: false, message: 'Var token 文件已被删除或无效，已放弃保存续期结果。', reason: 'unavailable' };
          }
          if (state.revision !== snap.revision || state.token !== snap.token || state.llToken !== snap.llToken) {
            return { ok: true, rotated: false, revision: -1 };
          }
          const nowIso = new Date(now()).toISOString();
          const next = compactSaved({
            version: 1,
            revision: state.revision + 1,
            token: refreshed.token,
            updatedAt: state.updatedAt ?? nowIso,
            llToken: refreshed.llToken ?? snap.llToken,
            address: refreshed.address ?? state.address,
            llUpdatedAt: rotatedLl ? nowIso : (state.llUpdatedAt ?? state.updatedAt ?? nowIso),
            llExpiresAt: refreshed.llExpiresAt ?? (rotatedLl ? undefined : state.llExpiresAt),
            lastRefreshedAt: rotatedToken ? nowIso : state.lastRefreshedAt,
          });
          const prevRaw = resolvedRawAddress()?.toLowerCase() ?? null;
          const nextAddress = (next.address ?? (next.token === state.token ? prevRaw : variationalTokenAddress(next.token)))?.toLowerCase() ?? null;
          const willChangeBinding = credentialAddress !== nextAddress;
          saving = true;
          changingBinding = willChangeBinding;
          let written: string;
          try { written = await writeVariationalSessionFile(file, next, snap.seen, () => beforeSave?.(nextAddress, willChangeBinding)); }
          catch (error) {
            saving = false; changingBinding = false;
            refresh();
            const message = error instanceof ContractError && error.code === 'account_busy'
              ? '自动续期未更换钱包，原钱包还有未结束任务。' : '自动续期后的 Var token 保存失败，原配置已保留。';
            if (diskReady && state.revision === snap.revision) {
              const delay = backoffMs[Math.min(backoffStep, backoffMs.length - 1)]!;
              backoffStep = Math.min(backoffStep + 1, backoffMs.length - 1);
              recordUnavailable(message, delay);
            }
            return { ok: false, rejected: false, message, reason: 'unavailable' };
          }
          const prevUsable = readTradingCredentials() !== null;
          saving = false; changingBinding = false;
          state = next; problem = ''; if (rotatedToken) { observation = ''; observationReason = ''; } seen = written; retryRead = false; diskReady = true; refreshProblem = '';
          if (next.address && next.token) lastMeAddress = { token: next.token, address: next.address };
          resetRefreshState();
          const nextRaw = resolvedRawAddress()?.toLowerCase() ?? null;
          rememberTradingAddress(nextRaw);
          if (nextRaw && (!prevUsable || prevRaw !== nextRaw)) accountChanged();
          if (rotatedToken) {
            log(`行情监控：已自动续期 Var token（版本 ${next.revision}，声明到期 ${new Date(refreshed.expiresAt).toISOString()}）`);
          }
          return { ok: true, rotated: rotatedToken, revision: next.revision };
        });
        queue = commit.catch(() => undefined);
        return commit;
      })(),
    };
    inFlightRefresh = entry;
    try { return await entry.promise; }
    finally { if (inFlightRefresh === entry) inFlightRefresh = null; }
  };

  const pauseLoop = (context: LoopContext, ms: number): Promise<void> => {
    const retryAt = accountSync?.retryAt;
    const waitMs = Math.max(0, !saving && retryAt != null ? Math.min(ms, retryAt - now()) : ms);
    if (!waitMs) return Promise.resolve();
    return new Promise<void>(resolve => {
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        if (wakeLoop === done) wakeLoop = null;
        stopping.signal.removeEventListener('abort', done);
        resolve();
      };
      wakeLoop = done;
      stopping.signal.addEventListener('abort', done, { once: true });
      if (stopping.signal.aborted || context.stopped()) { done(); return; }
      void context.pause(waitMs).then(done, done);
    });
  };

  const tradingView = (): VariationalTradingView => {
    const base = view();
    const rawAddr = diskReady ? resolvedRawAddress() : null;
    const tradingError = !diskReady && refreshProblem === DELETED_DISK_REASON
      ? base.error.replace(DELETED_DISK_REASON, '保存的 Var token 文件已被删除，交易凭据已停用；请重新保存 token。')
      : base.error;
    return {
      ...base,
      configured: diskReady && base.configured,
      status: !diskReady && state.token ? 'missing' : base.status,
      error: tradingError,
      addressMasked: maskAddress(rawAddr),
      credentialVersion: diskReady ? Math.max(1, credentialEpoch) : Math.max(0, credentialEpoch),
      canRemove: diskReady || Boolean(state.token),
    };
  };

  return {
    view,
    tradingView,
    tradingCredentials,
    matchesTradingBinding(address: string, credentialVersion: number): boolean {
      // Called within job acceptance. A session change must not trigger a second SQLite write here.
      if (changingBinding || variationalFileIdentity(file) !== seen) return false;
      const creds = readTradingCredentials();
      return creds?.address === address && creds.credentialVersion === credentialVersion;
    },
    accountTarget(): VariationalAccountTarget {
      refresh();
      return currentAccountTarget();
    },
    syncTradingAccount(): void {
      refresh();
      if (!accountSync) accountChanged();
    },
    noteAddress({ token, revision }: Pick<VariationalTradingCredentials, 'token' | 'revision'>, address: string): void {
      const creds = tradingCredentials();
      if (creds?.token !== token || creds.revision !== revision || creds.address || !VARIATIONAL_ADDRESS_PATTERN.test(address)) return;
      lastMeAddress = { token, address };
      rememberTradingAddress(address.toLowerCase());
      accountChanged();
    },
    /** The token a reader may use now (null when missing, expired or rejected) and the revision it belongs to. */
    current(): { token: string | null; revision: number; status: VariationalStatus } {
      refresh();
      const current = status(), usable = !['missing', 'expired', 'rejected'].includes(current);
      return { token: usable ? state.token : null, revision: state.revision, status: current };
    },
    /** A reader's verdict. A definitive rejection lasts until the session is verified again. */
    report(revision: number, next: 'ready' | 'rejected' | 'unavailable', reason = ''): void {
      if (state.revision !== revision || (observation === 'rejected' && next !== 'rejected')) return;
      observation = next;
      observationReason = next === 'unavailable' ? reason : '';
      if (next === 'rejected' && state.llToken && llObservation !== 'rejected' && now() - lastRejectedTriggerAt >= rejectedCooldownMs) {
        lastRejectedTriggerAt = now();
        nextRefreshAt = 0;
        wake();
      }
    },
    /** The page's save: `{ token, revision, llToken? }`; checks the token with Variational (/me) before it replaces the saved one. */
    update(input: unknown): Promise<VariationalSessionView> {
      const operation = queue.then(async () => {
        refresh();
        const previous = state;
        const body = input as { token?: unknown; revision?: unknown; llToken?: unknown } | null;
        if (!body || typeof body !== 'object' || Array.isArray(body) || Object.keys(body).some(key => !['token', 'revision', 'llToken'].includes(key)) || !Number.isSafeInteger(body.revision) || (body.revision as number) < 0) throw new ContractError(400, 'invalid_session', '请提供 Var token 和有效配置版本号。');
        if (body.revision !== previous.revision) throw new ContractError(409, 'session_conflict', 'Var token 已被另一页面更新，请重新读取状态后再保存。');
        if (body.llToken !== undefined && typeof body.llToken !== 'string') throw new ContractError(400, 'invalid_session', 'Var 自动续期凭据（vr-ll-token）格式无效，请仅粘贴 vr-ll-token 的值。');
        const token = typeof body.token === 'string' ? body.token.trim() : body.token;
        const llToken = typeof body.llToken === 'string' ? body.llToken.trim() : '';
        let expiry: number;
        try {
          expiry = variationalTokenExpiry(token);
          if (llToken) validateVariationalLlToken(llToken);
        } catch (error) { throw new ContractError(400, 'invalid_session', (error as Error).message); }
        if (expiry <= now() + VARIATIONAL_EXPIRY_MARGIN_MS) throw new ContractError(400, 'invalid_session', 'Var token 已过期或即将过期，请重新获取。');
        if (now() - lastAttempt < VARIATIONAL_SAVE_INTERVAL_MS) throw new ContractError(429, 'session_rate_limited', '验证过于频繁，请稍等 3 秒再试。');
        lastAttempt = now();
        let result: unknown;
        try { result = await requestVariational('/me', token as string, { fetcher, signal: anySignal([stopping.signal], 12_000) }); }
        catch (error) {
          const failure = error as { message?: string; status?: number; variational?: boolean };
          const message = failure?.variational ? failure.message : 'Variational 暂不可用，请稍后重试。';
          throw new ContractError(failure?.status === 400 ? 400 : 502, failure?.status === 400 ? 'session_rejected' : 'session_unverified', `${message} 原配置未修改。`);
        }
        try {
          const confirmed = (result as { token?: unknown } | null)?.token;
          if (variationalTokenExpiry(confirmed) <= now() || variationalTokenExpiry(token) <= now() + VARIATIONAL_EXPIRY_MARGIN_MS) throw new Error();
        } catch { throw new ContractError(400, 'session_rejected', 'Variational 未确认有效会话，请重新获取 Var token。原配置未修改。'); }
        const verifiedAddress = extractVariationalAddress(result, token);
        // Read the latest local binding after /me so the save guards the current account.
        refresh();
        const prevUsable = readTradingCredentials() !== null;
        const nextNorm = verifiedAddress ? verifiedAddress.toLowerCase() : null;
        const willChangeBinding = !nextNorm || credentialAddress !== nextNorm;
        beforeSave?.(nextNorm, willChangeBinding);
        // An import that landed while Variational was asked is overwritten by this explicit save, under a later revision.
        const nowIso = new Date(now()).toISOString();
        const address = verifiedAddress ?? undefined;
        const next: Saved = compactSaved({
          version: 1,
          revision: Math.max(previous.revision, state.revision) + 1,
          token: token as string,
          updatedAt: nowIso,
          ...(address ? { address } : {}),
          ...(llToken ? { llToken, llUpdatedAt: nowIso } : {}),
        });
        saving = true;
        changingBinding = willChangeBinding;
        let written: string;
        try { written = await writeVariationalSessionFile(file, next, seen, () => beforeSave?.(nextNorm, willChangeBinding)); }
        catch (error) {
          if (error instanceof ContractError) throw error;
          throw new ContractError(503, 'session_unsaved', 'Var token 保存失败，原配置已保留；请检查数据目录权限和磁盘空间。');
        } finally { saving = false; changingBinding = false; }
        state = next; problem = ''; observation = ''; observationReason = ''; seen = written; retryRead = false; diskReady = true; refreshProblem = '';
        lastMeAddress = verifiedAddress ? { token: token as string, address: verifiedAddress } : null;
        rememberTradingAddress(nextNorm);
        resetRefreshState();
        wake();
        if (willChangeBinding || !prevUsable || accountSync) accountChanged();
        log(`行情监控：已更新 Var token（版本 ${next.revision}，声明到期 ${new Date(expiry).toISOString()}${llToken ? '，已启用自动续期' : ''}）`);
        return view();
      });
      queue = operation.catch(() => undefined);
      return operation;
    },
    /** Removes the saved Var token file from disk and clears in-memory trading & monitor credentials (L207). */
    remove(input: unknown): Promise<VariationalTradingView> {
      const operation = queue.then(async () => {
        refresh();
        const body = input as { revision?: unknown } | null;
        if (!body || typeof body !== 'object' || Array.isArray(body) || Object.keys(body).some(key => key !== 'revision') || !Number.isSafeInteger(body.revision) || (body.revision as number) < 0) {
          throw new ContractError(400, 'invalid_session', '请提供有效配置版本号。');
        }
        if (body.revision !== state.revision) {
          throw new ContractError(409, 'session_conflict', 'Var token 已被另一页面更新，请先刷新配置后再试。');
        }
        saving = true;
        try { await unlink(file); }
        catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw new ContractError(503, 'session_unsaved', 'Var token 移除失败，请检查数据目录权限。');
        } finally {
          saving = false;
        }
        state = { version: 1, revision: state.revision + 1, token: '', updatedAt: null };
        problem = ''; refreshProblem = ''; observation = ''; observationReason = '';
        seen = ''; retryRead = false; diskReady = false; lastMeAddress = null;
        credentialAddress = null;
        credentialEpoch = Math.max(1, credentialEpoch + 1);
        resetRefreshState();
        wake();
        accountChanged();
        log('行情监控：已移除 Var token');
        return tradingView();
      });
      queue = operation.catch(() => undefined);
      return operation;
    },
    /** Manual refresh trigger from the page: `{ revision }`. */
    async refreshNow(input: unknown): Promise<VariationalSessionView & { rotated: boolean }> {
      refresh();
      const body = input as { revision?: unknown } | null;
      if (!body || typeof body !== 'object' || Array.isArray(body) || Object.keys(body).some(key => key !== 'revision') || !Number.isSafeInteger(body.revision) || (body.revision as number) < 0) {
        throw new ContractError(400, 'invalid_session', '请提供有效配置版本号。');
      }
      if (body.revision !== state.revision) {
        throw new ContractError(409, 'session_conflict', 'Var token 已被另一页面更新，请先刷新配置后再试。');
      }
      if (!state.llToken) {
        throw new ContractError(400, 'refresh_not_configured', '尚未配置 vr-ll-token，无法自动续期。');
      }
      if (now() - lastManualRefresh < VARIATIONAL_SAVE_INTERVAL_MS) {
        throw new ContractError(429, 'session_rate_limited', '续期请求过于频繁，请稍等 3 秒再试。');
      }
      const snapRevision = state.revision;
      lastManualRefresh = now();
      const outcome = await performRefresh();
      refresh();
      if (!stopping.signal.aborted && (outcome.ok ? outcome.revision !== state.revision : outcome.reason !== 'aborted' && state.revision !== snapRevision)) {
        throw new ContractError(409, 'session_conflict', 'Var token 已被另一页面更新，请先刷新配置后再试。');
      }
      if (!outcome.ok) {
        throw new ContractError(
          outcome.rejected ? 400 : 502,
          outcome.rejected ? 'refresh_rejected' : 'refresh_unavailable',
          outcome.message,
        );
      }
      return { ...view(), rotated: outcome.rotated };
    },
    /** Background auto-refresh loop using vr-ll-token before vr-token expires (or when rejected/expired). */
    async loop(context: LoopContext): Promise<void> {
      while (!context.stopped() && !stopping.signal.aborted) {
        refresh();
        syncAccount();
        if (!diskReady || !state.token || !state.llToken || llObservation === 'rejected' || (state.llExpiresAt && Date.parse(state.llExpiresAt) <= now())) {
          await pauseLoop(context, pollMs);
          continue;
        }
        const t = now();
        if (t < nextRefreshAt) {
          await pauseLoop(context, Math.min(nextRefreshAt - t, pollMs));
          continue;
        }
        const expiry = variationalTokenExpiry(state.token);
        const needRefresh = observation === 'rejected' || expiry <= t + leadMs;
        if (!needRefresh) {
          await pauseLoop(context, Math.min(expiry - leadMs - t, pollMs));
          continue;
        }
        const outcome = await performRefresh();
        if (context.stopped() || stopping.signal.aborted) break;
        if (outcome.ok && !outcome.rotated && outcome.revision === state.revision) {
          const remaining = variationalTokenExpiry(state.token) - now();
          const wait = observation === 'rejected'
            ? rejectedCooldownMs
            : remaining > windowMs ? remaining - windowMs : sameRetryMs;
          nextRefreshAt = Math.max(nextRefreshAt, now() + Math.max(1, wait));
        }
      }
    },
    /** Ends a check in flight (at stopping). */
    stop(): void { stopping.abort(); wake(); },
  };
}
export type VariationalSession = ReturnType<typeof createVariationalSession>;
