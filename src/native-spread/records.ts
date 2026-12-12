import type { Action } from '../contracts.ts';
import { isMultiple } from '../decimal.ts';
import { parseNativeTicket, type NativeAutomation, type NativeLadder, type NativeOpenStrategyId, type NativeTicket } from '../native-contracts.ts';

export type Phase = 'waiting' | 'holding' | 'working' | 'review' | 'ended';
export interface Principal { accountKey: string; credentialVersion: number; accountMode: string; contractSize: string; quantityStep?: string; assetClass?: string }
export type RuleTicket = NativeTicket & { automation: NativeAutomation };
export interface Rule {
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
  sustainedOpen?: SustainedOpen;
  amountLadder?: SustainedOpen & { ladder: NativeLadder; openStrategy?: NativeOpenStrategyId };
};

const legacyReviewNote = '持续开仓规则已暂停，请核对任务和两所持仓，再停止规则并接管。';
const ladderReviewNote = '金额梯度规则已暂停，请核对任务和两所持仓，再停止规则并接管。';

export function encodeRule({ renewContinuation: _renewContinuation, ...rule }: Rule, writerGeneration?: number): string {
  const { openStrategy, ladder, ...automation } = rule.ticket.automation;
  if (!ladder && openStrategy !== 'sustained-30s') return JSON.stringify(rule);
  // v0.165.0 strictly parses the ticket and round-trips the enclosing rule fields.
  const stored: StoredRule = { ...rule, ticket: { ...rule.ticket, automation } };
  // Do not expose a sustainedOpen marker for ladders. v0.269.2 would resume a single-size rule.
  const recovery: SustainedOpen = {};
  if (ladder) stored.amountLadder = Object.assign(recovery, { ladder, openStrategy });
  else stored.sustainedOpen = recovery;
  if (rule.phase === 'waiting' || rule.phase === 'holding') {
    recovery.resume = { phase: rule.phase, note: rule.note, positionVerified: rule.positionVerified };
    stored.phase = 'review';
    stored.note = ladder ? ladderReviewNote : legacyReviewNote;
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
  const { sustainedOpen, amountLadder, ...stored } = JSON.parse(json) as StoredRule;
  const rule: Rule = stored;
  if (ended) rule.phase = 'ended';
  const recovery = amountLadder ?? sustainedOpen;
  if (!recovery) return rule;
  if (amountLadder) {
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
  if (rule.phase === 'review' && rule.note === (amountLadder ? ladderReviewNote : legacyReviewNote) && !rule.stopping && !rule.pending && resume &&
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
