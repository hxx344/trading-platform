// Real Variational Omni connector for native cross-exchange spreads: uses the shared Web session
// (vr-token + vr-ll-token via scripts/variational-request.py). Execution strictly uses authenticated
// /api/quotes/indicative and POST /api/orders/new/market (never public 30-60s metadata/stats).
import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { anySignal } from '../any-signal.mjs';
import {
  VarTerminalConflict, VenueError, type AccountBalanceSnapshot, type CallOptions, type ConnectorCapabilities, type NativePositionRow, type NativePositionsOptions, type NativePositionsSnapshot, type OrderLookupOptions, type OrderReport,
  type OrderRequest, type OrderStatus, type PlaceOptions, type QuoteOptions, type VenueConnector,
} from '../connector.ts';
import { VAR_ORDER_ID_FIELDS, parseVarOrderIdentity, sameVarOrder, type VarOrderIdentity, type VarOrderIdField, type AccountBinding, type AccountSnapshot, type Instrument, type OpenOrder, type Position, type Quote } from '../contracts.ts';
import { cmp, isMultiple, isZero, mul, sub, units } from '../decimal.ts';
import type { VariationalSession, VariationalTradingCredentials } from '../monitor/variational-session.ts';
import { isDedicatedCommodityBase, isDynamicNativeSymbol, knownEquityTickerOf, nativeBaseOf } from './native-symbols.ts';
import {
  VARIATIONAL_ADDRESS_PATTERN, VARIATIONAL_USER_AGENT, isVariationalSlippageRejection, requestVariational, requestVariationalWrite, type VariationalError, type VariationalFetcher,
} from '../vendor/variational-market.mjs';
import { VAR_STATS_V2_URL, parseVarStats } from '../vendor/variational-stats.ts';
import { exchange, type FetchLike } from './http.ts';
import { ShapeError, amount, cashAmount, checkedOrderId, describe, list, optionalCash, optionalMillis, optionalPositiveCash, optionalPrice, record } from './values.ts';

export interface VariationalStatsEntry {
  symbol: string;
  contractType: string;
  category: string;
  fundingIntervalS: number | null;
  markPrice?: number;
  confirmedRwaKind?: 'equity' | 'etf' | null;
}

export interface VariationalConnectorOptions {
  session: VariationalSession;
  fetcher: VariationalFetcher;
  /** Optional shared lookup from Var Screener cache to avoid redundant metadata/stats fetches. */
  statsLookup?: (base: string) => VariationalStatsEntry | null;
  /** Fetch implementation only used as fallback for public metadata/stats when statsLookup misses. */
  statsFetch?: FetchLike;
  now?: () => number;
  timeoutMs?: number;
  ruleTtlMs?: number;
}

const STATS_CACHE_TTL_MS = 60_000;
const QUOTE_FRESH_MAX_AGE_MS = 30_000;
const FUTURE_TOLERANCE_MS = 2_000;
const DEFAULT_MAX_MARKET_QTY = '1000000';
const DEFAULT_QTY_STEP = '0.0001';
const VARIATIONAL_TICK_SIZE = '0.00000001';
const HEDGE_SLIPPAGE = 0.01;
const MIN_LEAD_SLIPPAGE = 0.0001;
const MAX_LEAD_SLIPPAGE = 0.01;
const MAX_BOUNDED_CACHE = 256;
const ORDER_PAGE_SIZE = 100;
const HISTORY_PAGE_CONCURRENCY = 4;
const HISTORY_TIMEOUT_MS = 120_000;
const TERMINAL_RECHECK_PAGES = 64;
const MAX_ACTIVE_ORDERS = 5_000;

const OIL_COMMODITY_BASES = new Set(['BZ', 'CL']);
const isOilCommodityBase = (base: string): boolean => OIL_COMMODITY_BASES.has(base);
type VarAssetClass = 'crypto' | 'equity' | 'commodity';
type VarCryptoInstrument = {
  underlying: string;
  instrument_type: 'perpetual_future';
  settlement_asset: 'USDC';
  funding_interval_s: 3600;
};
type VarRwaInstrument = {
  underlying: string;
  instrument_type: 'perpetual_rwa_future';
  settlement_asset: 'USDC';
  kind: 'equity' | 'etf';
};
type VarCommodityInstrument = {
  underlying: string;
  instrument_type: 'perpetual_rwa_future';
  settlement_asset: 'USDC';
  kind: 'commodity';
};
type VarIndicativeInstrument = VarCryptoInstrument | VarRwaInstrument | VarCommodityInstrument;
type ExpectedOrderInstrumentType = 'perpetual_future' | 'perpetual_rwa_future' | 'any-tradable';

function setBounded<K, V>(map: Map<K, V>, key: K, value: V, limit = MAX_BOUNDED_CACHE): void {
  if (map.has(key)) map.delete(key);
  map.set(key, value);
  while (map.size > limit) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) break;
    map.delete(oldest);
  }
}

/** Distinguishes explicit contract-qualification rejections from transient stats/parse failures (L084). */
class StatsRejectionError extends ShapeError {}
class MissingOrderFill extends ShapeError {}
class MissingOrderPrice extends ShapeError {}

const TERMINAL_STATUS: Record<string, OrderStatus> = {
  cleared: 'filled',
  filled: 'filled',
  settled: 'filled',
  canceled: 'canceled',
  cancelled: 'canceled',
  expired: 'expired',
  rejected: 'rejected',
  failed: 'rejected',
};
const WORKING_STATUS: Record<string, OrderStatus> = {
  pending: 'new',
  open: 'new',
  new: 'new',
  submitted: 'new',
  partially_filled: 'partially-filled',
  'partially-filled': 'partially-filled',
};

function positionRows(payload: unknown): unknown[] {
  if (Array.isArray(payload)) return payload;
  const envelope = record(payload, 'Variational 持仓');
  const rows = list(envelope.positions, 'Variational 持仓');
  for (const page of [envelope, ...(envelope.pagination == null ? [] : [record(envelope.pagination, 'Variational 持仓分页')])]) {
    if ((Object.hasOwn(page, 'total') && page.total !== rows.length) || (Object.hasOwn(page, 'offset') && page.offset !== 0)
      || (Object.hasOwn(page, 'has_more') && page.has_more !== false) || page.next_offset != null || page.next_cursor != null || page.next_page != null || page.next != null
      || (Object.hasOwn(page, 'total_pages') && page.total_pages !== 1 && !(rows.length === 0 && page.total_pages === 0))) {
      throw new ShapeError('Variational 持仓列表尚有后页或分页信息不一致');
    }
  }
  return rows;
}

function orderRows(payload: unknown): unknown[] {
  if (Array.isArray(payload)) return payload;
  const envelope = record(payload, 'Variational 委托列表');
  if (envelope.result != null && envelope.orders != null && !isDeepStrictEqual(envelope.result, envelope.orders)) {
    throw new ShapeError('Variational 委托列表字段不一致');
  }
  return list(envelope.result ?? envelope.orders, 'Variational 委托列表');
}

function orderIdentity(row: Record<string, unknown>): VarOrderIdentity {
  const keys = VAR_ORDER_ID_FIELDS.filter(key => row[key] != null && row[key] !== '');
  if (!keys.length) throw new ShapeError('Variational 委托记录缺少编号');
  const identity: VarOrderIdentity = { source: keys[0] };
  for (const key of keys) identity[key] = checkedOrderId(row[key]);
  return identity;
}

type HistoryOrder = Record<string, unknown>;
type VarOrderReport = OrderReport & { varOrderIdentity: VarOrderIdentity };
type HistoryPage = { rows: HistoryOrder[]; more: boolean; error?: unknown };
type ReadOrderPages = (filter: Record<string, string>, beforeRequest?: () => void) => AsyncIterable<HistoryPage>;
type ParseHistoryOrder = (row: HistoryOrder, identity: VarOrderIdentity) => VarOrderReport;

function matchesRawId(value: unknown, target: string | undefined): boolean {
  return target !== undefined && (value === target || (typeof value === 'number' && String(value) === target));
}

function knownOrderOnPage(rows: HistoryOrder[], known: VarOrderIdentity, parse: ParseHistoryOrder, source: string) {
  let found: VarOrderReport | undefined, invalidReport: ShapeError | undefined, damaged: ShapeError | undefined;
  let workingWithoutFill = false;
  for (const row of rows) {
    if (!VAR_ORDER_ID_FIELDS.some(key => row[key] != null && row[key] !== '')) continue;
    const matches = VAR_ORDER_ID_FIELDS.some(key => matchesRawId(row[key], known[key]));
    let ids: VarOrderIdentity;
    try { ids = orderIdentity(row); }
    catch (error) {
      if (matches || !(error instanceof ShapeError)) throw error;
      damaged = error;
      continue;
    }
    if (!matches) continue;
    if (invalidReport || !sameVarOrder(known, ids)) throw new ShapeError('Variational 原号重复或同域编号冲突');
    let next: VarOrderReport;
    try { next = parse(row, { ...known, ...ids, source: known.source }); }
    catch (error) {
      if (!(error instanceof ShapeError) || found) throw error;
      invalidReport = error;
      workingWithoutFill = error instanceof MissingOrderFill && typeof row.status === 'string' && Object.hasOwn(WORKING_STATUS, row.status.toLowerCase());
      continue;
    }
    if (found) {
      if (found.terminal && next.terminal) compareTerminals(found, source, next, source);
      throw new ShapeError('Variational 原号重复或同域编号冲突');
    }
    found = next;
  }
  return { found, invalidReport, workingWithoutFill, damaged };
}

function compareTerminals(first: VarOrderReport, firstSource: string, next: VarOrderReport, source: string): void {
  if (!sameVarOrder(first.varOrderIdentity, next.varOrderIdentity)) throw new ShapeError('Variational 原号别名冲突');
  if (first.status === next.status && first.filledQuantity === next.filledQuantity && first.averagePrice === next.averagePrice) return;
  const highest = cmp(first.filledQuantity, next.filledQuantity) >= 0 ? first.filledQuantity : next.filledQuantity;
  throw new VarTerminalConflict({ ...first.varOrderIdentity, ...next.varOrderIdentity }, highest,
    `${firstSource} ${first.status} ${first.filledQuantity}@${first.averagePrice}，${source} ${next.status} ${next.filledQuantity}@${next.averagePrice}`);
}

async function lookupKnownOrder(known: VarOrderIdentity, filters: Record<string, string>[], read: ReadOrderPages, parse: ParseHistoryOrder,
  persistedFill?: OrderLookupOptions['varPersistedFill'], disputed?: string) {
  let lowerBound: VarOrderReport | undefined, increasedTerminal: VarOrderReport | undefined, increaseSource = '', incomplete: unknown, unfinished: unknown;
  let terminal: VarOrderReport | undefined, firstSource = '', remainingPages = TERMINAL_RECHECK_PAGES;
  let observedTerminal: VarOrderReport | undefined, observedSource = '';
  let regressedTerminal: VarOrderReport | undefined, regressedSource = '';
  const sources = new Set<string>();
  const beforeRequest = () => {
    if ((terminal || disputed !== undefined) && remainingPages-- <= 0) throw new ShapeError('Variational 原单终态复核已达单轮分页上限');
  };
  for (const filter of filters) {
    const source = Object.keys(filter)[0];
    const verifyingSymbol = source === 'underlying' && (terminal !== undefined || disputed !== undefined);
    let moreCandidates = false;
    for await (const page of read(verifyingSymbol ? { ...filter, order: 'desc' } : filter, beforeRequest)) {
      if (page.error) {
        unfinished = page.error;
        incomplete = page.error;
        break;
      }
      const { found, invalidReport, workingWithoutFill, damaged } = knownOrderOnPage(page.rows, known, parse, source);
      if (invalidReport) {
        if (terminal && workingWithoutFill) {
          if (page.more) continue;
          break;
        }
        if (lowerBound && !terminal && !unfinished && !regressedTerminal && disputed === undefined) return lowerBound;
        throw invalidReport;
      }
      if (damaged) {
        incomplete = damaged;
        if (moreCandidates || disputed !== undefined || (page.more && (terminal || found?.terminal))) unfinished = damaged;
      }
      if (found) {
        known = { ...known, ...found.varOrderIdentity, source: known.source };
        if (found.terminal) {
          // 只要本单自身通过校验且为终态，无论同页是否存在无关坏行均记录并执行 compareTerminals（P0-2/L093/L212）。
          if (observedTerminal) compareTerminals(observedTerminal, observedSource, found, source);
          if (increasedTerminal) compareTerminals(increasedTerminal, increaseSource, found, source);
          if (terminal) compareTerminals(terminal, firstSource, found, source);
          if (regressedTerminal) compareTerminals(regressedTerminal, regressedSource, found, source);
          if (!observedTerminal) {
            observedTerminal = found;
            observedSource = source;
          }
        }
        const previous = lowerBound ?? persistedFill;
        if (previous) {
          const difference = cmp(found.filledQuantity, previous.filledQuantity);
          if (difference < 0 || (difference === 0 && found.averagePrice !== previous.averagePrice)) {
            const conflict = new ShapeError('Variational 原号累计成交回退或同量均价冲突');
            incomplete = conflict;
            if (found.terminal && !regressedTerminal) {
              regressedTerminal = found;
              regressedSource = source;
            }
            if (found.terminal || terminal || increasedTerminal || observedTerminal || disputed !== undefined) unfinished = conflict;
            if (page.more) continue;
            break;
          }
        }
        if (!damaged && found.terminal) {
          const partial = !isZero(found.filledQuantity) && cmp(found.filledQuantity, found.quantity) < 0;
          if (!terminal && disputed === undefined && !partial && (!persistedFill || isZero(persistedFill.filledQuantity)) && (filter.underlying || !page.more)) return found;
          if (terminal) compareTerminals(terminal, firstSource, found, source);
          else { terminal = found; firstSource = source; }
          sources.add(source);
          for (const key of ['rfq_id', 'order_id'] as const) {
            if (known[key] && !filters.some(other => other[key] === known[key])) filters.push({ [key]: known[key]! });
          }
          moreCandidates = page.more;
          if (moreCandidates) continue;
          break;
        }
        if (observedTerminal && cmp(found.filledQuantity, observedTerminal.filledQuantity) > 0) compareTerminals(observedTerminal, observedSource, found, source);
        if (terminal && cmp(found.filledQuantity, terminal.filledQuantity) > 0) compareTerminals(terminal, firstSource, found, source);
        if (increasedTerminal && cmp(found.filledQuantity, increasedTerminal.filledQuantity) > 0) compareTerminals(increasedTerminal, increaseSource, found, source);
        if (!damaged && !terminal && disputed === undefined) return found;
        if (damaged && !isZero(found.filledQuantity) && !terminal && disputed === undefined) {
          lowerBound = { ...found, status: 'fill-observed', terminal: false };
          // Commit newly proven exposure before another network read can time out.
          if (persistedFill && cmp(lowerBound.filledQuantity, persistedFill.filledQuantity) > 0) {
            if (isZero(persistedFill.filledQuantity) || !found.terminal) return lowerBound;
            increasedTerminal = found;
            increaseSource = source;
          }
        }
      }
      if (damaged || (moreCandidates && !page.more)) break;
    }
  }
  if (unfinished && (terminal || disputed !== undefined)) {
    if (lowerBound && !increasedTerminal && !regressedTerminal && disputed === undefined) return lowerBound;
    throw unfinished;
  }
  if (disputed !== undefined && (!terminal || sources.size < 2 || cmp(terminal.filledQuantity, disputed) < 0)) {
    throw new ShapeError('Variational 原单终态争议尚缺独立、足量的一致回报');
  }
  if (terminal) return { ...terminal, varOrderIdentity: known };
  if (lowerBound && !unfinished && !regressedTerminal) return lowerBound;
  if (unfinished) throw unfinished;
  if (incomplete) throw incomplete;
  return null;
}

/** Both locations describe the same filtered list. Their counts, end flags and offsets must agree. */
function orderPage(payload: unknown, offset: number, limit: number) {
  const rows = orderRows(payload).map(item => record(item, 'Variational 委托记录'));
  if (rows.length > limit) throw new ShapeError('Variational 委托列表超过请求页大小');
  const end = offset + rows.length;
  let total: number | undefined, more: boolean | undefined;
  const invalid = (): never => { throw new ShapeError('Variational 委托分页信息无效或不一致'); };
  const expectMore = (value: boolean) => {
    if (more !== undefined && more !== value) invalid();
    more = value;
  };
  const expectTotal = (count: unknown) => {
    if (typeof count !== 'number' || !Number.isSafeInteger(count) || count < 0 || (rows.length && count < end) || (total !== undefined && count !== total)) return invalid();
    total = count;
    expectMore(count > end);
  };
  // Omni web pagination reports `object_count` and `next_page: { limit, offset } | null`; integers may arrive as text.
  const venueInteger = (value: unknown) => typeof value === 'string' && /^\d{1,15}$/.test(value) ? Number(value) : value;
  if (!Array.isArray(payload)) {
    const envelope = record(payload, 'Variational 委托列表');
    const metadata = envelope.pagination == null ? [envelope] : [envelope, record(envelope.pagination, 'Variational 委托分页')];
    for (const page of metadata) {
      if (Object.hasOwn(page, 'total')) expectTotal(page.total);
      if (Object.hasOwn(page, 'object_count')) expectTotal(venueInteger(page.object_count));
      if (Object.hasOwn(page, 'next_page')) {
        const next = page.next_page;
        if (next === null) expectMore(false);
        else {
          if (typeof next !== 'object' || Array.isArray(next) || venueInteger((next as Record<string, unknown>).offset) !== end || end <= offset) return invalid();
          expectMore(true);
        }
      }
      if (Object.hasOwn(page, 'has_more')) {
        if (typeof page.has_more !== 'boolean') return invalid();
        expectMore(page.has_more);
      }
      if (Object.hasOwn(page, 'next_offset')) {
        if (page.next_offset !== null && (page.next_offset !== end || end <= offset)) return invalid();
        expectMore(page.next_offset !== null);
      }
      if (Object.hasOwn(page, 'offset') && page.offset !== offset) return invalid();
      if (page.next_cursor != null || page.next != null) return invalid();
    }
  }
  if (more === true && !rows.length) return invalid();
  return { rows, total, complete: more === false || !rows.length, expectedCount: total ?? (more ? end + 1 : end) };
}

function positionIdentity(inst: Record<string, unknown>, wanted?: (base: string) => boolean) {
  const base = typeof inst.underlying === 'string' ? inst.underlying.trim().toUpperCase() : '';
  if (!wanted && (base === 'USDT' || isDedicatedCommodityBase(base))) return null;
  const types = wanted ? ['perpetual_future', 'perpetual_rwa_future'] : ['perpetual_future', 'perpetual_rwa_future', 'perpetual_cfd', 'swap'];
  if (typeof inst.instrument_type === 'string' && inst.instrument_type.trim() && !types.includes(inst.instrument_type)) return null;
  if (typeof inst.settlement_asset === 'string' && inst.settlement_asset.trim() && inst.settlement_asset !== 'USDC') return null;
  if (base && wanted && !wanted(base)) return null;
  if (!base || inst.settlement_asset !== 'USDC' || typeof inst.instrument_type !== 'string' || !inst.instrument_type.trim()) {
    throw new ShapeError('Variational 持仓缺少标的、结算币或合约类型');
  }
  return { base, instrumentType: inst.instrument_type };
}

function decimalFromUnknown(value: unknown, name: string, sign: 'positive' | 'nonnegative' | 'any' = 'positive'): string {
  const text = typeof value === 'number' && Number.isFinite(value) ? String(value) : value;
  return amount(cashAmount(text, name), name, sign);
}

function reportedOrderAmount(row: Record<string, unknown>, keys: string[], name: string, sign: 'positive' | 'nonnegative'): string | undefined {
  let value: string | undefined;
  for (const key of keys) {
    if (!Object.hasOwn(row, key) || row[key] === undefined) continue;
    const next = decimalFromUnknown(row[key], name, sign);
    if (value !== undefined && next !== value) throw new ShapeError(`Variational ${name}字段不一致`);
    value = next;
  }
  return value;
}

function timestampMs(value: unknown, name: string): number {
  if (typeof value === 'number' && Number.isSafeInteger(value) && value > 0) return value;
  if (typeof value === 'string' && /(?:Z|[+-]\d{2}:\d{2})$/i.test(value)) {
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed) && parsed > 0) return parsed;
  }
  throw new ShapeError(`${name}无效`);
}

/** Used to exclude other orders. Accept explicit milliseconds or a calendar-valid, zoned venue timestamp. */
function legacyCreatedAt(value: unknown): number {
  if (typeof value === 'number' && /^\d{13}$/.test(String(value))) return value;
  const date = typeof value === 'string' && /^(\d{4}-\d{2}-\d{2})T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/i.exec(value)?.[1];
  if (date) {
    const midnight = Date.parse(date + 'T00:00:00Z');
    if (Number.isFinite(midnight) && new Date(midnight).toISOString().startsWith(date + 'T')) return timestampMs(value, '旧委托原始创建时间');
  }
  throw new ShapeError('Variational 旧委托原始创建时间或单位无法核对');
}

/** Waits for an in-flight stats read started by another caller, bounded by this caller's abort signal. */
function untilStatsAborted<T>(flight: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const stop = (): void => reject(new VenueError('read-failed', 'Variational 合约目录读取已取消'));
    if (signal.aborted) return stop();
    signal.addEventListener('abort', stop, { once: true });
    flight.then(resolve, reject).finally(() => signal.removeEventListener('abort', stop));
  });
}

/** Variational crypto perpetual contract identity uses fixed `funding_interval_s: 3600` (`P-<SYMBOL>-USDC-3600`), independent of actual funding settlement cadence (1h/4h/8h). */
function cryptoInstrument(base: string): VarCryptoInstrument {
  return {
    underlying: base,
    instrument_type: 'perpetual_future',
    settlement_asset: 'USDC',
    funding_interval_s: 3600,
  };
}

/** Only absence has the legacy meaning. Explicit null, blank and malformed kinds cannot attest to a class. */
function reportedKind(value: unknown): string | null {
  if (value === undefined) return '';
  return typeof value === 'string' && /^[a-z][a-z0-9_-]*$/i.test(value) ? value.toLowerCase() : null;
}

function knownKind(value: unknown, subject: string) {
  const kind = reportedKind(value);
  if (kind === '' || kind === 'crypto' || kind === 'equity' || kind === 'etf' || kind === 'commodity' || kind === 'index') return kind;
  throw new ShapeError(`Variational ${subject}合约类别无效`);
}

function rwaInstrument(base: string, kind: 'equity' | 'etf'): VarRwaInstrument {
  return {
    underlying: base,
    instrument_type: 'perpetual_rwa_future',
    settlement_asset: 'USDC',
    kind,
  };
}

function commodityInstrument(base: string): VarCommodityInstrument {
  return {
    underlying: base,
    instrument_type: 'perpetual_rwa_future',
    settlement_asset: 'USDC',
    kind: 'commodity',
  };
}

/** Extracts dynamic 1:1 native base only (used by portfolio nativePositions, which excludes BZ/CL/XAU). */
function nativeVariationalBase(symbol: string): string | null {
  if (!isDynamicNativeSymbol(symbol)) return null;
  const base = nativeBaseOf(symbol);
  return base !== null && base.length <= 16 ? base : null;
}

/** Extracts Variational underlying base for native pairs plus crude oil four-leg contracts (BZUSDT / CLUSDT). */
function variationalBase(symbol: string): string | null {
  if (symbol === 'BZUSDT' || symbol === 'CLUSDT') return symbol.slice(0, -4);
  return nativeVariationalBase(symbol);
}

function parseQtyLimits(rawQuote: Record<string, unknown>): { minQuantity: string; maxQuantity: string; quantityStep: string } {
  const limits = rawQuote.qty_limits;
  if (!limits || typeof limits !== 'object' || Array.isArray(limits)) {
    return { minQuantity: DEFAULT_QTY_STEP, maxQuantity: DEFAULT_MAX_MARKET_QTY, quantityStep: DEFAULT_QTY_STEP };
  }
  const obj = limits as Record<string, unknown>;
  const sides = [obj.bid, obj.ask].filter((item): item is Record<string, unknown> => !!item && typeof item === 'object' && !Array.isArray(item));
  if (sides.length === 0) {
    return { minQuantity: DEFAULT_QTY_STEP, maxQuantity: DEFAULT_MAX_MARKET_QTY, quantityStep: DEFAULT_QTY_STEP };
  }
  let minQty: string | null = null;
  let maxQty: string | null = null;
  let step: string | null = null;
  for (const side of sides) {
    if (side.min_qty !== undefined && side.min_qty !== null) {
      const candidate = decimalFromUnknown(side.min_qty, '最小下单量');
      minQty = minQty === null || cmp(candidate, minQty) > 0 ? candidate : minQty;
    }
    if (side.max_qty !== undefined && side.max_qty !== null) {
      const candidate = decimalFromUnknown(side.max_qty, '最大下单量');
      maxQty = maxQty === null || cmp(candidate, maxQty) < 0 ? candidate : maxQty;
    }
    if (side.min_qty_tick !== undefined && side.min_qty_tick !== null) {
      const candidate = decimalFromUnknown(side.min_qty_tick, '数量步长');
      step = step === null || cmp(candidate, step) > 0 ? candidate : step;
    }
  }
  const quantityStep = step ?? DEFAULT_QTY_STEP;
  const minQuantity = minQty ?? quantityStep;
  const maxQuantity = maxQty ?? DEFAULT_MAX_MARKET_QTY;
  if (cmp(minQuantity, maxQuantity) > 0) throw new ShapeError('Variational 数量上下限规则不一致');
  return { minQuantity, maxQuantity, quantityStep };
}

export function variationalProbeQty(markPrice?: number): string {
  if (markPrice === undefined || !Number.isFinite(markPrice) || markPrice <= 0) return '1';
  if (markPrice >= 5000) return '0.01';
  if (markPrice >= 500) return '0.1';
  if (markPrice >= 50) return '1';
  if (markPrice >= 5) return '10';
  if (markPrice >= 0.5) return '100';
  if (markPrice >= 0.05) return '1000';
  if (markPrice >= 0.005) return '10000';
  return '100000';
}

function slipHeadroom(side: 'buy' | 'sell', bid: string, ask: string, limitPrice: string | null): number | null {
  if (limitPrice === null) return HEDGE_SLIPPAGE;
  const refStr = side === 'buy' ? ask : bid;
  try {
    const diff = side === 'buy' ? sub(limitPrice, refStr) : sub(refStr, limitPrice);
    if (cmp(diff, '0') <= 0) return null;
    const refUnits = units(refStr);
    if (refUnits <= 0n) return null;
    const ppm = (units(diff) * 1_000_000n) / refUnits;
    const minPpm = BigInt(Math.round(MIN_LEAD_SLIPPAGE * 1_000_000));
    const maxPpm = BigInt(Math.round(MAX_LEAD_SLIPPAGE * 1_000_000));
    if (ppm < minPpm) return null;
    const capped = ppm > maxPpm ? maxPpm : ppm;
    return Number(capped) / 1_000_000;
  } catch {
    return null;
  }
}

export function createVariationalConnector(options: VariationalConnectorOptions): VenueConnector {
  const { session, fetcher, statsLookup } = options;
  const statsFetch = options.statsFetch ?? ((url, init) => fetch(url, init));
  const now = options.now ?? Date.now;
  const timeoutMs = options.timeoutMs ?? 12_000;
  const ruleTtlMs = options.ruleTtlMs ?? 30_000;

  const rules = new Map<string, { instrument: Instrument; expiresAt: number }>();
  const rwaKindCache = new Map<string, 'equity' | 'etf'>();
  const resolvedSpecs = new Map<string, { assetClass: VarAssetClass; instrument: VarIndicativeInstrument }>();
  const accountReads = new Map<string, { pending: number; completed: number }>();
  let accountSequence = 0;
  let statsCache: { entries: Map<string, VariationalStatsEntry>; expiresAt: number } | null = null;
  let statsFlight: { read: Promise<Map<string, VariationalStatsEntry>>; owner: AbortSignal } | null = null;

  const capabilities: ConnectorCapabilities = {
    transport: 'live',
    clientOrderId: false,
    queryByClientOrderId: false,
    cancelByClientOrderId: false,
    maxClientOrderIdLength: 0,
    requestValidityMs: 15_000,
    cancelable: false,
  };

  function handleRequestError(error: unknown, creds: VariationalTradingCredentials, mutation: boolean, verb: string, callerSignal?: AbortSignal): never {
    const err = error as Partial<VariationalError>;
    if (err?.orderRejected) {
      throw new VenueError('rejected', err.message || `Variational ${verb}被拒绝`,
        mutation && err.slippageRejected === true ? { reasonCode: 'price_moved' } : undefined);
    }
    if (err?.rejected) {
      session.report(creds.revision, 'rejected');
      throw new VenueError(mutation ? 'rejected' : 'read-failed', err.message || 'Variational 会话认证已失效，请更新 token');
    }
    const text = err?.variational && err.message ? err.message : `Variational ${verb}失败：${describe(error)}`;
    if (!callerSignal?.aborted) {
      session.report(creds.revision, 'unavailable', text);
    }
    const quoteUnavailable = !mutation && verb === '询价' && err?.variational && !err.blocked &&
      (err.httpStatus === undefined || err.httpStatus === 408 || err.httpStatus === 429 || err.httpStatus >= 500);
    throw new VenueError(mutation ? 'uncertain' : 'read-failed', text, quoteUnavailable ? { reasonCode: 'quote_unavailable' } : undefined);
  }

  async function requireCreds(mutation: boolean, binding?: AccountBinding, signal?: AbortSignal): Promise<VariationalTradingCredentials & { address: string }> {
    const fail = (kind: 'not-sent' | 'read-failed', message: string): never => {
      throw new VenueError(kind, message);
    };
    if (binding && (binding.venue !== 'variational' || binding.environment !== 'mainnet' || binding.accountMode !== 'one-way')) {
      return fail(mutation ? 'not-sent' : 'read-failed', 'Variational 实盘连接器只接受 mainnet 的 Variational 单向持仓账户');
    }
    let creds = session.tradingCredentials();
    if (!creds) {
      return fail(mutation ? 'not-sent' : 'read-failed', 'Variational 会话未配置、已移除或已过期');
    }
    if (!creds.address) {
      let address: string;
      try {
        const me = await requestVariational('/me', creds.token, { fetcher, signal: anySignal([signal], timeoutMs) }) as { address?: unknown } | null;
        if (typeof me?.address !== 'string' || !VARIATIONAL_ADDRESS_PATTERN.test(me.address)) {
          throw new Error('无法确认 Variational 钱包地址');
        }
        address = me.address;
      } catch (error) {
        const err = error as { rejected?: boolean; message?: string; variational?: boolean };
        const text = err?.variational && err.message ? err.message : `Variational 身份读取失败：${describe(error)}`;
        if (err?.rejected) session.report(creds.revision, 'rejected', '');
        else if (!signal?.aborted) session.report(creds.revision, 'unavailable', text);
        return fail(mutation ? 'not-sent' : 'read-failed', text);
      }
      session.noteAddress(creds, address);
      const current = session.tradingCredentials();
      if (current?.revision !== creds.revision || current.address !== address.toLowerCase()) {
        return fail(mutation ? 'not-sent' : 'read-failed', 'Variational 本地会话在核验钱包期间已变更或不可用，请重试');
      }
      creds = current;
    }
    if (binding && creds.address !== binding.accountId) {
      return fail(mutation ? 'not-sent' : 'read-failed', 'Variational 当前会话钱包与账户绑定不一致');
    }
    return creds as VariationalTradingCredentials & { address: string };
  }

  const knownMarkPrice = (base: string): number | undefined => statsLookup?.(base)?.markPrice ?? statsCache?.entries.get(base)?.markPrice;

  function resolveTradableListing(base: string, entry: VariationalStatsEntry, writeCache = true): { entry: VariationalStatsEntry; assetClass: VarAssetClass; instrument: VarIndicativeInstrument } {
    if (entry.contractType !== 'perpetual') {
      throw new StatsRejectionError(isOilCommodityBase(base)
        ? `${base} 不是 Variational 可交易的原油永续合约`
        : `${base} 不是 Variational 可交易的加密或股票/ETF 永续合约`);
    }
    if (isOilCommodityBase(base)) {
      if (entry.category.toLowerCase() === 'commodity') {
        const instrument = commodityInstrument(base);
        if (writeCache) setBounded(resolvedSpecs, base, { assetClass: 'commodity', instrument });
        return { entry, assetClass: 'commodity', instrument };
      }
      throw new StatsRejectionError(`${base} 不是 Variational 可交易的原油永续合约`);
    }
    if (entry.category === 'crypto') {
      const instrument = cryptoInstrument(base);
      if (writeCache) setBounded(resolvedSpecs, base, { assetClass: 'crypto', instrument });
      return { entry, assetClass: 'crypto', instrument };
    }
    if (entry.category === 'equity' || entry.category === 'etf') {
      if (knownEquityTickerOf(base) !== base) {
        throw new StatsRejectionError(`${base} 未通过 1:1 股票/ETF 永续核对，暂不支持原生跨所交易`);
      }
      const confirmed = entry.confirmedRwaKind === 'equity' || entry.confirmedRwaKind === 'etf' ? entry.confirmedRwaKind : null;
      const kind: 'equity' | 'etf' = confirmed ?? rwaKindCache.get(base) ?? (entry.category === 'etf' ? 'etf' : 'equity');
      const instrument = rwaInstrument(base, kind);
      if (writeCache) setBounded(resolvedSpecs, base, { assetClass: 'equity', instrument });
      return { entry, assetClass: 'equity', instrument };
    }
    throw new StatsRejectionError(`${base} 不是 Variational 可交易的加密或股票/ETF 永续合约`);
  }

  function startStatsFetch(signal: AbortSignal): Promise<Map<string, VariationalStatsEntry>> {
    const read = (async () => {
      const reply = await exchange(statsFetch, timeoutMs, {
        url: VAR_STATS_V2_URL,
        method: 'GET',
        maxBytes: 4 * 1024 * 1024,
        headers: { Accept: 'application/json', 'User-Agent': VARIATIONAL_USER_AGENT },
      }, { signal });
      if (reply.status !== 200) throw new VenueError('read-failed', `Variational 合约目录读取失败（HTTP ${reply.status}）`);
      let parsed: ReturnType<typeof parseVarStats>;
      try { parsed = parseVarStats(reply.data, now()); }
      catch (error) { throw new ShapeError(error instanceof Error ? error.message : 'Variational 目录格式无效'); }
      const entries = new Map<string, VariationalStatsEntry>();
      for (const item of parsed.listings) {
        const existing = entries.get(item.symbol);
        if (existing && existing.contractType === 'perpetual' && item.contractType !== 'perpetual') continue;
        entries.set(item.symbol, {
          symbol: item.symbol,
          contractType: item.contractType,
          category: item.category,
          fundingIntervalS: item.fundingIntervalS,
          markPrice: item.markPrice,
        });
      }
      statsCache = { entries, expiresAt: now() + STATS_CACHE_TTL_MS };
      return entries;
    })();
    const current = { read, owner: signal };
    statsFlight = current;
    const clear = (): void => { if (statsFlight === current) statsFlight = null; };
    read.then(clear, clear);
    return read;
  }

  async function refreshStatsCache(signal: AbortSignal): Promise<Map<string, VariationalStatsEntry>> {
    for (;;) {
      const time = now();
      if (statsCache && time >= statsCache.expiresAt - STATS_CACHE_TTL_MS && time < statsCache.expiresAt) {
        if (signal.aborted) throw new VenueError('read-failed', 'Variational 合约目录读取已取消');
        return statsCache.entries;
      }
      const joined = statsFlight;
      try {
        return joined ? await untilStatsAborted(joined.read, signal) : await startStatsFetch(signal);
      } catch (error) {
        if (joined?.owner.aborted && !signal.aborted) continue;
        throw error;
      }
    }
  }

  async function loadTradableListing(base: string, signal: AbortSignal, writeCache = true) {
    const fromShared = statsLookup?.(base);
    if (fromShared) return resolveTradableListing(base, fromShared, writeCache);
    const entries = await refreshStatsCache(signal);
    const found = entries.get(base);
    if (!found) throw new StatsRejectionError(`Variational 未上架 ${base} 永续合约`);
    return resolveTradableListing(base, found, writeCache);
  }

  async function askIndicative(
    creds: VariationalTradingCredentials,
    base: string,
    quantity: string,
    spec: VarIndicativeInstrument,
    signal: AbortSignal,
    allowCryptoFallback = false,
  ) {
    const qty = amount(quantity, 'Variational 询价数量', 'positive');
    if (!/^\d{1,12}(?:\.\d{1,8})?$/.test(qty)) throw new ShapeError('Variational 询价数量超出传输精度');
    const sendQuote = (targetSpec: VarIndicativeInstrument) => requestVariational('/quotes/indicative', creds.token, {
      fetcher,
      address: creds.rawAddress,
      signal: anySignal([signal], timeoutMs),
      body: { instrument: targetSpec, qty },
    });
    const isRwaMismatch = (error: unknown) => {
      const err = error as { rejected?: boolean; blocked?: boolean; httpStatus?: number };
      return !err?.rejected && !err?.blocked && (err?.httpStatus === 400 || err?.httpStatus === 404 || err?.httpStatus === 422);
    };
    let usedSpec: VarIndicativeInstrument = spec;
    let raw: unknown;
    try {
      raw = await sendQuote(spec);
    } catch (error) {
      const canRetryRwaKind = spec.instrument_type === 'perpetual_rwa_future' && spec.kind !== 'commodity' && isRwaMismatch(error);
      if (!canRetryRwaKind) {
        return handleRequestError(error, creds, false, '询价', signal);
      }
      const altKind: 'equity' | 'etf' = spec.kind === 'equity' ? 'etf' : 'equity';
      const altSpec = rwaInstrument(base, altKind);
      try {
        raw = await sendQuote(altSpec);
        usedSpec = altSpec;
      } catch (retryError) {
        if (!allowCryptoFallback || !isRwaMismatch(retryError)) {
          return handleRequestError(retryError, creds, false, '询价', signal);
        }
        const cryptoSpec = cryptoInstrument(base);
        try {
          raw = await sendQuote(cryptoSpec);
          usedSpec = cryptoSpec;
        } catch (cryptoRetryError) {
          return handleRequestError(cryptoRetryError, creds, false, '询价', signal);
        }
      }
    }
    session.report(creds.revision, 'ready');
    const value = record(raw, 'Variational 询价应答');
    const echoed = record(value.instrument, 'Variational 合约信息');
    if (echoed.underlying !== base || echoed.instrument_type !== usedSpec.instrument_type || echoed.settlement_asset !== 'USDC') {
      throw new ShapeError('Variational 询价合约与请求不一致');
    }
    const echoedKind = reportedKind(echoed.kind);
    if (echoedKind !== '' && echoedKind !== (usedSpec.instrument_type === 'perpetual_future' ? 'crypto' : usedSpec.kind)) {
      throw new ShapeError('Variational 询价合约与请求不一致');
    }
    const returnedQty = decimalFromUnknown(value.qty, '询价数量');
    if (cmp(returnedQty, qty) !== 0) throw new ShapeError('Variational 询价数量与请求不一致');
    const bid = decimalFromUnknown(value.bid, 'Variational 买一价');
    const ask = decimalFromUnknown(value.ask, 'Variational 卖一价');
    const markPrice = decimalFromUnknown(value.mark_price, 'Variational 标记价');
    if (cmp(bid, ask) >= 0) throw new ShapeError('Variational 询价买卖价交叉');
    const sourceTime = timestampMs(value.timestamp, 'Variational 报价时间');
    const receivedAt = now();
    if (sourceTime < receivedAt - QUOTE_FRESH_MAX_AGE_MS || sourceTime > receivedAt + FUTURE_TOLERANCE_MS) {
      throw new VenueError('read-failed', 'Variational 询价时间无效或已过期', { reasonCode: 'quote_unavailable' });
    }
    const quoteId = typeof value.quote_id === 'string' && value.quote_id.length > 0 && value.quote_id.length <= 128
      ? value.quote_id
      : (() => { throw new ShapeError('Variational 缺少 quote_id'); })();
    const limits = parseQtyLimits(value);
    if (usedSpec !== spec) {
      if (usedSpec.instrument_type === 'perpetual_rwa_future' && usedSpec.kind !== 'commodity') setBounded(rwaKindCache, base, usedSpec.kind);
      const assetClass: VarAssetClass = usedSpec.instrument_type === 'perpetual_future'
        ? 'crypto'
        : usedSpec.kind === 'commodity' ? 'commodity' : 'equity';
      setBounded(resolvedSpecs, base, { assetClass, instrument: usedSpec });
    }
    return { quoteId, bid, ask, markPrice, sourceTime, receivedAt, limits, instrument: usedSpec };
  }

  function matchesOrderInstrument(inst: Record<string, unknown>, expectedInstrumentType: ExpectedOrderInstrumentType, base?: string): boolean {
    const kind = reportedKind(inst.kind);
    const supplied = inst.instrument_type;
    const oilCommodity = base !== undefined && isOilCommodityBase(base);
    if (inst.settlement_asset !== undefined && inst.settlement_asset !== 'USDC') return false;
    if (supplied !== undefined && expectedInstrumentType !== 'any-tradable' && supplied !== expectedInstrumentType) return false;
    const type = supplied === undefined ? expectedInstrumentType : supplied;
    if (oilCommodity) {
      if (type === 'perpetual_rwa_future') return kind === '' || kind === 'commodity';
      return type === 'any-tradable' && supplied === undefined && (kind === '' || kind === 'commodity');
    }
    if (type === 'perpetual_future') return kind === '' || kind === 'crypto';
    if (type === 'perpetual_rwa_future') return kind === '' || kind === 'equity' || kind === 'etf';
    return supplied === undefined && (kind === '' || kind === 'crypto' || kind === 'equity' || kind === 'etf');
  }

  function matchesActiveOrder(inst: Record<string, unknown>, expected: ExpectedOrderInstrumentType, base?: string): boolean {
    const type = inst.instrument_type, currency = inst.settlement_asset;
    if (typeof currency === 'string' && /^[A-Z0-9]+$/.test(currency) && currency !== 'USDC') return false;
    if (type === 'swap' || type === 'perpetual_cfd') return false;
    if ((type === 'perpetual_future' || type === 'perpetual_rwa_future') && expected !== 'any-tradable' && type !== expected) return false;
    const kind = knownKind(inst.kind, '相关活动委托');
    const oilCommodity = base !== undefined && isOilCommodityBase(base);
    if (kind === 'index' || (kind === 'commodity' && !oilCommodity)) return false;
    if (oilCommodity && type === 'perpetual_future') return false;
    if (!matchesOrderInstrument(inst, expected, base)) throw new ShapeError('Variational 相关活动委托的合约类别或结算币无法核对');
    return true;
  }

  function orderInstrument(row: Record<string, unknown>): Record<string, unknown> {
    const nested = row.instrument == null ? {} : record(row.instrument, 'Variational 委托合约');
    const fields: Record<string, unknown> = {};
    for (const key of ['underlying', 'settlement_asset', 'instrument_type', 'kind']) {
      const top = row[key], inner = nested[key];
      const same = key === 'kind' ? reportedKind(top) === reportedKind(inner) : top === inner;
      if (top !== undefined && inner !== undefined && !same) throw new ShapeError('Variational 委托回报合约类型与请求不一致（两层身份冲突）');
      fields[key] = top !== undefined ? top : inner;
    }
    return fields;
  }

  function verifyOrderIdentityFields(
    row: Record<string, unknown>,
    base: string,
    expectedSide?: 'buy' | 'sell',
    expectedQuantity?: string,
    expectedInstrumentType: ExpectedOrderInstrumentType = 'perpetual_future',
  ): { side: 'buy' | 'sell'; quantity: string; reportedQuantity: string | undefined } {
    const inst = orderInstrument(row);
    if (inst.underlying !== undefined && inst.underlying !== base) throw new ShapeError('Variational 委托回报合约与请求不一致');
    if (!matchesOrderInstrument(inst, expectedInstrumentType, base)) {
      throw new ShapeError('Variational 委托回报合约类型与请求不一致');
    }
    const side = row.side ?? expectedSide;
    if (side !== 'buy' && side !== 'sell') throw new ShapeError('Variational 委托方向无效');
    if (expectedSide !== undefined && side !== expectedSide) throw new ShapeError('Variational 委托回报方向与请求不一致');
    const reportedQuantity = reportedOrderAmount(row, ['qty', 'quantity', 'order_qty'], '委托数量', 'positive');
    const quantity = reportedQuantity ?? expectedQuantity;
    if (quantity === undefined) throw new ShapeError('Variational 委托数量缺失');
    if (expectedQuantity !== undefined && cmp(quantity, expectedQuantity) !== 0) {
      throw new ShapeError('Variational 委托回报数量与请求不一致');
    }
    return { side, quantity, reportedQuantity };
  }

  function parseOrderRow(rawRow: unknown, symbol: string, base: string, clientOrderId: string, identity: VarOrderIdentity, expectedSide?: 'buy' | 'sell', expectedQuantity?: string, expectedInstrumentType: ExpectedOrderInstrumentType = 'perpetual_future', origin: 'receipt' | 'history' = 'receipt'): VarOrderReport {
    const row = record(rawRow, 'Variational 委托回报');
    const { side, quantity, reportedQuantity } = verifyOrderIdentityFields(row, base, expectedSide, expectedQuantity, expectedInstrumentType);
    const remoteId = identity[identity.source]!;
    const statusRaw = typeof row.status === 'string' ? row.status.toLowerCase() : null;
    const status = statusRaw && Object.hasOwn(TERMINAL_STATUS, statusRaw) ? TERMINAL_STATUS[statusRaw]
      : statusRaw && Object.hasOwn(WORKING_STATUS, statusRaw) ? WORKING_STATUS[statusRaw] : undefined;
    if (!status) throw new ShapeError(`Variational 委托状态 ${String(row.status).slice(0, 32)} 无法识别`);
    const terminal = statusRaw ? Object.hasOwn(TERMINAL_STATUS, statusRaw) : false;
    const cumulative = reportedOrderAmount(row, ['filled_qty', 'executed_qty', 'filledQty'], '累计成交数量', 'nonnegative');
    // Real Omni /orders/v2 rows carry no cumulative amount on any status. Only a raw `rejected` history
    // row (e.g. "Max slippage exceeded") is read as never traded. A send receipt of that shape has no
    // real sample and stays acknowledged until the history lookup; `failed`, `canceled` and `expired`
    // keep requiring an explicit amount (L093/L212).
    const fillPrice = row.execution_price ?? row.avg_price ?? row.fill_price;
    if (fillPrice === '') throw new ShapeError('Variational 成交均价无效');
    if (status === 'rejected' && fillPrice != null && !isZero(decimalFromUnknown(fillPrice, '成交均价', 'nonnegative'))) {
      throw new ShapeError('Variational 被拒委托与成交均价矛盾');
    }
    const filledQuantity = cumulative
      ?? (status === 'filled' ? reportedQuantity : statusRaw === 'rejected' && origin === 'history' ? '0' : undefined);
    if (filledQuantity === undefined) throw new MissingOrderFill('Variational 缺少可核对的累计成交数量');
    if (cmp(filledQuantity, quantity) > 0) throw new ShapeError('Variational 成交数量超过委托数量');
    if (status === 'filled' && cmp(filledQuantity, quantity) !== 0) throw new ShapeError('Variational 已成交委托成交数量不足');
    if (status === 'partially-filled' && (isZero(filledQuantity) || cmp(filledQuantity, quantity) === 0)) throw new ShapeError('Variational 部分成交数量与状态矛盾');
    if (status === 'rejected' && !isZero(filledQuantity)) throw new ShapeError('Variational 被拒委托同时回报已成交');
    if (isZero(filledQuantity) && fillPrice != null && !isZero(decimalFromUnknown(fillPrice, '成交均价', 'nonnegative'))) throw new ShapeError('Variational 零成交与成交均价矛盾');
    // Real Omni /orders/v2 cleared market rows report qty + price without filled_qty or execution_price.
    const rawPrice = fillPrice ?? row.price;
    if (!isZero(filledQuantity) && rawPrice === '') throw new ShapeError('Variational 成交均价无效');
    const averagePrice = isZero(filledQuantity)
      ? null
      : (rawPrice !== undefined && rawPrice !== null ? optionalPrice(decimalFromUnknown(rawPrice, '成交均价', 'positive'), '成交均价') : null);
    if (!isZero(filledQuantity) && averagePrice === null) throw new MissingOrderPrice('Variational 有成交但没有成交均价');
    const updatedRaw = row.updated_at ?? row.executed_at ?? row.created_at ?? row.timestamp;
    const updatedAt = updatedRaw !== undefined && updatedRaw !== null ? timestampMs(updatedRaw, '委托更新时间') : now();
    const slippageRejected = statusRaw === 'rejected' && isZero(filledQuantity)
      && isVariationalSlippageRejection(row.reject_reason);
    return { clientOrderId, remoteId, varOrderIdentity: identity, symbol, side, quantity, filledQuantity, averagePrice, status, terminal, updatedAt,
      ...(slippageRejected ? { reasonCode: 'price_moved' as const } : {}) };
  }

  async function lookupLegacyOrder(remoteId: string, base: string, window: OrderLookupOptions['varCreateWindow'], filters: Record<string, string>[], read: ReadOrderPages, parse: ParseHistoryOrder) {
    if (!window || !Number.isSafeInteger(window.from) || !Number.isSafeInteger(window.to) || window.from > window.to) {
      throw new ShapeError('Variational 旧原号缺少原操作的发送与受理时间');
    }
    const owners = new Map<VarOrderIdField, { createdAt: number; ids: VarOrderIdentity }>();
    let candidate: VarOrderReport | null = null;
    for (const filter of filters) {
      for await (const { rows } of read(filter)) {
        for (const row of rows) {
          const fields = VAR_ORDER_ID_FIELDS.filter(key => matchesRawId(row[key], remoteId));
          if (!fields.length) continue;
          const inst = orderInstrument(row), ids = orderIdentity(row);
          if (inst.underlying !== base) throw new ShapeError('Variational 旧原号的委托标的无法核对');
          const createdAt = legacyCreatedAt(row.created_at);
          for (const prior of owners.values()) {
            const shared = VAR_ORDER_ID_FIELDS.some(key => ids[key] !== undefined && ids[key] === prior.ids[key]);
            if (shared && (prior.createdAt !== createdAt || !sameVarOrder(prior.ids, ids))) throw new ShapeError('Variational 旧原号在同一编号字段的归属冲突');
          }
          for (const field of fields) {
            owners.set(field, { createdAt, ids: { ...owners.get(field)?.ids, ...ids } });
          }
          if (createdAt < window.from || createdAt > window.to) continue;
          if (inst.settlement_asset !== 'USDC' || inst.instrument_type === undefined || row.side == null || !['qty', 'quantity', 'order_qty'].some(key => Object.hasOwn(row, key))) {
            throw new ShapeError('Variational 旧原号缺少原委托的合约、方向或数量证据');
          }
          const found = parse(row, { ...ids, source: fields[0] });
          if (candidate) {
            if (!sameVarOrder(candidate.varOrderIdentity, found.varOrderIdentity) || candidate.status !== found.status
              || candidate.filledQuantity !== found.filledQuantity || candidate.averagePrice !== found.averagePrice) {
              throw new ShapeError('Variational 旧原号跨字段或成交回报不一致');
            }
            found.varOrderIdentity = { ...candidate.varOrderIdentity, ...found.varOrderIdentity, source: candidate.varOrderIdentity.source };
          }
          candidate = found;
        }
      }
    }
    // Old receipts used rfq_id ?? order_id ?? id. Each possible field must positively name this row
    // or an order created outside the original send window. An empty index can still be catching up.
    if (owners.size && (!candidate || owners.size !== VAR_ORDER_ID_FIELDS.length)) throw new ShapeError('Variational 旧原号的三个编号字段仍有归属待核对');
    return candidate;
  }

  async function reading<T>(work: () => Promise<T>): Promise<T> {
    try { return await work(); }
    catch (error) {
      if (error instanceof ShapeError) throw new VenueError('read-failed', `Variational 应答无法使用：${error.message}`);
      throw error;
    }
  }

  /** A slower overlapping account read cannot authorize a trade after a newer read or order send of the same symbol. */
  function markAccountMutated(binding: AccountBinding, symbol: string): void {
    const next = ++accountSequence;
    const key = JSON.stringify([binding.accountId, binding.credentialVersion, symbol]);
    const group = accountReads.get(key);
    if (group) group.completed = next;
  }

  async function currentAccount(binding: AccountBinding, symbols: readonly string[], read: (accept: () => void) => Promise<AccountSnapshot>) {
    const sequence = ++accountSequence;
    const keys = [...new Set(symbols)].map(symbol => JSON.stringify([binding.accountId, binding.credentialVersion, symbol]));
    const groups = keys.map(key => {
      const group = accountReads.get(key) ?? { pending: 0, completed: 0 };
      group.pending++;
      accountReads.set(key, group);
      return group;
    });
    try {
      return await read(() => {
        if (groups.some(group => group.completed > sequence)) throw new ShapeError('Variational 已有更新的账户核对结果，请重新读取');
        for (const group of groups) group.completed = sequence;
      });
    } finally {
      groups.forEach((group, i) => { if (--group.pending === 0) accountReads.delete(keys[i]!); });
    }
  }

  async function readOrders(creds: VariationalTradingCredentials, query: URLSearchParams, signal: AbortSignal, callerSignal?: AbortSignal): Promise<unknown> {
    try {
      return await requestVariational(`/orders/v2?${query}`, creds.token, { fetcher, address: creds.rawAddress, signal: anySignal([signal], timeoutMs) });
    } catch (error) {
      return handleRequestError(error, creds, false, '委托读取', callerSignal);
    }
  }

  function readHistoryPage(creds: VariationalTradingCredentials, filter: Record<string, string>, offset: number, limit: number, signal: AbortSignal, callerSignal?: AbortSignal) {
    if (signal.aborted) throw new VenueError('read-failed', 'Variational 委托分页已取消或超时');
    const query = new URLSearchParams({ ...filter, limit: String(limit), offset: String(offset) });
    return readOrders(creds, query, signal, callerSignal).then(payload => orderPage(payload, offset, limit));
  }

  async function* scanHistory(creds: VariationalTradingCredentials, filter: Record<string, string>, signal: AbortSignal, parallel: boolean, beforeRequest?: () => void, callerSignal?: AbortSignal) {
    let offset = 0, limit = ORDER_PAGE_SIZE, expectedEnd = 0;
    let total: number | undefined;
    for (;;) {
      // Without a total the next offset is only known after receiving the actual rows. Exact lookup also
      // stays sequential so a later unavailable page cannot hide a match already returned by the venue.
      const count = parallel && total !== undefined ? Math.min(HISTORY_PAGE_CONCURRENCY, Math.ceil((total - offset) / limit)) : 1;
      const step = limit;
      beforeRequest?.();
      const pages = await Promise.all(Array.from({ length: count }, (_, i) => readHistoryPage(creds, filter, offset + i * step, step, signal, callerSignal)));
      for (const [index, page] of pages.entries()) {
        if (signal.aborted) throw new VenueError('read-failed', 'Variational 委托分页已取消或超时');
        if (page.total !== undefined) {
          if (total !== undefined && page.total !== total) throw new ShapeError('Variational 委托分页期间总数变化');
          total = page.total;
        }
        const end = offset + page.rows.length;
        expectedEnd = Math.max(expectedEnd, page.expectedCount);
        if ((page.complete && end < expectedEnd) || (total !== undefined && (end > total || expectedEnd > total))
          || (index < pages.length - 1 && page.rows.length !== step)) {
          throw new ShapeError('Variational 委托列表尚有后续记录却提前结束或偏移不一致');
        }
        yield { rows: page.rows, more: !page.complete && end !== total && (total !== undefined || page.expectedCount > end || page.rows.length === step) };
        if (page.complete || end === total) return;
        offset = end;
        if (total !== undefined) limit = Math.min(step, page.rows.length);
      }
    }
  }

  /** Scan afresh. Multiple data pages need two complete observations of the same membership and status;
   * equal creation times may change order, so compare by venue ID rather than by position. */
  async function* orderHistoryPages(creds: VariationalTradingCredentials, filter: Record<string, string>, signal: AbortSignal, lookup: boolean, beforeRequest?: () => void, callerSignal?: AbortSignal): AsyncGenerator<HistoryPage> {
    let previous: Map<string, string> | undefined;
    for (;;) {
      const observed = new Map<string, string>(), working: Record<string, unknown>[] = [];
      const seenIds = new Set<string>();
      let pages = 0, changed = false;
      for await (const page of scanHistory(creds, filter, signal, !lookup, beforeRequest, callerSignal)) {
        pages++;
        if (lookup) yield page;
        for (const row of page.rows) {
          const ids = orderIdentity(row), id = `${ids.source}:${ids[ids.source]}`, status = String(row.status ?? '').toLowerCase();
          for (const field of VAR_ORDER_ID_FIELDS) {
            if (ids[field] === undefined) continue;
            const key = `${field}:${ids[field]}`;
            if (seenIds.has(key)) throw new ShapeError('Variational 委托分页出现重复的同域编号');
            seenIds.add(key);
          }
          let evidence = lookup ? JSON.stringify([status, ids]) : status;
          if (!Object.hasOwn(TERMINAL_STATUS, status) && !lookup) {
            evidence = JSON.stringify([status, ids, orderInstrument(row)]);
            working.push(row);
            if (working.length > MAX_ACTIVE_ORDERS) throw new ShapeError('Variational 活动委托数量超过核对上限');
          }
          observed.set(id, evidence);
          if (previous && previous.get(id) !== evidence) changed = true;
        }
      }
      if (previous && (previous.size !== observed.size || changed)) {
        throw new ShapeError('Variational 委托分页复核时编号、活动状态或合约发生变化');
      }
      if (previous || pages <= 1) {
        if (working.length) yield { rows: working, more: false };
        return;
      }
      previous = observed;
    }
  }

  return {
    venue: 'variational',
    capabilities,
    available: () => session.tradingCredentials() !== null,
    matchesBinding: binding => session.matchesTradingBinding(binding.accountId, binding.credentialVersion),

    instrument: (symbol: string, { signal }: CallOptions) => reading(async (): Promise<Instrument> => {
      const base = variationalBase(symbol);
      if (!base) throw new VenueError('read-failed', `${symbol} 不在 Variational 原生可交易合约内`);
      const resolved = await loadTradableListing(base, signal);
      const cached = rules.get(symbol), time = now();
      if (cached && cached.instrument.assetClass === resolved.assetClass && time >= cached.expiresAt - ruleTtlMs && time < cached.expiresAt) {
        return { ...cached.instrument };
      }
      const creds = await requireCreds(false, undefined, signal);
      const probeQty = variationalProbeQty(resolved.entry.markPrice);
      const probe = await askIndicative(creds, base, probeQty, resolved.instrument, signal);
      const fields = {
        tickSize: VARIATIONAL_TICK_SIZE,
        quantityStep: probe.limits.quantityStep,
        minQuantity: probe.limits.minQuantity,
        maxQuantity: probe.limits.maxQuantity,
        maxMarketQuantity: probe.limits.maxQuantity,
        minNotional: '0',
      };
      const instrument: Instrument = {
        venue: 'variational',
        symbol,
        kind: 'linear-perpetual',
        settleAsset: 'USDC',
        contractSize: '1',
        ...fields,
        catalogVersion: `vr-${createHash('sha256').update(JSON.stringify([resolved.assetClass, probe.instrument.instrument_type, fields])).digest('hex').slice(0, 16)}`,
        assetClass: resolved.assetClass,
      };
      setBounded(rules, symbol, { instrument, expiresAt: now() + ruleTtlMs });
      return { ...instrument };
    }),

    quote: (symbol: string, { signal, quantity }: QuoteOptions) => reading(async (): Promise<Quote> => {
      const base = variationalBase(symbol);
      if (!base) throw new VenueError('read-failed', `${symbol} 不在 Variational 可读合约内`);
      const resolved = await loadTradableListing(base, signal);
      const creds = await requireCreds(false, undefined, signal);
      const cachedInst = rules.get(symbol)?.instrument;
      const fallbackMin = cachedInst?.assetClass === resolved.assetClass ? cachedInst.minQuantity : undefined;
      const probeQty = quantity ?? fallbackMin ?? variationalProbeQty(resolved.entry.markPrice ?? knownMarkPrice(base));
      const quoted = await askIndicative(creds, base, probeQty, resolved.instrument, signal);
      return {
        venue: 'variational',
        symbol,
        bid: quoted.bid,
        ask: quoted.ask,
        sourceTime: quoted.sourceTime,
        receivedAt: quoted.receivedAt,
        connectionGeneration: 0,
        sequence: null,
        complete: true,
      };
    }),

    account: (binding: AccountBinding, symbols: readonly string[], { signal }: CallOptions) => reading(() => currentAccount(binding, symbols, async accept => {
      if (symbols.length === 0) throw new VenueError('read-failed', 'Variational 账户快照的合约无效');
      const startedAt = now();
      const liveStatsEntries = statsCache && startedAt < statsCache.expiresAt && startedAt >= statsCache.expiresAt - STATS_CACHE_TTL_MS
        ? statsCache.entries
        : null;
      const wantedBases = new Map<string, { symbol: string; expectedInstrumentType: ExpectedOrderInstrumentType }>();
      for (const symbol of symbols) {
        const base = variationalBase(symbol);
        if (!base) throw new VenueError('read-failed', 'Variational 账户快照的合约无效');
        const cachedEntry = statsLookup?.(base) ?? liveStatsEntries?.get(base);
        const expectedInstrumentType: ExpectedOrderInstrumentType = cachedEntry
          ? resolveTradableListing(base, cachedEntry).instrument.instrument_type
          : isOilCommodityBase(base) ? 'perpetual_rwa_future' : 'any-tradable';
        wantedBases.set(base, { symbol, expectedInstrumentType });
      }
      const creds = await requireCreds(false, binding, signal);
      // Include every status because each supported spelling can identify a working order.
      const historySignal = anySignal([signal], HISTORY_TIMEOUT_MS);
      const ordersByBase = await Promise.all([...wantedBases.entries()].map(async ([base, wanted]) => {
        const active: OpenOrder[] = [];
        for await (const page of orderHistoryPages(creds, { underlying: base, order_by: 'created_at', order: 'asc' }, historySignal, false, undefined, signal)) {
          for (const row of page.rows) {
            const statusRaw = typeof row.status === 'string' ? row.status.toLowerCase() : '';
            if (Object.hasOwn(TERMINAL_STATUS, statusRaw)) continue;
            const inst = orderInstrument(row), underlying = inst.underlying;
            if (typeof underlying !== 'string' || !underlying) throw new ShapeError('Variational 活动委托缺少标的');
            if (underlying !== base) continue;
            if (inst.instrument_type === 'perpetual_rwa_future' && !isOilCommodityBase(underlying) && knownEquityTickerOf(underlying) !== underlying) continue;
            if (!matchesActiveOrder(inst, wanted.expectedInstrumentType, base)) continue;
            if (!Object.hasOwn(WORKING_STATUS, statusRaw)) throw new ShapeError(`Variational 活动委托状态 ${statusRaw.slice(0, 24)} 无法识别`);
            const varOrderIdentity = orderIdentity(row);
            active.push({ symbol: wanted.symbol, clientOrderId: null, remoteId: varOrderIdentity[varOrderIdentity.source]!, varOrderIdentity });
          }
        }
        return active;
      }));
      let rawPositions: unknown;
      try {
        // A working order may fill during pagination. Read its position after all order pages.
        rawPositions = await requestVariational('/positions', creds.token, { fetcher, address: creds.rawAddress, signal: anySignal([signal], timeoutMs) });
      } catch (error) {
        return handleRequestError(error, creds, false, '账户读取', signal);
      }
      const posList = positionRows(rawPositions);
      const positions: Position[] = [];
      const positionSpecs: VarIndicativeInstrument[] = [];
      const reportedRwaKinds = new Map<string, 'equity' | 'etf'>();
      const seenPositions = new Set<string>();
      for (const item of posList) {
        const outer = record(item, '持仓记录');
        const info = outer.position_info && typeof outer.position_info === 'object' ? record(outer.position_info, '持仓信息') : outer;
        const inst = record(info.instrument, '持仓合约');
        const identity = positionIdentity(inst, base => wantedBases.has(base));
        if (!identity) continue;
        const { base, instrumentType: instType } = identity, wanted = wantedBases.get(base)!;
        if (wanted.expectedInstrumentType !== 'any-tradable' && instType !== wanted.expectedInstrumentType) continue;
        if (instType === 'perpetual_rwa_future' && !isOilCommodityBase(base) && knownEquityTickerOf(base) !== base) continue;
        const rawKind = knownKind(inst.kind, '持仓');
        if (isOilCommodityBase(base)) {
          if (instType !== 'perpetual_rwa_future' || (rawKind !== '' && rawKind !== 'commodity')) continue;
          positionSpecs.push(commodityInstrument(base));
        } else if (instType === 'perpetual_future') {
          if (rawKind !== '' && rawKind !== 'crypto') continue;
          positionSpecs.push(cryptoInstrument(base));
        } else if (instType === 'perpetual_rwa_future') {
          if (rawKind !== '' && rawKind !== 'equity' && rawKind !== 'etf') continue;
          if (rawKind === 'equity' || rawKind === 'etf') reportedRwaKinds.set(base, rawKind);
          positionSpecs.push(rwaInstrument(base, rawKind || rwaKindCache.get(base) || 'equity'));
        } else {
          continue;
        }
        const signedQty = decimalFromUnknown(info.qty, '持仓数量', 'any');
        if (isZero(signedQty)) continue;
        if (seenPositions.has(wanted.symbol)) throw new ShapeError(`Variational 持仓包含重复合约 ${wanted.symbol}`);
        seenPositions.add(wanted.symbol);
        const isLong = cmp(signedQty, '0') > 0;
        positions.push({ symbol: wanted.symbol, side: isLong ? 'long' : 'short', quantity: isLong ? signedQty : sub('0', signedQty) });
      }
      const positionModes: Record<string, 'one-way' | 'hedge'> = {};
      for (const symbol of symbols) positionModes[symbol] = 'one-way';
      const latestCreds = session.tradingCredentials();
      if (!latestCreds || latestCreds.token !== creds.token || latestCreds.address !== binding.accountId || latestCreds.credentialVersion !== binding.credentialVersion) {
        throw new ShapeError('Variational 账户读取期间原账户会话已变更或失效');
      }
      accept();
      session.report(creds.revision, 'ready');
      for (const [base, kind] of reportedRwaKinds) setBounded(rwaKindCache, base, kind);
      for (const instrument of positionSpecs) {
        const assetClass: VarAssetClass = instrument.instrument_type === 'perpetual_future'
          ? 'crypto'
          : instrument.kind === 'commodity' ? 'commodity' : 'equity';
        setBounded(resolvedSpecs, instrument.underlying, { assetClass, instrument });
      }
      return { venue: 'variational', accountId: creds.address, positionModes, positions, openOrders: ordersByBase.flat(), receivedAt: startedAt };
    })),

    nativePositions: (binding: AccountBinding, { signal, symbols }: NativePositionsOptions) => reading(async (): Promise<NativePositionsSnapshot> => {
      const restricted = symbols !== undefined;
      let wantedSet: Set<string> | null = null;
      if (restricted) {
        if (symbols.length === 0 || symbols.some(symbol => nativeVariationalBase(symbol) === null)) {
          throw new VenueError('read-failed', 'Variational 原生持仓的合约无效');
        }
        wantedSet = new Set(symbols);
      }
      const creds = await requireCreds(false, binding, signal);
      let rawPositions: unknown;
      try {
        rawPositions = await requestVariational('/positions', creds.token, { fetcher, address: creds.rawAddress, signal: anySignal([signal], timeoutMs) });
      } catch (error) {
        return handleRequestError(error, creds, false, '持仓读取', signal);
      }
      session.report(creds.revision, 'ready');
      const posList = positionRows(rawPositions);
      const positions: NativePositionRow[] = [];
      const seenPositions = new Set<string>();
      let loadedStats: Map<string, VariationalStatsEntry> | null = null;
      let statsTried = false;
      const resolveStats = async (underlying: string, strict: boolean): Promise<VariationalStatsEntry | null> => {
        const shared = statsLookup?.(underlying);
        if (shared) return shared;
        if (!statsTried) {
          statsTried = true;
          try {
            loadedStats = await refreshStatsCache(signal);
          } catch (error) {
            if (strict || signal.aborted) throw error;
          }
        }
        return loadedStats?.get(underlying) ?? null;
      };
      const appendPosition = (
        outer: Record<string, unknown>,
        info: Record<string, unknown>,
        signedQty: string,
        meta: { symbol: string; venueSymbol: string; canonicalBase: string; assetClass: 'crypto' | 'equity' | 'other'; tradableNative: boolean },
      ) => {
        const isLong = cmp(signedQty, '0') > 0;
        const side = isLong ? 'long' : 'short';
        const dedupKey = `${meta.assetClass}:${meta.venueSymbol}:${meta.symbol}:${side}`;
        if (seenPositions.has(dedupKey)) throw new ShapeError(`Variational 持仓包含重复合约 ${meta.symbol}`);
        seenPositions.add(dedupKey);
        const quantity = isLong ? signedQty : sub('0', signedQty);
        const priceInfo = outer.price_info && typeof outer.price_info === 'object' && !Array.isArray(outer.price_info)
          ? outer.price_info as Record<string, unknown>
          : null;
        const entryPrice = optionalPositiveCash(info.avg_entry_price, '开仓均价');
        const markPrice = optionalPositiveCash(priceInfo?.price ?? outer.mark_price ?? info.mark_price, '标记价格');
        const rawValue = optionalCash(outer.value, '持仓名义额');
        const absValue = rawValue === null ? null : cmp(rawValue, '0') < 0 ? sub('0', rawValue) : rawValue;
        const notional = absValue !== null && !isZero(absValue) ? absValue : (markPrice ? mul(quantity, markPrice) : null);
        const unrealizedPnl = optionalCash(outer.upnl ?? info.upnl, '未实现盈亏');
        positions.push({
          ...meta,
          side,
          quantity,
          contracts: quantity,
          contractSize: '1',
          entryPrice,
          markPrice,
          notional,
          unrealizedPnl,
          leverage: optionalPositiveCash(info.leverage ?? outer.leverage, '杠杆倍数'),
          liquidationPrice: optionalPositiveCash(outer.estimated_liquidation_price ?? info.estimated_liquidation_price, '强平价'),
          updatedAt: optionalMillis(info.updated_at ?? outer.updated_at, '持仓更新时间'),
          quoteCurrency: 'USDC',
          marginMode: null,
        });
      };

      for (const item of posList) {
        const outer = record(item, '持仓记录');
        const info = outer.position_info && typeof outer.position_info === 'object' ? record(outer.position_info, '持仓信息') : outer;
        const inst = record(info.instrument, '持仓合约');
        const identity = positionIdentity(inst, wantedSet ? base => wantedSet.has(`${base}USDT`) : undefined);
        if (!identity) continue;
        const { base: rawUnderlying, instrumentType: instType } = identity;
        if (wantedSet && instType === 'perpetual_rwa_future' && knownEquityTickerOf(rawUnderlying) !== rawUnderlying) continue;
        const rawKind = knownKind(inst.kind, '持仓');

        if (wantedSet) {
          if (instType !== 'perpetual_future' && instType !== 'perpetual_rwa_future') continue;
          const symbol = `${rawUnderlying}USDT`;
          if (!nativeVariationalBase(symbol) || !wantedSet.has(symbol)) continue;
          if (instType === 'perpetual_future') {
            if (rawKind !== '' && rawKind !== 'crypto') continue;
            const signedQty = decimalFromUnknown(info.qty, '持仓数量', 'any');
            if (isZero(signedQty)) continue;
            const statsEntry = await resolveStats(rawUnderlying, true);
            if (!statsEntry || statsEntry.category !== 'crypto' || statsEntry.contractType !== 'perpetual') continue;
            appendPosition(outer, info, signedQty, {
              symbol,
              venueSymbol: rawUnderlying,
              canonicalBase: rawUnderlying,
              assetClass: 'crypto',
              tradableNative: true,
            });
          } else {
            if (rawKind !== '' && rawKind !== 'equity' && rawKind !== 'etf') continue;
            const signedQty = decimalFromUnknown(info.qty, '持仓数量', 'any');
            if (isZero(signedQty)) continue;
            const statsEntry = await resolveStats(rawUnderlying, true);
            const cat = statsEntry ? statsEntry.category.toLowerCase() : '';
            if (!statsEntry || statsEntry.contractType !== 'perpetual' || (cat !== 'equity' && cat !== 'etf')) continue;
            appendPosition(outer, info, signedQty, {
              symbol,
              venueSymbol: rawUnderlying,
              canonicalBase: rawUnderlying,
              assetClass: 'equity',
              tradableNative: true,
            });
          }
          continue;
        }

        const signedQty = decimalFromUnknown(info.qty, '持仓数量', 'any');
        if (isZero(signedQty)) continue;
        const statsEntry = await resolveStats(rawUnderlying, false);
        const statsCategory = statsEntry ? statsEntry.category.toLowerCase() : '';
        let assetClass: 'crypto' | 'equity' | 'other';
        let tradableNative = false;
        if (instType === 'perpetual_future') {
          if (rawKind === 'equity' || rawKind === 'etf') {
            assetClass = 'equity';
          } else if (rawKind !== '' && rawKind !== 'crypto') {
            assetClass = 'other';
          } else if (statsEntry) {
            if (statsCategory === 'equity' || statsCategory === 'etf') {
              assetClass = 'equity';
            } else if (statsEntry.contractType !== 'perpetual' || statsCategory !== 'crypto') {
              assetClass = 'other';
            } else {
              const isTradable = variationalBase(`${rawUnderlying}USDT`) !== null;
              assetClass = isTradable ? 'crypto' : 'other';
              tradableNative = isTradable;
            }
          } else {
            assetClass = variationalBase(`${rawUnderlying}USDT`) !== null ? 'crypto' : 'other';
            // Downgrade tradableNative when metadata is unavailable or omits the symbol.
            tradableNative = false;
          }
        } else {
          const explicitNonEquityKind = rawKind !== '' && rawKind !== 'equity' && rawKind !== 'etf';
          const statsNonEquity = statsCategory !== '' && statsCategory !== 'equity' && statsCategory !== 'etf';
          const isEquity = rawKind === 'equity' || rawKind === 'etf'
            || (!explicitNonEquityKind && (statsCategory === 'equity' || statsCategory === 'etf' || (!statsNonEquity && knownEquityTickerOf(rawUnderlying) !== null)));
          assetClass = isEquity ? 'equity' : 'other';
        }
        const canonicalBase = assetClass === 'equity' ? (knownEquityTickerOf(rawUnderlying) ?? rawUnderlying) : rawUnderlying;
        if (
          instType === 'perpetual_rwa_future'
          && assetClass === 'equity'
          && statsEntry !== null
          && statsEntry.contractType === 'perpetual'
          && (statsCategory === 'equity' || statsCategory === 'etf')
          && knownEquityTickerOf(rawUnderlying) === rawUnderlying
          && canonicalBase === rawUnderlying
          && variationalBase(`${rawUnderlying}USDT`) !== null
        ) {
          tradableNative = true;
        }
        const symbol = `${canonicalBase}USDT`;
        const venueSymbol = instType === 'swap' ? `${rawUnderlying}-SWAP`
          : instType === 'perpetual_cfd' ? `${rawUnderlying}-CFD`
          : rawUnderlying;
        appendPosition(outer, info, signedQty, {
          symbol,
          venueSymbol,
          canonicalBase,
          assetClass,
          tradableNative,
        });
      }
      return { venue: 'variational', accountId: creds.address, positions, receivedAt: now() };
    }),

    accountBalance: (binding: AccountBinding, { signal }: CallOptions) => reading(async (): Promise<AccountBalanceSnapshot> => {
      const creds = await requireCreds(false, binding, signal);
      let rawPortfolio: unknown;
      try {
        rawPortfolio = await requestVariational('/portfolio?compute_margin=true', creds.token, { fetcher, address: creds.rawAddress, signal: anySignal([signal], timeoutMs) });
      } catch (error) {
        return handleRequestError(error, creds, false, '账户资产读取', signal);
      }
      session.report(creds.revision, 'ready');
      const data = record(rawPortfolio, 'Variational 账户资产');
      const equity = optionalCash(data.balance, 'Variational 账户净权益');
      if (equity === null) throw new ShapeError('Variational 账户净权益缺失');
      const marginUsage = data.margin_usage && typeof data.margin_usage === 'object' && !Array.isArray(data.margin_usage)
        ? data.margin_usage as Record<string, unknown>
        : null;
      return {
        venue: 'variational',
        accountId: creds.address,
        currency: 'USDC',
        equity,
        available: null,
        walletBalance: null,
        unrealizedPnl: optionalCash(data.upnl, '未实现盈亏'),
        initialMargin: optionalCash(marginUsage?.initial_margin, '初始保证金'),
        maintMargin: optionalCash(marginUsage?.maintenance_margin, '维持保证金'),
        usdt: null,
        receivedAt: now(),
      };
    }),

    async place(binding: AccountBinding, request: OrderRequest, { signal, beforeSend, positionMode, expectedAssetClass }: PlaceOptions): Promise<OrderReport> {
      const refuse = (message: string): never => { throw new VenueError('not-sent', `Variational 委托未发送：${message}`); };
      const base = variationalBase(request.symbol);
      if (!base) refuse(`${request.symbol} 不是 Variational 可交易合约`);
      const isMarket = request.type === 'market' && request.limitPrice === null;
      const isProtectedIoc = request.type === 'limit' && request.timeInForce === 'ioc' && request.limitPrice !== null;
      if (!isMarket && !isProtectedIoc) refuse('Variational 仅支持市价询价成交或带保护价的 IOC 委托');
      if (positionMode !== undefined && positionMode !== 'one-way') refuse('Variational 只支持单向持仓模式');

      const expectedSpec = (targetClass: VarAssetClass): VarIndicativeInstrument => {
        if (targetClass === 'crypto') return cryptoInstrument(base!);
        if (targetClass === 'commodity') {
          if (!isOilCommodityBase(base!)) refuse(`${base} 不是 Variational 可交易的大宗商品永续合约`);
          return commodityInstrument(base!);
        }
        if (knownEquityTickerOf(base!) !== base!) {
          refuse(`${base} 未通过 1:1 股票/ETF 永续核对，暂不支持原生跨所交易`);
        }
        const cached = resolvedSpecs.get(base!);
        return cached?.instrument.instrument_type === 'perpetual_rwa_future' && cached.instrument.kind !== 'commodity'
          ? cached.instrument
          : rwaInstrument(base!, rwaKindCache.get(base!) ?? 'equity');
      };

      let spec: VarIndicativeInstrument;
      let allowCryptoFallback = false;
      try {
        const resolved = await loadTradableListing(base!, signal, expectedAssetClass === undefined);
        if (expectedAssetClass !== undefined && resolved.assetClass !== expectedAssetClass) {
          if (!request.reduceOnly) {
            refuse(`${base} 在 Variational 当前属于 ${resolved.assetClass} 合约，与预期 ${expectedAssetClass} 不符`);
          }
          spec = expectedSpec(expectedAssetClass);
        } else {
          if (expectedAssetClass !== undefined) {
            setBounded(resolvedSpecs, base!, { assetClass: resolved.assetClass, instrument: resolved.instrument });
          }
          spec = resolved.instrument;
        }
      } catch (error) {
        if (error instanceof VenueError && error.kind === 'not-sent') throw error;
        // L084: reduceOnly exits must not be blocked by transient stats HTTP or parse failures,
        // while explicit non-tradable/swap/unlisted contract rejections still refuse before sending.
        const isKnownInvalid = error instanceof StatsRejectionError;
        if (!request.reduceOnly || isKnownInvalid) {
          throw new VenueError(
            'not-sent',
            error instanceof Error ? `Variational 委托未发送：${error.message}` : 'Variational 委托未发送：合约目录校验失败',
            !isKnownInvalid ? { reasonCode: 'pre_send_transient' } : undefined,
          );
        }
        const cached = resolvedSpecs.get(base!);
        if (expectedAssetClass !== undefined) {
          spec = expectedSpec(expectedAssetClass);
        } else if (cached) {
          spec = cached.instrument;
        } else if (isOilCommodityBase(base!)) {
          spec = commodityInstrument(base!);
        } else if (knownEquityTickerOf(base!) === base!) {
          spec = rwaInstrument(base!, rwaKindCache.get(base!) ?? 'equity');
          allowCryptoFallback = true;
        } else {
          spec = cryptoInstrument(base!);
        }
      }

      const creds = await requireCreds(true, binding, signal);
      let quoted: Awaited<ReturnType<typeof askIndicative>>;
      try {
        quoted = await askIndicative(creds, base!, request.quantity, spec, signal, allowCryptoFallback);
      } catch (error) {
        if (error instanceof VenueError) throw new VenueError('not-sent', error.message,
          error.reasonCode === 'quote_unavailable' ? { reasonCode: 'quote_unavailable' } : undefined);
        throw new VenueError('not-sent', `Variational 发送前询价失败：${describe(error)}`);
      }
      if (!isMultiple(request.quantity, quoted.limits.quantityStep)) {
        refuse(`数量 ${request.quantity} 不是最新步长 ${quoted.limits.quantityStep} 的整数倍`);
      }
      if (cmp(request.quantity, quoted.limits.minQuantity) < 0 || cmp(request.quantity, quoted.limits.maxQuantity) > 0) {
        throw new VenueError(
          'not-sent',
          `Variational 委托未发送：数量须在 ${quoted.limits.minQuantity} 至 ${quoted.limits.maxQuantity} 之间`,
          { reasonCode: 'pre_send_transient' },
        );
      }
      if (request.limitPrice !== null) {
        const quotedPrice = request.side === 'buy' ? quoted.ask : quoted.bid;
        if (request.side === 'buy' ? cmp(quotedPrice, request.limitPrice) > 0 : cmp(quotedPrice, request.limitPrice) < 0) {
          throw new VenueError('not-sent', `Variational 委托未发送：最新询价 ${quotedPrice} 已越过保护价 ${request.limitPrice}`, { reasonCode: 'price_moved' });
        }
      }
      const maxSlippage = slipHeadroom(request.side, quoted.bid, quoted.ask, request.limitPrice);
      if (maxSlippage === null) {
        throw new VenueError('not-sent', `Variational 委托未发送：最新询价相对保护价 ${request.limitPrice} 滑点空间不足 1 bp`, { reasonCode: 'price_moved' });
      }

      const verifySendSession = (): VariationalTradingCredentials => {
        let current: VariationalTradingCredentials | null;
        try { current = session.tradingCredentials(); }
        catch { throw new VenueError('not-sent', 'Variational 委托未发送：无法核对当前会话'); }
        // A same-wallet renewal keeps the account binding. A quote obtained with a different token cannot be reused.
        if (!current || current.address !== binding.accountId || current.address !== creds.address
          || current.credentialVersion !== binding.credentialVersion || current.credentialVersion !== creds.credentialVersion
          || current.token !== creds.token) {
          throw new VenueError('not-sent', 'Variational 委托未发送：当前会话与账户绑定或询价身份不一致');
        }
        return current;
      };

      if (signal.aborted) refuse('请求已取消');
      verifySendSession();

      try { beforeSend(); }
      catch (error) {
        const reasonCode = error instanceof VenueError ? error.reasonCode : undefined;
        throw new VenueError('not-sent', error instanceof Error ? error.message : '发送前守卫拒绝', reasonCode ? { reasonCode } : undefined);
      }

      if (signal.aborted) refuse('请求已取消');
      const sendCreds = verifySendSession();
      markAccountMutated(binding, request.symbol);

      let answer: unknown;
      try {
        answer = await requestVariationalWrite('/orders/new/market', sendCreds.token, {
          fetcher,
          address: sendCreds.rawAddress,
          signal: anySignal([signal], timeoutMs),
          body: { quote_id: quoted.quoteId, side: request.side, max_slippage: maxSlippage, is_reduce_only: request.reduceOnly },
        });
      } catch (error) {
        return handleRequestError(error, sendCreds, true, '下单', signal);
      }
      try {
        const row = record(answer, 'Variational 下单回执');
        const identity = orderIdentity(row), remoteId = identity[identity.source]!;
        if (row.status !== undefined) {
          if (typeof row.status !== 'string') throw new ShapeError('Variational 委托状态无效');
          try {
            return parseOrderRow(row, request.symbol, base!, request.clientOrderId, identity, request.side, request.quantity, quoted.instrument.instrument_type);
          } catch (inner) {
            if (!(inner instanceof MissingOrderFill || inner instanceof MissingOrderPrice)) throw inner;
          }
        } else {
          verifyOrderIdentityFields(row, base!, request.side, request.quantity, quoted.instrument.instrument_type);
        }
        return {
          clientOrderId: request.clientOrderId,
          remoteId,
          varOrderIdentity: identity,
          symbol: request.symbol,
          side: request.side,
          quantity: request.quantity,
          filledQuantity: '0',
          averagePrice: null,
          status: 'acknowledged',
          terminal: false,
          updatedAt: now(),
        };
      } catch (error) {
        throw new VenueError('uncertain', `Variational 下单回执无法确认：${describe(error)}`);
      }
    },

    async query(binding: AccountBinding, request: OrderRequest, { signal, remoteId, varOrderIdentity, varCreateWindow, varPersistedFill, varDisputedFill, expectedAssetClass }: OrderLookupOptions): Promise<OrderReport | null> {
      const base = variationalBase(request.symbol);
      if (!base) throw new VenueError('read-failed', `Variational 查单：${request.symbol} 不是有效合约`);
      if (remoteId == null) return null;
      let expectedInstrumentType: ExpectedOrderInstrumentType = expectedAssetClass === 'crypto'
        ? 'perpetual_future'
        : expectedAssetClass === 'equity' || expectedAssetClass === 'commodity' || isOilCommodityBase(base)
          ? 'perpetual_rwa_future'
          : resolvedSpecs.get(base)?.instrument.instrument_type ?? 'any-tradable';
      if (expectedInstrumentType === 'any-tradable') {
        try {
          expectedInstrumentType = (await loadTradableListing(base, signal)).instrument.instrument_type;
        } catch {
          // L212: restart recovery and delisted-contract order lookup fall back to 'any-tradable'.
        }
      }
      const creds = await requireCreds(false, binding, signal);
      return reading(async () => {
        const known = varOrderIdentity && parseVarOrderIdentity(varOrderIdentity, remoteId);
        const historySignal = anySignal([signal], HISTORY_TIMEOUT_MS);
        const filters: Record<string, string>[] = [];
        const searchFields: readonly VarOrderIdField[] = known ? [known.source, ...VAR_ORDER_ID_FIELDS.filter(key => key !== known.source && known[key] !== undefined)] : ['rfq_id', 'order_id'];
        for (const key of searchFields) if (key !== 'id') filters.push({ [key]: known?.[key] ?? remoteId });
        filters.push({ underlying: base, order_by: 'created_at', order: 'asc' });
        let incomplete: unknown;
        async function* pages(filter: Record<string, string>, beforeRequest?: () => void) {
          try {
            yield* orderHistoryPages(creds, filter, historySignal, true, beforeRequest, signal);
          } catch (error) {
            if (!known || historySignal.aborted || session.tradingCredentials()?.token !== creds.token) throw error;
            incomplete = error;
            yield { rows: [], more: false, error };
          }
        }
        const parse: ParseHistoryOrder = (row, identity) => parseOrderRow(row, request.symbol, base, request.clientOrderId, identity, request.side, request.quantity, expectedInstrumentType, 'history');
        const found = known
          ? await lookupKnownOrder(known, filters, pages, parse, varPersistedFill, varDisputedFill)
          : await lookupLegacyOrder(remoteId, base, varCreateWindow, filters, pages, parse);
        if (!found && incomplete) throw incomplete;
        if (session.tradingCredentials()?.token !== creds.token) throw new ShapeError('Variational 查单期间原账户会话失效');
        if (found?.status !== 'fill-observed') session.report(creds.revision, 'ready');
        return found;
      });
    },

    async cancel(): Promise<OrderReport> {
      throw new VenueError('not-sent', 'Variational 仅支持市价询价成交，无挂单可撤');
    },
  };
}
