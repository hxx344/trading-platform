// The EVM wallet scan of the asset ledger (docs/asset.md《EVM 钱包地址资产扫描》): the `evm-wallets` setting, the due
// check, the retry times after a failed read and the one summary row. The setting keeps the last four characters of an
// address or the key only; the full address and the key live sealed in `connections` ('evm-wallet:<id>' and 'zerion').
import type { Asset, Balance } from './types.ts';
import { sumKnownValues } from './asset-values.ts';
import type { ZerionErrorKind } from './sources/zerion.ts';

export const EVM_WALLETS_KEY = 'evm-wallets';
export const ZERION_CONNECTION = 'zerion';
export const evmWalletConnection = (id: string) => 'evm-wallet:' + id;
export const EVM_WALLET_LIMIT = 10;
export const EVM_INTERVAL_MINUTES = 30;
export const EVM_INTERVAL_MS = EVM_INTERVAL_MINUTES * 60_000;
/** Pause between two Zerion requests of one round, and the time one round (or one add) may spend on Zerion. */
export const EVM_SPACING_MS = 400;
export const EVM_BUDGET_MS = 40_000;
/** A wallet Zerion was still preparing when it was added is read again this soon. */
export const EVM_PENDING_RETRY_MS = 60_000;
export const EVM_PROJECT = 'EVM 钱包';

export type EvmWalletState = {
  id: string; name: string; label: string; value: number | null; details: Balance[];
  updatedAt: string; lastSync: string | null; nextAttemptAt: string | null; error: string | null;
};
export type EvmKeyState = { label: string | null; error: string | null; lastSync: string | null };
export type EvmWalletsState = { wallets: EvmWalletState[]; key: EvmKeyState };
export type EvmWalletView = Omit<EvmWalletState, 'details'>;
export type EvmWalletsView = {
  key: { configured: boolean; label: string | null; error: string | null };
  wallets: EvmWalletView[]; limit: number; intervalMinutes: number;
};

const record = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value);
const optionalText = (value: unknown): string | null => typeof value === 'string' ? value : null;
const LABEL = /^[\x21-\x7e]{1,4}$/;
const UUID = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;
const balance = (item: unknown): item is Balance => record(item) && typeof item.coin === 'string' && typeof item.account === 'string' &&
  [item.quantity, item.value, item.price].every(value => typeof value === 'number' && Number.isFinite(value));

export const emptyEvmWallets = (): EvmWalletsState => ({ wallets: [], key: { label: null, error: null, lastSync: null } });

/** The saved state; a damaged setting or entry reads as absent rather than failing the ledger. */
export function readEvmWallets(raw: string | undefined): EvmWalletsState {
  if (!raw) return emptyEvmWallets();
  let parsed: unknown;
  try { parsed = JSON.parse(raw); } catch { return emptyEvmWallets(); }
  if (!record(parsed)) return emptyEvmWallets();
  const key = record(parsed.key) ? parsed.key : {};
  const wallets: EvmWalletState[] = [];
  for (const item of Array.isArray(parsed.wallets) ? parsed.wallets : []) {
    if (!record(item) || typeof item.id !== 'string' || !UUID.test(item.id) || wallets.some(w => w.id === item.id)) continue;
    if (typeof item.name !== 'string' || !item.name) continue;
    wallets.push({
      id: item.id, name: item.name.slice(0, 40),
      label: typeof item.label === 'string' && LABEL.test(item.label) ? item.label : '',
      value: typeof item.value === 'number' && Number.isFinite(item.value) ? item.value : null,
      details: Array.isArray(item.details) ? item.details.filter(balance) : [],
      updatedAt: typeof item.updatedAt === 'string' ? item.updatedAt : '',
      lastSync: optionalText(item.lastSync), nextAttemptAt: optionalText(item.nextAttemptAt), error: optionalText(item.error),
    });
  }
  return {
    wallets: wallets.slice(0, EVM_WALLET_LIMIT),
    key: { label: typeof key.label === 'string' && LABEL.test(key.label) ? key.label : null, error: optionalText(key.error), lastSync: optionalText(key.lastSync) },
  };
}

export function evmWalletsView(state: EvmWalletsState, connections: readonly string[]): EvmWalletsView {
  const configured = connections.includes(ZERION_CONNECTION);
  return {
    key: { configured, label: state.key.label, error: configured ? state.key.error : null },
    wallets: state.wallets.map(({ details: _details, ...wallet }) => wallet),
    limit: EVM_WALLET_LIMIT, intervalMinutes: EVM_INTERVAL_MINUTES,
  };
}

/** Whether a wallet may be read at `at`: never attempted, or its next attempt time has come (an unreadable time counts as due). */
export function evmWalletDue(wallet: Pick<EvmWalletState, 'nextAttemptAt'>, at: number): boolean {
  if (wallet.nextAttemptAt === null) return true;
  const next = Date.parse(wallet.nextAttemptAt);
  return !Number.isFinite(next) || next <= at;
}

const clamp = (value: number, min: number, max: number) => Math.min(max, Math.max(min, value));
/** How long after a failed read the wallet is read again (docs/asset.md《失败与并发》). */
export function evmRetryMs(failure: { kind: ZerionErrorKind; retryAfterMs: number | null }): number {
  switch (failure.kind) {
    case 'preparing': return clamp(failure.retryAfterMs ?? 60_000, 10_000, 5 * 60_000);
    case 'rate-limited': return Math.min(24 * 3_600_000, Math.max(failure.retryAfterMs ?? 0, EVM_INTERVAL_MS));
    case 'unauthorized':
    case 'rejected': return EVM_INTERVAL_MS;
    default: return 5 * 60_000;
  }
}

/** Zerion's wait before re-reading a wallet it is still preparing, while an add waits for it: 1–12 s. */
export const evmPreparingWaitMs = (retryAfterMs: number | null) => clamp(retryAfterMs ?? 5_000, 1_000, 12_000);

/**
 * The one ledger row of all wallets, or null once none is left. Its value is null while any wallet has never been
 * valued; the time is that of the oldest valued wallet.
 */
export function aggregateEvmWallets(state: EvmWalletsState, keyConfigured: boolean, existing: Asset | undefined, allocate: () => { id: string; cell: string }, nowIso: string): Asset | null {
  const { wallets } = state;
  if (!wallets.length) return null;
  const values = sumKnownValues(wallets), value = values.partial ? null : values.total;
  const errors = [
    ...(!keyConfigured ? ['Zerion API Key 已删除，已断开，保留旧值'] : state.key.error ? ['Zerion API Key：' + state.key.error] : []),
    ...wallets.filter(w => w.error || w.value === null).map(w => w.name + '：' + (w.error || '估值缺失')),
  ];
  const updatedAt = wallets.reduce((oldest, wallet) => {
    const t = Date.parse(wallet.updatedAt), o = Date.parse(oldest);
    return Number.isFinite(t) && (!Number.isFinite(o) || t < o) ? wallet.updatedAt : oldest;
  }, nowIso);
  const status = !keyConfigured ? '已断开 · 保留旧值'
    : values.partial ? '部分地址估值缺失'
      : errors.length ? '部分地址未更新 · 保留旧值'
        : `只读同步 · ${wallets.length} 个地址`;
  const identity = existing ? { id: existing.id, cell: existing.cell } : allocate();
  return {
    id: identity.id, project: existing?.project ?? EVM_PROJECT, kind: existing?.kind ?? '资产',
    quantity: value, price: 1, value, cell: identity.cell, mode: 'evm-wallet', updatedAt, status,
    error: errors.join('；') || undefined,
    details: wallets.flatMap(wallet => wallet.details.map(line => ({ ...line, account: `${wallet.name} / ${line.account}` }))),
  };
}
