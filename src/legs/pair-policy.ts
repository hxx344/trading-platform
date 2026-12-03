import { nearestBarrels, quantityForBarrels, splitBarrels } from '../barrels.ts';
import { VENUE_NAMES, reject, type Instrument, type Market, type PairIntent, type Quote } from '../contracts.ts';
import { add, cmp, mul, sub } from '../decimal.ts';
import { midOf, proportionalHedge, quantityForNotional, splitSteps } from './sizing.ts';

export type Pair<T> = readonly [T, T];
type SizingRead = { instrument: Readonly<Instrument>; quote: Readonly<Pick<Quote, 'bid' | 'ask'>> };
type BatchLeg = Readonly<Pick<Instrument, 'symbol' | 'venue'>> & { readonly quantity: string; readonly instrument: Readonly<Instrument> };
export interface PairBatch { quantities: Pair<string>; description: string }
export type SplitPairBatches = (legs: Pair<BatchLeg>, count: number) => PairBatch[];

export interface PairExecutionPolicy {
  size(intent: Readonly<Pick<PairIntent, 'legs' | 'native'>>, reads: Pair<SizingRead>): Pair<string>;
  split: SplitPairBatches;
  /** Equal contract-adjusted exposure, or the planned ratio when the legs have different units. */
  exposure: { unit(symbol: string): string; reportBarrels?: true } | null;
}
export type PairExecutionPolicies = Readonly<Record<Market, PairExecutionPolicy>>;

/** Split a common exposure grid and return the native quantities for both legs. */
export function splitExposureBatches([lead, hedge]: Pair<BatchLeg>, count: number, unit: string, stepName: string): PairBatch[] {
  const exposure = mul(lead.quantity, lead.instrument.contractSize);
  const parts = splitBarrels(exposure, count, [lead.instrument, hedge.instrument])
    ?? reject('batch_size', `${exposure} ${unit}分不成 ${count} 批：每批须是两腿共同${stepName}步长的整数倍`);
  const amount = (part: string, leg: BatchLeg) => quantityForBarrels(part, leg.instrument)
    ?? reject('batch_size', `每批 ${part} ${unit}换算不成 ${VENUE_NAMES[leg.venue]} ${leg.symbol} 的整数步长`);
  return parts.map(part => ({ quantities: [amount(part, lead), amount(part, hedge)], description: `分 ${count} 批后每批约 ${part} ${unit}` }));
}

export const notionalPairPolicy: PairExecutionPolicy = {
  exposure: null,
  size(intent, reads) {
    const amount = (index: 0 | 1): string => {
      const leg = intent.legs[index], { instrument, quote } = reads[index];
      if (leg.notional == null) return leg.quantity ?? reject('quantity_mode', '每腿须提供名义金额或平仓数量');
      const quantity = quantityForNotional(leg.notional, midOf(quote.bid, quote.ask), instrument);
      if (cmp(quantity, instrument.minQuantity) < 0) {
        reject('notional_too_small', `${VENUE_NAMES[leg.venue]} ${leg.symbol} 每腿 ${leg.notional} USDT 按中间价折算不足最小数量 ${instrument.minQuantity}（数量步长 ${instrument.quantityStep}）`);
      }
      return quantity;
    };
    return [amount(0), amount(1)];
  },
  split([lead, hedge], count) {
    const step = lead.instrument.quantityStep;
    const parts = splitSteps(lead.quantity, count, step)
      ?? reject('batch_size', `首腿 ${lead.quantity} 分不成 ${count} 批：每批至少一个数量步长 ${step}`);
    let done = '0', hedged = '0';
    // Each hedge batch is the difference of adjacent cumulative targets.
    return parts.map((part, i) => {
      done = add(done, part);
      const target = proportionalHedge(hedge.quantity, lead.quantity, done, hedge.instrument.quantityStep);
      const hedgePart = sub(target, hedged);
      hedged = target;
      return { quantities: [part, hedgePart], description: `分 ${count} 批后第 ${i + 1} 批首腿 ${part}、对冲腿 ${hedgePart}` };
    });
  },
};

export const nativePairPolicy: PairExecutionPolicy = {
  // The same physical-size grid applies to quantities in the native contract's base asset.
  exposure: { unit: symbol => symbol.slice(0, -4) },
  size(intent, [lead, hedge]) {
    const ticket = intent.native ?? reject('native_ticket', '原生跨所需要有效的交易意图', 500);
    const leadQuantity = quantityForBarrels(ticket.quantity, lead.instrument);
    const hedgeQuantity = quantityForBarrels(ticket.quantity, hedge.instrument);
    if (leadQuantity !== null && hedgeQuantity !== null) return [leadQuantity, hedgeQuantity];
    const [low, high] = nearestBarrels(ticket.quantity, [lead.instrument, hedge.instrument]);
    return reject('native_step', `每腿 ${ticket.quantity} ${ticket.symbol.slice(0, -4)} 无法同时满足两所数量步长，可用相邻数量 ${low} 或 ${high}`);
  },
  split: (legs, count) => splitExposureBatches(legs, count, legs[0].symbol.slice(0, -4), '基础币'),
};
