// 三所公开行情读取器（Bitget / Binance / OKX）。
// 严格受控白名单映射（绝不走会被 EXCLUDED_NATIVE_BASES 排除的 bitgetSymbolOf）；
// 使用 anySignal（L206）与保守判龄 effectiveBookAt = min(startedAt, receivedAt, sourceTs)（L100）。
// 任一交易所分档接口不可用时回退保守已核验默认分档表并显式标 tierSource = 'fallback'。
import type { VenueEvent } from './desk-model.ts';
import { anySignal } from '../../any-signal.mjs';
import { cmp, isMultiple, mul } from '../../decimal.ts';
import { UTA } from '../../live/bitget-uta.ts';
import { BITGET_HOST, BITGET_PRODUCT_TYPE, bitgetQuery } from '../../live/bitget-signing.ts';
import { exchange, isRecord, type FetchLike } from '../../live/http.ts';
import { ShapeError, amount, list, millis, optionalMillis, record } from '../../live/values.ts';
import { sanitizeErrorText } from '../types.ts';
import {
  ALL_SYMBOLS,
  OKX_INST_ID_BY_SYMBOL,
  OKX_ULY_BY_SYMBOL,
  VERIFIED_FALLBACK_TIERS,
  type BitgetKoruLegQuote,
  type BitgetKoruSymbol,
  type BitgetKoruVenue,
  type BookLevel,
  type ContractRule,
  type LeverageTier,
  type TierSource,
} from './types.ts';

const BINANCE_HOST = 'https://fapi.binance.com';
const OKX_HOST = 'https://www.okx.com';
const DEFAULT_TIMEOUT_MS = 8_000;

export interface BitgetKoruMarketOptions {
  fetchImpl?: FetchLike;
  now?: () => number;
  timeoutMs?: number;
  bitgetBaseUrl?: string;
  binanceBaseUrl?: string;
  okxBaseUrl?: string;
}

export interface BitgetKoruMarketReader {
  announcements(signal: AbortSignal): Promise<VenueEvent[]>;
  fetchAll(signal: AbortSignal, uta?: boolean): Promise<{ legs: BitgetKoruLegQuote[]; errors: string[]; refreshedAt: number }>;
  fetchLeg(venue: BitgetKoruVenue, symbol: BitgetKoruSymbol, signal: AbortSignal, uta?: boolean): Promise<BitgetKoruLegQuote>;
  emptyLeg(venue: BitgetKoruVenue, symbol: BitgetKoruSymbol): BitgetKoruLegQuote;
}

export function venueSymbolOf(venue: BitgetKoruVenue, symbol: BitgetKoruSymbol): string {
  return venue === 'okx' ? OKX_INST_ID_BY_SYMBOL[symbol] : symbol;
}

export function emptyLegQuote(venue: BitgetKoruVenue, symbol: BitgetKoruSymbol): BitgetKoruLegQuote {
  return {
    venue,
    symbol,
    venueSymbol: venueSymbolOf(venue, symbol),
    bids: [],
    asks: [],
    bestBid: null,
    bestAsk: null,
    mid: null,
    spreadBps: null,
    markPrice: null,
    indexPrice: null,
    fundingRate: null,
    fundingIntervalHours: null,
    nextFundingTime: null,
    spec: null,
    tiers: [...VERIFIED_FALLBACK_TIERS[venue][symbol]],
    tierSource: 'fallback',
    bookSourceTs: null,
    bookReceivedAt: null,
    effectiveBookAt: null,
    error: null,
  };
}

function parseLevels(raw: unknown, side: 'bids' | 'asks'): BookLevel[] {
  const rows = list(raw, side, 200);
  if (rows.length === 0) throw new ShapeError(`${side}为空`);
  const out: BookLevel[] = [];
  for (let i = 0; i < rows.length; i++) {
    const entry = rows[i];
    if (!Array.isArray(entry) || entry.length < 2) throw new ShapeError(`${side}档位格式无效`);
    const price = amount(String(entry[0]), `${side}价格`, 'positive');
    const size = amount(String(entry[1]), `${side}数量`, 'positive');
    if (i > 0) {
      const prev = out[i - 1]!.price;
      if (side === 'bids' && cmp(price, prev) >= 0) throw new ShapeError('买盘未严格降序');
      if (side === 'asks' && cmp(price, prev) <= 0) throw new ShapeError('卖盘未严格升序');
    }
    out.push({ price, size });
  }
  return out;
}

function midAndSpread(bestBid: string, bestAsk: string): { mid: string; spreadBps: number } {
  if (cmp(bestBid, bestAsk) >= 0) throw new ShapeError('盘口交叉');
  const bidN = Number(bestBid);
  const askN = Number(bestAsk);
  const midN = (bidN + askN) / 2;
  const spreadBps = midN > 0 ? Math.round(((askN - bidN) / midN) * 10_000 * 100) / 100 : 0;
  return { mid: String(midN), spreadBps };
}

function optionalNum(raw: unknown): number | null {
  if (raw === undefined || raw === null || raw === '') return null;
  const n = typeof raw === 'number' ? raw : typeof raw === 'string' ? Number(raw.trim()) : NaN;
  return Number.isFinite(n) ? n : null;
}

function pow10(exp: number): string {
  return exp >= 0 ? `1${'0'.repeat(exp)}` : `0.${'0'.repeat(-exp - 1)}1`;
}

export function normalizeOkxTiers(rawRows: unknown[], symbol: BitgetKoruSymbol, contractMultiplier: string): LeverageTier[] {
  const multNum = Number(contractMultiplier);
  if (!Number.isFinite(multNum) || multNum <= 0) return [];
  const tiers: LeverageTier[] = [];
  for (const item of rawRows) {
    if (!isRecord(item) || item.instFamily !== OKX_ULY_BY_SYMBOL[symbol]) return [];
    const maxSz = optionalNum(item.maxSz);
    const maxLever = optionalNum(item.maxLever);
    const imr = optionalNum(item.imr);
    const mmr = optionalNum(item.mmr);
    if (maxLever === null || maxLever <= 0 || mmr === null || mmr <= 0 || maxSz === null || maxSz <= 0) return [];
    tiers.push({
      maxNotionalUsd: null,
      maxShares: maxSz * multNum,
      maxLeverage: maxLever,
      imr: imr !== null && imr > 0 ? imr : 1 / maxLever,
      mmr,
    });
  }
  return tiers.sort((a, b) => (a.maxShares ?? Infinity) - (b.maxShares ?? Infinity));
}

function requiredPositiveDecimal(raw: unknown, label: string): string {
  if (raw === undefined || raw === null) throw new ShapeError(`缺少${label}`);
  const text = String(raw).trim();
  if (!text) throw new ShapeError(`缺少${label}`);
  return amount(text, label, 'positive');
}

// 市价单独取规格。缺项、禁用或相互冲突时三项都不返回，限价与旧 OKX 路径仍可独立使用。
function marketLot(step: unknown, min: unknown, max: unknown): Partial<ContractRule> {
  try {
    const marketQuantityStep = amount(step, '市价步长', 'positive');
    const marketMinQuantity = amount(min, '市价最小量', 'positive');
    const marketMaxQuantity = amount(max, '市价最大量', 'positive');
    if (cmp(marketMinQuantity, marketMaxQuantity) > 0 || cmp(marketQuantityStep, marketMaxQuantity) > 0) return {};
    return { marketQuantityStep, marketMinQuantity, marketMaxQuantity };
  } catch (err) {
    if (err instanceof ShapeError) return {};
    throw err;
  }
}

function parseOptionalIntervalHours(raw: unknown): number | null {
  const h = optionalNum(raw);
  return h !== null && h >= 1 && h <= 24 ? h : null;
}

// V3 的 multiplier 已经是实际价格或股数的倍数，不再沿用经典合约 priceEndStep 的位移。
function utaStep(multiplier: unknown, precision: unknown, label: string): string {
  const step = amount(multiplier, label);
  if (typeof precision !== 'string' || !/^\d{1,2}$/.test(precision) || Number(precision) > 18
    || !isMultiple(step, pow10(-Number(precision)))) throw new ShapeError(`Bitget V3 ${label} 与精度不符`);
  return step;
}

function utaInstrument(row: Record<string, unknown>, symbol: BitgetKoruSymbol): ContractRule {
  if (row.category !== BITGET_PRODUCT_TYPE || row.type !== 'perpetual' || row.quoteCoin !== 'USDT'
    || row.baseCoin !== symbol.slice(0, -4)) throw new ShapeError(`Bitget V3 ${symbol} 合约身份不符`);
  const tickSize = utaStep(row.priceMultiplier, row.pricePrecision, 'priceMultiplier');
  const quantityStep = utaStep(row.quantityMultiplier, row.quantityPrecision, 'quantityMultiplier');
  const minQuantity = amount(row.minOrderQty, 'minOrderQty');
  const limit = amount(row.maxOrderQty, 'maxOrderQty', 'nonnegative');
  // 仅 V3 限价上限的 0 表示不限量，按本地 decimal 可表示的最大整数归一，绝不借给市价单。
  const maxQuantity = limit === '0' ? '9'.repeat(60) : limit;
  if (cmp(minQuantity, maxQuantity) > 0 || cmp(quantityStep, maxQuantity) > 0) {
    throw new ShapeError(`Bitget V3 ${symbol} 委托数量规则冲突`);
  }
  return {
    venue: 'bitget', symbol, venueSymbol: symbol, tickSize, quantityStep, minQuantity, maxQuantity,
    ...marketLot(quantityStep, minQuantity, row.maxMarketOrderQty),
    contractMultiplier: '1', minNotionalUsd: amount(row.minOrderAmount, 'minOrderAmount', 'nonnegative'),
  };
}

export function normalizeUtaTiers(rawRows: unknown[]): LeverageTier[] {
  const tiers: LeverageTier[] = [];
  for (const item of rawRows) {
    if (!isRecord(item) || optionalNum(item.tier) !== tiers.length + 1) return [];
    const max = optionalNum(item.maxTierValue), leverage = optionalNum(item.leverage), mmr = optionalNum(item.mmr);
    const previous = tiers.at(-1)?.maxNotionalUsd ?? 0;
    if (max === null || max <= previous || leverage === null || leverage <= 0 || mmr === null || mmr <= 0
      || (item.minTierValue !== undefined && optionalNum(item.minTierValue) !== previous)) return [];
    tiers.push({ maxNotionalUsd: max, maxShares: null, maxLeverage: leverage, imr: 1 / leverage, mmr });
  }
  return tiers;
}

export function normalizeBitgetTiers(rawRows: unknown[], symbol: BitgetKoruSymbol): LeverageTier[] {
  const tiers: LeverageTier[] = [];
  for (const item of rawRows) {
    if (!isRecord(item) || (item.symbol !== undefined && item.symbol !== symbol)) return [];
    const endSz = optionalNum(item.endUnit ?? item.maxPosition ?? item.maxHoldAmount);
    const maxLever = optionalNum(item.leverage ?? item.maxLever);
    const mmr = optionalNum(item.keepMarginRate ?? item.mmr);
    const previous = tiers.at(-1)?.maxNotionalUsd ?? 0;
    if (endSz === null || endSz <= previous || maxLever === null || maxLever <= 0 || mmr === null || mmr <= 0
      || (item.level !== undefined && optionalNum(item.level) !== tiers.length + 1)
      || (item.startUnit !== undefined && optionalNum(item.startUnit) !== previous)) return [];
    tiers.push({ maxNotionalUsd: endSz, maxShares: null, maxLeverage: maxLever,
      imr: Math.max(optionalNum(item.imr) ?? 0, 1 / maxLever), mmr });
  }
  return tiers;
}

export function createBitgetKoruMarket(options: BitgetKoruMarketOptions = {}): BitgetKoruMarketReader {
  const fetchImpl: FetchLike = options.fetchImpl ?? ((url, init) => fetch(url, init));
  const now = options.now ?? Date.now;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const bitgetBase = (options.bitgetBaseUrl ?? BITGET_HOST).replace(/\/+$/, '');
  const binanceBase = (options.binanceBaseUrl ?? BINANCE_HOST).replace(/\/+$/, '');
  const okxBase = (options.okxBaseUrl ?? OKX_HOST).replace(/\/+$/, '');

  async function getJson(url: string, signal: AbortSignal): Promise<{ status: number; data: unknown }> {
    const combined = anySignal([signal], timeoutMs);
    return exchange(fetchImpl, timeoutMs, { url, method: 'GET', headers: { accept: 'application/json' }, maxBytes: 4 * 1024 * 1024 }, { signal: combined });
  }

  async function fetchBitgetLeg(symbol: BitgetKoruSymbol, signal: AbortSignal, uta: boolean): Promise<BitgetKoruLegQuote> {
    const leg = emptyLegQuote('bitget', symbol);
    const startedAt = now();
    try {
      const qs = bitgetQuery({ symbol, productType: BITGET_PRODUCT_TYPE });
      const depthQs = bitgetQuery({ symbol, productType: BITGET_PRODUCT_TYPE, limit: '15' });
      const [contractsRes, depthRes, tickerRes, fundingRes, tierRes] = await Promise.all([
        getJson(uta ? `${bitgetBase}/api/v3/market/instruments?category=${BITGET_PRODUCT_TYPE}&symbol=${symbol}`
          : `${bitgetBase}/api/v2/mix/market/contracts?${bitgetQuery({ productType: BITGET_PRODUCT_TYPE })}`, signal),
        getJson(`${bitgetBase}/api/v2/mix/market/merge-depth?${depthQs}`, signal),
        getJson(`${bitgetBase}/api/v2/mix/market/ticker?${qs}`, signal),
        getJson(`${bitgetBase}/api/v2/mix/market/current-fund-rate?${qs}`, signal),
        getJson(uta ? `${bitgetBase}${UTA.tiers}?category=${BITGET_PRODUCT_TYPE}&symbol=${symbol}`
          : `${bitgetBase}/api/v2/mix/market/query-position-lever?${qs}`, signal).catch(() => null),
      ]);
      const receivedAt = now();

      const assertBgOk = (res: { status: number; data: unknown }, label: string): unknown => {
        const body = isRecord(res.data) ? res.data : null;
        if (res.status !== 200 || body?.code !== '00000') {
          throw new Error(`Bitget ${label} 读取失败（HTTP ${res.status}）`);
        }
        return body.data;
      };

      const contracts = list(assertBgOk(contractsRes, '合约目录'), '合约目录', 5_000);
      const matches = contracts.filter(item => isRecord(item) && item.symbol === symbol);
      const specRow = matches[0];
      if (!isRecord(specRow) || matches.length !== 1) throw new Error(`Bitget 合约目录缺少或重复 ${symbol} 规格`);
      if (uta) {
        if (specRow.status !== 'online' && specRow.status !== 'limit_open') {
          throw new ShapeError(`Bitget V3 ${symbol} 交易状态异常`);
        }
        leg.tradingState = specRow.status === 'online' ? 'normal' : 'limit_open';
        leg.spec = utaInstrument(specRow, symbol);
      } else {
        if (typeof specRow.symbolStatus === 'string') leg.tradingState = specRow.symbolStatus;
        const pricePlace = Number(specRow.pricePlace);
        const endStep = String(specRow.priceEndStep ?? '').trim();
        if (!/^\d+$/.test(endStep) || !Number.isInteger(pricePlace) || pricePlace < 0 || pricePlace > 18) {
          throw new Error(`Bitget ${symbol} tickSize 规格无效`);
        }
        const tickSize = mul(endStep, pow10(-pricePlace));
        amount(tickSize, 'tickSize', 'positive');
        leg.spec = {
          venue: 'bitget',
          symbol,
          venueSymbol: symbol,
          tickSize,
          quantityStep: requiredPositiveDecimal(specRow.sizeMultiplier, 'sizeMultiplier'),
          minQuantity: requiredPositiveDecimal(specRow.minTradeNum, 'minTradeNum'),
          maxQuantity: requiredPositiveDecimal(specRow.maxOrderQty, 'maxOrderQty'),
          ...marketLot(specRow.sizeMultiplier, specRow.minTradeNum, specRow.maxMarketOrderQty),
          contractMultiplier: '1',
          minNotionalUsd: requiredPositiveDecimal(specRow.minTradeUSDT, 'minTradeUSDT'),
        };
      }

      const depth = record(assertBgOk(depthRes, '盘口'), 'Bitget 盘口');
      leg.bids = parseLevels(depth.bids, 'bids');
      leg.asks = parseLevels(depth.asks, 'asks');
      leg.bestBid = leg.bids[0]!.price;
      leg.bestAsk = leg.asks[0]!.price;
      const ms = midAndSpread(leg.bestBid, leg.bestAsk);
      leg.mid = ms.mid;
      leg.spreadBps = ms.spreadBps;
      leg.bookSourceTs = optionalMillis(depth.ts, '盘口时间') ?? receivedAt;
      leg.bookReceivedAt = receivedAt;
      leg.effectiveBookAt = Math.min(startedAt, receivedAt, leg.bookSourceTs);

      const tickerRaw = assertBgOk(tickerRes, '行情');
      const ticker = Array.isArray(tickerRaw) ? record(tickerRaw[0], '行情') : record(tickerRaw, '行情');
      const fundRaw = assertBgOk(fundingRes, '资金费率');
      const fund = Array.isArray(fundRaw) ? record(fundRaw[0], '资金费率') : record(fundRaw, '资金费率');
      if ([ticker, fund].some(row => row.symbol !== undefined && row.symbol !== symbol)) throw new ShapeError('Bitget 行情或费率标的不符');
      leg.markPrice = ticker.markPrice == null || ticker.markPrice === '' ? null : requiredPositiveDecimal(ticker.markPrice, 'markPrice');
      leg.indexPrice = ticker.indexPrice == null || ticker.indexPrice === '' ? leg.markPrice : requiredPositiveDecimal(ticker.indexPrice, 'indexPrice');
      leg.fundingRate = optionalNum(fund.fundingRate ?? ticker.fundingRate);
      leg.fundingIntervalHours = parseOptionalIntervalHours(fund.fundingRateInterval);
      leg.nextFundingTime = optionalMillis(fund.nextUpdate, '下次结算时间');

      if (tierRes) {
        const tierBody = isRecord(tierRes.data) ? tierRes.data : null;
        if (tierRes.status === 200 && tierBody?.code === '00000' && Array.isArray(tierBody.data)) {
          const parsed = uta ? normalizeUtaTiers(tierBody.data) : normalizeBitgetTiers(tierBody.data, symbol);
          if (parsed.length > 0) {
            if (uta) leg.utaTiers = true;
            leg.tiers = parsed;
            leg.tierSource = 'venue';
          }
        }
      }
      return leg;
    } catch (err) {
      leg.error = sanitizeErrorText(err);
      return leg;
    }
  }

  async function fetchBinanceLeg(symbol: BitgetKoruSymbol, signal: AbortSignal): Promise<BitgetKoruLegQuote> {
    const leg = emptyLegQuote('binance', symbol);
    const startedAt = now();
    try {
      const [infoRes, depthRes, premRes, fundInfoRes] = await Promise.all([
        getJson(`${binanceBase}/fapi/v1/exchangeInfo`, signal),
        getJson(`${binanceBase}/fapi/v1/depth?symbol=${encodeURIComponent(symbol)}&limit=20`, signal),
        getJson(`${binanceBase}/fapi/v1/premiumIndex?symbol=${encodeURIComponent(symbol)}`, signal),
        getJson(`${binanceBase}/fapi/v1/fundingInfo`, signal).catch(() => null),
      ]);
      const receivedAt = now();

      if (infoRes.status !== 200 || !isRecord(infoRes.data) || !Array.isArray(infoRes.data.symbols)) {
        throw new Error(`Binance exchangeInfo 读取失败（HTTP ${infoRes.status}）`);
      }
      const symRow = infoRes.data.symbols.find(item => isRecord(item) && item.symbol === symbol);
      if (!isRecord(symRow) || !Array.isArray(symRow.filters)) {
        throw new Error(`Binance exchangeInfo 缺少 ${symbol} 规格`);
      }
      if (typeof symRow.status === 'string') leg.tradingState = symRow.status;
      const priceFilter = symRow.filters.find(f => isRecord(f) && f.filterType === 'PRICE_FILTER') as Record<string, unknown> | undefined;
      const lotFilter = symRow.filters.find(f => isRecord(f) && f.filterType === 'LOT_SIZE') as Record<string, unknown> | undefined;
      const marketFilters = symRow.filters.filter(f => isRecord(f) && f.filterType === 'MARKET_LOT_SIZE');
      const marketFilter = marketFilters.length === 1 && isRecord(marketFilters[0]) ? marketFilters[0] : undefined;
      let positionControlSide: ContractRule['positionControlSide'];
      for (const filter of symRow.filters) {
        if (!isRecord(filter) || filter.filterType !== 'POSITION_RISK_CONTROL') continue;
        if (positionControlSide !== undefined) throw new ShapeError('Binance POSITION_RISK_CONTROL 重复');
        const side = filter.positionControlSide;
        if (side !== 'NONE' && side !== 'SHORT' && side !== 'LONG' && side !== 'BOTH') {
          throw new ShapeError('Binance POSITION_RISK_CONTROL 的 positionControlSide 无效');
        }
        positionControlSide = side;
      }
      const minNotionalFilter = symRow.filters.find(f => isRecord(f) && (f.filterType === 'MIN_NOTIONAL' || f.filterType === 'NOTIONAL')) as Record<string, unknown> | undefined;
      leg.spec = {
        venue: 'binance',
        symbol,
        venueSymbol: symbol,
        ...(positionControlSide !== undefined && { positionControlSide }),
        tickSize: requiredPositiveDecimal(priceFilter?.tickSize, 'tickSize'),
        quantityStep: requiredPositiveDecimal(lotFilter?.stepSize, 'stepSize'),
        minQuantity: requiredPositiveDecimal(lotFilter?.minQty, 'minQty'),
        maxQuantity: requiredPositiveDecimal(lotFilter?.maxQty, 'maxQty'),
        ...marketLot(marketFilter?.stepSize, marketFilter?.minQty, marketFilter?.maxQty),
        contractMultiplier: '1',
        minNotionalUsd: requiredPositiveDecimal(minNotionalFilter?.notional ?? minNotionalFilter?.minNotional, 'minNotional'),
      };

      if (depthRes.status !== 200 || !isRecord(depthRes.data)) {
        throw new Error(`Binance depth 读取失败（HTTP ${depthRes.status}）`);
      }
      leg.bids = parseLevels(depthRes.data.bids, 'bids');
      leg.asks = parseLevels(depthRes.data.asks, 'asks');
      leg.bestBid = leg.bids[0]!.price;
      leg.bestAsk = leg.asks[0]!.price;
      const ms = midAndSpread(leg.bestBid, leg.bestAsk);
      leg.mid = ms.mid;
      leg.spreadBps = ms.spreadBps;
      leg.bookSourceTs = optionalMillis(depthRes.data.E ?? depthRes.data.T, '盘口时间') ?? receivedAt;
      leg.bookReceivedAt = receivedAt;
      leg.effectiveBookAt = Math.min(startedAt, receivedAt, leg.bookSourceTs);

      if (premRes.status !== 200 || !isRecord(premRes.data)) {
        throw new Error(`Binance premiumIndex 读取失败（HTTP ${premRes.status}）`);
      }
      if (premRes.data.symbol !== undefined && premRes.data.symbol !== symbol) throw new ShapeError('Binance 资金费率标的不符');
      const { markPrice, indexPrice } = premRes.data;
      leg.markPrice = markPrice == null || markPrice === '' ? null : requiredPositiveDecimal(markPrice, 'markPrice');
      leg.indexPrice = indexPrice == null || indexPrice === '' ? leg.markPrice : requiredPositiveDecimal(indexPrice, 'indexPrice');
      leg.fundingRate = optionalNum(premRes.data.lastFundingRate);
      leg.nextFundingTime = optionalMillis(premRes.data.nextFundingTime, '下次结算时间');
      let intervalHours: number | null = null;
      if (fundInfoRes && fundInfoRes.status === 200 && Array.isArray(fundInfoRes.data)) {
        const fi = fundInfoRes.data.find(item => isRecord(item) && item.symbol === symbol);
        intervalHours = isRecord(fi) ? parseOptionalIntervalHours(fi.fundingIntervalHours)
          : fundInfoRes.data.every(row => isRecord(row) && typeof row.symbol === 'string') ? 8 : null;
      }
      leg.fundingIntervalHours = intervalHours;
      // Binance 公开端无 leverageBracket（须私有签名读取），保留 fallback 并由引擎用私有刷新覆盖
      leg.tiers = [...VERIFIED_FALLBACK_TIERS.binance[symbol]];
      leg.tierSource = 'fallback';
      return leg;
    } catch (err) {
      leg.error = sanitizeErrorText(err);
      return leg;
    }
  }

  async function fetchOkxLeg(symbol: BitgetKoruSymbol, signal: AbortSignal): Promise<BitgetKoruLegQuote> {
    const instId = OKX_INST_ID_BY_SYMBOL[symbol];
    const leg = emptyLegQuote('okx', symbol);
    const startedAt = now();
    try {
      const [instRes, bookRes, idxRes, fundRes, tierRes] = await Promise.all([
        getJson(`${okxBase}/api/v5/public/instruments?instType=SWAP&instId=${encodeURIComponent(instId)}`, signal),
        getJson(`${okxBase}/api/v5/market/books?instId=${encodeURIComponent(instId)}&sz=20`, signal),
        getJson(`${okxBase}/api/v5/market/index-tickers?instId=${encodeURIComponent(instId.replace(/-SWAP$/, ''))}`, signal),
        getJson(`${okxBase}/api/v5/public/funding-rate?instId=${encodeURIComponent(instId)}`, signal),
        getJson(`${okxBase}/api/v5/public/position-tiers?instType=SWAP&tdMode=cross&instFamily=${OKX_ULY_BY_SYMBOL[symbol]}`, signal).catch(() => null),
      ]);
      const receivedAt = now();

      const assertOkxOk = (res: { status: number; data: unknown }, label: string): unknown[] => {
        const body = isRecord(res.data) ? res.data : null;
        if (res.status !== 200 || body?.code !== '0' || !Array.isArray(body.data)) {
          throw new Error(`OKX ${label} 读取失败（HTTP ${res.status}）`);
        }
        return body.data;
      };

      const instRows = assertOkxOk(instRes, 'instruments');
      if (instRows.length === 0 || !isRecord(instRows[0])) {
        throw new Error(`OKX instruments 缺少 ${instId} 规格`);
      }
      const row = instRows[0];
      if (row.instId !== instId) throw new ShapeError('OKX 合约规格与请求标的不符');
      if (typeof row.state === 'string') leg.tradingState = row.state;
      const ctVal = requiredPositiveDecimal(row.ctVal, 'OKX ctVal');
      const ctMult = requiredPositiveDecimal(row.ctMult, 'OKX ctMult');
      const contractMultiplier = amount(mul(ctVal, ctMult), 'OKX 合约乘数', 'positive');
      const lotSz = requiredPositiveDecimal(row.lotSz, 'OKX lotSz');
      const minSz = requiredPositiveDecimal(row.minSz, 'OKX minSz');
      const maxLmtSz = requiredPositiveDecimal(row.maxLmtSz, 'OKX maxLmtSz');
      const spec: ContractRule = {
        venue: 'okx',
        symbol,
        venueSymbol: instId,
        tickSize: requiredPositiveDecimal(row.tickSz, 'OKX tickSz'),
        quantityStep: amount(mul(lotSz, contractMultiplier), 'OKX 股数步长', 'positive'),
        minQuantity: amount(mul(minSz, contractMultiplier), 'OKX 最小股数', 'positive'),
        maxQuantity: amount(mul(maxLmtSz, contractMultiplier), 'OKX 最大股数', 'positive'),
        contractMultiplier,
        minNotionalUsd: '5',
      };
      leg.spec = spec;

      const bookRows = assertOkxOk(bookRes, 'books');
      const book = record(bookRows[0], 'OKX 盘口');
      leg.bids = parseLevels(book.bids, 'bids').map(lvl => ({ price: lvl.price, size: mul(lvl.size, contractMultiplier) }));
      leg.asks = parseLevels(book.asks, 'asks').map(lvl => ({ price: lvl.price, size: mul(lvl.size, contractMultiplier) }));
      leg.bestBid = leg.bids[0]!.price;
      leg.bestAsk = leg.asks[0]!.price;
      const ms = midAndSpread(leg.bestBid, leg.bestAsk);
      leg.mid = ms.mid;
      leg.spreadBps = ms.spreadBps;
      leg.bookSourceTs = millis(book.ts, 'OKX 盘口时间');
      leg.bookReceivedAt = receivedAt;
      leg.effectiveBookAt = Math.min(startedAt, receivedAt, leg.bookSourceTs);

      const idxRows = assertOkxOk(idxRes, 'index-tickers');
      if (idxRows.length > 0 && isRecord(idxRows[0])) {
        leg.indexPrice = idxRows[0].idxPx !== undefined ? String(idxRows[0].idxPx) : leg.mid;
        leg.markPrice = null;
      }

      const fundRows = assertOkxOk(fundRes, 'funding-rate');
      if (fundRows.length > 0 && isRecord(fundRows[0])) {
        const f = fundRows[0];
        if (f.instId !== instId) throw new ShapeError('OKX 资金费率与请求标的不符');
        leg.fundingRate = optionalNum(f.fundingRate);
        const ft = optionalMillis(f.fundingTime, '资金费时间');
        const nft = optionalMillis(f.nextFundingTime, '下次资金费时间');
        // 本期 fundingRate 在 fundingTime 结算，nextFundingTime 是再下一期的预测时间。
        leg.nextFundingTime = ft;
        if (ft !== null && nft !== null && nft > ft) {
          const hrs = Math.round((nft - ft) / 3_600_000);
          leg.fundingIntervalHours = hrs >= 1 && hrs <= 24 ? hrs : null;
        } else {
          leg.fundingIntervalHours = null;
        }
      }

      let tierSource: TierSource = 'fallback';
      if (tierRes) {
        const body = isRecord(tierRes.data) ? tierRes.data : null;
        if (tierRes.status === 200 && body?.code === '0' && Array.isArray(body.data)) {
          const parsed = normalizeOkxTiers(body.data, symbol, contractMultiplier);
          if (parsed.length > 0) {
            leg.tiers = parsed;
            tierSource = 'venue';
          }
        }
      }
      leg.tierSource = tierSource;
      return leg;
    } catch (err) {
      leg.error = sanitizeErrorText(err);
      return leg;
    }
  }

  async function fetchLeg(venue: BitgetKoruVenue, symbol: BitgetKoruSymbol, signal: AbortSignal, uta = false): Promise<BitgetKoruLegQuote> {
    if (venue === 'bitget') return fetchBitgetLeg(symbol, signal, uta);
    if (venue === 'binance') return fetchBinanceLeg(symbol, signal);
    return fetchOkxLeg(symbol, signal);
  }

  async function fetchAll(signal: AbortSignal, uta = false): Promise<{ legs: BitgetKoruLegQuote[]; errors: string[]; refreshedAt: number }> {
    const venues: readonly BitgetKoruVenue[] = ['bitget', 'binance', 'okx'];
    const tasks: Promise<BitgetKoruLegQuote>[] = [];
    for (const venue of venues) {
      for (const symbol of ALL_SYMBOLS) {
        tasks.push(fetchLeg(venue, symbol, signal, uta));
      }
    }
    const legs = await Promise.all(tasks);
    const errors = legs
      .filter(l => l.error !== null)
      .map(l => `${l.venue}:${l.symbol}: ${l.error}`);
    return { legs, errors, refreshedAt: now() };
  }

  async function announcements(signal: AbortSignal): Promise<VenueEvent[]> {
    const at = now();
    const [bg, ok] = await Promise.allSettled([
      getJson(bitgetBase + '/api/v2/public/annoucements?language=en_US&limit=10', signal),
      getJson(okxBase + '/api/v5/public/corporate-actions?instId=KORU-USDT-SWAP&limit=100', signal),
    ]);
    const events: VenueEvent[] = [];
    const queue = 'https://www.bitget.com/trade-info/corporate-action';
    const ca = 'https://www.okx.com/zh-hans/help/corporate-actions-handling-mechanism';
    const bgData = bg.status === 'fulfilled' && bg.value.status === 200 && isRecord(bg.value.data) ? bg.value.data : null;
    if (bgData?.code === '00000' && Array.isArray(bgData.data)) {
      const matches = bgData.data.filter(isRecord).filter(r => typeof r.annTitle === 'string' && /\b(KORU|SKHYNIX|SKHY)(USDT)?\b/i.test(r.annTitle));
      for (const m of matches.slice(0, 5)) {
        const id = String(m.annId);
        events.push({ venue: 'Bitget', at, text: String(m.annTitle).slice(0, 180), warning: true,
          url: /^\d{1,30}$/.test(id) ? 'https://www.bitget.com/support/articles/' + id : queue });
      }
      if (!matches.length) events.push({ venue: 'Bitget', at, text: '最近公告标题未命中，入队与每股金额须核对结算队列', url: queue, warning: false });
    } else events.push({ venue: 'Bitget', at, text: '公告读取失败，请核对结算队列', url: queue, warning: true });
    const okData = ok.status === 'fulfilled' && ok.value.status === 200 && isRecord(ok.value.data) ? ok.value.data : null;
    const page = okData?.code === '0' && Array.isArray(okData.data) ? okData.data[0] : null;
    if (isRecord(page) && page.dataStatus === 'SUCCESS' && Array.isArray(page.events)) {
      const rows = page.events.filter(isRecord).filter(e => e.underlying === 'KORU' && e.status !== 'COMPLETED' && e.status !== 'CANCELED');
      for (const e of rows.slice(0, 5)) {
        const inst = Array.isArray(e.instruments) && e.instruments.find(i => isRecord(i) && i.instId === 'KORU-USDT-SWAP');
        events.push({ venue: 'OKX', at, text: ['KORU', e.actionType, e.dividendSize, e.cashDividend, e.status, inst?.state ?? '合约待核', e.plannedCutoverAt].join(' · ').slice(0, 200),
          url: ca, warning: true });
      }
      if (!rows.length) events.push({ venue: 'OKX', at, text: page.nextAfter ? '公司行动未读全' : '本页无进行中或计划中的 KORU 公司行动', url: ca, warning: !!page.nextAfter });
    } else events.push({ venue: 'OKX', at, text: '公司行动待核，请检查停牌与恢复安排', url: ca, warning: true });
    return events;
  }
  return { fetchAll, fetchLeg, announcements, emptyLeg: emptyLegQuote };
}
