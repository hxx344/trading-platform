import type { AdlStopReason } from './adl.ts';
import type { Ledger } from './ledger.ts';
import type { CrossExNotify } from './task-alerts.ts';
import type { AdlView } from './types.ts';

type Incident = NonNullable<AdlView['incident']>;

export function clearIncidentRecoveryMeta(incident: Incident) {
  delete incident.phase;
  delete incident.nextRetryAt;
  delete incident.lastRetryReason;
}

export function disarmAdl(s: Ledger, message: string, stopReason?: AdlStopReason) {
  const adl = s.adl;
  if (!adl) return;
  delete adl.arm;
  if (adl.incident?.status === 'checking') {
    delete adl.incident.currentBatchQty;
    clearIncidentRecoveryMeta(adl.incident);
    if (stopReason) adl.incident.stopReason = stopReason;
    Object.assign(adl.incident, { status: 'review', message });
  } else if (adl.incident?.status === 'pending') {
    clearIncidentRecoveryMeta(adl.incident);
    if (!adl.incident.stopReason) {
      if (stopReason) adl.incident.stopReason = stopReason;
      adl.incident.message = message;
    }
  }
}

// All evidence writers (including concurrent account reads) pass through this transaction.
export function settleAdlStatus(before: Ledger, draft: Ledger, now: number) {
  const pending = draft.rebalance?.pending;
  if (pending?.adlOrderId && pending.conflict && draft.adl) {
    disarmAdl(draft, '保护单核对出现冲突证据，已停批撤权，请按原号核对或满 120 秒全平交接', 'conflict');
  }
  const incident = draft.adl?.incident;
  if (incident?.status === 'done' && before.adl?.incident?.status !== 'done' && now >= incident.at) {
    incident.completedAt = now;
  }
}

// Dispatch only after commit. A pending notice must never consume the terminal notification key.
export function reportAdlTransition(before: Ledger, state: Ledger, notify: CrossExNotify) {
  const adl = state.adl, incident = adl?.incident, previous = before.adl?.incident;
  if (!incident || !adl?.event || before.adl?.event?.id !== adl.event.id || !previous) return;
  const manual = incident.status === 'review' || (incident.status === 'pending' && !adl.arm);
  const done = incident.status === 'done';
  if ((!manual && !done) || (incident.status === previous.status && Boolean(adl.arm) === Boolean(before.adl?.arm))) return;
  if (previous.status === 'done' || previous.status === 'review') return;
  const key = 'cx-adl-' + state.bindingVersion + '-' + adl.event.id + (done ? '-done' : '-manual');
  const progress = incident.target ? ' · ' + incident.target + ' 已核减 ' +
    (incident.reduced ?? '待核') + ' / ' + (incident.requested ?? '待核') + ' · ' + (incident.batches ?? 0) + ' 批' : '';
  notify(key, '【CrossEx ADL】' + (done ? '核实完成' : '需人工接管') + ' · ' + incident.symbol + ' · ' + incident.message + progress,
    done ? 'crossex-progress' : 'crossex-fault');
}
