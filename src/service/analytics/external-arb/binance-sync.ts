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
import type { ExternalArbStrategy, SyncCursorRecord, VenueFillRow, VenueFundingRow } from './types.ts';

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
const SPACING_MS = 100;
const CLOCK_SKEW_MS = 60_000;
const USD_ASSETS = new Set(['USDT', 'USDC', 'USD', 'FDUSD', 'BUSD', 'USDE']);

class InvalidSymbolSkip extends Error {
  constructor() { super('invalid_symbol'); }
}

class ProductScopeUnavailable extends Error {
  constructor(message: string) { super(message); }
}

class BudgetTruncatedError extends Error {
  constructor() { super('binance_budget_truncated'); }
}

async function withTimedSignal<T>(
  signal: AbortSignal | undefined,
  timeoutMs: number,
  fn: (limit: AbortSignal) => Promise<T>,
): Promise<T> {
  const done = new AbortController();
  const limit = anySignal([signal, done.signal], timeoutMs);
  try {
    return await fn(limit);
  } finally {
    done.abort();
  }
}

async function verifyBinancePermissions(
  credential: BinanceCredential,
  fetcher: typeof fetch,
  now: () => number,
  deniedAt?: () => number,
  signal?: AbortSignal,
): Promise<void> {
  await withTimedSignal(signal, REQUEST_TIMEOUT_MS, async limit => {
    const res = await readBinanceWallet(credential, { kind: 'permissions' }, fetcher, limit, now);
    const denied = deniedAt?.() ?? 0;
    const ageHeader = res.headers.get('age');
    const dateHeader = res.headers.get('date');
    const received = now();
    if (ageHeader !== null && !/^\d{1,9}$/.test(ageHeader)) {
      throw new PositionsPermissionError('Binance 只读权限响应 Age 头无效，已拒绝复用');
    }
    if (denied > 0 || dateHeader !== null) {
      const parsedDate = Date.parse(dateHeader ?? '');
      // HTTP Age 向下取整到秒，扣减 999ms 误差上界以严防复用被拒绝前的缓存响应
      const earliest = ageHeader === null ? res.start : res.start - Number(ageHeader) * 1000 - 999;
      const at = Math.min(res.start, parsedDate, earliest);
      if (
        !Number.isSafeInteger(at)
        || at <= denied
        || received < res.start
        || parsedDate > received + CLOCK_SKEW_MS
      ) {
        throw new PositionsPermissionError('Binance 只读权限响应时间早于最近一次权限拒绝或存在缓存过期，已停止同步');
      }
    }
  });
}

function computeTimeWindows(
  prev: SyncCursorRecord | null,
  lookbackStartMs: number,
  nowMs: number,
  sameCredential: boolean,
): Array<{ start: number; end: number; isBackfill: boolean }> {
  if (!prev || !sameCredential || prev.cursorMs <= 0) {
    return [{ start: lookbackStartMs, end: nowMs, isBackfill: false }];
  }
  const windows: Array<{ start: number; end: number; isBackfill: boolean }> = [];
  const prevCoveredFrom = prev.coveredFromMs && prev.coveredFromMs > 0 ? prev.coveredFromMs : prev.cursorMs;
  if (lookbackStartMs < prevCoveredFrom) {
    windows.push({
      start: lookbackStartMs,
      end: Math.min(nowMs, prevCoveredFrom + OVERLAP_MS),
      isBackfill: true,
    });
  }
  const incStart = Math.max(lookbackStartMs, Math.max(0, prev.cursorMs - OVERLAP_MS));
  if (incStart < nowMs) {
    windows.push({ start: incStart, end: nowMs, isBackfill: false });
  }
  return windows;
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
  deniedAt?: () => number,
  signal?: AbortSignal,
): Promise<unknown[]> {
  return withTimedSignal(signal, REQUEST_TIMEOUT_MS, async limit => {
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

    let productVerifiedOk = false;
    const verifyProduct = async () => {
      await verifyBinancePermissions(credential, fetcher, now, deniedAt, limit);
      productVerifiedOk = true;
    };
    let payload: unknown;
    try {
      payload = await readBinanceSignedResponse(response, limit, MAX_BYTES, verifyProduct);
    } catch (err) {
      if (productVerifiedOk && !(err instanceof PositionsPermissionError) && !(err instanceof BinanceReadThrottle)) {
        throw new ProductScopeUnavailable(errorSummary(err));
      }
      throw err;
    }
    if (!Array.isArray(payload)) {
      throw new Error('Binance 历史流水返回格式异常');
    }
    return payload;
  });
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
  deniedAt?: () => number,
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
    deniedAt,
    signal,
  );
  if (list.length < 1000) return list;
  if (depth >= MAX_SPLITS || endMs - startMs < 2) {
    throw new BudgetTruncatedError();
  }
  const mid = Math.floor((startMs + endMs) / 2);
  const older = await fetchBinanceRange(credential, endpoint, baseParams, startMs, mid, budget, fetcher, now, pacingMs, deniedAt, signal, depth + 1);
  const newer = await fetchBinanceRange(credential, endpoint, baseParams, mid + 1, endMs, budget, fetcher, now, pacingMs, deniedAt, signal, depth + 1);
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
  deniedAt?: () => number;
  onPermissionDenied?: (rev: string, error: unknown) => void;
}

export async function syncBinanceExternalArb(opts: BinanceSyncOptions): Promise<void> {
  const { store, credential, credentialRev, strategies, lookbackStartMs, now, fetcher, signal, deniedAt } = opts;
  const pacingMs = opts.spacingMs ?? SPACING_MS;
  const targets = SYMBOL_TARGETS.filter(t => strategies.has(t.strategy));
  if (targets.length === 0) return;

  // L209 凭据轮换清理：同步开始前先清掉其他旧修订的历史数据与游标
  store.purgeBinanceOtherCredentialRevs(credentialRev);

  // L209 前置门控：先验证 Binance API 仍严格保持只读权限且响应晚于最近一次拒绝时间
  const permStreamKey = 'bn:permissions:asset';
  const prevPerm = store.getCursor(permStreamKey);
  const permAttemptAt = now();
  if (prevPerm && prevPerm.cooldownUntil > permAttemptAt) {
    return;
  }

  try {
    await verifyBinancePermissions(credential, fetcher, now, deniedAt, signal);
    store.upsertCursor({
      streamKey: permStreamKey,
      strategy: 'shared',
      venue: 'binance',
      accountRef: 'asset:binance',
      walletHash: null,
      cursorMs: now(),
      coveredFromMs: 0,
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
    if (signal?.aborted) return;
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
        coveredFromMs: 0,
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
      coveredFromMs: 0,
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

  // 逐标的同步 PM-UM 与标准 UM（若某一产品线未开通且只读权限已复核通过，记录跳过并节省 90s 请求预算）
  const endpointPairs: ReadonlyArray<{ trades: EndpointDef; income: EndpointDef }> = [
    { trades: ALLOWED_PATHS.pmTrades, income: ALLOWED_PATHS.pmIncome },
    { trades: ALLOWED_PATHS.umTrades, income: ALLOWED_PATHS.umIncome },
  ];
  const unavailableScopes = new Set<string>();

  for (const target of targets) {
    for (const pair of endpointPairs) {
      if (signal?.aborted) return;
      const scope = pair.trades.scope;
      if (unavailableScopes.has(scope)) continue;
      const tradeKey = `bn:${scope}:trades:${target.symbol}`;
      const fundKey = `bn:${scope}:funding:${target.symbol}`;
      const nowMs = now();
      let symbolInvalidForScope = false;

      // 1. Trades
      const prevTrade = store.getCursor(tradeKey);
      if (!prevTrade || prevTrade.cooldownUntil <= nowMs) {
        const sameCred = prevTrade?.credentialRev === credentialRev;
        const windows = computeTimeWindows(prevTrade, lookbackStartMs, nowMs, sameCred);
        const budget = { used: 0 };
        let maxTs = sameCred ? (prevTrade?.cursorMs ?? 0) : 0;
        let completedUpToMs = sameCred ? (prevTrade?.cursorMs ?? 0) : 0;
        let backfillCompleted = !windows.some(w => w.isBackfill);
        let savedCount = 0;

        try {
          for (const win of windows) {
            for (let winStart = win.start; winStart < win.end; winStart += WEEK_MS) {
              if (signal?.aborted) return;
              const winEnd = Math.min(win.end, winStart + WEEK_MS - 1);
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
                deniedAt,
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
              if (!win.isBackfill && winEnd > completedUpToMs) {
                completedUpToMs = winEnd;
              }
            }
            if (win.isBackfill) backfillCompleted = true;
          }
          const prevCovered = sameCred && prevTrade?.coveredFromMs ? prevTrade.coveredFromMs : 0;
          const nextCovered = prevCovered > 0 ? Math.min(prevCovered, lookbackStartMs) : lookbackStartMs;
          store.upsertCursor({
            streamKey: tradeKey,
            strategy: target.strategy,
            venue: 'binance',
            accountRef: `asset:binance(${scope})`,
            walletHash: null,
            cursorMs: Math.max(maxTs, completedUpToMs, nowMs),
            coveredFromMs: nextCovered,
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
          if (signal?.aborted) return;
          if (error instanceof InvalidSymbolSkip) {
            symbolInvalidForScope = true;
            store.upsertCursor({
              streamKey: tradeKey,
              strategy: target.strategy,
              venue: 'binance',
              accountRef: `asset:binance(${scope})`,
              walletHash: null,
              cursorMs: nowMs,
              coveredFromMs: lookbackStartMs,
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
            store.upsertCursor({
              streamKey: fundKey,
              strategy: target.strategy,
              venue: 'binance',
              accountRef: `asset:binance(${scope})`,
              walletHash: null,
              cursorMs: nowMs,
              coveredFromMs: lookbackStartMs,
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
          if (error instanceof ProductScopeUnavailable) {
            unavailableScopes.add(scope);
            store.upsertCursor({
              streamKey: tradeKey,
              strategy: target.strategy,
              venue: 'binance',
              accountRef: `asset:binance(${scope})`,
              walletHash: null,
              cursorMs: nowMs,
              coveredFromMs: lookbackStartMs,
              cursorBlock: 0,
              lastAttemptAt: nowMs,
              lastSuccessAt: now(),
              cooldownUntil: 0,
              status: 'idle',
              truncated: false,
              recordCount: 0,
              errorSummary: `该账户未开通 ${scope} 产品线，已跳过`,
              credentialRev,
            });
            continue;
          }
          if (error instanceof PositionsPermissionError) {
            store.purgeBinanceByCredentialRev(credentialRev);
            opts.onPermissionDenied?.(credentialRev, error);
            const errText = errorSummary(error);
            store.upsertCursor({
              streamKey: permStreamKey,
              strategy: 'shared',
              venue: 'binance',
              accountRef: 'asset:binance',
              walletHash: null,
              cursorMs: prevPerm?.cursorMs ?? 0,
              coveredFromMs: 0,
              cursorBlock: 0,
              lastAttemptAt: nowMs,
              lastSuccessAt: prevPerm?.lastSuccessAt ?? null,
              cooldownUntil: 0,
              status: 'permission_denied',
              truncated: false,
              recordCount: 0,
              errorSummary: errText,
              credentialRev,
            });
            store.upsertCursor({
              streamKey: tradeKey,
              strategy: target.strategy,
              venue: 'binance',
              accountRef: `asset:binance(${scope})`,
              walletHash: null,
              cursorMs: prevTrade?.cursorMs ?? 0,
              coveredFromMs: prevTrade?.coveredFromMs ?? 0,
              cursorBlock: 0,
              lastAttemptAt: nowMs,
              lastSuccessAt: prevTrade?.lastSuccessAt ?? null,
              cooldownUntil: 0,
              status: 'permission_denied',
              truncated: false,
              recordCount: savedCount,
              errorSummary: errText,
              credentialRev,
            });
            return;
          }
          if (error instanceof BudgetTruncatedError) {
            const prevCovered = sameCred && prevTrade?.coveredFromMs ? prevTrade.coveredFromMs : 0;
            const nextCovered = backfillCompleted
              ? (prevCovered > 0 ? Math.min(prevCovered, lookbackStartMs) : lookbackStartMs)
              : prevCovered;
            store.upsertCursor({
              streamKey: tradeKey,
              strategy: target.strategy,
              venue: 'binance',
              accountRef: `asset:binance(${scope})`,
              walletHash: null,
              cursorMs: Math.max(maxTs, completedUpToMs),
              coveredFromMs: nextCovered,
              cursorBlock: 0,
              lastAttemptAt: nowMs,
              lastSuccessAt: now(),
              cooldownUntil: 0,
              status: 'partial',
              truncated: true,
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
              coveredFromMs: prevTrade?.coveredFromMs ?? 0,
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

      if (symbolInvalidForScope || unavailableScopes.has(scope) || signal?.aborted) continue;

      // 2. Funding
      const prevFund = store.getCursor(fundKey);
      if (!prevFund || prevFund.cooldownUntil <= now()) {
        const fundAttemptAt = now();
        const sameCred = prevFund?.credentialRev === credentialRev;
        const windows = computeTimeWindows(prevFund, lookbackStartMs, fundAttemptAt, sameCred);
        const budget = { used: 0 };
        let maxTs = sameCred ? (prevFund?.cursorMs ?? 0) : 0;
        let completedUpToMs = sameCred ? (prevFund?.cursorMs ?? 0) : 0;
        let backfillCompleted = !windows.some(w => w.isBackfill);
        let savedCount = 0;

        try {
          for (const win of windows) {
            for (let winStart = win.start; winStart < win.end; winStart += WEEK_MS) {
              if (signal?.aborted) return;
              const winEnd = Math.min(win.end, winStart + WEEK_MS - 1);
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
                deniedAt,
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
              if (!win.isBackfill && winEnd > completedUpToMs) {
                completedUpToMs = winEnd;
              }
            }
            if (win.isBackfill) backfillCompleted = true;
          }
          const prevCovered = sameCred && prevFund?.coveredFromMs ? prevFund.coveredFromMs : 0;
          const nextCovered = prevCovered > 0 ? Math.min(prevCovered, lookbackStartMs) : lookbackStartMs;
          store.upsertCursor({
            streamKey: fundKey,
            strategy: target.strategy,
            venue: 'binance',
            accountRef: `asset:binance(${scope})`,
            walletHash: null,
            cursorMs: Math.max(maxTs, completedUpToMs, fundAttemptAt),
            coveredFromMs: nextCovered,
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
          if (signal?.aborted) return;
          if (error instanceof InvalidSymbolSkip) {
            store.upsertCursor({
              streamKey: fundKey,
              strategy: target.strategy,
              venue: 'binance',
              accountRef: `asset:binance(${scope})`,
              walletHash: null,
              cursorMs: fundAttemptAt,
              coveredFromMs: lookbackStartMs,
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
          if (error instanceof ProductScopeUnavailable) {
            unavailableScopes.add(scope);
            store.upsertCursor({
              streamKey: fundKey,
              strategy: target.strategy,
              venue: 'binance',
              accountRef: `asset:binance(${scope})`,
              walletHash: null,
              cursorMs: fundAttemptAt,
              coveredFromMs: lookbackStartMs,
              cursorBlock: 0,
              lastAttemptAt: fundAttemptAt,
              lastSuccessAt: now(),
              cooldownUntil: 0,
              status: 'idle',
              truncated: false,
              recordCount: 0,
              errorSummary: `该账户未开通 ${scope} 产品线，已跳过`,
              credentialRev,
            });
            continue;
          }
          if (error instanceof PositionsPermissionError) {
            store.purgeBinanceByCredentialRev(credentialRev);
            opts.onPermissionDenied?.(credentialRev, error);
            const errText = errorSummary(error);
            store.upsertCursor({
              streamKey: permStreamKey,
              strategy: 'shared',
              venue: 'binance',
              accountRef: 'asset:binance',
              walletHash: null,
              cursorMs: prevPerm?.cursorMs ?? 0,
              coveredFromMs: 0,
              cursorBlock: 0,
              lastAttemptAt: fundAttemptAt,
              lastSuccessAt: prevPerm?.lastSuccessAt ?? null,
              cooldownUntil: 0,
              status: 'permission_denied',
              truncated: false,
              recordCount: 0,
              errorSummary: errText,
              credentialRev,
            });
            store.upsertCursor({
              streamKey: fundKey,
              strategy: target.strategy,
              venue: 'binance',
              accountRef: `asset:binance(${scope})`,
              walletHash: null,
              cursorMs: prevFund?.cursorMs ?? 0,
              coveredFromMs: prevFund?.coveredFromMs ?? 0,
              cursorBlock: 0,
              lastAttemptAt: fundAttemptAt,
              lastSuccessAt: prevFund?.lastSuccessAt ?? null,
              cooldownUntil: 0,
              status: 'permission_denied',
              truncated: false,
              recordCount: savedCount,
              errorSummary: errText,
              credentialRev,
            });
            return;
          }
          if (error instanceof BudgetTruncatedError) {
            const prevCovered = sameCred && prevFund?.coveredFromMs ? prevFund.coveredFromMs : 0;
            const nextCovered = backfillCompleted
              ? (prevCovered > 0 ? Math.min(prevCovered, lookbackStartMs) : lookbackStartMs)
              : prevCovered;
            store.upsertCursor({
              streamKey: fundKey,
              strategy: target.strategy,
              venue: 'binance',
              accountRef: `asset:binance(${scope})`,
              walletHash: null,
              cursorMs: Math.max(maxTs, completedUpToMs),
              coveredFromMs: nextCovered,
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
              coveredFromMs: prevFund?.coveredFromMs ?? 0,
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
