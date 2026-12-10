// Read-only per-position order evidence for closed cex-wick positions.
// Reads only local cex-wick.sqlite; never touches the engine, the exchanges, or any ledger column.
import { ContractError } from '../contracts.ts';
import { add, cmp, isZero, mul } from '../decimal.ts';
import type { WickStore } from './store.ts';
import type { CatchVenueId, WickHedgeRecord, WickMode, WickOrderRecord, WickPositionRecord } from './types.ts';

export type WickOrderLeg = 'catch' | 'binance';
export type WickDetailRole = 'catch' | 'unwind' | 'hedge';
export type WickAccountingProgress = 'complete' | 'partial' | 'pending' | 'unknown';
export type WickFeeSource = 'exchange' | 'estimated' | 'simulated' | 'not_recorded' | 'missing' | 'no_fill';

export const ORDER_DETAIL_MAX_LIMIT = 100;
export const ORDER_DETAIL_DEFAULT_LIMIT = 20;

export interface WickOrderDetailRow {
  leg: WickOrderLeg;
  venue: CatchVenueId | 'binance';
  role: WickDetailRole;
  clientOrderId: string;
  venueOrderId: string | null;
  side: 'buy' | 'sell';
  orderType: string | null;
  price: string | null;
  qty: string;
  tier: number | null;
  attempt: number | null;
  placedAt: number;
  reportAt: number | null;
  closedAt: number | null;
  status: string;
  terminal: boolean;
  needsStatusCheck: boolean;
  filledQty: string;
  avgPrice: string | null;
  filledNotional: string | null;
  accountedQty: string | null;
  accountedNotional: string | null;
  accounting: WickAccountingProgress;
  feeUsd: string | null;
  feeSource: WickFeeSource;
  error: string | null;
}

export interface WickLegRoleTotal {
  role: WickDetailRole;
  count: number;
  filledQty: string;
  accountedQty: string | null;
  filledNotional: string | null;
  missingNotionalCount: number;
  nonTerminalCount: number;
  unaccountedCount: number;
  positionField: 'catchQty' | 'catchClosedQty' | 'binanceQty' | 'binanceClosedQty';
  positionQty: string;
  comparedQty: string;
  matches: boolean;
}

export interface WickPositionOrdersView {
  position: WickPositionRecord;
  leg: WickOrderLeg;
  items: WickOrderDetailRow[];
  nextAfter: string | null;
  totals: WickLegRoleTotal[];
  gaps: string[];
}

const CURSOR = /^(\d{1,15})\.([A-Za-z0-9_-]{1,64})$/;
export const orderCursor = (at: number, id: string): string => `${at}.${id}`;

export function parseOrderDetailQuery(params: URLSearchParams): { leg: WickOrderLeg; after: { at: number; id: string } | null; limit: number; mode: WickMode | null } {
  const leg = params.get('leg');
  if (leg !== 'catch' && leg !== 'binance') throw new ContractError(400, 'invalid_leg', 'leg 须为 catch 或 binance');
  let after: { at: number; id: string } | null = null;
  const rawAfter = params.get('after');
  if (rawAfter !== null) {
    const match = CURSOR.exec(rawAfter);
    if (!match) throw new ContractError(400, 'invalid_cursor', '翻页位置无效');
    after = { at: Number(match[1]), id: match[2]! };
  }
  const rawLimit = params.get('limit');
  let limit = ORDER_DETAIL_DEFAULT_LIMIT;
  if (rawLimit !== null) {
    if (!/^\d{1,3}$/.test(rawLimit) || Number(rawLimit) < 1 || Number(rawLimit) > ORDER_DETAIL_MAX_LIMIT) {
      throw new ContractError(400, 'invalid_limit', `每页条数须为 1–${ORDER_DETAIL_MAX_LIMIT}`);
    }
    limit = Number(rawLimit);
  }
  const rawMode = params.get('mode');
  if (rawMode !== null && rawMode !== 'live' && rawMode !== 'shadow') throw new ContractError(400, 'invalid_mode', 'mode 须为 live 或 shadow');
  return { leg, after, limit, mode: rawMode };
}

const unavailable = () => new ContractError(404, 'position_unavailable', '该仓位记录不存在或已不可用，无法查看委托明细');

const CATCH_TERMINAL = new Set(['filled', 'canceled', 'expired', 'rejected']);
const HEDGE_TERMINAL = new Set(['filled', 'partial', 'canceled', 'rejected']);

const notionalOf = (filledQty: string, avgPrice: string | null): string | null =>
  isZero(filledQty) ? '0' : avgPrice ? mul(filledQty, avgPrice) : null;

function catchRow(o: WickOrderRecord, pos: WickPositionRecord): WickOrderDetailRow {
  const filledNotional = notionalOf(o.filledQty, o.avgPrice);
  const accountedNotional = o.accountedNotional ?? (isZero(o.accountedQty) ? '0' : null);
  let accounting: WickAccountingProgress;
  if (isZero(o.filledQty) && isZero(o.accountedQty)) accounting = 'complete';
  else if (filledNotional === null || accountedNotional === null) accounting = 'unknown';
  else if (cmp(o.accountedQty, o.filledQty) === 0 && cmp(accountedNotional, filledNotional) === 0) accounting = 'complete';
  else accounting = isZero(o.accountedQty) ? 'pending' : 'partial';

  let feeUsd = o.feeUsd ?? null;
  let feeSource: WickFeeSource;
  if (isZero(o.filledQty)) {
    feeSource = 'no_fill';
  } else if (feeUsd !== null && feeUsd !== undefined) {
    feeSource = o.mode === 'shadow' ? 'simulated' : 'exchange';
  } else if (filledNotional !== null) {
    const rate = o.role === 'catch' || o.orderType === 'GTX'
      ? pos.catchMakerFeeRate
      : pos.catchTakerFeeRate;
    if (rate !== null) {
      feeUsd = Number(mul(filledNotional, rate)).toFixed(4);
      feeSource = o.mode === 'shadow' ? 'simulated' : 'estimated';
    } else {
      feeSource = 'not_recorded';
    }
  } else {
    feeSource = 'not_recorded';
  }

  return {
    leg: 'catch',
    venue: o.venue,
    role: o.role,
    clientOrderId: o.clientOrderId,
    venueOrderId: o.exchangeOrderId,
    side: o.side,
    orderType: o.orderType ?? null,
    price: o.price,
    qty: o.qty,
    tier: o.tier,
    attempt: null,
    placedAt: o.createdAt,
    reportAt: o.reportAt ?? o.statusAt ?? null,
    closedAt: o.closedAt,
    status: o.status,
    terminal: o.closedAt !== null && CATCH_TERMINAL.has(o.status) && !o.needsStatusCheck,
    needsStatusCheck: o.needsStatusCheck === true,
    filledQty: o.filledQty,
    avgPrice: o.avgPrice,
    filledNotional,
    accountedQty: o.accountedQty,
    accountedNotional,
    accounting,
    feeUsd,
    feeSource,
    error: null,
  };
}

function hedgeRow(h: WickHedgeRecord): WickOrderDetailRow {
  const filledNotional = notionalOf(h.filledQty, h.avgPrice);
  const accountedNotional = h.accountedNotional ?? null;
  let accounting: WickAccountingProgress;
  if (filledNotional === null || accountedNotional === null) accounting = isZero(h.filledQty) && accountedNotional === null ? 'complete' : 'unknown';
  else if (cmp(accountedNotional, filledNotional) === 0) accounting = 'complete';
  else accounting = isZero(accountedNotional) ? 'pending' : 'partial';
  const feeSource: WickFeeSource = h.feeUsd !== null ? (h.mode === 'shadow' ? 'simulated' : 'estimated') : isZero(h.filledQty) ? 'no_fill' : 'missing';
  return {
    leg: 'binance',
    venue: 'binance',
    role: h.role,
    clientOrderId: h.clientOrderId,
    venueOrderId: h.remoteId,
    side: h.side,
    orderType: h.orderType,
    price: h.limitPrice,
    qty: h.qty,
    tier: null,
    attempt: h.attempt,
    placedAt: h.sentAt,
    reportAt: h.ackAt,
    closedAt: null,
    status: h.status,
    terminal: HEDGE_TERMINAL.has(h.status),
    needsStatusCheck: false,
    filledQty: h.filledQty,
    avgPrice: h.avgPrice,
    filledNotional,
    accountedQty: null,
    accountedNotional,
    accounting,
    feeUsd: h.feeUsd,
    feeSource,
    error: h.error,
  };
}

const POSITION_FIELD: Record<WickOrderLeg, Partial<Record<WickDetailRole, WickLegRoleTotal['positionField']>>> = {
  catch: { catch: 'catchQty', unwind: 'catchClosedQty' },
  binance: { hedge: 'binanceQty', unwind: 'binanceClosedQty' },
};

function roleTotals(leg: WickOrderLeg, rows: WickOrderDetailRow[], position: WickPositionRecord): WickLegRoleTotal[] {
  const roles: WickDetailRole[] = leg === 'catch' ? ['catch', 'unwind'] : ['hedge', 'unwind'];
  return roles.map(role => {
    const own = rows.filter(r => r.role === role);
    const filledQty = own.length ? add(...own.map(r => r.filledQty)) : '0';
    const accountedQty = leg === 'catch' ? (own.length ? add(...own.map(r => r.accountedQty!)) : '0') : null;
    const missingNotionalCount = own.filter(r => r.filledNotional === null).length;
    const filledNotional = missingNotionalCount ? null : own.length ? add(...own.map(r => r.filledNotional!)) : '0';
    const positionField = POSITION_FIELD[leg][role]!;
    const positionQty = position[positionField];
    const comparedQty = accountedQty ?? filledQty;
    return {
      role,
      count: own.length,
      filledQty,
      accountedQty,
      filledNotional,
      missingNotionalCount,
      nonTerminalCount: own.filter(r => !r.terminal).length,
      unaccountedCount: own.filter(r => r.accounting !== 'complete').length,
      positionField,
      positionQty,
      comparedQty,
      matches: cmp(comparedQty, positionQty) === 0,
    };
  });
}

const ROLE_TEXT: Record<WickOrderLeg, Partial<Record<WickDetailRole, string>>> = {
  catch: { catch: '接针', unwind: '回归平仓' },
  binance: { hedge: '对冲', unwind: '平仓对冲' },
};

function legGaps(leg: WickOrderLeg, venue: CatchVenueId, totals: WickLegRoleTotal[], rows: WickOrderDetailRow[]): string[] {
  const gaps: string[] = [];
  const legLabel = leg === 'catch' ? (venue === 'gate' ? 'Gate' : 'Bitget') : 'Binance';
  for (const t of totals) {
    const label = `${legLabel} ${ROLE_TEXT[leg][t.role] ?? t.role}`;
    if (!t.matches) gaps.push(`${label}委托合计 ${t.comparedQty} 与仓位汇总 ${t.positionQty} 不一致`);
    if (t.missingNotionalCount) gaps.push(`${label}有 ${t.missingNotionalCount} 笔已成交委托缺成交均价证据`);
    if (t.nonTerminalCount) gaps.push(`${label}有 ${t.nonTerminalCount} 笔委托未确认终态`);
    if (t.unaccountedCount) gaps.push(`${label}有 ${t.unaccountedCount} 笔委托记账未完成或缺证`);
  }
  const missingFee = rows.filter(r => r.feeSource === 'missing').length;
  if (missingFee) gaps.push(`${missingFee} 笔已成交 Binance 委托缺费用证据`);
  return gaps;
}

export function positionOrdersView(
  store: WickStore,
  positionId: string,
  query: { leg: WickOrderLeg; after: { at: number; id: string } | null; limit: number; mode: WickMode | null },
): WickPositionOrdersView {
  const position = store.getPosition(positionId);
  if (!position || (query.mode !== null && position.mode !== query.mode)) throw unavailable();
  if (position.status !== 'closed') throw new ContractError(409, 'position_open', '该仓位尚未结束，请在运行总览查看在途仓位');
  const mode = position.mode;
  const limit = Math.min(Math.max(1, Math.trunc(query.limit)), ORDER_DETAIL_MAX_LIMIT);
  let items: WickOrderDetailRow[];
  let hasMore: boolean;
  let all: WickOrderDetailRow[];
  if (query.leg === 'catch') {
    const page = store.pageOrdersForPosition(positionId, mode, query.after, limit);
    items = page.items.map(o => catchRow(o, position));
    hasMore = page.hasMore;
    all = store.listOrdersForPosition(positionId).filter(o => o.mode === mode).map(o => catchRow(o, position));
  } else {
    const page = store.pageHedgesForPosition(positionId, mode, query.after, limit);
    items = page.items.map(hedgeRow);
    hasMore = page.hasMore;
    all = store.listHedgesForPosition(positionId).filter(h => h.mode === mode).map(hedgeRow);
  }
  const last = items.at(-1);
  const totals = roleTotals(query.leg, all, position);
  return {
    position,
    leg: query.leg,
    items,
    nextAfter: hasMore && last ? orderCursor(last.placedAt, last.clientOrderId) : null,
    totals,
    gaps: legGaps(query.leg, position.venue, totals, all),
  };
}
