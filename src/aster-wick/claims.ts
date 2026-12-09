// Same-account L205 claims for an aster-wick engine that hedges on the oil Binance account (docs/aster-wick.md 22.2).
// The main thread is the only arbiter: the engine asks for symbols before it quotes, positions or hedges on them, and
// gives them back once nothing of its own is left there. The worker side talks to the arbiter over its MessagePort.

export type WickClaimReason = 'scan' | 'start' | 'autoResume' | 'cooldownResume';
export const WICK_CLAIM_REASONS: readonly WickClaimReason[] = ['scan', 'start', 'autoResume', 'cooldownResume'];

export interface WickClaimDenial { symbol: string; reason: string }
export interface WickClaimResult { granted: string[]; denied: WickClaimDenial[] }

/** What the engine needs from the arbiter. Absent for a dedicated Binance identity (no shared account). */
export interface WickL205Claims {
  /** Asks for the symbols; granted ones are already held by the arbiter when this resolves. Never rejects. */
  claim(symbols: readonly string[], reason: WickClaimReason, signal: AbortSignal): Promise<WickClaimResult>;
  /** Gives symbols back; idempotent. */
  release(symbols: readonly string[]): void;
  /**
   * Symbols other modules of the same Binance account hold now (executor contract locks, active native-spread rules,
   * Apyx), with the reason. Throws when the reading is stale or failed: the caller fails closed.
   */
  localBlocked(): Map<string, string>;
}

/** Uppercase contract name as the arbiter keys it. */
export const claimKey = (symbol: string): string => symbol.trim().toUpperCase();

/** Same normalization as the executor's native-spread check: a bare base asset maps to its USDT contract. */
export const claimUsdtKey = (symbol: string): string => {
  const sym = claimKey(symbol);
  return sym.endsWith('USDT') ? sym : `${sym}USDT`;
};

export const CLAIM_REPLY_TIMEOUT_MS = 5_000;
export const L205_LOCAL_STALE_MS = 3_000;

export type WorkerClaimMessage =
  | { type: 'claim'; id: number; symbols: string[]; reason: WickClaimReason }
  | { type: 'release'; symbols: string[] };

interface PendingClaim {
  id: number;
  symbols: string[];
  resolve(result: WickClaimResult): void;
  timer: ReturnType<typeof setTimeout>;
  signal: AbortSignal;
  onAbort: () => void;
}

/**
 * The worker's side of the claim protocol (docs/aster-wick.md 22.3). One claim in flight at a time; a claim without an
 * answer after 5 s counts as refused and its symbols are released right away (the port keeps order, so a late grant on
 * the main thread is undone by that release); a late answer is dropped by id. The local L205 reading is whatever the
 * main thread pushed last; older than 3 s or carrying an error, it throws.
 */
export class WorkerClaimsClient implements WickL205Claims {
  private readonly post: (message: WorkerClaimMessage) => void;
  private readonly now: () => number;
  private readonly replyTimeoutMs: number;
  private readonly staleMs: number;
  private seq = 0;
  private pending: PendingClaim | null = null;
  private local: { blocked: Map<string, string>; error: string | null; receivedAt: number; seq: number } | null = null;
  private closed = false;

  constructor(post: (message: WorkerClaimMessage) => void, options: { now?: () => number; replyTimeoutMs?: number; staleMs?: number } = {}) {
    this.post = post;
    this.now = options.now ?? Date.now;
    this.replyTimeoutMs = options.replyTimeoutMs ?? CLAIM_REPLY_TIMEOUT_MS;
    this.staleMs = options.staleMs ?? L205_LOCAL_STALE_MS;
  }

  claim(symbols: readonly string[], reason: WickClaimReason, signal: AbortSignal): Promise<WickClaimResult> {
    const list = [...new Set(symbols.map(claimKey))].filter(Boolean);
    const refuse = (why: string): WickClaimResult => ({ granted: [], denied: list.map(symbol => ({ symbol, reason: why })) });
    if (list.length === 0) return Promise.resolve({ granted: [], denied: [] });
    if (this.closed || signal.aborted) return Promise.resolve(refuse('Aster 接针正在停止，未申请同账户占用'));
    if (this.pending) return Promise.resolve(refuse('上一笔同账户占用申请仍在等待主线程裁决'));
    const id = ++this.seq;
    return new Promise<WickClaimResult>(resolve => {
      const giveUp = (why: string): void => {
        if (this.pending?.id !== id) return;
        this.finish();
        // Undo whatever the main thread may still grant for this id: it handles this release after the claim.
        this.release(list);
        resolve(refuse(why));
      };
      const timer = setTimeout(() => giveUp(`主线程 ${Math.round(this.replyTimeoutMs / 1000)} 秒内未裁决同账户占用（L205），本轮不启用`), this.replyTimeoutMs);
      timer.unref?.();
      const onAbort = () => giveUp('Aster 接针正在停止，同账户占用申请已撤回');
      signal.addEventListener('abort', onAbort, { once: true });
      this.pending = { id, symbols: list, resolve, timer, signal, onAbort };
      try {
        this.post({ type: 'claim', id, symbols: list, reason });
      } catch {
        // Nothing reached the main thread.
        this.finish();
        resolve(refuse('同账户占用申请无法发送到主线程'));
      }
    });
  }

  private finish(): void {
    const pending = this.pending;
    if (!pending) return;
    this.pending = null;
    clearTimeout(pending.timer);
    pending.signal.removeEventListener('abort', pending.onAbort);
  }

  /** The main thread's answer; dropped unless it answers the claim still waiting. */
  onReply(id: number, result: WickClaimResult): void {
    const pending = this.pending;
    if (!pending || pending.id !== id) return;
    this.finish();
    const asked = new Set(pending.symbols);
    const granted = result.granted.map(claimKey).filter(symbol => asked.has(symbol));
    const grantedSet = new Set(granted);
    const denied = pending.symbols.filter(symbol => !grantedSet.has(symbol)).map(symbol => ({
      symbol,
      reason: result.denied.find(d => claimKey(d.symbol) === symbol)?.reason ?? '主线程未批准同账户占用（L205）',
    }));
    pending.resolve({ granted, denied });
  }

  /** A push of the main thread's local L205 reading. Older pushes than the last one are ignored. */
  onLocal(seq: number, blocked: readonly (readonly [string, string])[], error: string | null): void {
    if (this.local && seq <= this.local.seq) return;
    this.local = { blocked: new Map(blocked.map(([symbol, reason]) => [claimKey(symbol), reason])), error, receivedAt: this.now(), seq };
  }

  release(symbols: readonly string[]): void {
    const list = [...new Set(symbols.map(claimKey))].filter(Boolean);
    if (list.length === 0) return;
    try { this.post({ type: 'release', symbols: list }); } catch { /* the main thread is gone; its claims freeze */ }
  }

  localBlocked(): Map<string, string> {
    const local = this.local;
    if (!local) throw new Error('尚未收到主线程推送的同账户 L205 占用');
    const age = this.now() - local.receivedAt;
    if (age > this.staleMs) throw new Error(`主线程同账户 L205 占用推送已中断 ${Math.round(age / 1000)} 秒`);
    if (local.error !== null) throw new Error(`主线程读取同账户 L205 占用失败：${local.error}`);
    return new Map(local.blocked);
  }

  /** The worker is stopping: a claim still waiting counts as refused. */
  close(): void {
    this.closed = true;
    const pending = this.pending;
    if (!pending) return;
    this.finish();
    this.release(pending.symbols);
    pending.resolve({ granted: [], denied: pending.symbols.map(symbol => ({ symbol, reason: 'Aster 接针正在停止' })) });
  }
}
