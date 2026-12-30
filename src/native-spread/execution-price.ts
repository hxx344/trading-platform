import { reject, VENUE_NAMES, type Quote } from '../contracts.ts';
import { cmp, fromUnits, min, units } from '../decimal.ts';
import type { PairJob, PairPreview, PlannedLeg } from '../legs/executor.ts';
import { meetsThreshold, type NativeTicket } from '../native-contracts.ts';
import type { NativeDepth } from './execution-depth.ts';

const scale = units('1');
const central = new Set(['binance', 'bybit', 'okx', 'gate', 'bitget', 'aster']);
export const dynamicPair = (ticket: NativeTicket) => central.has(ticket.longVenue) && central.has(ticket.shortVenue);

// Give each side room to move, then enforce the joint threshold again, both at
// preview and at actual size at send. The executor also intersects the preview band.
export function triggerBands(ticket: NativeTicket, trigger: [string, string], cap?: string): [string, string] {
  const buy = (price: string) => fromUnits(units(price) * BigInt(10000 + ticket.slippageBps) / 10000n);
  const sell = (price: string) => fromUnits((units(price) * BigInt(10000 - ticket.slippageBps) + 9999n) / 10000n);
  if (ticket.action === 'close') return [sell(trigger[0]), buy(trigger[1])];
  const limit = buy(trigger[0]);
  return [cap ? min(limit, fromUnits(units(cap) * scale / units(ticket.quantity))) : limit, sell(trigger[1])];
}

export function needsFullLead(lead: PlannedLeg, hedge: PlannedLeg, open: boolean) {
  const unit = units(lead.instrument.quantityStep) * units(lead.instrument.contractSize);
  const other = hedge.instrument;
  return unit % (units(other.quantityStep) * units(other.contractSize)) !== 0n ||
    unit < units(other.minQuantity) * units(other.contractSize) ||
    (open && unit * units(hedge.priceBound ?? hedge.quote.bid) < units(other.minNotional) * scale ** 2n);
}

export function protectNativePlan(plan: PairPreview, books: readonly [Quote, Quote], automatic: boolean, threshold?: string, requireFok = false) {
  const [lead, hedge] = plan.legs;
  const longShortBooks: readonly [Quote, Quote] = lead.side === 'long' ? books : [books[1], books[0]];
  const mismatch = needsFullLead(lead, hedge, plan.intent.action === 'open');
  if (lead.orderType === 'local-chase') {
    if (threshold !== undefined && !meetsThreshold(plan.intent.action, longShortBooks, threshold)) {
      reject('price_moved', '重新预览时毛价差已越过阈值，等待新盘口', 409);
    }
    // Keep the persisted timedMaker guard for all automatic batches with an explicitly selected maker.
    const timedMaker = automatic && plan.intent.native?.makerLeadSide && !plan.intent.native.increase;
    if (timedMaker && threshold === undefined) reject('native_threshold', '自动挂单缺少价差保护，未发送', 409);
    lead.nativeLead = { tif: 'gtx', automatic, ...(threshold !== undefined ? { threshold } : {}), ...(timedMaker ? { timedMaker: true } : {}) };
    const makerMode = lead.venue === 'hyperliquid' || lead.venue === 'hl-xyz' ? 'Alo 被动只挂单' : 'Post-Only 被动只挂单';
    plan.notes.push(`首腿采用 ${makerMode} 挂在己方盘口，确认实际成交后仅按新增净成交差额市价对冲。`);
    if (mismatch) {
      plan.notes.push('首腿部分成交时可能不足对冲所下单门槛，剩余敞口需要人工处理。');
    }
    return;
  }
  const fok = (requireFok || mismatch) && (lead.venue === 'binance' || lead.venue === 'bybit');
  if (fok && !lead.instrument.supportsFok) reject('native_fok', '首腿单步无法在对冲所配平，当前合约未确认支持 FOK，未下单', 409);
  if (threshold !== undefined && !meetsThreshold(plan.intent.action, longShortBooks, threshold)) {
    reject('price_moved', '重新预览时毛价差已越过阈值，等待新盘口', 409);
  }
  lead.nativeLead = { tif: fok ? 'fok' : 'ioc', automatic, ...(threshold !== undefined ? { threshold } : {}) };
  if (fok) {
    plan.notes = plan.notes.map(note => note.replace('以 IOC 限价', '以 FOK 限价').replace('未即时成交的部分由交易所撤销', '无法立即全部成交则整笔取消'));
    plan.notes.push('为避免部分成交无法配平，首腿采用 FOK 整笔成交或取消，确认成交后才对冲。');
  } else if (mismatch) {
    plan.notes.push('首腿部分成交时可能不足对冲所下单门槛，剩余敞口需要人工处理。');
  }
}

export function protectedExecution(job: Pick<PairJob, 'legs' | 'action'>, books: readonly [Quote, Quote], depth?: NativeDepth) {
  const [lead, hedge] = job.legs;
  const policy = lead.nativeLead;
  if (!policy) return;
  const open = job.action === 'open';
  const makerLead = policy.tif === 'gtx' || lead.orderType === 'local-chase';
  const pinMaker = makerLead && (lead.nativeIncrease || policy.timedMaker);
  if (policy.timedMaker && policy.threshold === undefined) reject('native_threshold', '自动挂单缺少价差保护，未发送', 409);
  if (pinMaker && policy.threshold !== undefined
    && !meetsThreshold(job.action, lead.side === 'long' ? books : [books[1], books[0]], policy.threshold)) {
    reject('price_moved', (lead.nativeIncrease ? '分时加仓' : open ? '开仓' : '平仓') + '毛价差已越过阈值，未发送首腿挂单', 409);
  }
  const quote = (leg: PlannedLeg) => {
    const top = books[leg.index];
    if (makerLead && leg.index === 0) {
      const passive = leg.orderSide === 'buy' ? top.bid : top.ask;
      if (!leg.priceBound || (leg.orderSide === 'buy' ? cmp(passive, leg.priceBound) > 0 : cmp(passive, leg.priceBound) < 0)) {
        reject('price_moved', VENUE_NAMES[leg.venue] + ' 被动挂单价已越过保护界限，未发送', 409);
      }
      return { worst: passive, sweep: undefined };
    }
    const sweep = depth?.sweep(top, leg.orderSide, leg.quantity);
    const worst = sweep?.worst ?? (leg.orderSide === 'buy' ? top.ask : top.bid);
    if (!leg.priceBound || (leg.orderSide === 'buy' ? cmp(worst, leg.priceBound) > 0 : cmp(worst, leg.priceBound) < 0)) {
      reject('price_moved', VENUE_NAMES[leg.venue] + ' 保护价内深度不足，未发送', 409);
    }
    return { worst, sweep };
  };
  const a = quote(lead), b = quote(hedge);
  if (policy.timedMaker) {
    // The spread trigger uses the active side of *both* books. A passive
    // resting price must not hide a thin or adverse level on the lead.
    const sweep = depth?.sweep(books[0], lead.orderSide, lead.quantity);
    const buy = lead.orderSide === 'buy';
    const active = sweep?.worst ?? (buy ? books[0].ask : books[0].bid);
    if (!makerLead || !lead.priceBound || (buy ? cmp(active, lead.priceBound) > 0 : cmp(active, lead.priceBound) < 0)) {
      reject('price_moved', '首腿在保护价内的可成交深度不足，未发送', 409);
    }
    const [long, short] = lead.side === 'long' ? [active, b.worst] : [b.worst, active];
    if (!meetsThreshold(job.action, [{ bid: long, ask: long }, { bid: short, ask: short }], policy.threshold!)) {
      reject('price_moved', '两腿整批可成交价差未达到阈值，未发送', 409);
    }
  }
  if (open && units(hedge.quantity) * units(hedge.instrument.contractSize) * units(b.worst) < units(hedge.instrument.minNotional) * scale ** 2n) {
    reject('min_notional', '整批对冲金额不足交易所下限，未发送', 409);
  }
  let limit = lead.priceBound!;
  if (policy.threshold !== undefined) {
    const tick = units(lead.instrument.tickSize);
    const factor = units('100') + units(policy.threshold);
    if (factor <= 0n || tick <= 0n) reject('native_threshold', '价差阈值无效，未发送', 409);
    if (lead.side === 'long') {
      const divisor = factor * tick;
      const numerator = units(b.worst) * units('100');
      const bound = fromUnits((open ? numerator / divisor : (numerator + divisor - 1n) / divisor) * tick);
      if (open ? cmp(limit, bound) > 0 : cmp(limit, bound) < 0) limit = bound;
      if (open ? cmp(a.worst, limit) > 0 : cmp(a.worst, limit) < 0) {
        reject('price_moved', '整批可成交毛价差未达到 ' + policy.threshold + '%，未发送', 409);
      }
    } else {
      const divisor = units('100') * tick;
      const numerator = units(b.worst) * factor;
      const bound = fromUnits((open ? (numerator + divisor - 1n) / divisor : numerator / divisor) * tick);
      if (open ? cmp(limit, bound) < 0 : cmp(limit, bound) > 0) limit = bound;
      if (open ? cmp(a.worst, limit) < 0 : cmp(a.worst, limit) > 0) {
        reject('price_moved', '整批可成交毛价差未达到 ' + policy.threshold + '%，未发送', 409);
      }
    }
  }
  // For a timed maker or passive increase the signed price is the resting quote. Pin the
  // send guard to it so a depth update rechecks that price on either side.
  if (pinMaker) {
    if (lead.chaseCeiling && cmp(a.worst, lead.chaseCeiling) > 0) {
      reject('price_moved', (lead.nativeIncrease ? '卖一已超过加仓挂单上限，未发送' : '卖一已超过挂单上限，未发送'), 409);
    }
    limit = a.worst;
  }
  return {
    limit, worst: a.worst,
    detail: { limit, tif: policy.tif, threshold: policy.threshold, executionPrices: [a, b] },
    verify() { for (const book of books) depth?.verify(book); },
  };
}
