import { FinalityProofPending, parseFinalityBlockHeader, resolveFinalizedAncestor, type FinalityBlockHeader, type FinalityCursor } from '../chain-finality.ts';
import { toQuantity } from '../mev/codec.ts';
import type { RpcClient } from '../mev/rpc.ts';
import { COW_MAX_TTL_SEC } from './cow-eip712.ts';

const MAINNET_HISTORY_STORAGE = '0x0000f90827f1c53a10cb7a02335b175320002935';
export const COW_TRADE_BLOCK_LOOKBACK = Math.ceil((COW_MAX_TTL_SEC + 180) / 12);
export const COW_TRADE_MAX_BLOCK_LOOKBACK = Math.max(360, COW_TRADE_BLOCK_LOOKBACK);

/**
 * 动态计算有界 GPv2 Trade 日志回溯块数（默认至少覆盖 COW_MAX_TTL_SEC + 180s 时钟偏斜余量；
 * 结合订单 createdAt 按 12s/块扩展，并设 360 块 ≈ 72 分钟硬上限）。
 */
export function resolveCowTradeBlockLookback(referenceTimestampSec: number, orderCreatedAtMs?: number | null): number {
  if (orderCreatedAtMs !== undefined && orderCreatedAtMs !== null && Number.isFinite(orderCreatedAtMs) && orderCreatedAtMs > 0) {
    const createdSec = Math.floor(orderCreatedAtMs / 1000);
    const spanSec = Math.max(0, referenceTimestampSec - createdSec) + 180;
    const dynamicBlocks = Math.ceil(spanSec / 12);
    return Math.min(COW_TRADE_MAX_BLOCK_LOOKBACK, Math.max(COW_TRADE_BLOCK_LOOKBACK, dynamicBlocks));
  }
  return COW_TRADE_BLOCK_LOOKBACK;
}
const hash = (value: unknown): value is string => typeof value === 'string' && /^0x[0-9a-f]{64}$/.test(value);
const height = (value: unknown): value is number => Number.isSafeInteger(value) && Number(value) >= 0;

interface AnchoredPath extends FinalityCursor {
  anchor: FinalityBlockHeader;
}
interface CowProofWork extends AnchoredPath {
  firstExpired?: FinalityBlockHeader;
  renewal?: AnchoredPath;
  tradePaths?: Record<string, NonNullable<FinalityCursor['ancestry']>>;
  tradeHashes?: Record<string, string>;
}
export interface CowProofProgress { work?: CowProofWork }

function validHeader(header: FinalityBlockHeader | undefined): header is FinalityBlockHeader {
  return !!header && height(header.number) && height(header.timestamp) && hash(header.hash)
    && (header.parentHash === null || hash(header.parentHash));
}

function validCursor(path: NonNullable<FinalityCursor['ancestry']>, anchor: FinalityBlockHeader): boolean {
  return !!path && path.root === anchor.number && path.rootHash === anchor.hash && height(path.target)
    && height(path.height) && path.target < path.height && path.height <= path.root && hash(path.hash)
    && (path.parentHash === null || hash(path.parentHash));
}

function validPath(work: AnchoredPath | undefined): work is AnchoredPath {
  return !!work && validHeader(work.anchor) && (!work.ancestry || validCursor(work.ancestry, work.anchor));
}

function validTradeMap<T>(rows: Record<string, T>, root: number, valid: (n: number, row: T) => boolean): boolean {
  if (!rows || typeof rows !== 'object' || Array.isArray(rows)) return false;
  return Object.entries(rows).every(([key, row]) => {
    const n = Number(key);
    return height(n) && String(n) === key && n <= root && root - n <= COW_TRADE_MAX_BLOCK_LOOKBACK && valid(n, row);
  });
}

export function restoreCowProof(raw: string | null): CowProofProgress {
  if (raw) {
    try {
      const work: CowProofWork = JSON.parse(raw);
      if (validPath(work) && (!work.firstExpired || (validHeader(work.firstExpired) && work.firstExpired.number <= work.anchor.number))
          && (!work.renewal || (validPath(work.renewal) && work.renewal.anchor.number > work.anchor.number))) {
        if (work.tradePaths !== undefined && !validTradeMap(work.tradePaths, work.anchor.number,
          (n, path) => validCursor(path, work.anchor) && path.target === n)) delete work.tradePaths;
        if (work.tradeHashes !== undefined && !validTradeMap(work.tradeHashes, work.anchor.number, (_, value) => hash(value))) delete work.tradeHashes;
        return { work };
      }
    } catch { /* 缺失或损坏的游标从 finalized 头重取。 */ }
  }
  return {};
}

async function staleAnchor(rpc: RpcClient, anchor: FinalityBlockHeader, final: FinalityBlockHeader): Promise<boolean> {
  if (final.number < anchor.number) return true;
  if (final.number === anchor.number) return final.hash !== anchor.hash || final.timestamp !== anchor.timestamp || final.parentHash !== anchor.parentHash;
  if (final.number === anchor.number + 1) return final.parentHash !== anchor.hash;
  // 换节点后旧锚可能已不在该高度。此读取只用来丢弃旧进度；采信历史状态仍须有完整祖先证明。
  const atHeight = parseFinalityBlockHeader(await rpc.request('eth_getBlockByNumber', [toQuantity(anchor.number), false]));
  if (atHeight.number !== anchor.number) throw new Error('CoW 旧最终锚的查询高度不符');
  return atHeight.hash !== anchor.hash;
}

function ancestor(rpc: RpcClient, target: number, work: AnchoredPath) {
  return resolveFinalizedAncestor(rpc, target, work.anchor, work, MAINNET_HISTORY_STORAGE);
}

/** 按高度读取的时间只用于定位候选区间，两端的哈希随后单独证明。 */
async function firstExpiredCandidate(rpc: RpcClient, expiry: number, anchor: FinalityBlockHeader) {
  let high = anchor;
  let low: FinalityBlockHeader | undefined;
  for (let i = 0; i < 32; i++) {
    const n: number = low ? Math.floor((low.number + high.number) / 2)
      : Math.max(0, high.number - Math.ceil((high.timestamp - expiry) / 12));
    const probe = parseFinalityBlockHeader(await rpc.request('eth_getBlockByNumber', [toQuantity(n), false]));
    if (probe.number !== n || probe.timestamp >= high.timestamp || (low && probe.timestamp <= low.timestamp)) throw new Error('CoW 到期核验的区块高度或时间不一致');
    if (probe.timestamp > expiry) high = probe;
    else low = probe;
    if (low && high.number === low.number + 1) return high;
  }
  throw new Error('CoW 到期核验达到 32 次查块上限');
}

export async function cowSettlementBlock(rpc: RpcClient, expiry: number, final: FinalityBlockHeader, progress: CowProofProgress) {
  if (final.timestamp <= expiry) {
    delete progress.work;
    return { block: final, anchorHash: final.hash, coversExpiry: false };
  }
  if (progress.work && (progress.work.anchor.timestamp <= expiry || await staleAnchor(rpc, progress.work.anchor, final))) delete progress.work;
  const work = progress.work ??= { anchor: final };
  let after = work.firstExpired;
  if (!after) {
    const candidate = await firstExpiredCandidate(rpc, expiry, work.anchor);
    after = await ancestor(rpc, candidate.number, work);
    if (after.hash !== candidate.hash || after.timestamp <= expiry) throw new Error('CoW 首个过期块与最终锚的祖先不一致');
  }
  const last = parseFinalityBlockHeader(await rpc.request('eth_getBlockByNumber', [toQuantity(after.number - 1), false]));
  if (last.number !== after.number - 1 || last.hash !== after.parentHash || last.timestamp > expiry || after.timestamp <= expiry) {
    delete work.firstExpired;
    throw new Error('CoW 最后有效块与最终链首个过期块的父哈希或时间不一致');
  }
  work.firstExpired = after;
  // 旧 EVM 逐批走父块时最终头可能已推进。先保留已经证明的边界，再证明旧锚属于新锚。
  // 续证的起点同样固定，重启或后续出块不会反复从更高的链头开始。
  // 至多两段：完成上轮未走完的一段，再从本轮 finalized 头证明其归属。
  for (let i = 0; i < 2 && (work.anchor.hash !== final.hash || work.anchor.number !== final.number); i++) {
    if (!work.renewal || await staleAnchor(rpc, work.renewal.anchor, final)) work.renewal = { anchor: final };
    let old: FinalityBlockHeader;
    try { old = await ancestor(rpc, work.anchor.number, work.renewal); }
    catch (error) {
      // 续证遇到分歧或查不到旧锚，可直接从新头重建；父块分批读取保留已取得的进度。
      if (!(error instanceof FinalityProofPending)) delete progress.work;
      throw error;
    }
    if (old.hash !== work.anchor.hash) {
      delete progress.work;
      throw new FinalityProofPending('CoW 旧最终锚与新最终链冲突，重新定位到期区块');
    }
    work.anchor = work.renewal.anchor;
    delete work.renewal;
  }
  if (work.anchor.hash !== final.hash || work.anchor.number !== final.number) throw new FinalityProofPending('等待到期边界连接本轮最终锚');
  return { block: last, anchorHash: final.hash, coversExpiry: true };
}

/** 结算读数所在块已属于 finalized；Trade 必须继续沿同一条父链向下证明。 */
export async function cowTradeBlockHash(rpc: RpcClient, height: number, settlement: FinalityBlockHeader, progress: CowProofProgress) {
  if (progress.work?.anchor.hash !== settlement.hash || progress.work.anchor.number !== settlement.number) {
    const { number, hash, timestamp, parentHash } = settlement;
    progress.work = { anchor: { number, hash, timestamp, parentHash } };
  }
  // 一个高度暂不可读时，后续页仍可核实其他高度。保留各自的父块游标，避免每轮从头读。
  const work = progress.work;
  const cached = work.tradeHashes?.[height];
  if (cached) return cached;
  if (work.ancestry?.target !== height) {
    if (work.ancestry) (work.tradePaths ??= {})[work.ancestry.target] = work.ancestry;
    work.ancestry = work.tradePaths?.[height];
    if (work.tradePaths) {
      delete work.tradePaths[height];
      if (!Object.keys(work.tradePaths).length) delete work.tradePaths;
    }
  }
  const block = await ancestor(rpc, height, work);
  (work.tradeHashes ??= {})[height] = block.hash;
  return block.hash;
}
