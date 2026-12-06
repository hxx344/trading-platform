// Real Variational Omni connector for native cross-exchange spreads: uses the shared Web session
// (vr-token + vr-ll-token via scripts/variational-request.py). Execution strictly uses authenticated
// /api/quotes/indicative and POST /api/orders/new/market (never public 30-60s metadata/stats).
import { createHash } from 'node:crypto';
import { anySignal } from '../any-signal.mjs';
import {
  VenueError, type AccountBalanceSnapshot, type CallOptions, type ConnectorCapabilities, type NativePositionRow, type NativePositionsOptions, type NativePositionsSnapshot, type OrderLookupOptions, type OrderReport,
  type OrderRequest, type OrderStatus, type PlaceOptions, type QuoteOptions, type VenueConnector,
} from '../connector.ts';
import type { AccountBinding, AccountSnapshot, Instrument, OpenOrder, Position, Quote } from '../contracts.ts';
import { cmp, decimal, isMultiple, isZero, mul, sub, units } from '../decimal.ts';
import type { VariationalSession, VariationalTradingCredentials } from '../monitor/variational-session.ts';
import { isDedicatedCommodityBase, isDynamicNativeSymbol, knownEquityTickerOf, nativeBaseOf } from './native-symbols.ts';
import {
  VARIATIONAL_ADDRESS_PATTERN, VARIATIONAL_USER_AGENT, requestVariational, requestVariationalWrite, type VariationalFetcher,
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
const ORDER_PAGE_SIZE = 50;
const MAX_ACTIVE_ORDERS = 5_000;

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
type VarIndicativeInstrument = VarCryptoInstrument | VarRwaInstrument;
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
  return Array.isArray(payload) ? payload : list(record(payload, 'Variational 持仓').positions, 'Variational 持仓');
}

function orderRows(payload: unknown): unknown[] {
  if (Array.isArray(payload)) return payload;
  const envelope = record(payload, 'Variational 委托列表');
  if (envelope.result != null && envelope.orders != null && JSON.stringify(envelope.result) !== JSON.stringify(envelope.orders)) {
    throw new ShapeError('Variational 委托列表字段不一致');
  }
  return list(envelope.result ?? envelope.orders, 'Variational 委托列表');
}

const rowOrderId = (row: Record<string, unknown>) => checkedOrderId(row.rfq_id ?? row.order_id ?? row.id);

/** Both locations describe the same filtered list. Their counts, end flags and offsets must agree. */
function orderPage(payload: unknown, offset: number, limit: number) {
  const rows = orderRows(payload).map(item => {
    const row = record(item, 'Variational 委托记录');
    rowOrderId(row);
    return row;
  });
  if (rows.length > limit) throw new ShapeError('Variational 委托列表超过请求页大小');
  const end = offset + rows.length;
  let total: number | undefined, more: boolean | undefined;
  const invalid = (): never => { throw new ShapeError('Variational 委托分页信息无效或不一致'); };
  const expectMore = (value: boolean) => {
    if (more !== undefined && more !== value) invalid();
    more = value;
  };
  if (!Array.isArray(payload)) {
    const envelope = record(payload, 'Variational 委托列表');
    const metadata = envelope.pagination == null ? [envelope] : [envelope, record(envelope.pagination, 'Variational 委托分页')];
    for (const page of metadata) {
      if (Object.hasOwn(page, 'total')) {
        const count = page.total;
        if (typeof count !== 'number' || !Number.isSafeInteger(count) || count < 0 || (rows.length && count < end) || (total !== undefined && count !== total)) return invalid();
        total = count;
        expectMore(count > end);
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
    }
  }
  if (more === true && !rows.length) return invalid();
  return { rows, complete: more === false || !rows.length, expectedCount: total ?? (more ? end + 1 : end) };
}

function positionIdentity(inst: Record<string, unknown>, wanted?: (base: string) => boolean) {
  const base = typeof inst.underlying === 'string' ? inst.underlying.trim().toUpperCase() : '';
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
  if (typeof value === 'string') return cashAmount(value, name);
  if (typeof value === 'number' && Number.isFinite(value)) {
    const text = cashAmount(String(value), name);
    return decimal(text, sign);
  }
  throw new ShapeError(`${name}缺失或格式无效`);
}

function positiveAmountFromUnknown(value: unknown, name: string): string {
  const text = decimalFromUnknown(value, name, 'positive');
  return amount(text, name, 'positive');
}

function nonNegativeAmountFromUnknown(value: unknown, name: string): string {
  if (value === undefined || value === null || value === '') return '0';
  const text = decimalFromUnknown(value, name, 'nonnegative');
  return amount(text, name, 'nonnegative');
}

function timestampMs(value: unknown, name: string): number {
  if (typeof value === 'number' && Number.isSafeInteger(value) && value > 0) return value;
  if (typeof value === 'string' && /(?:Z|[+-]\d{2}:\d{2})$/i.test(value)) {
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed) && parsed > 0) return parsed;
  }
  throw new ShapeError(`${name}无效`);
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

/** Older responses may omit kind. A supplied non-string cannot attest to a tradable class. */
function reportedKind(value: unknown): string | null {
  if (value == null) return '';
  return typeof value === 'string' ? value.toLowerCase() : null;
}

function rwaInstrument(base: string, kind: 'equity' | 'etf'): VarRwaInstrument {
  return {
    underlying: base,
    instrument_type: 'perpetual_rwa_future',
    settlement_asset: 'USDC',
    kind,
  };
}

/** Extracts Variational underlying base and aligns with the transport 16-char upper alphanumeric allowlist. */
function variationalBase(symbol: string): string | null {
  if (!isDynamicNativeSymbol(symbol)) return null;
  const base = nativeBaseOf(symbol);
  return base !== null && base.length <= 16 ? base : null;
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
      const candidate = positiveAmountFromUnknown(side.min_qty, '最小下单量');
      minQty = minQty === null || cmp(candidate, minQty) > 0 ? candidate : minQty;
    }
    if (side.max_qty !== undefined && side.max_qty !== null) {
      const candidate = positiveAmountFromUnknown(side.max_qty, '最大下单量');
      maxQty = maxQty === null || cmp(candidate, maxQty) < 0 ? candidate : maxQty;
    }
    if (side.min_qty_tick !== undefined && side.min_qty_tick !== null) {
      const candidate = positiveAmountFromUnknown(side.min_qty_tick, '数量步长');
      step = step === null || cmp(candidate, step) > 0 ? candidate : step;
    }
  }
  const quantityStep = step ?? DEFAULT_QTY_STEP;
  const minQuantity = minQty ?? quantityStep;
  const maxQuantity = maxQty ?? DEFAULT_MAX_MARKET_QTY;
  if (cmp(minQuantity, maxQuantity) > 0) throw new ShapeError('Variational 数量上下限规则不一致');
  return { minQuantity, maxQuantity, quantityStep };
}

function maxQtyFraction(quantity: string): string {
  // Variational indicative transport requires at most 12 integer and 8 fractional digits.
  const trimmed = decimal(quantity, 'positive');
  const dot = trimmed.indexOf('.');
  if (dot < 0 || trimmed.length - dot - 1 <= 8) return trimmed;
  return trimmed.slice(0, dot + 9).replace(/\.?0+$/, '') || '0';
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
  const resolvedSpecs = new Map<string, { assetClass: 'crypto' | 'equity'; instrument: VarIndicativeInstrument }>();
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

  function handleRequestError(error: unknown, creds: VariationalTradingCredentials, mutation: boolean, verb: string): never {
    const err = error as { rejected?: boolean; blocked?: boolean; orderRejected?: boolean; message?: string; variational?: boolean };
    if (err?.orderRejected) {
      throw new VenueError('rejected', err.message || `Variational ${verb}被拒绝`);
    }
    if (err?.rejected) {
      session.report(creds.revision, 'rejected');
      throw new VenueError(mutation ? 'rejected' : 'read-failed', err.message || 'Variational 会话认证已失效，请更新 token');
    }
    const text = err?.variational && err.message ? err.message : `Variational ${verb}失败：${describe(error)}`;
    session.report(creds.revision, 'unavailable', text);
    throw new VenueError(mutation ? 'uncertain' : 'read-failed', text);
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
        session.report(creds.revision, err?.rejected ? 'rejected' : 'unavailable', err?.rejected ? '' : text);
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

  function resolveTradableListing(base: string, entry: VariationalStatsEntry, writeCache = true): { entry: VariationalStatsEntry; assetClass: 'crypto' | 'equity'; instrument: VarIndicativeInstrument } {
    if (entry.contractType !== 'perpetual') {
      throw new StatsRejectionError(`${base} 不是 Variational 可交易的加密或股票/ETF 永续合约`);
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
    const qty = maxQtyFraction(quantity);
    if (!qty || isZero(qty)) throw new VenueError('not-sent', 'Variational 询价数量超出精度或为零');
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
      const canRetryRwaKind = spec.instrument_type === 'perpetual_rwa_future' && isRwaMismatch(error);
      if (!canRetryRwaKind) {
        return handleRequestError(error, creds, false, '询价');
      }
      const altKind: 'equity' | 'etf' = spec.kind === 'equity' ? 'etf' : 'equity';
      const altSpec = rwaInstrument(base, altKind);
      try {
        raw = await sendQuote(altSpec);
        usedSpec = altSpec;
      } catch (retryError) {
        if (!allowCryptoFallback || !isRwaMismatch(retryError)) {
          return handleRequestError(retryError, creds, false, '询价');
        }
        const cryptoSpec = cryptoInstrument(base);
        try {
          raw = await sendQuote(cryptoSpec);
          usedSpec = cryptoSpec;
        } catch (cryptoRetryError) {
          return handleRequestError(cryptoRetryError, creds, false, '询价');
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
    const returnedQty = positiveAmountFromUnknown(value.qty ?? qty, '询价数量');
    if (cmp(returnedQty, qty) !== 0) throw new ShapeError('Variational 询价数量与请求不一致');
    const bid = positiveAmountFromUnknown(value.bid, 'Variational 买一价');
    const ask = positiveAmountFromUnknown(value.ask, 'Variational 卖一价');
    const markPrice = positiveAmountFromUnknown(value.mark_price, 'Variational 标记价');
    if (cmp(bid, ask) >= 0) throw new ShapeError('Variational 询价买卖价交叉');
    const sourceTime = timestampMs(value.timestamp, 'Variational 报价时间');
    const receivedAt = now();
    if (sourceTime < receivedAt - QUOTE_FRESH_MAX_AGE_MS || sourceTime > receivedAt + FUTURE_TOLERANCE_MS) {
      throw new ShapeError('Variational 询价时间无效或已过期');
    }
    const quoteId = typeof value.quote_id === 'string' && value.quote_id.length > 0 && value.quote_id.length <= 128
      ? value.quote_id
      : (() => { throw new ShapeError('Variational 缺少 quote_id'); })();
    const limits = parseQtyLimits(value);
    if (usedSpec !== spec) {
      if (usedSpec.instrument_type === 'perpetual_rwa_future') setBounded(rwaKindCache, base, usedSpec.kind);
      setBounded(resolvedSpecs, base, { assetClass: usedSpec.instrument_type === 'perpetual_future' ? 'crypto' : 'equity', instrument: usedSpec });
    }
    return { quoteId, bid, ask, markPrice, sourceTime, receivedAt, limits, instrument: usedSpec };
  }

  function matchesOrderInstrument(inst: Record<string, unknown>, expectedInstrumentType: ExpectedOrderInstrumentType): boolean {
    const kind = reportedKind(inst.kind);
    const supplied = inst.instrument_type;
    if (inst.settlement_asset !== undefined && inst.settlement_asset !== 'USDC') return false;
    if (supplied !== undefined && expectedInstrumentType !== 'any-tradable' && supplied !== expectedInstrumentType) return false;
    const type = supplied === undefined ? expectedInstrumentType : supplied;
    if (type === 'perpetual_future') return kind === '' || kind === 'crypto';
    if (type === 'perpetual_rwa_future') return kind === '' || kind === 'equity' || kind === 'etf';
    return supplied === undefined && (kind === '' || kind === 'crypto' || kind === 'equity' || kind === 'etf');
  }

  function parseOrderRow(rawRow: unknown, symbol: string, base: string, clientOrderId: string, expectedRemoteId: string | null, expectedSide?: 'buy' | 'sell', expectedQuantity?: string, expectedInstrumentType: ExpectedOrderInstrumentType = 'perpetual_future'): OrderReport {
    const row = record(rawRow, 'Variational 委托回报');
    const inst = row.instrument && typeof row.instrument === 'object' ? record(row.instrument, '合约') : null;
    const underlying = typeof row.underlying === 'string' ? row.underlying : typeof inst?.underlying === 'string' ? inst.underlying : null;
    if (underlying !== null && underlying !== base) throw new ShapeError('Variational 委托回报合约与请求不一致');
    if (inst && !matchesOrderInstrument(inst, expectedInstrumentType)) {
      throw new ShapeError('Variational 委托回报合约类型与请求不一致');
    }
    const rawId = row.rfq_id ?? row.order_id ?? row.id;
    const remoteId = checkedOrderId(rawId, expectedRemoteId);
    const side = row.side ?? expectedSide;
    if (side !== 'buy' && side !== 'sell') throw new ShapeError('Variational 委托方向无效');
    if (expectedSide !== undefined && side !== expectedSide) throw new ShapeError('Variational 委托回报方向与请求不一致');
    const quantity = row.qty !== undefined || row.quantity !== undefined || row.order_qty !== undefined
      ? positiveAmountFromUnknown(row.qty ?? row.quantity ?? row.order_qty, '委托数量')
      : (expectedQuantity ?? (() => { throw new ShapeError('Variational 委托数量缺失'); })());
    if (expectedQuantity !== undefined && cmp(quantity, expectedQuantity) !== 0) {
      throw new ShapeError('Variational 委托回报数量与请求不一致');
    }
    const statusRaw = typeof row.status === 'string' ? row.status.toLowerCase() : null;
    const status = statusRaw ? (TERMINAL_STATUS[statusRaw] ?? WORKING_STATUS[statusRaw]) : undefined;
    if (!status) throw new ShapeError(`Variational 委托状态 ${String(row.status).slice(0, 32)} 无法识别`);
    const terminal = statusRaw ? Object.hasOwn(TERMINAL_STATUS, statusRaw) : false;
    const rawFilled = row.filled_qty ?? row.executed_qty ?? row.filledQty;
    const filledQuantity = rawFilled !== undefined && rawFilled !== null
      ? nonNegativeAmountFromUnknown(rawFilled, '成交数量')
      : status === 'filled' ? quantity : '0';
    if (cmp(filledQuantity, quantity) > 0) throw new ShapeError('Variational 成交数量超过委托数量');
    if (status === 'filled' && cmp(filledQuantity, quantity) !== 0) throw new ShapeError('Variational 已成交委托成交数量不足');
    const rawPrice = row.execution_price ?? row.avg_price ?? row.price ?? row.fill_price;
    const averagePrice = isZero(filledQuantity)
      ? null
      : (rawPrice !== undefined && rawPrice !== null && rawPrice !== '' ? optionalPrice(decimalFromUnknown(rawPrice, '成交均价', 'positive'), '成交均价') : null);
    if (!isZero(filledQuantity) && averagePrice === null) throw new ShapeError('Variational 有成交但没有成交均价');
    const updatedRaw = row.updated_at ?? row.executed_at ?? row.created_at ?? row.timestamp;
    const updatedAt = updatedRaw !== undefined && updatedRaw !== null ? timestampMs(updatedRaw, '委托更新时间') : now();
    return { clientOrderId, remoteId, symbol, side, quantity, filledQuantity, averagePrice, status, terminal, updatedAt };
  }

  async function reading<T>(work: () => Promise<T>): Promise<T> {
    try { return await work(); }
    catch (error) {
      if (error instanceof ShapeError) throw new VenueError('read-failed', `Variational 应答无法使用：${error.message}`);
      throw error;
    }
  }

  async function readOrders(creds: VariationalTradingCredentials, query: URLSearchParams, signal: AbortSignal): Promise<unknown> {
    try {
      return await requestVariational(`/orders/v2?${query}`, creds.token, { fetcher, address: creds.rawAddress, signal: anySignal([signal], timeoutMs) });
    } catch (error) {
      return handleRequestError(error, creds, false, '委托读取');
    }
  }

  type HistoryProgress = { offset: number; firstId: string; lastId: string; expectedCount: number; active: Map<number, string> };
  const accountProgress = new Map<string, HistoryProgress>();
  const orderProgress = new Map<string, HistoryProgress>();

  function readHistoryPage(creds: VariationalTradingCredentials, base: string, offset: number, limit: number, signal: AbortSignal) {
    signal.throwIfAborted();
    const query = new URLSearchParams({ underlying: base, order_by: 'created_at', order: 'asc', limit: String(limit), offset: String(offset) });
    return readOrders(creds, query, signal).then(payload => orderPage(payload, offset, limit));
  }

  /** Reuse the oldest-first prefix only while its endpoints and all previously working orders are still at their original offsets. */
  async function* orderHistoryPages(creds: VariationalTradingCredentials, base: string, parentSignal: AbortSignal, lookupId?: string): AsyncGenerator<Record<string, unknown>[]> {
    const signal = anySignal([parentSignal], timeoutMs);
    const cache = lookupId === undefined ? accountProgress : orderProgress;
    const key = JSON.stringify([creds.address, creds.credentialVersion, base, lookupId]);
    const prior = cache.get(key);
    const seen = new Set<string>();
    const active = new Map<number, string>();
    let expectedCount = 0, offset = 0, firstId = '';
    if (prior) {
      const anchors = new Map(prior.active);
      anchors.set(0, prior.firstId);
      anchors.set(prior.offset - 1, prior.lastId);
      const observed: Record<string, unknown>[] = [];
      let valid = true;
      for (const [at, id] of anchors) {
        const page = await readHistoryPage(creds, base, at, 1, signal);
        const row = page.rows[0];
        if (!row || rowOrderId(row) !== id) { valid = false; break; }
        if (prior.active.has(at) && !Object.hasOwn(TERMINAL_STATUS, String(row.status).toLowerCase())) {
          active.set(at, id);
          observed.push(row);
        }
        seen.add(id);
        expectedCount = Math.max(expectedCount, page.expectedCount);
      }
      if (valid) {
        offset = prior.offset;
        firstId = prior.firstId;
        expectedCount = Math.max(expectedCount, prior.expectedCount);
        if (observed.length) yield observed;
      } else {
        if (cache.get(key) === prior) cache.delete(key);
        active.clear(); seen.clear(); expectedCount = 0;
      }
    }
    for (;;) {
      const pageData = await readHistoryPage(creds, base, offset, ORDER_PAGE_SIZE, signal);
      expectedCount = Math.max(expectedCount, pageData.expectedCount);
      for (const [index, row] of pageData.rows.entries()) {
        const id = rowOrderId(row);
        if (seen.has(id)) throw new ShapeError('Variational 委托分页重复，无法确认列表完整');
        seen.add(id);
        if (lookupId === undefined && !Object.hasOwn(TERMINAL_STATUS, String(row.status).toLowerCase())) active.set(offset + index, id);
      }
      if (active.size > MAX_ACTIVE_ORDERS) throw new ShapeError('Variational 活动委托数量超过核对上限');
      if (!firstId && pageData.rows.length) firstId = rowOrderId(pageData.rows[0]);
      offset += pageData.rows.length;
      if (pageData.rows.length) yield pageData.rows;
      if (pageData.complete && offset < expectedCount) {
        cache.delete(key);
        throw new ShapeError('Variational 委托列表尚有后续记录却提前结束');
      }
      // A lookup returning from the yield has found its order. Only cache pages the consumer finished checking.
      if (offset >= ORDER_PAGE_SIZE * 2 && pageData.rows.length) {
        const lastId = rowOrderId(pageData.rows[pageData.rows.length - 1]);
        setBounded(cache, key, { offset, firstId, lastId, expectedCount, active: new Map(active) });
      }
      if (pageData.complete) return;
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

    account: (binding: AccountBinding, symbols: readonly string[], { signal }: CallOptions) => reading(async (): Promise<AccountSnapshot> => {
      if (symbols.length === 0) throw new VenueError('read-failed', 'Variational 账户快照的合约无效');
      const time = now();
      const liveStatsEntries = statsCache && time < statsCache.expiresAt && time >= statsCache.expiresAt - STATS_CACHE_TTL_MS
        ? statsCache.entries
        : null;
      const wantedBases = new Map<string, { symbol: string; expectedInstrumentType: ExpectedOrderInstrumentType }>();
      for (const symbol of symbols) {
        const base = variationalBase(symbol);
        if (!base) throw new VenueError('read-failed', 'Variational 账户快照的合约无效');
        const cachedEntry = statsLookup?.(base) ?? liveStatsEntries?.get(base);
        const expectedInstrumentType: ExpectedOrderInstrumentType = cachedEntry
          ? resolveTradableListing(base, cachedEntry).instrument.instrument_type
          : 'any-tradable';
        wantedBases.set(base, { symbol, expectedInstrumentType });
      }
      const creds = await requireCreds(false, binding, signal);
      // Include every status because each supported spelling can identify a working order.
      const ordersByBase = await Promise.all([...wantedBases.entries()].map(async ([base, wanted]) => {
        const active: OpenOrder[] = [];
        for await (const page of orderHistoryPages(creds, base, signal)) {
          for (const row of page) {
            const statusRaw = typeof row.status === 'string' ? row.status.toLowerCase() : '';
            if (Object.hasOwn(TERMINAL_STATUS, statusRaw)) continue;
            const inst = row.instrument && typeof row.instrument === 'object' ? record(row.instrument, '委托合约') : null;
            const underlying = typeof row.underlying === 'string' ? row.underlying : typeof inst?.underlying === 'string' ? inst.underlying : null;
            if (!underlying) throw new ShapeError('Variational 活动委托缺少标的');
            if (underlying !== base) continue;
            if (inst?.instrument_type === 'perpetual_rwa_future' && knownEquityTickerOf(underlying) !== underlying) continue;
            if (inst && !matchesOrderInstrument(inst, wanted.expectedInstrumentType)) continue;
            if (!Object.hasOwn(WORKING_STATUS, statusRaw)) throw new ShapeError(`Variational 活动委托状态 ${statusRaw.slice(0, 24)} 无法识别`);
            const remoteId = checkedOrderId(row.rfq_id ?? row.order_id ?? row.id);
            active.push({ symbol: wanted.symbol, clientOrderId: null, remoteId });
          }
        }
        return active;
      }));
      let rawPositions: unknown;
      try {
        // A working order may fill during pagination. Read its position after all order pages.
        rawPositions = await requestVariational('/positions', creds.token, { fetcher, address: creds.rawAddress, signal: anySignal([signal], timeoutMs) });
      } catch (error) {
        return handleRequestError(error, creds, false, '账户读取');
      }
      session.report(creds.revision, 'ready');
      const posList = positionRows(rawPositions);
      const positions: Position[] = [];
      const seenPositions = new Set<string>();
      for (const item of posList) {
        const outer = record(item, '持仓记录');
        const info = outer.position_info && typeof outer.position_info === 'object' ? record(outer.position_info, '持仓信息') : outer;
        const inst = record(info.instrument, '持仓合约');
        const identity = positionIdentity(inst, base => wantedBases.has(base));
        if (!identity) continue;
        const { base, instrumentType: instType } = identity, wanted = wantedBases.get(base)!;
        const rawKind = reportedKind(inst.kind);
        if (wanted.expectedInstrumentType !== 'any-tradable' && instType !== wanted.expectedInstrumentType) continue;
        if (rawKind === null) throw new ShapeError('Variational 持仓合约类别无效');
        if (instType === 'perpetual_future') {
          if (rawKind !== '' && rawKind !== 'crypto') continue;
          setBounded(resolvedSpecs, base, { assetClass: 'crypto', instrument: cryptoInstrument(base) });
        } else if (instType === 'perpetual_rwa_future') {
          if (knownEquityTickerOf(base) !== base) continue;
          if (rawKind !== '' && rawKind !== 'equity' && rawKind !== 'etf') continue;
          if (rawKind === 'equity' || rawKind === 'etf') {
            setBounded(rwaKindCache, base, rawKind);
            setBounded(resolvedSpecs, base, { assetClass: 'equity', instrument: rwaInstrument(base, rawKind) });
          } else {
            setBounded(resolvedSpecs, base, { assetClass: 'equity', instrument: rwaInstrument(base, rwaKindCache.get(base) ?? 'equity') });
          }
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
      return { venue: 'variational', accountId: creds.address, positionModes, positions, openOrders: ordersByBase.flat(), receivedAt: now() };
    }),

    nativePositions: (binding: AccountBinding, { signal, symbols }: NativePositionsOptions) => reading(async (): Promise<NativePositionsSnapshot> => {
      const restricted = symbols !== undefined;
      let wantedSet: Set<string> | null = null;
      if (restricted) {
        if (symbols.length === 0 || symbols.some(symbol => variationalBase(symbol) === null)) {
          throw new VenueError('read-failed', 'Variational 原生持仓的合约无效');
        }
        wantedSet = new Set(symbols);
      }
      const creds = await requireCreds(false, binding, signal);
      let rawPositions: unknown;
      try {
        rawPositions = await requestVariational('/positions', creds.token, { fetcher, address: creds.rawAddress, signal: anySignal([signal], timeoutMs) });
      } catch (error) {
        return handleRequestError(error, creds, false, '持仓读取');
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
        const rawKind = reportedKind(inst.kind);
        if (rawKind === null) throw new ShapeError('Variational 持仓合约类别无效');

        if (wantedSet) {
          if (instType !== 'perpetual_future' && instType !== 'perpetual_rwa_future') continue;
          const symbol = `${rawUnderlying}USDT`;
          if (!variationalBase(symbol) || !wantedSet.has(symbol)) continue;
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
            if (knownEquityTickerOf(rawUnderlying) !== rawUnderlying) continue;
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

        if (!['perpetual_future', 'perpetual_rwa_future', 'perpetual_cfd', 'swap'].includes(instType)) continue;
        if (!rawUnderlying || rawUnderlying === 'USDT' || isDedicatedCommodityBase(rawUnderlying)) continue;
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
        return handleRequestError(error, creds, false, '账户资产读取');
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

      const expectedSpec = (targetClass: 'crypto' | 'equity'): VarIndicativeInstrument => {
        if (targetClass === 'crypto') return cryptoInstrument(base!);
        if (knownEquityTickerOf(base!) !== base!) {
          refuse(`${base} 未通过 1:1 股票/ETF 永续核对，暂不支持原生跨所交易`);
        }
        const cached = resolvedSpecs.get(base!);
        return cached?.instrument.instrument_type === 'perpetual_rwa_future'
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
          throw new VenueError('not-sent', error instanceof Error ? `Variational 委托未发送：${error.message}` : 'Variational 委托未发送：合约目录校验失败');
        }
        const cached = resolvedSpecs.get(base!);
        if (expectedAssetClass !== undefined) {
          spec = expectedSpec(expectedAssetClass);
        } else if (cached) {
          spec = cached.instrument;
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
        if (error instanceof VenueError) throw new VenueError('not-sent', error.message);
        throw new VenueError('not-sent', `Variational 发送前询价失败：${describe(error)}`);
      }
      if (!isMultiple(request.quantity, quoted.limits.quantityStep)) {
        refuse(`数量 ${request.quantity} 不是最新步长 ${quoted.limits.quantityStep} 的整数倍`);
      }
      if (cmp(request.quantity, quoted.limits.minQuantity) < 0 || cmp(request.quantity, quoted.limits.maxQuantity) > 0) {
        refuse(`数量须在 ${quoted.limits.minQuantity} 至 ${quoted.limits.maxQuantity} 之间`);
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

      try { beforeSend(); }
      catch (error) { throw new VenueError('not-sent', error instanceof Error ? error.message : '发送前守卫拒绝'); }

      let sendCreds: VariationalTradingCredentials | null;
      try { sendCreds = session.tradingCredentials(); }
      catch { throw new VenueError('not-sent', 'Variational 委托未发送：无法核对当前会话'); }
      // A same-wallet renewal keeps the account binding. A quote obtained with a different token cannot be reused.
      if (!sendCreds || sendCreds.address !== binding.accountId || sendCreds.address !== creds.address
        || sendCreds.credentialVersion !== binding.credentialVersion || sendCreds.credentialVersion !== creds.credentialVersion
        || sendCreds.token !== creds.token) {
        throw new VenueError('not-sent', 'Variational 委托未发送：当前会话与账户绑定或询价身份不一致');
      }

      let answer: unknown;
      try {
        answer = await requestVariationalWrite('/orders/new/market', sendCreds.token, {
          fetcher,
          address: sendCreds.rawAddress,
          signal: anySignal([signal], timeoutMs),
          body: { quote_id: quoted.quoteId, side: request.side, max_slippage: maxSlippage, is_reduce_only: request.reduceOnly },
        });
      } catch (error) {
        return handleRequestError(error, sendCreds, true, '下单');
      }
      try {
        const row = record(answer, 'Variational 下单回执');
        const remoteId = checkedOrderId(row.rfq_id ?? row.order_id ?? row.id);
        if (typeof row.status === 'string') {
          try {
            return parseOrderRow(row, request.symbol, base!, request.clientOrderId, remoteId, request.side, request.quantity, quoted.instrument.instrument_type);
          } catch (inner) {
            if (!(inner instanceof ShapeError)) throw inner;
          }
        }
        return {
          clientOrderId: request.clientOrderId,
          remoteId,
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

    async query(binding: AccountBinding, request: OrderRequest, { signal, remoteId, expectedAssetClass }: OrderLookupOptions): Promise<OrderReport | null> {
      const base = variationalBase(request.symbol);
      if (remoteId == null || !base) return null;
      let expectedInstrumentType: ExpectedOrderInstrumentType = expectedAssetClass === 'crypto'
        ? 'perpetual_future'
        : expectedAssetClass === 'equity'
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
      const reportOnPage = (items: unknown[]): OrderReport | null => {
        const matches = items.filter(item => {
          const row = record(item, 'Variational 委托记录');
          return [row.rfq_id, row.order_id, row.id].some(id => id != null && checkedOrderId(id) === remoteId);
        });
        if (matches.length > 1) throw new ShapeError(`Variational 同一委托编号 ${remoteId} 返回多条记录`);
        return matches.length ? parseOrderRow(matches[0], request.symbol, base, request.clientOrderId, remoteId, request.side, request.quantity, expectedInstrumentType) : null;
      };
      const raw = await readOrders(creds, new URLSearchParams({ rfq_id: remoteId }), signal);
      session.report(creds.revision, 'ready');
      return reading(async () => {
        const exact = orderPage(raw, 0, ORDER_PAGE_SIZE);
        const direct = reportOnPage(exact.rows);
        if (direct) return direct;
        for await (const page of orderHistoryPages(creds, base, signal, remoteId)) {
          const found = reportOnPage(page);
          if (found) return found;
        }
        if (exact.expectedCount > exact.rows.length) throw new ShapeError('Variational 原编号查询仍有后续记录');
        return null;
      });
    },

    async cancel(): Promise<OrderReport> {
      throw new VenueError('not-sent', 'Variational 仅支持市价询价成交，无挂单可撤');
    },
  };
}
