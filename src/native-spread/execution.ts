import { reject, type Action, type Confirm, type Instrument, type Quote, type Venue } from '../contracts.ts';
import type { NativePair, NativeTicket } from '../native-contracts.ts';
import type { Rule } from './records.ts';

interface NativeRulePlanLeg {
  binanceAutoLower?: true;
  binanceOpposite?: string;
  nativeLead?: { tif: 'ioc' | 'fok' | 'gtx' };
  venue: Venue;
  symbol: string;
  baseline: string;
  accountKey: string;
  credentialVersion: number;
  accountMode: string;
  instrument: Instrument;
  positionMode: 'one-way' | 'hedge';
}

export interface NativeRulePreview {
  id: string;
  intent: { native?: NativeTicket };
  legs: readonly [NativeRulePlanLeg, NativeRulePlanLeg];
  notional: string;
  /** Actual quote inputs to the internal preview. Continuous opening requires both legs. */
  quoteEvidence?: NativeRuleBooks;
}

interface NativeRuleResult {
  action: Action;
  status: string;
  reason: string | null;
  endCode?: string | null;
  legs: readonly { venue: string; symbol: string; side: string; filledBarrels: string; plannedBarrels: string }[];
}

/** A refusal throws. An unknown reply still requires a positive receipt for the original command. */
type NativeRuleAcceptance = { accepted: true; job: { id: string } } | { accepted: 'unknown' };

export interface NativeOpenBudget { cap: string; floor?: string; binanceAutoLower?: true }

export interface NativeRuleExecution {
  /** onQuoteRead observes each internal leg read before the preview result is delivered. */
  preview(ticket: NativeTicket, session: string, bounds: [string, string], budget?: NativeOpenBudget, onQuoteRead?: () => void, threshold?: string, requireFok?: boolean): Promise<NativeRulePreview>;
  confirmInTransaction(body: Confirm, session: string, sampleAcceptanceTime?: () => number): NativeRuleAcceptance;
  confirmedJob?(requestId: string, previewId: string, session: string): string | null;
  job(id: string): NativeRuleResult;
}

export type NativeRuleBooks = readonly [Quote, Quote];

export interface NativeRuleHooks extends NativeRuleExecution {
  prepareNativePause?(jobId: string, action: Action, session: string, mode: 'all' | 'open'): () => void;
  checkMaintenance?(rule: Rule): void;
  funding?(pair: NativePair): import('./funding-guard.ts').FundingSignal | null;
  fundingSwitch?(pair: NativePair, currentGapPct: number): import('./funding-guard.ts').FundingSwitchSignal | null;
  boundVenues?(): readonly Venue[];
  now(): number;
  /** Elapsed milliseconds. The production default is performance.now(). */
  monotonicNow?(): number;
  fence<T>(work: () => T): T;
  instruments?(pair: NativePair): Promise<readonly [Instrument, Instrument]>;
  books(pair: NativePair, quantity: string): Promise<NativeRuleBooks>;
  /** Check both legs and their connection. validUntil is the earlier exclusive wall-clock expiry. */
  checkBooks?(books: NativeRuleBooks): { at: number; validUntil: number };
}

/** Must run in the same fenced SQLite transaction as the owning rule's progress update. */
export function acceptNativeIntent(execution: NativeRuleExecution, command: Confirm, session: string, sampleAcceptanceTime?: () => number): string {
  const answer = execution.confirmInTransaction(command, session, sampleAcceptanceTime);
  if (answer.accepted === true) return answer.job.id;
  let id: string | null | undefined;
  try { id = execution.confirmedJob?.(command.requestId, command.previewId, session); }
  catch { /* A receipt we cannot verify also leaves the acceptance unknown. */ }
  return id ?? reject('native_acceptance_unknown', `请求 ${command.requestId} 的受理结果未核实，请核对执行账本`, 409);
}
