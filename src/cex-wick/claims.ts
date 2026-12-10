// Multi-venue same-account L205 claims for a cex-wick engine.
// Claims are keyed by VenueSymbolKey (`gate:SYM` / `bitget:SYM`) so the main thread arbiter can ref-count
// shared Binance (`oil`) locks across {gate, bitget} while enforcing platform venue locks (e.g. bitget with native-spread).

import { type CatchVenueId, type VenueSymbolKey, venueSymbolKey } from './venues/types.ts';

const canonicalSymbol = (symbol: string): string => symbol.trim().toUpperCase();

export type WickClaimReason = 'scan' | 'start' | 'autoResume' | 'cooldownResume';
export const WICK_CLAIM_REASONS: readonly WickClaimReason[] = ['scan', 'start', 'autoResume', 'cooldownResume'];
export type WickClaimVenue = CatchVenueId | 'binance';

export interface WickClaimDenial { key: VenueSymbolKey; reason: string }
export interface WickClaimResult { granted: VenueSymbolKey[]; denied: WickClaimDenial[] }

export interface WickLocalBlockedSnapshot {
  byVenue: Record<WickClaimVenue, Map<string, string>>;
  reasonFor(venue: CatchVenueId, symbol: string): string | null;
}

export interface WickL205Claims {
  claim(keys: readonly VenueSymbolKey[], reason: WickClaimReason, signal: AbortSignal): Promise<WickClaimResult>;
  release(keys: readonly VenueSymbolKey[]): void;
  localBlocked(): WickLocalBlockedSnapshot;
}

export const claimKey = (symbol: string): string => canonicalSymbol(symbol);

export function normalizeVenueKey(key: VenueSymbolKey): VenueSymbolKey | null {
  const idx = key.indexOf(':');
  if (idx <= 0) return null;
  const venue = key.slice(0, idx);
  const symbol = key.slice(idx + 1).trim().toUpperCase();
  if ((venue !== 'gate' && venue !== 'bitget') || !symbol) return null;
  return venueSymbolKey(venue, symbol);
}

export const claimUsdtKey = (symbol: string): string => {
  const sym = claimKey(symbol);
  return sym.endsWith('USDT') ? sym : `${sym}USDT`;
};

export const CLAIM_REPLY_TIMEOUT_MS = 5_000;
export const L205_LOCAL_STALE_MS = 3_000;

export type WorkerClaimMessage =
  | { type: 'claim'; id: number; keys: VenueSymbolKey[]; reason: WickClaimReason }
  | { type: 'release'; keys: VenueSymbolKey[] };

export interface SerializedLocalBlocked {
  binance: readonly (readonly [string, string])[];
  gate: readonly (readonly [string, string])[];
  bitget: readonly (readonly [string, string])[];
}

interface PendingClaim {
  id: number;
  keys: VenueSymbolKey[];
  resolve(result: WickClaimResult): void;
  timer: ReturnType<typeof setTimeout>;
  signal: AbortSignal;
  onAbort: () => void;
}

export class WorkerClaimsClient implements WickL205Claims {
  private readonly post: (message: WorkerClaimMessage) => void;
  private readonly now: () => number;
  private readonly replyTimeoutMs: number;
  private readonly staleMs: number;
  private seq = 0;
  private pending: PendingClaim | null = null;
  private local: {
    byVenue: Record<WickClaimVenue, Map<string, string>>;
    error: string | null;
    receivedAt: number;
    seq: number;
  } | null = null;
  private closed = false;

  constructor(post: (message: WorkerClaimMessage) => void, options: { now?: () => number; replyTimeoutMs?: number; staleMs?: number } = {}) {
    this.post = post;
    this.now = options.now ?? Date.now;
    this.replyTimeoutMs = options.replyTimeoutMs ?? CLAIM_REPLY_TIMEOUT_MS;
    this.staleMs = options.staleMs ?? L205_LOCAL_STALE_MS;
  }

  claim(keys: readonly VenueSymbolKey[], reason: WickClaimReason, signal: AbortSignal): Promise<WickClaimResult> {
    const list = [...new Set(keys.map(normalizeVenueKey).filter((item): item is VenueSymbolKey => item !== null))];
    const refuse = (why: string): WickClaimResult => ({ granted: [], denied: list.map(key => ({ key, reason: why })) });
    if (list.length === 0) return Promise.resolve({ granted: [], denied: [] });
    if (this.closed || signal.aborted) return Promise.resolve(refuse('CEX 接针正在停止，未申请同账户占用'));
    if (this.pending) return Promise.resolve(refuse('上一笔同账户占用申请仍在等待主线程裁决'));
    const id = ++this.seq;
    return new Promise<WickClaimResult>(resolve => {
      const giveUp = (why: string): void => {
        if (this.pending?.id !== id) return;
        this.finish();
        this.release(list);
        resolve(refuse(why));
      };
      const timer = setTimeout(() => giveUp(`主线程 ${Math.round(this.replyTimeoutMs / 1000)} 秒内未裁决同账户占用（L205），本轮不启用`), this.replyTimeoutMs);
      timer.unref?.();
      const onAbort = () => giveUp('CEX 接针正在停止，同账户占用申请已撤回');
      signal.addEventListener('abort', onAbort, { once: true });
      this.pending = { id, keys: list, resolve, timer, signal, onAbort };
      try {
        this.post({ type: 'claim', id, keys: list, reason });
      } catch {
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

  onReply(id: number, result: WickClaimResult): void {
    const pending = this.pending;
    if (!pending || pending.id !== id) return;
    this.finish();
    const asked = new Set(pending.keys);
    const granted = result.granted
      .map(normalizeVenueKey)
      .filter((key): key is VenueSymbolKey => key !== null && asked.has(key));
    const grantedSet = new Set(granted);
    const denied = pending.keys.filter(key => !grantedSet.has(key)).map(key => ({
      key,
      reason: result.denied.find(d => normalizeVenueKey(d.key) === key)?.reason ?? '主线程未批准同账户占用（L205）',
    }));
    pending.resolve({ granted, denied });
  }

  onLocal(seq: number, blocked: SerializedLocalBlocked, error: string | null): void {
    if (this.local && seq <= this.local.seq) return;
    const toMap = (entries: readonly (readonly [string, string])[]) =>
      new Map(entries.map(([symbol, reason]) => [claimKey(symbol), reason]));
    this.local = {
      byVenue: {
        binance: toMap(blocked.binance),
        gate: toMap(blocked.gate),
        bitget: toMap(blocked.bitget),
      },
      error,
      receivedAt: this.now(),
      seq,
    };
  }

  release(keys: readonly VenueSymbolKey[]): void {
    const list = [...new Set(keys.map(normalizeVenueKey).filter((item): item is VenueSymbolKey => item !== null))];
    if (list.length === 0) return;
    try { this.post({ type: 'release', keys: list }); } catch { /* main thread gone */ }
  }

  localBlocked(): WickLocalBlockedSnapshot {
    const local = this.local;
    if (!local) throw new Error('尚未收到主线程推送的同账户 L205 占用');
    const age = this.now() - local.receivedAt;
    if (age > this.staleMs) throw new Error(`主线程同账户 L205 占用推送已中断 ${Math.round(age / 1000)} 秒`);
    if (local.error !== null) throw new Error(`主线程读取同账户 L205 占用失败：${local.error}`);
    const binance = new Map(local.byVenue.binance);
    const gate = new Map(local.byVenue.gate);
    const bitget = new Map(local.byVenue.bitget);
    return {
      byVenue: { binance, gate, bitget },
      reasonFor(venue: CatchVenueId, symbol: string): string | null {
        const key = claimKey(symbol);
        return binance.get(key) ?? (venue === 'gate' ? gate.get(key) : bitget.get(key)) ?? null;
      },
    };
  }

  close(): void {
    this.closed = true;
    const pending = this.pending;
    if (!pending) return;
    this.finish();
    this.release(pending.keys);
    pending.resolve({ granted: [], denied: pending.keys.map(key => ({ key, reason: 'CEX 接针正在停止' })) });
  }
}
