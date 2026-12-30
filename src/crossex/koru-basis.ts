import { stopAutoResume } from './auto-resume-stop.ts';
import { makerBase } from './client.ts';
import { D, matched } from './guards.ts';
import { conflict, digest, type Book, type Ledger } from './ledger.ts';
import { closePositionId, type MakerLink } from './maker-state.ts';
import { isFokMode, koruFokBatch, makerBatch, MAKER_MODES } from './order-identity.ts';
import { isLegacyExecution, pairKey, resolvePair } from './pair.ts';
import type { Account, Intent, LegacyVenue } from './types.ts';

// 与首腿同一事务保存。只减的原仓依据不随「暂停全部开仓」撤掉，也不授予买开权限。
export function recordKoruBasis(s: Ledger, intent: Intent, account: Account) {
  const job = s.job!, auto = job.autoResume;
  if (!auto || auto.generic) return;
  if (intent.venue === 'GATE') {
    delete auto.koruBasis;
    if (account.uid !== s.binding?.uid || !matched(s.owned, job.plan.short)) return;
    auto.koruBasis = {
      job: job.id, binding: s.bindingVersion, until: job.validUntil, action: job.plan.action,
      pair: pairKey(resolvePair(job.plan)), text: intent.text, before: s.owned.GATE, done: job.done,
      gate: closePositionId(account, 'GATE'), short: closePositionId(account, job.plan.short),
    };
    return;
  }
  // 从空仓开出的多仓只能由本批即时对冲前的真实核仓或挂单私有推送确认。
  const source = auto.koruBasis;
  if (source?.action !== 'open' || source.gate || source.before !== '0' || !source.gateAt ||
      account.uid !== s.binding?.uid || !new D(account.positions.GATE).eq(s.owned.GATE)) return;
  const meta = makerBase(account);
  if ((meta?.positionUpdates.GATE ?? 0) >= source.gateAt && Number(meta?.positions.GATE?.[1]) <= source.gateAt) {
    source.gate = closePositionId(account, 'GATE');
  }
}

// 快速对冲可能只用了推送。只在本批退出时接收已核实的身份，恢复轮不能据现仓补录。
export function captureMakerGate(book: Book, link: MakerLink) {
  const { job, binding, bindingVersion, owned } = book.state;
  const source = job?.autoResume?.koruBasis, seen = link.verified, id = seen?.positions.GATE;
  if (!job || !binding || !source || source.action !== 'open' || source.gate || source.before !== '0' ||
      !source.gateAt || matched(owned, job.plan.short) || book.blocked || !seen || seen.uid !== binding.uid ||
      link.job !== job.id || link.binding !== bindingVersion || seen.quantities?.GATE !== owned.GATE ||
      !id || !/^[1-9]\d{0,39}$/.test(id[0]) || !/^\d{13}$/.test(id[1]) || Number(id[1]) > source.gateAt) return;
  book.update(s => { s.job!.autoResume!.koruBasis!.gate = digest(JSON.stringify([binding.uid, 'GATE', id])); });
}

// 只有可归属、已反映本腿成交的新鲜持仓才能确定换仓。短暂缺行和成交前快照只阻止本次只减。
function koruPositionStatus(s: Ledger, account: Account, venue: LegacyVenue) {
  const source = s.job?.autoResume?.koruBasis;
  const expected = venue === 'GATE' ? source?.gate : source?.short;
  const actual = closePositionId(account, venue);
  if (!source || !expected || !actual || !account.positionVersion || account.uid !== s.binding?.uid ||
      source.binding !== s.bindingVersion || source.job !== s.job?.id) return 'missing';
  const lastFill = venue === 'GATE' ? source.gateAt : source.shortAt;
  if (lastFill && (makerBase(account)?.positionUpdates[venue] ?? 0) < lastFill) return 'lag';
  return actual === expected ? 'same' : 'changed';
}

// 核清在途单后、按数量判断残腿之前先保留换仓反证。后续同轮再读或重启不能用旧号恢复授权。
export function checkKoruResidualIdentity(book: Book, account: Account, at: number, giveUp?: (reason: string) => void) {
  const s = book.state, job = s.job;
  if (!job?.autoResume?.koruBasis || s.closeReview || job.pending || job.ioc || matched(s.owned, job.plan.short)) return;
  const venue = job.plan.action === 'open' ? 'GATE' : job.plan.short;
  if (koruPositionStatus(s, account, venue) !== 'changed') return;
  const reason = venue + ' 持仓编号或创建时间已变化';
  if (giveUp) giveUp(reason);
  else stopAutoResume(book, reason, at);
  throw conflict(book.state.job!.message);
}

export function requireKoruReduction(s: Ledger, account: Account, venue: LegacyVenue) {
  const job = s.job!, { plan } = job, source = job.autoResume?.koruBasis;
  const opening = plan.action === 'open', pair = resolvePair(plan);
  const batch = source && (isFokMode(plan.mode) ? koruFokBatch(source.text)
    : makerBatch(source.text, MAKER_MODES[plan.mode].tif)?.id);
  if (!source?.id || !source.filled || !source.gateAt || !batch || !source.text.startsWith('koru-') ||
      source.job !== job.id || source.binding !== s.bindingVersion || source.until !== job.validUntil ||
      source.action !== plan.action || !isLegacyExecution(plan) || pair.legB.venue !== plan.short ||
      !s.activePair || source.pair !== pairKey(s.activePair) || source.pair !== pairKey(pair) ||
      (job.pendingHedge && job.pendingHedge.batchId !== batch) || venue !== (opening ? 'GATE' : plan.short)) {
    throw conflict('本批原单或持仓身份依据缺失或变化，请人工核对');
  }
  const before = new D(source.before), progress = new D(job.done).minus(source.done);
  const filled = new D(source.filled), remaining = filled.minus(source.reduced ?? '0');
  if (progress.lt(0) || remaining.lte(progress) || filled.gt(plan.slice) ||
      !before.plus(opening ? remaining : filled.neg()).eq(s.owned.GATE) ||
      !before.plus(opening ? progress : progress.neg()).eq(new D(s.owned[plan.short]).neg())) {
    throw conflict('本批原单与只减持仓进度不符，请人工核对');
  }
  const status = koruPositionStatus(s, account, venue);
  if (status === 'lag') throw conflict(venue + ' 持仓更新时间早于已确认成交');
  if (status !== 'same') throw conflict(venue + ' 持仓编号或创建时间缺失或变化，请人工核对');
}
