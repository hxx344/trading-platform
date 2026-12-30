import { makerBase } from './client.ts';
import type { Runtime } from './execution.ts';
import { D } from './guards.ts';
import { conflict, digest, type Book, type Ledger } from './ledger.ts';
import { koruBalanceKind } from './order-identity.ts';
import { accountPosFor, legacyKoruSymbol } from './pair.ts';
import type { Account, Intent, Job, LegacyVenue, ShortVenue } from './types.ts';

const changed = () => conflict('持仓身份缺失或已变化，请重新预览一键平衡');

type Observation = Pick<Runtime, 'positionEpoch' | 'positionStateEpoch' | 'positionSeen'>;

export function balanceEpochs(runtime: Observation, short: ShortVenue) {
  const { positionEpoch, positionStateEpoch } = runtime;
  if (!positionEpoch || !positionStateEpoch) throw changed();
  return (['GATE', short] as const).map(venue => {
    const symbol = legacyKoruSymbol(venue);
    return { venue, identity: positionEpoch(symbol), state: positionStateEpoch(symbol), seen: runtime.positionSeen?.(symbol) };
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
type SettlementRuntime = Observation & Pick<Runtime, 'book' | 'latestAccount'>;
const starts = new WeakMap<Book, { text: string; legs: ReturnType<typeof balanceEpochs> }>();
const review = () => conflict('持仓身份已变化，请刷新后重新核实');

// FOK 只有原号全成才核对预期结果。预留别组份额后，本组归零不一定意味着全户归零。
// 交易前全户为空时没有可绑定的原仓号，成交后仍须得到可证的仓号和创建时间。
function settlementBasis(s: Ledger, intent: Intent, account: Account, latest: Account, saved?: ManualBasis): ManualBasis {
  const job = s.job!;
  if (!s.binding?.uid || account.uid !== s.binding.uid || latest.uid !== account.uid || latest.at < account.at) throw review();
  let transition = saved?.transition;
  const legs = (['GATE', job.plan.short] as const).map(venue => {
    const symbol = legacyKoruSymbol(venue), traded = intent.venue === venue;
    const own = new D(account.positions[venue]);
    const total = own.plus(account.peerPositionsBySymbol?.[symbol] ?? '0');
    const row = identity(latest, venue), local = identity(account, venue);
    if (!total.eq(latest.positions[venue]) || (local && (local[0] !== row?.[0] || local[1] !== row?.[1]))) throw review();
    const delta = !saved && traded ? new D(intent.qty).times(intent.side === 'BUY' ? 1 : -1) : new D(0);
    const after = total.plus(delta);
    if (!saved && traded) transition = total.isZero() ? 'open' : after.isZero() ? 'flat' : undefined;
    const opening = traded && transition === 'open';
    if (saved && opening) {
      const at = job.lastOrders[0].at, updated = makerBase(latest)?.positionUpdates[venue] ?? 0;
      if (!row || !Number.isSafeInteger(at) || Number(row[1]) > at + 1000 || updated > latest.at + 1000 ||
          Math.max(Number(row[1]), updated) < at - 1000) throw review();
    }
    return [symbol, own.plus(delta).toFixed(), after.toFixed(), opening || after.isZero() ? null : row];
  });
  const expected = digest(JSON.stringify([s.bindingVersion, account.uid, job.id, intent.text, intent.venue,
    intent.side, intent.qty, intent.reduceOnly, transition, legs]));
  return { text: intent.text, expected, transition };
}

export function manualBalanceBasis(runtime: SettlementRuntime, intent: Intent, account: Account, latest: Account) {
  const { book } = runtime;
  const basis = settlementBasis(book.state, intent, account, latest);
  starts.set(book, { text: intent.text, legs: balanceEpochs(runtime, book.state.job!.plan.short) });
  return basis;
}

// 已核实原号仍须确认成交没有落在另一笔持仓上。只记录反证，不从新读数回填旧账缺失的依据。
export function verifyManualBalance(runtime: SettlementRuntime, account: Account) {
  const { book } = runtime, s = book.state, job = s.job!;
  const saved = job.manualBalance, order = job.lastOrders[0];
  if (!saved) {
    if (s.inBatch && (!job.autoResume || job.autoResume.generic) && order &&
        koruBalanceKind(order.text) && new D(order.filled).gt(0)) throw review();
    return;
  }
  const latest = runtime.latestAccount?.();
  if (!latest || saved.conflict || !order?.terminal || !order.id || order.text !== saved.text ||
      !koruBalanceKind(order.text) || !new D(order.filled).gt(0) || !new D(order.filled).eq(order.qty)) throw review();
  const prior = starts.get(book);
  const changed = balanceEpochs(runtime, job.plan.short).some((leg, i) => {
    const start = prior?.text === saved.text ? prior.legs[i] : undefined;
    const transition = order.venue === leg.venue && saved.transition;
    // 从空仓新开可取得首个仓号，已平仓则无需伪造一个原仓号。其余腿始终核验原有身份。
    return leg.state > (start?.state ?? 0) + (transition ? 1 : 0) ||
      leg.identity > (start?.identity ?? 0) + (transition === 'open' && start?.seen ? 1 : 0);
  });
  if (changed || settlementBasis(s, order, account, latest, saved).expected !== saved.expected) {
    book.update(draft => { draft.job!.manualBalance!.conflict = true; });
    throw review();
  }
}
