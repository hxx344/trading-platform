import { isLegacyDexCommandId } from './command-write.ts';
import { UUID } from '../contracts.ts';
import { TRADE_REQUEST_VERSION, tradeRequestResolution, type TradeRequestStatus } from '../trade-request.ts';

export const DEX_COMMAND_PATH = 'commands/v1/';
export const DEX_COMMAND_STATUS = `${DEX_COMMAND_PATH}status`;

export const DEX_COMMANDS = {
  settings: { path: 'settings', reference: 'settings-revision' },
  'pair-mode': { path: 'pair-mode', reference: 'pair' },
  'live-settings': { path: 'live/settings', reference: 'live-settings' },
  'live-close': { path: 'live/close', reference: 'live-position' },
  'live-dismiss': { path: 'live/dismiss', reference: 'live-position' },
  'live-resume': { path: 'live/resume', reference: 'live-runtime' },
  'scalp-config': { path: 'scalp/config', reference: 'scalp-config' },
  'scalp-close': { path: 'scalp/close', reference: 'scalp-position' },
  'scalp-dismiss': { path: 'scalp/dismiss', reference: 'scalp-position' },
  'scalp-resume': { path: 'scalp/resume', reference: 'scalp-runtime' },
  'maker-config': { path: 'maker/config', reference: 'maker-config' },
  'maker-stop': { path: 'maker/stop', reference: 'maker-runtime' },
  'maker-reset-paper': { path: 'maker/reset-paper', reference: 'maker-runtime' },
  'maker-close': { path: 'maker/close', reference: 'maker-runtime' },
  'maker-clear-attention': { path: 'maker/clear-attention', reference: 'maker-runtime' },
  'double-maker-config': { path: 'double-maker/config', reference: 'double-maker-config' },
  'double-maker-acknowledge': { path: 'double-maker/acknowledge', reference: 'double-maker-config' },
  'arb-config': { path: 'arb/config', reference: 'arb-config' },
  'order-bench-start': { path: 'order-bench/start', reference: 'bench-run' },
  'order-bench-stop': { path: 'order-bench/stop', reference: 'bench-run' },
  'order-bench-reconcile': { path: 'order-bench/reconcile', reference: 'bench-probe' },
  'order-bench-settle': { path: 'order-bench/settle', reference: 'bench-probe' },
} as const;

export type DexOperation = keyof typeof DEX_COMMANDS;
export const DEX_OPERATIONS = Object.keys(DEX_COMMANDS) as DexOperation[];
export const isDexOperation = (value: unknown): value is DexOperation => typeof value === 'string' && Object.hasOwn(DEX_COMMANDS, value);
type DexCommandIntent = 'stop' | 'write';
const commandIdPrefix = (operation: DexOperation, intent: DexCommandIntent, version = 'v2') => `dex-${version}-${operation}-${intent}-`;
const UUID_LENGTH = 36;
const FINGERPRINT_LENGTH = 43;
// The last base64url character has two zero padding bits for a 32-byte digest.
const FINGERPRINT = /^[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$/;

/** Canonical form of a transmitted JSON request, with object keys sorted recursively. */
export function canonicalJson(value: unknown, depth = 0): string {
  if (depth > 64) throw new Error('交易参数嵌套过深');
  if (Array.isArray(value)) return `[${value.map(item => canonicalJson(item, depth + 1)).join(',')}]`;
  if (value === null || typeof value !== 'object') {
    const json = JSON.stringify(value);
    if (json === undefined) throw new Error('交易参数必须是 JSON 值');
    return json;
  }
  const record = value as Record<string, unknown>;
  return `{${Object.keys(record).sort().map(key => `${JSON.stringify(key)}:${canonicalJson(record[key], depth + 1)}`).join(',')}}`;
}

export function formatDexCommandId(operation: DexOperation, intent: DexCommandIntent, nonce: string, fingerprint: string): string {
  if (nonce.length !== UUID_LENGTH || !UUID.test(nonce)) throw new Error('DEX 交易请求随机编号无效');
  if (fingerprint.length !== FINGERPRINT_LENGTH || !FINGERPRINT.test(fingerprint)) throw new Error('DEX 交易请求指纹无效');
  return `${commandIdPrefix(operation, intent)}${nonce.toLowerCase()}.${fingerprint}`;
}

export function isDexCommandId(value: unknown, operation: DexOperation, intent?: DexCommandIntent): value is string {
  const separator = -FINGERPRINT_LENGTH - 1;
  if (typeof value !== 'string' || value.at(separator) !== '.' || !FINGERPRINT.test(value.slice(-FINGERPRINT_LENGTH))) return false;
  const header = value.slice(0, separator), nonce = header.slice(-UUID_LENGTH);
  if (nonce !== nonce.toLowerCase() || !UUID.test(nonce)) return false;
  const prefix = header.slice(0, -UUID_LENGTH);
  const version = isLegacyDexCommandId(value) ? 'v1' : 'v2';
  return intent ? prefix === commandIdPrefix(operation, intent, version)
    : prefix === commandIdPrefix(operation, 'stop', version) || prefix === commandIdPrefix(operation, 'write', version);
}


export const isTradeSubject = (value: unknown): value is string => typeof value === 'string' && value.length === 43 && /^[\w-]+$/.test(value);

export function dexCommandOperation(path: string): DexOperation | undefined {
  const operation = path.startsWith(DEX_COMMAND_PATH) ? path.slice(DEX_COMMAND_PATH.length) : undefined;
  return isDexOperation(operation) ? operation : undefined;
}

export function isDexTradeStatus(value: unknown, operation: DexOperation, requestId: unknown): value is TradeRequestStatus {
  const status = value as TradeRequestStatus | null;
  if (!isDexCommandId(requestId, operation) || !status || status.version !== TRADE_REQUEST_VERSION || status.domain !== 'dex'
    || status.operation !== operation || status.requestId !== requestId) return false;
  if (status.state === 'unknown' || status.state === 'unavailable') return true;
  const resolution = tradeRequestResolution(status);
  if (status.state === 'rejected') return resolution.state === 'rejected';
  return resolution.state === 'accepted' && resolution.receipt.acceptedAt !== null
    && resolution.receipt.reference.kind === DEX_COMMANDS[operation].reference;
}

// Apply only the reduction during a receipt outage, including for a submitted form with other edits.
export function dexReductionInput(operation: DexOperation, input: Record<string, unknown>): Record<string, unknown> | undefined {
  switch (operation) {
    case 'live-settings':
    case 'scalp-config':
      return input.on === false ? { on: false } : undefined;
    case 'maker-config':
      return input.on === false && typeof input.sessionId === 'string' && typeof input.mode === 'string'
        ? { on: false, sessionId: input.sessionId, mode: input.mode }
        : undefined;
    case 'maker-stop':
      return typeof input.sessionId === 'string' && typeof input.mode === 'string'
        ? { sessionId: input.sessionId, mode: input.mode }
        : undefined;
    case 'settings': {
      if (typeof input.revision !== 'number' || !Number.isSafeInteger(input.revision) || input.revision < 0) return undefined;
      if (!input.global || typeof input.global !== 'object' || Array.isArray(input.global)) return undefined;
      const global = input.global as { paused?: unknown };
      return global.paused === true ? { revision: input.revision, global: { paused: true } } : undefined;
    }
    case 'pair-mode': {
      if (input.mode !== 'off' || typeof input.symbol !== 'string' || !input.symbol.trim()) return undefined;
      if (Object.hasOwn(input, 'revision')) {
        if (typeof input.revision !== 'number' || !Number.isSafeInteger(input.revision) || input.revision < 0) return undefined;
        return { symbol: input.symbol, mode: 'off', revision: input.revision };
      }
      return { symbol: input.symbol, mode: 'off' };
    }
    case 'arb-config':
    case 'double-maker-config':
      return input.enabled === false ? { enabled: false } : undefined;
    case 'order-bench-stop':
      return typeof input.runId === 'string' && input.runId.trim() ? { runId: input.runId } : undefined;
    default:
      return undefined;
  }
}

export function isPureDexReduction(operation: DexOperation, input: Record<string, unknown>): boolean {
  const reduced = dexReductionInput(operation, input);
  if (!reduced || !Object.keys(input).every(key => Object.hasOwn(reduced, key))) return false;
  if (operation !== 'settings') return true;
  return Boolean(input.global && typeof input.global === 'object' && !Array.isArray(input.global) && Object.keys(input.global).length === 1);
}
