import { candidateAliases, classify } from './client.ts';
import { peerVeto } from './evidence-facts.ts';
import { identifyObservations, mergeObservations } from './evidence-merge.ts';
import { conflict, emptyEvidence, type Book, type Ledger } from './ledger.ts';
import { confirmedOtherContract } from './order-contract.ts';
import { mentionsOrderText } from './order-identity.ts';
import type { EvidenceWatch } from './types.ts';

// 一轮等价差最多连续拒绝 10 次，单腿恢复同一进度最多 40 轮。还有手工续等和分段成交，
// 故不按时间或显示尾部淘汰旧原号。用完本批容量先转人工，不能丢掉最早一笔。
export const MAX_KORU_REFUSALS = 64;

export function openingHedge(s: Ledger, intent = s.job?.pending) {
  return !!intent && s.job?.plan.action === 'open' && intent.tif === 'FOK' && !intent.reduceOnly &&
    intent.venue === s.job.plan.short && intent.side === 'SELL' && /^koru-(?:h|bh)-/.test(intent.text);
}

export function rememberKoruRefusal(s: Ledger) {
  const intent = s.job?.pending;
  if (!intent || !openingHedge(s, intent) || !s.pendingAt || (s.koruRefusals?.length ?? 0) >= MAX_KORU_REFUSALS) {
    throw conflict('开仓对冲拒单记录无法核实，请人工核对原号');
  }
  (s.koruRefusals ??= []).push({ intent, at: s.pendingAt, reservation: s.reservation });
}

// 同户反证不能绑定受理号或确认成交。只有明确的其他 UID 才能排除，客户号命中但
// 方向、合约或两个客户号相互矛盾时同样停发。裸受理号不能跨合约匹配。
export function checkKoruVeto(
  book: Book, row: Record<string, unknown>, trade: boolean, now: number, watch?: EvidenceWatch,
) {
  const { binding, koruRefusals } = book.state;
  if (!binding || (typeof row.user_id === 'string' && /^[1-9]\d{0,39}$/.test(row.user_id) &&
      row.user_id !== binding.uid)) return;
  const lines = [{ row, trade }];
  for (const { intent, disputed } of koruRefusals ?? []) {
    if (intent.text === watch?.intent.text || !mentionsOrderText(row, intent.text)) continue;
    const result = classify({ uid: binding.uid, intent, orderId: null, record() {} }, lines);
    const facts = result.seen.length && !result.conflict ? result.seen.map(peerVeto) : [{ identityConflict: true }];
    const next = mergeObservations(disputed ?? emptyEvidence(), intent, identifyObservations(null, facts), {
      slot: 'pending', readDelta: 0, aliases: [], siblingAliases: [], provisional: false,
      checkingConflict: false, genericRepair: false,
    });
    if (next) book.disputeKoruRefusal(intent.text, now, next);
  }
  if (!watch || !openingHedge(book.state, watch.intent)) return;
  const exact = mentionsOrderText(row, watch.intent.text);
  if (!exact && confirmedOtherContract(row, watch.intent)) return;
  const { seen, conflict } = classify(watch, lines);
  if (exact && (!seen.length || conflict)) return watch.record([{ conflict: true, identityConflict: true }]);
  const aliases = watch.orderId ? [] : candidateAliases(watch, lines).map(o => ({ ...peerVeto(o), orderId: o.orderId }));
  if (seen.length || aliases.length) watch.record(seen.map(peerVeto), aliases);
}
