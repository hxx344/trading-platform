import { nearestBarrels, quantityForBarrels } from '../barrels.ts';
import { VENUE_NAMES, reject } from '../contracts.ts';
import { mul } from '../decimal.ts';
import { splitExposureBatches, type PairExecutionPolicy } from '../legs/pair-policy.ts';

export const oilPairPolicy: PairExecutionPolicy = {
  exposure: { unit: () => '桶', reportBarrels: true },
  quoteQuantity: intent => intent.legs[0]?.barrels ?? intent.legs[0]?.quantity ?? undefined,
  size(intent, [lead, hedge]) {
    const [left, right] = intent.legs;
    const leadQuantity = left.quantity ?? quantityForBarrels(left.barrels as string, lead.instrument);
    const hedgeQuantity = right.quantity ?? quantityForBarrels(right.barrels as string, hedge.instrument);
    if (leadQuantity !== null && hedgeQuantity !== null) return [leadQuantity, hedgeQuantity];
    const barrels = left.barrels as string, instruments = [lead.instrument, hedge.instrument];
    const [low, high] = nearestBarrels(barrels, instruments);
    const rules = intent.legs.map((leg, index) => {
      const instrument = instruments[index]!;
      return `${VENUE_NAMES[leg.venue]} ${leg.symbol} 每步 ${mul(instrument.quantityStep, instrument.contractSize)} 桶`;
    }).join('、');
    return reject('barrels_step', `${barrels} 桶换算不成整数倍的下单数量（${rules}）；按步长最近的桶数为 ${low} 或 ${high}（仍须满足最小名义金额与数量上限）`);
  },
  split: (legs, count) => splitExposureBatches(legs, count, '桶', '桶数'),
};
