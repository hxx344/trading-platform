// Bitget 总资产估值读取（docs/asset.md《Bitget 总资产估值同步与原生跨所账户只读复用》）：
// - 统一账户（UTA）：/api/v3/account/assets 顶层 accountEquity（USD 净权益，含现货/杠杆/合约与未实现盈亏）+ /api/v3/account/funding-assets 资金账户折算美元
// - 经典账户（Classic）：/api/v2/account/all-account-balance 各子账户折合 USDT 估值汇总并按 USDT/USD 换算美元
// - 共用 bitget-deposit.ts 的签名、只读/复用权限分层、UID 与账户模式强校验、429 退避与 L209 拒权时效检查
import { anySignal } from '../../any-signal.mjs';
import { isObject } from '../../contracts.ts';
import { readJsonResponse } from '../../vendor/response.mjs';
import { PositionsPermissionError } from '../positions-values.ts';
import type { Balance, QuoteEvidence } from '../types.ts';
import type { WalletRead } from '../wallet-deposit-source.ts';
import {
  BitgetReadThrottle,
  bitgetVerifiedGet,
  verifyBitgetAccount,
  type BitgetAuthCredential,
} from './bitget-deposit.ts';
import type { Fetcher } from './http.ts';
import { COINGECKO_QUOTES, type Quote } from './quotes.ts';
import { priceReceivedAt } from './shared-reads.ts';

const COINBASE_USDT = 'https://api.coinbase.com/v2/exchange-rates?currency=USDT';
const QUOTE_MAX_AGE_MS = 900_000;
const QUOTE_FUTURE_SKEW_MS = 60_000;
const MAX_BALANCE_BYTES = 1024 * 1024;
const QUOTE_FAILED = 'Bitget 汇率或币种行情读取失败或已过期；本次未更新资产数据';
const INCOMPLETE = 'Bitget 返回的账户资产数据不完整；已保留上次数据';
const SUMMARY_ACCOUNT_TYPES = new Set(['total', 'all', 'summary', 'overview']);
const CLASSIC_ACCOUNT_NAMES: Readonly<Record<string, string>> = {
  spot: '现货账户',
  futures: '合约账户',
  usdt_futures: 'U 本位合约账户',
  coin_futures: '币本位合约账户',
  usdc_futures: 'USDC 合约账户',
  funding: '资金账户',
  asset: '资金账户',
  earn: '理财账户',
  financial: '理财账户',
  bots: '策略账户',
  strategy: '策略账户',
  margin: '杠杆账户',
  cross_margin: '全仓杠杆账户',
  isolated_margin: '逐仓杠杆账户',
  p2p: 'P2P 账户',
  copy_trade: '跟单账户',
};

export interface SyncBitgetOptions {
  fetcher?: Fetcher;
  quoteFetcher?: Fetcher;
  now?: () => number;
  signal?: AbortSignal;
  deniedAt?: number;
  check?: () => void;
  prices?: Record<string, Quote>;
}

export interface BitgetBalanceRead {
  total: number;
  details: Balance[];
  updatedAt: string;
  verifiedAt: number;
  quote?: QuoteEvidence;
}

function parseDecimal(value: unknown, errorMessage = INCOMPLETE): number {
  if (typeof value !== 'string' || !/^-?\d+(?:\.\d+)?$/.test(value)) throw new Error(errorMessage);
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || (parsed === 0 && /[1-9]/.test(value))) throw new Error(errorMessage);
  return parsed === 0 ? 0 : parsed;
}

function mulUsd(quantity: number, price: number): number {
  const value = quantity * price;
  if (!Number.isFinite(value) || (value === 0 && quantity !== 0)) {
    throw new Error('Bitget 美元换算结果无效；本次未更新资产数据');
  }
  return value === 0 ? 0 : value;
}

function validQuoteFromPrices(prices: Record<string, Quote> | undefined, coin: string, nowMs: number): { price: number; at: number } | null {
  const quote = prices?.[coin];
  if (!quote || typeof quote.price !== 'number' || !Number.isFinite(quote.price) || quote.price <= 0) return null;
  const at = Date.parse(quote.at);
  if (!Number.isFinite(at) || at <= 0 || nowMs - at > QUOTE_MAX_AGE_MS || at - nowMs > QUOTE_FUTURE_SKEW_MS) return null;
  return { price: quote.price, at };
}

async function fetchPublicJson(url: string, fetcher: Fetcher, signal: AbortSignal, now: () => number): Promise<{ data: Record<string, unknown>; at: number }> {
  let response: Response;
  try {
    response = await fetcher(url, {
      method: 'GET',
      headers: { Accept: 'application/json' },
      redirect: 'manual',
      cache: 'no-store',
      signal,
    });
  } catch {
    throw new Error(QUOTE_FAILED);
  }
  if (!response.ok || response.redirected) {
    void response.body?.cancel().catch(() => {});
    throw new Error(QUOTE_FAILED);
  }
  let parsed: unknown;
  try {
    parsed = await readJsonResponse(response, { maxBytes: 128 * 1024, signal });
  } catch {
    throw new Error(QUOTE_FAILED);
  }
  if (!isObject(parsed)) throw new Error(QUOTE_FAILED);
  return { data: parsed, at: priceReceivedAt(response, now()) };
}

async function readUsdtQuote(
  prices: Record<string, Quote> | undefined,
  fetcher: Fetcher,
  now: () => number,
  signal: AbortSignal,
): Promise<{ price: number; at: number }> {
  const cached = validQuoteFromPrices(prices, 'USDT', now());
  if (cached) return cached;
  try {
    const { data } = await fetchPublicJson(COINGECKO_QUOTES, fetcher, signal, now);
    const coin = data.tether;
    if (!isObject(coin) || typeof coin.usd !== 'number' || !Number.isFinite(coin.usd) || coin.usd <= 0 || typeof coin.last_updated_at !== 'number') {
      throw new Error(QUOTE_FAILED);
    }
    const at = coin.last_updated_at * 1000;
    const current = now();
    if (!Number.isSafeInteger(at) || at <= 0 || current - at > QUOTE_MAX_AGE_MS || at - current > QUOTE_FUTURE_SKEW_MS) {
      throw new Error(QUOTE_FAILED);
    }
    return { price: coin.usd, at };
  } catch {
    if (signal.aborted) throw new Error(QUOTE_FAILED);
    const { data, at } = await fetchPublicJson(COINBASE_USDT, fetcher, signal, now);
    if (!isObject(data.data) || data.data.currency !== 'USDT' || !isObject(data.data.rates)) throw new Error(QUOTE_FAILED);
    const rawRate = data.data.rates.USD;
    if (typeof rawRate !== 'string' || !/^\d+(?:\.\d+)?$/.test(rawRate)) throw new Error(QUOTE_FAILED);
    const price = Number(rawRate);
    if (!Number.isFinite(price) || price <= 0) throw new Error(QUOTE_FAILED);
    const current = now();
    if (!Number.isSafeInteger(at) || at <= 0 || current - at > QUOTE_MAX_AGE_MS || at - current > QUOTE_FUTURE_SKEW_MS) {
      throw new Error(QUOTE_FAILED);
    }
    return { price, at };
  }
}

async function readBitgetSpotUsdtPrice(
  coin: string,
  fetcher: Fetcher,
  now: () => number,
  signal: AbortSignal,
): Promise<{ price: number; at: number }> {
  if (!/^[A-Z0-9]{1,20}$/.test(coin)) throw new Error(`Bitget 暂不支持资金账户币种 ${coin} 的美元估值；已保留上次数据`);
  const symbol = `${coin}USDT`;
  const url = `https://api.bitget.com/api/v3/market/tickers?category=SPOT&symbol=${encodeURIComponent(symbol)}`;
  const { data, at: receivedAt } = await fetchPublicJson(url, fetcher, signal, now);
  if (data.code !== '00000' || !Array.isArray(data.data)) throw new Error(QUOTE_FAILED);
  const row = data.data.find((item: unknown) => isObject(item) && item.symbol === symbol);
  if (!isObject(row)) throw new Error(`Bitget 资金账户币种 ${coin} 缺少现价行情；本次未更新资产数据`);
  const price = parseDecimal(row.lastPrice, QUOTE_FAILED);
  if (price <= 0) throw new Error(QUOTE_FAILED);
  let rawTs: number;
  if (row.ts !== undefined) {
    if (typeof row.ts !== 'string' || !/^\d{1,16}$/.test(row.ts)) throw new Error(QUOTE_FAILED);
    rawTs = Number(row.ts);
  } else if (typeof data.requestTime === 'number' && Number.isSafeInteger(data.requestTime)) {
    rawTs = data.requestTime;
  } else {
    rawTs = receivedAt;
  }
  const current = now();
  if (!Number.isSafeInteger(rawTs) || rawTs <= 0 || current - rawTs > QUOTE_MAX_AGE_MS || rawTs - current > QUOTE_FUTURE_SKEW_MS) {
    throw new Error(QUOTE_FAILED);
  }
  return { price, at: Math.min(receivedAt, rawTs) };
}

export async function syncBitget(c: BitgetAuthCredential, options: SyncBitgetOptions = {}): Promise<BitgetBalanceRead> {
  const fetcher = options.fetcher ?? fetch;
  const quoteFetcher = options.quoteFetcher ?? fetcher;
  const now = options.now ?? Date.now;
  const stop = new AbortController();
  const signal = anySignal([stop.signal, options.signal], 12_000);
  const check = () => {
    signal.throwIfAborted();
    options.check?.();
  };
  const ctx: WalletRead<BitgetAuthCredential> = {
    credential: c,
    fetcher,
    signal,
    now,
    deniedAt: options.deniedAt ?? 0,
    check,
  };
  const failIncomplete = () => new Error(INCOMPLETE);

  try {
    const verifiedAt = await verifyBitgetAccount(ctx);
    if (c.accountMode === 'uta') {
      const [assetsOutcome, fundingOutcome] = await Promise.allSettled([
        bitgetVerifiedGet(ctx, '/api/v3/account/assets', { maxBytes: MAX_BALANCE_BYTES, invalidError: failIncomplete }),
        bitgetVerifiedGet(ctx, '/api/v3/account/funding-assets', { maxBytes: MAX_BALANCE_BYTES, invalidError: failIncomplete }),
      ]);
      const rejectedReasons = [assetsOutcome, fundingOutcome]
        .filter((item): item is PromiseRejectedResult => item.status === 'rejected')
        .map(item => item.reason);
      if (rejectedReasons.length > 0) {
        const permErr = rejectedReasons.find(r => r instanceof PositionsPermissionError);
        if (permErr) throw permErr;
        const throttleErr = rejectedReasons.find(r => r instanceof BitgetReadThrottle);
        if (throttleErr) throw throttleErr;
        throw rejectedReasons[0];
      }
      const assetsRes = (assetsOutcome as PromiseFulfilledResult<{ at: number; data: unknown }>).value;
      const fundingRes = (fundingOutcome as PromiseFulfilledResult<{ at: number; data: unknown }>).value;
      if (!isObject(assetsRes.data) || !Array.isArray(assetsRes.data.assets) || assetsRes.data.assets.length > 500) {
        throw failIncomplete();
      }
      if (!Array.isArray(fundingRes.data) || fundingRes.data.length > 500) {
        throw failIncomplete();
      }
      const utaEquity = parseDecimal(assetsRes.data.accountEquity, 'Bitget 统一账户净权益不是有效数值；已保留上次数据');
      const details: Balance[] = [];
      for (const item of assetsRes.data.assets) {
        if (!isObject(item) || typeof item.coin !== 'string' || !item.coin.trim()) throw failIncomplete();
        const coin = item.coin.trim();
        const quantity = parseDecimal(item.equity, INCOMPLETE);
        const value = parseDecimal(item.usdValue, INCOMPLETE);
        if (quantity === 0 && value === 0) continue;
        const unitPrice = quantity === 0 ? 0 : value / quantity;
        if (!Number.isFinite(unitPrice)) throw failIncomplete();
        details.push({ coin, account: '统一账户（净权益）', quantity, value, price: unitPrice });
      }

      const fundingCoins = new Set<string>();
      const nonZeroFunding: { coin: string; quantity: number }[] = [];
      for (const item of fundingRes.data) {
        if (!isObject(item) || typeof item.coin !== 'string' || !item.coin.trim()) throw failIncomplete();
        const coin = item.coin.trim().toUpperCase();
        if (fundingCoins.has(coin)) throw new Error('Bitget 资金账户币种重复，无法确认总额；已保留上次数据');
        fundingCoins.add(coin);
        const quantity = parseDecimal(item.balance, INCOMPLETE);
        if (quantity < 0) throw new Error('Bitget 资金账户返回负余额，已保留上次数据');
        if (quantity === 0) continue;
        nonZeroFunding.push({ coin, quantity });
      }

      let fundingTotal = 0;
      let quoteAt = Math.min(verifiedAt, assetsRes.at, fundingRes.at);
      if (nonZeroFunding.length > 0) {
        let usdtPromise: Promise<{ price: number; at: number }> | null = null;
        const getUsdt = () => (usdtPromise ??= readUsdtQuote(options.prices, quoteFetcher, now, signal));
        for (const item of nonZeroFunding) {
          let price: number;
          if (item.coin === 'USD') {
            price = 1;
          } else if (item.coin === 'USDT') {
            const usdt = await getUsdt();
            price = usdt.price;
            quoteAt = Math.min(quoteAt, usdt.at);
          } else {
            const preset = validQuoteFromPrices(options.prices, item.coin, now());
            if (preset) {
              price = preset.price;
              quoteAt = Math.min(quoteAt, preset.at);
            } else {
              const [usdt, spot] = await Promise.all([
                getUsdt(),
                readBitgetSpotUsdtPrice(item.coin, quoteFetcher, now, signal),
              ]);
              price = mulUsd(spot.price, usdt.price);
              quoteAt = Math.min(quoteAt, usdt.at, spot.at);
            }
          }
          const value = mulUsd(item.quantity, price);
          fundingTotal += value;
          if (!Number.isFinite(fundingTotal)) throw new Error('Bitget 资金账户估值超出范围；本次未更新资产数据');
          details.push({ coin: item.coin, account: '资金账户', quantity: item.quantity, price, value });
        }
      }

      const total = utaEquity + fundingTotal;
      if (!Number.isFinite(total)) throw new Error('Bitget 账户总资产估值超出范围；本次未更新资产数据');
      return {
        total: total === 0 ? 0 : total,
        details,
        updatedAt: new Date(quoteAt).toISOString(),
        verifiedAt,
      };
    }

    // Classic mode: /api/v2/account/all-account-balance
    const balanceRes = await bitgetVerifiedGet(ctx, '/api/v2/account/all-account-balance', {
      maxBytes: MAX_BALANCE_BYTES,
      invalidError: failIncomplete,
    });
    if (!Array.isArray(balanceRes.data) || balanceRes.data.length === 0 || balanceRes.data.length > 64) {
      throw failIncomplete();
    }
    const seenTypes = new Set<string>();
    const rawRows: { account: string; usdt: number }[] = [];
    let otherAccounts = 0;
    for (const item of balanceRes.data) {
      if (!isObject(item) || typeof item.accountType !== 'string' || !item.accountType.trim()) throw failIncomplete();
      const rawType = item.accountType.trim().toLowerCase();
      if (SUMMARY_ACCOUNT_TYPES.has(rawType)) throw new Error('Bitget 经典账户返回汇总行，已中止累加防重复计入；已保留上次数据');
      if (seenTypes.has(rawType)) throw new Error('Bitget 经典账户类型重复，无法确认总额；已保留上次数据');
      seenTypes.add(rawType);
      const usdt = parseDecimal(item.usdtBalance, 'Bitget USDT 估值不是有效数值；已保留上次数据');
      const label = Object.hasOwn(CLASSIC_ACCOUNT_NAMES, rawType)
        ? CLASSIC_ACCOUNT_NAMES[rawType]!
        : `其他账户 ${++otherAccounts}`;
      rawRows.push({ account: `${label}（折合 USDT）`, usdt });
    }
    const usdt = await readUsdtQuote(options.prices, quoteFetcher, now, signal);
    const details: Balance[] = [];
    let total = 0;
    for (const row of rawRows) {
      const value = mulUsd(row.usdt, usdt.price);
      total += value;
      if (!Number.isFinite(total)) throw new Error('Bitget 美元换算结果无效；本次未更新资产数据');
      details.push({ coin: 'USDT', account: row.account, quantity: row.usdt, price: usdt.price, value });
    }
    const at = Math.min(verifiedAt, balanceRes.at, usdt.at);
    return {
      total: total === 0 ? 0 : total,
      details,
      updatedAt: new Date(at).toISOString(),
      verifiedAt,
    };
  } catch (error) {
    if (error instanceof PositionsPermissionError || error instanceof BitgetReadThrottle) throw error;
    if (error instanceof Error && error.message.startsWith('Bitget ')) throw error;
    throw new Error('Bitget 资产估值读取失败，请检查网络连接或权限后重试；已保留上次数据');
  } finally {
    stop.abort();
  }
}
