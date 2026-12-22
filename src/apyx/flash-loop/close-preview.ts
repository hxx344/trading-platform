import type { FlashLoopOnchainStatus } from '../flash-loop-wallet.ts';
import type { FlashLoopEngineHost } from './context.ts';
import { hashPayload } from './types.ts';

// 只读预检与手动平仓共享的乐观锁。摘要不替代钱包校验、额度或签名权限。
export function closePreviewContext(eng: FlashLoopEngineHost): string {
  return hashPayload('fl-close-context', {
    wallet: eng.currentWalletFingerprint(),
    account: eng.hedger.accountKey(),
    session: eng.sessionId,
    mode: eng.mode,
    status: eng.status,
    revision: eng.configState.revision,
    positions: eng.store.listActivePositions('live').map(p => [
      p.id, p.createdAt, p.openTxHash, p.vaultAddress, p.marketId, p.marketKey, p.binanceAccountKey,
      p.status, p.hedgeQty, p.unwoundHedgeQty, p.collateralApyRaw, p.closedCollateralApyRaw, p.borrowSharesRaw,
    ]),
  });
}

export function closePreviewSnapshot(context: string, oc: FlashLoopOnchainStatus | null, intent: {
  closeRatioPct: number;
  positionId: string | null;
  routerPreference: string;
  withdrawApy: bigint;
  repayShares: bigint;
}): string | null {
  const ps = oc?.positionState;
  const vs = oc?.vaultState;
  if (!oc || oc.error || !oc.codeVerified || !ps || !vs) return null;
  return hashPayload('fl-close-ratio', {
    context, ...intent, withdrawApy: intent.withdrawApy.toString(), repayShares: intent.repayShares.toString(),
    vault: oc.vaultAddress, operator: oc.operatorAddress, market: vs.marketId, owner: vs.owner,
    collateral: ps.collateral.toString(), borrowShares: ps.borrowShares.toString(),
    paused: vs.paused, allowOperatorDeLoop: vs.allowOperatorDeLoop, minSellPrice: vs.minSellPrice.toString(),
    maxLtvBps: vs.maxLtvBps, maxEquityTopUpPerTx: vs.maxEquityTopUpPerTx.toString(),
  });
}
