// Main-thread L205 claim arbiter for cex-wick (Gate + Bitget -> Binance).
// Claims are keyed by VenueSymbolKey (`gate:SYM` / `bitget:SYM`):
//   1. When Binance reuses `oil`, both Gate and Bitget share Binance within cex-wick (ref-counted across {gate, bitget});
//      Binance is only released back to oil/native-spread/apyx once NEITHER venue holds that symbol.
//   2. When Bitget (or Gate) reuses a platform account (`bitget-account.json`), that venue's claims also enforce
//      bidirectional exclusion against native-spread locks/rules on that venue without blocking the other catch venue.
import {
  claimKey,
  claimUsdtKey,
  normalizeVenueKey,
  type SerializedLocalBlocked,
  type WickClaimDenial,
  type WickClaimReason,
  type WickClaimResult,
  type WickClaimVenue,
  type WickLocalBlockedSnapshot,
} from '../cex-wick/claims.ts';
import { venueSymbolKey, type CatchVenueId, type VenueSymbolKey } from '../cex-wick/venues/types.ts';
import { sanitizeErrorText } from '../cex-wick/types.ts';
import type {
  L205BusySymbolsResult,
  L205CheckOrderQuotaInput,
  L205ConflictCheckResult,
  L205OrderQuotaLeg,
  L205QuotaCheckResult,
  L205QuotaReserveResult,
  L205ReserveOrderQuotaInput,
} from './l205-arbiter.ts';

export interface WickPlatformL205Arbiter {
  checkSymbolConflict(requesterModule: 'cex-wick', venue: string, accountKey: string, symbol: string): L205ConflictCheckResult;
  listBusySymbols(requesterModule: 'cex-wick', venue: string, accountKey?: string): L205BusySymbolsResult;
  checkOrderQuota?(input: L205CheckOrderQuotaInput): L205QuotaCheckResult;
  reserveOrderQuota?(input: L205ReserveOrderQuotaInput): L205QuotaReserveResult;
  releaseQuota?(reservationId: string): boolean;
  extendQuota?(reservationId: string, ttlMs?: number): boolean;
  checkStoreHealth?(): { ok: true } | { ok: false; code: 'l205_store_unavailable'; reason: string };
}

export interface WickQuotaBudgetSpec {
  readonly moduleNotionalUsd: number;
  readonly legs: readonly L205OrderQuotaLeg[];
  readonly excludeReservationId?: string;
}

export interface WickClaimLocalByVenue {
  binance: ReadonlyMap<string, string>;
  gate: ReadonlyMap<string, string>;
  bitget: ReadonlyMap<string, string>;
}

export interface WickClaimArbiterDeps {
  readLocal(): WickClaimLocalByVenue;
  scope?: () => { oilBinance: boolean; platformGate: boolean; platformBitget: boolean };
  platformArbiter?: WickPlatformL205Arbiter;
  accountKeys?: () => { binance?: string; gate?: string; bitget?: string };
  quotaBudget?: () => WickQuotaBudgetSpec | null;
  log(line: string): void;
  alert(text: string): void;
}

export interface WickHeldSymbolsByVenue {
  binance: Set<string>;
  gate: Set<string>;
  bitget: Set<string>;
}

function splitVenueKey(key: VenueSymbolKey): { venue: CatchVenueId; symbol: string } | null {
  const normalized = normalizeVenueKey(key);
  if (!normalized) return null;
  const idx = normalized.indexOf(':');
  return {
    venue: normalized.slice(0, idx) as CatchVenueId,
    symbol: normalized.slice(idx + 1),
  };
}

function findBlockedReason(map: ReadonlyMap<string, string>, symbol: string): string | null {
  return map.get(claimKey(symbol)) ?? map.get(claimUsdtKey(symbol)) ?? null;
}

export class WickClaimArbiter {
  private readonly deps: WickClaimArbiterDeps;
  private readonly held = new Set<VenueSymbolKey>();
  private readonly generationGranted = new Set<VenueSymbolKey>();

  constructor(deps: WickClaimArbiterDeps) {
    this.deps = deps;
  }

  heldKeys(): Set<VenueSymbolKey> {
    return new Set(this.held);
  }

  heldSymbols(): WickHeldSymbolsByVenue {
    const binance = new Set<string>();
    const gate = new Set<string>();
    const bitget = new Set<string>();
    for (const key of this.held) {
      const parsed = splitVenueKey(key);
      if (!parsed) continue;
      binance.add(parsed.symbol);
      if (parsed.venue === 'gate') gate.add(parsed.symbol);
      else bitget.add(parsed.symbol);
    }
    return { binance, gate, bitget };
  }

  has(key: VenueSymbolKey): boolean {
    const normalized = normalizeVenueKey(key);
    return normalized !== null && this.held.has(normalized);
  }

  hasSymbol(symbol: string): boolean {
    const sym = claimKey(symbol);
    return this.held.has(venueSymbolKey('gate', sym)) || this.held.has(venueSymbolKey('bitget', sym));
  }

  lookupLocal(local: WickClaimLocalByVenue, venue: CatchVenueId, symbol: string): string | null {
    const scope = this.deps.scope?.() ?? { oilBinance: true, platformGate: true, platformBitget: true };
    if (scope.oilBinance) {
      const binReason = findBlockedReason(local.binance, symbol);
      if (binReason) return binReason;
    }
    if (venue === 'gate' && scope.platformGate) {
      const gateReason = findBlockedReason(local.gate, symbol);
      if (gateReason) return gateReason;
    }
    if (venue === 'bitget' && scope.platformBitget) {
      const bitgetReason = findBlockedReason(local.bitget, symbol);
      if (bitgetReason) return bitgetReason;
    }
    if (this.deps.platformArbiter) {
      const keys = this.deps.accountKeys?.() ?? {};
      if (scope.oilBinance || keys.binance) {
        const binCheck = this.deps.platformArbiter.checkSymbolConflict('cex-wick', 'binance', keys.binance ?? '*', symbol);
        if (!binCheck.ok) return binCheck.reason ?? '同账户 Binance 标的 L205 冲突（fail-closed）';
      }
      const venueAcc = venue === 'gate' ? keys.gate : keys.bitget;
      const shouldCheckVenue = (venue === 'gate' && scope.platformGate)
        || (venue === 'bitget' && scope.platformBitget)
        || Boolean(venueAcc);
      if (shouldCheckVenue) {
        const venueCheck = this.deps.platformArbiter.checkSymbolConflict('cex-wick', venue, venueAcc ?? '*', symbol);
        if (!venueCheck.ok) return venueCheck.reason ?? `同账户 ${venue} 标的 L205 冲突（fail-closed）`;
      }
    }
    return null;
  }

  private mergePlatformInto(
    target: { binance: Map<string, string>; gate: Map<string, string>; bitget: Map<string, string> },
    scope: { oilBinance: boolean; platformGate: boolean; platformBitget: boolean },
  ): void {
    const platform = this.deps.platformArbiter;
    if (!platform) return;
    const keys = this.deps.accountKeys?.() ?? {};
    const mergeVenue = (venue: WickClaimVenue, accountKey: string | undefined, enabled: boolean) => {
      if (!enabled && !accountKey) return;
      const res = platform.listBusySymbols('cex-wick', venue, accountKey ?? '*');
      if (res.failClosed) {
        throw new Error(res.failClosedReason ?? `平台 L205 仲裁器 ${venue} 状态未知（fail-closed）`);
      }
      for (const [sym, reason] of res.symbols) {
        if (!target[venue].has(sym)) target[venue].set(sym, reason);
      }
    };
    mergeVenue('binance', keys.binance, scope.oilBinance);
    mergeVenue('gate', keys.gate, scope.platformGate);
    mergeVenue('bitget', keys.bitget, scope.platformBitget);
  }

  decide(keys: readonly VenueSymbolKey[], reason: WickClaimReason): WickClaimResult {
    const unique = [...new Set(keys.map(normalizeVenueKey).filter((item): item is VenueSymbolKey => item !== null))];
    let local: WickClaimLocalByVenue;
    try {
      local = this.deps.readLocal();
    } catch (cause) {
      const message = `同账户占用核对失败（L205 fail-closed）：${sanitizeErrorText(cause, 160)}`;
      this.deps.log(`cex-wick: ${message}`);
      return { granted: [], denied: unique.map(key => ({ key, reason: message })) };
    }
    const checkNewClaimQuota = (): string | null => {
      const platform = this.deps.platformArbiter;
      if (!platform) return null;
      const budget = this.deps.quotaBudget?.() ?? null;
      if (budget && platform.checkOrderQuota) {
        const res = platform.checkOrderQuota({
          module: 'cex-wick',
          moduleNotionalUsd: budget.moduleNotionalUsd,
          legs: budget.legs,
          ...(budget.excludeReservationId ? { excludeReservationId: budget.excludeReservationId } : {}),
        });
        return res.ok ? null : res.reason;
      }
      if (platform.checkStoreHealth) {
        const health = platform.checkStoreHealth();
        return health.ok ? null : health.reason;
      }
      return null;
    };

    const granted: VenueSymbolKey[] = [];
    const denied: WickClaimDenial[] = [];
    for (const key of unique) {
      if (this.held.has(key)) {
        granted.push(key);
        continue;
      }
      const parsed = splitVenueKey(key);
      if (!parsed) continue;
      let conflict: string | null;
      try {
        conflict = this.lookupLocal(local, parsed.venue, parsed.symbol) ?? checkNewClaimQuota();
      } catch (cause) {
        const message = `同账户占用核对失败（L205 fail-closed）：${sanitizeErrorText(cause, 160)}`;
        this.deps.log(`cex-wick: ${message}`);
        denied.push({ key, reason: message });
        continue;
      }
      if (conflict) {
        denied.push({ key, reason: conflict });
      } else {
        this.held.add(key);
        granted.push(key);
        if (!this.generationGranted.has(key)) {
          this.generationGranted.add(key);
          this.deps.log(`cex-wick: L205 占用已批准 ${key}（${reason}）`);
        }
      }
    }
    return { granted, denied };
  }

  release(keys: readonly VenueSymbolKey[]): void {
    for (const raw of keys) {
      const key = normalizeVenueKey(raw);
      if (!key) continue;
      if (this.held.delete(key)) {
        this.deps.log(`cex-wick: L205 占用已释放 ${key}`);
      }
    }
  }

  beginGeneration(): void {
    this.generationGranted.clear();
  }

  /**
   * Synchronously adopt claims inherited across a restart; overlap with another module is alarmed without breaking
   * existing live positions/orders.
   */
  ready(forcedKeys: readonly VenueSymbolKey[]): void {
    const normalized = forcedKeys.map(normalizeVenueKey).filter((item): item is VenueSymbolKey => item !== null);
    for (const key of normalized) this.held.add(key);
    this.reportOverlap(normalized);
  }

  /** Shrink held claims to unsettled ledger keys, optionally keeping all keys for specified dirty venues. */
  shrinkTo(keptKeys: readonly VenueSymbolKey[], preserveVenues?: ReadonlySet<CatchVenueId>): void {
    const keep = new Set(keptKeys.map(normalizeVenueKey).filter((item): item is VenueSymbolKey => item !== null));
    for (const key of [...this.held]) {
      const parsed = splitVenueKey(key);
      if (parsed && preserveVenues?.has(parsed.venue)) continue;
      if (!keep.has(key)) {
        this.held.delete(key);
        this.deps.log(`cex-wick: L205 占用已回收 ${key}`);
      }
    }
  }

  clear(): void {
    this.held.clear();
    this.generationGranted.clear();
  }

  localBlocked(): WickLocalBlockedSnapshot {
    const local = this.deps.readLocal();
    const scope = this.deps.scope?.() ?? { oilBinance: true, platformGate: true, platformBitget: true };
    const binance = new Map(local.binance);
    const gate = new Map(local.gate);
    const bitget = new Map(local.bitget);
    this.mergePlatformInto({ binance, gate, bitget }, scope);
    return {
      byVenue: { binance, gate, bitget } as Record<WickClaimVenue, Map<string, string>>,
      reasonFor: (venue, symbol) => this.lookupLocal({ binance, gate, bitget }, venue, symbol),
    };
  }

  localSnapshot(): { blocked: SerializedLocalBlocked; error: string | null } {
    try {
      const local = this.deps.readLocal();
      const scope = this.deps.scope?.() ?? { oilBinance: true, platformGate: true, platformBitget: true };
      const binance = new Map(scope.oilBinance ? local.binance : []);
      const gate = new Map(scope.platformGate ? local.gate : []);
      const bitget = new Map(scope.platformBitget ? local.bitget : []);
      this.mergePlatformInto({ binance, gate, bitget }, scope);
      return {
        blocked: {
          binance: [...binance.entries()],
          gate: [...gate.entries()],
          bitget: [...bitget.entries()],
        },
        error: null,
      };
    } catch (cause) {
      return {
        blocked: { binance: [], gate: [], bitget: [] },
        error: sanitizeErrorText(cause, 140),
      };
    }
  }

  private reportOverlap(forcedKeys: readonly VenueSymbolKey[]): void {
    if (forcedKeys.length === 0) return;
    let local: WickClaimLocalByVenue;
    try {
      local = this.deps.readLocal();
    } catch (cause) {
      this.deps.log(`cex-wick: 启动核对 L205 占用冲突失败：${sanitizeErrorText(cause, 140)}`);
      return;
    }
    const conflicts: string[] = [];
    for (const key of [...new Set(forcedKeys)]) {
      const parsed = splitVenueKey(key);
      if (!parsed) continue;
      const reason = this.lookupLocal(local, parsed.venue, parsed.symbol);
      if (reason) conflicts.push(`${key}（${reason}）`);
    }
    if (conflicts.length > 0) {
      const text = `CEX 接针重连后仍保留以下同账户占用的挂单/持仓，与执行器现有任务/规则重合：${conflicts.join('；')}。请勿再新增冲突委托并核实持仓`;
      this.deps.log(`cex-wick: ${text}`);
      this.deps.alert(`【CEX 接针同账户占用重叠】${text}`);
    }
  }
}
