// Messages between the executor's main thread and the aster-wick engine worker thread (docs/aster-wick.md section 18.3).
// Everything crosses by structured clone; credentials travel only in workerData (never env or argv, L207/L211).
import { ContractError, type AccountBinding } from '../contracts.ts';
import type { AsterCredentials } from '../live/aster-client.ts';
import type { LiveCredentials } from '../live/values.ts';
import { WICK_CLAIM_REASONS, type WickClaimReason } from './claims.ts';
import type { WickStateView } from './engine.ts';
import type { CredentialsFileFingerprint } from './setup.ts';

export const WICK_WORKER_KIND = 'aster-wick-engine';
/** Exit code after a controlled drain (stop, deactivate, or a generation that ended by itself). */
export const WICK_WORKER_EXIT_DRAINED = 0;
/** Exit code after the engine failed to start or run and was drained; a `failed` message carries why. */
export const WICK_WORKER_EXIT_FAILED = 3;
/** Exit code when the worker was started with workerData it cannot use (handled as a crash: nothing was drained). */
export const WICK_WORKER_EXIT_INVALID = 2;

/**
 * The worker's own Aster request budget (docs/aster-wick.md 18.4). It is not shared with the main thread: 1800 of the
 * venue's 2400 per-IP weight leaves room for the main thread's native-spread calls and the wick's own crash cleanup there
 * (the ASTER pairs, their ADL reserve and the bilateral unwind are retired, docs/pair-removal.md). Both budgets still back
 * off on the venue-reported IP weight (IP_CEILING), and a rate-limit cooldown (429/418) started on either thread is copied
 * to the other (`cooldown` messages).
 */
export const WICK_WORKER_BUDGET = { limitPerMinute: 1_800 } as const;

export interface WickWorkerData {
  kind: typeof WICK_WORKER_KIND;
  dataDir: string;
  asterAccountName: string;
  aster: AsterCredentials;
  /** 'oil' shares the oil Binance account: the engine then quotes only on symbols the main thread granted (22.2). */
  binanceSource: 'oil' | 'dedicated';
  binanceBinding: AccountBinding;
  binanceCredentials: LiveCredentials;
  managed: boolean;
  /** Page-entered credentials: the file the worker re-checks before starts and quotes (L207); null when managed. */
  credentialsFingerprint: CredentialsFileFingerprint | null;
  allowAutoResume: boolean;
  /** In-flight signed requests for the wick API signer on the worker's own AsterClient. */
  signerConcurrency: number;
}

export const WICK_WORKER_READS = ['universe', 'history', 'telemetry', 'recordingSummary', 'recordingSessions', 'recordingExport', 'positionOrders'] as const;
export const WICK_WORKER_WRITES = ['saveConfig', 'start', 'pause', 'stop', 'emergencyCancel', 'forceUnwindPosition', 'dismissPosition'] as const;
export type WickWorkerRead = typeof WICK_WORKER_READS[number];
export type WickWorkerWrite = typeof WICK_WORKER_WRITES[number];
export type WickWorkerOp = WickWorkerRead | WickWorkerWrite | 'tryBeginDeactivate';

export type WickWorkerRequest =
  | { type: 'call'; id: number; op: WickWorkerOp; args: unknown[] }
  /** Begin stopping: the engine drains (cancels its orders), then the worker exits with WICK_WORKER_EXIT_DRAINED. */
  | { type: 'stop' }
  /** The main thread's Aster budget is cooling down until `until` (epoch ms): the worker's budget holds off as well. */
  | { type: 'cooldown'; until: number; reason: string }
  /** The arbiter's answer to `claim` `id` (docs/aster-wick.md 22.3); granted symbols were held before it was sent. */
  | { type: 'claimReply'; id: number; granted: string[]; denied: { symbol: string; reason: string }[] }
  /** The main thread's local L205 reading of the oil Binance account, pushed on change and every second. */
  | { type: 'l205Local'; seq: number; at: number; blocked: [string, string][]; error: string | null };

export interface LoopDelayMs { mean: number; p99: number; max: number }

/** What the main thread's synchronous interfaces read while the engine runs in the worker. */
export interface WickWorkerMirror {
  state: WickStateView;
  busy: string[];
  busySymbols: string[];
  halted: boolean;
  deactivationBlockers: string[];
  /** Live symbols with Aster orders the engine knows of (quotes, unwind orders, unclosed ledger rows). */
  orderSymbols: string[];
  /** The worker's own event-loop delay (20 ms resolution, like the process figure on the server status page). */
  loopDelayMs: LoopDelayMs | null;
  at: number;
}

export interface WickWorkerError { status: number | null; code: string | null; message: string }

export type WickWorkerMessage =
  | { type: 'mirror'; mirror: WickWorkerMirror }
  /**
   * Cold-start reconciliation finished: write routes may now be forwarded. `forcedClaims` are the symbols the ledger and
   * quote slots already use; the arbiter holds them without a decision (oil identity only, 22.2 item 7).
   */
  | { type: 'ready'; mirror: WickWorkerMirror; forcedClaims: string[] }
  /** Asks the arbiter for symbols on the oil Binance account; one in flight at a time. */
  | { type: 'claim'; id: number; symbols: string[]; reason: WickClaimReason }
  /** Gives symbols back to the arbiter; idempotent. */
  | { type: 'release'; symbols: string[] }
  | { type: 'reply'; id: number; ok: true; value: unknown }
  | { type: 'reply'; id: number; ok: false; error: WickWorkerError }
  | { type: 'log'; line: string }
  | { type: 'notify'; category: 'aster-wick-fault' | 'aster-wick-progress'; text: string }
  | { type: 'failed'; message: string }
  /** The worker's Aster budget started a rate-limit cooldown until `until` (epoch ms); the main thread copies it. */
  | { type: 'cooldown'; until: number; reason: string };

export function isWickWorkerData(value: unknown): value is WickWorkerData {
  if (value === null || typeof value !== 'object') return false;
  const data = value as Partial<WickWorkerData>;
  return data.kind === WICK_WORKER_KIND && typeof data.dataDir === 'string'
    && (data.binanceSource === 'oil' || data.binanceSource === 'dedicated')
    && typeof data.aster?.user === 'string' && typeof data.binanceBinding?.accountId === 'string';
}

function isCooldown(value: object): boolean {
  const { until, reason } = value as { until?: unknown; reason?: unknown };
  return typeof until === 'number' && Number.isFinite(until) && typeof reason === 'string';
}

const isStringList = (value: unknown): value is string[] => Array.isArray(value) && value.every(item => typeof item === 'string');

function isDenials(value: unknown): boolean {
  return Array.isArray(value) && value.every(item => item !== null && typeof item === 'object'
    && typeof (item as { symbol?: unknown }).symbol === 'string' && typeof (item as { reason?: unknown }).reason === 'string');
}

function isBlockedEntries(value: unknown): boolean {
  return Array.isArray(value) && value.every(item => Array.isArray(item) && item.length === 2
    && typeof item[0] === 'string' && typeof item[1] === 'string');
}

export function isWickWorkerRequest(value: unknown): value is WickWorkerRequest {
  if (value === null || typeof value !== 'object') return false;
  const msg = value as { type?: unknown; id?: unknown; op?: unknown; args?: unknown };
  if (msg.type === 'stop') return true;
  if (msg.type === 'cooldown') return isCooldown(value);
  if (msg.type === 'claimReply') {
    const { granted, denied } = value as { granted?: unknown; denied?: unknown };
    return Number.isSafeInteger(msg.id) && isStringList(granted) && isDenials(denied);
  }
  if (msg.type === 'l205Local') {
    const { seq, at, blocked, error } = value as { seq?: unknown; at?: unknown; blocked?: unknown; error?: unknown };
    return Number.isSafeInteger(seq) && typeof at === 'number' && isBlockedEntries(blocked) && (error === null || typeof error === 'string');
  }
  return msg.type === 'call' && Number.isSafeInteger(msg.id) && Array.isArray(msg.args) && typeof msg.op === 'string'
    && (msg.op === 'tryBeginDeactivate' || (WICK_WORKER_READS as readonly string[]).includes(msg.op) || (WICK_WORKER_WRITES as readonly string[]).includes(msg.op));
}

export function isWickWorkerMessage(value: unknown): value is WickWorkerMessage {
  if (value === null || typeof value !== 'object') return false;
  const msg = value as { type?: unknown };
  switch (msg.type) {
    case 'mirror': return typeof (value as { mirror?: unknown }).mirror === 'object' && (value as { mirror?: unknown }).mirror !== null;
    case 'ready': return typeof (value as { mirror?: unknown }).mirror === 'object' && (value as { mirror?: unknown }).mirror !== null
      && isStringList((value as { forcedClaims?: unknown }).forcedClaims);
    case 'claim': {
      const { id, symbols, reason } = value as { id?: unknown; symbols?: unknown; reason?: unknown };
      return Number.isSafeInteger(id) && isStringList(symbols) && (WICK_CLAIM_REASONS as readonly unknown[]).includes(reason);
    }
    case 'release': return isStringList((value as { symbols?: unknown }).symbols);
    case 'reply': return Number.isSafeInteger((value as { id?: unknown }).id) && typeof (value as { ok?: unknown }).ok === 'boolean';
    case 'log': return typeof (value as { line?: unknown }).line === 'string';
    case 'notify': {
      const { category, text } = value as { category?: unknown; text?: unknown };
      return (category === 'aster-wick-fault' || category === 'aster-wick-progress') && typeof text === 'string';
    }
    case 'failed': return typeof (value as { message?: unknown }).message === 'string';
    case 'cooldown': return isCooldown(value);
    default: return false;
  }
}

/** A thrown value as it crosses the thread boundary: a ContractError keeps its HTTP status and code. */
export function toWorkerError(cause: unknown): WickWorkerError {
  if (cause instanceof ContractError) return { status: cause.status, code: cause.code, message: cause.message };
  return { status: null, code: null, message: cause instanceof Error ? cause.message : String(cause) };
}

export function fromWorkerError(error: WickWorkerError): Error {
  if (error.status !== null && error.code !== null) return new ContractError(error.status, error.code, error.message);
  return new Error(error.message);
}
