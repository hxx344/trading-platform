// 外部与链上套利只读观察地址表单校验、同步载荷构造与状态文案（无 DOM 依赖，可供单测复用）。
import {
  EXTERNAL_ARB_LOOKBACK_OPTIONS,
  EXTERNAL_ARB_SCOPES,
  isExternalArbLookbackDays,
  isExternalArbScope,
  normalizeEvmAddress,
  type DiscoveredSourceView,
  type ExternalArbLookbackDays,
  type ExternalArbRange,
  type ExternalArbScope,
  type ExternalArbStrategy,
  type SyncStreamStatus,
} from '../../../src/service/analytics/external-arb/types.ts';

export { EXTERNAL_ARB_LOOKBACK_OPTIONS, EXTERNAL_ARB_SCOPES };

export const DEFAULT_EXTERNAL_ARB_LOOKBACK_DAYS: ExternalArbLookbackDays = 180;
export const DEFAULT_WATCH_WALLET_SCOPES: readonly ExternalArbScope[] = ['evm', 'hyperliquid', 'lighter'];

export const LOOKBACK_LABELS: Record<ExternalArbLookbackDays, string> = {
  30: '近 30 天',
  90: '近 90 天',
  180: '近 180 天',
  365: '近 365 天',
};

export function externalArbWindow(raw: string): { range: ExternalArbRange; lookbackDays: ExternalArbLookbackDays } {
  if (raw === 'all') return { range: 'all', lookbackDays: 365 };
  if (raw === '7') return { range: '7d', lookbackDays: 30 };
  const lookbackDays = parseLookbackDays(raw);
  return { range: `${lookbackDays}d`, lookbackDays };
}

export const SCOPE_LABELS: Record<ExternalArbScope, string> = {
  evm: '以太坊主网 LP / DeFi',
  hyperliquid: 'Hyperliquid 合约',
  lighter: 'Lighter RH 的 ANT 流水及两网快照',
};

export const SCOPE_SHORT_LABELS: Record<ExternalArbScope, string> = {
  evm: 'ETH',
  hyperliquid: 'HL',
  lighter: 'Lighter',
};

export const DISCOVERED_KIND_LABELS: Record<DiscoveredSourceView['kind'], string> = {
  'asset-evm': '资产账本 EVM',
  'asset-hyperliquid': '资产账本 HL',
  'asset-lighter': '资产账本 Lighter RH',
  'asset-binance': '资产账本 Binance 只读',
  'config-hyperliquid': '运行配置 HL',
};

export const STREAM_STATUS_LABELS: Record<SyncStreamStatus, string> = {
  idle: '未同步',
  ok: '已同步',
  partial: '部分同步',
  error: '同步失败',
  permission_denied: '权限不足',
  rate_limited: '限流冷却',
};

export type StreamTone = 'complete' | 'partial' | 'unavailable' | 'danger';

export function streamStatusTone(status: SyncStreamStatus): StreamTone {
  if (status === 'ok') return 'complete';
  if (status === 'partial' || status === 'rate_limited') return 'partial';
  if (status === 'error' || status === 'permission_denied') return 'danger';
  return 'unavailable';
}

export interface WatchWalletDraft {
  address: string;
  label: string;
  scopes: readonly ExternalArbScope[];
}

export interface WatchWalletCreatePayload {
  address: string;
  label: string;
  scopes: ExternalArbScope[];
}

export type WatchWalletValidation =
  | { ok: true; payload: WatchWalletCreatePayload }
  | { ok: false; error: string };

export function validateWatchWalletDraft(draft: WatchWalletDraft): WatchWalletValidation {
  const normalized = normalizeEvmAddress(draft.address);
  if (!normalized) {
    return { ok: false, error: '请填写有效的 0x 开头 40 位十六进制非零 EVM 地址' };
  }
  const label = draft.label.trim();
  if (!label || label.length > 40) {
    return { ok: false, error: '备注名称须为 1–40 个字符' };
  }
  const scopes = [...new Set(draft.scopes.filter(isExternalArbScope))];
  if (scopes.length === 0) {
    return { ok: false, error: '请至少勾选一个同步范围（ETH / Hyperliquid / Lighter）' };
  }
  return {
    ok: true,
    payload: { address: normalized, label, scopes },
  };
}

export function toggleScopeSelection(
  current: readonly ExternalArbScope[],
  scope: ExternalArbScope,
): ExternalArbScope[] {
  const set = new Set(current.filter(isExternalArbScope));
  if (set.has(scope)) set.delete(scope);
  else set.add(scope);
  return EXTERNAL_ARB_SCOPES.filter(s => set.has(s));
}

export function buildTriggerSyncPayload(
  lookbackDays: ExternalArbLookbackDays,
  scope: 'all' | ExternalArbStrategy = 'all',
): { scope: 'all' | ExternalArbStrategy; lookbackDays: ExternalArbLookbackDays } {
  const days = isExternalArbLookbackDays(lookbackDays) ? lookbackDays : DEFAULT_EXTERNAL_ARB_LOOKBACK_DAYS;
  return { scope, lookbackDays: days };
}

export function buildToggleWalletPayload(id: string, enabled: boolean): { id: string; enabled: boolean } {
  return { id: id.trim(), enabled };
}

export function buildDeleteWalletPayload(id: string): { id: string } {
  return { id: id.trim() };
}

export function parseLookbackDays(raw: string): ExternalArbLookbackDays {
  const num = Number(raw);
  return isExternalArbLookbackDays(num) ? num : DEFAULT_EXTERNAL_ARB_LOOKBACK_DAYS;
}
