import { parseDecimalToScaledString } from './apyx-exec-form.ts';
import {
  rawToString, resolveActiveFlashLoopMarket,
  type FlashLoopLiveTestCloseMode, type FlashLoopLiveTestPreview, type FlashLoopRouterPreference, type FlashLoopStateView,
} from './apyx-flash-loop-form.ts';

export interface ClosePreviewIntent {
  closeMode: FlashLoopLiveTestCloseMode;
  positionId: string | null;
  routerPreference: FlashLoopRouterPreference;
  customWithdrawApy: string;
  customRepayShares: string;
}

function buildLivePositionsDigest(s: FlashLoopStateView) {
  return s.activePositions
    .filter(p => p.mode === 'live' && p.status !== 'closed')
    .map(p => [
      p.id, p.createdAt, p.openTxHash, p.vaultAddress, p.marketId, p.marketKey, p.binanceAccountKey,
      p.status, p.hedgeQty, p.unwoundHedgeQty, p.collateralApyRaw, p.closedCollateralApyRaw, p.borrowSharesRaw,
    ]);
}

// 只保留决定本次平仓的证据，轮询时间和区块号变化不使同一份预检失效。
export function buildClosePreviewKey(s: FlashLoopStateView, intent: ClosePreviewIntent): string {
  const { wallet, binance } = s;
  const vs = wallet.onchain?.vaultState;
  const ps = wallet.onchain?.positionState;
  return JSON.stringify([
    s.revision, s.sessionId, s.mode, s.status,
    wallet.vaultAddress, wallet.operatorAddress, wallet.expectedOwner, wallet.expectedCodeHash, wallet.marketId,
    binance.configured, binance.account, binance.symbol, resolveActiveFlashLoopMarket(s).key,
    vs?.marketId, vs?.paused, vs?.allowOperatorDeLoop, rawToString(vs?.minSellPrice), vs?.maxLtvBps,
    rawToString(ps?.collateral), rawToString(ps?.borrowShares), buildLivePositionsDigest(s), intent,
  ]);
}

export function matchesClosePreview(
  state: FlashLoopStateView,
  intent: ClosePreviewIntent,
  preview: FlashLoopLiveTestPreview,
): boolean {
  const { closeMode, positionId } = intent;
  const ps = state.wallet.onchain?.positionState;
  if (preview.direction !== 'close' || !state.wallet.vaultAddress || preview.vaultAddress !== state.wallet.vaultAddress
    || preview.marketKey !== resolveActiveFlashLoopMarket(state).key
    || (preview.unwindCheck && preview.unwindCheck.accountId !== state.binance.account)) return false;
  // 仅平空由交易所持仓决定，RPC 离线时仍允许按原流程减险。
  if (closeMode === 'short_only') {
    return preview.forceCloseShortOnly === true && !!preview.positionId && (!positionId || positionId === preview.positionId)
      && state.activePositions.some(p => p.id === preview.positionId && p.mode === 'live' && p.status !== 'closed');
  }
  const collateral = rawToString(ps?.collateral);
  const shares = rawToString(ps?.borrowShares);
  const ratio = closeMode === 'ratio_25' ? 25 : closeMode === 'ratio_50' ? 50 : null;
  const targetId = ratio || closeMode === 'position' ? positionId : null;
  if (!collateral || !shares || !/^\d+$/.test(collateral) || !/^\d+$/.test(shares)
    || preview.vaultCollateralRaw !== collateral || preview.vaultBorrowSharesRaw !== shares
    || preview.forceCloseShortOnly || preview.routerPreference !== intent.routerPreference
    || preview.closeAll !== (closeMode === 'all') || preview.closeRatioPct !== ratio || preview.positionId !== targetId) return false;
  if (closeMode === 'custom') {
    const parsed = parseDecimalToScaledString(intent.customWithdrawApy, 18, '撤回抵押数量', { minRaw: 1n });
    return parsed.ok && parsed.value === preview.resolvedWithdrawApyRaw && /^\d+$/.test(intent.customRepayShares)
      && BigInt(intent.customRepayShares).toString() === preview.resolvedRepayShares;
  }
  if (!ratio) return true;
  if (typeof preview.closeSnapshot !== 'string' || !/^[0-9a-f]{64}$/.test(preview.closeSnapshot)) return false;

  // 与 pricing-gates.ts 同口径，按指定仓剩余抵押与整库抵押的较小值求比例，最少撤回一个原始单位。
  let base = BigInt(collateral);
  if (targetId) {
    const pos = state.activePositions.find(p => p.id === targetId && p.mode === 'live' && p.status !== 'closed');
    if (!pos || !/^\d+$/.test(pos.collateralApyRaw) || !/^\d+$/.test(pos.closedCollateralApyRaw)) return false;
    const remaining = BigInt(pos.collateralApyRaw) - BigInt(pos.closedCollateralApyRaw);
    if (remaining < base) base = remaining;
  }
  if (base <= 0n || !preview.resolvedRepayShares || !/^\d+$/.test(preview.resolvedRepayShares)) return false;
  const withdraw = (base * BigInt(ratio)) / 100n || 1n;
  // 还债份额由服务端结合路由报价和 LTV 解算，不按撤押比例反推。
  return preview.resolvedWithdrawApyRaw === withdraw.toString()
    && BigInt(preview.resolvedRepayShares) <= BigInt(shares)
    && (withdraw < BigInt(collateral) || preview.resolvedRepayShares === shares);
}
