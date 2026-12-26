import { createHash } from 'node:crypto';
import type { InterestCache } from './interest-cache.ts';
import { verifiedHistory, type HistoryReader } from './interest-history.ts';
import { CAP_YT_CAMPAIGN, CAP_YT_CONTRACTS } from './contracts.ts';

// IPYieldToken.RedeemInterest(address indexed user, uint256 interestOut)
export const REDEEM_INTEREST_TOPIC = '0x83a945bd12c713615b59a6e48a3467c05d1a7442350600d6f7fce6af9f7190e9';
const EXCHANGE_RATE = '0x3ba0b9a9';
const ONE = 10n ** 18n;
const WORD = /^0x[0-9a-f]{64}$/i;
const hex = (n: number) => '0x' + n.toString(16);
const record = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object';

export type InterestIssue = '余额区块待核' | '确认区块待核' | '历史日志待核' | '历史汇率待核' | '回溯超时' | '回溯节点不可用';

export class InterestUnavailable extends Error {
  readonly issue: InterestIssue;
  constructor(issue: InterestIssue) {
    super('未能核清底息历史或领取时汇率');
    this.issue = issue;
  }
}

export interface InterestScan {
  source?: 'pendle' | 'blocks';
  /** Internal only, like amounts. Do not serialize wallet keys. */
  byAddress?: ReadonlyMap<string, { source: 'pendle' | 'blocks'; through: number }>;
  through: number;
  head: number;
  finalizedBlock: number;
  finalizedHash?: string;
  finalizedAt: number;
  /** Only a complete scan can report zero. Never serialize this address-keyed map. */
  amounts: ReadonlyMap<string, number> | null;
}

type Rpc = (method: string, params: unknown[]) => Promise<unknown>;
type Block = { number: number; hash: string; at: number };

function uint(value: unknown): number {
  if (typeof value !== 'string' || !/^0x[0-9a-f]+$/i.test(value) || !Number.isSafeInteger(Number(value))) {
    throw new Error('底息区块或日志序号无效');
  }
  return Number(value);
}

export async function interestBlock(rpc: Rpc, height: number | 'latest' | 'finalized'): Promise<Block> {
  const row = await rpc('eth_getBlockByNumber', [typeof height === 'number' ? hex(height) : height, false]);
  if (!record(row) || typeof row.hash !== 'string' || !WORD.test(row.hash)) {
    throw new Error('底息区块不可用');
  }
  const number = uint(row.number);
  if (typeof height === 'number' && height !== number) throw new Error('底息区块高度无效');
  const at = uint(row.timestamp) * 1000;
  if (!Number.isSafeInteger(at) || at <= 0) throw new Error('底息区块时间无效');
  return { number, hash: row.hash.toLowerCase(), at };
}

class SplitRange extends Error {}

async function readRange(rpc: Rpc, from: number, end: Block, owners: ReadonlyMap<string, string>, maxBlocks: number) {
  // 小跨度节点并发读取至多四个连续子区间。只在每段都完整且边界复核通过后整体推进游标。
  const count = Math.ceil((end.number - from + 1) / maxBlocks);
  const parts = await Promise.allSettled(Array.from({ length: count }, async (_, i) => {
    const lo = from + i * maxBlocks;
    const hi = Math.min(end.number, lo + maxBlocks - 1);
    const rows = await rpc('eth_getLogs', [{
      address: CAP_YT_CONTRACTS.yt, topics: [REDEEM_INTEREST_TOPIC],
      fromBlock: hex(lo), toBlock: hex(hi),
    }]);
    if (!Array.isArray(rows)) throw new Error('底息历史响应异常');
    if (rows.length >= 1000) throw new SplitRange();
    for (const row of rows) {
      if (!record(row) || row.blockNumber == null) throw new Error('底息日志不完整');
      const height = uint(row.blockNumber);
      if (height < lo || height > hi) throw new Error('底息日志越界');
    }
    return rows;
  }));
  const logs = parts.flatMap(part => {
    if (part.status === 'rejected') throw part.reason;
    return part.value;
  });
  if (logs.length >= 1000) throw new SplitRange();
  return valueLogs(rpc, logs, end, owners);
}

async function valueLogs(rpc: Rpc, logs: unknown[], end: Block, owners: ReadonlyMap<string, string>, indexed = false) {
  const seen = new Map<string, string>();
  const claims = new Map<number, { hash: string; totals: Map<string, bigint> }>();
  for (const row of logs) {
    if (!record(row) || row.removed !== false || typeof row.address !== 'string'
      || row.address.toLowerCase() !== CAP_YT_CONTRACTS.yt || !Array.isArray(row.topics)
      || row.topics.length !== 2 || row.topics[0] !== REDEEM_INTEREST_TOPIC
      || typeof row.topics[1] !== 'string' || !/^0x0{24}[a-f0-9]{40}$/i.test(row.topics[1])
      || typeof row.blockHash !== 'string' || !WORD.test(row.blockHash)
      || typeof row.transactionHash !== 'string' || !WORD.test(row.transactionHash)
      || typeof row.data !== 'string' || !WORD.test(row.data)) throw new Error('底息日志不完整');
    const height = uint(row.blockNumber);
    const key = height + '/' + uint(row.logIndex);
    const hash = row.blockHash.toLowerCase();
    const fingerprint = hash + row.transactionHash + row.topics[1] + row.data;
    if (seen.get(key) === fingerprint) continue;
    if (seen.has(key)) throw new Error('底息日志冲突');
    seen.set(key, fingerprint);
    const addr = owners.get(row.topics[1].toLowerCase());
    if (!addr || BigInt(row.data) === 0n) continue;
    const entry = claims.get(height) ?? { hash, totals: new Map<string, bigint>() };
    if (entry.hash !== hash) throw new Error('底息区块冲突');
    entry.totals.set(addr, (entry.totals.get(addr) ?? 0n) + BigInt(row.data));
    claims.set(height, entry);
  }
  if (!indexed && claims.size > 4) throw new SplitRange();
  const amounts = new Map<string, bigint>();
  const entries = [...claims];
  for (let i = 0; i < entries.length; i += 4) await Promise.all(entries.slice(i, i + 4).map(async ([height, claim]) => {
    const eventBlock = height === end.number ? end : await interestBlock(rpc, height);
    if (claim.hash !== eventBlock.hash || eventBlock.at > end.at) throw new Error('底息区块已变化');
    if (eventBlock.at < CAP_YT_CAMPAIGN.startMs) return;
    // interestOut is net SY. Do not deduct the Pendle fee a second time or use today's rate.
    const rate = await rpc('eth_call', [
      { to: CAP_YT_CONTRACTS.sy, data: EXCHANGE_RATE }, { blockHash: claim.hash, requireCanonical: true },
    ]);
    if (typeof rate !== 'string' || !WORD.test(rate) || BigInt(rate) === 0n) throw new Error('底息历史汇率不可用');
    for (const [addr, sy] of claim.totals) {
      amounts.set(addr, (amounts.get(addr) ?? 0n) + sy * BigInt(rate) / ONE);
    }
  }));
  return amounts;
}

/** 单飞采集器私有的内存游标。只有整段日志和历史汇率都核清才提交该段。 */
function createGroupScanner(cache?: InterestCache) {
  let group = '';
  let cursor: Block | null = null;
  let indexed = false;
  let span = 10_000;
  let successes = 0;
  const totals = new Map<string, bigint>();
  return async (rpc: Rpc, addresses: readonly string[], balanceHeight: number, balanceAt: number, balanceHash: string,
    signal: AbortSignal, maxBlocks = 10_000, history?: (walletGroup: string) => HistoryReader | null): Promise<InterestScan> => {
    if (!Number.isSafeInteger(maxBlocks) || maxBlocks < 1) throw new Error('底息扫描跨度无效');
    if (!addresses.length || new Set(addresses).size !== addresses.length || addresses.some(a => !/^0x[a-f0-9]{40}$/.test(a))) {
      throw new Error('底息钱包无效');
    }
    // 跨轮只保留集合摘要和排序后的序号，不缓存钱包明文。
    const ordered = [...addresses].sort();
    const key = createHash('sha256').update(ordered.join(',')).digest('hex');
    if (key !== group) {
      group = key;
      totals.clear();
      cursor = null;
      indexed = false;
      if (cache) {
        for (const [i, address] of ordered.entries()) {
          const saved = cache.load(address)?.progress;
          if (!saved) continue;
          cursor = { number: saved.number, hash: saved.hash, at: saved.at };
          totals.set(String(i), BigInt(saved.amount));
          indexed ||= saved.indexed;
        }
      }
      span = 10_000;
      successes = 0;
    }
    if (await rpc('eth_chainId', []) !== '0x1' || !Number.isSafeInteger(balanceHeight) || balanceHeight <= 0
      || !Number.isSafeInteger(balanceAt)) throw new Error('底息链头无效');
    // 空日志无法自证所属分支。每个候选节点只回溯至自身已最终确认的块，绝不把未确认尾部写进游标。
    const balance = await interestBlock(rpc, balanceHeight);
    if (balance.at !== balanceAt || balance.hash !== balanceHash) throw new Error('底息链头不一致');
    const tip = await interestBlock(rpc, 'finalized');
    const { number: head, at: headAt, hash: headHash } = tip;
    if (head > balanceHeight || headAt > balanceAt || headAt < CAP_YT_CAMPAIGN.startMs
      || balanceAt - headAt > 30 * 60_000 || (cursor && cursor.number > head)) throw new Error('底息最终确认链头异常或滞后');
    const canonical = head === balanceHeight ? balance : await interestBlock(rpc, head);
    if (canonical.hash !== headHash || canonical.at !== headAt) throw new Error('底息最终确认块不一致');
    // 同高复用已核对的最终确认块，避免再次读取时切到另一分叉。
    if (cursor) {
      const prior = cursor.number === head ? tip : await interestBlock(rpc, cursor.number);
      if (prior.hash !== cursor.hash || prior.at !== cursor.at) {
        // A reorg invalidates all later results, including previously empty ranges.
        for (const address of ordered) cache?.clear(address);
        totals.clear();
        cursor = null;
      }
    }
    const persist = (end: Block) => {
      if (!cache || end.at < CAP_YT_CAMPAIGN.startMs) return;
      for (const [i, address] of ordered.entries()) {
        cache.advance(address, { ...end, indexed, amount: String(totals.get(String(i)) ?? 0n) }, end.number === head && end.hash === headHash);
      }
    };
    if (!cursor) {
      // 主网每个 12 秒时隙最多 1 块。验证下界确实早于活动，遗漏时隙不会截去起点。
      const before = head - Math.ceil((headAt - CAP_YT_CAMPAIGN.startMs) / 12_000) - 1;
      const start = await interestBlock(rpc, Math.max(0, before));
      if (start.at >= CAP_YT_CAMPAIGN.startMs) throw new Error('底息历史起点未核清');
      cursor = start;
      indexed = false;
    }
    const owners = new Map(ordered.map((a, i) => ['0x' + a.slice(2).padStart(64, '0'), String(i)]));
    const initialHeight = cursor.number;
    // Replace only the still-unread prefix. A failed lookup never advances the scanner or adds a partial credit.
    // A long pause can leave a large gap even after the initial indexed import.
    const reader = head - cursor.number > (indexed ? 2400 : 96) ? history?.(group) : null;
    if (reader) {
      try {
        const { end, logs } = await verifiedHistory(reader, owners, REDEEM_INTEREST_TOPIC, cursor, tip,
          height => interestBlock(reader.rpc, height));
        const delta = await valueLogs(reader.rpc, logs, end, owners, true);
        const [previous, current] = await Promise.all([
          interestBlock(reader.rpc, cursor.number), interestBlock(reader.rpc, end.number),
        ]);
        if (previous.hash !== cursor.hash || current.hash !== end.hash) throw new Error('底息区块已变化');
        reader.signal.throwIfAborted();
        signal.throwIfAborted();
        for (const [addr, amount] of delta) totals.set(addr, (totals.get(addr) ?? 0n) + amount);
        cursor = end;
        indexed = true;
        persist(end);
      } catch {
        signal.throwIfAborted();
      }
    }
    try {
      for (let step = 0; step < 6 && cursor.number < head; step++) {
        signal.throwIfAborted();
        const from = cursor.number + 1;
        const to = Math.min(head, from + Math.min(span, maxBlocks * 4) - 1);
        const end = to === head ? tip : await interestBlock(rpc, to);
        if (end.at <= cursor.at || end.at > tip.at) throw new Error('底息区块顺序异常');
        let delta: Map<string, bigint>;
        try {
          delta = await readRange(rpc, from, end, owners, maxBlocks);
        } catch (error) {
          if (from === to || !(error instanceof SplitRange || (error instanceof Error && /range|too many results|limit exceeded|413|response_limit/i.test(error.message)))) throw error;
          span = Math.ceil(Math.min(maxBlocks, to - from + 1) / 2);
          successes = 0;
          continue;
        }
        // 切换供应商或扫描期间发生重组时，不能将新分支的区间接到旧余额之后。
        const [previous, current] = await Promise.all([interestBlock(rpc, cursor.number), interestBlock(rpc, to)]);
        if (previous.hash !== cursor.hash || current.hash !== end.hash) throw new Error('底息回溯期间区块变化');
        signal.throwIfAborted();
        for (const [addr, amount] of delta) totals.set(addr, (totals.get(addr) ?? 0n) + amount);
        cursor = end;
        persist(end);
        if (to - from + 1 === span && ++successes >= 3) {
          span = Math.min(10_000, span * 2);
          successes = 0;
        }
      }
    } catch (error) {
      // 已提交部分区间后用尽本轮预算，仍可报告已核实进度。中断的区间留给下轮重读。
      if (!signal.aborted || cursor.number <= initialHeight) throw error;
    }
    if (cursor.number === head) persist(cursor);
    return {
      source: indexed ? 'pendle' : 'blocks',
      through: cursor.number, head: balanceHeight, finalizedBlock: head, finalizedHash: headHash, finalizedAt: headAt,
      amounts: cursor.number === head && cursor.hash === headHash
        ? new Map(ordered.map((a, i) => [a, Number(totals.get(String(i)) ?? 0n) / 1e18]))
        : null,
    };
  };
}

// Existing wallets resume from their own evidence. Importing a wallet must not force a new history
// lookup for all other wallets. Cohorts naturally converge to the same finalized block.
export function createInterestScanner(cache?: InterestCache) {
  if (!cache) return createGroupScanner();
  type Scan = ReturnType<typeof createGroupScanner>;
  let scanners = new Map<string, Scan>();
  return async (...args: Parameters<Scan>): Promise<InterestScan> => {
    const [rpc, addresses, height, at, hash, signal, maxBlocks, history] = args;
    if (!addresses.length || new Set(addresses).size !== addresses.length || addresses.some(a => !/^0x[a-f0-9]{40}$/.test(a))) {
      throw new Error('底息钱包无效');
    }
    const groups = new Map<string, string[]>();
    for (const address of addresses) {
      const point = cache.load(address)?.progress;
      const key = point ? [point.number, point.hash, point.at, point.indexed].join('/') : '';
      const group = groups.get(key) ?? [];
      group.push(address);
      groups.set(key, group);
    }
    // Keep the adaptive log span across polls for each active group. Forget groups that have
    // split, merged or left. A tight RPC limit must not restart the same six failed attempts.
    const active = [...groups.values()].map(group => {
      const key = createHash('sha256').update(group.sort().join(',')).digest('hex');
      return { key, group, scan: scanners.get(key) ?? createGroupScanner(cache) };
    });
    scanners = new Map(active.map(({ key, scan }) => [key, scan]));
    const amounts = new Map<string, number>();
    const byAddress = new Map<string, { source: 'blocks' | 'pendle'; through: number }>();
    let result: InterestScan | undefined;
    for (const { group, scan } of active) {
      signal.throwIfAborted();
      const part = await scan(rpc, group, height, at, hash, signal, maxBlocks, history);
      for (const address of group) byAddress.set(address, { source: part.source ?? 'blocks', through: part.through });
      if (result && (result.finalizedBlock !== part.finalizedBlock || result.finalizedAt !== part.finalizedAt || result.finalizedHash !== part.finalizedHash)) {
        throw new Error('底息最终确认块已变化');
      }
      if (!result || part.through < result.through) result = part;
      if (part.amounts) for (const [address, amount] of part.amounts) amounts.set(address, amount);
    }
    const source = [...byAddress.values()].every(p => p.source === 'pendle') ? 'pendle' : 'blocks';
    return { ...result!, source, byAddress, amounts: amounts.size === addresses.length ? amounts : null };
  };
}
