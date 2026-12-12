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
const positionNotional = (pos: LivePosition): number => pos.strategy?.notionalUsd ?? (pos.plan.qty * pos.plan.limit);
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
 * - Hyperliquid unifiedAccount 下全账户可用余额来自共享现货账本，单 DEX 的 marginUsed 不含其他 HIP-3 盘占用，
 *   因此按 max(equity - available, marginUsed ?? 0) 反映全池真实占用，防止单盘空仓漏报；
 * - 其余模式（separate / Lighter / RH）按 (marginUsed ?? (equity - available)) / equity * 100 夹紧至 [0, 100]。 */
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
  const marginUsed = snapshot.accountMode === 'unifiedAccount'
    ? (finiteMargin !== null ? Math.max(derivedMargin, finiteMargin) : derivedMargin)
    : (finiteMargin !== null ? finiteMargin : derivedMargin);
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

  // 对外 poolKey 保持原样。内部按真实账户区分 Lighter/RH，同一统一账户只保存一份触发状态。
  function resolvePoolsNow() {
    const accounts = deps.accounts(), venues = deps.activeVenues();
    const modes = {
      entropy: deps.readAccount('entropy')?.snapshot?.accountMode,
      xyz: deps.readAccount('xyz')?.snapshot?.accountMode,
    };
    const ent = accounts.entropy?.address, xyz = accounts.xyz?.address ?? ent;
    // 重启或两路都未读到模式时仍按已触发的同址共享池拦截，等统一模式的新鲜快照再决策。
    if (!modes.entropy && !modes.xyz && ent && xyz?.toLowerCase() === ent.toLowerCase() && triggered.has(`hl:${hlPoolHash(ent)}`)) {
      modes.entropy = 'unifiedAccount';
    }
    return resolveGuardianPools(accounts, venues, modes).map(pool => {
      const venue = pool.primaryVenue;
      if (venue === 'lighter' || venue === 'rh') {
        return { ...pool, stateKey: `${venue}:${accountHashOf(venue, accounts)}`, unified: false };
      }
      const address = venue === 'entropy' ? ent : xyz;
      const wallet = address && `hl:${hlPoolHash(address)}`;
      const unified = Boolean(wallet && (pool.poolKey === wallet || modes[venue] === 'unifiedAccount'
        || (!modes[venue] && triggered.has(wallet))));
      return { ...pool, stateKey: unified && wallet ? wallet : pool.poolKey, unified };
    });
  }

  function runtimeFor(key: string): PoolRuntimeState | undefined {
    return poolState.get(key) ?? (triggered.has(key) ? {
      status: 'stale', usagePct: null, equityUsd: null, availableUsd: null,
      marginUsedUsd: null, snapshotAt: null, error: '已触发保护，等待重新核对账户',
    } : undefined);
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
    const pools = resolvePoolsNow();
    const pool = pools.find(p => p.venues.includes(venue));
    const state = pool ? runtimeFor(pool.stateKey) : undefined;
    if (!state || state.status === 'normal') return null;
    if (state.status === 'stale') {
      return `保证金守卫：${VENUE_NAMES[venue]} 账户快照过期或拉取失败，已暂停新开仓（只减仓）`;
    }
    const pctText = state.usagePct !== null ? `${state.usagePct.toFixed(1)}%` : '未知';
    return `保证金守卫触发（${VENUE_NAMES[venue]} 使用率 ${pctText}，恢复线 ≤ ${settings.recoverPct}%），已暂停新开仓`;
  }

  function alerts(config: ArbConfig): { key: string; text: string }[] {
    const settings = guardianSettingsFrom(config);
    if (!isActive(config)) return [];
    const out: { key: string; text: string }[] = [];
    for (const pool of resolvePoolsNow()) {
      const state = runtimeFor(pool.stateKey);
      if (!state || state.status === 'normal') continue;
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
      const runtime = active ? runtimeFor(pool.stateKey) : undefined;
      for (const venue of pool.venues) {
        const read = deps.readAccount(venue) ?? (venue !== pool.primaryVenue ? deps.readAccount(pool.primaryVenue) : null);
        const computed = computeMarginUsagePct(read?.snapshot);
        const sharedWith = venue !== pool.primaryVenue ? pool.primaryVenue : null;
        const staleRead = active && (
          !read || read.at === null || read.snapshot === null || read.error !== null || time - read.at > deps.maxAgeMs
        );
        const status: GuardianVenueStatus = !active
          ? 'normal'
          : runtime?.status ?? (staleRead ? 'stale' : 'normal');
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
          error: active ? (runtime?.error ?? read?.error ?? null) : (read?.error ?? null),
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
      const pools = resolvePoolsNow();
      const activePoolKeys = new Set(pools.map(p => p.stateKey));
      for (const key of poolState.keys()) {
        if (!activePoolKeys.has(key)) poolState.delete(key);
      }

      const openList = deps.openPositions();
      for (const pool of pools) {
        const prev = poolState.get(pool.stateKey);
        const wasTriggered = triggered.has(pool.stateKey);
        const prevStatus: GuardianVenueStatus = prev?.status ?? 'normal';
        const candidateReads = pool.venues.map(v => ({ venue: v, read: deps.readAccount(v) }));
        const freshReads = candidateReads
          .filter(item =>
            !refreshFailed
            && item.read !== null
            && item.read.snapshot !== null
            && item.read.at !== null
            && item.read.error === null
            && item.read.at <= time
            && time - item.read.at <= deps.maxAgeMs
            && item.read.at >= cycleStartedAt - 1)
          .sort((a, b) => (a.venue === pool.primaryVenue ? -1 : b.venue === pool.primaryVenue ? 1 : b.read!.at! - a.read!.at!));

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
        const fallbackErr = refreshErrMsg
          ?? (modeConflict ? '同址账户模式不一致，等待重新核对' : null)
          ?? candidateReads.map(c => c.read?.error).find(Boolean)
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

        if (nextStatus === 'triggered' && !wasTriggered) {
          triggered.add(pool.stateKey);
          pendingSave = true;
          persistRisk();
          pushEvent({
            at: time,
            venue: pool.primaryVenue,
            kind: 'triggered',
            usagePct: displayPct,
            note: `${VENUE_NAMES[pool.primaryVenue]} 保证金使用率 ${displayPct}% ≥ 触发阈值 ${settings.triggerPct}%，已拦截新开仓`,
          });
        } else if (nextStatus === 'normal' && wasTriggered) {
          triggered.delete(pool.stateKey);
          pendingSave = true;
          persistRisk();
          pushEvent({
            at: time,
            venue: pool.primaryVenue,
            kind: 'recovered',
            usagePct: displayPct,
            note: `${VENUE_NAMES[pool.primaryVenue]} 保证金使用率回落至 ${displayPct}%（≤ ${settings.recoverPct}%），解除拦截`,
          });
        }

        // L091：仅当强制重读后最新使用率仍处于触发态且严格高于恢复阈值时才发起 1 笔最大名义额 reduceOnly 减仓
        if (nextStatus === 'triggered' && usagePct > settings.recoverPct) {
          const poolTargetSet = new Set<LiveVenue>(pool.venues);
          const alreadyClosingGuardian = openList.some(pos =>
            pos.state === 'closing'
            && pos.closeReason === 'margin_guardian'
            && (poolTargetSet.has(pos.a.venue) || poolTargetSet.has(pos.b.venue)));
          if (!alreadyClosingGuardian) {
            const target = pickGuardianUnwindClip(openList, pool.venues);
            if (target && deps.requestClosePosition(target.id, 'margin_guardian', time)) {
              const notional = round2(positionNotional(target));
              pushEvent({
                at: time,
                venue: pool.primaryVenue,
                kind: 'unwind',
                usagePct: displayPct,
                positionId: target.id,
                pairKey: target.symbol,
                notionalUsd: notional,
                note: `触发 ${target.symbol}（${notional} USD）reduceOnly 减仓`,
              });
            }
          }
        }
      }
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
        const tickSig = anySignal([options.signal]);
        await options.onTick(tickSig);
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
