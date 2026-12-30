import type Decimal from '../vendor/decimal.mjs';
import {
  assetEvidence, cleanMakerFields, cleanMakerReport, inspectAuxiliary, inspectPoolRow, makerBase, paramConflict, pooledRow, primaryAssetLimits,
  pushedOrder,
} from './client.ts';
import { D } from './guards.ts';
import { accountLevFor, accountMaxLevFor, makerSpreadNeedsFx, intentSymbol, quoteCoinOf } from './pair.ts';
import { isMarketOrder, type Account, type Intent, type Job, type Order, type PairConfig } from './types.ts';

const STRICT_DECIMAL = /^-?\d{1,30}(?:\.\d{1,36})?$/;
const STRICT_NONNEG = /^\d{1,30}(?:\.\d{1,36})?$/;
const STRICT_STAMP = /^\d{13}$/;

// Only a complete, fresh, unchanged position push for one of this pair's two
// legs can be ignored while resting. Any missing, malformed, changed or foreign
// frame fails closed and triggers cancellation + full account verification.
export function isHarmlessGenericPositionPush(
  data: Record<string, unknown>,
  account: Account,
  pair: PairConfig,
  ownedMap: Readonly<Record<string, string>>,
  uid: string | undefined,
  now: number,
): boolean {
  if (!uid || data.attribute === 'ADL' || !cleanMakerFields(data)) return false;
  if (typeof data.user_id !== 'string' || data.user_id !== uid || account.uid !== uid) return false;
  if (typeof data.symbol !== 'string') return false;
  const leg = data.symbol === pair.legA.symbol ? pair.legA : data.symbol === pair.legB.symbol ? pair.legB : undefined;
  if (!leg) return false;
  if (data.exchange_type != null && data.exchange_type !== leg.venue) return false;
  if (data.business_type != null && data.business_type !== 'FUTURE') return false;
  if (data.margin_mode !== 'CROSS' || data.position_side !== 'NONE') return false;
  if (data.position_mode != null && data.position_mode !== 'SINGLE') return false;
  if (data.isolated_margin != null && (typeof data.isolated_margin !== 'string' ||
      !STRICT_DECIMAL.test(data.isolated_margin) || !new D(data.isolated_margin).isZero())) return false;
  const expectedLev = accountLevFor(account, leg.symbol);
  if (!expectedLev || typeof data.leverage !== 'string' || !STRICT_NONNEG.test(data.leverage) ||
      !new D(data.leverage).eq(expectedLev)) return false;
  if (typeof data.max_leverage !== 'string' || !STRICT_NONNEG.test(data.max_leverage)) return false;
  const maxLev = new D(data.max_leverage);
  if (maxLev.lt(expectedLev)) return false;
  const knownMaxLev = accountMaxLevFor(account, leg.symbol);
  if (knownMaxLev === null || (knownMaxLev !== undefined && maxLev.lt(knownMaxLev))) return false;
  if (typeof data.position_qty !== 'string' || !STRICT_DECIMAL.test(data.position_qty)) return false;
  const qty = new D(data.position_qty);
  if (!qty.eq(ownedMap[leg.symbol] ?? '0')) return false;
  if (typeof data.update_time !== 'string' || !STRICT_STAMP.test(data.update_time)) return false;
  if (typeof data.create_time !== 'string' || !STRICT_STAMP.test(data.create_time)) return false;
  const updateAt = Number(data.update_time), createdAt = Number(data.create_time);
  if (createdAt > updateAt || updateAt > now + 1000 || now - updateAt >= 6000) return false;
  if (qty.isZero()) {
    return typeof data.position_value === 'string' && STRICT_DECIMAL.test(data.position_value) &&
      new D(data.position_value).isZero();
  }
  const idPair = makerBase(account)?.positionsBySymbol[leg.symbol];
  return Boolean(idPair?.[0] && idPair?.[1]) && typeof data.position_id === 'string' &&
    data.position_id === idPair![0] && data.create_time === idPair![1];
}

export function isHarmlessGenericAssetPush(
  data: Record<string, unknown>,
  account: Account,
  pair: PairConfig,
  requiredMargin: string | null | undefined,
  uid: string | undefined,
): boolean {
  if (!uid || data.attribute === 'ADL' || !cleanMakerFields(data)) return false;
  if (typeof data.user_id !== 'string' || data.user_id !== uid || account.uid !== uid) return false;
  const meta = makerBase(account);
  if (!meta?.genericSingleUsdt) return false;
  if (data.coin === 'USDT') {
    if (requiredMargin == null || !STRICT_NONNEG.test(requiredMargin)) return false;
    if (data.exchange_type != null && data.exchange_type !== 'CROSSEX') return false;
    if (pooledRow(data)) return false;
    const readDec = (field: string): Decimal | undefined | null => {
      if (data[field] == null) return undefined;
      if (typeof data[field] !== 'string' || !STRICT_DECIMAL.test(data[field])) return null;
      return new D(data[field]);
    };
    const readNonNeg = (field: string): Decimal | undefined | null => {
      if (data[field] == null) return undefined;
      if (typeof data[field] !== 'string' || !STRICT_NONNEG.test(data[field])) return null;
      return new D(data[field]);
    };
    const price = readNonNeg('price');
    if (price === null || (price !== undefined && !price.eq(1))) return false;
    for (const field of ['liability', 'borrowing_initial_margin', 'borrowing_maintenance_margin'] as const) {
      const value = readNonNeg(field);
      if (value === null || (value !== undefined && !value.isZero())) return false;
    }
    const { conflicts, balanceLimit, equityLimit } = primaryAssetLimits(data);
    if (conflicts.length) return false;
    const avail = readNonNeg('available_balance');
    if (!avail) return false;
    // Preserve other portfolio groups' reserved margin debit and account ceiling when checking raw WS USDT balance.
    const portfolioDebit = D.max(0, new D(meta.rawAvailable).minus(account.available));
    const rawUsdtAvail = meta.assets.get('CROSSEX/USDT')?.available;
    const availOffset = rawUsdtAvail !== undefined
      ? D.max(portfolioDebit, new D(rawUsdtAvail).minus(account.available))
      : portfolioDebit;
    const need = new D(requiredMargin);
    const effectiveAvail = avail.minus(availOffset);
    if (effectiveAvail.lte(0) || effectiveAvail.lt(need)) return false;
    if (balanceLimit !== undefined) {
      const effectiveBal = new D(balanceLimit).minus(availOffset);
      if (effectiveBal.lte(0) || effectiveBal.lt(need)) return false;
    }
    const eqRaw = readDec('equity');
    if (eqRaw === null) return false;
    const effectiveEquity = eqRaw ?? (equityLimit !== undefined ? new D(equityLimit) : undefined);
    if (data.upnl != null && effectiveEquity === undefined) return false;
    if (effectiveEquity !== undefined && effectiveEquity.lte(0)) return false;
    const im = readNonNeg('futures_initial_margin');
    const mm = readNonNeg('futures_maintenance_margin');
    if (im === null || mm === null) return false;
    if (im !== undefined && mm !== undefined && mm.gt(im)) return false;
    const eqFloor = effectiveEquity ?? new D(meta.equityLimit);
    if (eqFloor.lte(0)) return false;
    const effectiveIm = im ?? new D(account.initialMargin);
    const effectiveMm = mm ?? new D(meta.maintenanceFloor);
    if (eqFloor.lte(effectiveMm)) return false;
    const free = eqFloor.minus(effectiveIm).minus(portfolioDebit);
    if (free.lte(0) || free.lt(need)) return false;
    return true;
  }
  if (typeof data.coin !== 'string') return false;
  if (data.coin === quoteCoinOf(pair.legA.symbol) || data.coin === quoteCoinOf(pair.legB.symbol)) return false;
  return inspectAuxiliary(data, uid) === undefined;
}

// 仅用于已受理的普通 Maker 原单。新开、补差、对冲与发单前检查不使用这里的结论。
export function restingAssetNotice(
  data: Record<string, unknown>, account: Account, pair: PairConfig, margin: string | null | undefined,
  uid: string | undefined,
) {
  const meta = makerBase(account);
  if (!meta || !uid || account.uid !== uid || data.user_id !== uid || data.exchange_type !== 'CROSSEX' ||
      !cleanMakerFields(data) || data.attribute != null || !margin || !STRICT_NONNEG.test(margin) || !account.maintenanceMargin ||
      quoteCoinOf(pair.legA.symbol) !== 'USDT' || quoteCoinOf(pair.legB.symbol) !== 'USDT') return;
  const need = new D(margin);
  if (!need.gt(0) || new D(account.available).lt(need) || account.openBlocked ||
      new D(account.maintenanceMargin).gt(account.initialMargin)) return;
  const debit = D.max(0, new D(meta.rawAvailable).minus(account.available));
  // 抵押币复报也要满足全户、逐币折算和主币上限。扣去其他组合预留后才能比较。
  if (meta.queueAvailable !== undefined) {
    const primary = meta.assets.get('CROSSEX/USDT');
    if (!primary?.available || !primary.equity || !primary.balance ||
        D.min(meta.queueAvailable, primary.available, primary.balance,
          new D(primary.equity).minus(D.max(account.initialMargin, primary.initial))).minus(debit).lt(need)) return;
  }
  const row = assetEvidence(data);
  const base = meta.assets.get(row.key);
  if (!base) return;
  if (data.coin !== 'USDT') {
    // 其他抵押品只认完整同值副本，估值、债务、余额和冻结任一变化都需撤核。
    if (meta.queueAvailable === undefined || (inspectAuxiliary(data, uid) && inspectPoolRow(data, uid))) return;
    if (row.balance === base.balance && row.available === base.available && row.equity === base.equity &&
        row.debt === base.debt && row.initial === base.initial && row.maintenance === base.maintenance &&
        row.price === base.price) return 'echo' as const;
    return;
  }
  if (pooledRow(data) || row.price !== '1' || row.debt !== '0' || !row.balance || !row.equity ||
      !base.available || !base.equity || !base.balance || primaryAssetLimits(data).conflicts.length ||
      !['balance', 'upnl', 'equity', 'futures_initial_margin', 'futures_maintenance_margin',
        'borrowing_initial_margin', 'borrowing_maintenance_margin'].every(k =>
          typeof data[k] === 'string' && (k === 'upnl' ? STRICT_DECIMAL : STRICT_NONNEG).test(data[k] as string))) return;
  const equity = D.min(row.equity, base.equity, account.equity);
  const im = D.max(row.initial, base.initial, account.initialMargin);
  const loss = D.max(0, new D(base.equity).minus(row.equity));
  const extra = D.max(0, new D(row.initial).minus(base.initial));
  if (new D(row.maintenance).gt(row.initial) || new D(row.balance).lt(base.balance) ||
      equity.lte(D.max(row.maintenance, base.maintenance, account.maintenanceMargin)) ||
      equity.minus(im).minus(debit).lt(need) || new D(base.available).minus(debit).lt(need) ||
      new D(meta.queueAvailable ?? meta.rawAvailable).minus(debit).minus(loss).minus(extra).lt(need)) return;
  if (meta.genericSingleUsdt && !Object.hasOwn(data, 'available_balance')) {
    // WS 省略可用余额时，不从其他字段推断余额。只允许立即重读全户。
    if (Object.keys(data).every(k => ['user_id', 'coin', 'exchange_type', 'price', 'balance', 'upnl', 'equity',
      'futures_initial_margin', 'futures_maintenance_margin', 'borrowing_initial_margin',
      'borrowing_maintenance_margin', 'liability', 'update_time', 'create_time'].includes(k))) return 'refresh' as const;
  }
  if (meta.queueAvailable !== undefined && row.available && new D(row.available).gte(base.available) &&
      !inspectPoolRow(data, uid)) return 'echo' as const;
}

export function isHarmlessGenericCloseAssetPush(
  data: Record<string, unknown>,
  account: Account,
  pair: PairConfig,
  uid: string | undefined,
): boolean {
  if (!uid || data.attribute === 'ADL' || !cleanMakerFields(data)) return false;
  if (typeof data.user_id !== 'string' || data.user_id !== uid || account.uid !== uid) return false;
  if (makerSpreadNeedsFx(pair) || quoteCoinOf(pair.legA.symbol) !== quoteCoinOf(pair.legB.symbol)) {
    if (typeof data.coin !== 'string' || !/^[A-Z0-9]{1,20}$/.test(data.coin)) return false;
    if (data.coin === quoteCoinOf(pair.legA.symbol) || data.coin === quoteCoinOf(pair.legB.symbol)) return false;
  }
  return true;
}

export function isHarmlessSettledOrderEcho(
  data: Record<string, unknown>,
  job: Job,
  uid: string | undefined,
  now: number,
  settledFirst?: Order,
): boolean {
  if (!uid || data.attribute === 'ADL' || !cleanMakerFields(data) || data.user_id !== uid) return false;
  if (typeof data.order_id !== 'string' || !data.order_id) return false;
  const matchRef = (o: Order) => o.terminal && o.id === data.order_id &&
    (data.text == null || data.text === o.text) &&
    (data.client_order_id == null || data.client_order_id === '' || data.client_order_id === o.text);
  const firstMatch = settledFirst && matchRef(settledFirst) ? settledFirst : undefined;
  const prior = firstMatch ?? job.lastOrders.find(matchRef);
  if (!prior) return false;
  if (!firstMatch && (prior.filled !== '0' || prior.status !== 'CANCELLED')) return false;
  if (data.symbol !== intentSymbol(prior) || data.side !== prior.side) return false;
  try {
    const watch = { uid, intent: prior, orderId: prior.id, record() {} };
    const pushed = pushedOrder(data, watch);
    const sameAvg = (pushed.average == null && prior.average == null) ||
      (pushed.average != null && prior.average != null && new D(pushed.average).eq(prior.average));
    return cleanMakerReport(pushed) && pushed.terminal && pushed.status === prior.status &&
      new D(pushed.filled).eq(prior.filled) && sameAvg && pushed.at <= prior.at &&
      pushed.at <= now + 1000 && now - pushed.at < 6000;
  } catch {
    return false;
  }
}

// capturePush 已照常记录证据。只对本单完整零成活单、紧邻上一张已核零撤单的原样副本保留排位。
export function verifiedQueueEcho(
  data: Record<string, unknown>, job: Job, intent: Intent, uid: string, id: string, sentAt: number, now: number,
) {
  if (data.user_id !== uid || data.symbol !== intentSymbol(intent) || data.side !== intent.side ||
      typeof data.executed_qty !== 'string' || !STRICT_NONNEG.test(data.executed_qty) || !new D(data.executed_qty).isZero() ||
      !cleanMakerFields(data) || data.attribute !== 'COMMON') return false;
  const previous = job.lastOrders[0];
  if (data.client_order_id === intent.text && data.order_id === id && !job.lastOrders.some(o => o.id === id)) {
    try {
      const order = pushedOrder(data, { uid, intent, orderId: id, record() {} });
      return cleanMakerReport(order) && (order.status === 'OPEN' || order.status === 'NEW') &&
        order.filled === '0' && order.at >= sentAt - 1000 && order.at <= now + 1000 && now - order.at < 6000;
    } catch { return false; }
  }
  return !!previous && previous.id !== id && previous.text !== intent.text && previous.tif === 'POC' &&
    previous.makerZero === 'cancel' && previous.terminal && previous.filled === '0' && !previous.reduceOnly &&
    previous.id === data.order_id && previous.text === data.text && previous.status === 'CANCELLED' &&
    data.state === 'CANCELLED' && String(previous.at) === data.update_time && previous.at <= sentAt &&
    isHarmlessSettledOrderEcho(data, job, uid, now);
}

export type SeenTradeFact = { filled: string; price: string; at: number };
export const STRICT_TRADE_ID = /^[A-Za-z0-9_.:-]{1,64}$/;

function isHarmlessSettledTradeEcho(
  data: Record<string, unknown>,
  settledFirst: Order,
  uid: string | undefined,
  now: number,
  seenTrades: Map<string, SeenTradeFact>,
  incompleteTrades: boolean,
): boolean {
  if (incompleteTrades) return false;
  if (!uid || data.attribute === 'ADL' || !cleanMakerFields(data) || data.user_id !== uid) return false;
  if (typeof data.order_id !== 'string' || data.order_id !== settledFirst.id) return false;
  if (data.symbol !== intentSymbol(settledFirst) || data.side !== settledFirst.side) return false;
  if (data.position_mode != null && data.position_mode !== '' && data.position_mode !== 'SINGLE') return false;
  if (paramConflict(data, settledFirst, true)) return false;
  if (typeof data.transaction_id !== 'string' || !STRICT_TRADE_ID.test(data.transaction_id)) return false;
  if (typeof data.price !== 'string' || !STRICT_NONNEG.test(data.price)) return false;
  const tradePrice = new D(data.price);
  if (!tradePrice.gt(0)) return false;
  if (!isMarketOrder(settledFirst)) {
    if (settledFirst.side === 'BUY' ? tradePrice.gt(settledFirst.price) : tradePrice.lt(settledFirst.price)) return false;
  }
  if (typeof data.qty !== 'string' || !STRICT_NONNEG.test(data.qty)) return false;
  const tradeQty = new D(data.qty);
  if (!tradeQty.gt(0) || tradeQty.gt(settledFirst.filled)) return false;
  if (typeof data.create_time !== 'string' || !STRICT_STAMP.test(data.create_time)) return false;
  const createAt = Number(data.create_time);
  const existing = seenTrades.get(data.transaction_id);
  if (createAt > now + 1000 || now - createAt >= 6000 ||
      (createAt > settledFirst.at && !(existing && settledFirst.status === 'CANCELLED' && createAt === settledFirst.at + 1))) return false;
  if (existing) {
    return new D(existing.filled).eq(tradeQty) && new D(existing.price).eq(tradePrice) && existing.at === createAt;
  }
  let total = tradeQty;
  for (const fact of seenTrades.values()) total = total.plus(fact.filled);
  if (total.gt(settledFirst.filled)) return false;
  seenTrades.set(data.transaction_id, { filled: tradeQty.toFixed(), price: tradePrice.toFixed(), at: createAt });
  return true;
}

export type HedgeGuardContext = {
  account: Account | null;
  ownedMap: Readonly<Record<string, string>>;
  firstOrder: Order;
  requiredMargin: string | null;
  seenTrades: Map<string, SeenTradeFact>;
  incompleteTrades: boolean;
};

export function classifyPostFirstPush(
  channel: string,
  data: Record<string, unknown>,
  account: Account,
  pair: PairConfig,
  uid: string | undefined,
  closing: boolean,
  requiredMargin: string | null | undefined,
  pushNow: number,
  ctx?: HedgeGuardContext | null,
  job?: Job | null,
): 'critical' | 'foreign' | 'harmless' {
  if (!uid || data.attribute === 'ADL' || !cleanMakerFields(data) || typeof data.user_id !== 'string' || data.user_id !== uid) {
    return 'critical';
  }
  if (channel === 'order') {
    if (typeof data.symbol !== 'string' || !data.symbol) return 'critical';
    if (data.symbol === pair.legA.symbol || data.symbol === pair.legB.symbol) {
      return ctx && job && isHarmlessSettledOrderEcho(data, job, uid, pushNow, ctx.firstOrder) ? 'harmless' : 'critical';
    }
    return 'foreign';
  }
  if (channel === 'usertrades') {
    if (typeof data.symbol !== 'string' || !data.symbol) return 'critical';
    if (data.symbol === pair.legA.symbol || data.symbol === pair.legB.symbol) {
      return ctx && isHarmlessSettledTradeEcho(data, ctx.firstOrder, uid, pushNow, ctx.seenTrades, ctx.incompleteTrades)
        ? 'harmless' : 'critical';
    }
    return 'foreign';
  }
  if (channel === 'position') {
    if (typeof data.symbol !== 'string' || !data.symbol) return 'critical';
    if (data.symbol === pair.legA.symbol || data.symbol === pair.legB.symbol) {
      return ctx?.account && isHarmlessGenericPositionPush(data, ctx.account, pair, ctx.ownedMap, uid, pushNow)
        ? 'harmless' : 'critical';
    }
    return 'foreign';
  }
  if (channel === 'asset') {
    const acc = ctx?.account ?? account;
    const req = ctx?.requiredMargin ?? requiredMargin;
    const harmless = closing
      ? isHarmlessGenericCloseAssetPush(data, acc, pair, uid)
      : isHarmlessGenericAssetPush(data, acc, pair, req, uid);
    return harmless ? 'harmless' : 'critical';
  }
  return 'critical';
}
