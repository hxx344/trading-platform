/** Only display reads participate. The server still authenticates and produces the current view on every request. */
export const READ_CACHE = 'x-pa-read-cache';
export const READ_VERSION = 'x-pa-read-version';
export const READ_BASE = 'x-pa-read-base';

const displayGets = [
  /^\/api\/monitor\/(?:oil|goldoil|hynix|anthropic)\/quote$/,
  /^\/api\/monitor\/(?:oil|hynix)\/(?:funding|exchanges\/[a-z]{1,20}(?:\/funding-history)?)$/,
  /^\/api\/monitor\/perpetual\/(?:quote|summary|fx|paper|screen-meta)$/,
  /^\/api\/asset\/(?:positions|fills|state|ledger|period|history|daily-changes|withdrawals|cash-flows)$/,
  /^\/api\/(?:oil\/pnl|options\/(?:performance|iv)|logs(?:\/problems)?)$/,
  // The page reads these every 2 and 5 seconds, and between two reads the lists mostly stay as they were.
  /^\/api\/news(?:\/moves)?$/,
  /^\/api\/var-screener(?:\/(?:screen|funding-stats|history))?$/,
  /^\/api\/apyx(?:\/history)?$/,
  /^\/api\/cap-yt(?:\/history)?$/,
  /^\/api\/token-regime\/(?:state|detail|alpha-control)$/,
  /^\/api\/funding-arb\/(?:state|detail|multi-leg)$/,
  // Pure read-only historical/catalog/paper views (never live positions, balances, pending orders, wallets, previews, or credential status).
  // Note: arb/history and active fundingbook/state advance timestamps and gain bandwidth savings via READ_BASE delta patches.
  /^\/api\/metrics\/(?:history|runtime)$/,
  /^\/api\/analytics\/(?:overview|attribution|execution)$/,
  /^\/api\/varlighter\/(?:arb\/history|scalp\/(?:telemetry|profit)|maker\/telemetry)$/,
  /^\/api\/fundingbook\/(?:state|round)$/,
  /^\/api\/native-spread\/symbols$/,
  /^\/api\/ticker-tape$/,
];
const displayPost = /^\/api\/monitor\/perpetual\/(?:metrics|funding-history|scanner-data|quality|depth-verify)$/;

export function isDisplayRead(method: string, path: string): boolean {
  if (method === 'GET') return displayGets.some(pattern => pattern.test(path));
  return method === 'POST' && displayPost.test(path);
}

// String lengths and copy offsets are UTF-16 code units on both sides.
export const MAX_VIEW_LENGTH = 1_048_576;
export const MAX_VIEW_PARTS = 2048;
export type ReadView = { text: string; version: string };
export type ViewPart = string | [offset: number, length: number];

export function versionLength(version: string | null): number {
  if (!version || !/^v1-[0-9a-f]{32}\.[0-9a-z]{1,5}$/.test(version)) return -1;
  const length = parseInt(version.slice(version.lastIndexOf('.') + 1), 36);
  return length > 0 && length <= MAX_VIEW_LENGTH ? length : -1;
}

interface CachedViewSlot {
  current: ReadView;
  previous?: ReadView;
  chars: number;
}

/** The browser retains only session memory. The executor uses the same bounds for its previous replies. */
export class ReadViewCache {
  private entries = new Map<string, CachedViewSlot>();
  private size = 0;
  private newest: CachedViewSlot | undefined;

  // Consecutive hits are already at the end of the LRU. Always look up the
  // key in entries so this hint can never serve an invalidated view.
  private touch(key: string, hit: CachedViewSlot): void {
    if (hit === this.newest) return;
    this.entries.delete(key);
    this.entries.set(key, hit);
    this.newest = hit;
  }

  get(key: string): ReadView | undefined {
    const hit = this.entries.get(key);
    if (hit) this.touch(key, hit);
    return hit?.current;
  }

  /** Finds either the latest view or the single prior baseline retained for concurrent multi-tab delta patching. */
  getVersion(key: string, version: string): ReadView | undefined {
    const hit = this.entries.get(key);
    if (!hit) return undefined;
    this.touch(key, hit);
    if (hit.current.version === version) return hit.current;
    if (hit.previous?.version === version) return hit.previous;
    return undefined;
  }

  delete(key: string): void {
    const old = this.entries.get(key);
    if (old) {
      if (old === this.newest) this.newest = undefined;
      this.size -= old.chars;
      this.entries.delete(key);
    }
  }

  set(key: string, view: ReadView): void {
    if (view.text.length > MAX_VIEW_LENGTH || key.length > 32_768) {
      this.delete(key);
      return;
    }
    const old = this.entries.get(key);
    if (old?.current.version === view.version) {
      this.touch(key, old);
      return;
    }
    const previous = old && view.text.length + old.current.text.length <= 2 * MAX_VIEW_LENGTH
      ? old.current
      : undefined;
    this.delete(key);
    const chars = key.length + view.text.length + (previous ? previous.text.length : 0);
    this.newest = previous ? { current: view, previous, chars } : { current: view, chars };
    this.entries.set(key, this.newest);
    this.size += chars;
    while (this.size > 4 * MAX_VIEW_LENGTH || this.entries.size > 64) this.delete(this.entries.keys().next().value!);
  }

  clear(): void { this.entries.clear(); this.newest = undefined; this.size = 0; }

  deletePrefix(prefix: string): void {
    for (const key of [...this.entries.keys()]) if (key.startsWith(prefix)) this.delete(key);
  }
}

export function readVersion(digestHex: string, length: number): string {
  return 'v1-' + digestHex.slice(0, 32) + '.' + length.toString(36);
}

export function restoreView(base: string, parts: unknown, length: number): string {
  if (!Array.isArray(parts) || parts.length > MAX_VIEW_PARTS || length < 1 || length > MAX_VIEW_LENGTH) throw Error('数据版本无效');
  const chunks: string[] = [];
  let total = 0;
  for (const part of parts) {
    let chunk: string;
    if (typeof part === 'string') chunk = part;
    else {
      if (!Array.isArray(part) || part.length !== 2) throw Error('增量数据无效');
      const [start, count] = part;
      if (!Number.isSafeInteger(start) || !Number.isSafeInteger(count) || start < 0 || count <= 0 || count > base.length - start) throw Error('增量区间无效');
      chunk = base.slice(start, start + count);
    }
    total += chunk.length;
    if (total > length) throw Error('数据长度无效');
    chunks.push(chunk);
  }
  if (total !== length) throw Error('数据长度无效');
  return chunks.join('');
}
