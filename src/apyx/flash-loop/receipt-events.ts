// Apyx 闪电循环贷 Morpho 回执事件解码与纯结算辅助函数。
import { cmp, floorToStep, fromUnits, isZero, sub, units } from '../../decimal.ts';
import { lower } from '../../mev/codec.ts';
import { decodeAddress, decodeUint256 } from '../abi.ts';
import type { LoopSettlement } from '../flash-loop-receipt.ts';
import type { FlashLoopHedgeRecord, FlashLoopPositionRecord, FlashLoopTxRecord } from '../flash-loop-store.ts';
import { MORPHO_BLUE_LOWER, MORPHO_BORROW_TOPIC, MORPHO_MARKET_ID_LOWER, MORPHO_REPAY_TOPIC, MORPHO_WITHDRAW_COL_TOPIC } from './types.ts';
import type { FlashLoopStrcRules, OperatorRepayTxContext, ReorgPositionSnapshot, RpcReceiptLog } from './types.ts';

/**
 * Morpho Blue EventsLib.sol:
 * event Repay(Id indexed id, address indexed caller, address indexed onBehalf, uint256 assets, uint256 shares)
 * -> topics[1]=id, topics[2]=caller, topics[3]=onBehalf; data word0=assets, word1=shares
 */
export function parseReceiptMorphoRepayEvent(
  logs: unknown,
  vaultAddress: string,
  marketIdLower: string = MORPHO_MARKET_ID_LOWER,
): { assets: bigint; shares: bigint } | null {
  if (!Array.isArray(logs)) return null;
  const vaultLower = lower(vaultAddress);
  const marketNorm = marketIdLower.toLowerCase();
  let matched = false;
  let totalAssets = 0n;
  let totalShares = 0n;
  for (const item of logs) {
    const log = item as RpcReceiptLog | null;
    if (!log || typeof log !== 'object' || log.removed === true) continue;
    if (typeof log.address !== 'string' || lower(log.address) !== MORPHO_BLUE_LOWER) continue;
    if (!Array.isArray(log.topics) || log.topics.length < 4) continue;
    if (typeof log.topics[0] !== 'string' || log.topics[0].toLowerCase() !== MORPHO_REPAY_TOPIC) continue;
    if (typeof log.topics[1] !== 'string' || log.topics[1].toLowerCase() !== marketNorm) continue;
    if (typeof log.topics[3] !== 'string' || !/^0x[0-9a-fA-F]{64}$/.test(log.topics[3])) continue;
    let onBehalf: string;
    try { onBehalf = decodeAddress(log.topics[3], 0); } catch { continue; }
    if (onBehalf !== vaultLower) continue;
    if (typeof log.data !== 'string' || !/^0x[0-9a-fA-F]{128,}$/.test(log.data)) continue;
    try {
      const assets = decodeUint256(log.data, 0);
      const shares = decodeUint256(log.data, 1);
      totalAssets += assets;
      totalShares += shares;
      matched = true;
    } catch {
      continue;
    }
  }
  return matched ? { assets: totalAssets, shares: totalShares } : null;
}

/**
 * Morpho Blue EventsLib.sol:
 * event WithdrawCollateral(Id indexed id, address caller, address indexed onBehalf, address indexed receiver, uint256 assets)
 * -> topics[1]=id, topics[2]=onBehalf, topics[3]=receiver; data word0=caller, word1=assets
 */
export function parseReceiptMorphoWithdrawCollateralEvent(
  logs: unknown,
  vaultAddress: string,
  marketIdLower: string = MORPHO_MARKET_ID_LOWER,
): bigint | null {
  if (!Array.isArray(logs)) return null;
  const vaultLower = lower(vaultAddress);
  const marketNorm = marketIdLower.toLowerCase();
  let matched = false;
  let totalAssets = 0n;
  for (const item of logs) {
    const log = item as RpcReceiptLog | null;
    if (!log || typeof log !== 'object' || log.removed === true) continue;
    if (typeof log.address !== 'string' || lower(log.address) !== MORPHO_BLUE_LOWER) continue;
    if (!Array.isArray(log.topics) || log.topics.length < 4) continue;
    if (typeof log.topics[0] !== 'string' || log.topics[0].toLowerCase() !== MORPHO_WITHDRAW_COL_TOPIC) continue;
    if (typeof log.topics[1] !== 'string' || log.topics[1].toLowerCase() !== marketNorm) continue;
    if (typeof log.topics[2] !== 'string' || !/^0x[0-9a-fA-F]{64}$/.test(log.topics[2])) continue;
    let onBehalf: string;
    try { onBehalf = decodeAddress(log.topics[2], 0); } catch { continue; }
    if (onBehalf !== vaultLower) continue;
    if (typeof log.data !== 'string' || !/^0x[0-9a-fA-F]{128,}$/.test(log.data)) continue;
    try {
      const assets = decodeUint256(log.data, 1);
      totalAssets += assets;
      matched = true;
    } catch {
      continue;
    }
  }
  return matched ? totalAssets : null;
}

/**
 * Morpho Blue EventsLib.sol:
 * event Borrow(Id indexed id, address caller, address indexed onBehalf, address indexed receiver, uint256 assets, uint256 shares)
 * -> topics[1]=id, topics[2]=onBehalf, topics[3]=receiver; data word0=caller, word1=assets, word2=shares
 */
export function parseReceiptMorphoBorrowEvent(
  logs: unknown,
  vaultAddress: string,
  marketIdLower: string = MORPHO_MARKET_ID_LOWER,
): { assets: bigint; shares: bigint } | null {
  if (!Array.isArray(logs)) return null;
  const vaultLower = lower(vaultAddress);
  const marketNorm = marketIdLower.toLowerCase();
  let matched = false;
  let totalAssets = 0n;
  let totalShares = 0n;
  for (const item of logs) {
    const log = item as RpcReceiptLog | null;
    if (!log || typeof log !== 'object' || log.removed === true) continue;
    if (typeof log.address !== 'string' || lower(log.address) !== MORPHO_BLUE_LOWER) continue;
    if (!Array.isArray(log.topics) || log.topics.length < 4) continue;
    if (typeof log.topics[0] !== 'string' || log.topics[0].toLowerCase() !== MORPHO_BORROW_TOPIC) continue;
    if (typeof log.topics[1] !== 'string' || log.topics[1].toLowerCase() !== marketNorm) continue;
    if (typeof log.topics[2] !== 'string' || !/^0x[0-9a-fA-F]{64}$/.test(log.topics[2])) continue;
    let onBehalf: string;
    try { onBehalf = decodeAddress(log.topics[2], 0); } catch { continue; }
    if (onBehalf !== vaultLower) continue;
    if (typeof log.data !== 'string' || !/^0x[0-9a-fA-F]{192,}$/.test(log.data)) continue;
    try {
      const assets = decodeUint256(log.data, 1);
      const shares = decodeUint256(log.data, 2);
      totalAssets += assets;
      totalShares += shares;
      matched = true;
    } catch {
      continue;
    }
  }
  return matched ? { assets: totalAssets, shares: totalShares } : null;
}

export function needsLoopSettlement(tx: FlashLoopTxRecord): boolean {
  if (tx.kind === 'open' || tx.kind === 'deloop') return true;
  return tx.kind === 'operator_repay' && !(tx.contextJson && (JSON.parse(tx.contextJson) as OperatorRepayTxContext).isSelfCancel);
}

export const pendingLoopEvidence = '规范回执的金库或 Morpho 日志不完整，等待原交易补证';

export const workingHedgeReceipt = '交易所返回非终态回执，进入查证';

export const waitingGtxReceipt = 'GTX Maker 挂单等待中';

export function hasWorkingHedgeEvidence(order: FlashLoopHedgeRecord): boolean {
  return order.remoteId !== null || !isZero(order.filledQty) || order.error === workingHedgeReceipt || order.error === waitingGtxReceipt
    || order.error === '随持仓人工核实归档' || order.error?.endsWith('（随持仓人工核实归档）') === true
    || (order.status === 'inflight' && order.ackAt !== null);
}

export function manualShortCloseReason(pos: FlashLoopPositionRecord): string {
  return `已请求仅平空单，账面净空 ${sub(pos.hedgeQty, pos.unwoundHedgeQty)} STRC，请核对剩余对冲及链上仓位`;
}

export function cumulativeUnwindForCollateral(pos: FlashLoopPositionRecord, closed: bigint): string {
  const collateral = BigInt(pos.collateralApyRaw);
  if (closed >= collateral) return pos.hedgeQty;
  const opened = units(pos.hedgeQty);
  return fromUnits(opened - opened * (collateral - closed) / collateral);
}

export function saleUnwindTarget(pos: FlashLoopPositionRecord): string {
  return `${pos.id}:${pos.closedCollateralApyRaw}/${pos.collateralApyRaw}`;
}

export function partialSaleRemainder(pos: FlashLoopPositionRecord, remaining: string, rules: FlashLoopStrcRules | null): boolean {
  return !!rules && BigInt(pos.closedCollateralApyRaw) < BigInt(pos.collateralApyRaw)
    && cmp(floorToStep(remaining, rules.qtyStep), rules.minQty) < 0;
}

export function unverifiedTip(tx: FlashLoopTxRecord): boolean {
  if (!needsLoopSettlement(tx)) return false;
  let ctx: { receiptEvidenceVersion?: number; collateralSpentRaw?: string | null; pendingReceipt?: unknown } | null;
  try { ctx = tx.contextJson ? JSON.parse(tx.contextJson) : null; } catch { return true; }
  return tx.error === pendingLoopEvidence || tx.error === '交易良性重组后规范金库或 Morpho 日志不完整，保留原账等待补证'
    || Boolean(ctx?.pendingReceipt) || ctx?.receiptEvidenceVersion !== 1 || (tx.kind === 'deloop' && ctx.collateralSpentRaw === null);
}

export function verifiedReceiptContext(ctx: object | null, proof: LoopSettlement): string {
  const complete: Record<string, unknown> = { ...ctx, receiptEvidenceVersion: 1 };
  if (proof.kind === 'open') {
    complete.actualEquityRaw = proof.equity.toString();
    complete.borrowedAssetsRaw = proof.debt.toString();
    complete.borrowedSharesRaw = proof.shares.toString();
    complete.suppliedCollateralRaw = proof.collateral.toString();
  } else {
    complete.repaidAssetsRaw = proof.assets.toString();
    complete.repaidSharesRaw = proof.shares.toString();
    if (proof.kind === 'deloop') {
      complete.withdrawnCollateralRaw = proof.withdrawn.toString();
      complete.collateralSpentRaw = proof.spent?.toString() ?? null;
      complete.swapProceedsRaw = proof.proceeds.toString();
    }
  }
  delete complete.pendingReceipt;
  return JSON.stringify(complete);
}

export interface SaleAllocation {
  positionId: string;
  previousHash: string | null;
  previousClosed: string;
  withdrawn: string;
  proceeds: string;
  repaid: string;
}

export function saleReceiptContext(ctx: object | null, proof: LoopSettlement, blockHash: string, applied: ReorgPositionSnapshot[]): string {
  const allocations: SaleAllocation[] = applied.map(s => ({
    positionId: s.positionId, previousHash: s.prevCloseTxHash, previousClosed: s.prevClosedCollateralApyRaw,
    withdrawn: s.appliedWithdrawnApyRaw!, proceeds: s.appliedSwapUsdcRaw!, repaid: s.appliedRepaidUsdcRaw!,
  }));
  return verifiedReceiptContext({ ...ctx, saleAllocationBlock: blockHash, allocations }, proof);
}

export function rawAmount(value: unknown): value is string {
  return typeof value === 'string' && /^\d{1,78}$/.test(value);
}

export function repaymentAllocations(snapshots: ReorgPositionSnapshot[], assets: bigint, shares: bigint): Array<{ assets: bigint; shares: bigint }> {
  const total = snapshots.reduce((sum, s) => sum + BigInt(s.prevBorrowSharesRaw), 0n);
  if (total === 0n) return snapshots.map(() => ({ assets: 0n, shares: 0n }));
  let cumulative = 0n;
  return snapshots.map(s => {
    const previous = cumulative;
    cumulative += BigInt(s.prevBorrowSharesRaw);
    return {
      assets: assets * cumulative / total - assets * previous / total,
      shares: shares * cumulative / total - shares * previous / total,
    };
  });
}

export function completeSettlement(proof: LoopSettlement | null): boolean {
  return proof !== null && (proof.kind !== 'deloop' || proof.spent !== null);
}

export function collateralSaleIssue(sale: Extract<LoopSettlement, { kind: 'deloop' }>): string | null {
  if (sale.spent === sale.withdrawn) return null;
  const spent = sale.spent === null ? '待核实' : `${sale.spent} 原始单位`;
  return `Morpho 撤押 ${sale.withdrawn} 原始单位，金库实际出售抵押品 ${spent}。请核对剩余 apyUSD 和 STRC 对冲`;
}

export function extractReplacementTxHash(detail?: string | null): string | null {
  if (!detail) return null;
  const m = detail.match(/0x[0-9a-fA-F]{64}/);
  return m ? m[0].toLowerCase() : null;
}
