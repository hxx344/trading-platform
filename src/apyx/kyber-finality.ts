// 以太坊主网 KyberSwap DSLO 成交与硬撤单 EIP-2935 终局证明（L213）。
// 复用 src/chain-finality.ts 的 resolveFinalizedAncestor：
// 1) 证明每笔 OrderFilled 所在块属于当前 finalized 头部的规范祖先链；
// 2) 按规范 blockHash 重新核对本单 OrderFilled，按协议逐笔计算 maker 手续费；
// 3) 在 finalized 块读取 DSLO.remainingRaw(orderHash)，校验 makingAmount - sum(canonical actualMakingAmount) 守恒（不一致 fail-closed）；
// 4) 为 advanceProtocolNonce 硬撤单提供 finalized 块 DSLO.nonce(maker) 终局核验。
import {
  FinalityProofPending,
  resolveCurrentFinalizedAncestor,
  type CurrentFinalityCursor,
  type FinalityBlockHeader,
} from '../chain-finality.ts';
import type { Hex } from '../mev/codec.ts';
import type { RpcClient } from '../mev/rpc.ts';
import { decodeUint256 } from './abi.ts';
import { KYBER_DSLO_CONTRACTS } from './contracts.ts';
import {
  KYBER_ORDER_FILLED_TOPIC,
  KYBER_ORDER_CANCELED_TOPIC,
  computeKyberMakerFeeRaw,
  decodeKyberCancelLog,
  decodeKyberOrderFilledLog,
  encodeKyberNonceCall,
  encodeKyberRemainingRawCall,
  type KyberOrderFilledEvent,
  type RawRpcLogLike,
} from './kyber-eip712.ts';

const MAINNET_HISTORY_STORAGE = '0x0000f90827f1c53a10cb7a02335b175320002935';
export { decodeKyberCancelLog, KYBER_ORDER_CANCELED_TOPIC };
export const kyberCancelBlockKey = (orderHash: string): string => `kyber_cancel_block:${orderHash.toLowerCase()}`;
export const verifiedKyberCancelKey = (orderHash: string): string => `kyber_cancel_verified:${orderHash.toLowerCase()}`;
export const kyberFillBlockKey = (orderHash: string, txHash: string): string => `kyber_fill_block:${orderHash.toLowerCase()}:${txHash.toLowerCase()}`;

export interface KyberFinalityProgress {
  anchor?: FinalityBlockHeader;
  cursors?: Record<string, CurrentFinalityCursor>;
  verifiedHashes?: Record<string, Hex>;
}

export interface KyberCancelMismatch {
  status: 'mismatch';
  blockNumber: number;
  blockHash: string;
  reason: string;
}

export interface KyberOrderFinalityResult {
  blockHashes: ReadonlyMap<number, Hex>;
  canonicalFills: KyberOrderFilledEvent[];
  totalMakingRaw: bigint;
  totalTakingRaw: bigint;
  totalFeeRaw: bigint;
  remainingRawAtFinalized: bigint;
  /** remainingRaw==1 表示已全成或已硬撤单，remainingRaw==0 表示从未成交，>1 表示仍余 remainingRaw-1。 */
  remainingMakerAtFinalized: bigint;
  terminalOnchain: boolean;
  conservationOk: boolean;
  conservationError: string | null;
  awaitingCancelEvidence: boolean;
  cancelMismatch: KyberCancelMismatch | null;
}

/** 证明指定高度块属于 finalized 规范祖先链，返回规范 blockHash，进程内跨轮复用祖先证明进度。 */
export async function verifyKyberBlockFinalized(
  rpc: RpcClient,
  blockNumber: number,
  finalHeader: FinalityBlockHeader,
  progress: KyberFinalityProgress = {},
): Promise<Hex> {
  if (!Number.isSafeInteger(blockNumber) || blockNumber < 0 || blockNumber > finalHeader.number) {
    throw new FinalityProofPending(`区块 ${blockNumber} 尚未到达 finalized 高度 ${finalHeader.number}`);
  }
  if (blockNumber === finalHeader.number) {
    return finalHeader.hash.toLowerCase() as Hex;
  }
  if (progress.anchor?.hash !== finalHeader.hash || progress.anchor?.number !== finalHeader.number) {
    progress.anchor = { ...finalHeader };
    progress.verifiedHashes = {};
  }
  const key = String(blockNumber);
  const cached = progress.verifiedHashes?.[key];
  if (cached) return cached;

  const cursors = (progress.cursors ??= {});
  const cursor = (cursors[key] ??= {});
  const ancestor = await resolveCurrentFinalizedAncestor(rpc, blockNumber, finalHeader, cursor, MAINNET_HISTORY_STORAGE);
  const canonicalHash = ancestor.hash.toLowerCase() as Hex;
  (progress.verifiedHashes ??= {})[key] = canonicalHash;
  delete cursors[key];
  return canonicalHash;
}

/** 读取指定块上的 DSLO.remainingRaw(orderHash)（使用 blockHash 锁块防状态撕裂）。 */
export async function readKyberRemainingRawAtBlock(
  rpc: RpcClient,
  orderHash: Hex,
  blockHash: Hex,
  protocolAddress: string = KYBER_DSLO_CONTRACTS.protocol,
): Promise<bigint> {
  const data = encodeKyberRemainingRawCall(orderHash);
  const raw = await rpc.request('eth_call', [{ to: protocolAddress, data }, { blockHash, requireCanonical: true }]);
  if (typeof raw !== 'string' || !/^0x[0-9a-f]{64}$/i.test(raw)) throw new Error('remainingRaw 返回无效的 uint256');
  return decodeUint256(raw);
}

/** 读取指定块上的 DSLO.nonce(maker)（用于验证 advanceProtocolNonce 硬撤单终局）。 */
export async function readKyberNonceAtBlock(
  rpc: RpcClient,
  maker: string,
  blockHash: Hex,
  protocolAddress: string = KYBER_DSLO_CONTRACTS.protocol,
): Promise<bigint> {
  const data = encodeKyberNonceCall(maker);
  const raw = await rpc.request('eth_call', [{ to: protocolAddress, data }, { blockHash, requireCanonical: true }]);
  if (typeof raw !== 'string' || !/^0x[0-9a-f]{64}$/i.test(raw)) throw new Error('nonce 返回无效的 uint256');
  return decodeUint256(raw);
}

/** 范围扫描只保存候选高度。在最终祖先块按 maker 重读撤单事件并对上撤前余量。 */
export async function readFinalizedKyberOrderCancel(
  rpc: RpcClient,
  order: { orderHash: string; owner: string; makingAmountRaw: string | bigint; filledMakingRaw: string | bigint },
  finalHeader: FinalityBlockHeader,
  candidateHeight: string | null,
  progress?: KyberFinalityProgress,
): Promise<{ status: 'missing' | 'confirmed' } | KyberCancelMismatch> {
  if (!candidateHeight || !/^\d+$/.test(candidateHeight)) return { status: 'missing' };
  const height = Number(candidateHeight);
  if (!Number.isSafeInteger(height) || height > finalHeader.number) return { status: 'missing' };
  const canonicalHash = await verifyKyberBlockFinalized(rpc, height, finalHeader, progress);
  const owner = order.owner.toLowerCase();
  const topic = `0x${owner.slice(2).padStart(64, '0')}`;
  const logs = await rpc.request('eth_getLogs', [{ address: KYBER_DSLO_CONTRACTS.protocol, blockHash: canonicalHash,
    topics: [KYBER_ORDER_CANCELED_TOPIC, topic] }]);
  if (!Array.isArray(logs)) throw new Error('Kyber 撤单日志列表无效');
  const filled = BigInt(order.filledMakingRaw), total = BigInt(order.makingAmountRaw);
  if (filled < 0n || filled >= total) return { status: 'missing' };
  const expectedBeforeCancel = filled === 0n ? 0n : total - filled + 1n;
  for (const log of logs) {
    const event = decodeKyberCancelLog(log);
    if (!event || event.blockHash !== canonicalHash || event.blockNumber !== height || event.owner !== owner) {
      throw new Error('Kyber 撤单日志与请求的规范区块或挂单方不一致');
    }
    if (event.orderHash === order.orderHash.toLowerCase()) {
      if (event.remainingRaw === expectedBeforeCancel) return { status: 'confirmed' };
      return { status: 'mismatch', blockNumber: height, blockHash: canonicalHash,
        reason: `规范撤单前 remainingRaw=${event.remainingRaw}，已记成交 ${filled}/${total} 对应 ${expectedBeforeCancel}` };
    }
  }
  return { status: 'missing' };
}

/**
 * 对单笔 Kyber DSLO 订单的已知成交候选块执行完整 EIP-2935 终局核验：
 * 1) 对每个候选块高证明规范祖先哈希；
 * 2) 按规范 blockHash 重新拉取该订单的 OrderFilled 并逐笔计费；
 * 3) 在 finalized 块读取 remainingRaw(orderHash)，校验数量守恒（允许已撤单导致 remainingRaw == 1，但严禁 sum(fills) > makingAmount 或未撤单时 remaining 与 sum(fills) 矛盾）。
 */
export async function verifyKyberOrderFinality(
  rpc: RpcClient,
  params: {
    orderHash: Hex;
    makingAmountRaw: bigint;
    feeUnits: number;
    candidateBlockNumbers: readonly number[];
    finalHeader: FinalityBlockHeader;
    progress?: KyberFinalityProgress;
    protocolAddress?: string;
    cancelEvidence?: { owner: string; candidateHeight: string | null };
  },
): Promise<KyberOrderFinalityResult> {
  const protocol = (params.protocolAddress ?? KYBER_DSLO_CONTRACTS.protocol).toLowerCase();
  const progress = params.progress ?? {};
  const uniqueHeights = [...new Set(params.candidateBlockNumbers)]
    .filter(h => Number.isSafeInteger(h) && h >= 0)
    .sort((a, b) => a - b);

  const canonicalFills: KyberOrderFilledEvent[] = [];
  const blockHashes = new Map<number, Hex>();
  const seenFillKeys = new Set<string>();

  for (const height of uniqueHeights) {
    const canonicalHash = await verifyKyberBlockFinalized(rpc, height, params.finalHeader, progress);
    blockHashes.set(height, canonicalHash);
    const fillLogs = await rpc.request('eth_getLogs', [{
      blockHash: canonicalHash,
      address: protocol,
      topics: [KYBER_ORDER_FILLED_TOPIC, null, params.orderHash.toLowerCase()],
    }]);
    if (!Array.isArray(fillLogs)) throw new Error('Kyber 成交日志列表无效');
    for (const rawLog of fillLogs as RawRpcLogLike[]) {
      const ev = decodeKyberOrderFilledLog(rawLog, protocol);
      if (!ev || ev.orderHash !== params.orderHash.toLowerCase() || ev.blockHash !== canonicalHash || ev.blockNumber !== height
        || ev.makingAmount <= 0n || ev.takingAmount <= 0n) throw new Error('Kyber 成交日志与请求的订单或规范区块不一致');
      const key = `${ev.txHash}:${ev.logIndex}`;
      if (seenFillKeys.has(key)) continue;
      seenFillKeys.add(key);
      canonicalFills.push(ev);
    }
  }

  let totalMakingRaw = 0n;
  let totalTakingRaw = 0n;
  let totalFeeRaw = 0n;
  let fillsContinuous = true;
  canonicalFills.sort((a, b) => a.blockNumber - b.blockNumber || a.logIndex - b.logIndex);
  for (const f of canonicalFills) {
    totalMakingRaw += f.makingAmount;
    totalTakingRaw += f.takingAmount;
    if (f.remainingMakerAmount !== params.makingAmountRaw - totalMakingRaw) fillsContinuous = false;
    // FeeCollected 没有 orderHash；同笔交易可能填多单。每笔 maker 费由协议对本单 makingAmount 单独向上取整。
    totalFeeRaw += computeKyberMakerFeeRaw(f.makingAmount, params.feeUnits);
  }

  const remainingRawAtFinalized = await readKyberRemainingRawAtBlock(
    rpc,
    params.orderHash,
    params.finalHeader.hash.toLowerCase() as Hex,
    protocol,
  );
  const terminalOnchain = remainingRawAtFinalized === 1n;
  const remainingMakerAtFinalized = remainingRawAtFinalized === 0n
    ? params.makingAmountRaw
    : remainingRawAtFinalized - 1n;

  // 严格守恒核验（fail-closed）
  let conservationOk = true;
  let conservationError: string | null = null;
  let awaitingCancelEvidence = false;
  const cancel = params.cancelEvidence;
  const cancelResult = terminalOnchain && totalMakingRaw < params.makingAmountRaw && cancel
    ? await readFinalizedKyberOrderCancel(rpc, { orderHash: params.orderHash, owner: cancel.owner,
      makingAmountRaw: params.makingAmountRaw, filledMakingRaw: totalMakingRaw }, params.finalHeader, cancel.candidateHeight, progress)
    : null;
  const cancelMismatch = cancelResult?.status === 'mismatch' ? cancelResult : null;
  if (totalMakingRaw > params.makingAmountRaw) {
    conservationOk = false;
    conservationError = `规范成交累计 makingAmount(${totalMakingRaw}) 超出订单总量(${params.makingAmountRaw})`;
  } else if (cancelMismatch) {
    conservationOk = false;
    conservationError = cancelMismatch.reason;
  } else if (!fillsContinuous) {
    conservationOk = false;
    conservationError = '规范成交事件的逐笔余量与订单总量减累计成交不一致';
  } else if (remainingRawAtFinalized === 0n) {
    if (totalMakingRaw !== 0n) {
      conservationOk = false;
      conservationError = `链上 remainingRaw=0（从未成交）但日志累计成交 ${totalMakingRaw}`;
    }
  } else if (remainingRawAtFinalized > 1n) {
    const expectedRem = params.makingAmountRaw - totalMakingRaw;
    if (remainingMakerAtFinalized !== expectedRem) {
      conservationOk = false;
      conservationError = `链上剩余量(${remainingMakerAtFinalized})与订单总量减规范成交(${expectedRem})不一致，疑似漏扫成交块`;
    }
  } else if (remainingRawAtFinalized === 1n) {
    // remainingRaw == 1 可能是完全成交或中途撤单；若既未全成又未观察到撤单，提示可能漏扫成交块
    if (totalMakingRaw < params.makingAmountRaw && cancelResult?.status !== 'confirmed') {
      conservationOk = false;
      awaitingCancelEvidence = true;
      conservationError = `链上 remainingRaw=1（已终结）但规范成交(${totalMakingRaw})小于订单总量(${params.makingAmountRaw})且无链上撤单记录，疑似漏扫成交块`;
    }
  }

  return {
    blockHashes,
    canonicalFills,
    totalMakingRaw,
    totalTakingRaw,
    totalFeeRaw,
    remainingRawAtFinalized,
    remainingMakerAtFinalized,
    terminalOnchain,
    conservationOk,
    conservationError,
    awaitingCancelEvidence,
    cancelMismatch,
  };
}
