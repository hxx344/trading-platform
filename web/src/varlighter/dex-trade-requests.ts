import { DEX_COMMAND_PATH, isDexCommandId, isDexOperation, isDexTradeStatus, type DexOperation } from '../../../src/dex/trade-commands.ts';
import { TRADE_REQUEST_STATUS_PATH, type TradeRequestStatus } from '../../../src/trade-request.ts';
import { api, ApiError } from '../api.ts';
import { newRequestId } from '../request-ids.ts';
import { VARLIGHTER_BASE } from './varlighter-form.ts';

type Input = Record<string, unknown>;
export type PendingDexCommand = { operation: DexOperation; target: string; requestId: string };
type PendingView = PendingDexCommand & { sending: boolean };
type Snapshot = PendingView[] | 'invalid' | 'unavailable';
type Accepted = Extract<TradeRequestStatus, { state: 'accepted' }>;
const storageKey = 'trading-platform:dex-commands:v1';

function readPending(getStorage: () => Storage): Snapshot {
  let saved: string | null;
  try { saved = getStorage().getItem(storageKey); } catch { return 'unavailable'; }
  if (saved === null) return [];
  try {
    const items: unknown = JSON.parse(saved);
    if (!Array.isArray(items)) return 'invalid';
    const ids = new Set<string>();
    const pending: PendingView[] = [];
    for (const item of items) {
      if (!item || !isDexOperation(item.operation) || !isDexCommandId(item.requestId) || ids.has(item.requestId)
        || typeof item.target !== 'string' || item.target.length > 300) return 'invalid';
      ids.add(item.requestId);
      pending.push({ operation: item.operation, target: item.target, requestId: item.requestId, sending: false });
    }
    return pending;
  } catch { return 'invalid'; }
}

function targetOf(operation: DexOperation, input: Input): string {
  if (operation === 'pair-mode') return `${input.mode === 'off' ? '停用 ' : ''}${String(input.symbol ?? '')}`;
  if (operation === 'settings' && (input.global as { paused?: unknown } | undefined)?.paused === true) return '暂停自动开仓';
  if ((operation === 'live-settings' || operation === 'scalp-config') && input.on === false) return '关闭实盘';
  if (operation === 'arb-config' && input.enabled === false) return '关闭策略';
  return String(input.id ?? input.runId ?? input.clientId ?? input.firstClientId ?? '');
}

export function createPendingDexCommands(getStorage: () => Storage, makeId = newRequestId) {
  let snapshot: Snapshot | undefined;
  const listeners = new Set<() => void>();
  const getSnapshot = () => snapshot ??= readPending(getStorage);
  const publish = (next: Snapshot) => { snapshot = next; for (const listener of listeners) listener(); };
  const save = (next: PendingView[]) => {
    const storage = getStorage();
    if (next.length) storage.setItem(storageKey, JSON.stringify(next.map(({ operation, target, requestId }) => ({ operation, target, requestId }))));
    else storage.removeItem(storageKey);
    publish(next);
  };
  return {
    getSnapshot,
    subscribe(listener: () => void) { listeners.add(listener); return () => { listeners.delete(listener); }; },
    begin(operation: DexOperation, input: object): PendingDexCommand {
      const current = getSnapshot();
      if (!Array.isArray(current)) throw new ApiError('会话存储暂不可用，请先核对待查请求。指令尚未发送', 409);
      const target = targetOf(operation, input as Input).slice(0, 300);
      const existing = current.find(item => item.operation === operation && item.target === target);
      if (existing) throw new ApiError(`已有待核对请求 ${existing.requestId}，请先查询原编号`, 409);
      const pending = { operation, target, requestId: makeId() };
      try { save([...current, { ...pending, sending: true }]); }
      catch { throw new ApiError('无法保存交易请求编号。指令尚未发送', 409); }
      return pending;
    },
    sent(requestId: string) {
      const current = getSnapshot();
      if (Array.isArray(current) && current.some(item => item.requestId === requestId && item.sending)) {
        publish(current.map(item => item.requestId === requestId ? { ...item, sending: false } : item));
      }
    },
    clear(requestId: string): boolean {
      const current = getSnapshot();
      if (!Array.isArray(current) || !current.some(item => item.requestId === requestId)) return false;
      try { save(current.filter(item => item.requestId !== requestId)); return true; } catch { return false; }
    },
    resetInvalid(): void {
      if (getSnapshot() === 'invalid') try { save([]); } catch { publish('unavailable'); }
    },
  };
}

export const dexPendingCommands = createPendingDexCommands(() => sessionStorage);

export function dexCommandStatusUrl({ operation, requestId }: PendingDexCommand): string {
  return `${TRADE_REQUEST_STATUS_PATH}?${new URLSearchParams({ domain: 'dex', operation, requestId })}`;
}

export async function submitDexCommand(operation: DexOperation, input: object, timeoutMs?: number): Promise<Accepted> {
  const { requestId } = dexPendingCommands.begin(operation, input);
  try {
    const result = await api<unknown>(`${VARLIGHTER_BASE}/${DEX_COMMAND_PATH}${operation}`, { body: { requestId, input }, timeoutMs });
    if (!isDexTradeStatus(result, operation, requestId) || result.state !== 'accepted') throw new Error('待核对 DEX 原请求');
    dexPendingCommands.clear(requestId);
    return result;
  } catch (error) {
    if (error instanceof ApiError) {
      const evidence = error.body as { rejectedRequestId?: unknown; notSentRequestId?: unknown } | null;
      if (evidence?.rejectedRequestId === requestId) {
        dexPendingCommands.clear(requestId);
        throw error;
      }
      if (evidence?.notSentRequestId === requestId) throw new Error(`本次转发未派发，保留原编号 ${requestId} 供核对`);
    }
    throw new Error(`未取得 DEX 受理确认，请查询原编号 ${requestId}`);
  } finally {
    dexPendingCommands.sent(requestId);
  }
}

/** The normal click path keeps the existing domain view the server returned with the receipt. */
export async function dexCommand<T = unknown>(operation: DexOperation, input: object, timeoutMs?: number): Promise<T> {
  const { receipt, result } = await submitDexCommand(operation, input, timeoutMs);
  if (result.state !== 'available') throw new ApiError(`已受理，请刷新核对业务状态 ${receipt.reference.id}`, 409);
  return result.value as T;
}
