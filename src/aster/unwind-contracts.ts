// Contracts, strict boundary validation and pure fixed-point quoting math for ASTER bilateral post-only (GTX) unwind.
// All quantity and price arithmetic uses 18-digit scaled bigints via decimal.ts; floating point is never used.
import { add, cmp, decimal, floorToStep, fromUnits, isMultiple, isZero, min, mul, sub, units } from '../decimal.ts';
import { ADL_SYMBOL } from '../adl-contracts.ts';
import { PAIR_ID, decimalField, exactKeys, integer, oneOf, reject, text } from '../contracts.ts';
import type { LimitOrderStatus } from './trading.ts';

export const UNWIND_MODES = ['symmetric', 'flatten'] as const;
export type UnwindMode = typeof UNWIND_MODES[number];
export const UNWIND_TIME_IN_FORCE = ['GTX', 'HIDDEN'] as const;
export type UnwindTimeInForce = typeof UNWIND_TIME_IN_FORCE[number];
export type UnwindLeg = 'sellLong' | 'buyShort';
export type UnwindTaskStatus = 'running' | 'pausing' | 'paused' | 'stopping' | 'halted' | 'completed' | 'canceled';
export type UnwindOrderState = 'prepared' | 'sending' | 'open' | 'canceling' | 'unknown' | 'filled' | 'canceled' | 'expired' | 'rejected' | 'not-sent' | 'not-created';

export const TERMINAL_UNWIND_TASKS: ReadonlySet<UnwindTaskStatus> = new Set(['completed', 'canceled']);
export const TERMINAL_UNWIND_ORDERS: ReadonlySet<UnwindOrderState> = new Set(['filled', 'canceled', 'expired', 'rejected', 'not-sent', 'not-created']);
export const UNWIND_CLIENT_PREFIX = 'unw-';
export const UNWIND_PREVIEW_TTL_MS = 30_000;

export interface UnwindConfig {
  mode: UnwindMode;
  timeInForce: UnwindTimeInForce;
  markGuard?: boolean;
  targetQty: string | null;
  clipQty: string;
  maxImbalanceQty: string;
  improveTicks: number;
  skewTicks: number;
  minGapTicks: number;
  intervalMs: number;
}

export interface UnwindPreviewInput {
  pairId: string;
  symbol: string;
  config: UnwindConfig;
}

export interface UnwindRuleBounds {
  tickSize: string;
  minPrice: string;
  maxPrice: string;
  quantityStep: string;
  minQuantity: string;
  maxQuantity: string;
  minNotional: string;
}

export const DEFAULT_UNWIND_PARAMS = Object.freeze({
  mode: 'flatten' as UnwindMode,
  timeInForce: 'GTX' as UnwindTimeInForce,
  markGuard: true,
  improveTicks: 1,
  skewTicks: 2,
  minGapTicks: 1,
  intervalMs: 3_000,
});

export function parseUnwindConfig(value: unknown, rule?: Pick<UnwindRuleBounds, 'quantityStep' | 'minQuantity' | 'maxQuantity'>): UnwindConfig {
  const raw = exactKeys(value, ['mode', 'targetQty', 'clipQty', 'maxImbalanceQty', 'improveTicks', 'skewTicks', 'minGapTicks', 'intervalMs'], ['timeInForce', 'markGuard']);
  const mode = oneOf(raw.mode, UNWIND_MODES, '平仓模式');
  const timeInForce: UnwindTimeInForce = raw.timeInForce === undefined ? 'GTX' : oneOf(raw.timeInForce, UNWIND_TIME_IN_FORCE, '挂单方式');
  const markGuard = raw.markGuard === undefined
    ? true
    : typeof raw.markGuard === 'boolean'
      ? raw.markGuard
      : reject('invalid_value', '标记价防毒流须为布尔值', 400);
  let targetQty: string | null = null;
  if (raw.targetQty !== null && raw.targetQty !== undefined) {
    targetQty = decimalField(raw.targetQty, '目标平仓量');
    if (mode === 'flatten') reject('invalid_value', '全平模式下目标平仓量须为空', 400);
  }
  const clipQty = decimalField(raw.clipQty, '单笔挂单量');
  const maxImbalanceQty = decimalField(raw.maxImbalanceQty, '最大净敞口');
  if (cmp(maxImbalanceQty, clipQty) < 0) reject('invalid_value', '最大净敞口不能小于单笔挂单量', 400);
  const improveTicks = integer(raw.improveTicks, 0, 5, '内缩档数');
  const skewTicks = integer(raw.skewTicks, 0, 10, '追平档数');
  const minGapTicks = integer(raw.minGapTicks, 1, 50, '最小防自成交间距');
  const intervalMs = integer(raw.intervalMs, 1_500, 30_000, '轮询间隔');
  if (rule) {
    if (!isMultiple(clipQty, rule.quantityStep)) reject('invalid_value', `单笔挂单量须为数量步长 ${rule.quantityStep} 的整数倍`, 400);
    if (cmp(clipQty, rule.minQuantity) < 0 || cmp(clipQty, rule.maxQuantity) > 0) reject('invalid_value', `单笔挂单量须在 ${rule.minQuantity} 至 ${rule.maxQuantity} 之间`, 400);
    if (!isMultiple(maxImbalanceQty, rule.quantityStep)) reject('invalid_value', `最大净敞口须为数量步长 ${rule.quantityStep} 的整数倍`, 400);
    if (targetQty !== null) {
      if (!isMultiple(targetQty, rule.quantityStep)) reject('invalid_value', `目标平仓量须为数量步长 ${rule.quantityStep} 的整数倍`, 400);
      if (cmp(targetQty, rule.minQuantity) < 0) reject('invalid_value', `目标平仓量不能小于最小下单量 ${rule.minQuantity}`, 400);
    }
  }
  return { mode, timeInForce, markGuard, targetQty, clipQty, maxImbalanceQty, improveTicks, skewTicks, minGapTicks, intervalMs };
}

export function parseUnwindPreviewRequest(value: unknown): UnwindPreviewInput {
  const raw = exactKeys(value, ['pairId', 'symbol', 'mode', 'targetQty', 'clipQty', 'maxImbalanceQty', 'improveTicks', 'skewTicks', 'minGapTicks', 'intervalMs'], ['timeInForce', 'markGuard']);
  const pairId = text(raw.pairId, '配对编号', PAIR_ID);
  const symbol = text(raw.symbol, '合约', ADL_SYMBOL);
  const { pairId: _p, symbol: _s, ...configRaw } = raw;
  return { pairId, symbol, config: parseUnwindConfig(configRaw) };
}

export interface StrippedBook {
  extBid: string | null;
  extBidQty: string | null;
  extAsk: string | null;
  extAskQty: string | null;
}

/** Subtracts our own resting GTX orders from the venue depth snapshot so we never quote against ourselves. */
export function stripOwnBook(
  book: { bids: readonly [string, string][]; asks: readonly [string, string][] },
  own: { buy?: { price: string; remainingQty: string } | null; sell?: { price: string; remainingQty: string } | null },
): StrippedBook {
  const stripSide = (levels: readonly [string, string][], order: { price: string; remainingQty: string } | null | undefined): { price: string | null; qty: string | null } => {
    let rem = order && !isZero(order.remainingQty) ? units(order.remainingQty) : 0n;
    const ownPriceU = order ? units(order.price) : null;
    for (const [priceText, qtyText] of levels) {
      const pU = units(priceText);
      let qU = units(qtyText);
      if (ownPriceU !== null && rem > 0n && pU === ownPriceU) {
        const deduct = qU < rem ? qU : rem;
        qU -= deduct;
        rem -= deduct;
      }
      if (qU > 0n) return { price: decimal(priceText), qty: fromUnits(qU) };
    }
    return { price: null, qty: null };
  };
  const bid = stripSide(book.bids, own.buy);
  const ask = stripSide(book.asks, own.sell);
  return { extBid: bid.price, extBidQty: bid.qty, extAsk: ask.price, extAskQty: ask.qty };
}

export interface QuoteLeg { price: string; quantity: string }
export interface ComputeQuotesInput {
  extBid: string | null;
  extAsk: string | null;
  markPrice?: string | null;
  tickSize: string;
  minPrice: string;
  maxPrice: string;
  quantityStep: string;
  minQuantity: string;
  maxQuantity: string;
  minNotional: string;
  sellRemaining: string;
  buyRemaining: string;
  config: UnwindConfig;
}
export interface ComputeQuotesResult {
  buy: QuoteLeg | null;
  sell: QuoteLeg | null;
  netShift: string;
  pauseReason: { buy: string | null; sell: string | null };
}

const floorDiv = (num: bigint, den: bigint): bigint => num / den;
const ceilDiv = (num: bigint, den: bigint): bigint => (num + den - 1n) / den;

function pickClipQuantity(
  remaining: string,
  room: string,
  clipQty: string,
  refPrice: string,
  rule: Pick<ComputeQuotesInput, 'quantityStep' | 'minQuantity' | 'maxQuantity' | 'minNotional'>,
): { qty: string | null; reason: string | null } {
  if (cmp(remaining, rule.minQuantity) < 0) return { qty: null, reason: '已平清' };
  const cap = min(room, rule.maxQuantity);
  if (cmp(cap, rule.minQuantity) < 0) return { qty: null, reason: '净敞口达上限，暂停挂单等待对侧追平' };
  const baseLimit = min(clipQty, min(remaining, cap));
  let qty = floorToStep(baseLimit, rule.quantityStep);
  if (cmp(qty, rule.minQuantity) < 0) return { qty: null, reason: '净敞口达上限，暂停挂单等待对侧追平' };
  // Merge a sub-minNotional tail when doing so still fits within room, maxQuantity and 1.2x clipQty.
  const leftover = sub(remaining, qty);
  if (!isZero(leftover) && !isZero(rule.minNotional) && cmp(mul(leftover, refPrice), rule.minNotional) < 0) {
    const mergeCap = min(cap, mul(clipQty, '1.2'));
    if (cmp(remaining, mergeCap) <= 0) {
      const merged = floorToStep(remaining, rule.quantityStep);
      if (cmp(merged, rule.minQuantity) >= 0 && cmp(merged, cap) <= 0) qty = merged;
    }
  }
  // Never emit an order clamped below minNotional by tight imbalance room while overall remaining is still tradable.
  if (!isZero(rule.minNotional) && cmp(mul(qty, refPrice), rule.minNotional) < 0) {
    if (cmp(mul(min(remaining, rule.maxQuantity), refPrice), rule.minNotional) >= 0 && cmp(room, remaining) < 0) {
      return { qty: null, reason: '净敞口接近上限（可用额度不足最小名义金额），等待对侧追平' };
    }
  }
  return { qty, reason: null };
}

/**
 * Computes staggered Post-Only (GTX) prices and sizes for both legs with inventory skew and a strict
 * minimum separation (`minGapTicks * tickSize`) so the two sub-accounts never cross each other.
 */
export function computeQuotes(input: ComputeQuotesInput): ComputeQuotesResult {
  const { extBid, extAsk, tickSize, minPrice, maxPrice, quantityStep, minQuantity, maxQuantity, minNotional, sellRemaining, buyRemaining, config } = input;
  const netShift = sub(buyRemaining, sellRemaining);
  if (!extBid || !extAsk || cmp(extBid, extAsk) >= 0) {
    return { buy: null, sell: null, netShift, pauseReason: { buy: '外部盘口无效或倒挂', sell: '外部盘口无效或倒挂' } };
  }
  const sellDone = cmp(sellRemaining, minQuantity) < 0;
  const buyDone = cmp(buyRemaining, minQuantity) < 0;
  const maxImb = config.maxImbalanceQty;
  const sellRoom = buyDone ? sellRemaining : cmp(sub(maxImb, netShift), '0') > 0 ? sub(maxImb, netShift) : '0';
  const buyRoom = sellDone ? buyRemaining : cmp(add(maxImb, netShift), '0') > 0 ? add(maxImb, netShift) : '0';

  const buyPick = pickClipQuantity(buyRemaining, buyRoom, config.clipQty, extBid, { quantityStep, minQuantity, maxQuantity, minNotional });
  const sellPick = pickClipQuantity(sellRemaining, sellRoom, config.clipQty, extAsk, { quantityStep, minQuantity, maxQuantity, minNotional });
  const pauseReason = { buy: buyPick.reason, sell: sellPick.reason };

  if (!buyPick.qty && !sellPick.qty) return { buy: null, sell: null, netShift, pauseReason };

  const tick = units(tickSize);
  const bidU = units(extBid);
  const askU = units(extAsk);
  const minPU = ceilDiv(units(minPrice), tick) * tick;
  const maxPU = floorDiv(units(maxPrice), tick) * tick;
  if (tick <= 0n || minPU > maxPU) {
    return { buy: null, sell: null, netShift, pauseReason: { buy: '合约价格边界无效', sell: '合约价格边界无效' } };
  }
  const alignedBidU = floorDiv(bidU, tick) * tick;
  const alignedAskU = ceilDiv(askU, tick) * tick;
  // Strict bounds that never cross the external opposite top-of-book.
  const maxSafeBuyU = floorDiv(askU - 1n, tick) * tick;
  const minSafeSellU = (floorDiv(bidU, tick) + 1n) * tick;
  const gapU = BigInt(config.minGapTicks) * tick;

  const shiftU = units(netShift);
  const absShiftU = shiftU < 0n ? -shiftU : shiftU;
  const capU = units(maxImb);
  const effU = capU > 0n ? (absShiftU > capU ? capU : absShiftU) : 0n;
  const boost = effU > 0n && config.skewTicks > 0 ? Number(ceilDiv(BigInt(config.skewTicks) * effU, capU)) : 0;
  const retreat = boost;

  let buyOffset = BigInt(config.improveTicks);
  let sellOffset = BigInt(config.improveTicks);
  if (shiftU > 0n) {
    buyOffset = BigInt(config.improveTicks + boost);
    sellOffset = BigInt(config.improveTicks - retreat);
  } else if (shiftU < 0n) {
    sellOffset = BigInt(config.improveTicks + boost);
    buyOffset = BigInt(config.improveTicks - retreat);
  }

  let buyU: bigint | null = buyPick.qty ? alignedBidU + buyOffset * tick : null;
  let sellU: bigint | null = sellPick.qty ? alignedAskU - sellOffset * tick : null;

  const markGuardEnabled = config.markGuard !== false;
  const markU = markGuardEnabled && input.markPrice && !isZero(input.markPrice) ? units(input.markPrice) : 0n;
  const buyLagging = shiftU > 0n;
  const sellLagging = shiftU < 0n;

  if (markGuardEnabled && markU > 0n) {
    if (buyU !== null) {
      if (markU <= bidU) {
        if (!buyLagging) {
          buyU = null;
          pauseReason.buy = pauseReason.buy ?? '标记价不高于外部买一，暂停买单防逆向成交';
        } else if (buyU > alignedBidU) {
          buyU = alignedBidU;
        }
      } else {
        const maxMarkBuyU = buyLagging ? floorDiv(markU, tick) * tick : floorDiv(markU - 1n, tick) * tick;
        if (buyU > maxMarkBuyU) buyU = maxMarkBuyU;
      }
    }
    if (sellU !== null) {
      if (markU >= askU) {
        if (!sellLagging) {
          sellU = null;
          pauseReason.sell = pauseReason.sell ?? '标记价不低于外部卖一，暂停卖单防逆向成交';
        } else if (sellU < alignedAskU) {
          sellU = alignedAskU;
        }
      } else {
        const minMarkSellU = sellLagging ? ceilDiv(markU, tick) * tick : (floorDiv(markU, tick) + 1n) * tick;
        if (sellU < minMarkSellU) sellU = minMarkSellU;
      }
    }
  } else if (markGuardEnabled) {
    // Fallback without live mark price: soft-cap aggressive quotes at book midpoint so resting orders stay passive.
    const midU = (bidU + askU) / 2n;
    const floorMidU = floorDiv(midU, tick) * tick;
    const ceilMidU = ceilDiv(midU, tick) * tick;
    if (buyU !== null && buyU > floorMidU) buyU = floorMidU;
    if (sellU !== null && sellU < ceilMidU) sellU = ceilMidU;
  }

  if (buyU !== null) {
    if (buyU > maxSafeBuyU) buyU = maxSafeBuyU;
    if (buyU < minPU) buyU = minPU;
    if (buyU >= askU || buyU > maxPU || buyU < minPU) {
      buyU = null;
      pauseReason.buy = pauseReason.buy ?? '盘口过窄或越过价格边界，暂停挂买单';
    }
  }
  if (sellU !== null) {
    if (sellU < minSafeSellU) sellU = minSafeSellU;
    if (sellU > maxPU) sellU = maxPU;
    if (sellU <= bidU || sellU < minPU || sellU > maxPU) {
      sellU = null;
      pauseReason.sell = pauseReason.sell ?? '盘口过窄或越过价格边界，暂停挂卖单';
    }
  }

  if (buyU !== null && sellU !== null && sellU - buyU < gapU) {
    if (shiftU > 0n) {
      const raised = buyU + gapU;
      if (raised <= maxPU && raised > bidU) sellU = raised;
      else { sellU = null; pauseReason.sell = '维持最小防自成交间距已超价格上限，优先保留买单'; }
    } else if (shiftU < 0n) {
      const lowered = sellU - gapU;
      if (lowered >= minPU && lowered < askU) buyU = lowered;
      else { buyU = null; pauseReason.buy = '维持最小防自成交间距已低于价格下限，优先保留卖单'; }
    } else {
      // Balanced: step both sides outward alternately while respecting exchange price limits.
      let turnBuy = true;
      while (sellU - buyU < gapU) {
        const canBuy = buyU - tick >= minPU;
        const canSell = sellU + tick <= maxPU;
        if (!canBuy && !canSell) break;
        if (turnBuy && canBuy) buyU -= tick;
        else if (!turnBuy && canSell) sellU += tick;
        else if (canBuy) buyU -= tick;
        else sellU += tick;
        turnBuy = !turnBuy;
      }
      if (sellU - buyU < gapU) {
        sellU = null;
        pauseReason.sell = '盘口价格空间不足以保持防自成交间距，暂停卖单';
      }
    }
  }

  // Final non-negotiable invariant checks before any order leaves this module.
  if (buyU !== null && (buyU >= askU || buyU < minPU || buyU > maxPU || buyU % tick !== 0n)) {
    buyU = null;
    pauseReason.buy = '买单报价未通过防吃单检查';
  }
  if (sellU !== null && (sellU <= bidU || sellU < minPU || sellU > maxPU || sellU % tick !== 0n)) {
    sellU = null;
    pauseReason.sell = '卖单报价未通过防吃单检查';
  }
  if (buyU !== null && sellU !== null && sellU - buyU < gapU) {
    if (shiftU >= 0n) {
      sellU = null;
      pauseReason.sell = '双边报价未满足防自成交最小间距，暂停卖单';
    } else {
      buyU = null;
      pauseReason.buy = '双边报价未满足防自成交最小间距，暂停买单';
    }
  }
  // Suppress quotes pushed below exchange minNotional by improveTicks/minGapTicks or price drift while remaining target is still tradable.
  if (buyU !== null && buyPick.qty && !isZero(minNotional) && cmp(mul(buyPick.qty, fromUnits(buyU)), minNotional) < 0) {
    if (cmp(mul(min(buyRemaining, maxQuantity), extBid), minNotional) >= 0) {
      buyU = null;
      pauseReason.buy = pauseReason.buy ?? '买单按限价估算名义金额低于交易所最小要求，暂停挂买单';
    }
  }
  if (sellU !== null && sellPick.qty && !isZero(minNotional) && cmp(mul(sellPick.qty, fromUnits(sellU)), minNotional) < 0) {
    if (cmp(mul(min(sellRemaining, maxQuantity), extAsk), minNotional) >= 0) {
      sellU = null;
      pauseReason.sell = pauseReason.sell ?? '卖单按限价估算名义金额低于交易所最小要求，暂停挂卖单';
    }
  }

  return {
    buy: buyU !== null && buyPick.qty ? { price: fromUnits(buyU), quantity: buyPick.qty } : null,
    sell: sellU !== null && sellPick.qty ? { price: fromUnits(sellU), quantity: sellPick.qty } : null,
    netShift,
    pauseReason,
  };
}

export interface CancelDecisionInput {
  side: 'buy' | 'sell';
  orderPrice: string;
  remainingQty: string;
  createdAt: number;
  now: number;
  minRestMs: number;
  want: QuoteLeg | null;
  extBid: string | null;
  extAsk: string | null;
  oppositeOrderPrice: string | null;
  oppositeWantPrice: string | null;
  minGapTicks: number;
  tickSize: string;
  markPrice?: string | null;
  isLagging?: boolean;
  tightAdverse?: boolean;
  lastFillAt?: number | null;
  fastRestMs?: number;
}

/** Hysteresis check deciding whether a resting GTX order must be canceled (immediately or after fastRestMs/minRestMs). */
export function shouldCancelOpenOrder(input: CancelDecisionInput): string | null {
  const {
    side, orderPrice, remainingQty, createdAt, now, minRestMs, want, extBid, extAsk,
    oppositeOrderPrice, oppositeWantPrice, minGapTicks, tickSize,
    markPrice, isLagging = false, tightAdverse = false, lastFillAt = null, fastRestMs = 500,
  } = input;
  if (!want) return '目标暂停或已完成，撤销挂单';
  if (cmp(remainingQty, want.quantity) > 0) return '挂单剩余量超过允许敞口，撤单重挂';
  if (side === 'buy' && extAsk && cmp(orderPrice, extAsk) >= 0) return '外部卖一已贴近或低于买单价，立即撤单';
  if (side === 'sell' && extBid && cmp(orderPrice, extBid) <= 0) return '外部买一已贴近或高于卖单价，立即撤单';

  const gapU = BigInt(minGapTicks) * units(tickSize);
  const priceU = units(orderPrice);
  for (const opp of [oppositeOrderPrice, oppositeWantPrice]) {
    if (!opp) continue;
    const oppU = units(opp);
    if (side === 'buy' && oppU - priceU < gapU) return '与对侧卖单间距不足防自成交门槛，立即撤单';
    if (side === 'sell' && priceU - oppU < gapU) return '与对侧买单间距不足防自成交门槛，立即撤单';
  }

  const diff = cmp(orderPrice, want.price);
  if (diff === 0) return null;

  const tickU = units(tickSize);
  const wantU = units(want.price);
  const adverse = (side === 'buy' && diff > 0) || (side === 'sell' && diff < 0);

  if (adverse && markPrice && !isZero(markPrice)) {
    const markU = units(markPrice);
    if (markU > 0n) {
      if (side === 'buy' && (isLagging ? priceU > markU : priceU >= markU)) {
        return '挂单价已触及或高于标记价，立即撤单防逆向成交';
      }
      if (side === 'sell' && (isLagging ? priceU < markU : priceU <= markU)) {
        return '挂单价已触及或低于标记价，立即撤单防逆向成交';
      }
    }
  }
  // Only retreat immediately on >= 2-tick adverse drift (1-tick crossing is already caught above).
  if ((side === 'buy' && priceU - wantU >= 2n * tickU) || (side === 'sell' && wantU - priceU >= 2n * tickU)) {
    return '盘口外移，立即撤单跟价';
  }
  if (adverse && tightAdverse) {
    if (lastFillAt !== null && lastFillAt > createdAt) {
      return '成交后盘口逆向偏移，立即撤单退让';
    }
    if (now - createdAt >= fastRestMs) {
      return '净敞口保护期内盘口逆向偏移，快撤跟价';
    }
  }
  if (isLagging && !adverse) {
    if (lastFillAt !== null && lastFillAt > createdAt) {
      return '对侧刚成交，落后侧立即改价追平';
    }
    const chaseGapU = side === 'buy' ? wantU - priceU : priceU - wantU;
    if (chaseGapU >= 2n * tickU && now - createdAt >= fastRestMs) {
      return '落后侧偏离追平目标，快撤追价';
    }
  }
  if (now - createdAt >= minRestMs) {
    return adverse ? '盘口外移且已满最小挂单时长，改价跟单' : '盘口拉开且已满最小挂单时长，改价追近';
  }
  return null;
}

export const orderStatusToState = (status: LimitOrderStatus): UnwindOrderState => {
  if (status === 'new' || status === 'partially-filled') return 'open';
  if (status === 'filled') return 'filled';
  if (status === 'canceled') return 'canceled';
  if (status === 'expired') return 'expired';
  return 'rejected';
};
