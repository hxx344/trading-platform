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
  'arb-config': { path: 'arb/config', reference: 'arb-config' },
  'order-bench-start': { path: 'order-bench/start', reference: 'bench-run' },
  'order-bench-stop': { path: 'order-bench/stop', reference: 'bench-run' },
  'order-bench-reconcile': { path: 'order-bench/reconcile', reference: 'bench-probe' },
  'order-bench-settle': { path: 'order-bench/settle', reference: 'bench-probe' },
} as const;

export type DexOperation = keyof typeof DEX_COMMANDS;
export const DEX_OPERATIONS = Object.keys(DEX_COMMANDS) as DexOperation[];
export const isDexOperation = (value: unknown): value is DexOperation => typeof value === 'string' && Object.hasOwn(DEX_COMMANDS, value);
export const isDexCommandId = (value: unknown): value is string => typeof value === 'string' && value.length === 36 && UUID.test(value);
export const isTradeSubject = (value: unknown): value is string => typeof value === 'string' && value.length === 43 && /^[\w-]+$/.test(value);

export function dexCommandOperation(path: string): DexOperation | undefined {
  const operation = path.startsWith(DEX_COMMAND_PATH) ? path.slice(DEX_COMMAND_PATH.length) : undefined;
  return isDexOperation(operation) ? operation : undefined;
}

export function isDexTradeStatus(value: unknown, operation: DexOperation, requestId: string): value is TradeRequestStatus {
  const status = value as TradeRequestStatus | null;
  if (!status || status.version !== TRADE_REQUEST_VERSION || status.domain !== 'dex'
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
    case 'settings': {
      const global = input.global as { paused?: unknown } | null | undefined;
      return global?.paused === true ? { revision: input.revision, global: { paused: true } } : undefined;
    }
    case 'pair-mode':
      return input.mode === 'off' ? { symbol: input.symbol, mode: 'off', ...(Object.hasOwn(input, 'revision') && { revision: input.revision }) } : undefined;
    case 'arb-config':
      return input.enabled === false ? { enabled: false } : undefined;
    case 'order-bench-stop':
      return typeof input.runId === 'string' && input.runId.trim() ? { runId: input.runId } : undefined;
    default:
      return undefined;
  }
}
