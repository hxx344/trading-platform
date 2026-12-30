import { makerBase } from './client.ts';
import type { Runtime } from './execution.ts';
import { D, matched } from './guards.ts';
import { conflict, digest, type Book, type Ledger } from './ledger.ts';
import { koruBalanceKind } from './order-identity.ts';
import { accountPosFor, legacyKoruSymbol } from './pair.ts';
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

function intentHash(intent: Intent) {
  return digest(JSON.stringify([intent.text, intent.venue, intent.side, new D(intent.qty).toFixed(), intent.reduceOnly]));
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
  if (saved.conflict || !saved.identities || !latest || account.uid !== s.binding?.uid || latest.uid !== account.uid ||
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
    return !!row && [account, latest].some(snapshot => {
      const fields = makerBase(snapshot)?.positionsBySymbol[symbol];
      return fields?.some((value, index) => value && fieldHash(account.uid, symbol, index, value) !== row[index]);
    });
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
    book.update(draft => {
      draft.job!.manualResidual = actual;
      delete draft.job!.manualBalance;
    });
    rememberStart(runtime, saved.text);
  }
}
