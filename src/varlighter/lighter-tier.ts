// Lighter 费率–延迟双轨档位（/api/v1/account、/api/v1/feeTiers、/api/v1/leaseOptions）与 litLease 租金缓冲识别器：
// - 区分 standard（0/0 bps @ 300ms 吃单减速带，40 tx/min，同 L1 最多 4 子号扩容至 160 tx/min）与 advanced_0..7 / litLease（顶档 0.28/1.96 bps @ 140ms，72,000 tx/min）；
// - 识别 litLease 零质押租借状态、到期时间、年化租金费率与现货 LIT 付息缓冲天数，缓冲低于安全阈值时发出醒目提醒；
// - 对比提醒「零质押 litLease 免除 LIT 跌价 Beta 风险」与「自质押 LIT 须配 1:1 永续空单对冲防 staking_pnl 回撤」；
// - 全部外部请求经可注入 FetchLike 带明确有界超时（不使用 AbortSignal.any，L206），子接口失败优雅降级，所有诊断严格脱敏不回显账户编号与地址（L207）。
import { LIGHTER_ENDPOINTS, readJson, type FetchLike } from './feeds.ts';
import { scrub } from './orders.ts';

/** Lighter 官方 LIT 质押与租赁池（account_type = 4）。 */
export const LIGHTER_LIT_STAKING_POOL_INDEX = 281_474_976_624_800;
export const DEFAULT_TIER_FETCH_TIMEOUT_MS = 5_000;
export const DEFAULT_LIT_BUFFER_MIN_LIT = 1_000;
export const DEFAULT_LIT_BUFFER_CRITICAL_LIT = 300;
export const DEFAULT_LIT_BUFFER_MIN_DAYS = 7;
export const DEFAULT_LIT_BUFFER_CRITICAL_DAYS = 3;
export const DEFAULT_LEASE_EXPIRY_WARN_MS = 72 * 3_600_000;

export type LighterTierVenue = 'lighter' | 'rh';
export type LighterTrack = 'standard' | 'plus' | 'advanced';
export type LighterTierUnlockSource = 'standard' | 'lit_lease' | 'self_staked' | 'tier_override';
export type LighterLeaseAlertTone = 'ok' | 'info' | 'warn' | 'bad';

export interface LighterFeeTierSpec {
  name: string;
  level: number;
  track: LighterTrack;
  makerFeeTicks: number;
  takerFeeTicks: number;
  twapFeeTicks: number;
  makerFeeBps: number;
  takerFeeBps: number;
  twapFeeBps: number;
  takerLatencyMs: number;
  sendTxRateLimit: number;
  maxSubAccounts: number;
  requiredLitStakes: number;
}

export interface LighterLeaseOption {
  durationDays: number;
  annualRatePct: number;
}

export interface LighterLeaseStatus {
  active: boolean;
  leasedLit: number;
  annualRatePct: number | null;
  durationDays: number | null;
  expiresAt: number | null;
  dailyCostLit: number | null;
  spotLitTotal: number;
  spotLitLocked: number;
  spotLitAvailable: number;
  estimatedBufferDays: number | null;
  bufferLow: boolean;
  bufferCritical: boolean;
  expiringSoon: boolean;
  expired: boolean;
}

export interface LighterTierAlert {
  code:
    | 'lit_lease_buffer_critical'
    | 'lit_lease_buffer_low'
    | 'lit_lease_expiring'
    | 'lit_lease_zero_beta'
    | 'self_stake_beta_unhedged'
    | 'self_stake_hedged'
    | 'standard_speed_bump';
  tone: LighterLeaseAlertTone;
  message: string;
}

export interface LighterAccountTierStatus {
  tierName: string;
  track: LighterTrack;
  unlockSource: LighterTierUnlockSource;
  makerFeeTicks: number;
  takerFeeTicks: number;
  makerFeeBps: number;
  takerFeeBps: number;
  twapFeeBps: number;
  takerLatencyMs: number;
  sendTxRateLimit: number;
  maxSubAccounts: number;
  shardCount: number;
  effectiveShardedTxPerMin: number;
  stakedLit: number;
  lighterShortLitQty: number;
  unhedgedStakedLit: number;
  zeroStakeBetaFree: boolean;
  lease: LighterLeaseStatus;
  alerts: LighterTierAlert[];
  degradedEndpoints: ('account' | 'feeTiers' | 'leaseOptions')[];
  degradedReason: string | null;
  evaluatedAt: number;
}

const makeTier = (
  name: string,
  level: number,
  track: LighterTrack,
  makerFeeTicks: number,
  takerFeeTicks: number,
  twapFeeTicks: number,
  takerLatencyMs: number,
  sendTxRateLimit: number,
  maxSubAccounts: number,
  requiredLitStakes: number,
): LighterFeeTierSpec => ({
  name,
  level,
  track,
  makerFeeTicks,
  takerFeeTicks,
  twapFeeTicks,
  makerFeeBps: makerFeeTicks / 100,
  takerFeeBps: takerFeeTicks / 100,
  twapFeeBps: twapFeeTicks / 100,
  takerLatencyMs,
  sendTxRateLimit,
  maxSubAccounts,
  requiredLitStakes,
});

/** 经实盘核验的 Lighter 费率–延迟双轨基线表（/api/v1/feeTiers 不可用时作优雅降级回退）。 */
export const DEFAULT_LIGHTER_FEE_TIERS: readonly LighterFeeTierSpec[] = [
  makeTier('standard', 1, 'standard', 0, 0, 100, 300, 40, 4, 0),
  makeTier('plus', 2, 'plus', 40, 100, 0, 300, 4_000, 16, 0),
  makeTier('advanced', 20, 'advanced', 40, 280, 0, 140, 4_000, 64, 0),
  makeTier('advanced_1', 20, 'advanced', 39, 273, 0, 140, 5_000, 64, 1_000),
  makeTier('advanced_2', 20, 'advanced', 38, 266, 0, 140, 6_000, 64, 3_000),
  makeTier('advanced_3', 20, 'advanced', 36, 252, 0, 140, 7_000, 64, 10_000),
  makeTier('advanced_4', 20, 'advanced', 34, 238, 0, 140, 8_000, 64, 30_000),
  makeTier('advanced_5', 20, 'advanced', 32, 224, 0, 140, 12_000, 64, 100_000),
  makeTier('advanced_6', 20, 'advanced', 30, 210, 0, 140, 24_000, 64, 300_000),
  makeTier('advanced_7', 20, 'advanced', 28, 196, 0, 140, 72_000, 64, 500_000),
];

/** 经实盘核验的 Lighter litLease 租期年化费率表（/api/v1/leaseOptions 不可用时作优雅降级回退）。 */
export const DEFAULT_LIGHTER_LEASE_OPTIONS: readonly LighterLeaseOption[] = [
  { durationDays: 360, annualRatePct: 10 },
  { durationDays: 180, annualRatePct: 12.5 },
  { durationDays: 90, annualRatePct: 15 },
  { durationDays: 30, annualRatePct: 18 },
  { durationDays: 7, annualRatePct: 22 },
  { durationDays: 1, annualRatePct: 25 },
];

const TIER_RESPONSE_LIMIT = 512 * 1024;
const ACCOUNT_RESPONSE_LIMIT = 2 * 1024 * 1024;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

function finiteOrNull(value: unknown): number | null {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

function nonNegativeOrNull(value: unknown): number | null {
  const n = finiteOrNull(value);
  return n !== null && n >= 0 ? n : null;
}

function normalizeTimestampMs(value: unknown): number | null {
  const n = finiteOrNull(value);
  if (n === null || n <= 0) return null;
  if (n < 1e12) return Math.round(n * 1_000);
  if (n >= 1e14) return Math.round(n / 1_000);
  return Math.round(n);
}

function classifyTrack(name: string, takerLatencyMs: number): LighterTrack {
  const lower = name.trim().toLowerCase();
  if (lower.startsWith('advanced') || (takerLatencyMs > 0 && takerLatencyMs <= 180)) return 'advanced';
  if (lower.startsWith('plus')) return 'plus';
  return 'standard';
}

export function parseLighterFeeTiers(raw: unknown): LighterFeeTierSpec[] {
  let list: unknown[] | null = null;
  if (Array.isArray(raw)) list = raw;
  else if (isRecord(raw)) {
    const candidate = raw.fee_tiers ?? raw.feeTiers ?? raw.tiers ?? raw.fee_tier_schedule;
    if (Array.isArray(candidate)) list = candidate;
  }
  if (!list || list.length === 0) throw new Error('Lighter feeTiers 应答格式无效');
  const parsed: LighterFeeTierSpec[] = [];
  for (const item of list) {
    if (!isRecord(item) || typeof item.name !== 'string' || !item.name.trim()) continue;
    const name = item.name.trim().slice(0, 32);
    const level = nonNegativeOrNull(item.level) ?? (name.startsWith('advanced') ? 20 : name === 'plus' ? 2 : 1);
    const makerTicks = nonNegativeOrNull(item.maker_fee_ticks ?? item.makerFeeTicks)
      ?? (nonNegativeOrNull(item.maker_fee_bps ?? item.makerFeeBps) !== null ? Math.round(nonNegativeOrNull(item.maker_fee_bps ?? item.makerFeeBps)! * 100) : null);
    const takerTicks = nonNegativeOrNull(item.taker_fee_ticks ?? item.takerFeeTicks)
      ?? (nonNegativeOrNull(item.taker_fee_bps ?? item.takerFeeBps) !== null ? Math.round(nonNegativeOrNull(item.taker_fee_bps ?? item.takerFeeBps)! * 100) : null);
    if (makerTicks === null || takerTicks === null) continue;
    const twapTicks = nonNegativeOrNull(item.twap_fee_ticks ?? item.twapFeeTicks) ?? (name === 'standard' ? 100 : 0);
    const latency = nonNegativeOrNull(item.taker_latency_ms ?? item.takerLatencyMs)
      ?? (name.startsWith('advanced') ? 140 : 300);
    const rateLimit = nonNegativeOrNull(item.send_tx_rate_limit ?? item.sendTxRateLimit)
      ?? (name === 'standard' ? 40 : 4_000);
    const maxSubs = nonNegativeOrNull(item.max_sub_accounts ?? item.maxSubAccounts)
      ?? (name === 'standard' ? 4 : name === 'plus' ? 16 : 64);
    const reqLit = nonNegativeOrNull(item.required_lit_stakes ?? item.requiredLitStakes) ?? 0;
    parsed.push(makeTier(
      name,
      Math.round(level),
      classifyTrack(name, latency),
      Math.round(makerTicks),
      Math.round(takerTicks),
      Math.round(twapTicks),
      Math.max(1, Math.round(latency)),
      Math.max(1, Math.round(rateLimit)),
      Math.max(1, Math.round(maxSubs)),
      reqLit,
    ));
  }
  if (parsed.length === 0) throw new Error('Lighter feeTiers 未包含有效档位');
  return parsed;
}

export function parseLighterLeaseOptions(raw: unknown): LighterLeaseOption[] {
  let list: unknown[] | null = null;
  if (Array.isArray(raw)) list = raw;
  else if (isRecord(raw)) {
    const candidate = raw.lease_options ?? raw.leaseOptions ?? raw.lit_lease_rates ?? raw.options ?? raw.rates;
    if (Array.isArray(candidate)) list = candidate;
  }
  if (!list || list.length === 0) throw new Error('Lighter leaseOptions 应答格式无效');
  const parsed: LighterLeaseOption[] = [];
  for (const item of list) {
    if (!isRecord(item)) continue;
    const days = nonNegativeOrNull(item.duration_days ?? item.durationDays ?? item.days);
    const rawRate = nonNegativeOrNull(item.annual_rate_pct ?? item.annualRatePct ?? item.apr_pct ?? item.annual_rate);
    if (days === null || days <= 0 || rawRate === null) continue;
    // 若接口返回小数年化（如 0.18 表示 18%），统一折算为百分比数值 18。
    const annualRatePct = rawRate > 0 && rawRate <= 1 ? rawRate * 100 : rawRate;
    parsed.push({ durationDays: Math.round(days), annualRatePct });
  }
  if (parsed.length === 0) throw new Error('Lighter leaseOptions 未包含有效租期费率');
  return parsed.sort((a, b) => b.durationDays - a.durationDays);
}

export interface LighterBufferThresholds {
  minSafeBufferLit?: number;
  criticalBufferLit?: number;
  minSafeBufferDays?: number;
  criticalBufferDays?: number;
  leaseExpiryWarnMs?: number;
}

export interface RecognizeLighterTierInput {
  accountRaw: unknown;
  accountIndex?: number;
  shardCount?: number;
  feeTiers?: readonly LighterFeeTierSpec[];
  leaseOptions?: readonly LighterLeaseOption[];
  now?: number;
  thresholds?: LighterBufferThresholds;
  degradedEndpoints?: readonly ('account' | 'feeTiers' | 'leaseOptions')[];
  degradedReason?: string | null;
}

function extractAccountRecord(raw: unknown, expectedAccountIndex?: number): Record<string, unknown> {
  if (!isRecord(raw)) throw new Error('Lighter 账户应答格式无效');
  if (Array.isArray(raw.accounts)) {
    if (raw.code !== undefined && raw.code !== 200) throw new Error('Lighter 账户应答状态无效');
    if (expectedAccountIndex !== undefined) {
      const hit = raw.accounts.find(a => isRecord(a) && finiteOrNull(a.account_index ?? a.index) === expectedAccountIndex);
      if (!hit || !isRecord(hit)) throw new Error('Lighter 账户应答与请求的账户不一致');
      return hit;
    }
    const first = raw.accounts[0];
    if (!isRecord(first)) throw new Error('Lighter 账户应答缺少账户记录');
    return first;
  }
  if (expectedAccountIndex !== undefined) {
    const idx = finiteOrNull(raw.account_index ?? raw.index);
    if (idx !== null && idx !== expectedAccountIndex) throw new Error('Lighter 账户应答与请求的账户不一致');
  }
  return raw;
}

function extractSpotLit(account: Record<string, unknown>): { total: number; locked: number; available: number } {
  let total = 0;
  let locked = 0;
  if (Array.isArray(account.assets)) {
    for (const item of account.assets as unknown[]) {
      if (!isRecord(item)) continue;
      const sym = typeof item.symbol === 'string' ? item.symbol.trim().toUpperCase() : '';
      if (sym !== 'LIT') continue;
      const b = nonNegativeOrNull(item.balance ?? item.total) ?? 0;
      const l = nonNegativeOrNull(item.locked_balance ?? item.locked ?? item.hold) ?? 0;
      total += b;
      locked += l;
    }
  }
  const directSpot = nonNegativeOrNull(account.spot_lit_balance ?? account.lit_balance);
  if (total === 0 && directSpot !== null) total = directSpot;
  return { total, locked, available: Math.max(0, total - locked) };
}

function extractStakedLit(account: Record<string, unknown>): number {
  const direct = nonNegativeOrNull(account.staked_lit ?? account.lit_staked ?? account.stakedLit);
  let fromShares = 0;
  if (Array.isArray(account.shares)) {
    for (const item of account.shares as unknown[]) {
      if (!isRecord(item)) continue;
      const poolIdx = finiteOrNull(item.public_pool_index ?? item.pool_index ?? item.account_index);
      const poolType = finiteOrNull(item.pool_type ?? item.account_type);
      const sym = typeof item.symbol === 'string' ? item.symbol.trim().toUpperCase() : '';
      const isLitStakingPool = poolIdx === LIGHTER_LIT_STAKING_POOL_INDEX || poolType === 4 || sym === 'LIT';
      if (!isLitStakingPool) continue;
      const amt = nonNegativeOrNull(item.principal_amount ?? item.staked_lit ?? item.shares_amount ?? item.amount) ?? 0;
      fromShares += amt;
    }
  }
  return Math.max(direct ?? 0, fromShares);
}

function extractLighterShortLitQty(account: Record<string, unknown>): number {
  if (!Array.isArray(account.positions)) return 0;
  let shortQty = 0;
  for (const item of account.positions as unknown[]) {
    if (!isRecord(item) || typeof item.symbol !== 'string') continue;
    if (item.symbol.trim().toUpperCase() !== 'LIT') continue;
    const rawPos = finiteOrNull(item.position ?? item.size ?? item.qty);
    if (rawPos === null || rawPos === 0) continue;
    const sign = finiteOrNull(item.sign);
    const signed = sign === -1 ? -Math.abs(rawPos) : sign === 1 ? Math.abs(rawPos) : rawPos;
    if (signed < 0) shortQty += Math.abs(signed);
  }
  return shortQty;
}

interface ExtractedLeaseMeta {
  explicitActive: boolean | null;
  tierName: string | null;
  leasedLit: number | null;
  annualRatePct: number | null;
  durationDays: number | null;
  expiresAt: number | null;
}

function extractLeaseMeta(account: Record<string, unknown>): ExtractedLeaseMeta {
  const rawLease = isRecord(account.lit_lease)
    ? account.lit_lease
    : isRecord(account.litLease)
      ? account.litLease
      : isRecord(account.lease)
        ? account.lease
        : isRecord(account.active_lease)
          ? account.active_lease
          : null;
  const source = rawLease ?? account;
  const explicitActive = rawLease
    ? (typeof rawLease.active === 'boolean' ? rawLease.active : typeof rawLease.is_active === 'boolean' ? rawLease.is_active : true)
    : (typeof account.lit_lease_active === 'boolean' ? account.lit_lease_active : null);
  const rawTier = (rawLease ? (rawLease.tier ?? rawLease.fee_tier ?? rawLease.target_tier ?? rawLease.tier_name) : account.lease_tier);
  const tierName = typeof rawTier === 'string' && rawTier.trim() ? rawTier.trim() : null;
  const leasedLit = nonNegativeOrNull(
    rawLease
      ? (rawLease.leased_lit ?? rawLease.leasedLit ?? rawLease.amount ?? rawLease.principal_amount ?? rawLease.lit_amount)
      : (account.leased_lit ?? account.leased_lit_amount),
  );
  const rawRate = nonNegativeOrNull(
    rawLease
      ? (rawLease.annual_rate_pct ?? rawLease.annualRatePct ?? rawLease.apr_pct ?? rawLease.rate)
      : account.lease_annual_rate_pct,
  );
  const annualRatePct = rawRate !== null ? (rawRate > 0 && rawRate <= 1 ? rawRate * 100 : rawRate) : null;
  const durationDays = nonNegativeOrNull(source.duration_days ?? source.durationDays ?? account.lease_duration_days);
  const expiresAt = normalizeTimestampMs(
    rawLease
      ? (rawLease.expires_at ?? rawLease.expiresAt ?? rawLease.expiry_timestamp ?? rawLease.end_timestamp)
      : (account.lease_expires_at ?? account.lease_expiry_timestamp),
  );
  return {
    explicitActive,
    tierName,
    leasedLit,
    annualRatePct,
    durationDays: durationDays !== null && durationDays > 0 ? Math.round(durationDays) : null,
    expiresAt,
  };
}

function matchTierByNameOrFees(
  account: Record<string, unknown>,
  leaseMeta: ExtractedLeaseMeta,
  stakedLit: number,
  tiers: readonly LighterFeeTierSpec[],
): LighterFeeTierSpec {
  const byName = new Map<string, LighterFeeTierSpec>();
  for (const t of tiers) byName.set(t.name.toLowerCase(), t);
  const fallbackStandard = byName.get('standard') ?? DEFAULT_LIGHTER_FEE_TIERS[0]!;

  const rawNameCandidates = [
    account.fee_tier,
    account.feeTier,
    account.tier_name,
    account.tierName,
    account.account_tier,
    account.tier,
    leaseMeta.explicitActive !== false ? leaseMeta.tierName : null,
  ];
  for (const candidate of rawNameCandidates) {
    if (typeof candidate === 'string' && candidate.trim()) {
      const normalized = candidate.trim().toLowerCase();
      const key = normalized === 'advanced_0' ? 'advanced' : normalized;
      const hit = byName.get(key);
      if (hit) return hit;
    }
  }

  const makerTicks = nonNegativeOrNull(account.maker_fee_ticks ?? account.makerFeeTicks ?? account.maker_fee);
  const takerTicks = nonNegativeOrNull(account.taker_fee_ticks ?? account.takerFeeTicks ?? account.taker_fee);
  if (makerTicks !== null || takerTicks !== null) {
    const exact = tiers.find(t =>
      (makerTicks === null || t.makerFeeTicks === Math.round(makerTicks))
      && (takerTicks === null || t.takerFeeTicks === Math.round(takerTicks)),
    );
    if (exact) return exact;
  }

  if (leaseMeta.explicitActive === true && leaseMeta.leasedLit !== null && leaseMeta.leasedLit > 0) {
    const totalEffectiveLit = stakedLit + leaseMeta.leasedLit;
    const unlocked = [...tiers]
      .filter(t => t.track === 'advanced' && t.requiredLitStakes <= totalEffectiveLit)
      .sort((a, b) => b.requiredLitStakes - a.requiredLitStakes || a.makerFeeTicks - b.makerFeeTicks);
    if (unlocked[0]) return unlocked[0];
  }

  if (stakedLit >= 1_000) {
    const stakedTier = [...tiers]
      .filter(t => t.track === 'advanced' && t.requiredLitStakes > 0 && t.requiredLitStakes <= stakedLit)
      .sort((a, b) => b.requiredLitStakes - a.requiredLitStakes)[0];
    if (stakedTier) return stakedTier;
  }

  return fallbackStandard;
}

function inferAnnualLeaseRate(
  leaseMeta: ExtractedLeaseMeta,
  leaseOptions: readonly LighterLeaseOption[],
): number | null {
  if (leaseMeta.annualRatePct !== null && leaseMeta.annualRatePct > 0) return leaseMeta.annualRatePct;
  if (leaseMeta.durationDays !== null && leaseOptions.length > 0) {
    let best = leaseOptions[0]!;
    let bestDiff = Math.abs(best.durationDays - leaseMeta.durationDays);
    for (const opt of leaseOptions) {
      const diff = Math.abs(opt.durationDays - leaseMeta.durationDays);
      if (diff < bestDiff) {
        best = opt;
        bestDiff = diff;
      }
    }
    return best.annualRatePct;
  }
  // 未回传租期时按 30 天标准租期（18% APR）保守估算日租金消耗，确保低缓冲及时提醒。
  const opt30 = leaseOptions.find(o => o.durationDays === 30) ?? leaseOptions[Math.floor(leaseOptions.length / 2)];
  return opt30 ? opt30.annualRatePct : 18;
}

export function recognizeLighterAccountTier(input: RecognizeLighterTierInput): LighterAccountTierStatus {
  const evaluatedAt = input.now ?? Date.now();
  const tiers = input.feeTiers && input.feeTiers.length > 0 ? input.feeTiers : DEFAULT_LIGHTER_FEE_TIERS;
  const leaseOptions = input.leaseOptions && input.leaseOptions.length > 0 ? input.leaseOptions : DEFAULT_LIGHTER_LEASE_OPTIONS;
  const minSafeLit = input.thresholds?.minSafeBufferLit ?? DEFAULT_LIT_BUFFER_MIN_LIT;
  const critLit = input.thresholds?.criticalBufferLit ?? DEFAULT_LIT_BUFFER_CRITICAL_LIT;
  const minSafeDays = input.thresholds?.minSafeBufferDays ?? DEFAULT_LIT_BUFFER_MIN_DAYS;
  const critDays = input.thresholds?.criticalBufferDays ?? DEFAULT_LIT_BUFFER_CRITICAL_DAYS;
  const expiryWarnMs = input.thresholds?.leaseExpiryWarnMs ?? DEFAULT_LEASE_EXPIRY_WARN_MS;

  const account = extractAccountRecord(input.accountRaw, input.accountIndex);
  const spotLit = extractSpotLit(account);
  const stakedLit = extractStakedLit(account);
  const lighterShortLitQty = extractLighterShortLitQty(account);
  const leaseMeta = extractLeaseMeta(account);
  const expired = leaseMeta.expiresAt !== null && leaseMeta.expiresAt <= evaluatedAt;
  const tier = matchTierByNameOrFees(account, expired ? { ...leaseMeta, explicitActive: false } : leaseMeta, stakedLit, tiers);

  const rawShards = input.shardCount !== undefined && Number.isSafeInteger(input.shardCount) && input.shardCount >= 1
    ? input.shardCount
    : 1;
  const shardCount = Math.min(rawShards, tier.maxSubAccounts);
  const effectiveShardedTxPerMin = shardCount * tier.sendTxRateLimit;

  let unlockSource: LighterTierUnlockSource;
  const leaseImpliedByTierGap = tier.track === 'advanced' && tier.requiredLitStakes > 0 && stakedLit < tier.requiredLitStakes;
  if (!expired && (leaseMeta.explicitActive === true || (leaseMeta.explicitActive !== false && leaseImpliedByTierGap))) {
    unlockSource = 'lit_lease';
  } else if (tier.track === 'advanced' && stakedLit > 0 && stakedLit >= tier.requiredLitStakes) {
    unlockSource = 'self_staked';
  } else if (tier.track === 'standard') {
    unlockSource = 'standard';
  } else {
    unlockSource = stakedLit > 0 ? 'self_staked' : 'tier_override';
  }

  const leaseActive = unlockSource === 'lit_lease';
  const leasedLit = leaseActive
    ? (leaseMeta.leasedLit !== null && leaseMeta.leasedLit > 0
        ? leaseMeta.leasedLit
        : Math.max(0, tier.requiredLitStakes - stakedLit))
    : 0;
  const annualRatePct = leaseActive ? inferAnnualLeaseRate(leaseMeta, leaseOptions) : leaseMeta.annualRatePct;
  const dailyCostLit = leaseActive && leasedLit > 0 && annualRatePct !== null && annualRatePct > 0
    ? (leasedLit * (annualRatePct / 100)) / 365
    : null;
  const estimatedBufferDays = leaseActive && dailyCostLit !== null && dailyCostLit > 0
    ? spotLit.available / dailyCostLit
    : null;
  const bufferCritical = leaseActive && (
    spotLit.available < critLit
    || (estimatedBufferDays !== null && estimatedBufferDays < critDays)
  );
  const bufferLow = leaseActive && (
    bufferCritical
    || spotLit.available < minSafeLit
    || (estimatedBufferDays !== null && estimatedBufferDays < minSafeDays)
  );
  const expiringSoon = leaseActive && leaseMeta.expiresAt !== null && !expired && (leaseMeta.expiresAt - evaluatedAt <= expiryWarnMs);

  const unhedgedStakedLit = Math.max(0, stakedLit - lighterShortLitQty);
  const zeroStakeBetaFree = stakedLit === 0;
  const alerts: LighterTierAlert[] = [];

  if (leaseActive) {
    if (bufferCritical) {
      const daysNote = estimatedBufferDays !== null ? `（约够 ${estimatedBufferDays.toFixed(1)} 天）` : '';
      alerts.push({
        code: 'lit_lease_buffer_critical',
        tone: 'bad',
        message: `litLease 现货 LIT 付息缓冲告急：当前可用 ${spotLit.available.toFixed(2)} LIT${daysNote}，低于紧急阈值（${critLit} LIT / ${critDays} 天），欠息将跌回 standard 300ms 吃单减速带！`,
      });
    } else if (bufferLow) {
      const daysNote = estimatedBufferDays !== null ? `（约够 ${estimatedBufferDays.toFixed(1)} 天）` : '';
      alerts.push({
        code: 'lit_lease_buffer_low',
        tone: 'warn',
        message: `litLease 现货 LIT 付息缓冲偏低：当前可用 ${spotLit.available.toFixed(2)} LIT${daysNote}，建议补足至 >= ${minSafeLit} LIT（>= ${minSafeDays} 天租金安全垫）。`,
      });
    }
    if (expiringSoon && leaseMeta.expiresAt !== null) {
      const hoursLeft = Math.max(0, (leaseMeta.expiresAt - evaluatedAt) / 3_600_000);
      alerts.push({
        code: 'lit_lease_expiring',
        tone: 'warn',
        message: `litLease 租期将于 ${hoursLeft.toFixed(1)} 小时后到期，请提前确认续租与 LIT 现货余额。`,
      });
    }
    if (zeroStakeBetaFree) {
      alerts.push({
        code: 'lit_lease_zero_beta',
        tone: 'ok',
        message: '零质押 litLease 模式：无需持有大额 LIT 质押份额，免除 LIT 跌价 staking_pnl Beta 风险（区别于自质押须配 1:1 永续空单对冲）。',
      });
    }
  } else if (expired && leaseMeta.expiresAt !== null) {
    alerts.push({
      code: 'lit_lease_expiring',
      tone: 'bad',
      message: 'litLease 租借已过期，账户已退回基础档位；如需维持 140ms 低延迟与双 Maker 费率请重新续租。',
    });
  }

  if (stakedLit > 0) {
    if (unhedgedStakedLit > 1e-6) {
      alerts.push({
        code: 'self_stake_beta_unhedged',
        tone: 'warn',
        message: `自质押 ${stakedLit.toFixed(0)} LIT 存在币价下跌 staking_pnl Beta 风险（本户仅检测到 ${lighterShortLitQty.toFixed(0)} LIT 空单）；须在 Hyperliquid 或 Lighter 保持 1:1 永续空单对冲，或改用零质押 litLease。`,
      });
    } else {
      alerts.push({
        code: 'self_stake_hedged',
        tone: 'ok',
        message: `自质押 ${stakedLit.toFixed(0)} LIT 已配对本户永续空单对冲，锁定代币价格 Delta。`,
      });
    }
  }

  if (tier.track === 'standard') {
    alerts.push({
      code: 'standard_speed_bump',
      tone: 'info',
      message: `当前处于 standard 零费率轨（0/0 bps，300ms 吃单减速带）；当前分片吞吐 ${shardCount} × ${tier.sendTxRateLimit} = ${effectiveShardedTxPerMin} tx/min（同 L1 最多 4 子号扩容至 160 tx/min）。`,
    });
  }

  return {
    tierName: tier.name,
    track: tier.track,
    unlockSource,
    makerFeeTicks: tier.makerFeeTicks,
    takerFeeTicks: tier.takerFeeTicks,
    makerFeeBps: tier.makerFeeBps,
    takerFeeBps: tier.takerFeeBps,
    twapFeeBps: tier.twapFeeBps,
    takerLatencyMs: tier.takerLatencyMs,
    sendTxRateLimit: tier.sendTxRateLimit,
    maxSubAccounts: tier.maxSubAccounts,
    shardCount,
    effectiveShardedTxPerMin,
    stakedLit,
    lighterShortLitQty,
    unhedgedStakedLit,
    zeroStakeBetaFree,
    lease: {
      active: leaseActive,
      leasedLit,
      annualRatePct,
      durationDays: leaseMeta.durationDays,
      expiresAt: leaseMeta.expiresAt,
      dailyCostLit,
      spotLitTotal: spotLit.total,
      spotLitLocked: spotLit.locked,
      spotLitAvailable: spotLit.available,
      estimatedBufferDays,
      bufferLow,
      bufferCritical,
      expiringSoon,
      expired,
    },
    alerts,
    degradedEndpoints: [...(input.degradedEndpoints ?? [])],
    degradedReason: input.degradedReason ?? null,
    evaluatedAt,
  };
}

/** 组合外层取消信号与单次请求有界超时（不使用 AbortSignal.any，遵守 L206）。 */
function boundedSignal(parent: AbortSignal | undefined, timeoutMs: number): { signal: AbortSignal; cleanup: () => void } {
  const controller = new AbortController();
  const boundedMs = Math.min(15_000, Math.max(100, Math.floor(timeoutMs)));
  const onParentAbort = () => controller.abort(parent?.reason ?? new Error('请求已中止'));
  if (parent) {
    if (parent.aborted) {
      controller.abort(parent.reason ?? new Error('请求已中止'));
      return { signal: controller.signal, cleanup: () => {} };
    }
    parent.addEventListener('abort', onParentAbort, { once: true });
  }
  const timer = setTimeout(() => controller.abort(new Error(`请求超时（${boundedMs}ms）`)), boundedMs);
  (timer as { unref?: () => void }).unref?.();
  return {
    signal: controller.signal,
    cleanup: () => {
      clearTimeout(timer);
      if (parent) parent.removeEventListener('abort', onParentAbort);
    },
  };
}

async function fetchJsonBounded(
  fetchImpl: FetchLike,
  url: string,
  parentSignal: AbortSignal | undefined,
  timeoutMs: number,
  maxBytes: number,
): Promise<unknown> {
  const { signal, cleanup } = boundedSignal(parentSignal, timeoutMs);
  try {
    return await readJson(fetchImpl, url, signal, maxBytes, {});
  } finally {
    cleanup();
  }
}

export interface FetchLighterTierOptions {
  fetchImpl: FetchLike;
  venue: LighterTierVenue;
  accountIndex: number;
  shardCount?: number;
  /** 若调用方已拉取 /api/v1/account 应答可直接传入，避免重复请求。 */
  accountRaw?: unknown;
  signal?: AbortSignal;
  timeoutMs?: number;
  now?: () => number;
  thresholds?: LighterBufferThresholds;
}

/**
 * 从 Lighter `/api/v1/account`、`/api/v1/feeTiers`、`/api/v1/leaseOptions` 有界并发拉取并识别账户档位与 litLease 状态：
 * - 任一辅助接口（feeTiers / leaseOptions）超时或报错时自动回退内置核验基线并记录 degradedEndpoints；
 * - 若未预传 accountRaw 且 `/account` 本身失败，也优雅返回 standard 降级快照并标注 degradedEndpoints: ['account']，不抛出未捕获异常。
 */
export async function fetchLighterAccountTierStatus(options: FetchLighterTierOptions): Promise<LighterAccountTierStatus> {
  const rest = LIGHTER_ENDPOINTS[options.venue].rest;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIER_FETCH_TIMEOUT_MS;
  const nowVal = (options.now ?? Date.now)();

  const accountTask = options.accountRaw !== undefined
    ? Promise.resolve(options.accountRaw)
    : fetchJsonBounded(fetchImplOrThrow(options.fetchImpl), `${rest}/account?by=index&value=${options.accountIndex}`, options.signal, timeoutMs, ACCOUNT_RESPONSE_LIMIT);
  const feeTiersTask = fetchJsonBounded(fetchImplOrThrow(options.fetchImpl), `${rest}/feeTiers`, options.signal, timeoutMs, TIER_RESPONSE_LIMIT)
    .then(parseLighterFeeTiers);
  const leaseOptionsTask = fetchJsonBounded(fetchImplOrThrow(options.fetchImpl), `${rest}/leaseOptions`, options.signal, timeoutMs, TIER_RESPONSE_LIMIT)
    .then(parseLighterLeaseOptions);

  const [accRes, tiersRes, leaseRes] = await Promise.allSettled([accountTask, feeTiersTask, leaseOptionsTask]);

  const degraded: ('account' | 'feeTiers' | 'leaseOptions')[] = [];
  const reasons: string[] = [];

  let feeTiers: readonly LighterFeeTierSpec[] = DEFAULT_LIGHTER_FEE_TIERS;
  if (tiersRes.status === 'fulfilled') feeTiers = tiersRes.value;
  else {
    degraded.push('feeTiers');
    reasons.push(`feeTiers 降级（${cleanReason(tiersRes.reason)}）`);
  }

  let leaseOptions: readonly LighterLeaseOption[] = DEFAULT_LIGHTER_LEASE_OPTIONS;
  if (leaseRes.status === 'fulfilled') leaseOptions = leaseRes.value;
  else {
    degraded.push('leaseOptions');
    reasons.push(`leaseOptions 降级（${cleanReason(leaseRes.reason)}）`);
  }

  if (accRes.status === 'fulfilled') {
    try {
      return recognizeLighterAccountTier({
        accountRaw: accRes.value,
        accountIndex: options.accountIndex,
        ...(options.shardCount !== undefined ? { shardCount: options.shardCount } : {}),
        feeTiers,
        leaseOptions,
        now: nowVal,
        ...(options.thresholds ? { thresholds: options.thresholds } : {}),
        degradedEndpoints: degraded,
        degradedReason: reasons.length > 0 ? reasons.join('；') : null,
      });
    } catch (error) {
      degraded.unshift('account');
      reasons.unshift(`account 解析降级（${cleanReason(error)}）`);
    }
  } else {
    degraded.unshift('account');
    reasons.unshift(`account 读取降级（${cleanReason(accRes.reason)}）`);
  }

  return recognizeLighterAccountTier({
    accountRaw: { account_index: options.accountIndex, fee_tier: 'standard', assets: [], shares: [], positions: [] },
    accountIndex: options.accountIndex,
    ...(options.shardCount !== undefined ? { shardCount: options.shardCount } : {}),
    feeTiers,
    leaseOptions,
    now: nowVal,
    ...(options.thresholds ? { thresholds: options.thresholds } : {}),
    degradedEndpoints: degraded,
    degradedReason: reasons.join('；'),
  });
}

export interface LighterTierDisplaySummary {
  badgeTone: LighterLeaseAlertTone;
  badgeLabel: string;
  feeLatencyText: string;
  throughputText: string;
  leaseStatusText: string;
  litBufferText: string;
  betaGuidanceText: string;
}

export function summarizeLighterTierDisplay(tier: LighterAccountTierStatus): LighterTierDisplaySummary {
  const unlockLabel = tier.unlockSource === 'lit_lease'
    ? 'litLease 租借'
    : tier.unlockSource === 'self_staked'
      ? '自质押解锁'
      : tier.track === 'standard'
        ? '零费率轨'
        : '高频轨';
  const badgeTone: LighterLeaseAlertTone = tier.lease.bufferCritical
    ? 'bad'
    : (tier.lease.bufferLow || tier.lease.expiringSoon || (tier.stakedLit > 0 && tier.unhedgedStakedLit > 1e-6))
      ? 'warn'
      : tier.track === 'advanced'
        ? 'ok'
        : 'info';
  const badgeLabel = `${tier.tierName} · ${unlockLabel} · ${tier.takerLatencyMs}ms`;
  const feeLatencyText = `${tier.makerFeeBps.toFixed(2)} / ${tier.takerFeeBps.toFixed(2)} bps · ${tier.takerLatencyMs}ms`;
  const throughputText = tier.shardCount > 1
    ? `${tier.shardCount} 分片 × ${tier.sendTxRateLimit} = ${tier.effectiveShardedTxPerMin} tx/min`
    : `${tier.sendTxRateLimit} tx/min（上限 ${tier.maxSubAccounts} 子号）`;
  const leaseStatusText = tier.lease.active
    ? `litLease 生效${tier.lease.annualRatePct !== null ? ` · 年化 ${tier.lease.annualRatePct}%` : ''}`
    : tier.unlockSource === 'self_staked'
      ? `自质押 ${tier.stakedLit.toFixed(0)} LIT`
      : tier.lease.expired
        ? 'litLease 已到期'
        : '未启用 litLease（standard 300ms 轨）';
  const litBufferText = `${tier.lease.spotLitAvailable.toFixed(2)} LIT${
    tier.lease.active && tier.lease.estimatedBufferDays !== null ? `（约 ${tier.lease.estimatedBufferDays.toFixed(1)} 天）` : ''
  }`;
  const betaGuidanceText = tier.unlockSource === 'lit_lease' && tier.zeroStakeBetaFree
    ? '零质押 litLease 免除持有大额 LIT 的跌价 staking_pnl Beta 风险；仅需维持现货 LIT 付息缓冲（区别于自质押须配 1:1 永续空单对冲）。'
    : tier.stakedLit > 0
      ? '自质押 LIT 承受代币市值波动（staking_pnl），须在 Hyperliquid 或 Lighter 同步持有 1:1 永续空单对冲。'
      : 'standard 享 0/0 bps 零费率但有 300ms 吃单减速带；同 L1 配置 4 子号可扩容至 160 tx/min。';
  return {
    badgeTone,
    badgeLabel,
    feeLatencyText,
    throughputText,
    leaseStatusText,
    litBufferText,
    betaGuidanceText,
  };
}

function fetchImplOrThrow(fetchImpl: FetchLike): FetchLike {
  if (typeof fetchImpl !== 'function') throw new Error('缺少有效的 fetchImpl');
  return fetchImpl;
}

function cleanReason(error: unknown): string {
  return scrub(error instanceof Error ? error.message : String(error)) || '未知错误';
}
