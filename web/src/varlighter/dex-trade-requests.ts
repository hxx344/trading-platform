import { sha256 } from 'ethers/crypto';
import { encodeBase64 } from 'ethers/utils';
import { DEX_COMMAND_PATH, canonicalJson, formatDexCommandId, isDexCommandId, isDexOperation, isDexTradeStatus, isPureDexReduction, type DexOperation } from '../../../src/dex/trade-commands.ts';
import { TRADE_REQUEST_STATUS_PATH, type TradeRequestStatus } from '../../../src/trade-request.ts';
import { api, ApiError } from '../api.ts';
import { isPreDispatchAuthRejection } from '../shared/pre-dispatch-rejection.ts';
import { loginStorage } from '../shared/trade-session.ts';
import { newRequestId } from '../shared/request-ids.ts';
import { VARLIGHTER_BASE } from './varlighter-form.ts';

type Input = Record<string, unknown>;
export type PendingDexCommand = { operation: DexOperation; target: string; requestId: string };
type PendingView = PendingDexCommand & { sending: boolean; transient?: true };
type Snapshot = { storage: 'ready' | 'invalid' | 'unavailable'; items: PendingView[] };
type Accepted = Extract<TradeRequestStatus, { state: 'accepted' }>;
const storageKey = 'trading-platform:dex-commands:v1';

type DexStorage = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;
function readPending(getStorage: () => DexStorage): Snapshot {
  let saved: string | null;
  try { saved = getStorage().getItem(storageKey); } catch { return { storage: 'unavailable', items: [] }; }
  if (saved === null) return { storage: 'ready', items: [] };
  try {
    const items: unknown = JSON.parse(saved);
    if (!Array.isArray(items)) return { storage: 'invalid', items: [] };
    const ids = new Set<string>();
    const pending: PendingView[] = [];
    for (const item of items) {
      if (!item || !isDexOperation(item.operation) || !isDexCommandId(item.requestId, item.operation) || ids.has(item.requestId)
        || typeof item.target !== 'string' || item.target.length > 300) return { storage: 'invalid', items: [] };
      ids.add(item.requestId);
      pending.push({ operation: item.operation, target: item.target, requestId: item.requestId, sending: false });
    }
    return { storage: 'ready', items: pending };
  } catch { return { storage: 'invalid', items: [] }; }
}

function targetOf(operation: DexOperation, input: Input): string {
  if (operation === 'pair-mode') return `${input.mode === 'off' ? '停用 ' : ''}${String(input.symbol ?? '')}`;
  if (operation === 'live-close' && typeof input.symbol === 'string') {
    const dir = input.direction === 'a_rich' || input.direction === 'a_cheap' ? `:${input.direction}` : '';
    return `${input.symbol}${dir}`;
  }
  if (operation === 'settings' && (input.global as { paused?: unknown } | undefined)?.paused === true) return '暂停自动开仓';
  if ((operation === 'live-settings' || operation === 'scalp-config') && input.on === false) return '关闭实盘';
  if (operation === 'maker-config' && input.on === false) return '关闭预测挂单';
  if (operation === 'maker-stop') return `停机撤单 ${String(input.sessionId ?? '')}`;
  if (operation === 'maker-reset-paper') return '清空观察盘';
  if (operation === 'maker-close') return `实盘平仓 ${String(input.pairKey ?? '')}`;
  if (operation === 'maker-clear-attention') return input.handoffPairKey
    ? `登记接管并保留隔离 ${String(input.handoffPairKey)}` : `解除锁定 ${String(input.pairKey ?? '')}`;
  if (operation === 'double-maker-config' && input.enabled === false) return '关闭双边被动挂单';
  if (operation === 'double-maker-acknowledge') return `解除双挂单锁定 ${String(input.pairKey ?? '')}`;
  if (operation === 'arb-config' && input.enabled === false) return '关闭策略';
  return String(input.id ?? input.runId ?? input.clientId ?? input.firstClientId ?? '');
}

export function createPendingDexCommands(getStorage: () => DexStorage, makeNonce = newRequestId) {
  let snapshot: Snapshot | undefined;
  const listeners = new Set<() => void>();
  const getSnapshot = () => snapshot ??= readPending(getStorage);
  const publish = (next: Snapshot) => { snapshot = next; for (const listener of listeners) listener(); };
  const save = (items: PendingView[]) => {
    const storage = getStorage();
    const durable = items.filter(item => !item.transient).map(({ operation, target, requestId }) => ({ operation, target, requestId }));
    if (durable.length) storage.setItem(storageKey, JSON.stringify(durable));
    else storage.removeItem(storageKey);
    publish({ storage: 'ready', items });
  };
  return {
    getSnapshot,
    subscribe(listener: () => void) { listeners.add(listener); return () => { listeners.delete(listener); }; },
    begin(operation: DexOperation, body: object): PendingDexCommand & { input: Input } {
      // Take one JSON snapshot for both the fingerprint and the request sent by api().
      const input = JSON.parse(JSON.stringify(body)) as Input | null;
      if (!input || typeof input !== 'object' || Array.isArray(input)) throw new ApiError('交易参数须为对象。指令尚未发送', 400);
      const current = getSnapshot();
      const canStop = isPureDexReduction(operation, input);
      if (current.storage !== 'ready' && !canStop) throw new ApiError('会话存储暂不可用，请先核对待查请求。指令尚未发送', 409);
      const target = targetOf(operation, input).slice(0, 300);
      const existing = current.items.find(item => item.operation === operation && item.target === target);
      if (existing) throw new ApiError(`已有待核对请求 ${existing.requestId}，请先查询原编号`, 409);
      // Plain HTTP does not expose SubtleCrypto.
      const digest = sha256(new TextEncoder().encode(canonicalJson(input)));
      const fingerprint = encodeBase64(digest).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
      const requestId = formatDexCommandId(operation, canStop ? 'stop' : 'write', makeNonce(), fingerprint);
      const pending = { operation, target, requestId };
      const submission = { ...pending, input };
      const sending = { ...pending, sending: true };
      if (current.storage === 'ready') {
        try { save([...current.items, sending]); return submission; }
        catch { if (!canStop) throw new ApiError('无法保存交易请求编号。指令尚未发送', 409); }
      }
      // A pure stop can still use the authenticated numbered path. Keep its id until this page closes.
      publish({ storage: current.storage === 'invalid' ? 'invalid' : 'unavailable', items: [...current.items, { ...sending, transient: true }] });
      return submission;
    },
    sent(requestId: string) {
      const current = getSnapshot();
      if (current.items.some(item => item.requestId === requestId && item.sending)) {
        publish({ ...current, items: current.items.map(item => item.requestId === requestId ? { ...item, sending: false } : item) });
      }
    },
    clear(requestId: string): boolean {
      const current = getSnapshot();
      const entry = current.items.find(item => item.requestId === requestId);
      if (!entry) return false;
      const items = current.items.filter(item => item.requestId !== requestId);
      if (entry.transient) { publish({ ...current, items }); return true; }
      try { save(items); return true; } catch { return false; }
    },
    resetInvalid(): void {
      const current = getSnapshot();
      if (current.storage === 'invalid') {
        try { save(current.items.filter(item => item.transient)); }
        catch { publish({ ...current, storage: 'unavailable' }); }
      }
    },
  };
}

export const dexPendingCommands = createPendingDexCommands(() => loginStorage(sessionStorage));

export function dexCommandStatusUrl({ operation, requestId }: PendingDexCommand): string {
  return `${TRADE_REQUEST_STATUS_PATH}?${new URLSearchParams({ domain: 'dex', operation, requestId })}`;
}

export const DEX_LONG_RECONCILE_COMMAND_TIMEOUT_MS = 40_000;

export async function submitDexCommand(
  operation: DexOperation,
  body: object,
  timeoutMs?: number,
  pending = dexPendingCommands,
): Promise<Accepted> {
  const effectiveTimeoutMs = timeoutMs ?? (
    operation === 'maker-close' || operation === 'order-bench-reconcile'
      ? DEX_LONG_RECONCILE_COMMAND_TIMEOUT_MS
      : undefined
  );
  const { requestId, input } = pending.begin(operation, body);
  try {
    const result = await api<unknown>(`${VARLIGHTER_BASE}/${DEX_COMMAND_PATH}${operation}`, { body: { requestId, input }, timeoutMs: effectiveTimeoutMs });
    if (!isDexTradeStatus(result, operation, requestId) || result.state !== 'accepted') throw new Error('待核对 DEX 原请求');
    pending.clear(requestId);
    return result;
  } catch (error) {
    if (isPreDispatchAuthRejection(error)) {
      pending.clear(requestId);
      throw error;
    }
    if (error instanceof ApiError) {
      const evidence = error.body as { rejectedRequestId?: unknown; notSentRequestId?: unknown } | null;
      if (evidence?.rejectedRequestId === requestId) {
        pending.clear(requestId);
        throw error;
      }
      if (evidence?.notSentRequestId === requestId) throw new Error(`本次转发未派发，保留原编号 ${requestId} 供核对`);
    }
    throw new Error(`未取得 DEX 受理确认，请查询原编号 ${requestId}`);
  } finally {
    pending.sent(requestId);
  }
}

/** The normal click path keeps the existing domain view the server returned with the receipt. */
export async function dexCommand<T = unknown>(operation: DexOperation, input: object, timeoutMs?: number): Promise<T> {
  const { receipt, result } = await submitDexCommand(operation, input, timeoutMs);
  if (result.state !== 'available') throw new ApiError(`已受理，请刷新核对业务状态 ${receipt.reference.id}`, 409);
  return result.value as T;
}
