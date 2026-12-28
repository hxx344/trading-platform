// 跨所保证金率与逐仓强平缓冲自动减仓 Guardian（docs/dexspread.md 第 67.2 节）：
// 纯决策 + L091 强制先刷新账户快照再减仓 + L084 独立有界重试上限与 reduceOnly 豁免 + L228 迟滞恢复 + L206 停服清理定时器。
import { createHash } from 'node:crypto';
import { anySignal } from '../any-signal.mjs';
import type { DexAccounts } from '../dex/keys.ts';
import type { AccountPosition, AccountSnapshot } from './accounts.ts';
import type { ArbConfig } from './arb-adaptive.ts';
import type { LivePosition } from './live.ts';
import { accountHashOf } from './livekeys.ts';
import { VENUE_NAMES, type LiveVenue } from './model.ts';
import type { VarLighterStore } from './store.ts';

export type GuardianVenueStatus = 'normal' | 'warning' | 'triggered' | 'stale';
export type GuardianEventKind =
  | 'triggered'
  | 'unwind'
  | 'recovered'
  | 'stale'
  | 'liq_warning'
  | 'liq_triggered'
  | 'unwind_exhausted';

/** 逐仓持仓距 `liquidationPx` 百分比缓冲默认阈值：< 15% 告警、< 10% 双腿 reduceOnly 自动减险、>= 15% 迟滞恢复。 */
export const DEFAULT_ISOLATED_WARN_BUFFER_PCT = 15;
export const DEFAULT_ISOLATED_TRIGGER_BUFFER_PCT = 10;
export const DEFAULT_ISOLATED_RECOVER_BUFFER_PCT = 15;
/** L084：减险单连续派发失败/本地否决的独立有界重试上限（达上限后停止自动重试并转人工告警）。 */
export const DEFAULT_GUARDIAN_MAX_UNWIND_RETRIES = 3;

export interface IsolatedPositionRiskView {
  venue: LiveVenue;
  symbol: string;
  normalizedSymbol: string;
  side: 'long' | 'short';
  size: number;
  markPx: number | null;
  liquidationPx: number | null;
  bufferPct: number | null;
  status: GuardianVenueStatus;
  noLiquidation: boolean;
  error: string | null;
}

export interface MarginGuardianSettings {
  enabled: boolean;
  triggerPct: number;
  recoverPct: number;
  intervalSec: number;
}

export interface GuardianVenueView {
  venue: LiveVenue;
  name: string;
  poolKey: string;
  sharedWith: LiveVenue | null;
  usagePct: number | null;
  equityUsd: number | null;
  availableUsd: number | null;
  marginUsedUsd: number | null;
  snapshotAt: number | null;
  status: GuardianVenueStatus;
  error: string | null;
  isolatedStatus?: GuardianVenueStatus;
  minLiqBufferPct?: number | null;
  isolatedRisks?: IsolatedPositionRiskView[];
}

export interface GuardianEvent {
  at: number;
  venue: LiveVenue;
  kind: GuardianEventKind;
  usagePct: number | null;
  liqBufferPct?: number | null;
  symbol?: string;
  positionId?: string;
  pairKey?: string;
  notionalUsd?: number;
  note: string;
}

export interface ArbGuardianView {
  enabled: boolean;
  triggerPct: number;
  recoverPct: number;
  intervalSec: number;
  lastCheckAt: number | null;
  activeVenues: GuardianVenueView[];
  blockedVenues: LiveVenue[];
  recentEvents: GuardianEvent[];
  isolatedRisks?: IsolatedPositionRiskView[];
  exhaustedUnwinds?: string[];
}

export interface GuardianAccountRead {
  at: number | null;
  snapshot: AccountSnapshot | null;
  error: string | null;
}

export interface GuardianPoolInfo {
  poolKey: string;
  primaryVenue: LiveVenue;
  sharedWith: LiveVenue | null;
  venues: LiveVenue[];
}

/** 单次巡检开始时固定的 M2 归属。执行端在撤挂单后、首腿落盘前再次检查。 */
export interface GuardianMakerTarget {
  id: string;
  pairKey: string;
  venue: LiveVenue;
  symbol: string;
  accountId: string;
  signedQty: number;
  signedShards?: Record<number, number>;
  close: (stillTriggered: () => boolean) => Promise<boolean>;
}

export interface MarginGuardianDeps {
  makerTargets?: () => readonly GuardianMakerTarget[];
  now: () => number;
  store?: Pick<VarLighterStore, 'state' | 'saveLiveState'>;
  maxAgeMs: number;
  refreshTimeoutMs?: number;
  activeVenues: () => LiveVenue[];
  accounts: () => DexAccounts;
  readAccount: (venue: LiveVenue) => GuardianAccountRead | null;
  /** L091：每轮巡检发起减仓前必须先强制刷新最新账户快照。 */
  refreshAccounts: (signal: AbortSignal) => Promise<void>;
  /** L091（可选）：对即将执行逐仓强平缓冲减险的场所执行二次即时重读核验，防止异步期间已手动补保/平仓后误平。 */
  recheckAccountBeforeUnwind?: (venue: LiveVenue, signal: AbortSignal) => Promise<void>;
  /** 可选实时标记价读取器；未提供或返回 null 时回退按最新 AccountPosition `valueUsd / |size|` 反推。 */
  readMarkPrice?: (venue: LiveVenue, symbol: string, marketId?: number | null) => { markPx: number; at: number } | number | null;
  /** 可选合约目录 `onlyIsolated` 判定钩子（补充 `AccountPosition.marginMode === 'isolated'`）。 */
  isOnlyIsolatedMarket?: (venue: LiveVenue, symbol: string) => boolean;
  isolatedWarnBufferPct?: number;
  isolatedTriggerBufferPct?: number;
  isolatedRecoverBufferPct?: number;
  /** L084：单目标减险派发连续失败/本地否决的最大重试次数（默认 3，达上限后停止自动重试并转人工）。 */
  maxUnwindRetries?: number;
  openPositions: () => readonly LivePosition[];
  requestClosePosition: (positionId: string, reason: 'margin_guardian', at: number) => boolean;
  onAuditEvent?: (event: GuardianEvent) => void;
  log?: (line: string) => void;
}

const MAX_RECENT_EVENTS = 20;
const TRIGGERED_POOLS_KEY = 'guardianTriggeredPools';
const TRIGGERED_ISOLATED_KEY = 'guardianTriggeredIsolated';
const clamp = (value: number, low: number, high: number): number => Math.min(high, Math.max(low, value));
const round2 = (value: number): number => Math.round(value * 100) / 100;
const legRemainingNotional = (leg: LivePosition['a']): number => {
  const rem = Math.max(0, leg.qty - leg.exitQty);
  if (!(rem > 0)) return 0;
  return leg.qty > 0 && leg.entryQuote > 0 ? rem * (leg.entryQuote / leg.qty) : 0;
};
const positionNotional = (pos: LivePosition): number => {
  const remMax = Math.max(legRemainingNotional(pos.a), legRemainingNotional(pos.b));
  return remMax > 0 ? remMax : (pos.strategy?.notionalUsd ?? (pos.plan.qty * pos.plan.limit));
};
/** 将 Hyperliquid 钱包地址转为单向短哈希，确保 poolKey 与告警键不暴露明文 0x 地址（L215）。 */
const hlPoolHash = (address: string): string => createHash('sha256').update(`hl-pool:${address.toLowerCase()}`).digest('hex').slice(0, 12);

export function guardianSettingsFrom(config: Pick<ArbConfig, 'guardianEnabled' | 'guardianTriggerPct' | 'guardianRecoverPct' | 'guardianIntervalSec'>): MarginGuardianSettings {
  return {
    enabled: config.guardianEnabled === true,
    triggerPct: config.guardianTriggerPct ?? 75,
    recoverPct: config.guardianRecoverPct ?? 65,
    intervalSec: config.guardianIntervalSec ?? 30,
  };
}

/** 计算账户保证金使用率：
 * 统一取 max(equity - available, marginUsed ?? 0) 反映真实占用（兼容 Hyperliquid unifiedAccount 共享账本、
 * 空仓挂单/锁仓占用以及 Lighter/RH 全仓 allocated_margin:"0"），再按 equity 夹紧至 [0, 100]。 */
export function computeMarginUsagePct(
  snapshot: Pick<AccountSnapshot, 'equity' | 'collateral' | 'available' | 'marginUsed' | 'accountMode'> | null | undefined,
): { usagePct: number | null; equityUsd: number | null; availableUsd: number | null; marginUsedUsd: number | null } {
  if (!snapshot) return { usagePct: null, equityUsd: null, availableUsd: null, marginUsedUsd: null };
  const rawEquity = snapshot.equity ?? snapshot.collateral;
  const avail = snapshot.available;
  if (!Number.isFinite(rawEquity) || rawEquity <= 0 || !Number.isFinite(avail)) {
    return {
      usagePct: null,
      equityUsd: Number.isFinite(rawEquity) ? rawEquity : null,
      availableUsd: Number.isFinite(avail) ? avail : null,
      marginUsedUsd: null,
    };
  }
  const finiteMargin = snapshot.marginUsed !== null && snapshot.marginUsed !== undefined && Number.isFinite(snapshot.marginUsed)
    ? snapshot.marginUsed
    : null;
  const derivedMargin = Math.max(0, rawEquity - avail);
  const marginUsed = finiteMargin !== null ? Math.max(derivedMargin, finiteMargin) : derivedMargin;
  const usagePct = clamp((marginUsed / rawEquity) * 100, 0, 100);
  return { usagePct, equityUsd: rawEquity, availableUsd: avail, marginUsedUsd: marginUsed };
}

export type GuardianAccountModeLookup =
  | Partial<Record<LiveVenue, string | null | undefined>>
  | ((venue: LiveVenue) => string | null | undefined);

/** 根据当前账户映射与 Hyperliquid 账户模式划分保证金池：
 * 仅当 entropy 与 xyz 共用同一地址且确认处于 unifiedAccount 时合并为一个共享池（poolKey 使用单向哈希，不含明文地址）；
 * separate（default/disabled）或尚未确认统一模式时严格按场所分池独立评估。 */
export function resolveGuardianPools(
  accounts: DexAccounts,
  venues: readonly LiveVenue[],
  accountModes?: GuardianAccountModeLookup,
): GuardianPoolInfo[] {
  const uniqueVenues = [...new Set(venues)];
  const pools: GuardianPoolInfo[] = [];
  const hlUnifiedByHash = new Map<string, GuardianPoolInfo>();
  const modeOf = (venue: LiveVenue): string | null => {
    if (!accountModes) return null;
    const raw = typeof accountModes === 'function' ? accountModes(venue) : accountModes[venue];
    return typeof raw === 'string' ? raw : null;
  };
  const hlAddrOf = (venue: 'entropy' | 'xyz'): string | null =>
    (venue === 'xyz' ? (accounts.xyz?.address ?? accounts.entropy?.address) : accounts.entropy?.address)?.toLowerCase() ?? null;
  const entAddr = hlAddrOf('entropy');
  const xyzAddr = hlAddrOf('xyz');
  const sameHlAddr = Boolean(entAddr && xyzAddr && entAddr === xyzAddr);
  const entMode = modeOf('entropy');
  const xyzMode = modeOf('xyz');
  const unifiedSharedHl = sameHlAddr && (entMode === 'unifiedAccount' || xyzMode === 'unifiedAccount');

  for (const venue of uniqueVenues) {
    if (venue === 'lighter' || venue === 'rh') {
      pools.push({ poolKey: venue, primaryVenue: venue, sharedWith: null, venues: [venue] });
      continue;
    }
    const addr = hlAddrOf(venue);
    const hash = addr ? hlPoolHash(addr) : null;
    if (hash && unifiedSharedHl) {
      const poolKey = `hl:${hash}`;
      const hit = hlUnifiedByHash.get(poolKey);
      if (hit) {
        hit.venues.push(venue);
        if (venue === 'entropy' && hit.primaryVenue === 'xyz') {
          hit.primaryVenue = 'entropy';
          hit.sharedWith = null;
        }
        continue;
      }
      const created: GuardianPoolInfo = { poolKey, primaryVenue: venue, sharedWith: null, venues: [venue] };
      pools.push(created);
      hlUnifiedByHash.set(poolKey, created);
      continue;
    }
    const poolKey = hash ? `hl:${hash}:${venue}` : venue;
    pools.push({ poolKey, primaryVenue: venue, sharedWith: null, venues: [venue] });
  }
  return pools;
}

const isEscalatableGuardianClose = (pos: LivePosition): boolean =>
  pos.state === 'closing' && !pos.closingBy && !pos.l2NetExec && (pos.closeReason === 'revert' || pos.closeReason === 'rolling_unwind');

const sortByGuardianPriority = (a: LivePosition, b: LivePosition): number => {
  const diff = positionNotional(b) - positionNotional(a);
  if (Math.abs(diff) > 1e-6) return diff;
  if (a.openedAt !== b.openedAt) return a.openedAt - b.openedAt;
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
};

/** 从涉及目标保证金池的持仓切片中选出待减仓目标（L084/第 67.2 节）：
 * 优先选 open 状态名义额最大的一笔；若无 open 切片，则选正在温和/限价平仓（revert / rolling_unwind）的最大名义额切片升级为紧急 margin_guardian。 */
export function pickGuardianUnwindClip(
  positions: readonly LivePosition[],
  poolVenues: readonly LiveVenue[],
): LivePosition | null {
  const targetSet = new Set<LiveVenue>(poolVenues);
  const inPool = positions.filter(pos => targetSet.has(pos.a.venue) || targetSet.has(pos.b.venue));
  const openCandidates = inPool.filter(pos => pos.state === 'open' && !pos.closingBy && !pos.l2NetExec);
  if (openCandidates.length) {
    openCandidates.sort(sortByGuardianPriority);
    return openCandidates[0]!;
  }
  const closingCandidates = inPool.filter(isEscalatableGuardianClose);
  if (closingCandidates.length) {
    closingCandidates.sort(sortByGuardianPriority);
    return closingCandidates[0]!;
  }
  return null;
}

export function normalizeIsolatedSymbol(rawSymbol: string): string {
  const trimmed = rawSymbol.trim();
  const colon = trimmed.indexOf(':');
  return colon > 0 ? trimmed.slice(colon + 1) : trimmed;
}

export interface IsolatedLiqBufferInput {
  /** `'long'` / `'short'` 或带符号持仓数量 `size`（`> 0` 多单，`< 0` 空单）。 */
  side: 'long' | 'short' | number;
  markPx: number | null | undefined;
  liqPx: number | null | undefined;
  warnBufferPct?: number;
  triggerBufferPct?: number;
  recoverBufferPct?: number;
  wasTriggered?: boolean;
}

export interface IsolatedLiqBufferResult {
  side: 'long' | 'short' | null;
  bufferRatio: number | null;
  bufferPct: number | null;
  status: GuardianVenueStatus;
  noLiquidation: boolean;
  error: string | null;
}

/**
 * 计算逐仓持仓距 `liquidationPx` 的百分比安全缓冲（遵守 L110 与 L228）：
 * - 多单：`(markPx - liqPx) / markPx`
 * - 空单：`(liqPx - markPx) / markPx`
 * - `liqPx` 为 `null` / `undefined` / `0` 时按交易所明确无强平价（`noLiquidation: true`）判为 `'normal'`（L110）；
 * - 缓冲 `< triggerBufferPct`（默认 `10%`）触发 `'triggered'`；已触发态须回到 `>= recoverBufferPct`（默认 `15%`）才解除（L228）；
 * - 未触发减险但缓冲 `< warnBufferPct`（默认 `15%`）触发 `'warning'` 告警态。
 */
export function computeIsolatedLiqBuffer(input: IsolatedLiqBufferInput): IsolatedLiqBufferResult {
  const warnPct = input.warnBufferPct ?? DEFAULT_ISOLATED_WARN_BUFFER_PCT;
  const triggerPct = input.triggerBufferPct ?? DEFAULT_ISOLATED_TRIGGER_BUFFER_PCT;
  const recoverPct = Math.max(triggerPct, input.recoverBufferPct ?? DEFAULT_ISOLATED_RECOVER_BUFFER_PCT);
  let resolvedSide: 'long' | 'short' | null = null;
  if (input.side === 'long' || (typeof input.side === 'number' && Number.isFinite(input.side) && input.side > 0)) {
    resolvedSide = 'long';
  } else if (input.side === 'short' || (typeof input.side === 'number' && Number.isFinite(input.side) && input.side < 0)) {
    resolvedSide = 'short';
  }
  if (!resolvedSide) {
    return { side: null, bufferRatio: null, bufferPct: null, status: 'normal', noLiquidation: true, error: null };
  }
  if (input.liqPx === null || input.liqPx === undefined || input.liqPx === 0) {
    return { side: resolvedSide, bufferRatio: null, bufferPct: null, status: 'normal', noLiquidation: true, error: null };
  }
  if (!(typeof input.liqPx === 'number' && Number.isFinite(input.liqPx) && input.liqPx > 0)) {
    return { side: resolvedSide, bufferRatio: null, bufferPct: null, status: 'stale', noLiquidation: false, error: '逐仓强平价无效' };
  }
  if (!(typeof input.markPx === 'number' && Number.isFinite(input.markPx) && input.markPx > 0)) {
    return { side: resolvedSide, bufferRatio: null, bufferPct: null, status: 'stale', noLiquidation: false, error: '逐仓标记价缺失或无效' };
  }
  const bufferRatio = resolvedSide === 'long'
    ? (input.markPx - input.liqPx) / input.markPx
    : (input.liqPx - input.markPx) / input.markPx;
  const bufferPct = round2(Math.max(-100, bufferRatio * 100));
  let status: GuardianVenueStatus;
  if (bufferRatio * 100 < triggerPct) {
    status = 'triggered';
  } else if (input.wasTriggered && bufferRatio * 100 < recoverPct) {
    status = 'triggered';
  } else if (bufferRatio * 100 < warnPct) {
    status = 'warning';
  } else {
    status = 'normal';
  }
  return { side: resolvedSide, bufferRatio, bufferPct, status, noLiquidation: false, error: null };
}

function legMatchesVenueSymbol(leg: LivePosition['a'] & { code?: string }, venue: LiveVenue, normalizedSymbol: string): boolean {
  if (leg.venue !== venue) return false;
  if (normalizeIsolatedSymbol(leg.symbol) === normalizedSymbol) return true;
  if (typeof leg.code === 'string' && normalizeIsolatedSymbol(leg.code) === normalizedSymbol) return true;
  return false;
}

/** 针对逐仓强平缓冲告急的 `(venue, symbol)` 精确挑选持有该逐仓标的的双腿 `LivePosition` 切片执行双腿 `reduceOnly` 减险。 */
export function pickIsolatedGuardianUnwindClip(
  positions: readonly LivePosition[],
  venue: LiveVenue,
  rawSymbol: string,
): LivePosition | null {
  const norm = normalizeIsolatedSymbol(rawSymbol);
  const matching = positions.filter(pos =>
    legMatchesVenueSymbol(pos.a as LivePosition['a'] & { code?: string }, venue, norm)
    || legMatchesVenueSymbol(pos.b as LivePosition['b'] & { code?: string }, venue, norm));
  const openCandidates = matching.filter(pos => pos.state === 'open' && !pos.closingBy && !pos.l2NetExec);
  if (openCandidates.length) {
    openCandidates.sort(sortByGuardianPriority);
    return openCandidates[0]!;
  }
  const closingCandidates = matching.filter(isEscalatableGuardianClose);
  if (closingCandidates.length) {
    closingCandidates.sort(sortByGuardianPriority);
    return closingCandidates[0]!;
  }
  return null;
}

interface PoolRuntimeState {
  status: GuardianVenueStatus;
  usagePct: number | null;
  equityUsd: number | null;
  availableUsd: number | null;
  marginUsedUsd: number | null;
  snapshotAt: number | null;
  error: string | null;
}

export function createMarginGuardian(deps: MarginGuardianDeps) {
  const poolState = new Map<string, PoolRuntimeState>();
  const venueIsolatedRisks = new Map<LiveVenue, IsolatedPositionRiskView[]>();
  const warnedIsolatedKeys = new Set<string>();
  // L084：每个减险目标独立的连续派发失败/本地否决计数器，达上限转人工并停止无界重试。
  const unwindFailures = new Map<string, { count: number; exhausted: boolean; lastError: string | null }>();
  // 快照是否可用和风险是否已经触发分别记录。只有新鲜的恢复读数或显式停用可以解除（L228）。
  const triggered = new Set(deps.store?.state<string[]>(TRIGGERED_POOLS_KEY) ?? []);
  const triggeredIsolated = new Set(deps.store?.state<string[]>(TRIGGERED_ISOLATED_KEY) ?? []);
  let pendingSave = false;
  let pendingIsolatedSave = false;
  function persistRisk(): void {
    if (!deps.store) return;
    if (pendingSave) {
      try {
        deps.store.saveLiveState(TRIGGERED_POOLS_KEY, [...triggered], deps.now());
        pendingSave = false;
      } catch (error) {
        deps.log?.(`varlighter: 保证金守卫触发记录写入失败，下轮重试：${String(error)}`);
      }
    }
    if (pendingIsolatedSave) {
      try {
        deps.store.saveLiveState(TRIGGERED_ISOLATED_KEY, [...triggeredIsolated], deps.now());
        pendingIsolatedSave = false;
      } catch (error) {
        deps.log?.(`varlighter: 逐仓强平缓冲触发记录写入失败，下轮重试：${String(error)}`);
      }
    }
  }
  const isolatedWarnPct = deps.isolatedWarnBufferPct ?? DEFAULT_ISOLATED_WARN_BUFFER_PCT;
  const isolatedTriggerPct = deps.isolatedTriggerBufferPct ?? DEFAULT_ISOLATED_TRIGGER_BUFFER_PCT;
  const isolatedRecoverPct = Math.max(isolatedTriggerPct, deps.isolatedRecoverBufferPct ?? DEFAULT_ISOLATED_RECOVER_BUFFER_PCT);
  const maxUnwindRetries = Math.max(1, Math.trunc(deps.maxUnwindRetries ?? DEFAULT_GUARDIAN_MAX_UNWIND_RETRIES));

  function isolatedAccountScopeKey(venue: LiveVenue, accounts = deps.accounts()): string {
    if (venue === 'lighter' || venue === 'rh') {
      return `${venue}:${accountHashOf(venue, accounts)}`;
    }
    const addr = (venue === 'xyz' ? (accounts.xyz?.address ?? accounts.entropy?.address) : accounts.entropy?.address);
    return addr ? `hl:${hlPoolHash(addr)}:${venue}` : venue;
  }

  function isolatedTriggerKeyOf(venue: LiveVenue, normalizedSymbol: string, accounts = deps.accounts()): string {
    return `iso:${isolatedAccountScopeKey(venue, accounts)}:${normalizedSymbol}`;
  }

  function hasTriggeredIsolatedForVenue(venue: LiveVenue, accounts = deps.accounts()): boolean {
    const prefix = `iso:${isolatedAccountScopeKey(venue, accounts)}:`;
    for (const key of triggeredIsolated) {
      if (key.startsWith(prefix)) return true;
    }
    return false;
  }

  function resolvePositionMarkPx(venue: LiveVenue, pos: AccountPosition, time: number): { markPx: number | null; error: string | null } {
    if (deps.readMarkPrice) {
      const external = deps.readMarkPrice(venue, pos.symbol, pos.marketId);
      if (typeof external === 'number') {
        if (Number.isFinite(external) && external > 0) return { markPx: external, error: null };
        return { markPx: null, error: '外部标记价无效' };
      }
      if (external && typeof external === 'object') {
        if (!(Number.isFinite(external.at) && external.at <= time && time - external.at <= deps.maxAgeMs)) {
          return { markPx: null, error: '逐仓标记价已过期' };
        }
        if (Number.isFinite(external.markPx) && external.markPx > 0) return { markPx: external.markPx, error: null };
        return { markPx: null, error: '逐仓标记价无效' };
      }
    }
    const maybeDirect = (pos as AccountPosition & { markPrice?: number | null }).markPrice;
    if (typeof maybeDirect === 'number' && Number.isFinite(maybeDirect) && maybeDirect > 0) {
      return { markPx: maybeDirect, error: null };
    }
    const absSize = Math.abs(pos.size);
    if (absSize > 0 && Number.isFinite(pos.valueUsd) && pos.valueUsd > 0) {
      return { markPx: pos.valueUsd / absSize, error: null };
    }
    return { markPx: null, error: '无法从账户快照推导逐仓标记价' };
  }

  function evaluateVenueIsolatedPositions(
    venue: LiveVenue,
    snapshot: AccountSnapshot,
    time: number,
    accounts: DexAccounts,
  ): IsolatedPositionRiskView[] {
    const out: IsolatedPositionRiskView[] = [];
    for (const pos of snapshot.positions) {
      if (!(Number.isFinite(pos.size) && pos.size !== 0)) continue;
      const normSym = normalizeIsolatedSymbol(pos.symbol);
      const isIsolated = pos.marginMode === 'isolated'
        || deps.isOnlyIsolatedMarket?.(venue, pos.symbol) === true
        || deps.isOnlyIsolatedMarket?.(venue, normSym) === true;
      if (!isIsolated) continue;
      const isoKey = isolatedTriggerKeyOf(venue, normSym, accounts);
      const wasIsoTriggered = triggeredIsolated.has(isoKey);
      const side: 'long' | 'short' = pos.size > 0 ? 'long' : 'short';
      const liqPx = pos.liquidationPrice ?? null;
      if (liqPx === null || liqPx === 0) {
        out.push({
          venue,
          symbol: pos.symbol,
          normalizedSymbol: normSym,
          side,
          size: pos.size,
          markPx: resolvePositionMarkPx(venue, pos, time).markPx,
          liquidationPx: null,
          bufferPct: null,
          status: 'normal',
          noLiquidation: true,
          error: null,
        });
        continue;
      }
      const markRead = resolvePositionMarkPx(venue, pos, time);
      if (markRead.markPx === null) {
        out.push({
          venue,
          symbol: pos.symbol,
          normalizedSymbol: normSym,
          side,
          size: pos.size,
          markPx: null,
          liquidationPx: liqPx,
          bufferPct: null,
          status: 'stale',
          noLiquidation: false,
          error: markRead.error,
        });
        continue;
      }
      const calc = computeIsolatedLiqBuffer({
        side,
        markPx: markRead.markPx,
        liqPx,
        warnBufferPct: isolatedWarnPct,
        triggerBufferPct: isolatedTriggerPct,
        recoverBufferPct: isolatedRecoverPct,
        wasTriggered: wasIsoTriggered,
      });
      out.push({
        venue,
        symbol: pos.symbol,
        normalizedSymbol: normSym,
        side,
        size: pos.size,
        markPx: markRead.markPx,
        liquidationPx: liqPx,
        bufferPct: calc.bufferPct,
        status: calc.status,
        noLiquidation: calc.noLiquidation,
        error: calc.error,
      });
    }
    return out;
  }

  function worstIsolatedStatus(risks: readonly IsolatedPositionRiskView[], venue: LiveVenue, accounts = deps.accounts()): {
    status: GuardianVenueStatus;
    minBufferPct: number | null;
    worstRisk: IsolatedPositionRiskView | null;
  } {
    let minBufferPct: number | null = null;
    let worstRisk: IsolatedPositionRiskView | null = null;
    let hasTriggered = false;
    let hasStale = false;
    let hasWarning = false;
    for (const r of risks) {
      if (r.bufferPct !== null && (minBufferPct === null || r.bufferPct < minBufferPct)) {
        minBufferPct = r.bufferPct;
        worstRisk = r;
      }
      if (r.status === 'triggered') { hasTriggered = true; worstRisk ??= r; }
      else if (r.status === 'stale') { hasStale = true; worstRisk ??= r; }
      else if (r.status === 'warning') { hasWarning = true; worstRisk ??= r; }
    }
    if (!hasTriggered && hasTriggeredIsolatedForVenue(venue, accounts)) {
      hasTriggered = true;
    }
    const status: GuardianVenueStatus = hasTriggered
      ? 'triggered'
      : hasStale
        ? 'stale'
        : hasWarning
          ? 'warning'
          : 'normal';
    return { status, minBufferPct, worstRisk };
  }

  function recordUnwindFailure(targetId: string, venue: LiveVenue, pairKey: string | undefined, reasonText: string, at: number): boolean {
    const prev = unwindFailures.get(targetId) ?? { count: 0, exhausted: false, lastError: null };
    const count = prev.count + 1;
    const justExhausted = !prev.exhausted && count >= maxUnwindRetries;
    const next = { count, exhausted: prev.exhausted || count >= maxUnwindRetries, lastError: reasonText };
    unwindFailures.set(targetId, next);
    if (justExhausted) {
      pushEvent({
        at,
        venue,
        kind: 'unwind_exhausted',
        usagePct: null,
        positionId: targetId,
        pairKey,
        note: `${VENUE_NAMES[venue]} 减险目标 ${pairKey ?? targetId} 连续 ${count} 次派发失败（${reasonText}），已达有界重试上限 ${maxUnwindRetries} 次，停止自动重试并保持禁开新仓待人工核对`,
      });
    }
    return next.exhausted;
  }

  function clearUnwindFailure(targetId: string): void {
    unwindFailures.delete(targetId);
  }

  function resetUnwindRetries(targetId?: string): void {
    if (targetId !== undefined) unwindFailures.delete(targetId);
    else unwindFailures.clear();
  }
  const recentEvents: GuardianEvent[] = [];
  let lastCheckAt: number | null = null;
  let inFlight: Promise<ArbGuardianView> | null = null;
  let configEpoch = 0;
  let lastConfigSig: string | null = null;

  const isActive = (config: ArbConfig): boolean => config.enabled === true && guardianSettingsFrom(config).enabled;
  const configSigOf = (config: ArbConfig): string => {
    const s = guardianSettingsFrom(config);
    return `${isActive(config) ? 1 : 0}:${s.triggerPct}:${s.recoverPct}:${s.intervalSec}`;
  };

  const pushEvent = (ev: GuardianEvent) => {
    recentEvents.unshift(ev);
    if (recentEvents.length > MAX_RECENT_EVENTS) recentEvents.length = MAX_RECENT_EVENTS;
    try { deps.onAuditEvent?.(ev); } catch (error) { deps.log?.(`varlighter: Guardian 审计事件通知失败：${String(error)}`); }
  };

  interface ResolvedPool extends GuardianPoolInfo {
    stateKey: string;
    unified: boolean;
    walletKey: string | null;
    aliasKeys: string[];
    sharedHlVenues: readonly ('entropy' | 'xyz')[];
  }

  // 对外 poolKey 保持原样。内部按真实账户区分 Lighter/RH；同址 Hyperliquid 统一与分账双键协同识别防绕迟滞与幽灵键。
  function resolvePoolsNow(time = deps.now()): ResolvedPool[] {
    const accounts = deps.accounts(), venues = deps.activeVenues();
    // 仅从新鲜且无错的快照读取 accountMode，避免切回分账期间单所报错的旧 unifiedAccount 缓存拖垮另一健康高危所（L084/L228）。
    const freshModeOf = (venue: 'entropy' | 'xyz'): string | undefined => {
      const read = deps.readAccount(venue);
      if (!read || read.snapshot === null || read.at === null || read.error !== null) return undefined;
      if (read.at > time || time - read.at > deps.maxAgeMs) return undefined;
      return read.snapshot.accountMode ?? undefined;
    };
    const modes = {
      entropy: freshModeOf('entropy'),
      xyz: freshModeOf('xyz'),
    };
    const ent = accounts.entropy?.address, xyz = accounts.xyz?.address ?? ent;
    const sameHlAddr = Boolean(ent && xyz && ent.toLowerCase() === xyz.toLowerCase());
    // 重启或两路都未读到模式时仍按已触发的同址共享池拦截，等统一模式的新鲜快照再决策。
    if (!modes.entropy && !modes.xyz && sameHlAddr && ent && triggered.has(`hl:${hlPoolHash(ent)}`)) {
      modes.entropy = 'unifiedAccount';
    }
    return resolveGuardianPools(accounts, venues, modes).map(pool => {
      const venue = pool.primaryVenue;
      if (venue === 'lighter' || venue === 'rh') {
        const stateKey = `${venue}:${accountHashOf(venue, accounts)}`;
        return { ...pool, stateKey, unified: false, walletKey: null, aliasKeys: [stateKey], sharedHlVenues: [] };
      }
      const address = venue === 'entropy' ? ent : xyz;
      const wallet = address ? `hl:${hlPoolHash(address)}` : null;
      const unified = Boolean(wallet && (pool.poolKey === wallet || modes[venue] === 'unifiedAccount'
        || (!modes[venue] && triggered.has(wallet))));
      const stateKey = unified && wallet ? wallet : pool.poolKey;
      const sharedHlVenues: ('entropy' | 'xyz')[] = sameHlAddr && wallet
        ? ['entropy', 'xyz']
        : [venue];
      const aliasKeys = !wallet
        ? [stateKey]
        : unified
          ? [...new Set([wallet, ...sharedHlVenues.map(v => `${wallet}:${v}`), ...pool.venues.map(v => `${wallet}:${v}`)])]
          : [...new Set([stateKey, wallet])];
      return { ...pool, stateKey, unified, walletKey: wallet, aliasKeys, sharedHlVenues };
    });
  }

  const isPoolTriggered = (pool: ResolvedPool): boolean => pool.aliasKeys.some(k => triggered.has(k));

  function runtimeFor(pool: ResolvedPool): PoolRuntimeState | undefined {
    return poolState.get(pool.stateKey) ?? (isPoolTriggered(pool) ? {
      status: 'stale', usagePct: null, equityUsd: null, availableUsd: null,
      marginUsedUsd: null, snapshotAt: null, error: '已触发保护，等待重新核对账户',
    } : undefined);
  }

  function effectivePoolState(pool: ResolvedPool, time: number): PoolRuntimeState & { initialized: boolean } {
    const base = runtimeFor(pool);
    const reads = pool.venues.map(v => deps.readAccount(v));
    const freshReads = reads.filter((r): r is GuardianAccountRead & { at: number; snapshot: AccountSnapshot } =>
      r !== null && r.snapshot !== null && r.at !== null && r.error === null
      && r.at <= time && time - r.at <= deps.maxAgeMs);
    const modeConflict = pool.unified && freshReads.some(r => {
      const mode = r.snapshot.accountMode;
      return mode != null && mode !== 'unifiedAccount';
    });
    const validReads = modeConflict ? [] : freshReads.filter(r => !pool.unified || r.snapshot.accountMode === 'unifiedAccount');
    const readErr = modeConflict
      ? '同址账户模式不一致，等待重新核对'
      : reads.map(r => r?.error).find(Boolean) ?? '账户快照过期或拉取失败';
    if (!base) {
      return {
        status: 'stale',
        usagePct: null,
        equityUsd: null,
        availableUsd: null,
        marginUsedUsd: null,
        snapshotAt: null,
        error: validReads.length ? '等待保证金守卫首轮核对' : readErr,
        initialized: false,
      };
    }
    const runtimeExpired = base.snapshotAt === null || base.snapshotAt > time || time - base.snapshotAt > deps.maxAgeMs;
    if (base.status === 'stale' || runtimeExpired || validReads.length === 0) {
      return {
        ...base,
        status: 'stale',
        error: base.error ?? readErr,
        initialized: true,
      };
    }
    return { ...base, initialized: true };
  }

  function syncConfig(config: ArbConfig): void {
    const active = isActive(config);
    const sig = configSigOf(config);
    if (lastConfigSig !== null && sig !== lastConfigSig) {
      configEpoch++;
    }
    lastConfigSig = sig;
    if (!active) {
      poolState.clear();
      venueIsolatedRisks.clear();
      warnedIsolatedKeys.clear();
      unwindFailures.clear();
      if (triggered.size) {
        triggered.clear();
        pendingSave = true;
      }
      if (triggeredIsolated.size) {
        triggeredIsolated.clear();
        pendingIsolatedSave = true;
      }
    }
    persistRisk();
  }

  function mergeVenueStatus(poolStatus: GuardianVenueStatus, isoStatus: GuardianVenueStatus): GuardianVenueStatus {
    if (poolStatus === 'triggered' || isoStatus === 'triggered') return 'triggered';
    if (poolStatus === 'stale' || isoStatus === 'stale') return 'stale';
    if (poolStatus === 'warning' || isoStatus === 'warning') return 'warning';
    return 'normal';
  }

  function blockReason(config: ArbConfig, venue: LiveVenue): string | null {
    const settings = guardianSettingsFrom(config);
    if (!isActive(config)) return null;
    const time = deps.now();
    const accounts = deps.accounts();
    const pools = resolvePoolsNow();
    const pool = pools.find(p => p.venues.includes(venue));
    if (!pool) {
      return `保证金守卫：${VENUE_NAMES[venue]} 账户快照未就绪或凭据异常，已暂停新开仓（只减仓）`;
    }
    const state = effectivePoolState(pool, time);
    if (state.status === 'stale') {
      return `保证金守卫：${VENUE_NAMES[venue]} 账户快照过期或拉取失败，已暂停新开仓（只减仓）`;
    }
    if (state.status === 'triggered') {
      const pctText = state.usagePct !== null ? `${state.usagePct.toFixed(1)}%` : '未知';
      return `保证金守卫触发（${VENUE_NAMES[venue]} 使用率 ${pctText}，恢复线 ≤ ${settings.recoverPct}%），已暂停新开仓`;
    }
    const isoRisks = venueIsolatedRisks.get(venue) ?? [];
    const isoSummary = worstIsolatedStatus(isoRisks, venue, accounts);
    if (isoSummary.status === 'stale') {
      return `保证金守卫：${VENUE_NAMES[venue]} 逐仓强平缓冲读数异常（${isoSummary.worstRisk?.error ?? '标记价过期'}），已暂停新开仓（只减仓）`;
    }
    if (isoSummary.status === 'triggered') {
      const bufText = isoSummary.minBufferPct !== null ? `${isoSummary.minBufferPct.toFixed(1)}%` : '待重核';
      const symText = isoSummary.worstRisk?.symbol ?? '逐仓合约';
      return `逐仓强平守卫触发（${VENUE_NAMES[venue]} ${symText} 距强平缓冲 ${bufText} < 恢复线 ${isolatedRecoverPct}%），已暂停新开仓`;
    }
    return null;
  }

  /** L084：开仓受 Guardian 门禁拦截，但 `reduceOnly: true` 的平仓/减险单始终豁免放行。 */
  function canSendOrder(
    config: ArbConfig,
    venue: LiveVenue,
    options?: { reduceOnly?: boolean },
  ): { allowed: boolean; reason: string | null } {
    if (options?.reduceOnly === true) return { allowed: true, reason: null };
    const reason = blockReason(config, venue);
    return { allowed: reason === null, reason };
  }

  function alerts(config: ArbConfig): { key: string; text: string }[] {
    const settings = guardianSettingsFrom(config);
    if (!isActive(config)) return [];
    const time = deps.now();
    const accounts = deps.accounts();
    const out: { key: string; text: string }[] = [];
    for (const pool of resolvePoolsNow()) {
      const state = effectivePoolState(pool, time);
      if (state.status !== 'normal' && (state.initialized || lastCheckAt !== null)) {
        if (state.status === 'stale') {
          out.push({
            key: `guardian:stale:${pool.poolKey}`,
            text: `【保证金守卫告警】${VENUE_NAMES[pool.primaryVenue]} 账户快照过期或拉取失败（${state.error ?? '快照超时'}），已拦截新开仓且不盲平仓`,
          });
        } else if (state.status === 'triggered') {
          out.push({
            key: `guardian:triggered:${pool.poolKey}`,
            text: `【保证金守卫减仓】${VENUE_NAMES[pool.primaryVenue]} 保证金使用率 ${state.usagePct !== null ? state.usagePct.toFixed(1) : '?'}%（触发 ${settings.triggerPct}% / 恢复 ${settings.recoverPct}%），已拦截新开仓`,
          });
        }
      }
      for (const venue of pool.venues) {
        const risks = venueIsolatedRisks.get(venue) ?? [];
        for (const r of risks) {
          if (r.status === 'triggered') {
            out.push({
              key: `guardian:iso_trig:${pool.poolKey}:${venue}:${r.normalizedSymbol}`,
              text: `【逐仓强平减险】${VENUE_NAMES[venue]} ${r.symbol}（${r.side === 'long' ? '多' : '空'}）距强平缓冲 ${r.bufferPct !== null ? r.bufferPct.toFixed(1) : '?'}%（触发 < ${isolatedTriggerPct}% / 恢复 ≥ ${isolatedRecoverPct}%），已拦新开并触发双腿 reduceOnly 减险`,
            });
          } else if (r.status === 'warning') {
            out.push({
              key: `guardian:iso_warn:${pool.poolKey}:${venue}:${r.normalizedSymbol}`,
              text: `【逐仓强平预警】${VENUE_NAMES[venue]} ${r.symbol}（${r.side === 'long' ? '多' : '空'}）距强平缓冲 ${r.bufferPct !== null ? r.bufferPct.toFixed(1) : '?'}% < ${isolatedWarnPct}% 预警线`,
            });
          } else if (r.status === 'stale') {
            out.push({
              key: `guardian:iso_stale:${pool.poolKey}:${venue}:${r.normalizedSymbol}`,
              text: `【逐仓强平读数异常】${VENUE_NAMES[venue]} ${r.symbol} 强平缓冲无法核验（${r.error ?? '数据缺失'}），已拦截新开仓且不盲平仓`,
            });
          }
        }
        if (risks.length === 0 && hasTriggeredIsolatedForVenue(venue, accounts) && state.status === 'stale') {
          out.push({
            key: `guardian:iso_pending:${pool.poolKey}:${venue}`,
            text: `【逐仓强平待重核】${VENUE_NAMES[venue]} 存在未解除的逐仓强平保护记录，等待新鲜快照确认恢复`,
          });
        }
      }
    }
    for (const [targetId, failState] of unwindFailures) {
      if (failState.exhausted) {
        out.push({
          key: `guardian:unwind_exhausted:${targetId}`,
          text: `【保证金守卫减险转人工】持仓 ${targetId} 连续 ${failState.count} 次自动减险未成功发出（${failState.lastError ?? '派发被拒'}），已停止自动重试，请人工核对`,
        });
      }
    }
    return out;
  }

  function view(config: ArbConfig, time = deps.now()): ArbGuardianView {
    const settings = guardianSettingsFrom(config);
    const active = isActive(config);
    const accounts = deps.accounts();
    const pools = resolvePoolsNow();
    const activeVenues: GuardianVenueView[] = [];
    const blockedVenues: LiveVenue[] = [];
    const allIsolatedRisks: IsolatedPositionRiskView[] = [];

    for (const pool of pools) {
      const effective = active ? effectivePoolState(pool, time) : undefined;
      const runtime = active ? runtimeFor(pool) : undefined;
      for (const venue of pool.venues) {
        const read = deps.readAccount(venue) ?? (venue !== pool.primaryVenue ? deps.readAccount(pool.primaryVenue) : null);
        const computed = computeMarginUsagePct(read?.snapshot);
        const sharedWith = venue !== pool.primaryVenue ? pool.primaryVenue : null;
        const staleRead = active && (
          !read || read.at === null || read.snapshot === null || read.error !== null || read.at > time || time - read.at > deps.maxAgeMs
        );
        const basePoolStatus: GuardianVenueStatus = !active
          ? 'normal'
          : effective!.status !== 'normal'
            ? effective!.status
            : (!pool.unified && staleRead ? 'stale' : 'normal');
        const isoRisks = active ? (venueIsolatedRisks.get(venue) ?? []) : [];
        for (const r of isoRisks) allIsolatedRisks.push(r);
        const isoSummary = active ? worstIsolatedStatus(isoRisks, venue, accounts) : { status: 'normal' as GuardianVenueStatus, minBufferPct: null, worstRisk: null };
        const status = active ? mergeVenueStatus(basePoolStatus, isoSummary.status) : 'normal';
        if (active && (status === 'triggered' || status === 'stale')) blockedVenues.push(venue);
        activeVenues.push({
          venue,
          name: VENUE_NAMES[venue],
          poolKey: pool.poolKey,
          sharedWith,
          usagePct: runtime?.usagePct ?? (computed.usagePct !== null ? round2(computed.usagePct) : null),
          equityUsd: runtime?.equityUsd ?? computed.equityUsd,
          availableUsd: runtime?.availableUsd ?? computed.availableUsd,
          marginUsedUsd: runtime?.marginUsedUsd ?? computed.marginUsedUsd,
          snapshotAt: runtime?.snapshotAt ?? read?.at ?? null,
          status,
          error: active
            ? (status === 'stale'
              ? (isoSummary.worstRisk?.error ?? effective?.error ?? read?.error ?? '账户快照过期或未就绪')
              : (runtime?.error ?? read?.error ?? null))
            : (read?.error ?? null),
          isolatedStatus: isoSummary.status,
          minLiqBufferPct: isoSummary.minBufferPct,
          isolatedRisks: isoRisks,
        });
      }
    }
    const exhaustedUnwinds = [...unwindFailures.entries()].filter(([, v]) => v.exhausted).map(([k]) => k);
    return {
      enabled: active,
      triggerPct: settings.triggerPct,
      recoverPct: settings.recoverPct,
      intervalSec: settings.intervalSec,
      lastCheckAt,
      activeVenues,
      blockedVenues,
      recentEvents: [...recentEvents],
      isolatedRisks: allIsolatedRisks,
      exhaustedUnwinds,
    };
  }

  async function runCycle(config: ArbConfig, parentSignal: AbortSignal): Promise<ArbGuardianView> {
    const settings = guardianSettingsFrom(config);
    syncConfig(config);
    if (!isActive(config)) {
      poolState.clear();
      return view(config);
    }
    if (inFlight) return inFlight;

    const epochAtStart = configEpoch;
    const execute = async (): Promise<ArbGuardianView> => {
      const cycleStartedAt = deps.now();
      const timeoutMs = deps.refreshTimeoutMs ?? 20_000;
      const refreshSig = anySignal([parentSignal], timeoutMs);
      let refreshFailed = false;
      let refreshErrMsg: string | null = null;
      try {
        await deps.refreshAccounts(refreshSig);
      } catch (error) {
        refreshFailed = true;
        refreshErrMsg = error instanceof Error ? error.message.slice(0, 120) : String(error).slice(0, 120);
      }
      if (parentSignal.aborted || configEpoch !== epochAtStart) {
        return view(config);
      }

      const time = deps.now();
      lastCheckAt = time;
      const pools = resolvePoolsNow(time);
      const activePoolKeys = new Set(pools.map(p => p.stateKey));
      for (const key of poolState.keys()) {
        if (!activePoolKeys.has(key)) poolState.delete(key);
      }

      const wasTriggeredByKey = new Map(pools.map(p => [p.stateKey, isPoolTriggered(p)]));
      const cycleOutcomes = new Map<string, GuardianVenueStatus>();
      const modeConflictPools = new Set<string>();
      for (const pool of pools) {
        const prev = poolState.get(pool.stateKey);
        const wasTriggered = wasTriggeredByKey.get(pool.stateKey) ?? false;
        const prevStatus: GuardianVenueStatus = prev?.status ?? 'normal';
        const candidateReads = pool.venues.map(v => ({ venue: v, read: deps.readAccount(v) }));
        // 当整轮 refreshAccounts 抛错时仍 fail-closed；按场所隔离刷新完成时，各池独立按本轮无错新鲜快照判定（L084/§93）。
        const freshReads = !refreshFailed
          ? candidateReads
            .filter(item =>
              item.read !== null
              && item.read.snapshot !== null
              && item.read.at !== null
              && item.read.error === null
              && item.read.at <= time
              && time - item.read.at <= deps.maxAgeMs
              && item.read.at >= cycleStartedAt - 1)
            .sort((a, b) => (a.venue === pool.primaryVenue ? -1 : b.venue === pool.primaryVenue ? 1 : b.read!.at! - a.read!.at!))
          : [];

        // 同地址的两个读取可能刚好跨过账户模式切换。不能单取统一盘决定释放风险或减另一个独立盘。
        const modeConflict = pool.unified && freshReads.some(item => {
          const mode = item.read?.snapshot?.accountMode;
          return mode != null && mode !== 'unifiedAccount';
        });
        if (modeConflict) modeConflictPools.add(pool.stateKey);
        const validReads = modeConflict ? [] : freshReads.filter(item =>
          !pool.unified || item.read?.snapshot?.accountMode === 'unifiedAccount');
        const evaluated = validReads
          .map(item => ({ item, metrics: computeMarginUsagePct(item.read!.snapshot) }))
          .sort((a, b) => {
            const aPct = a.metrics.usagePct ?? -1;
            const bPct = b.metrics.usagePct ?? -1;
            if (Math.abs(bPct - aPct) > 1e-6) return bPct - aPct;
            return a.item.venue === pool.primaryVenue ? -1 : b.item.venue === pool.primaryVenue ? 1 : b.item.read!.at! - a.item.read!.at!;
          });
        const best = evaluated[0];
        const chosen = best?.item;
        const fallbackErr = (modeConflict ? '同址账户模式不一致，等待重新核对' : null)
          ?? candidateReads.map(c => c.read?.error).find(Boolean)
          ?? (refreshFailed ? refreshErrMsg : null)
          ?? '账户快照过期或未就绪';

        if (!chosen || !chosen.read?.snapshot) {
          const anyRead = candidateReads.find(c => c.read?.snapshot)?.read ?? null;
          poolState.set(pool.stateKey, {
            status: 'stale',
            usagePct: null,
            equityUsd: anyRead?.snapshot?.equity ?? anyRead?.snapshot?.collateral ?? null,
            availableUsd: anyRead?.snapshot?.available ?? null,
            marginUsedUsd: anyRead?.snapshot?.marginUsed ?? null,
            snapshotAt: anyRead?.at ?? null,
            error: fallbackErr,
          });
          cycleOutcomes.set(pool.stateKey, 'stale');
          if (prevStatus !== 'stale') {
            pushEvent({
              at: time,
              venue: pool.primaryVenue,
              kind: 'stale',
              usagePct: null,
              note: `${VENUE_NAMES[pool.primaryVenue]} 快照过期或拉取失败（${fallbackErr}），已 fail-closed 拦截新开仓，不盲平仓`,
            });
          }
          continue;
        }

        const metrics = best!.metrics;
        if (metrics.usagePct === null) {
          poolState.set(pool.stateKey, {
            status: 'stale',
            usagePct: null,
            equityUsd: metrics.equityUsd,
            availableUsd: metrics.availableUsd,
            marginUsedUsd: metrics.marginUsedUsd,
            snapshotAt: chosen.read.at,
            error: '账户权益为 0 或无效',
          });
          cycleOutcomes.set(pool.stateKey, 'stale');
          if (prevStatus !== 'stale') {
            pushEvent({
              at: time,
              venue: pool.primaryVenue,
              kind: 'stale',
              usagePct: null,
              note: `${VENUE_NAMES[pool.primaryVenue]} 权益无效，已拦截新开仓，不盲平仓`,
            });
          }
          continue;
        }

        const usagePct = metrics.usagePct;
        const displayPct = round2(usagePct);
        let nextStatus: GuardianVenueStatus;
        if (usagePct >= settings.triggerPct) {
          nextStatus = 'triggered';
        } else if (wasTriggered && usagePct > settings.recoverPct) {
          nextStatus = 'triggered';
        } else {
          nextStatus = 'normal';
        }

        poolState.set(pool.stateKey, {
          status: nextStatus,
          usagePct: displayPct,
          equityUsd: metrics.equityUsd,
          availableUsd: metrics.availableUsd,
          marginUsedUsd: metrics.marginUsedUsd,
          snapshotAt: chosen.read.at,
          error: null,
        });
        cycleOutcomes.set(pool.stateKey, nextStatus);

        if (nextStatus === 'triggered' && !wasTriggered) {
          pushEvent({
            at: time,
            venue: pool.primaryVenue,
            kind: 'triggered',
            usagePct: displayPct,
            note: `${VENUE_NAMES[pool.primaryVenue]} 保证金使用率 ${displayPct}% ≥ 触发阈值 ${settings.triggerPct}%，已拦截新开仓`,
          });
        } else if (nextStatus === 'normal' && wasTriggered) {
          pushEvent({
            at: time,
            venue: pool.primaryVenue,
            kind: 'recovered',
            usagePct: displayPct,
            note: `${VENUE_NAMES[pool.primaryVenue]} 保证金使用率回落至 ${displayPct}%（≤ ${settings.recoverPct}%），解除拦截`,
          });
        }
      }

      // 协同更新并迁移 triggered 键：确保 HL 统一/分账切换时既不绕过迟滞恢复线，也不在库中残留旧幽灵键。
      let riskChanged = false;
      const addKey = (key: string) => { if (!triggered.has(key)) { triggered.add(key); riskChanged = true; } };
      const delKey = (key: string) => { if (triggered.delete(key)) riskChanged = true; };
      const hlByWallet = new Map<string, ResolvedPool[]>();
      for (const pool of pools) {
        if (!pool.walletKey) {
          const outcome = cycleOutcomes.get(pool.stateKey);
          if (outcome === 'triggered') addKey(pool.stateKey);
          else if (outcome === 'normal') delKey(pool.stateKey);
          continue;
        }
        const list = hlByWallet.get(pool.walletKey);
        if (list) list.push(pool);
        else hlByWallet.set(pool.walletKey, [pool]);
      }
      for (const [walletKey, group] of hlByWallet) {
        if (group.length === 1 && group[0]!.unified) {
          const pool = group[0]!;
          const outcome = cycleOutcomes.get(pool.stateKey);
          if (outcome === 'triggered') {
            addKey(walletKey);
            for (const alias of pool.aliasKeys) if (alias !== walletKey) delKey(alias);
          } else if (outcome === 'normal') {
            for (const alias of pool.aliasKeys) delKey(alias);
          }
          continue;
        }
        const anyEvaluated = group.some(p => {
          const o = cycleOutcomes.get(p.stateKey);
          return o === 'normal' || o === 'triggered';
        });
        const hadUnifiedTrigger = triggered.has(walletKey);
        if (hadUnifiedTrigger && anyEvaluated) {
          const represented = new Set(group.map(p => p.stateKey));
          for (const pool of group) {
            const outcome = cycleOutcomes.get(pool.stateKey);
            if (outcome === 'normal') delKey(pool.stateKey);
            else addKey(pool.stateKey);
          }
          for (const v of group[0]!.sharedHlVenues) {
            const siblingKey = `${walletKey}:${v}`;
            if (!represented.has(siblingKey)) addKey(siblingKey);
          }
          delKey(walletKey);
        } else {
          for (const pool of group) {
            const outcome = cycleOutcomes.get(pool.stateKey);
            if (outcome === 'triggered') addKey(pool.stateKey);
            else if (outcome === 'normal') delKey(pool.stateKey);
          }
        }
      }
      if (riskChanged) pendingSave = true;

      // 逐场所巡检逐仓（onlyIsolated / isolated）持仓距 liquidationPx 的百分比安全缓冲（<15% 告警、<10% 双腿 reduceOnly 自动减险、>=15% 迟滞恢复）。
      const accountsNow = deps.accounts();
      const makerTargets = deps.makerTargets?.() ?? [];
      const accountScopes = new Map(deps.activeVenues().map(v => [v, accountHashOf(v, accountsNow)]));
      const initialModes = new Map([...accountScopes.keys()].map(v => [v, deps.readAccount(v)?.snapshot?.accountMode]));
      const activeVenueSet = new Set<LiveVenue>();
      const isolatedUnwindTargets: { venue: LiveVenue; risk: IsolatedPositionRiskView }[] = [];
      let isoRiskChanged = false;
      const addIsoKey = (key: string) => { if (!triggeredIsolated.has(key)) { triggeredIsolated.add(key); isoRiskChanged = true; } };
      const delIsoKey = (key: string) => { if (triggeredIsolated.delete(key)) isoRiskChanged = true; };

      for (const pool of pools) {
        const poolConflict = modeConflictPools.has(pool.stateKey);
        for (const venue of pool.venues) {
          activeVenueSet.add(venue);
          const vRead = deps.readAccount(venue);
          const vFresh = !refreshFailed
            && !poolConflict
            && vRead !== null
            && vRead.snapshot !== null
            && vRead.at !== null
            && vRead.error === null
            && vRead.at <= time
            && time - vRead.at <= deps.maxAgeMs
            && vRead.at >= cycleStartedAt - 1
            && (!pool.unified || vRead.snapshot.accountMode === 'unifiedAccount');
          if (!vFresh || !vRead?.snapshot) {
            // L228：快照过期、失败或同址模式切换冲突时保留已落盘的 triggeredIsolated 记录不误清除，也不凭旧快照盲平仓。
            venueIsolatedRisks.delete(venue);
            continue;
          }
          const risks = evaluateVenueIsolatedPositions(venue, vRead.snapshot, time, accountsNow);
          venueIsolatedRisks.set(venue, risks);
          const seenSymbols = new Set<string>();
          for (const r of risks) {
            seenSymbols.add(r.normalizedSymbol);
            const isoKey = isolatedTriggerKeyOf(venue, r.normalizedSymbol, accountsNow);
            const wasIsoTriggered = triggeredIsolated.has(isoKey);
            const wasIsoWarned = warnedIsolatedKeys.has(isoKey);
            if (r.status === 'triggered') {
              addIsoKey(isoKey);
              warnedIsolatedKeys.add(isoKey);
              isolatedUnwindTargets.push({ venue, risk: r });
              if (!wasIsoTriggered) {
                pushEvent({
                  at: time,
                  venue,
                  kind: 'liq_triggered',
                  usagePct: poolState.get(pool.stateKey)?.usagePct ?? null,
                  liqBufferPct: r.bufferPct,
                  symbol: r.symbol,
                  note: `${VENUE_NAMES[venue]} 逐仓 ${r.symbol}（${r.side === 'long' ? '多' : '空'}）距强平缓冲 ${r.bufferPct}% < 减险阈值 ${isolatedTriggerPct}%，已拦截新开仓并准备双腿 reduceOnly 减险`,
                });
              }
            } else if (r.status === 'warning') {
              if (!wasIsoWarned) {
                warnedIsolatedKeys.add(isoKey);
                pushEvent({
                  at: time,
                  venue,
                  kind: 'liq_warning',
                  usagePct: poolState.get(pool.stateKey)?.usagePct ?? null,
                  liqBufferPct: r.bufferPct,
                  symbol: r.symbol,
                  note: `${VENUE_NAMES[venue]} 逐仓 ${r.symbol}（${r.side === 'long' ? '多' : '空'}）距强平缓冲 ${r.bufferPct}% < 预警阈值 ${isolatedWarnPct}%`,
                });
              }
            } else if (r.status === 'normal' && !risks.some(other =>
              other.normalizedSymbol === r.normalizedSymbol && other.status !== 'normal')) {
              warnedIsolatedKeys.delete(isoKey);
              if (wasIsoTriggered) {
                delIsoKey(isoKey);
                pushEvent({
                  at: time,
                  venue,
                  kind: 'recovered',
                  usagePct: poolState.get(pool.stateKey)?.usagePct ?? null,
                  liqBufferPct: r.bufferPct,
                  symbol: r.symbol,
                  note: `${VENUE_NAMES[venue]} 逐仓 ${r.symbol} 距强平缓冲恢复至 ${r.noLiquidation ? '无强平价' : `${r.bufferPct}%（≥ ${isolatedRecoverPct}%）`}，解除逐仓拦截`,
                });
              }
            }
          }
          // 新鲜完整账户快照证实原先触发的逐仓标的已完全平清时，同步解除该标的的逐仓触发锁存（L228）。
          const scopePrefix = `iso:${isolatedAccountScopeKey(venue, accountsNow)}:`;
          for (const existingKey of [...triggeredIsolated]) {
            if (!existingKey.startsWith(scopePrefix)) continue;
            const sym = existingKey.slice(scopePrefix.length);
            if (!seenSymbols.has(sym)) {
              delIsoKey(existingKey);
              warnedIsolatedKeys.delete(existingKey);
              pushEvent({
                at: time,
                venue,
                kind: 'recovered',
                usagePct: poolState.get(pool.stateKey)?.usagePct ?? null,
                symbol: sym,
                note: `${VENUE_NAMES[venue]} 逐仓 ${sym} 已平清归零，解除逐仓强平拦截`,
              });
            }
          }
        }
      }
      for (const cachedVenue of [...venueIsolatedRisks.keys()]) {
        if (!activeVenueSet.has(cachedVenue)) venueIsolatedRisks.delete(cachedVenue);
      }
      // 清理已平仓结束的减险失败计数器，保留在途未平持仓的有界重试状态。
      const activePositionsSnapshot = deps.openPositions();
      const activeIds = new Set([...activePositionsSnapshot.map(p => p.id), ...makerTargets.map(t => t.id)]);
      for (const targetId of [...unwindFailures.keys()]) {
        if (targetId.startsWith('iso_bucket:')) {
          const [, bVenue, bSym] = targetId.split(':');
          const stillHasClip = Boolean(
            bVenue && bSym && activePositionsSnapshot.some(pos =>
              legMatchesVenueSymbol(pos.a as LivePosition['a'] & { code?: string }, bVenue as LiveVenue, bSym)
              || legMatchesVenueSymbol(pos.b as LivePosition['b'] & { code?: string }, bVenue as LiveVenue, bSym)),
          );
          if (!stillHasClip) unwindFailures.delete(targetId);
          continue;
        }
        if (!activeIds.has(targetId)) unwindFailures.delete(targetId);
      }

      if (isoRiskChanged) pendingIsolatedSave = true;
      persistRisk();

      // 所有池与逐仓触发态先锁存，再尝试减仓。持仓保存失败仍需处理其余池，同一切片本轮最多申请一次。
      const attempted = new Set<string>();
      const closingVenues = new Set<LiveVenue>();
      const errors: unknown[] = [];

      const poolStillMatches = (venue: LiveVenue, at: number, pool?: ResolvedPool) => {
        const original = pool ?? pools.find(p => p.venues.includes(venue));
        const latestPool = resolvePoolsNow(at).find(p => p.venues.includes(venue));
        if (!original || !latestPool || original.stateKey !== latestPool.stateKey || modeConflictPools.has(original.stateKey)
          || original.unified !== latestPool.unified || original.venues.join() !== latestPool.venues.join()) return false;
        for (const v of original.venues) {
          const read = deps.readAccount(v);
          if (accountScopes.get(v) !== accountHashOf(v, deps.accounts()) || !read?.snapshot || read.error !== null
            || read.at === null || !Number.isFinite(read.at) || read.at > at || at - read.at > deps.maxAgeMs
            || read.snapshot.accountMode !== initialModes.get(v)
            || (original.unified && read.snapshot.accountMode !== 'unifiedAccount')) return false;
        }
        return true;
      };

      // 不通过告警回调交易。二读、撤单期间任何换户、持仓变化、撤销或过期都使本次授权失效。
      const tryMakerClose = async (
        target: GuardianMakerTarget, recheckAt: number, risk?: IsolatedPositionRiskView, pool?: ResolvedPool,
      ) => {
        const { venue, symbol, id, pairKey, signedQty, accountId } = target;
        const norm = normalizeIsolatedSymbol(symbol);
        if (attempted.has(id) || unwindFailures.get(id)?.exhausted || !deps.recheckAccountBeforeUnwind) return;
        const valid = () => {
          if (parentSignal.aborted || epochAtStart !== configEpoch || !isActive(config)
            || !accountId || accountScopes.get(venue) !== accountId || !deps.activeVenues().includes(venue)
            || accountHashOf(venue, deps.accounts()) !== accountId) return false;
          const current = deps.readAccount(venue);
          const at = deps.now();
          if (!current?.snapshot || current.error !== null || current.at === null || !Number.isFinite(current.at)
            || current.at < recheckAt || current.at > at || at - current.at > deps.maxAgeMs) return false;
          if (!poolStillMatches(venue, at, pool)) return false;
          const rows = current.snapshot.positions.filter(p => normalizeIsolatedSymbol(p.symbol) === norm);
          const shards = current.snapshot.lighterShardPositions;
          const expected = target.signedShards;
          if (expected || shards) {
            if (!expected || !shards || Object.keys(expected).length !== Object.keys(shards).length) return false;
            const remaining = [...rows];
            for (const [key, qty] of Object.entries(expected)) {
              const slice = shards[Number(key)]?.filter(p => normalizeIsolatedSymbol(p.symbol) === norm);
              if (!slice || slice.length !== (qty ? 1 : 0)) return false;
              if (!qty) continue;
              if (!(qty * signedQty > 0 && Math.abs(slice[0]!.size - qty) <= 1e-12)) return false;
              const index = remaining.findIndex(p => p.size === slice[0]!.size && p.marginMode === slice[0]!.marginMode
                && p.liquidationPrice === slice[0]!.liquidationPrice);
              if (index < 0) return false;
              remaining.splice(index, 1);
            }
            if (remaining.length || !(Math.abs(rows.reduce((sum, p) => sum + p.size, 0) - signedQty) <= 1e-12)) return false;
          } else if (rows.length !== 1 || !(Math.abs(rows[0]!.size - signedQty) <= 1e-12)) return false;
          if (risk) {
            const latest = evaluateVenueIsolatedPositions(venue, current.snapshot, at, deps.accounts())
              .find(r => r.normalizedSymbol === norm && r.status === 'triggered' && r.side === risk.side && r.size === risk.size);
            return latest !== undefined;
          }
          return pool !== undefined
            && (computeMarginUsagePct(current.snapshot).usagePct ?? -1) > settings.recoverPct;
        };
        if (!valid()) return;
        attempted.add(id);
        try {
          if (!await target.close(valid)) {
            if (valid()) recordUnwindFailure(id, venue, pairKey, 'M2 减险被否决或未完成', deps.now());
            return;
          }
        } catch {
          recordUnwindFailure(id, venue, pairKey, 'M2 减险执行异常，保留待核', deps.now());
          return;
        }
        clearUnwindFailure(id);
        closingVenues.add(venue);
        pushEvent({ at: deps.now(), venue, kind: 'unwind', usagePct: null, positionId: id, pairKey,
          symbol, note: '已核验 M2 持仓并执行双腿只减 ' + pairKey });
      };

      // 1) 优先处理逐仓距 liquidationPx < 10%（含迟滞区间 < 15%）的精确标的自动双腿 reduceOnly 减险（遵守 L091 与 L084）。
      isolatedUnwindTargets.sort((a, b) => (a.risk.bufferPct ?? -101) - (b.risk.bufferPct ?? -101));
      for (const { venue, risk } of isolatedUnwindTargets) {
        if (parentSignal.aborted || configEpoch !== epochAtStart) break;
        if (closingVenues.has(venue)) continue;

        const recheckAt = deps.now();
        if (deps.recheckAccountBeforeUnwind) {
          const recheckSig = anySignal([parentSignal], timeoutMs);
          try {
            await deps.recheckAccountBeforeUnwind(venue, recheckSig);
            if (recheckSig.aborted) continue;
          } catch {
            // 二次核验失败时按 L091 fail-closed：不凭二次核验前的旧现场盲发减仓，留待下轮重试。
            continue;
          }
          if (parentSignal.aborted || configEpoch !== epochAtStart) break;
        }

        // L091：所有异步读取完成后重新取最新账户快照与最新活跃持仓现场核验！
        const at = deps.now();
        const latestAccounts = deps.accounts();
        if (accountScopes.get(venue) !== accountHashOf(venue, latestAccounts)) continue;
        const latestRead = deps.readAccount(venue);
        if (
          !latestRead
          || !latestRead.snapshot
          || latestRead.at === null
          || latestRead.error !== null
          || latestRead.at > at
          || at - latestRead.at > deps.maxAgeMs
          || latestRead.at < cycleStartedAt - 1
        ) {
          venueIsolatedRisks.delete(venue);
          continue;
        }
        // 模式切换时空仓快照可能来自另一分账，不能清除原统一账户的减险锁。
        if (!poolStillMatches(venue, at) || (deps.recheckAccountBeforeUnwind && latestRead.at < recheckAt)) continue;
        const recheckedRisks = evaluateVenueIsolatedPositions(venue, latestRead.snapshot, at, latestAccounts);
        venueIsolatedRisks.set(venue, recheckedRisks);
        const sameSymbol = recheckedRisks.filter(r => r.normalizedSymbol === risk.normalizedSymbol);
        const latestSymRisk = sameSymbol.find(r => r.status === 'triggered') ?? sameSymbol.find(r => r.status !== 'normal') ?? sameSymbol[0];
        const isoKey = isolatedTriggerKeyOf(venue, risk.normalizedSymbol, latestAccounts);
        if (!latestSymRisk || latestSymRisk.status === 'normal') {
          if (triggeredIsolated.delete(isoKey)) {
            pendingIsolatedSave = true;
            persistRisk();
            pushEvent({
              at,
              venue,
              kind: 'recovered',
              usagePct: null,
              liqBufferPct: latestSymRisk?.bufferPct ?? null,
              symbol: risk.symbol,
              note: `${VENUE_NAMES[venue]} 逐仓 ${risk.symbol} 减险前二次重读确认缓冲已恢复，取消冗余减仓`,
            });
          }
          warnedIsolatedKeys.delete(isoKey);
          continue;
        }
        if (latestSymRisk.status !== 'triggered') continue;

        const positions = deps.openPositions();
        const alreadyClosingSymbol = positions.some(pos =>
          pos.state === 'closing'
          && pos.closeReason === 'margin_guardian'
          && (legMatchesVenueSymbol(pos.a as LivePosition['a'] & { code?: string }, venue, risk.normalizedSymbol)
            || legMatchesVenueSymbol(pos.b as LivePosition['b'] & { code?: string }, venue, risk.normalizedSymbol)));
        if (alreadyClosingSymbol) continue;

        const bucketScopeId = `iso_bucket:${venue}:${risk.normalizedSymbol}`;
        if (unwindFailures.get(bucketScopeId)?.exhausted) continue;
        const candidates = positions.filter(pos => !attempted.has(pos.id) && !(unwindFailures.get(pos.id)?.exhausted));
        const target = pickIsolatedGuardianUnwindClip(candidates, venue, risk.symbol);
        if (!target) {
          const matches = makerTargets.filter(m => m.venue === venue && normalizeIsolatedSymbol(m.symbol) === risk.normalizedSymbol);
          if (matches.length === 1) await tryMakerClose(matches[0]!, recheckAt, risk);
          continue;
        }
        attempted.add(target.id);
        try {
          if (!deps.requestClosePosition(target.id, 'margin_guardian', at)) {
            const exhausted = recordUnwindFailure(target.id, venue, target.symbol, '本地否决或忙', at);
            if (exhausted) unwindFailures.set(bucketScopeId, { count: maxUnwindRetries, exhausted: true, lastError: '本地否决或忙' });
            continue;
          }
        } catch (error) {
          const errMsg = error instanceof Error ? error.message.slice(0, 80) : String(error).slice(0, 80);
          const exhausted = recordUnwindFailure(target.id, venue, target.symbol, errMsg, at);
          if (exhausted) unwindFailures.set(bucketScopeId, { count: maxUnwindRetries, exhausted: true, lastError: errMsg });
          errors.push(error);
          continue;
        }
        clearUnwindFailure(target.id);
        clearUnwindFailure(bucketScopeId);
        closingVenues.add(target.a.venue);
        closingVenues.add(target.b.venue);
        const notional = round2(positionNotional(target));
        pushEvent({
          at,
          venue,
          kind: 'unwind',
          usagePct: null,
          liqBufferPct: latestSymRisk.bufferPct,
          symbol: latestSymRisk.symbol,
          positionId: target.id,
          pairKey: target.symbol,
          notionalUsd: notional,
          note: `逐仓 ${latestSymRisk.symbol} 距强平缓冲 ${latestSymRisk.bufferPct}%，触发 ${target.symbol}（${notional} USD）双腿 reduceOnly 减险`,
        });
      }

      // 2) 处理全池保证金使用率 >= triggerPct 的减仓（遵守 L084 有界重试）。
      for (const pool of pools) {
        if (cycleOutcomes.get(pool.stateKey) !== 'triggered') continue;
        const at = deps.now();
        if (parentSignal.aborted || configEpoch !== epochAtStart) break;
        const state = effectivePoolState(pool, at);
        if (state.status !== 'triggered' || pool.venues.some(venue => closingVenues.has(venue))) continue;
        const positions = deps.openPositions();
        if (positions.some(pos => pos.state === 'closing' && pos.closeReason === 'margin_guardian'
          && (pool.venues.includes(pos.a.venue) || pool.venues.includes(pos.b.venue)))) continue;
        const candidates = positions.filter(pos => !attempted.has(pos.id) && !(unwindFailures.get(pos.id)?.exhausted));
        const target = pickGuardianUnwindClip(candidates, pool.venues);
        if (!target) {
          const makers = makerTargets.filter(m => pool.venues.includes(m.venue) && !attempted.has(m.id)
            && !unwindFailures.get(m.id)?.exhausted
            && !isolatedUnwindTargets.some(t => t.venue === m.venue && t.risk.normalizedSymbol === normalizeIsolatedSymbol(m.symbol)));
          for (const maker of makers) {
            if (!deps.recheckAccountBeforeUnwind || parentSignal.aborted || epochAtStart !== configEpoch) break;
            const recheckAt = deps.now();
            const signal = anySignal([parentSignal], timeoutMs);
            try { await deps.recheckAccountBeforeUnwind(maker.venue, signal); } catch { continue; }
            if (!signal.aborted) await tryMakerClose(maker, recheckAt, undefined, pool);
            if (attempted.has(maker.id)) break;
          }
          continue;
        }
        attempted.add(target.id);
        try {
          if (!deps.requestClosePosition(target.id, 'margin_guardian', at)) {
            recordUnwindFailure(target.id, pool.primaryVenue, target.symbol, '本地否决或忙', at);
            continue;
          }
        } catch (error) {
          recordUnwindFailure(target.id, pool.primaryVenue, target.symbol, error instanceof Error ? error.message.slice(0, 80) : String(error).slice(0, 80), at);
          errors.push(error);
          continue;
        }
        clearUnwindFailure(target.id);
        closingVenues.add(target.a.venue);
        closingVenues.add(target.b.venue);
        const notional = round2(positionNotional(target));
        pushEvent({
          at, venue: pool.primaryVenue, kind: 'unwind', usagePct: state.usagePct,
          positionId: target.id, pairKey: target.symbol, notionalUsd: notional,
          note: `触发 ${target.symbol}（${notional} USD）reduceOnly 减仓`,
        });
      }
      if (errors.length) throw errors[0];
      return view(config);
    };

    const run = execute().finally(() => { if (inFlight === run) inFlight = null; });
    inFlight = run;
    return run;
  }

  return { runCycle, blockReason, canSendOrder, resetUnwindRetries, alerts, view, syncConfig };
}

/**
 * L206 安全的定时 Guardian 调度器：任何时候 stopSignal 中止都会立即清理定时器并销毁复合中止信号，无泄漏。
 */
export function startMarginGuardianTimer(options: {
  signal: AbortSignal;
  intervalMs: () => number;
  onTick: (tickSignal: AbortSignal) => Promise<unknown> | unknown;
  onError?: (error: unknown) => void;
}): () => void {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let stopped = options.signal.aborted;
  const clear = () => {
    if (timer) { clearTimeout(timer); timer = undefined; }
  };
  const onAbort = () => {
    stopped = true;
    clear();
  };
  if (stopped) return onAbort;
  options.signal.addEventListener('abort', onAbort, { once: true });

  const scheduleNext = () => {
    if (stopped || options.signal.aborted) return;
    const delay = Math.max(100, options.intervalMs());
    timer = setTimeout(async () => {
      timer = undefined;
      if (stopped || options.signal.aborted) return;
      try {
        await options.onTick(options.signal);
      } catch (error) {
        if (!stopped && !options.signal.aborted) options.onError?.(error);
      } finally {
        scheduleNext();
      }
    }, delay);
    timer.unref?.();
  };
  scheduleNext();
  return () => {
    options.signal.removeEventListener('abort', onAbort);
    onAbort();
  };
}
