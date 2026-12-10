// Main/worker-thread wire contract for cex-wick (Gate + Bitget -> Binance).
import { ContractError, type AccountBinding } from '../contracts.ts';
import { bitgetCredentialsValid, type BitgetCredentials } from '../live/bitget-signing.ts';
import { isRecord } from '../live/http.ts';
import { validCredentials, type LiveCredentials } from '../live/values.ts';
import { WICK_CLAIM_REASONS, type SerializedLocalBlocked, type WickClaimDenial, type WickClaimReason } from './claims.ts';
import type { WickStateView } from './engine.ts';
import type { CredentialsFileFingerprint } from './setup.ts';
import { sanitizeErrorText, type CatchVenueId, type VenueSourceKind, type VenueSymbolKey } from './types.ts';
import { gateCredentialsValid, type GateCredentials } from './venues/gate-rest.ts';

export const WICK_WORKER_KIND = 'cex-wick-engine';

export const WICK_WORKER_EXIT_DRAINED = 0;
export const WICK_WORKER_EXIT_FAILED = 3;
export const WICK_WORKER_EXIT_INVALID = 2;

export interface WickWorkerVenueData<Cred> {
  accountName: string;
  source: VenueSourceKind;
  accountId: string;
  credentials: Cred;
}

export interface WickWorkerLiveData {
  kind: typeof WICK_WORKER_KIND;
  observeOnly?: false;
  dataDir: string;
  managed: boolean;
  allowAutoResume: boolean;
  credentialsFingerprint: CredentialsFileFingerprint | null;
  platformBitgetFingerprint?: CredentialsFileFingerprint | null;
  gate?: WickWorkerVenueData<GateCredentials>;
  bitget?: WickWorkerVenueData<BitgetCredentials>;
  binanceSource: 'oil' | 'dedicated';
  binanceBinding: AccountBinding;
  binanceCredentials: LiveCredentials;
}

export interface WickWorkerObserveData {
  kind: typeof WICK_WORKER_KIND;
  observeOnly: true;
  dataDir: string;
  managed: false;
  allowAutoResume: boolean;
  credentialsFingerprint: null;
  platformBitgetFingerprint?: null;
  binanceSource: 'none';
}

export type WickWorkerData = WickWorkerLiveData | WickWorkerObserveData;

export const WICK_WORKER_READS = [
  'universe',
  'history',
  'telemetry',
  'recordingSummary',
  'recordingSessions',
  'recordingExport',
  'positionOrders',
] as const;

export const WICK_WORKER_WRITES = [
  'saveConfig',
  'start',
  'pause',
  'stop',
  'emergencyCancel',
  'forceUnwindPosition',
  'dismissPosition',
] as const;

export type WickWorkerRead = (typeof WICK_WORKER_READS)[number];
export type WickWorkerWrite = (typeof WICK_WORKER_WRITES)[number];
export type WickWorkerOp = WickWorkerRead | WickWorkerWrite | 'tryBeginDeactivate';

export type WickWorkerRequest =
  | { type: 'call'; id: number; op: WickWorkerOp; args: unknown[] }
  | { type: 'stop' }
  | { type: 'claimReply'; id: number; granted: VenueSymbolKey[]; denied: WickClaimDenial[] }
  | { type: 'l205Local'; seq: number; blocked: SerializedLocalBlocked; error: string | null };

export interface LoopDelayMs { mean: number; p99: number; max: number }

export interface WickWorkerMirror {
  state: WickStateView;
  busy: string[];
  busySymbols: { binance: string[]; gate: string[]; bitget: string[] };
  halted: boolean;
  deactivationBlockers: string[];
  orderSymbols: { all: string[]; byVenue: Record<CatchVenueId, string[]> };
  loopDelayMs: LoopDelayMs | null;
  at: number;
}

export interface WickWorkerError { status: number | null; code: string | null; message: string }

export type WickWorkerMessage =
  | { type: 'ready'; mirror: WickWorkerMirror; forcedClaims: VenueSymbolKey[] }
  | { type: 'mirror'; mirror: WickWorkerMirror }
  | { type: 'reply'; id: number; ok: true; value: unknown }
  | { type: 'reply'; id: number; ok: false; error: WickWorkerError }
  | { type: 'claim'; id: number; keys: VenueSymbolKey[]; reason: WickClaimReason }
  | { type: 'release'; keys: VenueSymbolKey[] }
  | { type: 'notify'; category: 'cex-wick-fault' | 'cex-wick-progress'; text: string }
  | { type: 'log'; line: string }
  | { type: 'failed'; message: string };

const WORKER_OPS = new Set<string>([...WICK_WORKER_READS, ...WICK_WORKER_WRITES, 'tryBeginDeactivate']);

function validVenueEntry<C>(
  raw: unknown,
  checkCreds: (creds: C) => boolean,
): raw is WickWorkerVenueData<C> {
  if (!isRecord(raw)) return false;
  if (typeof raw.accountName !== 'string' || !raw.accountName) return false;
  if (raw.source !== 'dedicated' && raw.source !== 'platform') return false;
  if (typeof raw.accountId !== 'string' || !raw.accountId) return false;
  return checkCreds(raw.credentials as C);
}

export function isWickWorkerData(value: unknown): value is WickWorkerData {
  if (!isRecord(value) || value.kind !== WICK_WORKER_KIND) return false;
  if (typeof value.dataDir !== 'string' || !value.dataDir) return false;
  if (typeof value.managed !== 'boolean' || typeof value.allowAutoResume !== 'boolean') return false;
  if (value.observeOnly === true) {
    return value.managed === false
      && value.credentialsFingerprint === null
      && (value.platformBitgetFingerprint === undefined || value.platformBitgetFingerprint === null)
      && value.binanceSource === 'none'
      && value.gate === undefined
      && value.bitget === undefined
      && value.binanceBinding === undefined
      && value.binanceCredentials === undefined;
  }
  if (value.observeOnly !== undefined && value.observeOnly !== false) return false;
  if (value.gate === undefined && value.bitget === undefined) return false;
  if (value.gate !== undefined && !validVenueEntry<GateCredentials>(value.gate, gateCredentialsValid)) return false;
  if (value.bitget !== undefined && !validVenueEntry<BitgetCredentials>(value.bitget, bitgetCredentialsValid)) return false;
  if (value.binanceSource !== 'oil' && value.binanceSource !== 'dedicated') return false;
  if (!isRecord(value.binanceBinding) || !validCredentials(value.binanceCredentials as LiveCredentials | null | undefined)) return false;
  return true;
}

export function isWickWorkerRequest(value: unknown): value is WickWorkerRequest {
  if (!isRecord(value)) return false;
  if (value.type === 'stop') return true;
  if (value.type === 'call') {
    return typeof value.id === 'number' && typeof value.op === 'string' && WORKER_OPS.has(value.op) && Array.isArray(value.args);
  }
  if (value.type === 'claimReply') {
    return typeof value.id === 'number' && Array.isArray(value.granted) && Array.isArray(value.denied);
  }
  if (value.type === 'l205Local') {
    return typeof value.seq === 'number' && isRecord(value.blocked)
      && Array.isArray(value.blocked.binance) && Array.isArray(value.blocked.gate) && Array.isArray(value.blocked.bitget);
  }
  return false;
}

export function isWickWorkerMessage(value: unknown): value is WickWorkerMessage {
  if (!isRecord(value) || typeof value.type !== 'string') return false;
  if (value.type === 'ready') return isRecord(value.mirror) && Array.isArray(value.forcedClaims);
  if (value.type === 'mirror') return isRecord(value.mirror);
  if (value.type === 'reply') return typeof value.id === 'number' && typeof value.ok === 'boolean';
  if (value.type === 'claim') {
    return typeof value.id === 'number' && Array.isArray(value.keys)
      && WICK_CLAIM_REASONS.includes(value.reason as WickClaimReason);
  }
  if (value.type === 'release') return Array.isArray(value.keys);
  if (value.type === 'notify') {
    return (value.category === 'cex-wick-fault' || value.category === 'cex-wick-progress') && typeof value.text === 'string';
  }
  if (value.type === 'log') return typeof value.line === 'string';
  if (value.type === 'failed') return typeof value.message === 'string';
  return false;
}

export function toWorkerError(cause: unknown): WickWorkerError {
  if (cause instanceof ContractError) {
    return { status: cause.status, code: cause.code, message: sanitizeErrorText(cause.message, 240) };
  }
  return { status: null, code: null, message: sanitizeErrorText(cause, 240) };
}

export function fromWorkerError(error: WickWorkerError): Error {
  if (error.status !== null && error.code !== null) {
    return new ContractError(error.status, error.code, error.message);
  }
  return new Error(error.message);
}
