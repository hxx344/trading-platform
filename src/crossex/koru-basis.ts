import { stopAutoResume } from './auto-resume-stop.ts';
import { makerBase } from './client.ts';
import type { Runtime } from './execution.ts';
import { D, matched } from './guards.ts';
import { conflict, digest, type Book, type Ledger } from './ledger.ts';
import { closePositionId, type MakerLink } from './maker-state.ts';
import { isFokMode, koruFokBatch, makerBatch, MAKER_MODES } from './order-identity.ts';
import { isLegacyExecution, legacyKoruSymbol, pairKey, resolvePair } from './pair.ts';
import { legacyBalancePosition } from './service-balance-position.ts';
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
  const gate = initialGateId(s, account);
  if (gate) auto.koruBasis!.gate = gate;
}

// 从空仓开出的多仓只能由本批即时对冲前的真实核仓或挂单私有推送确认。
function initialGateId(s: Ledger, account: Account) {
  const source = s.job?.autoResume?.koruBasis;
  if (source?.action !== 'open' || source.gate || source.before !== '0' || !source.gateAt ||
      account.uid !== s.binding?.uid || !new D(account.positions.GATE).eq(s.owned.GATE)) return;
  const meta = makerBase(account);
  if ((meta?.positionUpdates.GATE ?? 0) >= source.gateAt && Number(meta?.positions.GATE?.[1]) <= source.gateAt) {
    return closePositionId(account, 'GATE');
  }
}

export function captureFokGate(book: Book, account: Account) {
  const s = book.state, source = s.job?.autoResume?.koruBasis;
  if (!source?.id || !source.filled || !s.job?.pendingHedge ||
      koruFokBatch(source.text) !== s.job.pendingHedge.batchId) return;
  const gate = initialGateId(s, account);
  if (gate) book.update(draft => { draft.job!.autoResume!.koruBasis!.gate = gate; });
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

// 代次只在当前服务进程内有意义。新批按已核实原仓记起点，重启后仍按落盘身份逐腿核对。
type Epochs = { text: string; legs: Partial<Record<LegacyVenue, number>> };
const observed = new WeakMap<Book, Epochs>();
export function rememberKoruPositions({ book, positionEpoch }: Runtime) {
  const job = book.state.job, source = job?.autoResume?.koruBasis;
  if (!positionEpoch || !job || !source) return;
  const prior = observed.get(book);
  const legs = prior?.text === source.text ? prior.legs : {};
  if (source.gate) legs.GATE ??= positionEpoch(legacyKoruSymbol('GATE'));
  if (source.short) legs[job.plan.short] ??= positionEpoch(legacyKoruSymbol(job.plan.short));
  observed.set(book, { text: source.text, legs });
}

// 取价和发送队列共用同一份依据。全户只提供反证，不得用其覆盖分仓后已经核实的份额。
export function koruDispatchGuard(runtime: Pick<Runtime, 'book' | 'positionEpoch' | 'latestAccount'>, revoke: (reason: string) => void) {
  const { book, positionEpoch, latestAccount } = runtime;
  const job = book.state.job!, source = job.autoResume?.koruBasis;
  const previous = observed.get(book);
  const legs = ['GATE', job.plan.short] as const;
  const epochs = legs.map(v => {
    const baseline = previous?.text === source?.text ? previous?.legs[v] : undefined;
    // 进程重启后本批没有内存起点。已有原仓的腿自重启以来也不应发生换号。
    if (!previous && positionEpoch && (v === 'GATE' ? source?.gate : source?.short)) return 0;
    return baseline ?? positionEpoch?.(legacyKoruSymbol(v));
  });
  let snapshot: string | undefined;
  return (account?: Account, reduceOnly = false) => {
    const s = book.state;
    if (!s.job?.autoResume || s.job.id !== job.id || s.job.autoResume.generic || job.pendingHedge?.manual) return;
    const latest = latestAccount?.();
    let lag: LegacyVenue | undefined;
    for (const [i, v] of legs.entries()) {
      if (reduceOnly && job.plan.action === 'close' && v === 'GATE') continue;
      const status = latest && koruPositionStatus(s, latest, v);
      if (status === 'lag' && !new D(s.owned[v]).isZero()) {
        lag = v;
        continue;
      }
      if (epochs[i] !== positionEpoch?.(legacyKoruSymbol(v)) ||
          (!new D(s.owned[v]).isZero() && status === 'changed')) {
        const reason = v + ' 持仓编号或创建时间已变化';
        revoke(reason);
        throw conflict(reason);
      }
    }
    if (!account) return;
    if (lag) throw conflict(lag + ' 持仓更新时间早于已确认成交');
    if (latestAccount) {
      const current = legacyBalancePosition(s, account, job.plan.short, latest, positionEpoch);
      if (snapshot && current !== snapshot) throw conflict('全户持仓已变化，暂不自动修复');
      snapshot = current;
    }
  };
}

// 核清在途单后、按数量判断残腿之前先保留换仓反证。配平后仍有持仓时也不能直接续批。
export function checkKoruResidualIdentity(book: Book, account: Account, at: number, giveUp?: (reason: string) => void) {
  const s = book.state, job = s.job;
  if (!job?.autoResume?.koruBasis || s.closeReview || job.pending || job.ioc ||
      !Number.isSafeInteger(account.at) || account.at > at || at - account.at >= 6000) return;
  // 平仓残腿仍可单独减原空腿，买开权限另核。开仓补空及续批均依赖两腿。
  const { plan } = job;
  const paired = matched(s.owned, plan.short);
  const venue = ([plan.short, 'GATE'] as const).find(v => !new D(s.owned[v]).isZero() &&
    (koruPositionStatus(s, account, v) === 'changed' ||
      (paired && plan.action === 'close' && v === 'GATE' && !job.autoResume!.koruBasis!.gate)));
  if (!venue) return;
  if (venue === 'GATE' && plan.action === 'close' && !paired && !isFokMode(plan.mode)) {
    // 已确认换仓的 Gate 不再允许买开或续批。原空腿只减仍按自己的身份核验。
    book.update(draft => {
      const auto = draft.job!.autoResume!;
      delete auto.restoreClose;
      delete auto.koruBasis!.gate;
    });
    return;
  }
  const reason = venue + ' 持仓编号或创建时间已变化';
  if (giveUp) giveUp(reason);
  else stopAutoResume(book, reason, at);
  throw conflict(book.state.job!.message);
}

// 补齐依赖已成交的 Gate 仓和增仓前已有的空仓。没有原仓依据时禁止用恢复现场补授。
export function requireKoruHedge(s: Ledger, account: Account) {
  const job = s.job!, auto = job.autoResume;
  if (!auto || auto.generic || job.pendingHedge?.manual) return;
  const source = auto.koruBasis;
  for (const v of ['GATE', job.plan.short] as const) {
    if (new D(s.owned[v]).isZero()) continue;
    if (v !== 'GATE' && source?.before === '0' && !source.short) {
      if (source.shortAt && (makerBase(account)?.positionUpdates[v] ?? 0) < source.shortAt) {
        throw conflict(v + ' 持仓更新时间早于已确认成交');
      }
      continue;
    }
    requireKoruPosition(s, account, v);
  }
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
  requireKoruPosition(s, account, venue);
}

function requireKoruPosition(s: Ledger, account: Account, venue: LegacyVenue) {
  const status = koruPositionStatus(s, account, venue);
  if (status === 'lag') throw conflict(venue + ' 持仓更新时间早于已确认成交');
  if (status !== 'same') throw conflict(venue + ' 持仓编号或创建时间缺失或变化，请人工核对');
}
