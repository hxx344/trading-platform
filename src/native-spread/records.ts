import type { Action } from '../contracts.ts';
import { cmp, isMultiple } from '../decimal.ts';
import { nativeMakerLeadIsShort, parseNativeTicket, type NativeAutomation, type NativeLadder, type NativeOpenStrategyId, type NativeTicket, type NativeTimed } from '../native-contracts.ts';
import type { TimedGrid } from './timed.ts';
import type { RuleAlertState } from './alerts.ts';

export type Phase = 'waiting' | 'holding' | 'working' | 'review' | 'ended';
export interface Principal {
  binanceAutoLower?: true;
  binanceOpposite?: string;
  accountKey: string; credentialVersion: number; accountMode: string; contractSize: string;
  requireFok?: true; quantityStep?: string; assetClass?: string; gateQuantityUnit?: 'base';
  offset?: string; positionMode?: string;
}
export type RuleTicket = NativeTicket & { automation: NativeAutomation };
export interface Rule {
  revision?: number;
  paused?: 'all' | 'open';
  resumedAt?: number;
  alert?: RuleAlertState;
  fundingIdentity?: string;
  fundingExitStreak?: { count: number; lastPeriodKey: string | null };
  fundingSwitch?: { longVenue: string; shortVenue: string; gapPct: number; note: string; at: number } | null;
  id: string; ticket: RuleTicket; principals: Principal[]; phase: Phase; held: string; positionVerified: boolean; completed: number;
  stopping: boolean; pending: { action: Action; jobId: string; quantity?: string } | null; lastJob: string | null; note: string; createdAt: number;
  closeOnly?: true;
  timedGrid?: TimedGrid;
  nextAt?: number;
  renewContinuation?: boolean;
}

interface SustainedOpen {
  resume?: { phase: 'waiting' | 'holding'; note: string; positionVerified: boolean; generation?: number };
  continuing?: { jobId: string; generation: number };
  firstLegMaker?: true;
}
type StoredTimed = SustainedOpen & { action: Action; timed: NativeTimed };
type StoredRule = Omit<Rule, 'renewContinuation'> & {
  maintenance?: SustainedOpen & { revision: number; mode: 'running' | 'open' | 'all'; plan: string };
  timedPlan?: StoredTimed;
  passiveTimedPlan?: StoredTimed & { firstLegMaker: true; makerLeadSide: 'long' | 'short' };
  increasePlan?: StoredTimed & { increase: NonNullable<NativeTicket['increase']>; makerLeadSide: 'long' | 'short' | null };
  fundingGuard?: SustainedOpen & { funding: NonNullable<NativeAutomation['funding']>; openStrategy?: NativeOpenStrategyId };
  sustainedOpen?: SustainedOpen;
  amountLadder?: SustainedOpen & { ladder: NativeLadder; openStrategy?: NativeOpenStrategyId };
  makerGuard?: SustainedOpen & { openStrategy?: NativeOpenStrategyId };
  selectedMaker?: SustainedOpen & { side: 'long' | 'short'; openStrategy?: NativeOpenStrategyId; funding?: NativeAutomation['funding'] };
};

const legacyReviewNote = '持续开仓规则已暂停，请核对任务和两所持仓，再停止规则并接管。';
const fundingReviewNote = '资金费规则已暂停，请核对任务和两所持仓，再停止规则并接管。';
const ladderReviewNote = '金额梯度规则已暂停，请核对任务和两所持仓，再停止规则并接管。';
const timedReviewNote = '分时计划已暂停，请核对原任务和两所持仓，再停止计划并接管。';
const makerReviewNote = '被动挂单规则已暂停，请核对任务和两所持仓，再停止规则并接管。';
const maintenanceReviewNote = '已维护的规则仅可在支持暂停与修订的版本继续，请核对任务与持仓。';
const planKeys = ['timedPlan', 'passiveTimedPlan', 'increasePlan', 'fundingGuard', 'sustainedOpen', 'amountLadder', 'makerGuard', 'selectedMaker'] as const;
const planKind = (record: StoredRule) => planKeys.filter(key => record[key]).join(',') || 'fixed';
export const gateReviewNote = 'Gate 旧规则的持仓数量单位未核实，请按原单及两所实际持仓人工核对，停止后重新预览。';
export function unverifiedGateUnits(rule: Rule): boolean {
  return [rule.ticket.longVenue, rule.ticket.shortVenue].some((venue, i) => {
    if (venue !== 'gate') return false;
    const leg = rule.principals?.[nativeMakerLeadIsShort(rule.ticket) ? 1 - i : i];
    return leg?.gateQuantityUnit !== 'base' || leg.contractSize !== '1' || !leg.quantityStep;
  });
}

export function encodeRule({ renewContinuation: _renewContinuation, ...rule }: Rule, writerGeneration?: number): string {
  const { openStrategy, ladder, funding, timed } = rule.ticket.automation;
  const firstLegMaker = rule.ticket.firstLegMaker;
  const ordinary = !timed && !funding && !ladder && openStrategy !== 'sustained-30s' && !firstLegMaker;
  if (ordinary && !rule.revision) return JSON.stringify(rule);
  // v0.165.0 strictly parses the ticket and round-trips the enclosing rule fields.
  // Older versions also require an opening ticket to reconcile an already accepted job.
  const automation = timed ? { openPercent: '0', closePercent: '-1', maxLegUsdt: '1', rounds: 1 }
    : { openPercent: rule.ticket.automation.openPercent, closePercent: rule.ticket.automation.closePercent,
      maxLegUsdt: rule.ticket.automation.maxLegUsdt, rounds: rule.ticket.automation.rounds };
  const { firstLegMaker: _maker, makerLeadSide, increase, emergencyClose: _emergency, ...downgradeTicket } = rule.ticket;
  const stored: StoredRule = { ...rule, ticket: { ...downgradeTicket, action: 'open', automation } };
  // Do not expose a sustainedOpen marker for ladders. v0.269.2 would resume a single-size rule.
  const recovery: SustainedOpen = firstLegMaker ? { firstLegMaker: true } : {};
  // 旧版见到 timedGrid 却没有 timedPlan，只能复核/停止，不会按普通分时继续发单。
  if (timed && increase) stored.increasePlan = Object.assign(recovery, {
    action: rule.ticket.action, timed, increase, makerLeadSide: makerLeadSide ?? null,
  });
  else if (timed && firstLegMaker) {
    if (!makerLeadSide) throw new Error('分时挂单缺少首腿');
    stored.passiveTimedPlan = Object.assign(recovery, { action: rule.ticket.action, timed, firstLegMaker, makerLeadSide });
  }
  else if (timed) stored.timedPlan = Object.assign(recovery, { action: rule.ticket.action, timed });
  // Older readers must see review/stopping without a known resume token, even for funding and sustained rules.
  else if (firstLegMaker && makerLeadSide) stored.selectedMaker = Object.assign(recovery, { side: makerLeadSide, openStrategy, funding });
  else if (funding) stored.fundingGuard = Object.assign(recovery, { funding, openStrategy });
  else if (ladder) stored.amountLadder = Object.assign(recovery, { ladder, openStrategy });
  else if (openStrategy === 'sustained-30s') stored.sustainedOpen = recovery;
  else if (firstLegMaker) stored.makerGuard = Object.assign(recovery, { openStrategy });
  // v0.418.0 can read and reconcile the original job, but must never recover an
  // edited rule, a paused rule or its old automatic continuation authorization.
  let authorization = recovery;
  if (rule.revision) {
    delete stored.paused;
    stored.maintenance = { revision: rule.revision, mode: rule.paused ?? 'running', plan: planKind(stored) };
    authorization = stored.maintenance;
  }
  if (rule.phase === 'waiting' || rule.phase === 'holding') {
    authorization.resume = { phase: rule.phase, note: rule.note, positionVerified: rule.positionVerified,
      ...(stored.maintenance || stored.passiveTimedPlan || stored.selectedMaker ? { generation: writerGeneration } : {}) };
    stored.phase = 'review';
    stored.note = timed ? timedReviewNote : funding ? fundingReviewNote : ladder ? ladderReviewNote : openStrategy === 'sustained-30s' ? legacyReviewNote : makerReviewNote;
    if (stored.maintenance) stored.note = maintenanceReviewNote;
    stored.positionVerified = false;
  }
  if (rule.phase === 'working') {
    if (!rule.stopping && rule.pending && writerGeneration !== undefined) {
      authorization.continuing = { jobId: rule.pending.jobId, generation: writerGeneration };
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
  if (rule.phase === 'review' || rule.phase === 'ended' || rule.stopping) delete rule.paused;
  return rule;
}

function restoreRule(json: string, ended: number, writerGeneration: number | null): Rule {
  const record = JSON.parse(json) as StoredRule;
  const { maintenance, sustainedOpen, amountLadder, fundingGuard, timedPlan: ordinary, increasePlan, passiveTimedPlan, makerGuard, selectedMaker, ...stored } = record;
  const timedPlan = increasePlan ?? passiveTimedPlan ?? ordinary;
  const rule: Rule = stored;
  if (ended) rule.phase = 'ended';
  const recovery = timedPlan ?? fundingGuard ?? amountLadder ?? sustainedOpen ?? makerGuard ?? selectedMaker;
  if (selectedMaker) {
    try {
      if (planKind(record) !== 'selectedMaker' || selectedMaker.firstLegMaker !== true || !selectedMaker.side
        || rule.ticket.firstLegMaker || rule.ticket.makerLeadSide || rule.ticket.increase || rule.timedGrid || rule.ticket.action !== 'open'
        || !!selectedMaker.funding !== !!rule.fundingIdentity || rule.phase === 'waiting' || rule.phase === 'holding') throw new Error();
      const parsed = parseNativeTicket({ ...rule.ticket, firstLegMaker: true, makerLeadSide: selectedMaker.side,
        automation: { ...rule.ticket.automation, openStrategy: selectedMaker.openStrategy, funding: selectedMaker.funding } });
      const venues = nativeMakerLeadIsShort(parsed) ? [parsed.shortVenue, parsed.longVenue] : [parsed.longVenue, parsed.shortVenue];
      if (!parsed.automation || rule.principals.length !== 2 || rule.principals.some((p, i) => !p.accountKey.startsWith(venues[i] + ':'))
        || (rule.phase === 'working') !== !!rule.pending) throw new Error();
      rule.ticket = { ...parsed, automation: parsed.automation };
    } catch {
      rule.stopping = rule.phase === 'working';
      if (!rule.stopping && !ended) rule.phase = 'review';
      rule.positionVerified = false;
      rule.note = '挂单交易所、账户或规则授权异常，请核对原任务与持仓';
      return rule;
    }
  }
  if (recovery?.firstLegMaker) rule.ticket = { ...rule.ticket, firstLegMaker: true };
  if (timedPlan || rule.timedGrid || rule.ticket.automation.timed) {
    try {
      if (!timedPlan || fundingGuard || amountLadder || sustainedOpen || makerGuard || rule.closeOnly ||
          rule.ticket.increase || rule.ticket.makerLeadSide || [ordinary, increasePlan, passiveTimedPlan].filter(Boolean).length !== 1) throw new Error();
      if ((ordinary && rule.ticket.firstLegMaker) || (passiveTimedPlan &&
          (passiveTimedPlan.firstLegMaker !== true || !passiveTimedPlan.makerLeadSide))) throw new Error();
      const { action, timed } = timedPlan;
      if (increasePlan && (!increasePlan.increase || (increasePlan.firstLegMaker === true
        ? !increasePlan.makerLeadSide : increasePlan.makerLeadSide !== null))) throw new Error();
      const parsed = parseNativeTicket({ ...rule.ticket, action, automation: { timed },
        ...(passiveTimedPlan ? { makerLeadSide: passiveTimedPlan.makerLeadSide } : {}),
        ...(increasePlan ? { increase: increasePlan.increase, makerLeadSide: increasePlan.makerLeadSide ?? undefined } : {}) });
      const grid = rule.timedGrid;
      if (!parsed.automation?.timed || !grid || parsed.quantity === '0' || cmp(rule.held, '0') < 0 ||
          cmp(rule.held, timed.totalQuantity) > 0 || !isMultiple(rule.held, grid.step) || !isMultiple(timed.totalQuantity, grid.step) ||
          !Number.isSafeInteger(rule.nextAt) || rule.nextAt! < 0 || !Number.isSafeInteger(rule.completed) || rule.completed < 0 ||
          rule.principals.length !== 2 || rule.principals.some(p => !p.offset || cmp(p.offset, '0') < 0 || !p.positionMode) ||
          ((parsed.increase || passiveTimedPlan) && rule.principals.some((p, i) =>
            (parsed.increase && cmp(p.offset!, parsed.increase.held) !== 0) ||
            !p.accountKey.startsWith((i === (nativeMakerLeadIsShort(parsed) ? 1 : 0) ? parsed.longVenue : parsed.shortVenue) + ':'))) ||
          (rule.phase === 'working') !== !!rule.pending || (rule.pending && (rule.pending.action !== action || !rule.pending.quantity))) throw new Error();
      rule.ticket = { ...parsed, automation: parsed.automation };
    } catch {
      rule.stopping = rule.phase === 'working';
      if (!rule.stopping && !ended) rule.phase = 'review';
      rule.positionVerified = false;
      rule.note = '分时计划的参数或进度异常，请核对原任务和持仓';
      return rule;
    }
  }
  if ((passiveTimedPlan || selectedMaker) && rule.alert && 'reviewed' in rule.alert && !ended) {
    // A legacy reader can flag this record for review without rewriting its resume envelope.
    if (rule.phase !== 'working') rule.phase = 'review';
    rule.stopping = rule.phase === 'working';
    rule.positionVerified = false;
    rule.note = '挂单规则已进入人工核对，不能按旧授权恢复';
    return rule;
  }
  if (maintenance || rule.revision !== undefined || rule.paused !== undefined) {
    if (!maintenance || !Number.isSafeInteger(maintenance.revision) || maintenance.revision < 1 ||
      maintenance.revision !== rule.revision || rule.paused !== undefined ||
      (maintenance.mode !== 'running' && maintenance.mode !== 'all' && maintenance.mode !== 'open') ||
      maintenance.plan !== planKind(record) || (maintenance.resume && rule.alert && 'reviewed' in rule.alert) ||
      recovery?.resume || recovery?.continuing || rule.phase === 'waiting' || rule.phase === 'holding') {
      rule.stopping = rule.phase === 'working';
      if (!rule.stopping && !ended) rule.phase = 'review';
      rule.positionVerified = false;
      rule.note = '规则修订或暂停凭据异常，请核对任务和两所持仓';
      return rule;
    }
    if (maintenance.mode !== 'running') rule.paused = maintenance.mode;
  }
  const authorization = maintenance ?? recovery;
  if (!authorization) return rule;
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
  } else if (sustainedOpen) {
    rule.ticket.automation.openStrategy = 'sustained-30s';
    if (rule.ticket.firstLegMaker) {
      try {
        const parsed = parseNativeTicket(rule.ticket);
        if (!parsed.automation) throw new Error();
        rule.ticket = { ...parsed, automation: parsed.automation };
      } catch {
        rule.stopping = true;
        if (rule.phase !== 'working' && !ended) { rule.phase = 'review'; rule.stopping = false; }
        rule.positionVerified = false;
        rule.note = '被动挂单规则参数异常，请人工核对';
        return rule;
      }
    }
  } else if (makerGuard) {
    try {
      const parsed = parseNativeTicket({
        ...rule.ticket,
        automation: { ...rule.ticket.automation, ...(makerGuard.openStrategy ? { openStrategy: makerGuard.openStrategy } : {}) },
      });
      if (!parsed.automation || !parsed.firstLegMaker) throw new Error();
      rule.ticket = { ...parsed, automation: parsed.automation };
    } catch {
      rule.stopping = true;
      if (rule.phase !== 'working' && !ended) { rule.phase = 'review'; rule.stopping = false; }
      rule.positionVerified = false;
      rule.note = '被动挂单规则参数异常，请人工核对';
      return rule;
    }
  }
  const { resume, continuing } = authorization;
  const expectedPhase = timedPlan ? timedPlan.action === 'open' ? 'waiting' : 'holding' : rule.held === '0' ? 'waiting' : 'holding';
  const expectedReviewNote = maintenance ? maintenanceReviewNote : timedPlan ? timedReviewNote : fundingGuard || selectedMaker?.funding ? fundingReviewNote : amountLadder ? ladderReviewNote : sustainedOpen || selectedMaker?.openStrategy === 'sustained-30s' ? legacyReviewNote : makerReviewNote;
  if (rule.phase === 'review' && rule.note === expectedReviewNote && !rule.stopping && !rule.pending && resume &&
    resume.phase === expectedPhase && (!maintenance || resume.positionVerified === true)) {
    if (maintenance || passiveTimedPlan || selectedMaker) {
      const skipped = Number.isSafeInteger(resume.generation) && writerGeneration !== null
        ? writerGeneration - resume.generation! : Infinity;
      if (skipped !== 0 && skipped !== 1) {
        rule.note = '无法确认上一版规则授权，需人工核对';
        rule.positionVerified = false;
        return rule;
      }
      if (skipped === 1) rule.renewContinuation = true;
    }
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
