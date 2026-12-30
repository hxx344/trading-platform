import { completeAccountLists, makerBase, type PositionVeto } from './client.ts';
import type { Runtime } from './execution.ts';
import { D, matched } from './guards.ts';
import { conflict, digest, type Book, type Ledger } from './ledger.ts';
import { koruBalanceKind } from './order-identity.ts';
import { accountPosFor, intentSymbol, isLegacyExecution, legacyKoruSymbol } from './pair.ts';
import type { Account, Intent, Job, LegacyVenue, ShortVenue } from './types.ts';

const changed = () => conflict('持仓身份缺失或已变化，请重新预览一键平衡');

type Observation = Pick<Runtime, 'positionEpoch' | 'positionStateEpoch'>;

export function balanceEpochs(runtime: Observation, short: ShortVenue) {
  const { positionEpoch, positionStateEpoch } = runtime;
  if (!positionEpoch || !positionStateEpoch) throw changed();
  return (['GATE', short] as const).map(venue => {
    const symbol = legacyKoruSymbol(venue);
    return { venue, identity: positionEpoch(symbol), state: positionStateEpoch(symbol) };
  });
}

function identity(account: Account, venue: LegacyVenue) {
  const symbol = legacyKoruSymbol(venue);
  const qty = new D(account.positions[venue]);
  if (!qty.eq(accountPosFor(account, symbol))) throw changed();
  if (qty.isZero()) return null;
  const row = makerBase(account)?.positionsBySymbol[symbol];
  if (!/^[a-f0-9]{64}$/.test(account.positionVersion ?? '') || !row ||
      typeof row[0] !== 'string' || typeof row[1] !== 'string' ||
      !/^[1-9]\d{0,39}$/.test(row[0]) || !/^[1-9]\d{12}$/.test(row[1]) ||
      Number(row[1]) > account.at + 1000) throw changed();
  return row;
}

// positionVersion 可能只覆盖部分腿。先从私有原始证据生成不可变摘要，不能从预览副本恢复或补授。
// latest 是全户快照。排队期间有新读数时，仅核对这两份合约，保留其他组合已经核实的份额。
export function legacyBalancePosition(s: Ledger, account: Account, short: ShortVenue, latest: Account | undefined,
  positionEpoch: ((symbol: string) => number) | undefined, positionStateEpoch?: (symbol: string) => number) {
  if (!positionEpoch || !s.binding?.uid || s.binding.uid !== account.uid || !s.bindingVersion || !s.job ||
      !/^[a-f0-9]{64}$/.test(account.positionVersion ?? '') || !latest || latest.uid !== account.uid ||
      !/^[a-f0-9]{64}$/.test(latest.positionVersion ?? '') || latest.at < account.at ||
      (!account.peerPositionsBySymbol && latest.positionVersion !== account.positionVersion)) throw changed();
  const legs = (['GATE', short] as const).map(venue => {
    const symbol = legacyKoruSymbol(venue);
    const qty = new D(account.positions[venue]);
    const total = qty.plus(account.peerPositionsBySymbol?.[symbol] ?? '0');
    const own = identity(account, venue);
    const raw = identity(latest, venue);
    if (!total.eq(latest.positions[venue]) || (own && (own[0] !== raw?.[0] || own[1] !== raw?.[1]))) throw changed();
    return [symbol, qty.toFixed(), total.toFixed(), raw, positionEpoch(symbol), positionStateEpoch?.(symbol)];
  });
  return digest(JSON.stringify([s.bindingVersion, account.uid, s.job.id, s.job.batches, s.job.pendingHedge?.batchId,
    account.positionVersion, legs]));
}

type ManualBasis = NonNullable<Job['manualBalance']>;
type SettlementRuntime = Observation & Pick<Runtime, 'book' | 'latestAccount' | 'now' | 'positionSegment'>;
const starts = new WeakMap<Book, Map<string, ReturnType<typeof balanceEpochs>>>();
const review = () => conflict('持仓身份已变化，请刷新后重新核实');

// 跨原号的在途读取只存在于当前进程。每组每腿仅保留连续余仓的起点，反证仍写入账本。
const chains = new WeakMap<Book, { current: ManualBasis; roots: Partial<Record<LegacyVenue, ManualBasis>> }>();
const same = (proof?: ManualBasis, origin?: ManualBasis) =>
  proof && origin && proof.text === origin.text && proof.expected === origin.expected;

function residualRoot(book: Book, proof: ManualBasis) {
  const chain = chains.get(book);
  return (venue: LegacyVenue) => chain && same(chain.current, proof) ? chain.roots[venue] ?? proof : proof;
}

// 同一账本至多保留已证余仓和本次意图两个原号。拒绝或核零后仍能回到余仓的原始观察起点。
function rememberStart(runtime: SettlementRuntime, text: string) {
  const { book } = runtime, job = book.state.job!;
  const previous = job.manualResidual?.text;
  const active = starts.get(book) ?? new Map<string, ReturnType<typeof balanceEpochs>>();
  for (const key of active.keys()) if (key !== previous) active.delete(key);
  active.set(text, balanceEpochs(runtime, job.plan.short));
  starts.set(book, active);
}

function fieldHash(uid: string, symbol: string, field: number, value: string) {
  return digest(JSON.stringify([uid, symbol, field, value]));
}

function positionHashes(uid: string, symbol: string, row: [string, string]): [string, string] {
  return [fieldHash(uid, symbol, 0, row[0]), fieldHash(uid, symbol, 1, row[1])];
}

function changedField(account: Account | PositionVeto, symbol: string, expected: [string, string]) {
  const fields = 'identity' in account ? account.identity : makerBase(account)?.positionsBySymbol[symbol];
  return fields?.some((value, index) => value && fieldHash(account.uid, symbol, index, value) !== expected[index]);
}

function intentHash(intent: Intent) {
  return digest(JSON.stringify([intent.text, intent.venue, intent.side, new D(intent.qty).toFixed(), intent.reduceOnly]));
}

// 与人工平衡共用 FOK 前缀。仅由自动平仓路径在发送前记录，撤销续跑权限不改变原号来源。
export function autoCloseSource(s: Ledger, intent: Intent, orderId?: string) {
  const { job, binding, bindingVersion } = s;
  if (!binding?.uid || !bindingVersion || !job || job.plan.action !== 'close' || !isLegacyExecution(job.plan) ||
      (intent.tif ?? 'FOK') !== 'FOK' || (intent.orderType ?? 'LIMIT') !== 'LIMIT' ||
      (intent.venue !== 'GATE' && intent.venue !== job.plan.short) ||
      intentSymbol(intent) !== legacyKoruSymbol(intent.venue)) return;
  const kind = koruBalanceKind(intent.text);
  if (intent.reduceOnly ? kind !== 'reduce' || intent.side !== (intent.venue === 'GATE' ? 'SELL' : 'BUY')
    : kind !== 'hedge' || intent.venue !== 'GATE' || intent.side !== 'BUY') return;
  return digest(JSON.stringify([binding.uid, bindingVersion, job.id, job.validUntil, job.plan.short,
    intentHash(intent), new D(intent.price).toFixed(), orderId]));
}

// 数量归属与原仓身份分开核对。前者允许等待成交入仓，后者发现矛盾须立即留存。
function settlementBasis(s: Ledger, account: Account, latest: Account, text: string, intent?: Intent): ManualBasis {
  const job = s.job!;
  if (!s.binding?.uid || account.uid !== s.binding.uid || latest.uid !== account.uid || latest.at < account.at) throw review();
  let transition: ManualBasis['transition'];
  const identities: NonNullable<ManualBasis['identities']> = {};
  const legs = (['GATE', job.plan.short] as const).map(venue => {
    const symbol = legacyKoruSymbol(venue);
    const own = new D(account.positions[venue]);
    const total = own.plus(account.peerPositionsBySymbol?.[symbol] ?? '0');
    const row = identity(latest, venue), local = identity(account, venue);
    if (!total.eq(latest.positions[venue]) || (local && (local[0] !== row?.[0] || local[1] !== row?.[1]))) throw review();
    identities[venue] = row && positionHashes(account.uid, symbol, row);
    const traded = intent?.venue === venue;
    const delta = traded ? new D(intent.qty).times(intent.side === 'BUY' ? 1 : -1) : new D(0);
    const after = total.plus(delta);
    if (traded) transition = total.isZero() ? 'open' : after.isZero() ? 'flat' : undefined;
    return [symbol, own.plus(delta).toFixed(), after.toFixed()];
  });
  const expected = digest(JSON.stringify([s.bindingVersion, account.uid, job.id, text, legs]));
  return { text, expected, identities, transition, ...(intent && { intent: intentHash(intent) }) };
}

export function manualBalanceBasis(runtime: SettlementRuntime, intent: Intent, account: Account, latest: Account) {
  const basis = settlementBasis(runtime.book.state, account, latest, intent.text, intent);
  rememberStart(runtime, intent.text);
  return basis;
}

// 预期的首仓或归零可以由本笔全成解释。只有明确未发、拒绝或核零时，才与上次余仓构成矛盾。
export function discardManualBalance(job: Job, text: string) {
  const active = job.manualBalance;
  if (active?.text !== text) return;
  if (job.manualResidual && (active.conflict || active.firstSeen || active.sawFlat)) job.manualResidual.conflict = true;
  delete job.manualBalance;
}

// 查单和核仓是两条独立的证据链。读账开始时固定目标，返回时仅保留实际见过的身份与反证。
// 不改 pending、成交量、归属、续跑权限。只有原号全成后另一次完整核仓才能确认首仓。
export function watchManualBalance(book: Book, now: () => number, project: (raw: Account) => Account) {
  const { job, bindingVersion, binding, inBatch } = book.state;
  const target = job?.manualBalance ?? job?.manualResidual;
  if (!inBatch || !job || !binding || !target?.identities || target.conflict) return;
  const origin = residualRoot(book, job.manualResidual ?? target);
  return (raw: Account | PositionVeto) => {
    const s = book.state, current = s.job, at = now();
    const partial = 'identity' in raw;
    if ((!partial && !makerBase(raw)) || !s.inBatch || current?.id !== job.id || current.plan.short !== job.plan.short ||
        current.ioc || current.batches !== job.batches || current.pendingHedge?.batchId !== job.pendingHedge?.batchId ||
        bindingVersion !== s.bindingVersion ||
        raw.uid !== binding.uid || raw.uid !== s.binding?.uid ||
        !Number.isSafeInteger(raw.at) || raw.at > at || at - raw.at >= 6000) return;
    // 读账期间可能新落了一笔意图，也可能刚核零。原余仓仍在时，迟到反证仍属于该原号。
    const active = same(current.manualBalance, target) ? current.manualBalance : undefined;
    const prior = current.manualResidual;
    const saved = active ?? prior;
    if (!saved?.identities || saved.conflict) return;
    const successor = !active && !same(prior, target) && !same(prior, job.manualResidual)
      ? residualRoot(book, saved) : undefined;
    const order = active ? current.pending ?? current.lastOrders[0] : undefined;
    if (active && (!order || order.text !== saved.text || saved.intent !== intentHash(order))) return;
    const complete = !partial && completeAccountLists(raw);
    let firstSeen: ManualBasis['firstSeen'];
    let sawFlat = false;
    const mismatch = (['GATE', current.plan.short] as const).some(venue => {
      if (successor && !same(origin(venue), successor(venue))) return false;
      const symbol = legacyKoruSymbol(venue), transition = order?.venue === venue && saved.transition;
      const row = saved.identities![venue] ?? (transition === 'open' ? saved.firstSeen : undefined);
      if (partial) {
        if (symbol !== raw.symbol) return false;
        if (row) return changedField(raw, symbol, row);
        // 首报只留否决摘要。完整核仓仍须另验原号、成交时间、实际仓量和其他组合归属。
        if (transition !== 'open' || !/^[1-9]\d{0,39}$/.test(raw.identity[0]) ||
            !/^[1-9]\d{12}$/.test(raw.identity[1]) || Number(raw.identity[1]) > raw.at + 1000) return true;
        firstSeen = positionHashes(raw.uid, symbol, raw.identity);
        return false;
      }
      const qty = new D(accountPosFor(raw, symbol));
      if (qty.isZero()) {
        if (!complete || !row) return false;
        if (transition === 'flat' && current.pending && current.manualResidual && !saved.sawFlat) sawFlat = true;
        return transition !== 'flat';
      }
      // 截断列表中的明确异号也能否决，但不能从缺行推断空仓。
      if (row) return changedField(raw, symbol, row) || complete && !makerBase(raw)?.positionsBySymbol[symbol]?.every(Boolean);
      if (transition !== 'open') return true;
      // 先排除其他组合份额。读数可能只反映部分数量，此处不以数量确认成交。
      try {
        const local = project(raw), fields = identity(local, venue);
        if (!fields || !qty.eq(accountPosFor(local, symbol)) || local.peerPositionsBySymbol?.[symbol]) return true;
        firstSeen = positionHashes(raw.uid, symbol, fields);
      } catch { return true; }
      return false;
    });
    if (!mismatch && !firstSeen && !sawFlat) return;
    book.update(draft => {
      const job = draft.job!;
      if (mismatch) {
        // 同一余仓仍在时，即使已落下一笔意图，旧请求见到的换仓也同时否决二者。
        if (job.manualResidual) job.manualResidual.conflict = true;
        if (job.manualBalance) job.manualBalance.conflict = true;
      } else if (firstSeen) job.manualBalance!.firstSeen = firstSeen;
      else if (sawFlat) job.manualBalance!.sawFlat = true;
    });
  };
}

// 仅在原号已确认全成、实际账户确实反映该笔成交时，固定从全户空仓开的第一笔仓号。
function openedPosition(account: Account, latest: Account, venue: LegacyVenue, at: number, expected: string) {
  if (!new D(account.positions[venue]).eq(expected) || !new D(latest.positions[venue]).eq(expected)) return;
  const local = identity(account, venue), row = identity(latest, venue);
  const updated = makerBase(latest)?.positionUpdates[venue] ?? 0;
  if (!row || !local || row[0] !== local[0] || row[1] !== local[1] || !Number.isSafeInteger(at) ||
      Number(row[1]) > at + 1000 || updated > latest.at + 1000 || Math.max(Number(row[1]), updated) < at - 1000) return;
  return positionHashes(account.uid, legacyKoruSymbol(venue), row);
}

// 完整读账一返回就检查各腿，不能等到挂单、另一腿数量和原批风险都通过才保留反证。
export function observeManualBalance(runtime: SettlementRuntime, account: Account) {
  const { book } = runtime, s = book.state, job = s.job;
  const saved = job?.manualBalance ?? job?.manualResidual;
  if (!job || !saved || job.pending || job.ioc) return;
  const order = job.lastOrders[0], latest = runtime.latestAccount?.(), now = runtime.now();
  // 旧账可能只在余仓上记有迟到反证。本笔原号已核也不能用新快照覆盖它。
  if (saved.conflict || job.manualResidual?.conflict || !saved.identities || !latest ||
      account.uid !== s.binding?.uid || latest.uid !== account.uid ||
      !Number.isSafeInteger(account.at) || account.at > now || now - account.at >= 6000 ||
      !Number.isSafeInteger(latest.at) || latest.at < account.at || latest.at > now) throw review();
  if (job.manualBalance && (!order?.terminal || !order.id || order.text !== saved.text || saved.intent !== intentHash(order) ||
      !koruBalanceKind(order.text) ||
      !new D(order.filled).gt(0) || !new D(order.filled).eq(order.qty))) throw review();
  const prior = starts.get(book)?.get(saved.text);
  const legs = balanceEpochs(runtime, job.plan.short);
  const mismatch = legs.some((leg, i) => {
    const { venue } = leg, symbol = legacyKoruSymbol(venue), row = saved.identities![venue];
    const transition = job.manualBalance && order.venue === venue && saved.transition;
    const states = leg.state - (prior?.[i].state ?? 0);
    if (states > (transition ? 1 : 0)) return true;
    if (transition === 'open') {
      const segment = runtime.positionSegment?.(symbol);
      if (segment && (!segment.complete || leg.identity !== segment.epoch)) return true;
    } else if (leg.identity !== (prior?.[i].identity ?? 0)) return true;
    // 任一已知字段变化即足以否决。缺失字段不能补出身份，完整性在最终核仓时另验。
    const known = row ?? (transition === 'open' ? saved.firstSeen : undefined);
    return !!known && [account, latest].some(snapshot => changedField(snapshot, symbol, known));
  });
  if (mismatch) {
    book.update(draft => { (draft.job!.manualBalance ?? draft.job!.manualResidual)!.conflict = true; });
    throw review();
  }
  if (job.manualBalance && saved.transition === 'open') {
    const venue = job.plan.short === order.venue ? job.plan.short : 'GATE';
    if (saved.identities[venue] !== null) return;
    const segment = runtime.positionSegment?.(legacyKoruSymbol(venue));
    if (!segment?.complete) return;
    const hashes = openedPosition(account, latest, venue, order.at, s.owned[venue]);
    if (hashes) book.update(draft => { draft.job!.manualBalance!.identities![venue] = hashes; });
  }
}

// 查原号时只减预扣缺失或错批会立刻撤销自动续开。核仓仍按查单前的任务、预扣次数和实际原号区分来源。
function stoppedAutoReduction(before: Job | undefined, job: Job) {
  const auto = before?.autoResume, pending = before?.pending, order = job.lastOrders[0];
  return !job.autoResume && before?.id === job.id && before.plan.action === 'open' &&
    auto && !auto.generic && auto.until === before.validUntil && Number.isSafeInteger(auto.reduces) && (auto.reduces ?? 0) > 0 &&
    pending?.tif === 'FOK' && intentHash(pending) === intentHash(order) &&
    (!auto.koruReduction || auto.koruReduction.text === order.text) &&
    koruBalanceKind(order.text) === 'reduce' && order.venue === 'GATE' && order.side === 'SELL' && order.reduceOnly &&
    order.terminal && !!order.id && new D(order.filled).eq(order.qty);
}

export function verifyManualBalance(runtime: SettlementRuntime, account: Account, settling?: Job) {
  observeManualBalance(runtime, account);
  const { book } = runtime, s = book.state, job = s.job!;
  const saved = job.manualBalance ?? job.manualResidual, order = job.lastOrders[0];
  if (!saved) {
    // 旧版自动修复重启时已撤销授权。缺失原号索引仍需按原路径双读交接，不能仅凭平衡前缀推定为手动单。
    if (s.koruHistoryMissing) throw conflict('本批拒单原号记录缺失，请人工核对并在外部全平后交接');
    // 仅允许核对已入账的同一笔自动平仓修复。调用方仍须核对迟到反证、原号争议和配平结果。
    if (settling?.id === job.id && !job.pending && job.autoCloseSource && order?.terminal && order.id &&
        new D(order.filled).gt(0) && new D(order.filled).eq(order.qty) &&
        job.autoCloseSource === autoCloseSource(s, order, order.id)) return;
    // 仅识别撤权前的首次自动补空。原号入账时已核实 Gate 批号，随后仍须核验首仓和成交时间。
    const basis = job.koruPlanBasis, pending = basis?.pausedHedge, proof = basis?.shortCheck;
    if (settling?.id === job.id && !job.autoResume && !job.pending && !job.ioc && job.plan.action === 'open' &&
        pending && proof?.sentAt && basis.job === job.id && basis.binding === s.bindingVersion &&
        basis.text === pending.gate && proof.gate === pending.gate && proof.sentAt === pending.sentAt &&
        order?.terminal && order.id && order.id === proof.id && order.text === proof.text && order.text === pending.text &&
        koruBalanceKind(order.text) === 'hedge' && order.venue === job.plan.short && order.side === 'SELL' &&
        !order.reduceOnly && new D(order.filled).gt(0) && new D(order.filled).eq(order.qty)) return;
    if (s.inBatch && (!job.autoResume || job.autoResume.generic) && order &&
        koruBalanceKind(order.text) && new D(order.filled).gt(0) && !stoppedAutoReduction(settling, job)) throw review();
    return;
  }
  const latest = runtime.latestAccount?.();
  if (!latest || !saved.identities || (job.manualBalance && !settling)) throw review();
  const actual = settlementBasis(s, account, latest, saved.text);
  if (actual.expected !== saved.expected) throw review();
  for (const venue of ['GATE', job.plan.short] as const) {
    const expected = saved.transition === 'flat' && order.venue === venue ? null : saved.identities[venue];
    const row = actual.identities![venue];
    if (expected === null ? row !== null : !expected || !row || expected[0] !== row[0] || expected[1] !== row[1]) throw review();
  }
  if (job.manualBalance && !matched(s.owned, job.plan.short)) {
    const previous = job.manualResidual;
    const roots: Partial<Record<LegacyVenue, ManualBasis>> = {};
    if (previous?.identities) {
      const origin = residualRoot(book, previous);
      for (const venue of ['GATE', job.plan.short] as const) {
        const before = previous.identities[venue], after = actual.identities![venue];
        // 已证归零或从空仓开出新仓时单独切断该腿，不影响另一腿的连续性。
        if (before === null && after === null || before && after && before[0] === after[0] && before[1] === after[1]) {
          roots[venue] = origin(venue);
        }
      }
    }
    book.update(draft => {
      draft.job!.manualResidual = actual;
      delete draft.job!.manualBalance;
    });
    chains.set(book, { current: actual, roots });
    rememberStart(runtime, saved.text);
  }
}
