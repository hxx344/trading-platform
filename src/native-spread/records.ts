import type { Action } from '../contracts.ts';
import { isMultiple } from '../decimal.ts';
import { parseNativeTicket, type NativeAutomation, type NativeLadder, type NativeOpenStrategyId, type NativeTicket } from '../native-contracts.ts';

export type Phase = 'waiting' | 'holding' | 'working' | 'review' | 'ended';
export interface Principal {
  accountKey: string; credentialVersion: number; accountMode: string; contractSize: string;
  quantityStep?: string; assetClass?: string; gateQuantityUnit?: 'base';
}
export type RuleTicket = NativeTicket & { automation: NativeAutomation };
export interface Rule {
  fundingIdentity?: string;
  id: string; ticket: RuleTicket; principals: Principal[]; phase: Phase; held: string; positionVerified: boolean; completed: number;
  stopping: boolean; pending: { action: Action; jobId: string; quantity?: string } | null; lastJob: string | null; note: string; createdAt: number;
  closeOnly?: true;
  renewContinuation?: boolean;
}

interface SustainedOpen {
  resume?: { phase: 'waiting' | 'holding'; note: string; positionVerified: boolean };
  continuing?: { jobId: string; generation: number };
}
type StoredRule = Omit<Rule, 'renewContinuation'> & {
  fundingGuard?: SustainedOpen & { funding: NonNullable<NativeAutomation['funding']>; openStrategy?: NativeOpenStrategyId };
  sustainedOpen?: SustainedOpen;
  amountLadder?: SustainedOpen & { ladder: NativeLadder; openStrategy?: NativeOpenStrategyId };
};

const legacyReviewNote = '持续开仓规则已暂停，请核对任务和两所持仓，再停止规则并接管。';
const fundingReviewNote = '资金费规则已暂停，请核对任务和两所持仓，再停止规则并接管。';
const ladderReviewNote = '金额梯度规则已暂停，请核对任务和两所持仓，再停止规则并接管。';
export const gateReviewNote = 'Gate 旧规则的持仓数量单位未核实，请按原单及两所实际持仓人工核对，停止后重新预览。';
export function unverifiedGateUnits(rule: Rule): boolean {
  return [rule.ticket.longVenue, rule.ticket.shortVenue].some((venue, i) => {
    if (venue !== 'gate') return false;
    const leg = rule.principals?.[i];
    return leg?.gateQuantityUnit !== 'base' || leg.contractSize !== '1' || !leg.quantityStep;
  });
}

export function encodeRule({ renewContinuation: _renewContinuation, ...rule }: Rule, writerGeneration?: number): string {
  const { openStrategy, ladder, funding, ...automation } = rule.ticket.automation;
  if (!funding && !ladder && openStrategy !== 'sustained-30s') return JSON.stringify(rule);
  // v0.165.0 strictly parses the ticket and round-trips the enclosing rule fields.
  const stored: StoredRule = { ...rule, ticket: { ...rule.ticket, automation } };
  // Do not expose a sustainedOpen marker for ladders. v0.269.2 would resume a single-size rule.
  const recovery: SustainedOpen = {};
  if (funding) stored.fundingGuard = Object.assign(recovery, { funding, openStrategy });
  else if (ladder) stored.amountLadder = Object.assign(recovery, { ladder, openStrategy });
  else stored.sustainedOpen = recovery;
  if (rule.phase === 'waiting' || rule.phase === 'holding') {
    recovery.resume = { phase: rule.phase, note: rule.note, positionVerified: rule.positionVerified };
    stored.phase = 'review';
    stored.note = funding ? fundingReviewNote : ladder ? ladderReviewNote : legacyReviewNote;
    stored.positionVerified = false;
  }
  if (rule.phase === 'working') {
    if (!rule.stopping && rule.pending && writerGeneration !== undefined) {
      recovery.continuing = { jobId: rule.pending.jobId, generation: writerGeneration };
    }
    // Older binaries reconcile this exact receipt, then end or enter real manual review.
    stored.stopping = true;
  }
  return JSON.stringify(stored);
}

export function decodeRule(json: string, ended: number, writerGeneration: number | null): Rule {
  const rule = restoreRule(json, ended, writerGeneration);
  // Preserve the original receipt and unverified amount. Even a legacy job already
  // marked completed might have recorded only a fraction of the actual exposure.
  if (unverifiedGateUnits(rule)) {
    if (rule.phase !== 'ended' && rule.phase !== 'working') { rule.phase = 'review'; rule.stopping = false; }
    rule.positionVerified = false;
    rule.note = gateReviewNote;
  }
  return rule;
}

function restoreRule(json: string, ended: number, writerGeneration: number | null): Rule {
  const { sustainedOpen, amountLadder, fundingGuard, ...stored } = JSON.parse(json) as StoredRule;
  const rule: Rule = stored;
  if (ended) rule.phase = 'ended';
  const recovery = fundingGuard ?? amountLadder ?? sustainedOpen;
  if (!recovery) return rule;
  if (fundingGuard) {
    try {
      const { funding, openStrategy } = fundingGuard;
      const automation = parseNativeTicket({ ...rule.ticket, automation: { ...rule.ticket.automation, funding, openStrategy } }).automation;
      if (!automation?.funding || !rule.fundingIdentity || amountLadder || sustainedOpen) throw new Error('资金费证据缺失');
      rule.ticket.automation = automation;
    } catch {
      rule.stopping = true;
      if (rule.phase !== 'working' && !ended) { rule.phase = 'review'; rule.stopping = false; }
      rule.positionVerified = false;
      rule.note = '资金费规则条件或合约身份异常，请人工核对';
      return rule;
    }
  } else if (amountLadder) {
    try {
      const { ladder, openStrategy } = amountLadder;
      const automation = { ...rule.ticket.automation, ladder, ...(openStrategy !== undefined ? { openStrategy } : {}) };
      const parsed = parseNativeTicket({ ...rule.ticket, automation }).automation;
      if (!parsed?.ladder?.sizing || !isMultiple(rule.held, parsed.ladder.sizing.step)) throw new Error('梯度换算依据无效');
      rule.ticket.automation = parsed;
    } catch {
      // The fixed-size envelope is for downgrade safety only. Never resume it as a trading rule.
      rule.stopping = true;
      if (rule.phase !== 'working' && !ended) { rule.phase = 'review'; rule.stopping = false; }
      rule.positionVerified = false;
      rule.note = '金额梯度换算依据或持仓异常，请人工核对';
      return rule;
    }
  } else rule.ticket.automation.openStrategy = 'sustained-30s';
  const { resume, continuing } = recovery;
  if (rule.phase === 'review' && rule.note === (fundingGuard ? fundingReviewNote : amountLadder ? ladderReviewNote : legacyReviewNote) && !rule.stopping && !rule.pending && resume &&
    resume.phase === (rule.held === '0' ? 'waiting' : 'holding')) {
    rule.phase = resume.phase;
    rule.note = resume.note;
    rule.positionVerified = resume.positionVerified;
  }
  if (rule.phase === 'working') {
    // A new writer increments the lease generation. A skipped generation may have belonged to an old
    // writer where a stop on this already-stopping job did not write a distinct request.
    const takeovers = continuing && writerGeneration !== null ? writerGeneration - continuing.generation : Infinity;
    const continues = rule.pending?.jobId === continuing?.jobId && (takeovers === 0 || takeovers === 1);
    rule.stopping = !continues;
    if (continues && takeovers === 1) rule.renewContinuation = true;
  }
  return rule;
}
