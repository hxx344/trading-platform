import { UUID, VENUE_NAMES, VENUE_SETTLE_ASSET, type Venue } from '../../../src/contracts.ts';
import { cmp, decimal, mul, sub } from '../../../src/decimal.ts';
import type { NativePortfolioView, NativeSpreadPositionPair, NativeUnmatchedPosition } from '../../../src/dual-leg/native-portfolio.ts';
import type { NativeSingleOrder } from '../../../src/legs/executor.ts';
import { nativeLegLive } from './native-spread-form.ts';

export interface SingleDraft { row: NativeUnmatchedPosition; method: 'add' | 'reduce'; pairId?: string }

/** Pair actions must use the exact server-issued residual and never reconstruct a ticket from a displayed net. */
export function pairBalance(pair: NativeSpreadPositionPair, portfolio: NativePortfolioView) {
  const side = cmp(pair.netQuantity, '0') > 0 ? 'long' : 'short';
  const source = pair[side], peer = side === 'long' ? pair.short : pair.long;
  const gap = side === 'short' ? sub('0', pair.netQuantity) : pair.netQuantity;
  if (gap === '0' || pair.ruleId || pair.manualConflict || !pair.canCloseManually || pair.adlStatus === 'pending'
    || cmp(sub(source.totalQuantity, peer.totalQuantity), gap) !== 0 || cmp(peer.totalQuantity, pair.matchedQuantity) !== 0) return null;
  const rows = portfolio.unmatched.filter(r => r.symbol === pair.symbol && r.assetClass === pair.assetClass && r.base === pair.base);
  const row = rows[0];
  if (rows.length !== 1 || !row || row.side !== side || row.venue !== source.venue || row.venueSymbol !== source.venueSymbol
    || row.accountId !== source.accountId || row.accountMode !== source.accountMode || row.marginMode !== source.marginMode
    || cmp(row.totalQuantity, source.totalQuantity) !== 0 || cmp(row.quantity, gap) !== 0) return null;
  return { row, peer, gap };
}
export interface SinglePreview {
  id: string; expiresAt: number; notional: string; intent: { preset: 'single'; single: NativeSingleOrder };
  legs: { venue: Venue; symbol: string; side: 'long' | 'short'; orderSide: 'buy' | 'sell'; priceBound: string; reduceOnly: boolean;
    accountId: string; quantity: string; instrument: { contractSize: string; settleAsset: string }; nativeLead: { tif: string } }[];
}
export const singleTitle = (method: SingleDraft['method']) => method === 'reduce' ? '单腿减仓' : '单腿补齐';

export function singleIssue({ row, method, pairId }: SingleDraft, portfolio: NativePortfolioView, stale: boolean) {
  if (stale || !portfolio.summary.complete || !portfolio.accounts.length
    || !portfolio.accounts.every(account => nativeLegLive(portfolio, account, stale))) return '请等待全部账户刷新持仓';
  if (row.manual || row.manualStale) return '请先核实并取消手动保留标记';
  if (row.ruleId || !row.tradableNative) return row.ruleId ? '规则占用' : '不支持交易';
  if (row.single?.reason) return row.single.reason;
  const current = portfolio.unmatched.find(r => r.single?.baselineId && r.single.baselineId === row.single?.baselineId);
  if (!current || !current.single || current.manual || current.manualStale || current.ruleId || !current.tradableNative
    || row.venue !== current.venue || row.symbol !== current.symbol || row.side !== current.side || row.quantity !== current.quantity) return '账户或持仓变化，请重新带入';
  if (current.single.reason) return current.single.reason;
  if (pairId) {
    const pair = portfolio.pairs.find(p => p.id === pairId);
    const balance = pair && pairBalance(pair, portfolio);
    if (!balance || balance.row !== current) return '配对或缺口已变化，请重新带入';
    if (method === 'add' && (current.single.targets.length !== 1 || current.single.targets[0] !== balance.peer.venue)) return '原对侧不支持补齐';
  }
  if (method === 'reduce' ? !current.single.reduce : !current.single.targets.length) {
    return method === 'reduce' ? '该场所不支持单腿委托' : '缺少支持补齐的已绑定场所';
  }
  return '';
}
export function makeSingleOrder({ row, method }: SingleDraft, target: Venue, quantity: string, bps: string) {
  if (!row.single?.baselineId || row.manual || row.manualStale || row.ruleId || !row.tradableNative || row.single.reason
    || (method === 'add' ? target === row.venue || !row.single.targets.includes(target) : target !== row.venue || !row.single.reduce)) {
    throw new Error('单腿操作不可用，请重新核对持仓');
  }
  let amount: string;
  try { amount = decimal(quantity.trim(), 'positive'); } catch { throw new Error('请填写正的标的数量'); }
  if (cmp(amount, row.quantity) > 0) throw new Error('数量超过未配平缺口');
  if (!/^[1-9]\d{0,3}$/.test(bps) || Number(bps) > 1000) throw new Error('价格保护须为 1 至 1000 个基点');
  return { single: { method, source: row.venue, target, quantity: amount, slippageBps: Number(bps), baselineId: row.single.baselineId } };
}
export function verifySingle(plan: SinglePreview, order: NativeSingleOrder, row: NativeUnmatchedPosition, accountId: string | undefined) {
  const preview = plan?.intent?.single, leg = plan?.legs?.[0];
  const side = order.method === 'reduce' ? row.side : row.side === 'long' ? 'short' : 'long';
  if (!preview || plan.intent.preset !== 'single' || typeof plan.id !== 'string' || !UUID.test(plan.id) || !Number.isFinite(plan.expiresAt)
    || (Object.keys(order) as (keyof NativeSingleOrder)[]).some(key => preview[key] !== order[key])
    || !leg || plan.legs.length !== 1 || leg.venue !== order.target || leg.symbol !== row.symbol || leg.side !== side
    || !accountId || leg.accountId !== accountId || leg.orderSide !== (row.side === 'long' ? 'sell' : 'buy')
    || leg.reduceOnly !== (order.method === 'reduce') || leg.nativeLead?.tif !== 'ioc' || leg.instrument?.settleAsset !== VENUE_SETTLE_ASSET[leg.venue]
    || cmp(mul(decimal(leg.quantity, 'positive'), decimal(leg.instrument.contractSize, 'positive')), order.quantity) !== 0
    || !decimal(leg.priceBound, 'positive') || !decimal(plan.notional, 'positive')) throw new Error('预览与单腿操作不一致，请重新核对');
  return plan;
}
export function singleDescription(plan: SinglePreview, row: NativeUnmatchedPosition) {
  const leg = plan.legs[0]!, order = plan.intent.single, unit = leg.instrument.settleAsset;
  const side = leg.side === 'long' ? '多' : '空';
  const settlement = row.quoteCurrency === unit ? '' : `原仓以 ${row.quoteCurrency} 结算，补齐仓以 ${unit} 结算，按标的数量补齐，不换汇。`;
  return `${settlement}${VENUE_NAMES[leg.venue]} ${leg.accountId} · ${leg.symbol} · ${leg.orderSide === 'buy' ? '买入' : '卖出'}${leg.reduceOnly ? '平' : '开'}${side} ${order.quantity} ${row.base}${leg.reduceOnly ? '（只减仓）' : ''}。IOC 保护限价 ${leg.priceBound} ${unit}，预计名义金额 ${plan.notional} ${unit}。只发一笔，未成交部分不补发。`;
}
