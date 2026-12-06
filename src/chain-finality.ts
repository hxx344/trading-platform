import { lower, quantity, toQuantity } from './mev/codec.ts';
import { unwrap, type RpcClient } from './mev/rpc.ts';

const HASH_RE = /^0x[0-9a-f]{64}$/i;
export interface FinalityCursor {
  ancestry?: { target: number; root: number; rootHash: string; height: number; hash: string; parentHash: string | null };
}

export function checkedBlockNumber(value: unknown): number {
  const number = Number(quantity(value));
  if (!Number.isSafeInteger(number)) throw new Error('以太坊区块高度或时间超出可核对范围');
  return number;
}

/** number 为区块高度，timestamp 为链上 Unix 秒。用于解析 finalized 或按高度读取的规范块头。 */
export function parseFinalityBlockHeader(raw: unknown) {
  const block = raw as { number?: unknown; hash?: unknown; timestamp?: unknown; parentHash?: unknown } | null;
  if (typeof block?.hash !== 'string' || !HASH_RE.test(block.hash)) throw new Error('节点缺少规范区块哈希');
  if (block.parentHash != null && (typeof block.parentHash !== 'string' || !HASH_RE.test(block.parentHash))) throw new Error('节点返回无效父块哈希');
  return { number: checkedBlockNumber(block.number), hash: lower(block.hash), timestamp: checkedBlockNumber(block.timestamp),
    parentHash: typeof block.parentHash === 'string' ? lower(block.parentHash) : null };
}

export type FinalityBlockHeader = ReturnType<typeof parseFinalityBlockHeader>;

export class FinalityProofPending extends Error {}

const HISTORY_JUMP = 8000;

/** final 必须来自已校验链的 finalized 标签。把 cursor 与当前记录一起持久保存；FinalityProofPending 表示下一轮继续。
 * 只有该链实际提供 EIP-2935 的历史哈希合约时才传其地址；旧高度或节点不支持时回退到连续父块。 */
export async function resolveFinalizedAncestor(rpc: RpcClient, height: number, final: FinalityBlockHeader, search: FinalityCursor, historyStorageAddress?: string) {
  if (!Number.isSafeInteger(height) || height < 0) throw new Error('目标区块高度无效');
  if (height > final.number) throw new Error('区块尚未最终确认');
  if (height === final.number) return final;
  let path = search.ancestry;
  if (!path || path.target !== height || path.root > final.number || (path.root === final.number && path.rootHash !== final.hash)) {
    path = { target: height, root: final.number, rootHash: final.hash, height: final.number, hash: final.hash, parentHash: final.parentHash };
    search.ancestry = path;
  } else if (path.root < final.number) {
    const root = parseFinalityBlockHeader(await rpc.request('eth_getBlockByNumber', [toQuantity(path.root), false]));
    if (root.number !== path.root || root.hash !== path.rootHash ||
        (path.root === final.number - 1 && final.parentHash !== null && path.rootHash !== final.parentHash)) {
      delete search.ancestry;
      throw new FinalityProofPending('节点对先前的最终锚点有冲突，将重新核对');
    }
  }
  for (let step = 0; step < 4 && path.height > height; step++) {
    const next = Math.max(height, path.height - HISTORY_JUMP);
    let expected: string | null = null;
    if (next === path.height - 1) expected = path.parentHash;
    else if (historyStorageAddress) {
      // EIP-2935 接受 32 字节的区块高度。在确切的 EIP-1898 blockHash 读取其祖先，不使用浮动的 latest。
      const result = await rpc.request('eth_call', [
        { to: historyStorageAddress, data: '0x' + BigInt(next).toString(16).padStart(64, '0') },
        { blockHash: path.hash, requireCanonical: true },
      ]).catch(() => null);
      if (typeof result === 'string' && HASH_RE.test(result) && !/^0x0{64}$/.test(result)) expected = lower(result);
    }
    if (expected) {
      const block = parseFinalityBlockHeader(await rpc.request('eth_getBlockByNumber', [toQuantity(next), false]));
      if (block.number !== next || block.hash !== expected) throw new Error('候选区块与最终锚点的祖先哈希冲突');
      Object.assign(path, { height: next, hash: block.hash, parentHash: block.parentHash });
      if (next === height) { delete search.ancestry; return block; }
      continue;
    }
    // 不支持历史合约/按哈希读取状态时，每轮最多读一批连续头。只有父哈希逐项衔接时才保存进度。
    const count = Math.min(16, path.height - height);
    const heights = Array.from({ length: count }, (_, i) => path!.height - i - 1);
    const headers = unwrap(await rpc.batch(heights.map(n => ({ method: 'eth_getBlockByNumber', params: [toQuantity(n), false] }))));
    for (const [i, raw] of headers.entries()) {
      const block = parseFinalityBlockHeader(raw);
      if (!path.parentHash || block.hash !== path.parentHash || block.number !== heights[i]) throw new Error('RPC 无法证明连续的最终父块');
      Object.assign(path, { height: block.number, hash: block.hash, parentHash: block.parentHash });
      if (block.number === height) { delete search.ancestry; return block; }
    }
    break;
  }
  throw new FinalityProofPending('正在沿最终锚点分批核实历史祖先区块');
}
