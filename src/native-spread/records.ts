import type { Action } from '../contracts.ts';
import type { NativeAutomation, NativeTicket } from '../native-contracts.ts';

export type Phase = 'waiting' | 'holding' | 'working' | 'review' | 'ended';
export interface Principal { accountKey: string; credentialVersion: number; accountMode: string; contractSize: string }
export type RuleTicket = NativeTicket & { automation: NativeAutomation };
export interface Rule {
  id: string; ticket: RuleTicket; principals: Principal[]; phase: Phase; held: string; positionVerified: boolean; completed: number;
  stopping: boolean; pending: { action: Action; jobId: string } | null; lastJob: string | null; note: string; createdAt: number;
  renewContinuation?: boolean;
}

interface SustainedOpen {
  resume?: { phase: 'waiting' | 'holding'; note: string; positionVerified: boolean };
  continuing?: { jobId: string; generation: number };
}
type StoredRule = Omit<Rule, 'renewContinuation'> & { sustainedOpen?: SustainedOpen };

const legacyReviewNote = '持续开仓规则已暂停，请核对任务和两所持仓，再停止规则并接管。';

export function encodeRule({ renewContinuation: _renewContinuation, ...rule }: Rule, writerGeneration?: number): string {
  const { openStrategy, ...automation } = rule.ticket.automation;
  if (openStrategy !== 'sustained-30s') return JSON.stringify(rule);
  // v0.165.0 strictly parses the ticket and round-trips the enclosing rule fields.
  const sustainedOpen: SustainedOpen = {};
  const stored: StoredRule = { ...rule, ticket: { ...rule.ticket, automation }, sustainedOpen };
  if (rule.phase === 'waiting' || rule.phase === 'holding') {
    sustainedOpen.resume = { phase: rule.phase, note: rule.note, positionVerified: rule.positionVerified };
    stored.phase = 'review';
    stored.note = legacyReviewNote;
    stored.positionVerified = false;
  }
  if (rule.phase === 'working') {
    if (!rule.stopping && rule.pending && writerGeneration !== undefined) {
      sustainedOpen.continuing = { jobId: rule.pending.jobId, generation: writerGeneration };
    }
    // Older binaries reconcile this exact receipt, then end or enter real manual review.
    stored.stopping = true;
  }
  return JSON.stringify(stored);
}

export function decodeRule(json: string, ended: number, writerGeneration: number | null): Rule {
  const { sustainedOpen, ...stored } = JSON.parse(json) as StoredRule;
  const rule: Rule = stored;
  if (ended) rule.phase = 'ended';
  if (!sustainedOpen) return rule;
  rule.ticket.automation.openStrategy = 'sustained-30s';
  const { resume, continuing } = sustainedOpen;
  if (rule.phase === 'review' && rule.note === legacyReviewNote && !rule.stopping && !rule.pending && resume &&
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
