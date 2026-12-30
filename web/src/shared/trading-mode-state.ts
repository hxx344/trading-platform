// 交易模式界面状态与跨标签同步（零凭据存储）：
// - 仅用于同页即时更新顶栏/设置状态，以及借无语义随机版本号触发其他标签向服务端单次复核；
// - 绝不写入或缓存任何 Cookie、令牌或浏览器证明，所有授权仍由服务端独立判定。
export const TRADING_MODE_SYNC_KEY = 'tp:trading-mode-sync:v1';

export type TradingModeSyncEvent =
  | { readonly kind: 'issued'; readonly expiresAt: number; readonly revision: number }
  | { readonly kind: 'cleared'; readonly revision: number }
  | { readonly kind: 'remote'; readonly revision: number };

const listeners = new Set<(event: TradingModeSyncEvent) => void>();
let revision = 0;

function makeNonce(): string {
  const cryptoApi = (globalThis as { crypto?: { getRandomValues?: (arr: Uint32Array) => Uint32Array } }).crypto;
  if (cryptoApi?.getRandomValues) {
    return Array.from(cryptoApi.getRandomValues(new Uint32Array(3))).join('-');
  }
  return `${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

function broadcastCrossTab(): void {
  try {
    if (typeof globalThis !== 'undefined' && 'localStorage' in globalThis && globalThis.localStorage) {
      globalThis.localStorage.setItem(TRADING_MODE_SYNC_KEY, makeNonce());
    }
  } catch { /* 存储被禁时仅本页同步，不影响服务端授权 */ }
}

function emit(event: TradingModeSyncEvent): void {
  for (const listener of listeners) listener(event);
}

export function getTradingModeRevision(): number {
  return revision;
}

export function notifyTradingModeIssued(expiresAt: number): number {
  revision += 1;
  broadcastCrossTab();
  emit({ kind: 'issued', expiresAt, revision });
  return revision;
}

export function notifyTradingModeCleared(): number {
  revision += 1;
  broadcastCrossTab();
  emit({ kind: 'cleared', revision });
  return revision;
}

export function notifyTradingModeClearedIfUnchanged(expectedRevision: number): boolean {
  if (revision !== expectedRevision) return false;
  notifyTradingModeCleared();
  return true;
}

/** 退出响应可能晚于本页再次开启交易模式，只清理发起退出时对应的那一轮。 */
export function captureTradingModeExit(): () => void {
  const startRevision = revision;
  return () => {
    notifyTradingModeClearedIfUnchanged(startRevision);
  };
}

type StorageEventLike = { key?: string | null };
type WindowSyncTarget = {
  addEventListener?(type: 'storage', listener: (event: StorageEventLike) => void): void;
  removeEventListener?(type: 'storage', listener: (event: StorageEventLike) => void): void;
};

export function subscribeTradingModeSync(listener: (event: TradingModeSyncEvent) => void): () => void {
  listeners.add(listener);
  const onStorage = (event: StorageEventLike) => {
    if (event.key !== TRADING_MODE_SYNC_KEY) return;
    revision += 1;
    listener({ kind: 'remote', revision });
  };
  const win = (globalThis as { window?: WindowSyncTarget }).window;
  win?.addEventListener?.('storage', onStorage);
  return () => {
    listeners.delete(listener);
    win?.removeEventListener?.('storage', onStorage);
  };
}
