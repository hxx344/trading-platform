// The main thread's arbiter of aster-wick claims on the oil Binance account (docs/aster-wick.md 22.2). Every decision
// runs synchronously on the main thread, like the native-spread and Apyx checks that read `held()`, so the two sides
// stay serialized even though the engine runs on its own thread: the engine only uses symbols listed here, and the
// other modules only open where a symbol is not listed.
import { claimKey, claimUsdtKey, type WickClaimResult } from '../aster-wick/claims.ts';
import { sanitizeErrorText } from '../aster-wick/types.ts';

export interface WickClaimArbiterDeps {
  /**
   * Symbols the other modules of the oil Binance account hold now, with the reason (executor contract locks, active
   * native-spread rules, Apyx). Throws when the executor database cannot be read: every claim is then refused.
   */
  readLocal(): Map<string, string>;
  log(line: string): void;
  /** One alert per symbol when a claim and another module's hold overlap (a path that bypassed the arbiter). */
  alert(text: string): void;
}

export interface WickL205LocalSnapshot {
  blocked: [string, string][];
  error: string | null;
}

export class WickClaimArbiter {
  private readonly deps: WickClaimArbiterDeps;
  private readonly held = new Set<string>();
  /** Granted to the current generation before its `ready` (its cold start); merged with its forced claims then. */
  private generationGranted = new Set<string>();
  private readonly overlapAlerted = new Set<string>();

  constructor(deps: WickClaimArbiterDeps) {
    this.deps = deps;
  }

  /** What the native-spread and Apyx checks treat as the engine's. */
  heldSymbols(): Set<string> {
    return new Set(this.held);
  }

  has(symbol: string): boolean {
    return this.held.has(claimKey(symbol)) || this.held.has(claimUsdtKey(symbol));
  }

  private lookup(local: Map<string, string>, symbol: string): string | undefined {
    return local.get(symbol) ?? local.get(claimUsdtKey(symbol));
  }

  /** Decides one claim. Granted symbols are held before this returns. */
  decide(symbols: readonly string[]): WickClaimResult {
    const list = [...new Set(symbols.map(claimKey))].filter(Boolean);
    let local: Map<string, string>;
    try {
      local = this.deps.readLocal();
    } catch (cause) {
      const why = `读取同账户 L205 占用失败，本次全部拒绝：${sanitizeErrorText(cause, 120)}`;
      return { granted: [], denied: list.map(symbol => ({ symbol, reason: why })) };
    }
    const granted: string[] = [];
    const denied: WickClaimResult['denied'] = [];
    for (const symbol of list) {
      const reason = this.lookup(local, symbol);
      if (reason !== undefined) {
        denied.push({ symbol, reason });
        continue;
      }
      this.held.add(symbol);
      this.generationGranted.add(symbol);
      granted.push(symbol);
    }
    return { granted, denied };
  }

  release(symbols: readonly string[]): void {
    for (const symbol of symbols) {
      const key = claimKey(symbol);
      this.held.delete(key);
      this.generationGranted.delete(key);
    }
  }

  /** A new engine generation is starting; what is held stays held until its `ready`. */
  beginGeneration(): void {
    this.generationGranted = new Set();
  }

  /**
   * The generation finished its cold start. Its holdings become the claims it was granted while starting plus the
   * symbols its ledger and quote slots already use: those exist already, so they are held without a decision, and an
   * overlap with another module is only reported (docs/aster-wick.md 22.2 item 7).
   */
  ready(forced: readonly string[]): void {
    const next = new Set(this.generationGranted);
    for (const symbol of forced) next.add(claimKey(symbol));
    this.held.clear();
    for (const symbol of next) this.held.add(symbol);
    this.generationGranted = new Set();
    let local: Map<string, string> | null = null;
    try { local = this.deps.readLocal(); } catch { local = null; }
    if (local) this.reportOverlap(local);
  }

  /** After the engine ended: hold only what its ledger still has open (read only). */
  shrinkTo(symbols: readonly string[]): void {
    const keep = new Set(symbols.map(claimKey));
    for (const symbol of [...this.held]) if (!keep.has(symbol)) this.held.delete(symbol);
    for (const symbol of keep) this.held.add(symbol);
    this.generationGranted = new Set();
  }

  clear(): void {
    this.held.clear();
    this.generationGranted = new Set();
    this.overlapAlerted.clear();
  }

  /** The local L205 reading itself, for an engine on the main thread (tests); throws when it cannot be read. */
  localBlocked(): Map<string, string> {
    const local = this.deps.readLocal();
    this.reportOverlap(local);
    return local;
  }

  /** The local L205 reading pushed to the worker every 250 ms; a read failure goes out as `error`. */
  localSnapshot(): WickL205LocalSnapshot {
    let local: Map<string, string>;
    try {
      local = this.deps.readLocal();
    } catch (cause) {
      return { blocked: [], error: sanitizeErrorText(cause, 120) };
    }
    this.reportOverlap(local);
    return { blocked: [...local.entries()].sort(([a], [b]) => a.localeCompare(b)), error: null };
  }

  private reportOverlap(local: Map<string, string>): void {
    for (const symbol of [...this.overlapAlerted]) {
      if (!this.held.has(symbol) || this.lookup(local, symbol) === undefined) this.overlapAlerted.delete(symbol);
    }
    for (const symbol of this.held) {
      const reason = this.lookup(local, symbol);
      if (reason === undefined || this.overlapAlerted.has(symbol)) continue;
      this.overlapAlerted.add(symbol);
      const text = `${symbol} 同时被 Aster 接针占用与「${reason}」使用同一 Binance 账户（有路径绕过了 L205 裁决），接针已停止在该标的挂新单，请人工核对两边持仓与委托`;
      this.deps.log(`aster-wick: ${text}`);
      try { this.deps.alert(`【Aster 接针 L205 冲突】${text}`); } catch { /* alert failure never blocks */ }
    }
  }
}
