// Session-only projections. Never write positions or cycle evidence into the public market history.
import type { HubPositions, Position, PositionCycle } from '../asset/positions-types.ts';
import { add, compare, multiply, negate } from '../asset/positions-cycle.ts';
import { isNativeBase, nativeVenueSymbol, verifiedEquityBase } from '../live/native-symbols.ts';
import { FUNDING_RULE_VENUES } from '../native-contracts.ts';
import type { FundingArbDetailView, FundingArbVenueId, FundingArbVenueMatrixRow } from './types.ts';

export const fresh = (at: number | null, now: number, age: number): at is number =>
  at !== null && Number.isFinite(at) && at > 0 && at <= now + 5_000 && now - at <= age;
const time = (value: string | null) => Date.parse(value ?? '');
const amount = (value: string | null) => value && /^-?\d+(?:\.\d+)?$/.test(value) && Number.isFinite(Number(value)) ? Number(value) : null;
const scopes = { binance: ['um', 'pm-um'], bybit: ['linear-usdt'], okx: ['SWAP'] };
type Source = keyof typeof scopes;
type Leg = { venue: Source; account: string; position: Position; base: string; quantity: string; at: number };
type Movement = { at: number; delta: string };
type Cash = { funding: number; fees: number; realized: number; at: number; since: number };
export interface Holding {
  base: string;
  quantity: string;
  longVenue: FundingArbVenueId;
  shortVenue: FundingArbVenueId;
  longSymbol: string;
  shortSymbol: string;
  longAccount: string;
  shortAccount: string;
  longEntry: number | null;
  shortEntry: number | null;
  floating: number | null;
  cash: Cash | null;
  note: string | null;
  liquidationDistance: number | null;
}

function asLeg(venue: Source, account: string, position: Position, at: number): Leg | null {
  const p = position;
  const base = (venue === 'okx' ? /^([A-Z0-9]+)-USDT-SWAP$/ : /^([A-Z0-9]+)USDT$/).exec(p.instrumentId)?.[1];
  if (!base || !isNativeBase(base) || p.symbol !== p.instrumentId || nativeVenueSymbol(venue, base) !== p.instrumentId
    || verifiedEquityBase(venue, p.instrumentId) || p.pnlCurrency !== 'USDT' || p.priceCurrency !== 'USDT'
    || !p.contractSize || (amount(p.contractSize) ?? 0) <= 0 || (amount(p.quantity) ?? 0) <= 0
    || (venue === 'okx' ? p.quantityUnit !== `张（${base}/张）` : p.quantityUnit !== base || compare(p.contractSize, '1') !== 0)) return null;
  return { venue, account, position, base, quantity: multiply(p.quantity, p.contractSize), at };
}

// The asset endpoint deliberately keeps an old same-side cycle visible during refresh. Require
// complete evidence, and replay its signed size and amounts before attributing it to today's leg.
function movements(leg: Leg, cycle: PositionCycle | null | undefined, now: number): Movement[] | null {
  const p = leg.position, evidence = cycle?.evidence;
  if (!cycle || cycle.status !== 'complete' || cycle.currency !== 'USDT' || !cycle.since
    || !evidence?.openingFound || evidence.truncated || evidence.totalRows !== evidence.rows.length
    || evidence.coverageStart !== cycle.since || evidence.coverageEnd !== cycle.updatedAt
    || !fresh(time(cycle.updatedAt), now, 300_000) || time(cycle.since) > time(cycle.updatedAt)
    || !(time(p.sourceUpdatedAt) <= time(cycle.updatedAt))
    || cycle.fees === null || cycle.realizedPnl === null || cycle.funding === null || cycle.net === null) return null;
  let size = '0', fees = '0', realized = '0', funding = '0';
  const fills: Movement[] = [];
  for (const item of evidence.rows) {
    if (item.status === 'excluded') continue;
    const at = time(item.time);
    if (item.status !== 'included' || item.currency !== cycle.currency || !(at >= time(cycle.since) && at <= time(cycle.updatedAt))) return null;
    if (item.kind === 'fill') {
      if (!item.quantity || !item.side || item.feeCurrency !== cycle.currency || item.fee === null || item.realizedPnl === null) return null;
      const opening = (item.side === 'buy') === (p.side === 'long');
      const delta = multiply(opening ? item.quantity : negate(item.quantity), p.contractSize!);
      fills.push({ at, delta });
      size = add(size, delta);
      fees = add(fees, item.fee);
      realized = add(realized, item.realizedPnl);
    } else if (item.amount === null) return null;
    else if (item.kind === 'funding') funding = add(funding, item.amount);
    else realized = add(realized, item.amount);
  }
  if (!fills.length || fills[0].at !== time(cycle.since) || compare(size, leg.quantity)
    || compare(cycle.fees, fees) || compare(cycle.funding, funding) || compare(cycle.realizedPnl, realized)
    || compare(cycle.net, add(add(realized, fees), funding))) return null;
  return fills;
}

function matchedCash(long: Leg, short: Leg, now: number): Cash | null {
  const a = long.position.cycle, b = short.position.cycle;
  if (!a || !b) return null;
  const x = movements(long, a, now), y = movements(short, b, now);
  if (!x || !y) return null;
  // Compare cumulative base quantities, allowing split fills but never carrying an unmatched
  // quantity into a different trade or a funding settlement.
  const events = [...x.map(fill => ({ ...fill, long: true })), ...y.map(fill => ({ ...fill, long: false }))].sort((l, r) => l.at - r.at);
  let openings = '0', closings = '0', start = 0;
  const receipts = [a, b].flatMap(c => c.evidence!.rows.filter(r => r.kind === 'funding' && r.status === 'included').map(r => time(r.time)));
  const at = Math.min(time(a.updatedAt), time(b.updatedAt));
  for (const event of events) {
    if (openings === '0' && closings === '0') start = event.at;
    if (event.at - start > 60_000 || event.at > at) return null;
    const delta = event.long ? event.delta : negate(event.delta);
    if (event.delta.startsWith('-')) closings = add(closings, delta);
    else openings = add(openings, delta);
    if (openings === '0' && closings === '0' && receipts.some(t => t >= start && t <= event.at)) return null;
  }
  if (openings !== '0' || closings !== '0' || receipts.some(t => t > at)) return null;
  return { funding: Number(add(a.funding!, b.funding!)), fees: Number(add(a.fees!, b.fees!)),
    realized: Number(add(a.realizedPnl!, b.realizedPnl!)), at, since: Math.min(time(a.since), time(b.since)) };
}

function liquidationDistance(price: string | null, liquidation: string | null, side: 'long' | 'short') {
  const mark = amount(price), limit = amount(liquidation);
  return mark && mark > 0 && limit && limit > 0 ? (side === 'long' ? mark - limit : limit - mark) * 100 / mark : null;
}

/** Never hide an imminent liquidation on one venue just because its peer did not report a level. */
export function closestLiquidation(
  long: Pick<Position, 'markPrice' | 'liquidationPrice'>, short: Pick<Position, 'markPrice' | 'liquidationPrice'>,
) {
  const a = liquidationDistance(long.markPrice, long.liquidationPrice, 'long');
  const b = liquidationDistance(short.markPrice, short.liquidationPrice, 'short');
  if (a !== null && b !== null) return Math.min(a, b);
  const known = a ?? b;
  return known !== null && known <= 10 ? known : null;
}

export function ledgerHoldings(views: readonly (HubPositions | null)[], now: number) {
  const groups = new Map<string, Leg[]>(), holdings: Holding[] = [], issues: string[] = [];
  // Each venue is read separately. A response with no configured account is conclusive,
  // whereas a missing view or a stale scope could conceal a third leg.
  const read = new Set<string>();
  const ambiguous = new Set<string>();
  let incomplete = false;
  if (views.length !== Object.keys(scopes).length || views.some(v => !v || !fresh(time(v.generatedAt), now, 90_000))) {
    return { holdings, issues: ['三所持仓快照尚未全部更新，暂停配对。'] };
  }
  for (const view of views) for (const exchange of view!.exchanges) {
    if (!Object.hasOwn(scopes, exchange.id) || read.has(exchange.id)) {
      return { holdings, issues: ['持仓场所重复或无法核实，暂停配对。'] };
    }
    read.add(exchange.id);
    const venue = exchange.id as Source;
    for (const account of exchange.accounts) {
      if (account.configured === false) continue;
      const label = `${exchange.name} · ${account.name} (${account.id})`;
      const required = account.scopes.filter(scope => scopes[venue].includes(scope.id));
      if (!account.configured || !required.length) {
        incomplete = true;
        issues.push(`${label} · 缺少 USDT 永续持仓范围`);
      }
      for (const scope of required) {
        const at = time(scope.fetchedAt);
        if (scope.status !== 'live' || scope.error || !fresh(at, now, 90_000)) {
          incomplete = true;
          issues.push(`${label} · ${scope.label} 持仓未更新`);
          continue;
        }
        for (const p of scope.positions) {
          const leg = asLeg(venue, label, p, at);
          if (!leg) {
            ambiguous.add(p.instrumentId.replace(/(?:-USDT-SWAP|USDT)$/, ''));
            issues.push(`${label} · ${p.instrumentId} 合约、单位或计价币不匹配`);
            continue;
          }
          const group = groups.get(leg.base) ?? [];
          group.push(leg);
          groups.set(leg.base, group);
        }
      }
    }
  }
  if (read.size !== Object.keys(scopes).length) return { holdings, issues: [...issues, '缺少交易所持仓响应，暂停配对。'] };
  if (incomplete) return { holdings, issues };
  for (const [base, legs] of groups) {
    const long = legs.find(l => l.position.side === 'long'), short = legs.find(l => l.position.side === 'short');
    if (ambiguous.has(base) || legs.length !== 2 || !long || !short || long.venue === short.venue || compare(long.quantity, short.quantity)
      || Math.abs(long.at - short.at) > 30_000) {
      issues.push(`${base} · ${legs.map(l => l.account).join(' / ')} 多空配对不唯一、数量不等或快照错位`);
      continue;
    }
    const a = long.position, b = short.position, cash = matchedCash(long, short, now);
    const u = amount(a.unrealizedPnl), v = amount(b.unrealizedPnl);
    holdings.push({
      base, quantity: long.quantity, longVenue: long.venue, shortVenue: short.venue,
      longSymbol: a.instrumentId, shortSymbol: b.instrumentId, longAccount: long.account, shortAccount: short.account,
      longEntry: amount(a.entryPrice), shortEntry: amount(b.entryPrice), floating: u !== null && v !== null ? u + v : null,
      liquidationDistance: closestLiquidation(a, b), cash,
      note: cash ? null : '本轮成交、资金费或双腿数量变化尚未核对，暂不合计实收。',
    });
  }
  return { holdings, issues };
}

type Market = FundingArbVenueMatrixRow;
type Book = Market & { bid: number; ask: number; bidAskAt: number; takerFeeBps: number };
function usable(leg: Market, base: string, now: number): leg is Book {
  return FUNDING_RULE_VENUES.some(v => v === leg.venue) && leg.quoteCurrency === 'USDT'
    && leg.contractSymbol === nativeVenueSymbol(leg.venue, base) && !verifiedEquityBase(leg.venue, leg.contractSymbol)
    && !leg.scaled && leg.marketStatus === 'open' && fresh(leg.bidAskAt, now, 60_000)
    && leg.bid !== null && leg.bid > 0 && leg.ask !== null && leg.ask >= leg.bid && Number.isFinite(leg.ask)
    && leg.takerFeeBps !== null && Number.isFinite(leg.takerFeeBps) && leg.takerFeeBps >= 0;
}

const mid = (book: Book) => (book.ask + book.bid) / 2;
const comparable = (a: Book, b: Book) => Math.abs(a.bidAskAt - b.bidAskAt) <= 5_000
  && mid(a) / mid(b) >= 0.5 && mid(a) / mid(b) <= 2;

function lastSettlement(leg: Book, now: number) {
  const { intervalHours: interval, nextFundingAt: next } = leg;
  if (!fresh(leg.fundingAt, now, 300_000) || !interval || interval <= 0 || interval > 168
    || !next || next <= now || !Number.isFinite(next)) return null;
  const last = next - interval * 3_600_000;
  return leg.fundingAt >= last && last <= now ? last : null;
}

function funding72(leg: Book, qty: number, now: number) {
  const { intervalHours: interval, nextFundingAt: next, rate } = leg;
  if (lastSettlement(leg, now) === null || !interval || !next
    || rate === null || !Number.isFinite(rate) || Math.abs(rate) > 1) return null;
  const count = Math.max(0, 1 + Math.floor((now + 72 * 3_600_000 - next) / (interval * 3_600_000)));
  return count * rate * mid(leg) * qty;
}

export interface HoldingComparison {
  exitCost: number | null;
  exitNet: number | null;
  holdExtra: number | null;
  replacement: { side: 'long' | 'short'; venue: FundingArbVenueId; cost: number; extra: number } | null;
  warning: string | null;
}

/** Same quantity and unchanged forward books in all scenarios. The old leg closes once in both
 * scenarios so its exit cost cancels. Only the new leg makes an additional round trip. */
export function compareHolding(h: Holding, detail: FundingArbDetailView | null, now: number, slippageBps: number): HoldingComparison {
  const result: HoldingComparison = { exitCost: null, exitNet: null, holdExtra: null, replacement: null, warning: null };
  if (!detail || detail.assetKey !== 'crypto:' + h.base || !fresh(detail.capturedAt, now, 60_000)
    || !Number.isFinite(slippageBps) || slippageBps < 0) return { ...result, warning: '行情尚未核实' };
  const books = detail.legs.filter((leg): leg is Book => usable(leg, h.base, now));
  const a = books.find(l => l.venue === h.longVenue && l.contractSymbol === h.longSymbol);
  const b = books.find(l => l.venue === h.shortVenue && l.contractSymbol === h.shortSymbol);
  if (!a || !b || !comparable(a, b)) return { ...result, warning: '合约、盘口、时效或手续费未核实' };
  const qty = Number(h.quantity);
  if (!Number.isFinite(qty) || qty <= 0) return { ...result, warning: '持仓数量无效' };
  const exitFees = qty * (a.bid * a.takerFeeBps + b.ask * b.takerFeeBps + (a.bid + b.ask) * slippageBps / 4) / 10_000;
  const lastLong = lastSettlement(a, now), lastShort = lastSettlement(b, now);
  const covered = h.cash && lastLong !== null && lastShort !== null && h.cash.at >= Math.max(lastLong, lastShort);
  if (h.longEntry && h.shortEntry && h.longEntry > 0 && h.shortEntry > 0) {
    const gross = qty * (a.bid - h.longEntry + h.shortEntry - b.ask);
    if (h.floating !== null) result.exitCost = h.floating - gross + exitFees;
    if (h.cash && covered) result.exitNet = gross + h.cash.realized + h.cash.funding + h.cash.fees - exitFees;
  }
  const x = funding72(a, qty, now), y = funding72(b, qty, now);
  if (x === null || y === null) return { ...result, warning: '双腿结算时刻或费率未核实' };
  result.holdExtra = y - x;
  if (result.holdExtra <= 0) result.warning = '续持 72 小时预计资金费非正，请核对退出条件';
  if (h.cash && !covered) result.warning = ['实收尚未覆盖最近结算，暂停估算平仓净利润', result.warning].filter(Boolean).join(' · ');
  for (const leg of books) {
    if (leg.venue === a.venue || leg.venue === b.venue || !comparable(a, leg) || !comparable(b, leg)) continue;
    const z = funding72(leg, qty, now);
    if (z === null) continue;
    const cost = qty * ((leg.ask - leg.bid) + (leg.bid + leg.ask) * (leg.takerFeeBps + slippageBps / 4) / 10_000);
    for (const side of ['long', 'short'] as const) {
      const extra = (side === 'long' ? x - z : z - y) - cost;
      if (extra > 0 && (!result.replacement || extra > result.replacement.extra)) result.replacement = { side, venue: leg.venue, cost, extra };
    }
  }
  return result;
}
