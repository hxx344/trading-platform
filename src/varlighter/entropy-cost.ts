// Entropy 真实成交、实扣手续费与账户费率采集（docs/dexspread.md 第 17 节）：
// 定期与下单成交后同步 Hyperliquid `io:*` 成交明细、`userFees` 与交易时刻 HYPE 价格，落库到 varlighter.sqlite，
// 供下次双周 HYPE 返佣发放时直接核算真实返佣率与真实单边/往返交易成本。
// 账户隔离与保密：仅用主账户地址做公开只读查询，落库按地址小写的 SHA-256 截断摘要归档，绝不把地址明文写进库、日志、接口或报错。
import { createHash } from 'node:crypto';
import { ENTROPY_ENDPOINTS, readJson, type FetchLike } from './feeds.ts';
import type { MarketSpec } from './model.ts';
import type { EntropyFillAggregate, StoredEntropyFeeSnapshot, StoredEntropyFill, VarLighterStore } from './store.ts';
import { ParamsError } from './strategy.ts';
import type { RebateAccountKey, RebateCoverageState, RebatePeriodBasis } from './rebate-ledger.ts';
import type { EntropyCostAccountFilter, EntropyCostAccountSummary, EntropyCostSummary, EntropyCostView, EntropyFeeSnapshotView, EntropyFillView } from './views.ts';

export const ENTROPY_COST_SYNC_KEY = 'entropy_cost_sync';
/** 同步时见过的账户代次 → 账户类型（返佣对账用）。 */
export const ENTROPY_ACCOUNT_KEYS_KEY = 'entropy_cost_account_keys';
const REBATE_BASIS_CACHE = 512;
export const ENTROPY_COST_POLL_MS = 5 * 60_000;
export const ENTROPY_COST_AFTER_FILL_MS = 8_000;
/**
 * Entropy Early Bird 返佣口径（均以 Entropy 的 50% HIP-3 协议分成为基数）：
 * - 本人 Tier 3（Preferred）自返佣：160% × 50% = 交易所实扣手续费的 80%；
 * - 推荐人 Tier 4（Partner）推荐奖励全返（一分不留）：100% × 50% = 交易所实扣手续费的 50%；
 * - 合计总返佣 = 130%，净手续费系数 = -30%（负值代表净返佣收入）。
 */
export const ENTROPY_PROTOCOL_SHARE = 0.5;
export const ENTROPY_T3_SELF_REBATE_OF_HALF = 1.6;
export const ENTROPY_T3_SELF_REBATE_RATE = ENTROPY_T3_SELF_REBATE_OF_HALF * ENTROPY_PROTOCOL_SHARE;
export const ENTROPY_REFERRER_REBATE_OF_HALF = 1.0;
export const ENTROPY_REFERRER_REBATE_RATE = ENTROPY_REFERRER_REBATE_OF_HALF * ENTROPY_PROTOCOL_SHARE;
/** 合计预期返佣比例（自返 80% + 推荐人 T4 全返 50% = 130%）。 */
export const ENTROPY_T3_REBATE_RATE = ENTROPY_T3_SELF_REBATE_RATE + ENTROPY_REFERRER_REBATE_RATE;
export const ENTROPY_T3_NET_FEE_FACTOR = 1 - ENTROPY_T3_REBATE_RATE;
/** 返佣比例防御上限（覆盖 200% 总返佣，防止异常输入放大）。 */
export const ENTROPY_MAX_REBATE_RATE = 2;

export interface EntropyFeeBreakdownBps {
  /** 交易所单边实扣费率（bps，已含 HL 推荐/质押折扣与 growthMode 缩放）。 */
  grossFeeBps: number;
  /** 返佣比例（0..ENTROPY_MAX_REBATE_RATE，默认 T3 自返 0.80 + 推荐全返 0.50 = 1.30）。 */
  rebateRate: number;
  /** 预期单边返佣（bps）。 */
  rebateBps: number;
  /** 扣减预期返佣后的单边净费率（bps；返佣超过 100% 时为负值，代表净返佣收入）。 */
  netFeeBps: number;
  /** 费率来源：snapshot（最新 HL userFees 快照）或 catalog（无快照时回退目录费率）。 */
  source: 'snapshot' | 'catalog';
}

export function entropyExchangeFeeBps(
  catalogFeeBps: number | null,
  snap: Pick<StoredEntropyFeeSnapshot, 'userCrossRate' | 'referralDiscount' | 'stakingDiscount'> | null,
  options?: { defaultRefMult?: number },
): { feeBps: number; source: 'snapshot' | 'catalog' } | null {
  const validCatalog = typeof catalogFeeBps === 'number' && Number.isFinite(catalogFeeBps) && catalogFeeBps >= 0 ? catalogFeeBps : null;
  if (snap && typeof snap.userCrossRate === 'number' && Number.isFinite(snap.userCrossRate) && snap.userCrossRate >= 0) {
    const refMult = validCatalog !== null ? validCatalog / 4.5 : options?.defaultRefMult;
    if (refMult === undefined) return null;
    const refDisc = typeof snap.referralDiscount === 'number' && Number.isFinite(snap.referralDiscount) ? Math.min(1, Math.max(0, snap.referralDiscount)) : 0;
    const stakeDisc = typeof snap.stakingDiscount === 'number' && Number.isFinite(snap.stakingDiscount) ? Math.min(1, Math.max(0, snap.stakingDiscount)) : 0;
    return {
      feeBps: snap.userCrossRate * 10_000 * refMult * (1 - refDisc) * (1 - stakeDisc),
      source: 'snapshot',
    };
  }
  if (validCatalog !== null) return { feeBps: validCatalog, source: 'catalog' };
  return null;
}

export function entropyTier3Fee(
  catalogFeeBps: number | null,
  snap: Pick<StoredEntropyFeeSnapshot, 'userCrossRate' | 'referralDiscount' | 'stakingDiscount'> | null,
  rebateRate = ENTROPY_T3_REBATE_RATE,
): EntropyFeeBreakdownBps | null {
  const ex = entropyExchangeFeeBps(catalogFeeBps, snap);
  if (!ex) return null;
  const clampedRebate = Number.isFinite(rebateRate) ? Math.min(ENTROPY_MAX_REBATE_RATE, Math.max(0, rebateRate)) : ENTROPY_T3_REBATE_RATE;
  const rebateBps = ex.feeBps > 0 ? ex.feeBps * clampedRebate : 0;
  return {
    grossFeeBps: ex.feeBps,
    rebateRate: clampedRebate,
    rebateBps,
    netFeeBps: ex.feeBps - rebateBps,
    source: ex.source,
  };
}

/**
 * Entropy Maker（ALO 挂单）单边实扣费率（bps）：
 * - 有 `userAddRate` 快照时按 HL 挂单费率 × 部署方缩放换算（正费率才扣减推荐/质押折扣，负费率即交易所原生 Maker 返佣保持原值）；
 * - 无快照时按目录 Taker 费率 × (1.5 / 4.5) 估算标准 Tier 0 Maker 费率（1.5 bps）。
 */
export function entropyMakerExchangeFeeBps(
  catalogTakerFeeBps: number | null,
  snap: Pick<StoredEntropyFeeSnapshot, 'userAddRate' | 'referralDiscount' | 'stakingDiscount'> | null,
  options?: { defaultRefMult?: number },
): { feeBps: number; source: 'snapshot' | 'catalog' } | null {
  const validCatalog = typeof catalogTakerFeeBps === 'number' && Number.isFinite(catalogTakerFeeBps) && catalogTakerFeeBps >= 0 ? catalogTakerFeeBps : null;
  if (snap && typeof snap.userAddRate === 'number' && Number.isFinite(snap.userAddRate)) {
    const refMult = validCatalog !== null ? validCatalog / 4.5 : options?.defaultRefMult;
    if (refMult === undefined) return null;
    const refDisc = typeof snap.referralDiscount === 'number' && Number.isFinite(snap.referralDiscount) ? Math.min(1, Math.max(0, snap.referralDiscount)) : 0;
    const stakeDisc = typeof snap.stakingDiscount === 'number' && Number.isFinite(snap.stakingDiscount) ? Math.min(1, Math.max(0, snap.stakingDiscount)) : 0;
    const rawBps = snap.userAddRate * 10_000 * refMult;
    return {
      feeBps: rawBps > 0 ? rawBps * (1 - refDisc) * (1 - stakeDisc) : rawBps,
      source: 'snapshot',
    };
  }
  if (validCatalog !== null) return { feeBps: validCatalog * (1.5 / 4.5), source: 'catalog' };
  return null;
}

/** Entropy Maker + T3 返佣拆账：仅当交易所实扣 > 0 时乘返佣比例，原生负 Maker 费率不倒乘 1.3。 */
export function entropyTier3MakerFee(
  catalogTakerFeeBps: number | null,
  snap: Pick<StoredEntropyFeeSnapshot, 'userAddRate' | 'referralDiscount' | 'stakingDiscount'> | null,
  rebateRate = ENTROPY_T3_REBATE_RATE,
): EntropyFeeBreakdownBps | null {
  const ex = entropyMakerExchangeFeeBps(catalogTakerFeeBps, snap);
  if (!ex) return null;
  const clampedRebate = Number.isFinite(rebateRate) ? Math.min(ENTROPY_MAX_REBATE_RATE, Math.max(0, rebateRate)) : ENTROPY_T3_REBATE_RATE;
  const rebateBps = ex.feeBps > 0 ? ex.feeBps * clampedRebate : 0;
  return {
    grossFeeBps: ex.feeBps,
    rebateRate: clampedRebate,
    rebateBps,
    netFeeBps: ex.feeBps - rebateBps,
    source: ex.source,
  };
}
const MANUAL_SYNC_DEBOUNCE_MS = 5_000;
const MANUAL_WAIT_MS = 7_000;
const DEFAULT_LOOKBACK_DAYS = 14;
const INITIAL_SYNC_DAYS = 30;
const CURSOR_OVERLAP_MS = 60_000;
const RECENT_FILL_MS = 15 * 60_000;
const SNAPSHOT_MAX_AGE_MS = 6 * 3_600_000;
const MAX_FILLS_PAGE = 2000;
const MAX_FILL_REQUESTS = 5;
const MIN_SPLIT_WINDOW_MS = 1_000;
const INFO_LIMIT = 4 * 1024 * 1024;
const MAX_CANDLE_SPAN_MS = 180 * 86_400_000;
const DAY_MS = 86_400_000;
const HOUR_MS = 3_600_000;

export interface ParsedUserFees {
  userCrossRate: number | null;
  userAddRate: number | null;
  referralDiscount: number | null;
  stakingDiscount: number | null;
}

export interface ParsedEntropyFill {
  tid: number; oid: number; cloid: string | null; time: number; coin: string; side: 'B' | 'A'; dir: string | null;
  crossed: boolean; px: number; sz: number; notionalUsd: number; feeUsd: number; feeToken: string;
  builderFeeUsd: number; closedPnl: number | null;
}

export interface EntropyCostSyncState {
  cursorMs: number; lastSyncAt: number | null; lastOkAt: number | null; incomplete: boolean; error: string | null;
  probeStartMs?: number | null; probeEndMs?: number | null; pendingQueue?: [number, number][] | null;
  /** 游标首次推进时那一轮的起点：[coveredFromMs, cursorMs] 内的成交已全部采集。v0.202.0 及更早写的状态没有这一项，视为未知。 */
  coveredFromMs?: number | null;
}

export interface EntropyCostSyncResult {
  ok: boolean; configured: boolean; added: number; incomplete: boolean; pending?: boolean; error: string | null;
}

const isRecord = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value);
const decimal = (value: unknown): number | null => {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value !== 'string' || value.length > 64 || value.trim() === '') return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
};
const nonNegative = (value: unknown): number | null => { const parsed = decimal(value); return parsed !== null && parsed >= 0 ? parsed : null; };
const positive = (value: unknown): number | null => { const parsed = decimal(value); return parsed !== null && parsed > 0 ? parsed : null; };
const safeInt = (value: unknown): number | null => typeof value === 'number' && Number.isSafeInteger(value) ? value : null;

export const accountHashOf = (address: string): string =>
  createHash('sha256').update(address.trim().toLowerCase()).digest('hex').slice(0, 16);

export function scrubAddress(text: string, address?: string | null): string {
  let clean = text;
  if (address) clean = clean.replaceAll(address.trim(), '[account]').replaceAll(address.trim().toLowerCase(), '[account]');
  return clean.replace(/0x[0-9a-fA-F]{16,}/g, '[hex]').slice(0, 200);
}

export function parseHyperliquidUserFees(input: unknown): ParsedUserFees {
  if (!isRecord(input)) throw new Error('Entropy 账户费率格式无效');
  const staking = isRecord(input.activeStakingDiscount) ? nonNegative(input.activeStakingDiscount.discount) : null;
  return {
    userCrossRate: nonNegative(input.userCrossRate),
    userAddRate: decimal(input.userAddRate),
    referralDiscount: nonNegative(input.activeReferralDiscount),
    stakingDiscount: staking,
  };
}

export function parseHypeMid(input: unknown): number | null {
  if (!isRecord(input)) throw new Error('Entropy 行情中位价格式无效');
  return positive(input.HYPE);
}

export function parseHypeHourlyCandles(input: unknown): Map<number, number> {
  if (!Array.isArray(input)) throw new Error('HYPE K 线格式无效');
  const map = new Map<number, number>();
  for (const row of input) {
    if (!isRecord(row)) continue;
    const t = safeInt(row.t), close = positive(row.c);
    if (t !== null && t > 0 && close !== null) map.set(Math.floor(t / HOUR_MS) * HOUR_MS, close);
  }
  return map;
}

/**
 * 解析 Hyperliquid `userFillsByTime` 应答：只提取 `io:` 市场，其余市场跳过；
 * 对 `io:` 市场逐项严格校验，发现损坏记录计入 `invalidCount`，避免静默漏算并阻止游标前推（L093）。
 */
export function parseEntropyFills(input: unknown): { fills: ParsedEntropyFill[]; totalReturned: number; invalidCount: number } {
  if (!Array.isArray(input)) throw new Error('Entropy 成交记录格式无效');
  const fills: ParsedEntropyFill[] = [];
  let invalidCount = 0;
  for (const raw of input) {
    if (!isRecord(raw) || typeof raw.coin !== 'string' || !raw.coin) { invalidCount++; continue; }
    if (!raw.coin.startsWith('io:')) continue;
    const tid = safeInt(raw.tid), oid = safeInt(raw.oid), time = safeInt(raw.time);
    const side = raw.side === 'B' || raw.side === 'A' ? raw.side : null;
    const px = positive(raw.px), sz = positive(raw.sz), feeUsd = decimal(raw.fee);
    const feeToken = typeof raw.feeToken === 'string' && raw.feeToken.trim() ? raw.feeToken.trim().slice(0, 24) : null;
    const builderFeeUsd = raw.builderFee === undefined || raw.builderFee === null ? 0 : decimal(raw.builderFee);
    const crossed = typeof raw.crossed === 'boolean' ? raw.crossed : null;
    if (tid === null || tid < 0 || oid === null || oid < 0 || time === null || time <= 0 || !side || px === null || sz === null || feeUsd === null || !feeToken || builderFeeUsd === null || crossed === null) {
      invalidCount++;
      continue;
    }
    const rawCloid = typeof raw.cloid === 'string' && raw.cloid.trim() && raw.cloid.length <= 80 ? raw.cloid.trim() : null;
    const cloid = rawCloid ? (rawCloid.startsWith('0x') || rawCloid.startsWith('0X') ? rawCloid.toLowerCase() : rawCloid) : null;
    const dir = typeof raw.dir === 'string' && raw.dir.trim() ? raw.dir.trim().slice(0, 64) : null;
    const closedPnl = raw.closedPnl === undefined || raw.closedPnl === null ? null : decimal(raw.closedPnl);
    fills.push({ tid, oid, cloid, time, coin: raw.coin.slice(0, 40), side, dir, crossed, px, sz, notionalUsd: px * sz, feeUsd, feeToken, builderFeeUsd, closedPnl });
  }
  return { fills, totalReturned: input.length, invalidCount };
}

function medianOf(values: readonly number[]): number | null {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)]!;
}

export interface EntropyCostCollectorDeps {
  store: VarLighterStore;
  fetchImpl: FetchLike;
  now: () => number;
  signalFor: () => AbortSignal;
  stopSignal?: AbortSignal;
  manualWaitMs?: number;
  entropyAccount?: () => string | null;
  entropyAccounts?: () => Partial<Record<'entropy' | 'entropy_scalp', string>>;
  assumedFeeBps: () => number | null;
  markets: () => readonly MarketSpec[];
  log?: (line: string) => void;
}

export function createEntropyCostCollector(deps: EntropyCostCollectorDeps) {
  const { store, fetchImpl, now, signalFor, log = () => {} } = deps;
  const manualWaitMs = deps.manualWaitMs ?? MANUAL_WAIT_MS;
  const inFlight = new Map<string, Promise<EntropyCostSyncResult>>();
  const lastManual = new Map<string, { at: number; result: EntropyCostSyncResult }>();

  const readSyncMap = (): Record<string, EntropyCostSyncState> => {
    const raw = store.state<unknown>(ENTROPY_COST_SYNC_KEY);
    return isRecord(raw) ? { ...(raw as Record<string, EntropyCostSyncState>) } : {};
  };
  const emptySync = (): EntropyCostSyncState => ({ cursorMs: 0, lastSyncAt: null, lastOkAt: null, incomplete: false, error: null, probeStartMs: null, probeEndMs: null, pendingQueue: null, coveredFromMs: null });
  const readSync = (hash: string): EntropyCostSyncState => {
    const entry = readSyncMap()[hash];
    const pendingQueue = Array.isArray(entry?.pendingQueue)
      ? entry.pendingQueue.filter((item): item is [number, number] => Array.isArray(item) && item.length === 2 && typeof item[0] === 'number' && Number.isFinite(item[0]) && typeof item[1] === 'number' && Number.isFinite(item[1]) && item[0] <= item[1])
      : null;
    return isRecord(entry) && typeof entry.cursorMs === 'number'
      ? {
          cursorMs: entry.cursorMs, lastSyncAt: entry.lastSyncAt ?? null, lastOkAt: entry.lastOkAt ?? null,
          incomplete: !!entry.incomplete, error: entry.error ?? null,
          probeStartMs: typeof entry.probeStartMs === 'number' && Number.isFinite(entry.probeStartMs) ? entry.probeStartMs : null,
          probeEndMs: typeof entry.probeEndMs === 'number' && Number.isFinite(entry.probeEndMs) ? entry.probeEndMs : null,
          pendingQueue: pendingQueue?.length ? pendingQueue : null,
          coveredFromMs: typeof entry.coveredFromMs === 'number' && Number.isFinite(entry.coveredFromMs) ? entry.coveredFromMs : null,
        }
      : emptySync();
  };
  const writeSync = (hash: string, next: EntropyCostSyncState, at: number): void => {
    const all = readSyncMap();
    all[hash] = next;
    store.setState(ENTROPY_COST_SYNC_KEY, all, at);
  };

  type CostAccountKey = 'entropy' | 'entropy_scalp';
  interface ResolvedAccount { key: CostAccountKey; address: string; hash: string }
  const ACCOUNT_LABELS: Record<CostAccountKey, string> = { entropy: '主交易', entropy_scalp: '剥头皮' };
  const normalizeAddr = (raw: string | null | undefined): string | null => {
    const trimmed = raw?.trim() ?? '';
    return /^0x[0-9a-fA-F]{40}$/.test(trimmed) ? trimmed : null;
  };
  const resolvedAccounts = (): ResolvedAccount[] => {
    const map = deps.entropyAccounts?.();
    const list: ResolvedAccount[] = [];
    const ent = normalizeAddr(map ? map.entropy : deps.entropyAccount?.());
    if (ent) list.push({ key: 'entropy', address: ent, hash: accountHashOf(ent) });
    const scalp = normalizeAddr(map ? map.entropy_scalp : null);
    if (scalp) list.push({ key: 'entropy_scalp', address: scalp, hash: accountHashOf(scalp) });
    return list;
  };
  const dedupAccounts = (items: readonly ResolvedAccount[]): ResolvedAccount[] => {
    const seen = new Set<string>();
    return items.filter(item => !seen.has(item.hash) && (seen.add(item.hash), true));
  };
  const marketByCoin = (coin: string): MarketSpec | undefined =>
    deps.markets().find(item => (item.coin ?? `io:${item.symbol}`) === coin);

  function shouldRecordSnapshot(prev: StoredEntropyFeeSnapshot | null, next: Omit<StoredEntropyFeeSnapshot, 'id'>): boolean {
    if (!prev) return true;
    if (next.at - prev.at >= SNAPSHOT_MAX_AGE_MS) return true;
    for (const key of ['userCrossRate', 'userAddRate', 'referralDiscount', 'stakingDiscount', 'assumedFeeBps'] as const) {
      if (prev[key] !== next[key]) return true;
    }
    if (next.hypePriceUsd !== null && (prev.hypePriceUsd === null || Math.abs(next.hypePriceUsd - prev.hypePriceUsd) / prev.hypePriceUsd >= 0.01)) return true;
    return false;
  }

  async function runSync(address: string, hash: string): Promise<EntropyCostSyncResult> {
    const tNow = now();
    const prevSync = readSync(hash);
    const errors: string[] = [];
    const safeErr = (label: string, error: unknown) => `${label}：${scrubAddress(error instanceof Error ? error.message : String(error), address)}`;

    // 并行拉取费率配置与当前 HYPE 中位价；任一路失败不拖累成交流水同步。
    let fees: ParsedUserFees | null = null;
    let hypeMid: number | null = null;
    await Promise.all([
      readJson(fetchImpl, ENTROPY_ENDPOINTS.info, signalFor(), INFO_LIMIT, {}, { type: 'userFees', user: address })
        .then(raw => { fees = parseHyperliquidUserFees(raw); })
        .catch(error => { errors.push(safeErr('账户费率读取失败', error)); }),
      readJson(fetchImpl, ENTROPY_ENDPOINTS.info, signalFor(), INFO_LIMIT, {}, { type: 'allMids' })
        .then(raw => { hypeMid = parseHypeMid(raw); })
        .catch(error => { errors.push(safeErr('HYPE 行情读取失败', error)); }),
    ]);

    const prevSnap = store.latestEntropyFeeSnapshot(hash);
    const currentAssumed = deps.assumedFeeBps();
    const f = fees as ParsedUserFees | null;
    const effectiveFees: ParsedUserFees | null = f ?? (prevSnap ? {
      userCrossRate: prevSnap.userCrossRate,
      userAddRate: prevSnap.userAddRate,
      referralDiscount: prevSnap.referralDiscount,
      stakingDiscount: prevSnap.stakingDiscount,
    } : null);
    if (f !== null || hypeMid !== null) {
      const snap: Omit<StoredEntropyFeeSnapshot, 'id'> = {
        accountHash: hash, at: tNow,
        userCrossRate: effectiveFees?.userCrossRate ?? null,
        userAddRate: effectiveFees?.userAddRate ?? null,
        referralDiscount: effectiveFees?.referralDiscount ?? null,
        stakingDiscount: effectiveFees?.stakingDiscount ?? null,
        hypePriceUsd: hypeMid ?? (prevSnap?.hypePriceUsd ?? null),
        assumedFeeBps: currentAssumed,
      };
      if (shouldRecordSnapshot(prevSnap, snap)) store.addEntropyFeeSnapshot(snap);
    }

    // 增量拉取 io:* 成交：遇到 2000 条满页自动二分前半窗口，最多发 MAX_FILL_REQUESTS 次请求；跨轮次持久化二分队列与前缀边界，确保游标单调推进（L093）。
    const baseStart = prevSync.cursorMs > 0
      ? Math.max(0, prevSync.cursorMs - CURSOR_OVERLAP_MS)
      : Math.max(0, tNow - INITIAL_SYNC_DAYS * DAY_MS);
    const savedQueue = prevSync.pendingQueue;
    const queueValid = !!savedQueue && savedQueue.length <= 64
      && savedQueue[0]![0] >= (prevSync.cursorMs > 0 ? baseStart : 0)
      && (prevSync.cursorMs > 0 || tNow - savedQueue[0]![0] <= (INITIAL_SYNC_DAYS + 7) * DAY_MS)
      && savedQueue.every(([s, e], i) => s >= 0 && s <= e && e <= tNow && (i === 0 || savedQueue[i - 1]![1] < s));
    let queue: [number, number][];
    if (queueValid) {
      queue = savedQueue!.map(([s, e]) => [s, e] as [number, number]);
      const lastEnd = queue.at(-1)![1];
      if (lastEnd < tNow) {
        if (queue.length >= 40) queue[queue.length - 1] = [queue.at(-1)![0], tNow];
        else queue.push([lastEnd + 1, tNow]);
      }
    } else {
      const rawProbeStart = typeof prevSync.probeStartMs === 'number' && Number.isFinite(prevSync.probeStartMs) ? prevSync.probeStartMs : null;
      const validProbeStart = rawProbeStart !== null && rawProbeStart <= tNow && (
        prevSync.cursorMs > 0
          ? rawProbeStart >= baseStart
          : rawProbeStart >= 0 && tNow - rawProbeStart <= (INITIAL_SYNC_DAYS + 7) * DAY_MS
      ) ? rawProbeStart : null;
      const startFrom = validProbeStart ?? baseStart;
      const savedProbeEnd = typeof prevSync.probeEndMs === 'number' && Number.isFinite(prevSync.probeEndMs) ? prevSync.probeEndMs : null;
      queue = startFrom > tNow
        ? []
        : savedProbeEnd !== null && savedProbeEnd >= startFrom && savedProbeEnd < tNow
          ? [[startFrom, savedProbeEnd], [savedProbeEnd + 1, tNow]]
          : [[startFrom, tNow]];
    }
    // 失败的窗口会放回队首，所以游标仍为 0 时队首就是最早尚未采到的时刻。
    const runStart = queue[0]?.[0] ?? null;
    const collected = new Map<number, ParsedEntropyFill>();
    let requests = 0, incomplete = false, sawInvalid = false, safeCoveredUntil = prevSync.cursorMs;
    let prefixIntact = true;

    while (queue.length && requests < MAX_FILL_REQUESTS) {
      const [winStart, winEnd] = queue.shift()!;
      requests++;
      let parsed: ReturnType<typeof parseEntropyFills>;
      try {
        const raw = await readJson(fetchImpl, ENTROPY_ENDPOINTS.info, signalFor(), INFO_LIMIT, {}, {
          type: 'userFillsByTime', user: address, startTime: winStart, endTime: winEnd, aggregateByTime: false,
        });
        parsed = parseEntropyFills(raw);
      } catch (error) {
        errors.push(safeErr('成交流水读取失败', error));
        incomplete = true;
        prefixIntact = false;
        queue.unshift([winStart, winEnd]);
        break;
      }
      for (const fill of parsed.fills) collected.set(fill.tid, fill);
      if (parsed.invalidCount > 0) {
        sawInvalid = true;
        incomplete = true;
        prefixIntact = false;
        queue.unshift([winStart, winEnd]);
        errors.push(`发现 ${parsed.invalidCount} 条无法解析的成交记录`);
        break;
      }
      if (parsed.totalReturned >= MAX_FILLS_PAGE) {
        if (winEnd - winStart > MIN_SPLIT_WINDOW_MS) {
          const mid = Math.floor((winStart + winEnd) / 2);
          queue.unshift([mid + 1, winEnd]);
          queue.unshift([winStart, mid]);
        } else {
          incomplete = true;
          prefixIntact = false;
          queue.unshift([winStart, winEnd]);
          errors.push('成交记录在 1 秒窗口内达到单页上限 2000 条，无法继续拆分');
          break;
        }
      } else if (prefixIntact) {
        safeCoveredUntil = Math.max(safeCoveredUntil, winEnd);
      }
    }
    if (queue.length) incomplete = true;

    // 历史成交补查交易小时 HYPE 收盘价（绝不用当前价冒充历史价格）；同时纳入此前缺失 hype_price_usd 的有界回填批次（P1-37）。
    const fillsList = [...collected.values()];
    const missingHypeRows = store.entropyFillsMissingHype?.(hash, tNow - MAX_CANDLE_SPAN_MS, 500) ?? [];
    let minHistT = Infinity, maxHistT = -Infinity;
    const noteHistTime = (t: number) => {
      if (t < tNow - RECENT_FILL_MS && t >= tNow - MAX_CANDLE_SPAN_MS) {
        if (t < minHistT) minHistT = t;
        if (t > maxHistT) maxHistT = t;
      }
    };
    for (const fill of fillsList) noteHistTime(fill.time);
    for (const row of missingHypeRows) noteHistTime(row.time);
    let hourlyHype = new Map<number, number>();
    if (minHistT <= maxHistT) {
      const startTime = Math.floor(minHistT / HOUR_MS) * HOUR_MS;
      const endTime = Math.floor(maxHistT / HOUR_MS) * HOUR_MS + HOUR_MS;
      try {
        const raw = await readJson(fetchImpl, ENTROPY_ENDPOINTS.info, signalFor(), INFO_LIMIT, {}, {
          type: 'candleSnapshot', req: { coin: 'HYPE', interval: '1h', startTime, endTime },
        });
        hourlyHype = parseHypeHourlyCandles(raw);
      } catch (error) {
        errors.push(safeErr('历史 HYPE 价格读取失败', error));
      }
    }

    const toStore: StoredEntropyFill[] = fillsList.map(fill => {
      const link = fill.cloid ? store.entropyOrderLink(fill.cloid) : null;
      const matched = link && link.accountHash === hash ? link : null;
      const market = marketByCoin(fill.coin);
      const hypePriceUsd = fill.time >= tNow - RECENT_FILL_MS
        ? hypeMid
        : (hourlyHype.get(Math.floor(fill.time / HOUR_MS) * HOUR_MS) ?? null);
      return {
        accountHash: hash,
        tid: fill.tid, oid: fill.oid, cloid: fill.cloid, time: fill.time, coin: fill.coin, side: fill.side, dir: fill.dir,
        crossed: fill.crossed, px: fill.px, sz: fill.sz, notionalUsd: fill.notionalUsd, feeUsd: fill.feeUsd, feeToken: fill.feeToken,
        builderFeeUsd: fill.builderFeeUsd, closedPnl: fill.closedPnl,
        livePositionId: matched?.positionId ?? null, livePurpose: matched?.purpose ?? null,
        assumedFeeBps: matched?.assumedFeeBps ?? currentAssumed,
        catalogFeeBps: matched?.catalogFeeBps ?? market?.takerFeeBps ?? null,
        deployerFeeScale: matched?.deployerFeeScale ?? market?.deployerFeeScale ?? null,
        growthMode: matched?.growthMode ?? market?.growthMode ?? null,
        hlCrossRate: effectiveFees?.userCrossRate ?? null,
        hlReferralDiscount: effectiveFees?.referralDiscount ?? null,
        hlStakingDiscount: effectiveFees?.stakingDiscount ?? null,
        hypePriceUsd,
        recordedAt: tNow,
      };
    });
    const added = store.upsertEntropyFills(toStore);
    if (missingHypeRows.length && store.backfillEntropyFillHypeBatch) {
      const backfillUpdates: { tid: number; hypePriceUsd: number }[] = [];
      for (const row of missingHypeRows) {
        const px = row.time >= tNow - RECENT_FILL_MS
          ? hypeMid
          : (hourlyHype.get(Math.floor(row.time / HOUR_MS) * HOUR_MS) ?? null);
        if (px !== null && px > 0) backfillUpdates.push({ tid: row.tid, hypePriceUsd: px });
      }
      if (backfillUpdates.length) store.backfillEntropyFillHypeBatch(hash, backfillUpdates);
    }

    // safeCoveredUntil 仅在队首完整且无坏行/无失败时推进，因此即使后段拆分失败也须保留已出队的干净前缀游标，保证 pendingQueue[0][0] <= nextCursor + 1（L093）。
    const nextCursor = Math.max(prevSync.cursorMs, safeCoveredUntil);
    const pendingHead = queue[0] ?? null;
    const nextProbeStartMs = pendingHead ? pendingHead[0] : null;
    const nextProbeEndMs = pendingHead && pendingHead[1] < tNow ? pendingHead[1] : null;
    const nextPendingQueue = queue.length ? queue.slice(0, 64) : null;
    // 游标只在本轮从队首起没有失败、坏行或缺口时才前进，所以 nextCursor > 上一轮游标 意味着 [runStart, nextCursor] 本轮连续采到。
    // 只有 runStart 不晚于上一轮游标 + 1（与已覆盖段相接）时才能把它当覆盖起点；游标为 0 时没有已覆盖段，本轮起点就是起点。
    // 升级前或回退期间写的状态没有这一项：从升级后第一次连续成功的一轮重新计起。
    const coveredFromMs = prevSync.coveredFromMs
      ?? (nextCursor > prevSync.cursorMs && runStart !== null && (prevSync.cursorMs === 0 || runStart <= prevSync.cursorMs + 1) ? runStart : null);
    const errorText = errors.length ? errors.join('；').slice(0, 300) : null;
    const ok = errors.length === 0 && !incomplete;
    writeSync(hash, {
      cursorMs: nextCursor,
      lastSyncAt: tNow,
      lastOkAt: ok ? tNow : prevSync.lastOkAt,
      incomplete,
      error: errorText,
      probeStartMs: nextProbeStartMs,
      probeEndMs: nextProbeEndMs,
      pendingQueue: nextPendingQueue,
      coveredFromMs,
    }, tNow);
    if (errorText) log(`varlighter: Entropy 成本采集提示：${errorText}`);
    return { ok, configured: true, added, incomplete, error: errorText };
  }

  async function syncOne(address: string, hash: string, force: boolean): Promise<EntropyCostSyncResult> {
    let task = inFlight.get(hash);
    if (deps.stopSignal?.aborted) {
      if (task && force) return { ok: true, configured: true, added: 0, incomplete: true, pending: true, error: null };
      return { ok: false, configured: true, added: 0, incomplete: true, error: '服务正在停止' };
    }
    if (!task && force) {
      const recent = lastManual.get(hash);
      if (recent && now() - recent.at < MANUAL_SYNC_DEBOUNCE_MS) return recent.result;
    }
    if (!task) {
      task = runSync(address, hash)
        .catch((error): EntropyCostSyncResult => {
          const text = `同步失败：${scrubAddress(error instanceof Error ? error.message : String(error), address)}`;
          log(`varlighter: Entropy 成本采集异常：${text}`);
          return { ok: false, configured: true, added: 0, incomplete: true, error: text };
        })
        .finally(() => { inFlight.delete(hash); });
      inFlight.set(hash, task);
    }
    if (!force) return task;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let onStop: (() => void) | undefined;
    try {
      const result = await Promise.race([
        task,
        new Promise<EntropyCostSyncResult>(resolve => {
          const pendingResult = (): EntropyCostSyncResult => ({ ok: true, configured: true, added: 0, incomplete: true, pending: true, error: null });
          timer = setTimeout(() => resolve(pendingResult()), manualWaitMs);
          onStop = () => resolve(pendingResult());
          deps.stopSignal?.addEventListener('abort', onStop, { once: true });
        }),
      ]);
      if (!result.pending) lastManual.set(hash, { at: now(), result });
      return result;
    } finally {
      if (timer !== undefined) clearTimeout(timer);
      if (onStop) deps.stopSignal?.removeEventListener('abort', onStop);
    }
  }

  async function sync(force = false): Promise<EntropyCostSyncResult> {
    const resolved = resolvedAccounts();
    rememberAccountKeys(resolved);
    const targets = dedupAccounts(resolved);
    if (!targets.length) return { ok: true, configured: false, added: 0, incomplete: false, error: null };
    if (targets.length === 1) return syncOne(targets[0]!.address, targets[0]!.hash, force);
    const settled = await Promise.all(targets.map(async t => ({ key: t.key, result: await syncOne(t.address, t.hash, force) })));
    const errors = settled.filter(item => item.result.error).map(item => `${ACCOUNT_LABELS[item.key]}：${item.result.error}`);
    const pending = settled.some(item => item.result.pending);
    return {
      ok: settled.every(item => item.result.ok),
      configured: true,
      added: settled.reduce((sum, item) => sum + item.result.added, 0),
      incomplete: settled.some(item => item.result.incomplete),
      ...(pending ? { pending: true } : {}),
      error: errors.length ? errors.join('；') : null,
    };
  }

  function parseWindow(fromRaw: unknown, toRaw: unknown, limitRaw: unknown, tNow: number): { from: number; to: number; limit: number } {
    const parseIntParam = (raw: unknown, name: string): number | null => {
      if (raw === undefined || raw === null || raw === '') return null;
      const text = typeof raw === 'string' ? raw.trim() : typeof raw === 'number' ? String(raw) : '';
      if (!/^\d{1,16}$/.test(text)) throw new ParamsError(`${name} 须为非负整数`);
      const value = Number(text);
      if (!Number.isSafeInteger(value)) throw new ParamsError(`${name} 数值无效`);
      return value;
    };
    const to = parseIntParam(toRaw, '结束时间') ?? tNow;
    const from = parseIntParam(fromRaw, '起始时间') ?? Math.max(0, to - DEFAULT_LOOKBACK_DAYS * DAY_MS);
    if (from > to) throw new ParamsError('起始时间不能晚于结束时间');
    const limit = parseIntParam(limitRaw, '条数上限') ?? 50;
    if (limit < 1 || limit > 500) throw new ParamsError('条数上限须在 1 到 500 之间');
    return { from, to, limit };
  }

  function parseAccount(raw: unknown): EntropyCostAccountFilter {
    if (raw === undefined || raw === null || raw === '') return 'all';
    if (typeof raw !== 'string') throw new ParamsError('账户筛选须为 all、entropy 或 entropy_scalp');
    const trimmed = raw.trim();
    if (trimmed === 'all' || trimmed === 'entropy' || trimmed === 'entropy_scalp') return trimmed;
    throw new ParamsError('账户筛选须为 all、entropy 或 entropy_scalp');
  }

  function summarizeFills(rows: readonly StoredEntropyFill[], assumedFeeBps: number | null): EntropyCostSummary {
    let takerFills = 0, makerFills = 0, platformFills = 0, externalFills = 0;
    let notionalUsd = 0, usdcFeeUsd = 0, usdcNotionalUsd = 0, builderFeeUsd = 0, nonUsdcFeeCount = 0;
    let assumedFeeUsd = 0, usdcAssumedFeeUsd = 0, expectedSelfRebateUsd = 0, expectedReferrerRebateUsd = 0, hypeWeighted = 0, hypeNotional = 0;
    for (const fill of rows) {
      if (fill.crossed) takerFills++; else makerFills++;
      if (fill.livePositionId) platformFills++; else externalFills++;
      notionalUsd += fill.notionalUsd;
      builderFeeUsd += fill.builderFeeUsd;
      const feeBps = fill.assumedFeeBps ?? assumedFeeBps ?? fill.catalogFeeBps ?? 0;
      const fillAssumed = fill.notionalUsd * feeBps / 10_000;
      assumedFeeUsd += fillAssumed;
      if (fill.feeToken === 'USDC') {
        usdcFeeUsd += fill.feeUsd;
        usdcNotionalUsd += fill.notionalUsd;
        usdcAssumedFeeUsd += fillAssumed;
        if (fill.feeUsd > 0) {
          expectedSelfRebateUsd += fill.feeUsd * ENTROPY_T3_SELF_REBATE_RATE;
          expectedReferrerRebateUsd += fill.feeUsd * ENTROPY_REFERRER_REBATE_RATE;
        }
      } else {
        nonUsdcFeeCount++;
      }
      if (fill.hypePriceUsd !== null && fill.hypePriceUsd > 0) {
        hypeWeighted += fill.notionalUsd * fill.hypePriceUsd;
        hypeNotional += fill.notionalUsd;
      }
    }
    const actualFeeBps = usdcNotionalUsd > 0 ? (usdcFeeUsd / usdcNotionalUsd) * 10_000 : null;
    const expectedTier3RebateUsd = expectedSelfRebateUsd + expectedReferrerRebateUsd;
    const expectedTier3NetFeeUsd = usdcFeeUsd - expectedTier3RebateUsd;
    const expectedTier3NetFeeBps = usdcNotionalUsd > 0 ? (expectedTier3NetFeeUsd / usdcNotionalUsd) * 10_000 : null;
    return {
      fills: rows.length, takerFills, makerFills, platformFills, externalFills,
      notionalUsd, usdcNotionalUsd, usdcFeeUsd, builderFeeUsd, nonUsdcFeeCount,
      actualFeeBps,
      actualRoundTripBps: actualFeeBps !== null ? 2 * actualFeeBps : null,
      assumedFeeUsd,
      // 仅对同币种 USDC 成交计算差额，避免把非 USDC 成交的假定费混减进 usdcFeeUsd（D1）。
      rebateGapUsd: usdcFeeUsd - usdcAssumedFeeUsd,
      expectedTier3RebateUsd,
      expectedSelfRebateUsd,
      expectedReferrerRebateUsd,
      expectedTier3NetFeeUsd,
      expectedTier3NetFeeBps,
      weightedHypePriceUsd: hypeNotional > 0 ? hypeWeighted / hypeNotional : null,
      hypeCoveredNotionalRatio: notionalUsd > 0 ? hypeNotional / notionalUsd : null,
    };
  }

  const snapshotView = (snap: StoredEntropyFeeSnapshot | null): EntropyFeeSnapshotView | null => snap ? {
    at: snap.at, userCrossRate: snap.userCrossRate, userAddRate: snap.userAddRate,
    referralDiscount: snap.referralDiscount, stakingDiscount: snap.stakingDiscount,
    hypePriceUsd: snap.hypePriceUsd, assumedFeeBps: snap.assumedFeeBps,
  } : null;

  interface CachedEntropyFills {
    key: string;
    hash: string;
    version: string;
    from: number;
    to: number;
    nextTimeAfterTo: number | null;
    rows: StoredEntropyFill[];
    summaries: Map<string, EntropyCostSummary>;
  }
  const MAX_FILL_CACHE_ENTRIES = 16;
  const fillCache = new Map<string, CachedEntropyFills>();

  const readCachedFills = (hash: string, from: number, to: number, assumedFeeBps: number | null): { rows: StoredEntropyFill[]; summary: EntropyCostSummary } => {
    const version = store.entropyFillVersion?.();
    const feeKey = assumedFeeBps === null ? 'null' : String(assumedFeeBps);
    if (version !== undefined) {
      let matched: CachedEntropyFills | undefined;
      for (const entry of fillCache.values()) {
        if (entry.hash !== hash || entry.version !== version) continue;
        if (entry.from === from && entry.to === to) { matched = entry; break; }
        const canExtendRight = entry.nextTimeAfterTo !== null && to < entry.nextTimeAfterTo;
        if (from >= entry.from && (to <= entry.to || (to >= entry.to && canExtendRight))) {
          matched = entry;
          break;
        }
      }
      if (matched) {
        fillCache.delete(matched.key);
        fillCache.set(matched.key, matched);
        const oldestTime = matched.rows.length ? matched.rows[matched.rows.length - 1]!.time : Infinity;
        const newestTime = matched.rows.length ? matched.rows[0]!.time : -Infinity;
        if ((matched.from === from && matched.to === to) || (oldestTime >= from && newestTime <= to)) {
          let summary = matched.summaries.get(feeKey);
          if (!summary) {
            summary = summarizeFills(matched.rows, assumedFeeBps);
            matched.summaries.set(feeKey, summary);
          }
          if (to > matched.to) matched.to = to;
          return { rows: matched.rows, summary };
        }
        const rows = matched.rows.filter(r => r.time >= from && r.time <= to);
        return { rows, summary: summarizeFills(rows, assumedFeeBps) };
      }
    }
    const rows = store.entropyFillsAll(hash, from, to);
    const summary = summarizeFills(rows, assumedFeeBps);
    if (version !== undefined) {
      for (const [k, entry] of fillCache) {
        if (entry.hash === hash && entry.version !== version) fillCache.delete(k);
      }
      const nextTimeAfterTo = store.entropyNextFillTime ? (store.entropyNextFillTime(hash, to) ?? Infinity) : null;
      const cacheKey = `${hash}:${version}:${from}:${to}`;
      fillCache.delete(cacheKey);
      fillCache.set(cacheKey, {
        key: cacheKey,
        hash,
        version,
        from,
        to,
        nextTimeAfterTo,
        rows,
        summaries: new Map([[feeKey, summary]]),
      });
      while (fillCache.size > MAX_FILL_CACHE_ENTRIES) {
        const oldestKey = fillCache.keys().next().value;
        if (oldestKey !== undefined) fillCache.delete(oldestKey);
        else break;
      }
    }
    return { rows, summary };
  };

  const estimatedFeeBpsOf = (snap: StoredEntropyFeeSnapshot | null, catalogFeeBps: number | null): number | null => {
    if (!snap || snap.userCrossRate === null) return null;
    return entropyExchangeFeeBps(catalogFeeBps, snap, { defaultRefMult: 0.2 })?.feeBps ?? null;
  };

  function view(fromRaw?: unknown, toRaw?: unknown, limitRaw?: unknown, accountRaw?: unknown): EntropyCostView {
    const tNow = now();
    const { from, to, limit } = parseWindow(fromRaw, toRaw, limitRaw, tNow);
    const account = parseAccount(accountRaw);
    const assumedFeeBps = deps.assumedFeeBps();
    const catalogFees = deps.markets().map(item => item.takerFeeBps).filter((v): v is number => typeof v === 'number' && Number.isFinite(v));
    const catalogFeeBps = medianOf(catalogFees);
    const allResolved = resolvedAccounts();
    const accountsFlag = {
      entropy: allResolved.some(item => item.key === 'entropy'),
      entropy_scalp: allResolved.some(item => item.key === 'entropy_scalp'),
    };
    const byAccount: Partial<Record<CostAccountKey, EntropyCostAccountSummary>> = {};
    const fillsByAccount = new Map<CostAccountKey, StoredEntropyFill[]>();
    const snapByAccount = new Map<CostAccountKey, StoredEntropyFeeSnapshot | null>();
    const syncByAccount = new Map<CostAccountKey, EntropyCostSyncState>();
    for (const item of allResolved) {
      const snap = store.latestEntropyFeeSnapshot(item.hash);
      const syncState = readSync(item.hash);
      const { rows, summary: accountSummary } = readCachedFills(item.hash, from, to, assumedFeeBps);
      fillsByAccount.set(item.key, rows);
      snapByAccount.set(item.key, snap);
      syncByAccount.set(item.key, syncState);
      const estimatedExchange = estimatedFeeBpsOf(snap, catalogFeeBps);
      const tier3Net = estimatedExchange !== null ? estimatedExchange - estimatedExchange * ENTROPY_T3_REBATE_RATE : null;
      byAccount[item.key] = {
        configured: true,
        estimatedExchangeFeeBps: estimatedExchange,
        tier3NetFeeBps: tier3Net,
        tier3RoundTripBps: tier3Net !== null ? 2 * tier3Net : null,
        snapshot: snapshotView(snap),
        sync: { lastSyncAt: syncState.lastSyncAt, lastOkAt: syncState.lastOkAt, incomplete: syncState.incomplete, error: syncState.error },
        summary: accountSummary,
      };
    }

    const emptySummary: EntropyCostSummary = {
      fills: 0, takerFills: 0, makerFills: 0, platformFills: 0, externalFills: 0,
      notionalUsd: 0, usdcNotionalUsd: 0, usdcFeeUsd: 0, builderFeeUsd: 0, nonUsdcFeeCount: 0,
      actualFeeBps: null, actualRoundTripBps: null, assumedFeeUsd: 0, rebateGapUsd: 0,
      expectedTier3RebateUsd: 0, expectedSelfRebateUsd: 0, expectedReferrerRebateUsd: 0, expectedTier3NetFeeUsd: 0, expectedTier3NetFeeBps: null,
      weightedHypePriceUsd: null, hypeCoveredNotionalRatio: null,
    };
    const selected = account === 'all'
      ? dedupAccounts(allResolved)
      : allResolved.filter(item => item.key === account);
    if (!selected.length) {
      return {
        now: tNow, configured: false, from, to, account, accounts: accountsFlag, assumedFeeBps,
        assumedRoundTripBps: assumedFeeBps !== null ? 2 * assumedFeeBps : null,
        catalogFeeBps, estimatedExchangeFeeBps: null,
        tier3RebateRate: ENTROPY_T3_REBATE_RATE, selfRebateRate: ENTROPY_T3_SELF_REBATE_RATE, referrerRebateRate: ENTROPY_REFERRER_REBATE_RATE,
        tier3NetFeeBps: null, tier3RoundTripBps: null,
        snapshot: null,
        sync: { lastSyncAt: null, lastOkAt: null, incomplete: false, error: null },
        summary: emptySummary, fills: [], byAccount,
      };
    }

    const taggedRows: (StoredEntropyFill & { accountKey: CostAccountKey })[] = [];
    for (const item of selected) {
      for (const fill of fillsByAccount.get(item.key) ?? []) taggedRows.push({ ...fill, accountKey: item.key });
    }
    if (selected.length > 1) taggedRows.sort((a, b) => b.time - a.time || b.tid - a.tid);

    const summary = selected.length === 1
      ? byAccount[selected[0]!.key]!.summary
      : summarizeFills(taggedRows, assumedFeeBps);
    const primarySnap = snapByAccount.get(selected[0]!.key) ?? null;
    const syncStates = selected.map(item => ({ key: item.key, state: syncByAccount.get(item.key)! }));
    const lastSyncTimes = syncStates.map(s => s.state.lastSyncAt).filter((v): v is number => v !== null);
    const lastOkTimes = syncStates.map(s => s.state.lastOkAt).filter((v): v is number => v !== null);
    const errors = syncStates.length === 1
      ? (syncStates[0]!.state.error ? [syncStates[0]!.state.error] : [])
      : syncStates.filter(s => s.state.error).map(s => `${ACCOUNT_LABELS[s.key]}：${s.state.error}`);

    const fills: EntropyFillView[] = taggedRows.slice(0, limit).map(fill => ({
      tid: fill.tid, oid: fill.oid, cloid: fill.cloid, time: fill.time, coin: fill.coin, side: fill.side, dir: fill.dir,
      crossed: fill.crossed, px: fill.px, sz: fill.sz, notionalUsd: fill.notionalUsd, feeUsd: fill.feeUsd, feeToken: fill.feeToken,
      builderFeeUsd: fill.builderFeeUsd, closedPnl: fill.closedPnl, account: fill.accountKey, livePositionId: fill.livePositionId, livePurpose: fill.livePurpose,
      assumedFeeBps: fill.assumedFeeBps, catalogFeeBps: fill.catalogFeeBps, deployerFeeScale: fill.deployerFeeScale, growthMode: fill.growthMode,
      hypePriceUsd: fill.hypePriceUsd,
    }));

    const primaryEstimated = estimatedFeeBpsOf(primarySnap, catalogFeeBps);
    const primaryTier3Net = primaryEstimated !== null ? primaryEstimated - primaryEstimated * ENTROPY_T3_REBATE_RATE : null;
    return {
      now: tNow, configured: true, from, to, account, accounts: accountsFlag, assumedFeeBps,
      assumedRoundTripBps: assumedFeeBps !== null ? 2 * assumedFeeBps : null,
      catalogFeeBps,
      estimatedExchangeFeeBps: primaryEstimated,
      tier3RebateRate: ENTROPY_T3_REBATE_RATE,
      selfRebateRate: ENTROPY_T3_SELF_REBATE_RATE,
      referrerRebateRate: ENTROPY_REFERRER_REBATE_RATE,
      tier3NetFeeBps: primaryTier3Net,
      tier3RoundTripBps: primaryTier3Net !== null ? 2 * primaryTier3Net : null,
      snapshot: snapshotView(primarySnap),
      sync: {
        lastSyncAt: lastSyncTimes.length ? Math.max(...lastSyncTimes) : null,
        lastOkAt: lastOkTimes.length === syncStates.length && syncStates.length > 0 ? Math.min(...lastOkTimes) : null,
        incomplete: syncStates.some(s => s.state.incomplete),
        error: errors.length ? errors.join('；') : null,
      },
      summary, fills, byAccount,
    };
  }

  /** 返佣对账用：某账户代次在 [from, toExclusive) 内已落库成交的汇总与覆盖状态；full 时附逐笔摘要指纹。只读本地库，按成交修订号缓存。 */
  const basisCache = new Map<string, { version: string; aggregate: EntropyFillAggregate; fingerprint: string | null }>();
  function rebateBasis(hash: string, from: number, toExclusive: number, full = false): RebatePeriodBasis {
    const tNow = now();
    const version = store.entropyFillVersion();
    const cacheKey = `${hash}:${from}:${toExclusive}`;
    let cached = basisCache.get(cacheKey);
    if (!cached || cached.version !== version) {
      cached = { version, aggregate: store.entropyFillAggregate(hash, from, toExclusive - 1), fingerprint: null };
      basisCache.delete(cacheKey);
      basisCache.set(cacheKey, cached);
      while (basisCache.size > REBATE_BASIS_CACHE) basisCache.delete(basisCache.keys().next().value!);
    }
    if (full && cached.fingerprint === null) {
      const digest = createHash('sha256').update('rebate-fills:v1\n');
      for (const fill of store.entropyFillPrints(hash, from, toExclusive - 1)) digest.update(`${fill.tid}|${fill.time}|${fill.coin}|${fill.notional_usd}|${fill.fee_usd}|${fill.fee_token}\n`);
      cached.fingerprint = digest.digest('hex').slice(0, 32);
    }
    const agg = cached.aggregate;
    const known = isRecord(readSyncMap()[hash]);
    const sync = readSync(hash);
    const state: RebateCoverageState = !known ? 'no_sync'
      : toExclusive > tNow ? 'open'
      : sync.cursorMs < toExclusive - 1 + CURSOR_OVERLAP_MS ? 'syncing'
      : sync.coveredFromMs === null || sync.coveredFromMs === undefined || sync.coveredFromMs > from ? 'unknown_start'
      : 'complete';
    return {
      fills: agg.fills, usdcFeeUsd: agg.usdcFeeUsd, usdcNotionalUsd: agg.usdcNotionalUsd, nonUsdcFeeCount: agg.nonUsdcFeeCount,
      expectedSelfRebateUsd: agg.usdcPositiveFeeUsd * ENTROPY_T3_SELF_REBATE_RATE, expectedReferrerRebateUsd: agg.usdcPositiveFeeUsd * ENTROPY_REFERRER_REBATE_RATE,
      weightedHypePriceUsd: agg.hypeNotional > 0 ? agg.hypeWeighted / agg.hypeNotional : null,
      hypeCoveredNotionalRatio: agg.notionalUsd > 0 ? agg.hypeNotional / agg.notionalUsd : null,
      digest: agg.digest, fingerprint: full ? cached.fingerprint : null,
      coverage: { state, syncedThrough: known && sync.cursorMs > 0 ? sync.cursorMs : null, coveredFrom: known ? sync.coveredFromMs ?? null : null, lastOkAt: known ? sync.lastOkAt : null },
    };
  }
  const rebateAccounts = (): { key: RebateAccountKey; hash: string }[] => resolvedAccounts().map(({ key, hash }) => ({ key, hash }));
  /** 账户代次与账户类型的对应只在同步时记下（state 表的独立键，旧版本不读），用来拒绝把一个账户的摘要记到另一个账户下。 */
  function readAccountKeys(): Record<string, RebateAccountKey[]> {
    const raw = store.state<unknown>(ENTROPY_ACCOUNT_KEYS_KEY);
    return isRecord(raw) ? raw as Record<string, RebateAccountKey[]> : {};
  }
  function rememberAccountKeys(items: readonly ResolvedAccount[]): void {
    if (!items.length) return;
    const all = readAccountKeys();
    let changed = false;
    for (const item of items) {
      const list = Array.isArray(all[item.hash]) ? all[item.hash]! : [];
      if (!list.includes(item.key)) { all[item.hash] = [...list, item.key]; changed = true; }
    }
    if (changed) store.setState(ENTROPY_ACCOUNT_KEYS_KEY, all, now());
  }
  const rebateAccountKnown = (key: RebateAccountKey, hash: string): boolean => {
    const list = readAccountKeys()[hash];
    return Array.isArray(list) && list.includes(key);
  };

  return { sync, view, rebateBasis, rebateAccounts, rebateAccountKnown, idle: () => Promise.allSettled([...inFlight.values()]).then(() => undefined) };
}
