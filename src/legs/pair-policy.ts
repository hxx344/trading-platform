import { quantityForBarrels, splitBarrels } from '../barrels.ts';
import { VENUE_NAMES, reject, type Action, type Instrument, type Market, type PairIntent, type Quote, type Venue } from '../contracts.ts';
import { add, cmp, mul, sub } from '../decimal.ts';
import type { Job, PairJob, PairPreview, PlannedLeg, NativeSinglePlan, SendEvidence } from './executor.ts';
import { midOf, proportionalHedge, quantityForNotional, splitSteps } from './sizing.ts';

export type Pair<T> = readonly [T, T];
export interface IncreasePosition { quantity: string; lastFillAt: number | null }
type SizingRead = { instrument: Readonly<Instrument>; quote: Readonly<Pick<Quote, 'bid' | 'ask'>> };
type BatchLeg = Readonly<Pick<Instrument, 'symbol' | 'venue'>> & { readonly quantity: string; readonly instrument: Readonly<Instrument> };
export interface PairBatch { quantities: Pair<string>; description: string }
export type SplitPairBatches = (legs: Pair<BatchLeg>, count: number) => PairBatch[];

/** Execution authenticates venue reads and applies the same quantity and quote limits to all order policies. */
export interface LegRuleReads {
  instrument(venue: Venue, symbol: string): Promise<Instrument>;
  freshBook(venue: Venue, symbol: string): Promise<Quote>;
  checkQuantity(leg: PlannedLeg, instrument: Instrument, quote: Pick<Quote, 'bid'>, action: Action): void;
}

interface PairOrderRules {
  executionQuote?(venue: Venue, symbol: string, signal: AbortSignal): Promise<Quote>;
  ownsQuote?(book: Quote): boolean;
  verifyQuote?(book: Quote): void;
  latestQuote?(book: Quote): Quote;
  checkExecution?(job: PairJob, books: Pair<Quote>, increase?: Pair<IncreasePosition>): { limit: string; worst: string; verify(): void; detail?: Record<string, unknown> } | undefined;
  checkInstrument(job: PairJob, leg: PlannedLeg, reads: LegRuleReads, options?: { hedgeQuantity?: string; basisOnly?: boolean }): Promise<void>;
  checkLeadBudget(job: PairJob, leg: PlannedLeg, notional: () => string, quote: Quote): void;
  leadEndCode(code: string): Job['endCode'];
  hedgeWaitReason(code: string): string | undefined;
}

export interface PairExecutionPolicy {
  size(intent: Readonly<PairIntent>, reads: Pair<SizingRead>): Pair<string>;
  /** Amount requested from a size-sensitive quote source when the leg has no explicit contract quantity. */
  quoteQuantity?(intent: PairIntent): string | undefined;
  checkPreview?(intent: PairIntent, result: Pick<PairPreview, 'legs' | 'notional'>): void;
  checkManualOwnership?(plan: PairPreview, session: string): void;
  single?: {
    confirm(leg: PlannedLeg, plan: NativeSinglePlan): void;
    guard(leg: PlannedLeg, plan: NativeSinglePlan, jobId: string): Promise<SendEvidence>;
  };
  /** Used for accepted jobs as well as jobs recovered from the ledger. */
  orders?: PairOrderRules;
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
