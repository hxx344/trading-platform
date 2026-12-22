// The EVM wallet scan of the asset ledger (docs/asset.md《EVM 钱包地址资产扫描》): the `evm-wallets` setting, the due
// check, the retry times after a failed read and the one summary row. The setting keeps the last four characters of an
// address or the key only; the full address and the key live sealed in `connections` ('evm-wallet:<id>' and 'zerion').
import type { Asset, Balance } from './types.ts';
import { EVM_SNAPSHOT_MAX_AGE_MS, sumKnownValues } from './asset-values.ts';
import { ZERION_ERRORS, zerionInvalidMessage, type ZerionErrorKind, type ZerionInvalidReason } from './sources/zerion.ts';

export const EVM_WALLETS_KEY = 'evm-wallets';
export const EVM_COOLDOWN_KEY = 'evm-wallets-cooldown';
export const ZERION_CONNECTION = 'zerion';
export const evmWalletConnection = (id: string) => 'evm-wallet:' + id;
export const EVM_WALLET_LIMIT = 10;
export const EVM_INTERVAL_MINUTES = 30;
export const EVM_INTERVAL_MS = EVM_INTERVAL_MINUTES * 60_000;
/** Minimum interval between manual reads of the same EVM wallet, guarding Zerion's daily quota from double clicks. */
export const EVM_MANUAL_COOLDOWN_MS = 10_000;
export const EVM_RATE_LIMIT_MAX_MS = 24 * 3_600_000;
const EVM_MONTH_LIMIT_MAX_MS = 31 * EVM_RATE_LIMIT_MAX_MS;
export const EVM_PORTFOLIO_INTERVAL_MS = 6 * 3_600_000;
/** Backoff after a short 429 (requests too close together, daily quota not spent) that the in-round retry did not clear. */
export const EVM_RATE_LIMIT_BACKOFF_MS = 5 * 60_000;
/** A short 429 is read again once in the same round when its Retry-After is at most this long. */
export const EVM_RATE_LIMIT_RETRY_MAX_MS = 30_000;
/** Pause between two Zerion requests of one round, and the time one round (or one add) may spend on Zerion. */
export const EVM_SPACING_MS = 2_000;
export const EVM_BUDGET_MS = 40_000;
/** A wallet Zerion was still preparing when it was added is read again this soon. */
export const EVM_PENDING_RETRY_MS = 60_000;
export const EVM_PROJECT = 'EVM 钱包';

/**
 * The `$CAP` the wallet has accrued in the Cap Pendle YT campaign (docs/cap-yt.md), not yet a token in the wallet so
 * Zerion cannot see it: the quantity, the CAP price it is valued at (null while none was ever known) and when it was read.
 */
export type EvmCapReward = { quantity: number; price: number | null; at: string };
export type EvmWalletState = {
  id: string; name: string; label: string; value: number | null; details: Balance[];
  updatedAt: string; lastSync: string | null; nextAttemptAt: string | null; error: string | null;
  capReward?: EvmCapReward | null;
  summaryOnly?: boolean;
};
/** One read of the Cap YT module: each wallet's accrued `$CAP` (null when unknown) and the CAP price. */
export type EvmCapRewardsRead = { wallets: { id: string; accruedCap: number | null }[]; priceUsd: number | null; at: number };
export const EVM_CAP_REWARD_ACCOUNT = 'Ethereum · Cap Pendle YT · 累计 $CAP 奖励';
export type EvmKeyState = { label: string | null; error: string | null; lastSync: string | null };
export type EvmWalletsState = { wallets: EvmWalletState[]; key: EvmKeyState };
export type EvmLimits = { rateLimitedUntil: number | null; limitedRounds?: number; portfolioUntil?: number };
export type EvmCooldownState = EvmLimits & { wallets: Record<string, number> };
export type EvmWalletView = Omit<EvmWalletState, 'details' | 'capReward'>;
export type EvmWalletsView = {
  key: { configured: boolean; label: string | null; error: string | null };
  wallets: EvmWalletView[]; limit: number; intervalMinutes: number;
  rateLimitedUntil?: string;
};

const record = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value);
const optionalText = (value: unknown): string | null => typeof value === 'string' ? value : null;
const LABEL = /^[\x21-\x7e]{1,4}$/;
const UUID = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;
const balance = (item: unknown): item is Balance => record(item) && typeof item.coin === 'string' && typeof item.account === 'string' &&
  [item.quantity, item.value, item.price].every(value => typeof value === 'number' && Number.isFinite(value));

export const emptyEvmWallets = (): EvmWalletsState => ({ wallets: [], key: { label: null, error: null, lastSync: null } });
export const emptyEvmCooldown = (): EvmCooldownState => ({ wallets: {}, rateLimitedUntil: null });

/** Saved manual-refresh cooldown & 429 window; a damaged setting reads as empty rather than blocking reads. */
export function readEvmCooldown(raw: string | undefined): EvmCooldownState {
  if (!raw) return emptyEvmCooldown();
  let parsed: unknown;
  try { parsed = JSON.parse(raw); } catch { return emptyEvmCooldown(); }
  if (!record(parsed)) return emptyEvmCooldown();
  const wallets: Record<string, number> = {};
  if (record(parsed.wallets)) {
    for (const [id, at] of Object.entries(parsed.wallets)) {
      if (UUID.test(id) && typeof at === 'number' && Number.isFinite(at) && at > 0) wallets[id] = at;
    }
  }
  const rateLimitedUntil = typeof parsed.rateLimitedUntil === 'number' && Number.isFinite(parsed.rateLimitedUntil) && parsed.rateLimitedUntil > 0
    ? parsed.rateLimitedUntil : null;
  const { limitedRounds, portfolioUntil } = parsed;
  return { wallets, rateLimitedUntil,
    ...(typeof limitedRounds === 'number' && Number.isInteger(limitedRounds) && limitedRounds > 0 ? { limitedRounds: Math.min(5, limitedRounds) } : {}),
    ...(typeof portfolioUntil === 'number' && Number.isFinite(portfolioUntil) && portfolioUntil > 0 ? { portfolioUntil } : {}),
  };
}

/** Remaining manual-refresh cooldown for one wallet (0 when ready or right after saving a new Zerion key). */
export function evmWalletCooldownRemainingMs(wallet: Pick<EvmWalletState, 'id' | 'lastSync' | 'nextAttemptAt'>, cooldown: EvmCooldownState, at: number): number {
  if (wallet.nextAttemptAt === null) return 0;
  const savedAttempt = cooldown.wallets[wallet.id] ?? 0;
  const syncedAt = wallet.lastSync ? Date.parse(wallet.lastSync) : NaN;
  const lastAttempt = Math.max(savedAttempt, Number.isFinite(syncedAt) ? syncedAt : 0);
  if (lastAttempt <= 0 || at < lastAttempt) return 0;
  return Math.max(0, EVM_MANUAL_COOLDOWN_MS - (at - lastAttempt));
}

/**
 * Remaining 429 backoff (up to one month). Once `evm-wallets-cooldown` is persisted, its `rateLimitedUntil` is the
 * single source of truth; `fallbackToWallets` only inspects legacy wallet errors before that setting ever existed.
 */
export function evmRateLimitRemainingMs(state: EvmWalletsState, cooldown: EvmCooldownState, at: number, fallbackToWallets = false): number {
  let until = cooldown.rateLimitedUntil ?? 0;
  if (fallbackToWallets) {
    for (const wallet of state.wallets) {
      if (!Object.values(limitErrors).some(error => error === wallet.error) || wallet.nextAttemptAt === null) continue;
      const next = Date.parse(wallet.nextAttemptAt);
      if (Number.isFinite(next) && next > until) until = next;
    }
  }
  return until > at ? Math.min(EVM_MONTH_LIMIT_MAX_MS, until - at) : 0;
}

export function evmCooldownMessage(single: boolean, remainingMs: number): string {
  const seconds = Math.max(1, Math.ceil(remainingMs / 1000));
  return single ? `该地址刚刚更新过，请 ${seconds} 秒后再试` : `EVM 钱包刚刚更新过，请 ${seconds} 秒后再试`;
}

export function evmRateLimitMessage(remainingMs: number): string {
  const minutes = Math.max(1, Math.ceil(remainingMs / 60_000));
  return `Zerion 当前处于限流退避期，请约 ${minutes} 分钟后或更换 API Key 后再试`;
}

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
      capReward: readCapReward(item.capReward),
      ...(item.summaryOnly === true ? { summaryOnly: true } : {}),
    });
  }
  return {
    wallets: wallets.slice(0, EVM_WALLET_LIMIT),
    key: { label: typeof key.label === 'string' && LABEL.test(key.label) ? key.label : null, error: optionalText(key.error), lastSync: optionalText(key.lastSync) },
  };
}

export function evmWalletsView(state: EvmWalletsState, connections: readonly string[], rawCooldown: string | undefined, at: number): EvmWalletsView {
  const configured = connections.includes(ZERION_CONNECTION);
  const wait = configured ? evmRateLimitRemainingMs(state, readEvmCooldown(rawCooldown), at, rawCooldown === undefined) : 0;
  const until = wait > 0 ? new Date(at + wait).toISOString() : null;
  return {
    key: { configured, label: state.key.label, error: configured ? state.key.error : null },
    ...(until ? { rateLimitedUntil: until } : {}),
    wallets: state.wallets.map(({ details: _details, capReward: _capReward, ...wallet }) =>
      until && evmWalletDue(wallet, at + wait) ? { ...wallet, nextAttemptAt: until } : wallet),
    limit: EVM_WALLET_LIMIT, intervalMinutes: EVM_INTERVAL_MINUTES,
  };
}

/** Whether a wallet may be read at `at`: never attempted, or its next attempt time has come (an unreadable time counts as due). */
export function evmWalletDue(wallet: Pick<EvmWalletState, 'nextAttemptAt'>, at: number): boolean {
  if (wallet.nextAttemptAt === null) return true;
  const next = Date.parse(wallet.nextAttemptAt);
  return !Number.isFinite(next) || next <= at;
}

function readCapReward(value: unknown): EvmCapReward | null {
  if (!record(value) || typeof value.quantity !== 'number' || !Number.isFinite(value.quantity) || value.quantity < 0) return null;
  const price = typeof value.price === 'number' && Number.isFinite(value.price) && value.price > 0 ? value.price : null;
  return { quantity: value.quantity, price, at: typeof value.at === 'string' ? value.at : '' };
}

const round = (value: number, digits: number) => Math.round(value * 10 ** digits) / 10 ** digits;
/** The reward's USD value, 0 while it has no price (listed with its quantity only, like Zerion's unpriced items). */
export const evmCapRewardValue = (reward: EvmCapReward | null | undefined) => reward && reward.price !== null ? round(reward.quantity * reward.price, 2) : 0;

/**
 * The wallet's reward after one Cap YT read: a wallet the read does not know keeps its old reward; a missing price keeps
 * the last known one. Returns the same object when nothing changed and the old read is recent (an unchanged reward is
 * still re-stamped every few minutes, so it does not look stale after the campaign stops accruing).
 */
export const EVM_CAP_REWARD_TOUCH_MS = 5 * 60_000;
export function nextEvmCapReward(wallet: Pick<EvmWalletState, 'id' | 'capReward'>, read: EvmCapRewardsRead): EvmCapReward | null {
  const old = wallet.capReward ?? null;
  const accrued = read.wallets.find(item => item.id === wallet.id)?.accruedCap;
  if (typeof accrued !== 'number' || !Number.isFinite(accrued) || accrued < 0) return old;
  const quantity = round(accrued, 4);
  if (quantity === 0 && !old) return null;
  const price = read.priceUsd !== null && Number.isFinite(read.priceUsd) && read.priceUsd > 0 ? read.priceUsd : old?.price ?? null;
  if (old && old.quantity === quantity && old.price === price && read.at - Date.parse(old.at) < EVM_CAP_REWARD_TOUCH_MS) return old;
  return { quantity, price, at: new Date(read.at).toISOString() };
}

/** The wallet's value with its accrued `$CAP`; null while Zerion never valued it. */
const walletTotal = (wallet: EvmWalletState) => wallet.value === null ? null : round(wallet.value + evmCapRewardValue(wallet.capReward), 2);
/** A held reward not refreshed within the EVM freshness window (the Cap YT module off, its Cap reads failing, or the wallet unknown to it). */
export const EVM_CAP_REWARD_STALE = 'Cap YT 累计 $CAP 未更新 · 保留旧值';
const capRewardStale = (wallet: EvmWalletState, at: number) => {
  const reward = wallet.capReward;
  if (!reward || reward.quantity === 0) return false;
  const read = Date.parse(reward.at);
  return !Number.isFinite(read) || at - read > EVM_SNAPSHOT_MAX_AGE_MS;
};

const clamp = (value: number, min: number, max: number) => Math.min(max, Math.max(min, value));
const limitErrors = {
  'rate-limited': ZERION_ERRORS['rate-limited'], 'quota-exhausted': ZERION_ERRORS['quota-exhausted'],
  'month-exhausted': ZERION_ERRORS['month-exhausted'], 'ip-limited': ZERION_ERRORS['ip-limited'],
};
export const isEvmRateLimit = (kind: ZerionErrorKind) => Object.hasOwn(limitErrors, kind);
const PORTFOLIO_FAILURE_MESSAGES: ReadonlySet<string> = new Set([
  ZERION_ERRORS.rejected,
  ZERION_ERRORS.invalid,
  ...(['http_status', 'response_limit', 'json_parse', 'portfolio_shape', 'portfolio_reconcile'] satisfies ZerionInvalidReason[]).map(zerionInvalidMessage),
]);
/** Whether a saved wallet error can originate from a portfolio payload/rejection refusal (excludes positions-only errors). */
export const isEvmPortfolioFailure = (error: string | null): boolean =>
  error !== null && PORTFOLIO_FAILURE_MESSAGES.has(error);
/** How long after a failed read the wallet is read again (docs/asset.md《失败与并发》). */
export function evmRetryMs(failure: { kind: ZerionErrorKind; retryAfterMs: number | null }, previousRounds = 0): number {
  const backoff = Math.min(3_600_000, EVM_RATE_LIMIT_BACKOFF_MS * 2 ** previousRounds);
  switch (failure.kind) {
    case 'preparing': return clamp(failure.retryAfterMs ?? 60_000, 10_000, 5 * 60_000);
    case 'rate-limited': return Math.min(EVM_RATE_LIMIT_MAX_MS, Math.max(failure.retryAfterMs ?? 0, backoff));
    case 'month-exhausted': return clamp(failure.retryAfterMs ?? 3_600_000, EVM_INTERVAL_MS, EVM_MONTH_LIMIT_MAX_MS);
    case 'ip-limited':
    case 'quota-exhausted': return Math.min(EVM_RATE_LIMIT_MAX_MS, Math.max(failure.retryAfterMs ?? 0, EVM_INTERVAL_MS));
    case 'unauthorized':
    case 'rejected':
    case 'invalid': return EVM_INTERVAL_MS;
    default: return 5 * 60_000;
  }
}

/** The wait before re-reading a wallet after a short 429 in the same round (2–30 s), or null when Zerion asks for longer. */
export const evmRateLimitRetryWaitMs = (retryAfterMs: number | null): number | null =>
  retryAfterMs !== null && retryAfterMs > EVM_RATE_LIMIT_RETRY_MAX_MS ? null : clamp(retryAfterMs ?? 3_000, 2_000, EVM_RATE_LIMIT_RETRY_MAX_MS);

/** Zerion's wait before re-reading a wallet it is still preparing, while an add waits for it: 1–12 s. */
export const evmPreparingWaitMs = (retryAfterMs: number | null) => clamp(retryAfterMs ?? 5_000, 1_000, 12_000);

/**
 * The one ledger row of all wallets, or null once none is left. Its value is null while any wallet has never been
 * valued; the time is that of the oldest valued wallet.
 */
export function aggregateEvmWallets(state: EvmWalletsState, keyConfigured: boolean, existing: Asset | undefined, allocate: () => { id: string; cell: string }, nowIso: string): Asset | null {
  const { wallets } = state;
  if (!wallets.length) return null;
  const values = sumKnownValues(wallets.map(wallet => ({ value: walletTotal(wallet) }))), value = values.partial ? null : values.total;
  const errors = [
    ...(!keyConfigured ? ['Zerion API Key 已删除，已断开，保留旧值'] : state.key.error ? ['Zerion API Key：' + state.key.error] : []),
    ...wallets.filter(w => w.error || w.value === null).map(w => w.name + '：' + (w.error || '估值缺失')),
    ...wallets.filter(w => capRewardStale(w, Date.parse(nowIso))).map(w => w.name + '：' + EVM_CAP_REWARD_STALE),
  ];
  const updatedAt = wallets.reduce((oldest, wallet) => {
    const t = Date.parse(wallet.updatedAt), o = Date.parse(oldest);
    return Number.isFinite(t) && (!Number.isFinite(o) || t < o) ? wallet.updatedAt : oldest;
  }, nowIso);
  const summaryOnly = wallets.some(w => w.summaryOnly);
  const status = !keyConfigured ? '已断开 · 保留旧值'
    : values.partial ? '部分地址估值缺失'
      : errors.length ? '部分地址未更新 · 保留旧值'
        : `只读同步 · ${wallets.length} 个地址` + (summaryOnly ? ' · 含按链汇总' : '');
  const identity = existing ? { id: existing.id, cell: existing.cell } : allocate();
  return {
    id: identity.id, project: existing?.project ?? EVM_PROJECT, kind: existing?.kind ?? '资产',
    quantity: value, price: 1, value, cell: identity.cell, mode: 'evm-wallet', updatedAt, status,
    error: errors.join('；') || undefined,
    ...(summaryOnly ? { evmSummaryOnly: true } : {}),
    details: wallets.flatMap(wallet => [
      ...(wallet.capReward ? [{
        coin: 'CAP', account: EVM_CAP_REWARD_ACCOUNT, quantity: wallet.capReward.quantity,
        price: wallet.capReward.price ?? 0, value: evmCapRewardValue(wallet.capReward),
      }] : []),
      ...wallet.details,
    ].map(line => ({ ...line, account: `${wallet.name} / ${line.account}` }))),
  };
}
