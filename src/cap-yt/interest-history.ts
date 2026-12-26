import { CAP_YT_CAMPAIGN, CAP_YT_CONTRACTS as contracts, CAP_YT_URLS } from './contracts.ts';

type Row = Record<string, unknown>;
type Block = { number: number; hash: string; at: number };
export type HistoryReader = {
  get: (url: string) => Promise<unknown>;
  rpc: (method: string, params: unknown[]) => Promise<unknown>;
  signal: AbortSignal;
};

const word = (v: unknown): v is string => typeof v === 'string' && /^0x[a-f0-9]{64}$/.test(v);
const record = (v: unknown): v is Row => v !== null && typeof v === 'object' && !Array.isArray(v);
const invalid = (): never => { throw new Error('底息交易历史待核'); };
function uint(v: unknown): number {
  if (typeof v !== 'string' || !/^0x[0-9a-f]+$/i.test(v) || !Number.isSafeInteger(Number(v))) return invalid();
  return Number(v);
}

// One complete market page per wallet. Never interpret overflow, truncation or an upstream error as zero.
async function walletHistory(reader: HistoryReader, address: string) {
  const url = new URL(CAP_YT_URLS.pendleTransactions);
  url.search = new URLSearchParams({ user: address, chainId: '1', limit: '1000', market: contracts.market }).toString();
  const page = await reader.get(url.href);
  if (!record(page) || !Array.isArray(page.results) || page.total !== page.results.length || page.total > 1000) return invalid();
  const claims = new Map<string, number>();
  for (const row of page.results) {
    if (!record(row) || row.chainId !== 1 || typeof row.user !== 'string' || row.user.toLowerCase() !== address
      || typeof row.market !== 'string' || row.market.toLowerCase() !== contracts.market
      || !word(row.txHash) || typeof row.action !== 'string' || typeof row.timestamp !== 'string') return invalid();
    const at = Date.parse(row.timestamp);
    if (!Number.isSafeInteger(at)) return invalid();
    if (row.action !== 'redeemYtYield' || at < CAP_YT_CAMPAIGN.startMs) continue;
    if (claims.has(row.txHash) && claims.get(row.txHash) !== at) return invalid();
    claims.set(row.txHash, at);
  }
  return claims;
}

function eventKey(row: Row) {
  if (!word(row.transactionHash) || !word(row.blockHash) || !word(row.data) || !Array.isArray(row.topics)
    || row.topics.length !== 2 || !word(row.topics[1]) || !row.topics[1].startsWith('0x' + '0'.repeat(24))) return invalid();
  return [uint(row.blockNumber), row.blockHash, row.transactionHash, uint(row.logIndex), row.topics[1], row.data].join('/');
}

/** Pendle identifies candidate transactions but has no indexed-through height. Cross-check the historical
 * prefix with the contract-wide event index (no wallet sent), then leave the recent tail to mainnet RPC. */
export async function verifiedHistory(reader: HistoryReader, owners: ReadonlyMap<string, string>, topic: string,
  start: Block, tip: Block, block: (height: number) => Promise<Block>) {
  if (owners.size > 12) return invalid();
  const users = [...owners.keys()];
  const histories = new Map<string, Map<string, number>>();
  const api = CAP_YT_URLS.ethereumEvents + '?';
  const [index, wallets] = await Promise.allSettled([
    reader.get(api + 'module=proxy&action=eth_blockNumber'),
    (async () => {
      for (let i = 0; i < users.length; i += 3) {
        reader.signal.throwIfAborted();
        await Promise.all(users.slice(i, i + 3).map(async user => {
          histories.set(user, await walletHistory(reader, '0x' + user.slice(-40)));
        }));
      }
    })(),
  ]);
  if (wallets.status === 'rejected' || index.status === 'rejected') return invalid();
  const indexed = index.value;
  if (!record(indexed)) return invalid();
  const last = Math.min(uint(indexed.result), tip.number) - 96;
  if (last <= start.number) return invalid();
  // A full first page is not evidence of a complete range. Page only the public market
  // events, never send a wallet to the independent index. Repeated/truncated pages fail closed.
  async function marketEvents() {
    const all: Row[] = [];
    const seen = new Set<string>();
    for (let page = 1; page <= 8; page++) {
      reader.signal.throwIfAborted();
      const events = await reader.get(api + 'module=logs&action=getLogs&fromBlock=' + (start.number + 1) + '&toBlock=' + last
        + '&address=' + contracts.yt + '&topic0=' + topic + '&page=' + page + '&offset=1000');
      if (!record(events) || events.status !== '1' || events.message !== 'OK' || !Array.isArray(events.result)
        || !events.result.length || events.result.length > 1000) return invalid();
      for (const row of events.result) {
        if (!record(row)) return invalid();
        const key = uint(row.blockNumber) + '/' + uint(row.logIndex);
        if (seen.has(key)) return invalid();
        seen.add(key);
        all.push(row);
      }
      if (events.result.length < 1000) return all;
    }
    return invalid();
  }
  const [end, marker, events] = await Promise.all([
    block(last),
    reader.get(api + 'module=proxy&action=eth_getBlockByNumber&tag=0x' + last.toString(16) + '&boolean=false'),
    marketEvents(),
  ]);
  if (end.at <= start.at || end.at >= tip.at || !record(marker) || !record(marker.result)
    || uint(marker.result.number) !== last || marker.result.hash !== end.hash || uint(marker.result.timestamp) * 1000 !== end.at) return invalid();

  const expected = new Set<string>();
  const transactions = new Map<string, number>();
  for (const [owner, history] of histories) {
    for (const [hash, at] of history) {
      if (at <= start.at || at > end.at) continue;
      if (transactions.has(hash) && transactions.get(hash) !== at) return invalid();
      transactions.set(hash, at);
      expected.add(hash + owner);
    }
  }
  if (transactions.size > 24) return invalid();
  const indexedEvents = new Set<string>();
  for (const row of events) {
    if (!record(row) || row.address !== contracts.yt || !Array.isArray(row.topics) || row.topics[0] !== topic
      || row.removed === true || uint(row.blockNumber) <= start.number || uint(row.blockNumber) > last) return invalid();
    const key = eventKey(row);
    if (!owners.has(row.topics[1]) || BigInt(String(row.data)) === 0n) continue;
    indexedEvents.add(key);
  }

  const logs: Row[] = [];
  const hashes = [...transactions.keys()];
  for (let i = 0; i < hashes.length; i += 3) {
    reader.signal.throwIfAborted();
    await Promise.all(hashes.slice(i, i + 3).map(async hash => {
      const receipt = await reader.rpc('eth_getTransactionReceipt', [hash]);
      if (!record(receipt) || receipt.transactionHash !== hash || receipt.status !== '0x1'
        || !word(receipt.blockHash) || !Array.isArray(receipt.logs)) return invalid();
      const height = uint(receipt.blockNumber);
      if (height <= start.number || height > last) return invalid();
      const canonical = await block(height);
      if (canonical.hash !== receipt.blockHash || canonical.at !== transactions.get(hash)) return invalid();
      for (const row of receipt.logs) {
        if (!record(row)) return invalid();
        if (row.address !== contracts.yt || !Array.isArray(row.topics) || row.topics[0] !== topic) continue;
        if (row.removed !== false || row.transactionHash !== hash || row.blockHash !== canonical.hash
          || uint(row.blockNumber) !== height) return invalid();
        const key = eventKey(row);
        if (!owners.has(row.topics[1]) || BigInt(String(row.data)) === 0n) continue;
        if (!indexedEvents.delete(key)) return invalid();
        expected.delete(hash + row.topics[1]);
        logs.push(row);
      }
    }));
  }
  if (expected.size || indexedEvents.size) return invalid();
  return { end, logs };
}
