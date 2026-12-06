import { FinalityProofPending, parseFinalityBlockHeader, resolveFinalizedAncestor, type FinalityBlockHeader, type FinalityCursor } from '../chain-finality.ts';
import { toQuantity } from '../mev/codec.ts';
import type { RpcClient } from '../mev/rpc.ts';

const MAINNET_HISTORY_STORAGE = '0x0000f90827f1c53a10cb7a02335b175320002935';
const hash = (value: unknown): value is string => typeof value === 'string' && /^0x[0-9a-f]{64}$/.test(value);
const height = (value: unknown): value is number => Number.isSafeInteger(value) && Number(value) >= 0;

interface AnchoredPath extends FinalityCursor {
  anchor: FinalityBlockHeader;
}
interface CowProofWork extends AnchoredPath {
  firstExpired?: FinalityBlockHeader;
  renewal?: AnchoredPath;
}
export interface CowProofProgress { work?: CowProofWork }

function validHeader(header: FinalityBlockHeader | undefined): header is FinalityBlockHeader {
  return !!header && height(header.number) && height(header.timestamp) && hash(header.hash)
    && (header.parentHash === null || hash(header.parentHash));
}

function validPath(work: AnchoredPath | undefined): work is AnchoredPath {
  if (!work || !validHeader(work.anchor)) return false;
  const path = work.ancestry;
  return !path || (path.root === work.anchor.number && path.rootHash === work.anchor.hash && height(path.target)
    && height(path.height) && path.target < path.height && path.height <= path.root && hash(path.hash)
    && (path.parentHash === null || hash(path.parentHash)));
}

export function restoreCowProof(raw: string | null): CowProofProgress {
  if (raw) {
    try {
      const work: CowProofWork = JSON.parse(raw);
      if (validPath(work) && (!work.firstExpired || (validHeader(work.firstExpired) && work.firstExpired.number <= work.anchor.number))
          && (!work.renewal || (validPath(work.renewal) && work.renewal.anchor.number > work.anchor.number))) return { work };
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
  if (work.anchor.hash !== final.hash) {
    if (!work.renewal || await staleAnchor(rpc, work.renewal.anchor, final)) work.renewal = { anchor: final };
    const old = await ancestor(rpc, work.anchor.number, work.renewal);
    if (old.hash !== work.anchor.hash) {
      delete progress.work;
      throw new FinalityProofPending('CoW 旧最终锚与新最终链冲突，重新定位到期区块');
    }
    work.anchor = work.renewal.anchor;
    delete work.renewal;
  }
  return { block: last, anchorHash: work.anchor.hash, coversExpiry: true };
}

/** 结算读数所在块已属于 finalized；Trade 必须继续沿同一条父链向下证明。 */
export async function cowTradeBlock(rpc: RpcClient, height: number, settlement: FinalityBlockHeader, progress: CowProofProgress) {
  if (progress.work?.anchor.hash !== settlement.hash || progress.work.anchor.number !== settlement.number) {
    const { number, hash, timestamp, parentHash } = settlement;
    progress.work = { anchor: { number, hash, timestamp, parentHash } };
  }
  return ancestor(rpc, height, progress.work);
}
