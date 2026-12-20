// Binance 外部套利只读合约同步器（docs/analytics.md）：
// - 严守 L209：同步前必先通过 readBinanceWallet(permissions) 校验只读权限，遇 PositionsPermissionError 立停并清理失效修订缓存
// - 同时兼容标准 U 本位（/fapi/v1/*）与统一账户 PM-UM（/papi/v1/um/*），保留 orderId 供与 apyx-exec / apyx-flash-loop 精确排重（L205）
// - 严守 L093（7 天切片 + 满 1,000 条二分拆窗 + 请求预算上限显式标 truncated）与 L206（anySignal）
import { anySignal } from '../../../any-signal.mjs';
import { PositionsPermissionError } from '../../../asset/positions-values.ts';
import { BinanceReadThrottle, readBinanceSignedResponse, readBinanceWallet } from '../../../asset/sources/binance-wallet.ts';
import type { BinanceCredential } from '../../../asset/sources/exchanges.ts';
import { binanceSignedQuery } from '../../../vendor/binance.mjs';
import { errorSummary, finiteNum, isObj, parseDecimalNum, strOrNull } from '../types.ts';
import type { ExternalArbStore } from './store.ts';
import type { ExternalArbStrategy, VenueFillRow, VenueFundingRow } from './types.ts';

const ALLOWED_PATHS = {
  umTrades: { host: 'https://fapi.binance.com', path: '/fapi/v1/userTrades', scope: 'um' },
  umIncome: { host: 'https://fapi.binance.com', path: '/fapi/v1/income', scope: 'um' },
  pmTrades: { host: 'https://papi.binance.com', path: '/papi/v1/um/userTrades', scope: 'pm-um' },
  pmIncome: { host: 'https://papi.binance.com', path: '/papi/v1/um/income', scope: 'pm-um' },
} as const;

type EndpointDef = (typeof ALLOWED_PATHS)[keyof typeof ALLOWED_PATHS];

const SYMBOL_TARGETS: ReadonlyArray<{ symbol: string; strategy: ExternalArbStrategy }> = [
  { symbol: 'ANTUSDT', strategy: 'ant-arb' },
  { symbol: 'ANTHROPICUSDT', strategy: 'ant-arb' },
  { symbol: 'STRCUSDT', strategy: 'apyx-onchain-arb' },
];

const WEEK_MS = 7 * 86_400_000;
const OVERLAP_MS = 10 * 60_000;
const REQUEST_TIMEOUT_MS = 10_000;
const MAX_BYTES = 2 * 1024 * 1024;
const MAX_REQUESTS_PER_STREAM = 60;
const MAX_SPLITS = 5;
const SPACING_MS = 250;
const USD_ASSETS = new Set(['USDT', 'USDC', 'USD', 'FDUSD', 'BUSD', 'USDE']);

class InvalidSymbolSkip extends Error {
  constructor() { super('invalid_symbol'); }
}

class BudgetTruncatedError extends Error {
  constructor() { super('binance_budget_truncated'); }
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve, reject) => {
    if (signal?.aborted) { reject(signal.reason ?? new Error('aborted')); return; }
    const onAbort = () => { clearTimeout(timer); reject(signal?.reason ?? new Error('aborted')); };
    const timer = setTimeout(() => { signal?.removeEventListener('abort', onAbort); resolve(); }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

async function binanceSignedGet(
  credential: BinanceCredential,
  endpoint: EndpointDef,
  params: Record<string, string>,
  fetcher: typeof fetch,
  now: () => number,
  signal?: AbortSignal,
): Promise<unknown[]> {
  const limit = anySignal([signal], REQUEST_TIMEOUT_MS);
  const queryParams = new URLSearchParams(params);
  const { query, headers } = binanceSignedQuery(credential, queryParams, {
    timestamp: String(now()),
    recvWindow: '10000',
  });
  const response = await fetcher(`${endpoint.host}${endpoint.path}?${query}`, {
    method: 'GET',
    headers,
    redirect: 'manual',
    cache: 'no-store',
    signal: limit,
  });

  // 特殊处理 -1121（未知/未上线交易对），不视为鉴权或接口故障
  if (!response.redirected && response.status === 400) {
    const cloned = response.clone();
    try {
      const body = await cloned.json() as unknown;
      if (isObj(body) && body.code === -1121) {
        void response.body?.cancel().catch(() => {});
        throw new InvalidSymbolSkip();
      }
    } catch (err) {
      if (err instanceof InvalidSymbolSkip) throw err;
    }
  }

  const verifyProduct = async () => {
    await readBinanceWallet(credential, { kind: 'permissions' }, fetcher, limit, now);
  };
  const payload = await readBinanceSignedResponse(response, limit, MAX_BYTES, verifyProduct);
  if (!Array.isArray(payload)) {
    throw new Error('Binance 历史流水返回格式异常');
  }
  return payload;
}

async function fetchBinanceRange(
  credential: BinanceCredential,
  endpoint: EndpointDef,
  baseParams: Record<string, string>,
  startMs: number,
  endMs: number,
  budget: { used: number },
  fetcher: typeof fetch,
  now: () => number,
  pacingMs: number,
  signal?: AbortSignal,
  depth = 0,
): Promise<unknown[]> {
  if (budget.used >= MAX_REQUESTS_PER_STREAM) {
    throw new BudgetTruncatedError();
  }
  if (budget.used > 0) await sleep(pacingMs, signal);
  budget.used += 1;

  const list = await binanceSignedGet(
    credential,
    endpoint,
    {
      ...baseParams,
      startTime: String(Math.trunc(startMs)),
      endTime: String(Math.trunc(endMs)),
      limit: '1000',
    },
    fetcher,
    now,
    signal,
  );
  if (list.length < 1000) return list;
  if (depth >= MAX_SPLITS || endMs - startMs < 2) {
    throw new BudgetTruncatedError();
  }
  const mid = Math.floor((startMs + endMs) / 2);
  const older = await fetchBinanceRange(credential, endpoint, baseParams, startMs, mid, budget, fetcher, now, pacingMs, signal, depth + 1);
  const newer = await fetchBinanceRange(credential, endpoint, baseParams, mid + 1, endMs, budget, fetcher, now, pacingMs, signal, depth + 1);
  return [...older, ...newer];
}

function parseBinanceTrade(
  raw: unknown,
  strategy: ExternalArbStrategy,
  scope: string,
  symbol: string,
  credentialRev: string,
): VenueFillRow | null {
  if (!isObj(raw)) return null;
  const id = finiteNum(raw.id) ?? strOrNull(raw.id);
  const time = finiteNum(raw.time);
  const sideRaw = strOrNull(raw.side)?.toUpperCase();
  const qty = strOrNull(raw.qty) ?? (finiteNum(raw.qty) !== null ? String(raw.qty) : null);
  const price = strOrNull(raw.price) ?? (finiteNum(raw.price) !== null ? String(raw.price) : null);
  if (id === null || time === null || !qty || !price || (sideRaw !== 'BUY' && sideRaw !== 'SELL')) {
    return null;
  }
  const realized = parseDecimalNum(raw.realizedPnl);
  const comm = parseDecimalNum(raw.commission);
  const commAsset = (strOrNull(raw.commissionAsset) ?? '').toUpperCase();
  // 统一成本符号：正数表示手续费支出，负数表示返佣；非 USD 稳定币不猜汇率（留 null）
  const feeUsd = comm === null
    ? null
    : (comm === 0 || (commAsset !== '' && USD_ASSETS.has(commAsset)) ? comm : null);
  const orderId = finiteNum(raw.orderId) ?? strOrNull(raw.orderId);

  return {
    fillKey: `bn:${scope}:${symbol}:${String(id)}`,
    strategy,
    venue: 'binance',
    accountRef: `asset:binance(${scope})`,
    walletHash: null,
    symbol,
    side: sideRaw === 'BUY' ? 'buy' : 'sell',
    qty,
    price,
    realizedPnlUsd: realized,
    feeUsd,
    feeAsset: commAsset || null,
    orderId: orderId !== null ? String(orderId) : null,
    txHash: null,
    sourceKind: 'fill',
    tsMs: Math.trunc(time),
    credentialRev,
  };
}

function parseBinanceFunding(
  raw: unknown,
  strategy: ExternalArbStrategy,
  scope: string,
  symbol: string,
  credentialRev: string,
): VenueFundingRow | null {
  if (!isObj(raw)) return null;
  if (strOrNull(raw.incomeType) !== 'FUNDING_FEE') return null;
  const time = finiteNum(raw.time);
  const income = parseDecimalNum(raw.income);
  const asset = (strOrNull(raw.asset) ?? '').toUpperCase();
  if (time === null || income === null || !asset) return null;
  const tranId = finiteNum(raw.tranId) ?? strOrNull(raw.tranId) ?? `${Math.trunc(time)}:${income}`;
  return {
    fundingKey: `bn:${scope}:${symbol}:${String(tranId)}:${Math.trunc(time)}`,
    strategy,
    venue: 'binance',
    accountRef: `asset:binance(${scope})`,
    walletHash: null,
    symbol,
    amountUsd: USD_ASSETS.has(asset) ? income : null,
    asset,
    tsMs: Math.trunc(time),
    credentialRev,
  };
}

export interface BinanceSyncOptions {
  store: ExternalArbStore;
  credential: BinanceCredential;
  credentialRev: string;
  strategies: ReadonlySet<ExternalArbStrategy>;
  lookbackStartMs: number;
  now: () => number;
  fetcher: typeof fetch;
  spacingMs?: number;
  signal?: AbortSignal;
  onPermissionDenied?: (rev: string, error: unknown) => void;
}

export async function syncBinanceExternalArb(opts: BinanceSyncOptions): Promise<void> {
  const { store, credential, credentialRev, strategies, lookbackStartMs, now, fetcher, signal } = opts;
  const pacingMs = opts.spacingMs ?? SPACING_MS;
  const targets = SYMBOL_TARGETS.filter(t => strategies.has(t.strategy));
  if (targets.length === 0) return;

  // L209 前置门控：先验证 Binance API 仍严格保持只读权限
  const permStreamKey = 'bn:permissions:asset';
  const prevPerm = store.getCursor(permStreamKey);
  const permAttemptAt = now();
  if (prevPerm && prevPerm.cooldownUntil > permAttemptAt) {
    return;
  }

  try {
    const permLimit = anySignal([signal], REQUEST_TIMEOUT_MS);
    await readBinanceWallet(credential, { kind: 'permissions' }, fetcher, permLimit, now);
    store.upsertCursor({
      streamKey: permStreamKey,
      strategy: 'shared',
      venue: 'binance',
      accountRef: 'asset:binance',
      walletHash: null,
      cursorMs: now(),
      cursorBlock: 0,
      lastAttemptAt: permAttemptAt,
      lastSuccessAt: now(),
      cooldownUntil: 0,
      status: 'ok',
      truncated: false,
      recordCount: 0,
      errorSummary: null,
      credentialRev,
    });
  } catch (error) {
    if (error instanceof PositionsPermissionError) {
      store.purgeBinanceByCredentialRev(credentialRev);
      opts.onPermissionDenied?.(credentialRev, error);
      store.upsertCursor({
        streamKey: permStreamKey,
        strategy: 'shared',
        venue: 'binance',
        accountRef: 'asset:binance',
        walletHash: null,
        cursorMs: prevPerm?.cursorMs ?? 0,
        cursorBlock: 0,
        lastAttemptAt: permAttemptAt,
        lastSuccessAt: prevPerm?.lastSuccessAt ?? null,
        cooldownUntil: 0,
        status: 'permission_denied',
        truncated: false,
        recordCount: 0,
        errorSummary: errorSummary(error),
        credentialRev,
      });
      return;
    }
    const throttled = error instanceof BinanceReadThrottle;
    store.upsertCursor({
      streamKey: permStreamKey,
      strategy: 'shared',
      venue: 'binance',
      accountRef: 'asset:binance',
      walletHash: null,
      cursorMs: prevPerm?.cursorMs ?? 0,
      cursorBlock: 0,
      lastAttemptAt: permAttemptAt,
      lastSuccessAt: prevPerm?.lastSuccessAt ?? null,
      cooldownUntil: throttled ? now() + Math.max(60_000, error.delay) : 0,
      status: throttled ? 'rate_limited' : 'error',
      truncated: false,
      recordCount: 0,
      errorSummary: errorSummary(error),
      credentialRev,
    });
    return;
  }

  // 逐标的同步 UM 与 PM-UM（若某一产品线未开通则优雅降级跳过，不影响另一产品线）
  const endpointPairs: ReadonlyArray<{ trades: EndpointDef; income: EndpointDef }> = [
    { trades: ALLOWED_PATHS.pmTrades, income: ALLOWED_PATHS.pmIncome },
    { trades: ALLOWED_PATHS.umTrades, income: ALLOWED_PATHS.umIncome },
  ];

  for (const target of targets) {
    for (const pair of endpointPairs) {
      const scope = pair.trades.scope;
      const tradeKey = `bn:${scope}:trades:${target.symbol}`;
      const fundKey = `bn:${scope}:funding:${target.symbol}`;
      const nowMs = now();

      // 1. Trades
      const prevTrade = store.getCursor(tradeKey);
      if (!prevTrade || prevTrade.cooldownUntil <= nowMs) {
        const startMs = prevTrade && prevTrade.cursorMs > 0 && prevTrade.credentialRev === credentialRev
          ? Math.min(lookbackStartMs, Math.max(0, prevTrade.cursorMs - OVERLAP_MS))
          : lookbackStartMs;
        const budget = { used: 0 };
        let truncated = false;
        let maxTs = prevTrade?.cursorMs ?? 0;
        let savedCount = 0;

        try {
          for (let winStart = startMs; winStart < nowMs; winStart += WEEK_MS) {
            const winEnd = Math.min(nowMs, winStart + WEEK_MS - 1);
            const rawRows = await fetchBinanceRange(
              credential,
              pair.trades,
              { symbol: target.symbol },
              winStart,
              winEnd,
              budget,
              fetcher,
              now,
              pacingMs,
              signal,
            );
            const parsed: VenueFillRow[] = [];
            for (const raw of rawRows) {
              const row = parseBinanceTrade(raw, target.strategy, scope, target.symbol, credentialRev);
              if (row) {
                parsed.push(row);
                if (row.tsMs > maxTs) maxTs = row.tsMs;
              }
            }
            if (parsed.length > 0) {
              store.upsertVenueFills(parsed);
              savedCount += parsed.length;
            }
          }
          store.upsertCursor({
            streamKey: tradeKey,
            strategy: target.strategy,
            venue: 'binance',
            accountRef: `asset:binance(${scope})`,
            walletHash: null,
            cursorMs: Math.max(maxTs, nowMs),
            cursorBlock: 0,
            lastAttemptAt: nowMs,
            lastSuccessAt: now(),
            cooldownUntil: 0,
            status: 'ok',
            truncated: false,
            recordCount: savedCount,
            errorSummary: null,
            credentialRev,
          });
        } catch (error) {
          if (error instanceof InvalidSymbolSkip) {
            store.upsertCursor({
              streamKey: tradeKey,
              strategy: target.strategy,
              venue: 'binance',
              accountRef: `asset:binance(${scope})`,
              walletHash: null,
              cursorMs: nowMs,
              cursorBlock: 0,
              lastAttemptAt: nowMs,
              lastSuccessAt: now(),
              cooldownUntil: 0,
              status: 'ok',
              truncated: false,
              recordCount: 0,
              errorSummary: null,
              credentialRev,
            });
            continue;
          }
          if (error instanceof PositionsPermissionError) {
            store.purgeBinanceByCredentialRev(credentialRev);
            opts.onPermissionDenied?.(credentialRev, error);
            store.upsertCursor({
              streamKey: tradeKey,
              strategy: target.strategy,
              venue: 'binance',
              accountRef: `asset:binance(${scope})`,
              walletHash: null,
              cursorMs: prevTrade?.cursorMs ?? 0,
              cursorBlock: 0,
              lastAttemptAt: nowMs,
              lastSuccessAt: prevTrade?.lastSuccessAt ?? null,
              cooldownUntil: 0,
              status: 'permission_denied',
              truncated: false,
              recordCount: savedCount,
              errorSummary: errorSummary(error),
              credentialRev,
            });
            return;
          }
          if (error instanceof BudgetTruncatedError) {
            truncated = true;
            store.upsertCursor({
              streamKey: tradeKey,
              strategy: target.strategy,
              venue: 'binance',
              accountRef: `asset:binance(${scope})`,
              walletHash: null,
              cursorMs: maxTs,
              cursorBlock: 0,
              lastAttemptAt: nowMs,
              lastSuccessAt: now(),
              cooldownUntil: 0,
              status: 'partial',
              truncated,
              recordCount: savedCount,
              errorSummary: 'Binance 成交流水触发单轮请求/拆窗预算上限，历史可能截断（L093）',
              credentialRev,
            });
          } else {
            const throttled = error instanceof BinanceReadThrottle;
            store.upsertCursor({
              streamKey: tradeKey,
              strategy: target.strategy,
              venue: 'binance',
              accountRef: `asset:binance(${scope})`,
              walletHash: null,
              cursorMs: prevTrade?.cursorMs ?? 0,
              cursorBlock: 0,
              lastAttemptAt: nowMs,
              lastSuccessAt: prevTrade?.lastSuccessAt ?? null,
              cooldownUntil: throttled ? now() + Math.max(60_000, error.delay) : 0,
              status: throttled ? 'rate_limited' : 'error',
              truncated: prevTrade?.truncated ?? false,
              recordCount: savedCount,
              errorSummary: errorSummary(error),
              credentialRev,
            });
            if (throttled) return;
          }
        }
      }

      // 2. Funding
      const prevFund = store.getCursor(fundKey);
      if (!prevFund || prevFund.cooldownUntil <= now()) {
        const fundAttemptAt = now();
        const startMs = prevFund && prevFund.cursorMs > 0 && prevFund.credentialRev === credentialRev
          ? Math.min(lookbackStartMs, Math.max(0, prevFund.cursorMs - OVERLAP_MS))
          : lookbackStartMs;
        const budget = { used: 0 };
        let maxTs = prevFund?.cursorMs ?? 0;
        let savedCount = 0;

        try {
          for (let winStart = startMs; winStart < fundAttemptAt; winStart += WEEK_MS) {
            const winEnd = Math.min(fundAttemptAt, winStart + WEEK_MS - 1);
            const rawRows = await fetchBinanceRange(
              credential,
              pair.income,
              { symbol: target.symbol, incomeType: 'FUNDING_FEE' },
              winStart,
              winEnd,
              budget,
              fetcher,
              now,
              pacingMs,
              signal,
            );
            const parsed: VenueFundingRow[] = [];
            for (const raw of rawRows) {
              const row = parseBinanceFunding(raw, target.strategy, scope, target.symbol, credentialRev);
              if (row) {
                parsed.push(row);
                if (row.tsMs > maxTs) maxTs = row.tsMs;
              }
            }
            if (parsed.length > 0) {
              store.upsertVenueFunding(parsed);
              savedCount += parsed.length;
            }
          }
          store.upsertCursor({
            streamKey: fundKey,
            strategy: target.strategy,
            venue: 'binance',
            accountRef: `asset:binance(${scope})`,
            walletHash: null,
            cursorMs: Math.max(maxTs, fundAttemptAt),
            cursorBlock: 0,
            lastAttemptAt: fundAttemptAt,
            lastSuccessAt: now(),
            cooldownUntil: 0,
            status: 'ok',
            truncated: false,
            recordCount: savedCount,
            errorSummary: null,
            credentialRev,
          });
        } catch (error) {
          if (error instanceof InvalidSymbolSkip) {
            store.upsertCursor({
              streamKey: fundKey,
              strategy: target.strategy,
              venue: 'binance',
              accountRef: `asset:binance(${scope})`,
              walletHash: null,
              cursorMs: fundAttemptAt,
              cursorBlock: 0,
              lastAttemptAt: fundAttemptAt,
              lastSuccessAt: now(),
              cooldownUntil: 0,
              status: 'ok',
              truncated: false,
              recordCount: 0,
              errorSummary: null,
              credentialRev,
            });
            continue;
          }
          if (error instanceof PositionsPermissionError) {
            store.purgeBinanceByCredentialRev(credentialRev);
            opts.onPermissionDenied?.(credentialRev, error);
            store.upsertCursor({
              streamKey: fundKey,
              strategy: target.strategy,
              venue: 'binance',
              accountRef: `asset:binance(${scope})`,
              walletHash: null,
              cursorMs: prevFund?.cursorMs ?? 0,
              cursorBlock: 0,
              lastAttemptAt: fundAttemptAt,
              lastSuccessAt: prevFund?.lastSuccessAt ?? null,
              cooldownUntil: 0,
              status: 'permission_denied',
              truncated: false,
              recordCount: savedCount,
              errorSummary: errorSummary(error),
              credentialRev,
            });
            return;
          }
          if (error instanceof BudgetTruncatedError) {
            store.upsertCursor({
              streamKey: fundKey,
              strategy: target.strategy,
              venue: 'binance',
              accountRef: `asset:binance(${scope})`,
              walletHash: null,
              cursorMs: maxTs,
              cursorBlock: 0,
              lastAttemptAt: fundAttemptAt,
              lastSuccessAt: now(),
              cooldownUntil: 0,
              status: 'partial',
              truncated: true,
              recordCount: savedCount,
              errorSummary: 'Binance 资金费流水触发单轮请求预算上限，历史可能截断（L093）',
              credentialRev,
            });
          } else {
            const throttled = error instanceof BinanceReadThrottle;
            store.upsertCursor({
              streamKey: fundKey,
              strategy: target.strategy,
              venue: 'binance',
              accountRef: `asset:binance(${scope})`,
              walletHash: null,
              cursorMs: prevFund?.cursorMs ?? 0,
              cursorBlock: 0,
              lastAttemptAt: fundAttemptAt,
              lastSuccessAt: prevFund?.lastSuccessAt ?? null,
              cooldownUntil: throttled ? now() + Math.max(60_000, error.delay) : 0,
              status: throttled ? 'rate_limited' : 'error',
              truncated: prevFund?.truncated ?? false,
              recordCount: savedCount,
              errorSummary: errorSummary(error),
              credentialRev,
            });
            if (throttled) return;
          }
        }
      }
    }
  }
}
