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

export interface WickClaimLocalByVenue {
  binance: ReadonlyMap<string, string>;
  gate: ReadonlyMap<string, string>;
  bitget: ReadonlyMap<string, string>;
}

export interface WickClaimArbiterDeps {
  readLocal(): WickClaimLocalByVenue;
  scope?: () => { oilBinance: boolean; platformGate: boolean; platformBitget: boolean };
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
    return null;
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
    const granted: VenueSymbolKey[] = [];
    const denied: WickClaimDenial[] = [];
    for (const key of unique) {
      if (this.held.has(key)) {
        granted.push(key);
        continue;
      }
      const parsed = splitVenueKey(key);
      if (!parsed) continue;
      const conflict = this.lookupLocal(local, parsed.venue, parsed.symbol);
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
    const binance = new Map(local.binance);
    const gate = new Map(local.gate);
    const bitget = new Map(local.bitget);
    return {
      byVenue: { binance, gate, bitget } as Record<WickClaimVenue, Map<string, string>>,
      reasonFor: (venue, symbol) => this.lookupLocal(local, venue, symbol),
    };
  }

  localSnapshot(): { blocked: SerializedLocalBlocked; error: string | null } {
    try {
      const local = this.deps.readLocal();
      const scope = this.deps.scope?.() ?? { oilBinance: true, platformGate: true, platformBitget: true };
      return {
        blocked: {
          binance: scope.oilBinance ? [...local.binance.entries()] : [],
          gate: scope.platformGate ? [...local.gate.entries()] : [],
          bitget: scope.platformBitget ? [...local.bitget.entries()] : [],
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
