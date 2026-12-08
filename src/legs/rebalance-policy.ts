import type { Instrument, PositionSide, Quote, Venue } from '../contracts.ts';
import type { RebalanceMethod, RebalanceOrder } from './pair-balance.ts';
import type { Pair } from './pair-policy.ts';

export interface RebalanceHeldLeg {
  readonly symbol: string;
  readonly long: string;
  readonly short: string;
  readonly contractSize?: string;
}

export interface RebalanceLegRead {
  readonly symbol: string;
  readonly long: string;
  readonly short: string;
  readonly quote: Readonly<Pick<Quote, 'bid' | 'ask'>>;
  readonly instrument: Readonly<Pick<Instrument, 'contractSize' | 'minQuantity' | 'quantityStep'>>;
}

export interface RebalanceSelection {
  order: Pick<RebalanceOrder, 'symbol' | 'side' | 'quantity'>;
  counter: { symbol: string; side: PositionSide; quantity: string };
  before: { longSymbol: string; shortSymbol: string; longNotional: string; shortNotional: string; gap: string; percent: string; netSide: PositionSide | null };
  after: { gap: string; netSide: PositionSide | null };
}

export interface RebalancePolicy {
  readonly symbols: Pair<string>;
  select(venue: Venue, method: RebalanceMethod, reads: Pair<RebalanceLegRead>): RebalanceSelection;
  stillFits(method: RebalanceMethod, order: RebalanceSelection['order'], reads: Pair<RebalanceLegRead>): boolean;
}
