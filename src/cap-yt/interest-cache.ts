import { createHash } from 'node:crypto';
import { CAP_YT_CAMPAIGN as campaign, CAP_YT_CONTRACTS as contracts } from './contracts.ts';

export interface InterestStorage {
  readInterest(key: string): string | null;
  writeInterest(key: string, data: string | null): void;
}
export type InterestPoint = { number: number; hash: string; at: number; amount: string; indexed: boolean };
type Saved = { progress: InterestPoint; complete: InterestPoint | null };
const digest = (s: string) => createHash('sha256').update(s).digest('hex');
const identity = (address: string) => digest(['v1', contracts.chainId, contracts.market, contracts.yt,
  campaign.startMs, campaign.maturityMs, address.toLowerCase()].join('/'));

function valid(p: InterestPoint) {
  return p && Number.isSafeInteger(p.number) && p.number > 0 && /^0x[a-f0-9]{64}$/.test(p.hash)
    && Number.isSafeInteger(p.at) && p.at >= campaign.startMs && typeof p.indexed === 'boolean'
    && typeof p.amount === 'string' && /^\d{1,80}$/.test(p.amount) && Number.isFinite(Number(p.amount));
}

// Only the digest and exact integer totals survive a poll. A partial cursor is resumable but
// never a balance. Keep the previous fully reconciled amount separately until the tip is reached.
export function createInterestCache(store: InterestStorage) {
  const memory = new Map<string, Saved | null>();
  function save(key: string, row: Saved | null) {
    if (!memory.has(key) && memory.size >= 512) memory.delete(memory.keys().next().value!);
    memory.set(key, row);
    const body = row && JSON.stringify(row);
    store.writeInterest(key, body && JSON.stringify({ body, checksum: digest(key + body) }));
  }
  function load(address: string): Saved | null {
    const key = identity(address);
    if (memory.has(key)) return memory.get(key) ?? null;
    const text = store.readInterest(key);
    if (!text) return null;
    try {
      const { body, checksum } = JSON.parse(text);
      if (typeof body !== 'string' || digest(key + body) !== checksum) return null;
      const row = JSON.parse(body) as Saved;
      const { progress: p, complete: c } = row;
      if (!valid(p) || (c !== null && (!valid(c) || c.number > p.number || c.at > p.at
        || BigInt(c.amount) > BigInt(p.amount) || (c.number === p.number && (c.hash !== p.hash || c.amount !== p.amount))))) return null;
      if (memory.size < 512) memory.set(key, row);
      return row;
    } catch { return null; }
  }
  return {
    load,
    clear(address: string) { save(identity(address), null); },
    advance(address: string, point: InterestPoint, complete: boolean) {
      if (!valid(point)) return;
      const last = load(address);
      if (last?.progress.hash === point.hash && last.progress.number === point.number
        && (!complete || last.complete?.hash === point.hash)) return;
      save(identity(address), { progress: point, complete: complete ? point : last?.complete ?? null });
    },
  };
}
export type InterestCache = ReturnType<typeof createInterestCache>;
