// 零 ethers、零重型表单依赖的 Apyx 首屏轻量本地绑定存储与页签/状态常量模块。
import type { ApyxExecStatus } from '../../src/apyx/exec-types.ts';
import { findFlashLoopMarketById, type FlashLoopStatus } from '../../src/apyx/flash-loop-types.ts';
import { sameApyxAddress } from './apyx-address.ts';
import { isNonZeroEthAddress, isValidExpectedCodeHashInput } from './apyx-form-shared.ts';

export type ApyxTab = 'monitor' | 'trade' | 'wallet' | 'history' | 'flash-loop';

export const APYX_TABS: readonly { id: ApyxTab; label: string }[] = [
  { id: 'monitor', label: '行情监控' },
  { id: 'trade', label: 'CoW 执行与对冲' },
  { id: 'wallet', label: '热钱包与授权' },
  { id: 'history', label: '成交记录' },
  { id: 'flash-loop', label: 'apyUSD 循环贷' },
];

export const APYX_EXEC_BASE = '/api/apyx/exec';
export const APYX_FLASH_LOOP_BASE = '/api/apyx/flash-loop';
export const FLASH_LOOP_POLL_MS = 4_000;
export const FLASH_LOOP_BACKGROUND_POLL_MS = 20_000;

export function apyxHref(tab: ApyxTab): string {
  return tab === 'monitor' ? '#/apyx' : `#/apyx/${tab}`;
}

export const EXEC_STATUS_LABELS: Record<ApyxExecStatus, string> = {
  stopped: '已停止',
  running: '运行中',
  paused: '已暂停',
  halted: '熔断停机',
};

export const EXEC_STATUS_TONES: Record<ApyxExecStatus, 'muted' | 'ok' | 'warn' | 'err'> = {
  stopped: 'muted',
  running: 'ok',
  paused: 'warn',
  halted: 'err',
};

export const FLASH_LOOP_STATUS_LABELS: Record<FlashLoopStatus, string> = {
  stopped: '已停止',
  running: '运行中',
  paused: '已暂停',
  halted: '熔断停机',
};

export const FLASH_LOOP_STATUS_TONES: Record<FlashLoopStatus, 'muted' | 'ok' | 'warn' | 'err'> = {
  stopped: 'muted',
  running: 'ok',
  paused: 'warn',
  halted: 'err',
};

export function shortHex(hex: string | null | undefined, head = 8, tail = 6): string {
  if (!hex) return '—';
  return hex.length <= head + tail + 2 ? hex : `${hex.slice(0, head)}…${hex.slice(-tail)}`;
}

const BYTES32_HEX_RE = /^0x[0-9a-fA-F]{64}$/;
export function isValidBytes32Hex(value: unknown): value is string {
  return typeof value === 'string' && BYTES32_HEX_RE.test(value.trim());
}

export function isValidVaultDomainNameInput(raw: string): boolean {
  const trimmed = raw.trim();
  return trimmed.length >= 1 && trimmed.length <= 64 && !/[\x00-\x1f\x7f]/.test(trimmed);
}

export function isValidVaultDomainVersionInput(raw: string): boolean {
  const trimmed = raw.trim();
  return trimmed.length >= 1 && trimmed.length <= 32 && !/[\x00-\x1f\x7f]/.test(trimmed);
}

export function sameFlAddress(left: unknown, right: unknown): boolean {
  return typeof left === 'string' && isNonZeroEthAddress(left) && sameApyxAddress(left, right);
}

function loadPublicRecord<T>(key: string): T | null {
  try {
    return JSON.parse(localStorage.getItem(key) ?? 'null') as T | null;
  } catch {
    return null;
  }
}

// ---- CoW 金库公开身份本地存储 ----

export interface VaultBinding {
  vaultAddress: string;
  owner: string;
  operator: string;
  expectedCodeHash: string;
  domainName: string;
  domainVersion: string;
  vaultVersion?: 2 | 3;
}

export const VAULT_BINDING_STORAGE_KEY = 'tp:apyx:vault-binding:v2';

export function readVaultBinding(): VaultBinding | null {
  const saved = loadPublicRecord<VaultBinding>(VAULT_BINDING_STORAGE_KEY);
  if (
    !saved
    || typeof saved.owner !== 'string' || !isNonZeroEthAddress(saved.owner)
    || typeof saved.vaultAddress !== 'string' || !isNonZeroEthAddress(saved.vaultAddress)
    || typeof saved.operator !== 'string' || (saved.operator !== '' && !isNonZeroEthAddress(saved.operator))
    || typeof saved.expectedCodeHash !== 'string' || !isValidExpectedCodeHashInput(saved.expectedCodeHash)
    || typeof saved.domainName !== 'string' || !isValidVaultDomainNameInput(saved.domainName)
    || typeof saved.domainVersion !== 'string' || !isValidVaultDomainVersionInput(saved.domainVersion)
  ) {
    return null;
  }
  return {
    vaultAddress: saved.vaultAddress.trim(),
    owner: saved.owner.trim(),
    operator: saved.operator.trim(),
    expectedCodeHash: saved.expectedCodeHash.trim().toLowerCase(),
    domainName: saved.domainName.trim(),
    domainVersion: saved.domainVersion.trim(),
    ...(saved.vaultVersion === 2 || saved.vaultVersion === 3 ? { vaultVersion: saved.vaultVersion } : {}),
  };
}

export function saveVaultBinding(pin: VaultBinding): void {
  try {
    localStorage.setItem(VAULT_BINDING_STORAGE_KEY, JSON.stringify({
      vaultAddress: pin.vaultAddress.trim(),
      owner: pin.owner.trim(),
      operator: pin.operator.trim(),
      expectedCodeHash: pin.expectedCodeHash.trim().toLowerCase(),
      domainName: pin.domainName.trim(),
      domainVersion: pin.domainVersion.trim(),
      ...(pin.vaultVersion === 2 || pin.vaultVersion === 3 ? { vaultVersion: pin.vaultVersion } : {}),
    }));
  } catch { /* ignore */ }
}

export function clearVaultBinding(): void {
  try { localStorage.removeItem(VAULT_BINDING_STORAGE_KEY); } catch { /* ignore */ }
}

export function subscribeVaultBinding(onChange: (pin: VaultBinding | null) => void): () => void {
  const win = (globalThis as unknown as {
    window?: {
      addEventListener?: (type: string, listener: (e: { key?: string | null }) => void) => void;
      removeEventListener?: (type: string, listener: (e: { key?: string | null }) => void) => void;
    };
  }).window;
  if (!win || typeof win.addEventListener !== 'function' || typeof win.removeEventListener !== 'function') {
    return () => {};
  }
  const handler = (event: { key?: string | null }) => {
    if (event.key === null || event.key === undefined || event.key === VAULT_BINDING_STORAGE_KEY) {
      onChange(readVaultBinding());
    }
  };
  win.addEventListener('storage', handler);
  return () => {
    win.removeEventListener?.('storage', handler);
  };
}

// ---- 循环贷金库公开 5 元组身份本地存储 ----

export interface FlashLoopVaultBinding {
  vaultAddress: string;
  owner: string;
  operator: string;
  expectedCodeHash: string;
  marketId: string;
  adapterAddress?: string;
  adapterCodeHash?: string;
}

export const FLASH_LOOP_BINDING_STORAGE_KEY = 'tp:apyx:flash-loop-binding:v2';

export function hasPinnedPoolSwapAdapter(
  pin: FlashLoopVaultBinding | null | undefined,
): pin is FlashLoopVaultBinding & { adapterAddress: string; adapterCodeHash: string } {
  if (!pin || typeof pin.adapterAddress !== 'string' || typeof pin.adapterCodeHash !== 'string') return false;
  const addr = pin.adapterAddress.trim();
  const hash = pin.adapterCodeHash.trim().toLowerCase();
  if (!isNonZeroEthAddress(addr) || !isValidExpectedCodeHashInput(hash)) return false;
  if (sameFlAddress(addr, pin.vaultAddress) || sameFlAddress(addr, pin.owner)) return false;
  if (pin.operator && sameFlAddress(addr, pin.operator)) return false;
  return true;
}

export function readFlashLoopBinding(): FlashLoopVaultBinding | null {
  const saved = loadPublicRecord<FlashLoopVaultBinding>(FLASH_LOOP_BINDING_STORAGE_KEY);
  if (
    !saved
    || typeof saved.owner !== 'string' || !isNonZeroEthAddress(saved.owner)
    || typeof saved.vaultAddress !== 'string' || !isNonZeroEthAddress(saved.vaultAddress)
    || typeof saved.operator !== 'string' || (saved.operator !== '' && !isNonZeroEthAddress(saved.operator))
    || typeof saved.expectedCodeHash !== 'string' || !isValidExpectedCodeHashInput(saved.expectedCodeHash)
    || typeof saved.marketId !== 'string' || !isValidBytes32Hex(saved.marketId)
    || !findFlashLoopMarketById(saved.marketId)
  ) {
    return null;
  }
  const base: FlashLoopVaultBinding = {
    vaultAddress: saved.vaultAddress.trim(),
    owner: saved.owner.trim(),
    operator: saved.operator.trim(),
    expectedCodeHash: saved.expectedCodeHash.trim().toLowerCase(),
    marketId: saved.marketId.trim().toLowerCase(),
  };
  const candidate: FlashLoopVaultBinding = {
    ...base,
    ...(typeof saved.adapterAddress === 'string' && typeof saved.adapterCodeHash === 'string'
      ? {
        adapterAddress: saved.adapterAddress.trim(),
        adapterCodeHash: saved.adapterCodeHash.trim().toLowerCase(),
      }
      : {}),
  };
  return hasPinnedPoolSwapAdapter(candidate) ? candidate : base;
}

export function saveFlashLoopBinding(pin: FlashLoopVaultBinding): void {
  try {
    const adapterPinned = hasPinnedPoolSwapAdapter(pin);
    localStorage.setItem(FLASH_LOOP_BINDING_STORAGE_KEY, JSON.stringify({
      vaultAddress: pin.vaultAddress.trim(),
      owner: pin.owner.trim(),
      operator: pin.operator.trim(),
      expectedCodeHash: pin.expectedCodeHash.trim().toLowerCase(),
      marketId: pin.marketId.trim().toLowerCase(),
      ...(adapterPinned
        ? {
          adapterAddress: pin.adapterAddress.trim(),
          adapterCodeHash: pin.adapterCodeHash.trim().toLowerCase(),
        }
        : {}),
    }));
  } catch { /* ignore */ }
}

export function clearFlashLoopBinding(): void {
  try { localStorage.removeItem(FLASH_LOOP_BINDING_STORAGE_KEY); } catch { /* ignore */ }
}

export function subscribeFlashLoopBinding(onChange: (pin: FlashLoopVaultBinding | null) => void): () => void {
  const win = (globalThis as unknown as {
    window?: {
      addEventListener?: (type: string, listener: (e: { key?: string | null }) => void) => void;
      removeEventListener?: (type: string, listener: (e: { key?: string | null }) => void) => void;
    };
  }).window;
  if (!win || typeof win.addEventListener !== 'function' || typeof win.removeEventListener !== 'function') {
    return () => {};
  }
  const handler = (event: { key?: string | null }) => {
    if (event.key === null || event.key === undefined || event.key === FLASH_LOOP_BINDING_STORAGE_KEY) {
      onChange(readFlashLoopBinding());
    }
  };
  win.addEventListener('storage', handler);
  return () => {
    win.removeEventListener?.('storage', handler);
  };
}
