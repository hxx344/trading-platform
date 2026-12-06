import { quantity, toQuantity } from './eth-quantity.ts';
import type { RpcClient } from './mev/rpc.ts';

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
  return { number: checkedBlockNumber(block.number), hash: block.hash.toLowerCase(), timestamp: checkedBlockNumber(block.timestamp),
    parentHash: typeof block.parentHash === 'string' ? block.parentHash.toLowerCase() : null };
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
      if (typeof result === 'string' && HASH_RE.test(result) && !/^0x0{64}$/.test(result)) expected = result.toLowerCase();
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
    const outcomes = await rpc.batch(heights.map(n => ({ method: 'eth_getBlockByNumber', params: [toQuantity(n), false] })));
    const headers = outcomes.map(outcome => { if (!outcome.ok) throw outcome.error; return outcome.result; });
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

interface AnchoredAncestorPath extends FinalityCursor {
  anchor: FinalityBlockHeader;
}

export interface CurrentFinalityCursor {
  work?: AnchoredAncestorPath & {
    target: number;
    block?: FinalityBlockHeader;
    renewal?: AnchoredAncestorPath;
  };
}

function incompatibleFinalHead(previous: FinalityBlockHeader, current: FinalityBlockHeader) {
  if (current.number < previous.number) return true;
  if (current.number === previous.number) return current.hash !== previous.hash
    || current.parentHash !== previous.parentHash || current.timestamp !== previous.timestamp;
  return current.number === previous.number + 1 && current.parentHash !== previous.hash;
}

async function walkFromFixedAnchor(rpc: RpcClient, target: number, path: AnchoredAncestorPath, historyStorageAddress: string | undefined, complete: boolean) {
  for (;;) {
    const from = path.ancestry?.height ?? path.anchor.number;
    try { return await resolveFinalizedAncestor(rpc, target, path.anchor, path, historyStorageAddress); }
    catch (error) {
      if (!complete || !(error instanceof FinalityProofPending) || !path.ancestry || path.ancestry.height >= from) throw error;
    }
  }
}

/** 返回本轮 finalized 的祖先。cursor 仅保存本函数从 RPC 核实的进度，不接受外部构造的路径。
 * 默认每段只推进一批；命令行可选择连续核完同一锚点。FinalityProofPending 时下轮继续使用同一 cursor。 */
export async function resolveCurrentFinalizedAncestor(rpc: RpcClient, height: number, final: FinalityBlockHeader,
  cursor: CurrentFinalityCursor, historyStorageAddress?: string, completeHistory = false): Promise<FinalityBlockHeader> {
  if (!Number.isSafeInteger(height) || height < 0 || height > final.number) throw new Error('目标区块高度无效或尚未最终确认');
  if (height === final.number) { delete cursor.work; return final; }
  if (cursor.work && (cursor.work.target !== height || incompatibleFinalHead(cursor.work.anchor, final))) delete cursor.work;
  const work = cursor.work ??= { target: height, anchor: final };
  try {
    // 创建区块先在固定锚下完整证明。后续 finalized 推进时保留这段已经核实的结果。
    work.block ??= await walkFromFixedAnchor(rpc, height, work, historyStorageAddress, completeHistory);
    for (let i = 0; i < 2 && work.anchor.number < final.number; i++) {
      if (work.anchor.number === final.number - 1 && final.parentHash === work.anchor.hash) {
        work.anchor = final;
        break;
      }
      if (work.renewal && incompatibleFinalHead(work.renewal.anchor, final)) delete work.renewal;
      const renewal = work.renewal ??= { anchor: final };
      const old = await walkFromFixedAnchor(rpc, work.anchor.number, renewal, historyStorageAddress, completeHistory);
      if (old.hash !== work.anchor.hash || old.number !== work.anchor.number
        || old.timestamp !== work.anchor.timestamp || old.parentHash !== work.anchor.parentHash) {
        delete cursor.work;
        throw new FinalityProofPending('两次最终区块的祖先链冲突，须从当前最终头重新核验');
      }
      // 至多完成原有续证和到本轮新头的续证，避免追逐每轮推进的链头。
      work.anchor = renewal.anchor;
      delete work.renewal;
    }
    if (work.anchor.number !== final.number || work.anchor.hash !== final.hash) throw new FinalityProofPending('等待连到本轮最终区块');
    delete cursor.work;
    return work.block;
  } catch (error) {
    // 新分支上的响应可能与已保存的父链冲突；重新从 finalized 取得锚点才能继续。
    if (!(error instanceof FinalityProofPending)) delete cursor.work;
    throw error;
  }
}
