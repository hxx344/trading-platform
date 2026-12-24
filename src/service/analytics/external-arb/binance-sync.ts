// Binance 外部套利只读合约同步器（docs/analytics.md）：
// - 严守 L209：同步前必先通过 readBinanceWallet(permissions) 校验只读权限，遇 PositionsPermissionError 立停并清理失效修订缓存
// - 同时兼容标准 U 本位（/fapi/v1/*）与统一账户 PM-UM（/papi/v1/um/*），保留 orderId 供与 apyx-exec / apyx-flash-loop 精确排重（L205）
// - 严守 L093（7 天切片 + 满 1,000 条二分拆窗 + 请求预算上限显式标 truncated）与 L206（anySignal）
import { anySignal } from '../../../any-signal.mjs';
import type { BinanceStrcZeroSnapshot } from '../../../asset/position-snapshots.ts';
import { PositionsPermissionError } from '../../../asset/positions-values.ts';
import { BinanceReadThrottle, readBinanceSignedResponse, readBinanceWallet } from '../../../asset/sources/binance-wallet.ts';
import type { BinanceCredential } from '../../../asset/sources/exchanges.ts';
import { binanceSignedQuery } from '../../../vendor/binance.mjs';
import { errorSummary, finiteNum, isObj, parseDecimalNum, strOrNull } from '../types.ts';
import { savePrefix, timeWindows } from './time-windows.ts';
import type { ExternalArbStore } from './store.ts';
import type { ExternalArbStrategy, SyncCursorRecord, VenueFillRow, VenueFundingRow } from './types.ts';

const ALLOWED_PATHS = {
  umTrades: { host: 'https://fapi.binance.com', path: '/fapi/v1/userTrades', scope: 'um' },
  umIncome: { host: 'https://fapi.binance.com', path: '/fapi/v1/income', scope: 'um' },
  pmTrades: { host: 'https://papi.binance.com', path: '/papi/v1/um/userTrades', scope: 'pm-um' },
  pmIncome: { host: 'https://papi.binance.com', path: '/papi/v1/um/income', scope: 'pm-um' },
} as const;

type EndpointDef = (typeof ALLOWED_PATHS)[keyof typeof ALLOWED_PATHS];

export const SYMBOL_TARGETS: ReadonlyArray<{ symbol: string; strategy: ExternalArbStrategy }> = [
  { symbol: 'ANTUSDT', strategy: 'ant-arb' },
  { symbol: 'ANTHROPICUSDT', strategy: 'ant-arb' },
  { symbol: 'STRCUSDT', strategy: 'apyx-onchain-arb' },
];

const WEEK_MS = 7 * 86_400_000;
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

// 满页只是拆窗线索，拆分后的完整子窗必须覆盖父页已见的每一个流水编号和时刻。
function strcPageKeys(rows: unknown[], funding: boolean, start: number, end: number) {
  const keys = new Map<string, number>();
  for (const raw of rows) {
    if (!isObj(raw) || raw.symbol !== 'STRCUSDT') throw new Error('Binance STRC 流水标的与请求不符，无法确认连续覆盖');
    const time = finiteNum(raw.time);
    const id = funding ? raw.tranId : raw.id;
    const key = typeof id === 'number' && Number.isSafeInteger(id) ? String(id) : strOrNull(id);
    if (!key || keys.has(key) || time === null || !Number.isSafeInteger(time) || time <= 0 || time < start || time > end) {
      throw new Error('Binance STRC 流水编号或时间异常，无法确认连续覆盖');
    }
    keys.set(key, time);
  }
  return keys;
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
  const funding = baseParams.incomeType === 'FUNDING_FEE';
  const parent = baseParams.symbol === 'STRCUSDT' ? strcPageKeys(list, funding, startMs, endMs) : undefined;
  if (list.length < 1000) return list;
  if (depth >= MAX_SPLITS || endMs - startMs < 2) {
    throw new BudgetTruncatedError();
  }
  const mid = Math.floor((startMs + endMs) / 2);
  const older = await fetchBinanceRange(credential, endpoint, baseParams, startMs, mid, budget, fetcher, now, pacingMs, deniedAt, signal, depth + 1);
  const newer = await fetchBinanceRange(credential, endpoint, baseParams, mid + 1, endMs, budget, fetcher, now, pacingMs, deniedAt, signal, depth + 1);
  const children = [...older, ...newer];
  if (parent) {
    const keys = strcPageKeys(children, funding, startMs, endMs);
    for (const [id, time] of parent) {
      if (keys.get(id) !== time) throw new Error('Binance STRC 拆窗后缺少父页流水，无法确认连续覆盖');
    }
  }
  return children;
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
    strcVerified: symbol === 'STRCUSDT',
    strategy,
    venue: 'binance',
    accountRef: `asset:binance(${scope})`,
    walletHash: null,
    symbol,
    side: sideRaw === 'BUY' ? 'buy' : 'sell',
    positionSide: raw.positionSide === 'LONG' || raw.positionSide === 'SHORT' || raw.positionSide === 'BOTH'
      ? raw.positionSide : null,
    qty,
    price,
    realizedPnlUsd: realized,
    feeUsd,
    feeAsset: commAsset || null,
    orderId: orderId === null || (typeof orderId === 'number' && !Number.isSafeInteger(orderId)) ? null : String(orderId),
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
  if (symbol === 'STRCUSDT' && (!USD_ASSETS.has(asset)
      || (typeof raw.income === 'string' && !/^-?\d+(?:\.\d+)?$/.test(raw.income)))) return null;
  const tranId = finiteNum(raw.tranId) ?? strOrNull(raw.tranId) ?? `${Math.trunc(time)}:${income}`;
  return {
    fundingKey: `bn:${scope}:${symbol}:${String(tranId)}:${Math.trunc(time)}`,
    strategy,
    venue: 'binance',
    accountRef: `asset:binance(${scope})`,
    walletHash: null,
    symbol,
    amountUsd: USD_ASSETS.has(asset) ? income : null,
    strcVerified: symbol === 'STRCUSDT',
    asset,
    tsMs: Math.trunc(time),
    credentialRev,
  };
}

// 成交和资金费共用同一进度规则。失败时只保存已完成的连续区间，不从原始游标推断覆盖。
function historyProgress(
  store: ExternalArbStore,
  previous: SyncCursorRecord | null,
  revision: string,
  requested: number,
  end: number,
  strictStrc: boolean,
) {
  const prev = previous?.credentialRev === revision && (!strictStrc || previous.strcVerified)
    && previous.status !== 'permission_denied'
    && previous.status !== 'idle' && previous.cursorMs > 0 ? previous : null;
  if (previous && !prev) store.saveHistoryResume(previous.streamKey, null);
  const { from, windows } = timeWindows(store, prev, requested, end);
  let cursorMs = prev?.cursorMs ?? 0;
  let coveredFromMs = prev?.coveredFromMs || cursorMs;
  return {
    windows,
    lastSuccessAt: prev?.lastSuccessAt ?? null,
    truncated: prev?.truncated ?? false,
    complete(win: (typeof windows)[number], winEnd: number) {
      if (win.isBackfill && prev) {
        const closed = winEnd === win.end;
        savePrefix(store, prev, from, closed ? null : winEnd);
        if (closed) coveredFromMs = from;
      } else {
        if (cursorMs === 0) coveredFromMs = from;
        cursorMs = Math.max(cursorMs, winEnd);
      }
    },
    checkpoint: () => ({ cursorMs, coveredFromMs, strcVerified: strictStrc }),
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
  readStrcZeroSnapshots?: () => readonly BinanceStrcZeroSnapshot[];
}

export async function syncBinanceExternalArb(opts: BinanceSyncOptions): Promise<void> {
  const { store, credential, credentialRev, strategies, lookbackStartMs, now, fetcher, signal, deniedAt } = opts;
  const pacingMs = opts.spacingMs ?? SPACING_MS;
  const targets = SYMBOL_TARGETS.filter(t => strategies.has(t.strategy));
  if (targets.length === 0) return;

  const initialDenial = deniedAt?.() ?? 0;
  const invalidated = () => initialDenial === Number.MAX_SAFE_INTEGER || (deniedAt?.() ?? 0) !== initialDenial;
  const checkSource = () => {
    if (invalidated()) throw new PositionsPermissionError('Binance 只读来源已变更，停止本轮同步');
  };
  const guardedFetch: typeof fetch = (input, init) => {
    checkSource();
    return fetcher(input, init);
  };

  // L209 凭据轮换清理：同步开始前先清掉其他旧修订的历史数据与游标
  if (!invalidated()) store.purgeBinanceOtherCredentialRevs(credentialRev);

  // L209 前置门控：先验证 Binance API 仍严格保持只读权限且响应晚于最近一次拒绝时间
  const permStreamKey = 'bn:permissions:asset';
  const prevPerm = store.getCursor(permStreamKey);
  const permAttemptAt = now();
  // 拒权使旧证据及所有续读位置一起失效，包括旧版写回的非零拒权游标。
  const rejectSource = (error: unknown): boolean => {
    const changed = invalidated();
    if (!changed && !(error instanceof PositionsPermissionError)) return false;
    store.purgeBinanceByCredentialRev(credentialRev);
    store.upsertCursor({
      streamKey: permStreamKey, strategy: 'shared', venue: 'binance', accountRef: 'asset:binance',
      walletHash: null, cursorMs: 0, coveredFromMs: 0, cursorBlock: 0, lastAttemptAt: permAttemptAt,
      lastSuccessAt: null, cooldownUntil: 0, status: 'permission_denied', truncated: false, recordCount: 0,
      errorSummary: changed ? 'Binance 只读来源已变更，停止本轮同步' : errorSummary(error), credentialRev,
    });
    if (!changed) opts.onPermissionDenied?.(credentialRev, error);
    return true;
  };
  if (invalidated()) { rejectSource(null); return; }
  if (prevPerm?.status === 'permission_denied' || (initialDenial > 0 && (prevPerm?.cursorMs ?? 0) <= initialDenial)) {
    store.purgeBinanceByCredentialRev(credentialRev);
  }
  if (prevPerm && prevPerm.cooldownUntil > permAttemptAt) return;

  try {
    await verifyBinancePermissions(credential, guardedFetch, now, deniedAt, signal);
    checkSource();
    store.upsertCursor({
      streamKey: permStreamKey,
      strategy: 'shared',
      venue: 'binance',
      accountRef: 'asset:binance',
      walletHash: null,
      cursorMs: permAttemptAt,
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
    if (rejectSource(error)) return;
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

  // 只读权限和来源重新核准后，保留资产侧已完成的全仓采样。读取不到快照不阻断原成交与资金费同步。
  if (strategies.has('apyx-onchain-arb') && opts.readStrcZeroSnapshots) {
    const streamKey = 'bn:strc:zero-anchors';
    const tick = now();
    const previous = store.getCursor(streamKey);
    try {
      const snapshots = opts.readStrcZeroSnapshots();
      if (signal?.aborted || rejectSource(null)) return;
      for (const sample of snapshots) {
        if (sample.revision !== credentialRev || (sample.scope !== 'um' && sample.scope !== 'pm-um')
            || !Number.isSafeInteger(sample.startedAt) || sample.startedAt <= initialDenial
            || !Number.isSafeInteger(sample.completedAt) || sample.completedAt < sample.startedAt
            || sample.completedAt > now()) continue;
        store.saveStrcZeroAnchor(sample);
      }
      if (previous?.status === 'error') store.upsertCursor({
        ...previous, status: 'ok', lastAttemptAt: tick, lastSuccessAt: now(), errorSummary: null,
      });
    } catch (error) {
      if (rejectSource(error) || signal?.aborted) return;
      store.upsertCursor({
        streamKey, strategy: 'apyx-onchain-arb', venue: 'binance', accountRef: 'asset:binance',
        walletHash: null, cursorMs: 0, coveredFromMs: 0, cursorBlock: 0, lastAttemptAt: tick,
        lastSuccessAt: previous?.lastSuccessAt ?? null, cooldownUntil: 0, status: 'error', truncated: false,
        recordCount: 0, errorSummary: 'STRC 零仓样本读取或保存失败，缺少期初证据的资金费待核', credentialRev,
      });
    }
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
        const progress = historyProgress(store, prevTrade, credentialRev, lookbackStartMs, nowMs, target.symbol === 'STRCUSDT');
        const budget = { used: 0 };
        let savedCount = 0;

        try {
          for (const win of progress.windows) {
            for (let winStart = win.start; winStart <= win.end; winStart += WEEK_MS) {
              signal?.throwIfAborted();
              const winEnd = Math.min(win.end, winStart + WEEK_MS - 1);
              const rawRows = await fetchBinanceRange(
                credential,
                pair.trades,
                { symbol: target.symbol },
                winStart,
                winEnd,
                budget,
                guardedFetch,
                now,
                pacingMs,
                deniedAt,
                signal,
              );
              checkSource();
              const parsed: VenueFillRow[] = [];
              for (const raw of rawRows) {
                const row = parseBinanceTrade(raw, target.strategy, scope, target.symbol, credentialRev);
                if (target.symbol === 'STRCUSDT' && !row) throw new Error('Binance STRC 成交记录不完整，无法确认连续覆盖');
                if (row) {
                  parsed.push(row);
                }
              }
              if (parsed.length > 0) {
                store.upsertVenueFills(parsed);
                savedCount += parsed.length;
              }
              progress.complete(win, winEnd);
            }
          }
          store.upsertCursor({
            streamKey: tradeKey,
            strategy: target.strategy,
            venue: 'binance',
            accountRef: `asset:binance(${scope})`,
            walletHash: null,
            ...progress.checkpoint(),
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
          if (signal?.aborted && signal.reason?.name !== 'TimeoutError') return;
          if (rejectSource(error)) return;
          if (error instanceof InvalidSymbolSkip && target.symbol !== 'STRCUSDT') {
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
          if (error instanceof BudgetTruncatedError || signal?.aborted) {
            store.upsertCursor({
              streamKey: tradeKey,
              strategy: target.strategy,
              venue: 'binance',
              accountRef: `asset:binance(${scope})`,
              walletHash: null,
              ...progress.checkpoint(),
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
              ...progress.checkpoint(),
              cursorBlock: 0,
              lastAttemptAt: nowMs,
              lastSuccessAt: progress.lastSuccessAt,
              cooldownUntil: throttled ? now() + Math.max(60_000, error.delay) : 0,
              status: throttled ? 'rate_limited' : 'error',
              truncated: progress.truncated,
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
        const progress = historyProgress(store, prevFund, credentialRev, lookbackStartMs, fundAttemptAt, target.symbol === 'STRCUSDT');
        const budget = { used: 0 };
        let savedCount = 0;

        try {
          for (const win of progress.windows) {
            for (let winStart = win.start; winStart <= win.end; winStart += WEEK_MS) {
              signal?.throwIfAborted();
              const winEnd = Math.min(win.end, winStart + WEEK_MS - 1);
              const rawRows = await fetchBinanceRange(
                credential,
                pair.income,
                { symbol: target.symbol, incomeType: 'FUNDING_FEE' },
                winStart,
                winEnd,
                budget,
                guardedFetch,
                now,
                pacingMs,
                deniedAt,
                signal,
              );
              checkSource();
              const parsed: VenueFundingRow[] = [];
              for (const raw of rawRows) {
                const row = parseBinanceFunding(raw, target.strategy, scope, target.symbol, credentialRev);
                if (target.symbol === 'STRCUSDT' && !row) throw new Error('Binance STRC 资金费记录不完整，无法确认连续覆盖');
                if (row) {
                  parsed.push(row);
                }
              }
              if (parsed.length > 0) {
                store.upsertVenueFunding(parsed);
                savedCount += parsed.length;
              }
              progress.complete(win, winEnd);
            }
          }
          store.upsertCursor({
            streamKey: fundKey,
            strategy: target.strategy,
            venue: 'binance',
            accountRef: `asset:binance(${scope})`,
            walletHash: null,
            ...progress.checkpoint(),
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
          if (signal?.aborted && signal.reason?.name !== 'TimeoutError') return;
          if (rejectSource(error)) return;
          if (error instanceof InvalidSymbolSkip && target.symbol !== 'STRCUSDT') {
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
          if (error instanceof BudgetTruncatedError || signal?.aborted) {
            store.upsertCursor({
              streamKey: fundKey,
              strategy: target.strategy,
              venue: 'binance',
              accountRef: `asset:binance(${scope})`,
              walletHash: null,
              ...progress.checkpoint(),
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
              ...progress.checkpoint(),
              cursorBlock: 0,
              lastAttemptAt: fundAttemptAt,
              lastSuccessAt: progress.lastSuccessAt,
              cooldownUntil: throttled ? now() + Math.max(60_000, error.delay) : 0,
              status: throttled ? 'rate_limited' : 'error',
              truncated: progress.truncated,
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
