// Hyperliquid 外部套利公开只读同步器（docs/analytics.md）：
// - 必拉四类公开接口：userFillsByTime + userTwapSliceFills（补齐被前者遗漏的 TWAP 切片成交，按 tid 去重）+ userFunding + portfolio
// - 严守 L093（满页超上限显式标 truncated）与 L206（使用 anySignal，绝不使用 AbortSignal.any）
import { anySignal } from '../../../any-signal.mjs';
import { readJsonResponse } from '../../../vendor/response.mjs';
import { errorSummary, finiteNum, isObj, parseDecimalNum, strOrNull } from '../types.ts';
import { savePrefix, timeWindows } from './time-windows.ts';
import { addressHash, type ExternalArbStore } from './store.ts';
import {
  maskEvmAddress,
  type ExternalArbStrategy,
  type SyncCursorRecord,
  type VenueAccountSnapshotRow,
  type VenueFillRow,
  type VenueFundingRow,
} from './types.ts';

const HL_INFO_URL = 'https://api.hyperliquid.xyz/info';
const REQUEST_TIMEOUT_MS = 12_000;
const MAX_BYTES = 4 * 1024 * 1024;
const MAX_PAGES = 25;
const FILLS_PAGE_CAP = 2_000;
const FUNDING_PAGE_CAP = 500;
const OVERLAP_MS = 10 * 60_000;
const SPACING_MS = 250;
const RATE_LIMIT_COOLDOWN_MS = 60_000;

const USD_FEE_TOKENS = new Set(['USDC', 'USD', 'USDT', 'USDE', 'USDG', 'USDH']);

class HyperliquidRateLimitError extends Error {
  constructor() { super('Hyperliquid 公开接口触发 429 限流，已进入 60 秒冷却'); }
}

export function classifyHyperliquidCoin(coin: string): ExternalArbStrategy | null {
  const normalized = coin.trim().toLowerCase();
  if (!normalized) return null;
  if (/(?:^|:)(?:anth|ant|anthropic)$/.test(normalized)) return 'ant-arb';
  if (/(?:^|:)strc$/.test(normalized)) return 'apyx-onchain-arb';
  return null;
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

async function postHl(
  body: Record<string, unknown>,
  fetcher: typeof fetch,
  signal?: AbortSignal,
): Promise<unknown> {
  return withTimedSignal(signal, REQUEST_TIMEOUT_MS, async limit => {
    const response = await fetcher(HL_INFO_URL, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
      redirect: 'manual',
      cache: 'no-store',
      signal: limit,
    });
    if (response.status === 429) {
      void response.body?.cancel().catch(() => {});
      throw new HyperliquidRateLimitError();
    }
    if (response.redirected || !response.ok) {
      void response.body?.cancel().catch(() => {});
      throw new Error(`Hyperliquid 读取失败（HTTP ${response.status}）`);
    }
    return readJsonResponse(response, { maxBytes: MAX_BYTES, signal: limit });
  });
}

function parseHlFill(
  raw: unknown,
  wHash: string,
  accountRef: string,
  sourceKind: 'fill' | 'twap_slice',
): VenueFillRow | null {
  if (!isObj(raw)) return null;
  const f = isObj(raw.fill) ? raw.fill : raw;
  const coin = strOrNull(f.coin);
  if (!coin) return null;
  const strategy = classifyHyperliquidCoin(coin);
  if (!strategy) return null;
  const time = finiteNum(f.time);
  const sz = strOrNull(f.sz) ?? (finiteNum(f.sz) !== null ? String(f.sz) : null);
  const px = strOrNull(f.px) ?? (finiteNum(f.px) !== null ? String(f.px) : null);
  const sideRaw = strOrNull(f.side)?.toUpperCase();
  if (time === null || !sz || !px || (sideRaw !== 'B' && sideRaw !== 'A')) return null;

  const tid = finiteNum(f.tid) ?? strOrNull(f.tid);
  const hash = strOrNull(f.hash);
  const fillKey = tid !== null
    ? `hl:${wHash}:${String(tid)}`
    : `hl:${wHash}:h:${hash ?? 'nohash'}:${coin}:${time}:${sz}:${px}`;

  const closedPnl = parseDecimalNum(f.closedPnl);
  const rawFee = parseDecimalNum(f.fee);
  const feeToken = (strOrNull(f.feeToken) ?? 'USDC').toUpperCase();
  const feeUsd = rawFee === null
    ? null
    : (rawFee === 0 || USD_FEE_TOKENS.has(feeToken) ? rawFee : null);
  const oid = finiteNum(f.oid) ?? strOrNull(f.oid);

  return {
    fillKey,
    strategy,
    venue: 'hyperliquid',
    accountRef,
    walletHash: wHash,
    symbol: coin,
    side: sideRaw === 'B' ? 'buy' : 'sell',
    qty: sz,
    price: px,
    realizedPnlUsd: closedPnl,
    feeUsd,
    feeAsset: feeToken,
    orderId: oid !== null ? String(oid) : null,
    txHash: hash,
    sourceKind,
    tsMs: Math.trunc(time),
    credentialRev: null,
  };
}

function parseHlFunding(raw: unknown, wHash: string, accountRef: string): VenueFundingRow | null {
  if (!isObj(raw) || !isObj(raw.delta)) return null;
  const coin = strOrNull(raw.delta.coin);
  if (!coin) return null;
  const strategy = classifyHyperliquidCoin(coin);
  if (!strategy) return null;
  const time = finiteNum(raw.time);
  const usdc = parseDecimalNum(raw.delta.usdc);
  if (time === null || usdc === null) return null;
  const hash = strOrNull(raw.hash) ?? 'nohash';
  return {
    fundingKey: `hl:${wHash}:${hash}:${coin}:${Math.trunc(time)}`,
    strategy,
    venue: 'hyperliquid',
    accountRef,
    walletHash: wHash,
    symbol: coin,
    amountUsd: usdc,
    asset: 'USDC',
    tsMs: Math.trunc(time),
    credentialRev: null,
  };
}

function parseHlPortfolioSnapshot(
  raw: unknown,
  wHash: string,
  accountRef: string,
  nowMs: number,
): VenueAccountSnapshotRow | null {
  if (!Array.isArray(raw)) return null;
  for (const entry of raw) {
    if (!Array.isArray(entry) || entry.length < 2 || entry[0] !== 'allTime') continue;
    const stats = entry[1];
    if (!isObj(stats) || !Array.isArray(stats.pnlHistory) || stats.pnlHistory.length === 0) continue;
    const last = stats.pnlHistory[stats.pnlHistory.length - 1];
    if (!Array.isArray(last) || last.length < 2) continue;
    const pnl = parseDecimalNum(last[1]);
    if (pnl === null) continue;
    return {
      snapshotKey: `hl:${wHash}:allTime`,
      strategy: 'shared',
      venue: 'hyperliquid',
      accountRef,
      walletHash: wHash,
      symbol: 'ALL_TIME',
      positionQty: null,
      realizedPnlUsd: pnl,
      unrealizedPnlUsd: null,
      note: 'Hyperliquid 官方全账户累计盈亏参考（含全部币种，用于对账核验）',
      observedAt: nowMs,
    };
  }
  return null;
}

export interface HyperliquidSyncOptions {
  store: ExternalArbStore;
  address: string;
  lookbackStartMs: number;
  now: () => number;
  fetcher: typeof fetch;
  spacingMs?: number;
  signal?: AbortSignal;
}

export async function syncHyperliquidAddress(opts: HyperliquidSyncOptions): Promise<void> {
  const { store, address, lookbackStartMs, now, fetcher, signal } = opts;
  const pacing = opts.spacingMs ?? SPACING_MS;
  const wHash = addressHash(address);
  const accountRef = maskEvmAddress(address);

  const checkpoint = (kind: 'fills' | 'funding', prev: SyncCursorRecord | null, from: number,
    through: number, backfill: boolean, count: number) => {
    const streamKey = `hl:${kind}:${wHash}`;
    store.upsertCursor({
      streamKey, strategy: 'shared', venue: 'hyperliquid', accountRef, walletHash: wHash,
      cursorMs: backfill ? prev?.cursorMs ?? 0 : Math.max(prev?.cursorMs ?? 0, through),
      coveredFromMs: backfill ? prev?.coveredFromMs : Math.min(prev?.coveredFromMs || from, from),
      cursorBlock: 0, lastAttemptAt: now(), lastSuccessAt: prev?.lastSuccessAt ?? null,
      cooldownUntil: 0, status: 'partial', truncated: true, recordCount: count,
      errorSummary: 'Hyperliquid 历史尚未读完，下轮将从最后一页边界续读',
    });
    if (backfill && prev) savePrefix(store, prev, from, through);
  };

  const runStream = async (
    streamKey: string,
    strategy: ExternalArbStrategy | 'shared',
    runner: (cursor: SyncCursorRecord | null) => Promise<{
      recordCount: number;
      nextCursorMs: number;
      nextCoveredFromMs: number;
      truncated: boolean;
    }>,
  ) => {
    const prev = store.getCursor(streamKey);
    const attemptAt = now();
    if (prev && prev.cooldownUntil > attemptAt) {
      return;
    }
    try {
      const res = await runner(prev);
      store.upsertCursor({
        streamKey,
        strategy,
        venue: 'hyperliquid',
        accountRef,
        walletHash: wHash,
        cursorMs: Math.max(prev?.cursorMs ?? 0, res.nextCursorMs),
        coveredFromMs: res.nextCoveredFromMs,
        cursorBlock: 0,
        lastAttemptAt: attemptAt,
        lastSuccessAt: now(),
        cooldownUntil: 0,
        status: res.truncated ? 'partial' : 'ok',
        truncated: res.truncated,
        recordCount: res.recordCount,
        errorSummary: res.truncated ? '达到单轮分页上限或同毫秒满页，历史记录可能截断（L093）' : null,
        credentialRev: null,
      });
      if (!res.truncated && store.historyResume(streamKey)?.untilMs === 0) store.saveHistoryResume(streamKey, null);
    } catch (error) {
      if (signal?.aborted && signal.reason?.name !== 'TimeoutError') return;
      const saved = store.getCursor(streamKey);
      const rateLimited = error instanceof HyperliquidRateLimitError;
      store.upsertCursor({
        streamKey,
        strategy,
        venue: 'hyperliquid',
        accountRef,
        walletHash: wHash,
        cursorMs: saved?.cursorMs ?? 0,
        coveredFromMs: saved?.coveredFromMs ?? 0,
        cursorBlock: 0,
        lastAttemptAt: attemptAt,
        lastSuccessAt: prev?.lastSuccessAt ?? null,
        cooldownUntil: rateLimited ? now() + RATE_LIMIT_COOLDOWN_MS : 0,
        status: rateLimited ? 'rate_limited' : 'error',
        truncated: saved?.truncated ?? false,
        recordCount: saved?.recordCount ?? 0,
        errorSummary: errorSummary(error),
        credentialRev: null,
      });
      if (rateLimited) throw error;
    }
  };

  try {
    // 1. 常规成交（userFillsByTime，增量前进 + 宽回看补洞 + 同毫秒安全滑窗）
    await runStream(`hl:fills:${wHash}`, 'shared', async prev => {
      const runNow = now();
      const endTime = runNow + 60_000;
      const { from, windows } = timeWindows(store, prev, lookbackStartMs, endTime);
      let truncated = false;
      const seenKeys = new Set<string>();
      let maxSeenTs = prev?.cursorMs ?? 0;
      let pagesUsed = 0;
      let backfillDone = !windows.some(w => w.isBackfill);

      for (const win of windows) {
        if (pagesUsed >= MAX_PAGES) {
          truncated = true;
          break;
        }
        let startTime = win.start;
        let winTruncated = false;
        for (; pagesUsed < MAX_PAGES; pagesUsed++) {
          if (pagesUsed > 0) await sleep(pacing, signal);
          const raw = await postHl(
            { type: 'userFillsByTime', user: address, startTime, endTime: win.end, aggregateByTime: false },
            fetcher,
            signal,
          );
          if (!Array.isArray(raw)) throw new Error('Hyperliquid userFillsByTime 返回格式异常');
          const parsed: VenueFillRow[] = [];
          let pageMaxTs = 0;
          for (const item of raw) {
            const t = isObj(item) ? finiteNum(item.time) : null;
            if (t !== null && t > pageMaxTs) pageMaxTs = Math.trunc(t);
            const row = parseHlFill(item, wHash, accountRef, 'fill');
            if (row) {
              parsed.push(row);
              seenKeys.add(row.fillKey);
            }
          }
          if (parsed.length > 0) store.upsertVenueFills(parsed);
          if (!win.isBackfill && pageMaxTs > maxSeenTs) maxSeenTs = pageMaxTs;
          if (raw.length < FILLS_PAGE_CAP) {
            pagesUsed += 1;
            break;
          }
          if (pageMaxTs > win.end) throw new Error('Hyperliquid 返回越界历史');
          const left = win.isBackfill || backfillDone ? from : prev?.coveredFromMs || prev?.cursorMs || from;
          checkpoint('fills', prev, left, Math.max(startTime, pageMaxTs), win.isBackfill, seenKeys.size);
          if (pagesUsed === MAX_PAGES - 1 || pageMaxTs <= startTime) {
            truncated = true;
            winTruncated = true;
            pagesUsed += 1;
            break;
          }
          // 不加 +1，靠 fill_key 主键去重保留边界同毫秒其余成交；若整页停在同毫秒则下一轮 pageMaxTs <= startTime 触发 truncated
          startTime = pageMaxTs;
        }
        if (win.isBackfill && !winTruncated && prev) {
          savePrefix(store, prev, from, null);
          backfillDone = true;
        }
        if (truncated) break;
      }

      const prevCovered = prev?.coveredFromMs ?? 0;
      const nextCoveredFromMs = backfillDone
        ? (prevCovered > 0 ? Math.min(prevCovered, from) : from)
        : prevCovered;
      return {
        recordCount: seenKeys.size,
        nextCursorMs: truncated ? maxSeenTs : Math.max(maxSeenTs, runNow),
        nextCoveredFromMs,
        truncated,
      };
    });

    if (signal?.aborted) return;
    await sleep(pacing, signal);

    // 2. TWAP 切片成交（userTwapSliceFills，必拉：补齐 userFillsByTime 遗漏的 TWAP 盈亏与持仓）
    await runStream(`hl:twap:${wHash}`, 'shared', async prev => {
      const raw = await postHl({ type: 'userTwapSliceFills', user: address }, fetcher, signal);
      if (!Array.isArray(raw)) throw new Error('Hyperliquid userTwapSliceFills 返回格式异常');
      const parsed: VenueFillRow[] = [];
      const queued = store.historyResume(`hl:twap:${wHash}`);
      const covered = prev?.coveredFromMs || 0;
      const from = Math.min(lookbackStartMs, queued?.fromMs ?? lookbackStartMs,
        prev?.truncated && covered ? covered : lookbackStartMs);
      // 切片列表没有分页。旧库下界未知或上次满页时，重新核对目标内的切片，仍按 tid 去重。
      const recheck = Boolean(queued || prev?.truncated || !covered);
      const recent = prev?.cursorMs ? prev.cursorMs - OVERLAP_MS : from;
      let maxTs = prev?.cursorMs ?? 0;
      for (const item of raw) {
        const row = parseHlFill(item, wHash, accountRef, 'twap_slice');
        if (row && (row.tsMs >= recent || (row.tsMs >= from && (recheck || row.tsMs < covered)))) {
          parsed.push(row);
          if (row.tsMs > maxTs) maxTs = row.tsMs;
        }
      }
      if (parsed.length > 0) store.upsertVenueFills(parsed);
      const truncated = raw.length >= FILLS_PAGE_CAP;
      return {
        recordCount: parsed.length,
        nextCursorMs: truncated ? prev?.cursorMs ?? 0 : Math.max(maxTs, now()),
        nextCoveredFromMs: truncated ? covered : Math.min(covered || from, from),
        truncated,
      };
    });

    if (signal?.aborted) return;
    await sleep(pacing, signal);

    // 3. 资金费率（userFunding，500/页同毫秒安全滑窗）
    await runStream(`hl:funding:${wHash}`, 'shared', async prev => {
      const runNow = now();
      const endTime = runNow + 60_000;
      const { from, windows } = timeWindows(store, prev, lookbackStartMs, endTime);
      let truncated = false;
      const seenKeys = new Set<string>();
      let maxSeenTs = prev?.cursorMs ?? 0;
      let pagesUsed = 0;
      let backfillDone = !windows.some(w => w.isBackfill);

      for (const win of windows) {
        if (pagesUsed >= MAX_PAGES) {
          truncated = true;
          break;
        }
        let startTime = win.start;
        let winTruncated = false;
        for (; pagesUsed < MAX_PAGES; pagesUsed++) {
          if (pagesUsed > 0) await sleep(pacing, signal);
          const raw = await postHl(
            { type: 'userFunding', user: address, startTime, endTime: win.end },
            fetcher,
            signal,
          );
          if (!Array.isArray(raw)) throw new Error('Hyperliquid userFunding 返回格式异常');
          const parsed: VenueFundingRow[] = [];
          let pageMaxTs = 0;
          for (const item of raw) {
            const t = isObj(item) ? finiteNum(item.time) : null;
            if (t !== null && t > pageMaxTs) pageMaxTs = Math.trunc(t);
            const row = parseHlFunding(item, wHash, accountRef);
            if (row) {
              parsed.push(row);
              seenKeys.add(row.fundingKey);
            }
          }
          if (parsed.length > 0) store.upsertVenueFunding(parsed);
          if (!win.isBackfill && pageMaxTs > maxSeenTs) maxSeenTs = pageMaxTs;
          if (raw.length < FUNDING_PAGE_CAP) {
            pagesUsed += 1;
            break;
          }
          if (pageMaxTs > win.end) throw new Error('Hyperliquid 返回越界历史');
          const left = win.isBackfill || backfillDone ? from : prev?.coveredFromMs || prev?.cursorMs || from;
          checkpoint('funding', prev, left, Math.max(startTime, pageMaxTs), win.isBackfill, seenKeys.size);
          if (pagesUsed === MAX_PAGES - 1 || pageMaxTs <= startTime) {
            truncated = true;
            winTruncated = true;
            pagesUsed += 1;
            break;
          }
          // 同毫秒边界不跳 +1，靠 funding_key 去重，避免漏掉整点同毫秒多币种资金费
          startTime = pageMaxTs;
        }
        if (win.isBackfill && !winTruncated && prev) {
          savePrefix(store, prev, from, null);
          backfillDone = true;
        }
        if (truncated) break;
      }

      const prevCovered = prev?.coveredFromMs ?? 0;
      const nextCoveredFromMs = backfillDone
        ? (prevCovered > 0 ? Math.min(prevCovered, from) : from)
        : prevCovered;
      return {
        recordCount: seenKeys.size,
        nextCursorMs: truncated ? maxSeenTs : Math.max(maxSeenTs, runNow),
        nextCoveredFromMs,
        truncated,
      };
    });

    if (signal?.aborted) return;
    await sleep(pacing, signal);

    // 4. 官方全账户对账锚点（portfolio）
    await runStream(`hl:portfolio:${wHash}`, 'shared', async () => {
      const raw = await postHl({ type: 'portfolio', user: address }, fetcher, signal);
      const snap = parseHlPortfolioSnapshot(raw, wHash, accountRef, now());
      if (snap) store.upsertAccountSnapshots([snap]);
      return { recordCount: snap ? 1 : 0, nextCursorMs: now(), nextCoveredFromMs: 0, truncated: false };
    });
  } catch (error) {
    if (signal?.aborted || error instanceof HyperliquidRateLimitError) {
      return;
    }
    throw error;
  }
}
