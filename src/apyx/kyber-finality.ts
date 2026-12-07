// 以太坊主网 KyberSwap DSLO 成交与硬撤单 EIP-2935 终局证明（L213）。
// 复用 src/chain-finality.ts 的 resolveFinalizedAncestor：
// 1) 证明每笔 OrderFilled 所在块属于当前 finalized 头部的规范祖先链；
// 2) 按规范 blockHash 重新核对 OrderFilled 与同交易 FeeCollected 日志；
// 3) 在 finalized 块读取 DSLO.remainingRaw(orderHash)，校验 makingAmount - sum(canonical actualMakingAmount) 守恒（不一致 fail-closed）；
// 4) 为 advanceProtocolNonce 硬撤单提供 finalized 块 DSLO.nonce(maker) 终局核验。
import {
  FinalityProofPending,
  resolveFinalizedAncestor,
  type FinalityBlockHeader,
  type FinalityCursor,
} from '../chain-finality.ts';
import type { Hex } from '../mev/codec.ts';
import type { RpcClient } from '../mev/rpc.ts';
import { decodeUint256 } from './abi.ts';
import { KYBER_DSLO_CONTRACTS } from './contracts.ts';
import {
  KYBER_FEE_COLLECTED_TOPIC,
  KYBER_ORDER_FILLED_TOPIC,
  computeKyberMakerFeeRaw,
  decodeKyberFeeCollectedLog,
  decodeKyberOrderFilledLog,
  encodeKyberNonceCall,
  encodeKyberRemainingRawCall,
  type KyberFeeCollectedEvent,
  type KyberOrderFilledEvent,
  type RawRpcLogLike,
} from './kyber-eip712.ts';

const MAINNET_HISTORY_STORAGE = '0x0000f90827f1c53a10cb7a02335b175320002935';

export interface KyberFinalityProgress {
  anchor?: FinalityBlockHeader;
  cursors?: Record<string, FinalityCursor>;
  verifiedHashes?: Record<string, Hex>;
}

export interface KyberOrderFinalityResult {
  canonicalFills: KyberOrderFilledEvent[];
  canonicalFees: KyberFeeCollectedEvent[];
  totalMakingRaw: bigint;
  totalTakingRaw: bigint;
  totalFeeRaw: bigint;
  remainingRawAtFinalized: bigint;
  /** remainingRaw==1 表示已全成或已硬撤单，remainingRaw==0 表示从未成交，>1 表示仍余 remainingRaw-1。 */
  remainingMakerAtFinalized: bigint;
  terminalOnchain: boolean;
  conservationOk: boolean;
  conservationError: string | null;
}

/** 证明指定高度块属于 finalized 规范祖先链，返回规范 blockHash（按需跨轮持久化游标）。 */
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
    progress.cursors = {};
    progress.verifiedHashes = {};
  }
  const key = String(blockNumber);
  const cached = progress.verifiedHashes?.[key];
  if (cached) return cached;

  const cursors = (progress.cursors ??= {});
  const cursor = (cursors[key] ??= {});
  const ancestor = await resolveFinalizedAncestor(rpc, blockNumber, finalHeader, cursor, MAINNET_HISTORY_STORAGE);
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
  if (typeof raw !== 'string') throw new Error('remainingRaw 返回非十六进制字符串');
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
  if (typeof raw !== 'string') throw new Error('nonce 返回非十六进制字符串');
  return decodeUint256(raw);
}

/**
 * 对单笔 Kyber DSLO 订单的已知成交候选块执行完整 EIP-2935 终局核验：
 * 1) 对每个候选块高证明规范祖先哈希；
 * 2) 按规范 blockHash 重新拉取该订单的 OrderFilled 与同区块 FeeCollected 日志；
 * 3) 在 finalized 块读取 remainingRaw(orderHash)，校验数量守恒（允许已撤单导致 remainingRaw == 1，但严禁 sum(fills) > makingAmount 或未撤单时 remaining 与 sum(fills) 矛盾）。
 */
export async function verifyKyberOrderFinality(
  rpc: RpcClient,
  params: {
    orderHash: Hex;
    makingAmountRaw: bigint;
    feeUnits: number;
    makerAsset: string;
    candidateBlockNumbers: readonly number[];
    finalHeader: FinalityBlockHeader;
    progress?: KyberFinalityProgress;
    protocolAddress?: string;
    canceledOnchain?: boolean;
  },
): Promise<KyberOrderFinalityResult> {
  const protocol = (params.protocolAddress ?? KYBER_DSLO_CONTRACTS.protocol).toLowerCase();
  const progress = params.progress ?? {};
  const uniqueHeights = [...new Set(params.candidateBlockNumbers)]
    .filter(h => Number.isSafeInteger(h) && h >= 0)
    .sort((a, b) => a - b);

  const canonicalFills: KyberOrderFilledEvent[] = [];
  const canonicalFees: KyberFeeCollectedEvent[] = [];
  const seenFillKeys = new Set<string>();

  for (const height of uniqueHeights) {
    const canonicalHash = await verifyKyberBlockFinalized(rpc, height, params.finalHeader, progress);
    const fillLogs = await rpc.request('eth_getLogs', [{
      blockHash: canonicalHash,
      address: protocol,
      topics: [KYBER_ORDER_FILLED_TOPIC, null, params.orderHash.toLowerCase()],
    }]);
    const blockFillTxs = new Set<string>();
    for (const rawLog of Array.isArray(fillLogs) ? (fillLogs as RawRpcLogLike[]) : []) {
      const ev = decodeKyberOrderFilledLog(rawLog, protocol);
      if (!ev || ev.orderHash !== params.orderHash.toLowerCase() || ev.blockHash !== canonicalHash) continue;
      const key = `${ev.txHash}:${ev.logIndex}`;
      if (seenFillKeys.has(key)) continue;
      seenFillKeys.add(key);
      canonicalFills.push(ev);
      blockFillTxs.add(ev.txHash);
    }
    if (blockFillTxs.size > 0 && params.feeUnits > 0) {
      const feeLogs = await rpc.request('eth_getLogs', [{
        blockHash: canonicalHash,
        address: protocol,
        topics: [KYBER_FEE_COLLECTED_TOPIC],
      }]);
      for (const rawLog of Array.isArray(feeLogs) ? (feeLogs as RawRpcLogLike[]) : []) {
        const fe = decodeKyberFeeCollectedLog(rawLog, protocol);
        if (!fe || fe.blockHash !== canonicalHash || !blockFillTxs.has(fe.txHash)) continue;
        if (fe.token !== params.makerAsset.toLowerCase()) continue;
        canonicalFees.push(fe);
      }
    }
  }

  let totalMakingRaw = 0n;
  let totalTakingRaw = 0n;
  let expectedFeeRaw = 0n;
  for (const f of canonicalFills) {
    totalMakingRaw += f.makingAmount;
    totalTakingRaw += f.takingAmount;
    expectedFeeRaw += computeKyberMakerFeeRaw(f.makingAmount, params.feeUnits);
  }
  const observedFeeRaw = canonicalFees.reduce((acc, f) => acc + f.amount, 0n);
  const totalFeeRaw = observedFeeRaw > 0n ? observedFeeRaw : expectedFeeRaw;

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
  if (totalMakingRaw > params.makingAmountRaw) {
    conservationOk = false;
    conservationError = `规范成交累计 makingAmount(${totalMakingRaw}) 超出订单总量(${params.makingAmountRaw})`;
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
    if (totalMakingRaw < params.makingAmountRaw && !params.canceledOnchain) {
      conservationOk = false;
      conservationError = `链上 remainingRaw=1（已终结）但规范成交(${totalMakingRaw})小于订单总量(${params.makingAmountRaw})且无链上撤单记录，疑似漏扫成交块`;
    }
  }

  return {
    canonicalFills,
    canonicalFees,
    totalMakingRaw,
    totalTakingRaw,
    totalFeeRaw,
    remainingRawAtFinalized,
    remainingMakerAtFinalized,
    terminalOnchain,
    conservationOk,
    conservationError,
  };
}
