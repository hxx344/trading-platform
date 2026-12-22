// 跨所保证金率自动减仓 Guardian（docs/dexspread.md 第 67.2 节）：
// 纯决策 + L091 强制先刷新账户快照再减仓 + 迟滞恢复 + L206 停服清理定时器。
import { createHash } from 'node:crypto';
import { anySignal } from '../any-signal.mjs';
import type { DexAccounts } from '../dex/keys.ts';
import type { AccountSnapshot } from './accounts.ts';
import type { ArbConfig } from './arb-adaptive.ts';
import type { LivePosition } from './live.ts';
import { accountHashOf } from './livekeys.ts';
import { VENUE_NAMES, type LiveVenue } from './model.ts';
import type { VarLighterStore } from './store.ts';

export type GuardianVenueStatus = 'normal' | 'triggered' | 'stale';
export type GuardianEventKind = 'triggered' | 'unwind' | 'recovered' | 'stale';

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
}

export interface GuardianEvent {
  at: number;
  venue: LiveVenue;
  kind: GuardianEventKind;
  usagePct: number | null;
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

export interface MarginGuardianDeps {
  now: () => number;
  store?: Pick<VarLighterStore, 'state' | 'saveLiveState'>;
  maxAgeMs: number;
  refreshTimeoutMs?: number;
  activeVenues: () => LiveVenue[];
  accounts: () => DexAccounts;
  readAccount: (venue: LiveVenue) => GuardianAccountRead | null;
  /** L091：每轮巡检发起减仓前必须先强制刷新最新账户快照。 */
  refreshAccounts: (signal: AbortSignal) => Promise<void>;
  openPositions: () => readonly LivePosition[];
  requestClosePosition: (positionId: string, reason: 'margin_guardian', at: number) => boolean;
  onAuditEvent?: (event: GuardianEvent) => void;
  log?: (line: string) => void;
}

const MAX_RECENT_EVENTS = 20;
const TRIGGERED_POOLS_KEY = 'guardianTriggeredPools';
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
  // 快照是否可用和风险是否已经触发分别记录。只有新鲜的恢复读数或显式停用可以解除。
  const triggered = new Set(deps.store?.state<string[]>(TRIGGERED_POOLS_KEY) ?? []);
  let pendingSave = false;
  function persistRisk(): void {
    if (!deps.store || !pendingSave) return;
    try {
      deps.store.saveLiveState(TRIGGERED_POOLS_KEY, [...triggered], deps.now());
      pendingSave = false;
    } catch (error) {
      deps.log?.(`varlighter: 保证金守卫触发记录写入失败，下轮重试：${String(error)}`);
    }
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
      if (triggered.size) {
        triggered.clear();
        pendingSave = true;
      }
    }
    persistRisk();
  }

  function blockReason(config: ArbConfig, venue: LiveVenue): string | null {
    const settings = guardianSettingsFrom(config);
    if (!isActive(config)) return null;
    const time = deps.now();
    const pools = resolvePoolsNow();
    const pool = pools.find(p => p.venues.includes(venue));
    if (!pool) {
      return `保证金守卫：${VENUE_NAMES[venue]} 账户快照未就绪或凭据异常，已暂停新开仓（只减仓）`;
    }
    const state = effectivePoolState(pool, time);
    if (state.status === 'normal') return null;
    if (state.status === 'stale') {
      return `保证金守卫：${VENUE_NAMES[venue]} 账户快照过期或拉取失败，已暂停新开仓（只减仓）`;
    }
    const pctText = state.usagePct !== null ? `${state.usagePct.toFixed(1)}%` : '未知';
    return `保证金守卫触发（${VENUE_NAMES[venue]} 使用率 ${pctText}，恢复线 ≤ ${settings.recoverPct}%），已暂停新开仓`;
  }

  function alerts(config: ArbConfig): { key: string; text: string }[] {
    const settings = guardianSettingsFrom(config);
    if (!isActive(config)) return [];
    const time = deps.now();
    const out: { key: string; text: string }[] = [];
    for (const pool of resolvePoolsNow()) {
      const state = effectivePoolState(pool, time);
      if (state.status === 'normal') continue;
      if (!state.initialized && lastCheckAt === null) continue;
      if (state.status === 'stale') {
        out.push({
          key: `guardian:stale:${pool.poolKey}`,
          text: `【保证金守卫告警】${VENUE_NAMES[pool.primaryVenue]} 账户快照过期或拉取失败（${state.error ?? '快照超时'}），已拦截新开仓且不盲平仓`,
        });
      } else {
        out.push({
          key: `guardian:triggered:${pool.poolKey}`,
          text: `【保证金守卫减仓】${VENUE_NAMES[pool.primaryVenue]} 保证金使用率 ${state.usagePct !== null ? state.usagePct.toFixed(1) : '?'}%（触发 ${settings.triggerPct}% / 恢复 ${settings.recoverPct}%），已拦截新开仓`,
        });
      }
    }
    return out;
  }

  function view(config: ArbConfig, time = deps.now()): ArbGuardianView {
    const settings = guardianSettingsFrom(config);
    const active = isActive(config);
    const pools = resolvePoolsNow();
    const activeVenues: GuardianVenueView[] = [];
    const blockedVenues: LiveVenue[] = [];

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
        const status: GuardianVenueStatus = !active
          ? 'normal'
          : effective!.status !== 'normal'
            ? effective!.status
            : (!pool.unified && staleRead ? 'stale' : 'normal');
        if (active && status !== 'normal') blockedVenues.push(venue);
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
            ? (status === 'stale' ? (effective?.error ?? read?.error ?? '账户快照过期或未就绪') : (runtime?.error ?? read?.error ?? null))
            : (read?.error ?? null),
        });
      }
    }
    return {
      enabled: active,
      triggerPct: settings.triggerPct,
      recoverPct: settings.recoverPct,
      intervalSec: settings.intervalSec,
      lastCheckAt,
      activeVenues,
      blockedVenues,
      recentEvents: [...recentEvents],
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
      persistRisk();

      // 所有池先锁存，再尝试减仓。持仓保存失败仍需处理其余池，同一切片本轮最多申请一次。
      const attempted = new Set<string>();
      const closingVenues = new Set<LiveVenue>();
      const errors: unknown[] = [];
      for (const pool of pools) {
        if (cycleOutcomes.get(pool.stateKey) !== 'triggered') continue;
        const at = deps.now();
        if (parentSignal.aborted || configEpoch !== epochAtStart) break;
        const state = effectivePoolState(pool, at);
        if (state.status !== 'triggered' || pool.venues.some(venue => closingVenues.has(venue))) continue;
        const positions = deps.openPositions();
        if (positions.some(pos => pos.state === 'closing' && pos.closeReason === 'margin_guardian'
          && (pool.venues.includes(pos.a.venue) || pool.venues.includes(pos.b.venue)))) continue;
        const target = pickGuardianUnwindClip(positions.filter(pos => !attempted.has(pos.id)), pool.venues);
        if (!target) continue;
        attempted.add(target.id);
        try {
          if (!deps.requestClosePosition(target.id, 'margin_guardian', at)) continue;
        } catch (error) {
          errors.push(error);
          continue;
        }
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

  return { runCycle, blockReason, alerts, view, syncConfig };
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
