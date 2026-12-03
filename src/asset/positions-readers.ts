// Copied from project_aggregation modules/asset/lib/positions-readers.ts at 7745181 (same as 0014655).
// Changes: signing and response imports point at src/vendor and ./sources; the Aster signature uses this repository's
// src/aster/eip712.ts signAsterMessage (the same EIP-712 domain and Message type ethers' signTypedData signs, see
// ./sources/aster.ts) instead of an ethers Wallet. Permission failures use PositionsPermissionError so the fill
// refresh can stop. Binance Options adds a fixed read-only EAPI position endpoint.
import { binanceSignedQuery } from '../vendor/binance.mjs';
import { bybitAuthHeaders } from '../vendor/bybit.mjs';
import { okxAuthHeaders } from '../vendor/okx.mjs';
import { readJsonResponse } from '../vendor/response.mjs';
import { nextAsterNonce, validateAsterWallet } from './sources/aster.ts';
import type { AsterCredential } from './sources/aster.ts';
import { signAsterMessage } from '../aster/eip712.ts';
import { readBinanceSignedResponse, readBinanceWallet } from './sources/binance-wallet.ts';
import type { BinanceCredential, BybitCredential } from './sources/exchanges.ts';
import { okxAccessDenied, type OkxCredential } from './sources/okx.ts';
import { BINANCE_OPTIONS_SCOPE } from './positions-catalog.ts';
import type { Position } from './positions-types.ts';
import type { Credentials } from './validation.ts';
import { absolute, bybitReadOnly, decimal, isZero, multiplyDecimals, optionalDecimal, position, positionId, record, rows, text, timestamp, uniquePositions, POSITIONS_FAILED, POSITIONS_INVALID, PositionsPermissionError } from './positions-values.ts';
import { anySignal } from '../any-signal.mjs';

type Fetcher = typeof fetch;
type Json = Record<string, unknown>;
const BYBIT_HOSTS = { global: 'https://api.bybit.com', nl: 'https://api.bybit.nl', tr: 'https://api.bybit-tr.com', kz: 'https://api.bybit.kz', ge: 'https://api.bybitgeorgia.ge', ae: 'https://api.bybit.ae', eu: 'https://api.bybit.eu' };
const ENDPOINTS = {
  binance: new Set(['/api/v3/account', '/sapi/v1/account/apiRestrictions', '/fapi/v3/positionRisk', '/papi/v1/um/positionRisk', '/fapi/v1/exchangeInfo',
    '/dapi/v1/positionRisk', '/papi/v1/cm/positionRisk', '/dapi/v1/exchangeInfo', '/eapi/v1/position',
    '/fapi/v1/userTrades', '/papi/v1/um/userTrades', '/fapi/v1/income', '/papi/v1/um/income']),
  bybit: new Set(['/v5/user/query-api', '/v5/position/list', '/v5/market/instruments-info', '/v5/account/transaction-log']),
  okx: new Set(['/api/v5/account/config', '/api/v5/account/positions', '/api/v5/public/instruments', '/api/v5/trade/fills-history', '/api/v5/account/bills-archive']),
  aster: new Set(['/fapi/v3/positionRisk', '/fapi/v3/exchangeInfo']),
};

async function getJson(url: string, headers: Record<string, string>, fetcher: Fetcher, signal?: AbortSignal,
  signed: boolean | ((limit: AbortSignal) => Promise<void>) = false): Promise<unknown> {
  try {
    const limit = anySignal([signal], 10_000);
    const response = await fetcher(url, { method: 'GET', headers, redirect: 'manual', cache: 'no-store', signal: limit });
    if (typeof signed === 'function') {
      const payload = await readBinanceSignedResponse(response, limit, 2_000_000, () => signed(limit));
      limit.throwIfAborted();
      return payload;
    }
    if (signed && !response.redirected && okxAccessDenied(response.status)) {
      void response.body?.cancel().catch(() => {});
      throw new PositionsPermissionError();
    }
    if (response.redirected || (!response.ok && !(signed && response.status === 400))) throw new Error();
    const payload = await readJsonResponse(response, { maxBytes: 2_000_000, signal: limit });
    if (signed && payload && typeof payload === 'object' && 'code' in payload && okxAccessDenied(response.status, payload.code)) throw new PositionsPermissionError();
    if (!response.ok) throw new Error();
    return payload;
  } catch (error) {
    if (error instanceof PositionsPermissionError) throw error;
    throw new Error(POSITIONS_FAILED);
  }
}

/** Every authenticated request is a fixed GET; callers cannot supply hosts or write paths. */
export async function positionsGet(exchange: 'binance' | 'bybit' | 'okx', credential: BinanceCredential | BybitCredential | OkxCredential,
  path: string, params: URLSearchParams, fetcher: Fetcher = fetch, signal?: AbortSignal): Promise<unknown> {
  if (!ENDPOINTS[exchange].has(path)) throw new Error('仅允许只读仓位接口');
  const c = credential; const query = new URLSearchParams(params); const headers: Record<string, string> = {};
  let host: string; let payload: unknown;
  if (exchange === 'binance') {
    host = path.startsWith('/sapi/') || path === '/api/v3/account' ? 'https://api.binance.com' : path.startsWith('/papi/') ? 'https://papi.binance.com'
      : path.startsWith('/dapi/') ? 'https://dapi.binance.com' : path === '/eapi/v1/position' ? 'https://eapi.binance.com' : 'https://fapi.binance.com';
    let search = query.toString();
    if (!path.endsWith('/exchangeInfo')) {
      try {
        const signed = binanceSignedQuery(c as BinanceCredential, query, { timestamp: String(Date.now()), recvWindow: '10000' });
        search = signed.query; Object.assign(headers, signed.headers);
      } catch { throw new Error(POSITIONS_FAILED); }
    }
    const recheck = path.endsWith('/exchangeInfo') ? false : (limit: AbortSignal) => binancePermission(c as BinanceCredential, fetcher, limit);
    payload = await getJson(host + path + (search ? '?' + search : ''), headers, fetcher, signal, recheck);
    if (!Array.isArray(payload) && Object.hasOwn(record(payload), 'code')) throw new Error(POSITIONS_FAILED);
    return payload;
  }
  if (exchange === 'bybit') {
    const region = (c as BybitCredential).region;
    if (!Object.hasOwn(BYBIT_HOSTS, region)) throw new Error(POSITIONS_FAILED);
    host = BYBIT_HOSTS[region];
    if (!path.startsWith('/v5/market/')) {
      try { Object.assign(headers, bybitAuthHeaders(c as BybitCredential, { timestamp: String(Date.now()), recvWindow: '10000', payload: query.toString() })); }
      catch { throw new Error(POSITIONS_FAILED); }
    }
    const data = record(await getJson(host + path + (query.size ? '?' + query : ''), headers, fetcher, signal));
    if (data.retCode !== 0) throw new Error(POSITIONS_FAILED);
    return record(data.result);
  }
  host = 'https://openapi.okx.com';
  const requestPath = path + (query.size ? '?' + query : '');
  const signed = !path.startsWith('/api/v5/public/');
  if (signed) {
    try { Object.assign(headers, okxAuthHeaders(c as OkxCredential, { timestamp: new Date().toISOString(), method: 'GET', requestPath })); }
    catch { throw new Error(POSITIONS_FAILED); }
  }
  const data = record(await getJson(host + requestPath, headers, fetcher, signal, signed));
  if (data.code !== '0') throw new Error(POSITIONS_FAILED);
  return rows(data.data);
}

function signedQuantity(row: Json, field: string, sideField: string): { quantity: string; side: Position['side'] } | null {
  const quantity = decimal(row[field]); if (isZero(quantity)) return null;
  const side = row[sideField];
  if (!['BOTH', 'LONG', 'SHORT', 'net', 'long', 'short'].includes(String(side))) throw new Error(POSITIONS_INVALID);
  if (side === 'LONG' || side === 'long') { if (quantity.startsWith('-')) throw new Error(POSITIONS_INVALID); return { quantity, side: 'long' }; }
  if (side === 'SHORT' || side === 'short') return { quantity, side: 'short' };
  return { quantity, side: quantity.startsWith('-') ? 'short' : 'long' };
}

// Only held instruments are validated: an unrelated listing must not invalidate the account snapshot.
const instrumentsOf = (metadata: unknown) => new Map(rows(record(metadata).symbols).map(item => [item.symbol, item]));

const CATALOG_TTL = 10 * 60_000;
const MAX_SYMBOL_INSTRUMENTS = 512;
type CatalogValue = { metadata: unknown; symbols: Set<unknown>; expires: number; invalid?: boolean };
type CatalogSlot = { value?: CatalogValue; pending?: Promise<CatalogValue> };
const catalogs = new WeakMap<Fetcher, Map<string, CatalogSlot>>();
type InstrumentValue = { raw: unknown; expires: number; invalid?: boolean };
type InstrumentSlot = { value?: InstrumentValue; pending?: Promise<InstrumentValue> };
const symbolInstruments = new WeakMap<Fetcher, Map<string, InstrumentSlot>>();

async function cachedInstrument<T>(fetcher: Fetcher, key: string, load: () => Promise<unknown>, parse: (raw: unknown) => T): Promise<T> {
  let store = symbolInstruments.get(fetcher);
  if (!store) { store = new Map(); symbolInstruments.set(fetcher, store); }
  let slot = store.get(key);
  if (!slot) {
    if (store.size >= MAX_SYMBOL_INSTRUMENTS) {
      const oldest = store.keys().next().value;
      if (oldest !== undefined) store.delete(oldest);
    }
    slot = {}; store.set(key, slot);
  } else {
    store.delete(key);
    store.set(key, slot);
  }
  const cached = slot.value;
  if (cached && cached.expires > Date.now()) {
    try { return parse(cached.raw); }
    catch { cached.invalid = true; slot.value = undefined; }
  }
  slot.value = undefined;
  const current = slot;
  current.pending ??= load().then(raw => ({ raw, expires: Date.now() + CATALOG_TTL })).finally(() => { current.pending = undefined; });
  const loaded = await current.pending;
  try {
    const parsed = parse(loaded.raw);
    if (!loaded.invalid) current.value = loaded;
    return parsed;
  } catch (error) {
    loaded.invalid = true;
    if (current.value === loaded) current.value = undefined;
    throw error;
  }
}
/** Public catalogs are shared for 10 minutes only after the held positions normalize successfully. A missing or invalid
 * held entry evicts the cached copy. Each read loads at most once, sharing in-flight loads; fresh failures stay invalid. */
async function catalog(fetcher: Fetcher, key: string, held: unknown[], load: () => Promise<unknown>,
  normalize: (metadata: unknown) => Position[]): Promise<Position[]> {
  let store = catalogs.get(fetcher);
  if (!store) { store = new Map(); catalogs.set(fetcher, store); }
  let slot = store.get(key);
  if (!slot) { slot = {}; store.set(key, slot); }
  const cached = slot.value;
  if (cached && cached.expires > Date.now() && held.every(symbol => cached.symbols.has(symbol))) {
    try { return normalize(cached.metadata); }
    catch { cached.invalid = true; slot.value = undefined; }
  }
  slot.value = undefined;
  const current = slot;
  current.pending ??= load().then(metadata => ({
    metadata, symbols: new Set(instrumentsOf(metadata).keys()), expires: Date.now() + CATALOG_TTL,
  })).finally(() => { current.pending = undefined; });
  const loaded = await current.pending;
  try {
    const result = normalize(loaded.metadata);
    // A successful waiter must not restore a copy another waiter already rejected.
    if (!loaded.invalid) current.value = loaded;
    return result;
  } catch (error) {
    loaded.invalid = true;
    if (current.value === loaded) current.value = undefined;
    throw error;
  }
}

function normalizeLinear(data: unknown, metadata: unknown): Position[] {
  const instruments = instrumentsOf(metadata);
  return uniquePositions(rows(data).flatMap(row => {
    const parsed = signedQuantity(row, 'positionAmt', 'positionSide'); if (!parsed) return [];
    const symbol = text(row.symbol), instrument = instruments.get(symbol); if (!instrument) throw new Error(POSITIONS_INVALID);
    const base = text(instrument.baseAsset), quote = text(instrument.quoteAsset), settlement = text(instrument.marginAsset);
    const result = position(symbol, parsed.side, parsed.quantity, base);
    return [{ ...result, positionSide: row.positionSide === 'BOTH' ? 'net' : row.positionSide === 'LONG' ? 'long' : 'short', contractSize: '1', entryPrice: optionalDecimal(row.entryPrice), markPrice: optionalDecimal(row.markPrice),
      notional: row.notional === undefined ? null : absolute(decimal(row.notional)), unrealizedPnl: optionalDecimal(row.unRealizedProfit),
      leverage: optionalDecimal(row.leverage), liquidationPrice: optionalDecimal(row.liquidationPrice),
      priceCurrency: quote, notionalCurrency: quote, pnlCurrency: settlement,
      marginMode: typeof row.marginType === 'string' ? text(row.marginType) : null, sourceUpdatedAt: timestamp(row.updateTime) }];
  }));
}

export type BinanceScope = 'um' | 'pm-um' | 'cm' | 'pm-cm' | typeof BINANCE_OPTIONS_SCOPE;
async function binancePermission(c: BinanceCredential, fetcher: Fetcher, signal?: AbortSignal) {
  try { await readBinanceWallet(c, { kind: 'permissions' }, fetcher, anySignal([signal], 10_000)); }
  catch (error) { if (error instanceof PositionsPermissionError) throw error; throw new Error(POSITIONS_FAILED); }
}
async function bybitPermission(c: BybitCredential, fetcher: Fetcher, signal?: AbortSignal) {
  const info = record(await positionsGet('bybit', c, '/v5/user/query-api', new URLSearchParams(), fetcher, signal));
  if (!bybitReadOnly(info.readOnly)) throw new PositionsPermissionError();
}
async function okxPermission(c: OkxCredential, fetcher: Fetcher, signal?: AbortSignal) {
  const config = rows(await positionsGet('okx', c, '/api/v5/account/config', new URLSearchParams(), fetcher, signal));
  if (config.length !== 1 || config[0].perm !== 'read_only') throw new PositionsPermissionError();
}
export async function verifyAssetPermission(c: Credentials, fetcher: Fetcher, signal: AbortSignal) {
  switch (c.exchange) {
    case 'binance': return binancePermission(c, fetcher, signal);
    case 'bybit': return bybitPermission(c, fetcher, signal);
    case 'okx': return okxPermission(c, fetcher, signal);
    default: throw new Error(POSITIONS_INVALID);
  }
}
export async function readBinancePositions(c: BinanceCredential, fetcher: Fetcher = fetch, signal?: AbortSignal, scope: BinanceScope = 'um', authorized?: () => void): Promise<Position[]> {
  if (authorized) authorized(); else await binancePermission(c, fetcher, signal);
  if (scope === BINANCE_OPTIONS_SCOPE) {
    const data = await positionsGet('binance', c, '/eapi/v1/position', new URLSearchParams(), fetcher, signal);
    return normalizeBinanceOptions(data);
  }
  const coinMargined = scope === 'cm' || scope === 'pm-cm', portfolioMargin = scope.startsWith('pm-');
  const path = portfolioMargin ? '/papi/v1/' + (coinMargined ? 'cm' : 'um') + '/positionRisk' : coinMargined ? '/dapi/v1/positionRisk' : '/fapi/v3/positionRisk';
  const data = await positionsGet('binance', c, path, new URLSearchParams(), fetcher, signal);
  const held = rows(data).filter(row => !isZero(decimal(row.positionAmt))).map(row => row.symbol);
  if (!held.length) return [];
  const catalogPath = coinMargined ? '/dapi/v1/exchangeInfo' : '/fapi/v1/exchangeInfo';
  const result = await catalog(fetcher, 'binance' + catalogPath, held,
    () => positionsGet('binance', c, catalogPath, new URLSearchParams(), fetcher, signal),
    metadata => coinMargined ? normalizeBinanceInverse(data, metadata) : normalizeLinear(data, metadata));
  return portfolioMargin ? result.map(item => ({ ...item, marginMode: 'portfolio' })) : result;
}

function normalizeBinanceOptions(data: unknown): Position[] {
  return uniquePositions(rows(data).flatMap(row => {
    const quantity = decimal(row.quantity);
    if (isZero(quantity)) return [];
    const short = quantity.startsWith('-');
    if (row.side !== (short ? 'SHORT' : 'LONG')) throw new Error(POSITIONS_INVALID);
    const symbol = text(row.symbol), currency = text(row.quoteAsset);
    if (!/^[A-Z0-9]{1,20}$/.test(currency)) throw new Error(POSITIONS_INVALID);
    const side = short ? 'short' : 'long';
    return [{ ...position(symbol, side, quantity, 'contracts'), positionSide: side,
      entryPrice: optionalDecimal(row.entryPrice), markPrice: optionalDecimal(row.markPrice),
      unrealizedPnl: optionalDecimal(row.unrealizedPNL), priceCurrency: currency, pnlCurrency: currency,
      sourceUpdatedAt: timestamp(row.time) }];
  }));
}

function normalizeBinanceInverse(data: unknown, metadata: unknown): Position[] {
  const instruments = instrumentsOf(metadata);
  return uniquePositions(rows(data).flatMap(row => {
    const parsed = signedQuantity(row, 'positionAmt', 'positionSide'); if (!parsed) return [];
    const symbol = text(row.symbol), instrument = instruments.get(symbol); if (!instrument) throw new Error(POSITIONS_INVALID);
    const quote = text(instrument.quoteAsset), settlement = text(instrument.marginAsset);
    const contractSize = decimal(typeof instrument.contractSize === 'number' && Number.isSafeInteger(instrument.contractSize)
      ? String(instrument.contractSize) : instrument.contractSize);
    if (contractSize.startsWith('-') || isZero(contractSize)) throw new Error(POSITIONS_INVALID);
    const item = position(symbol, parsed.side, parsed.quantity, '张（' + quote + '/张）');
    return [{ ...item, positionSide: row.positionSide === 'BOTH' ? 'net' : row.positionSide === 'LONG' ? 'long' : 'short', contractSize, entryPrice: optionalDecimal(row.entryPrice), markPrice: optionalDecimal(row.markPrice),
      notional: multiplyDecimals(absolute(parsed.quantity), contractSize), notionalCurrency: quote, priceCurrency: quote,
      unrealizedPnl: optionalDecimal(row.unRealizedProfit), pnlCurrency: settlement, leverage: optionalDecimal(row.leverage),
      liquidationPrice: optionalDecimal(row.liquidationPrice), marginMode: typeof row.marginType === 'string' ? text(row.marginType) : null,
      sourceUpdatedAt: timestamp(row.updateTime) }];
  }));
}

export type BybitScope = 'linear-usdt' | 'linear-usdc' | 'inverse' | 'option';
export async function readBybitPositions(c: BybitCredential, scope: BybitScope, fetcher: Fetcher = fetch, signal?: AbortSignal, authorized?: () => void): Promise<Position[]> {
  if (authorized) authorized(); else await bybitPermission(c, fetcher, signal);
  const category = scope.startsWith('linear-') ? 'linear' : scope;
  const settleCoin = scope === 'linear-usdt' ? 'USDT' : scope === 'linear-usdc' ? 'USDC' : undefined;
  const params = new URLSearchParams({ category, limit: '200', ...(settleCoin ? { settleCoin } : {}) });
  const seen = new Set<string>(), items: Json[] = [];
  for (let page = 0; ; page++) {
    if (page >= 100) throw new Error(POSITIONS_INVALID);
    const data = record(await positionsGet('bybit', c, '/v5/position/list', params, fetcher, signal));
    if (data.category !== category || typeof data.nextPageCursor !== 'string') throw new Error(POSITIONS_INVALID);
    items.push(...rows(data.list)); if (items.length > 10_000) throw new Error(POSITIONS_INVALID);
    if (!data.nextPageCursor) break;
    if (seen.has(data.nextPageCursor) || data.nextPageCursor.length > 4096) throw new Error(POSITIONS_INVALID);
    seen.add(data.nextPageCursor); params.set('cursor', data.nextPageCursor);
  }
  const metadata = new Map<string, Json>(); const result: Position[] = [];
  for (const row of items) {
    const quantity = decimal(row.size); if (isZero(quantity)) continue;
    if (quantity.startsWith('-') || !['Buy', 'Sell'].includes(String(row.side))) throw new Error(POSITIONS_INVALID);
    const symbol = text(row.symbol);
    if (!metadata.has(symbol)) {
      metadata.set(symbol, await cachedInstrument(fetcher, `bybit:${c.region}:${category}:${symbol}`,
        () => positionsGet('bybit', c, '/v5/market/instruments-info', new URLSearchParams({ category, symbol }), fetcher, signal),
        raw => {
          const matched = rows(record(raw).list).filter(item => item.symbol === symbol);
          if (matched.length !== 1) throw new Error(POSITIONS_INVALID);
          return matched[0];
        }));
    }
    const instrument = metadata.get(symbol)!; const base = text(instrument.baseCoin), quote = text(instrument.quoteCoin), settlement = text(instrument.settleCoin);
    if (settleCoin && settlement !== settleCoin) throw new Error(POSITIONS_INVALID);
    const item = position(symbol, row.side === 'Buy' ? 'long' : 'short', quantity, category === 'inverse' ? quote : base);
    result.push({ ...item, positionSide: row.positionIdx === 1 ? 'long' : row.positionIdx === 2 ? 'short' : 'net', contractSize: '1', entryPrice: optionalDecimal(row.avgPrice), markPrice: optionalDecimal(row.markPrice),
      notional: optionalDecimal(row.positionValue), unrealizedPnl: optionalDecimal(row.unrealisedPnl), leverage: optionalDecimal(row.leverage),
      liquidationPrice: optionalDecimal(row.liqPrice), priceCurrency: quote, notionalCurrency: category === 'inverse' ? base : quote,
      pnlCurrency: settlement, sourceUpdatedAt: timestamp(row.updatedTime) });
  }
  return uniquePositions(result);
}

export async function readOkxPositions(c: OkxCredential, scope: 'SWAP' | 'FUTURES', fetcher: Fetcher = fetch, signal?: AbortSignal, authorized?: () => void): Promise<Position[]> {
  if (authorized) authorized(); else await okxPermission(c, fetcher, signal);
  const data = rows(await positionsGet('okx', c, '/api/v5/account/positions', new URLSearchParams({ instType: scope }), fetcher, signal));
  const metadata = new Map<string, Json>(), result: Position[] = [];
  for (const row of data) {
    if (row.instType !== scope) throw new Error(POSITIONS_INVALID);
    const parsed = signedQuantity(row, 'pos', 'posSide'); if (!parsed) continue;
    const symbol = text(row.instId);
    if (!metadata.has(symbol)) {
      metadata.set(symbol, await cachedInstrument(fetcher, `okx:${scope}:${symbol}`,
        () => positionsGet('okx', c, '/api/v5/public/instruments', new URLSearchParams({ instType: scope, instId: symbol }), fetcher, signal),
        raw => {
          const items = rows(raw);
          if (items.length !== 1 || items[0].instId !== symbol || items[0].instType !== scope) throw new Error(POSITIONS_INVALID);
          return items[0];
        }));
    }
    const instrument = metadata.get(symbol)!;
    const contractSize = multiplyDecimals(decimal(instrument.ctVal), decimal(instrument.ctMult));
    if (isZero(contractSize) || contractSize.startsWith('-')) throw new Error(POSITIONS_INVALID);
    // ctValCcy is explicit: inverse contracts have a quote-currency face value.
    const faceCurrency = text(instrument.ctValCcy), settlement = text(instrument.settleCcy);
    const pair = text(instrument.uly).split('-'); if (pair.length !== 2) throw new Error(POSITIONS_INVALID);
    const item = position(symbol, parsed.side, parsed.quantity, '张（' + faceCurrency + '/张）');
    result.push({ ...item, positionSide: row.posSide as 'long' | 'short' | 'net', id: positionId(symbol, text(row.posId), parsed.side), contractSize,
      entryPrice: optionalDecimal(row.avgPx), markPrice: optionalDecimal(row.markPx), notional: optionalDecimal(row.notionalUsd),
      unrealizedPnl: optionalDecimal(row.upl), leverage: optionalDecimal(row.lever), liquidationPrice: optionalDecimal(row.liqPx),
      priceCurrency: pair[1], notionalCurrency: 'USD', pnlCurrency: settlement, marginMode: text(row.mgnMode), sourceUpdatedAt: timestamp(row.uTime) });
  }
  return uniquePositions(result);
}

export async function readAsterPositions(c: AsterCredential, fetcher: Fetcher = fetch, signal?: AbortSignal): Promise<Position[]> {
  const wallet = validateAsterWallet(c); const path = '/fapi/v3/positionRisk';
  if (!ENDPOINTS.aster.has(path)) throw new Error(POSITIONS_FAILED);
  const params = new URLSearchParams({ nonce: nextAsterNonce(), signer: wallet.address });
  let signature: string;
  try { signature = signAsterMessage(params.toString(), wallet.privateKey); } catch { throw new Error(POSITIONS_FAILED); }
  params.set('signature', signature);
  const data = await getJson('https://fapi.asterdex.com' + path + '?' + params, {}, fetcher, signal);
  const held = rows(data).filter(row => !isZero(decimal(row.positionAmt))).map(row => row.symbol);
  if (!held.length) return [];
  return catalog(fetcher, 'aster/fapi/v3/exchangeInfo', held,
    () => getJson('https://fapi.asterdex.com/fapi/v3/exchangeInfo', {}, fetcher, signal), metadata => normalizeLinear(data, metadata));
}
