// Lighter 主网与 RH 公开只读账户快照及 RH ANT 历史同步器（docs/analytics.md）：
// - 严守零私钥边界：仅通过公开 GET 读取账户、成交与资金费
// - 复用仓库 rhLighterCooldown 防止与资产模块共享 IP 触发 60 秒防火墙限流
import { anySignal } from '../../../any-signal.mjs';
import { RH_LIGHTER_COOLDOWN_MS, rhLighterCooldown } from '../../../asset/sources/rh-lighter.ts';
import { readJsonResponse } from '../../../vendor/response.mjs';
import { errorSummary, finiteNum, isObj, parseDecimalNum, round2, strOrNull, type JsonObj } from '../types.ts';
import { LighterRateLimit, RH_HISTORY, rhStreamKey, syncRhMarket, type RhMarket } from './rh-history.ts';
import { addressHash, type ExternalArbStore } from './store.ts';
import {
  maskEvmAddress,
  normalizeEvmAddress,
  type CalibrationCompleteness,
  type ExternalArbStrategy,
  type SyncCursorRecord,
  type VenueAccountSnapshotRow,
} from './types.ts';

const ENDPOINTS = {
  lighter: 'https://mainnet.zklighter.elliot.ai/api/v1',
  'rh-lighter': 'https://api.rh.lighter.xyz/api/v1',
} as const;

type LighterVenue = keyof typeof ENDPOINTS;

const REQUEST_TIMEOUT_MS = 10_000;
const MAX_BYTES = 2 * 1024 * 1024;
const RATE_LIMIT_CODE = 23000;
const ACCOUNT_NOT_FOUND_CODE = 21100;
const MAX_ACCOUNT_PAGES = 10;
const MAX_PNL_ACCOUNTS = 68;
const PNL_REFRESH_MS = 30 * 60_000;
const PNL_BUDGET_MS = 45_000;
// Lighter 主网公开接口按 IP 限 60 次/分钟，/pnl 逐户读取默认间隔 1 秒。
const PNL_DEFAULT_SPACING_MS = 1_000;
const LIGHTER_SUBACCOUNT_FLOOR = 2 ** 47;
export const ZERO_EVM_ADDRESS = '0x0000000000000000000000000000000000000000';

export type LighterParsedAccountRole = 'main' | 'subaccount' | 'public_pool' | 'staking_pool';

export function classifyLighterAccountRole(accountIndex: number, accountType?: unknown): LighterParsedAccountRole {
  if (accountType === 4) return 'staking_pool';
  if (accountType === 2 || accountType === 3) return 'public_pool';
  if (accountType === 1 || accountIndex >= LIGHTER_SUBACCOUNT_FLOOR) return 'subaccount';
  return 'main';
}

export type LighterPnlCalculationResult =
  | { ok: false; reason: string }
  | {
      ok: true;
      role: 'main' | 'subaccount';
      tradePnlUsd: number;
      stakingPnlUsd: number;
    }
  | {
      ok: true;
      role: 'public_pool';
      restoredNetPnlUsd: number;
      rawEndTvlUsd: number;
    };

/**
 * 解析 Lighter `/api/v1/pnl` 序列：
 * - 普通主号与 `2^48 - k` 子号：独立拆列纯交易盈亏 `trade_pnl + trade_spot_pnl` 与 LIT 质押波动 `staking_pnl`
 * - 公开池 (`account_type = 2` 或 `3`)：`trade_pnl` 存日末池权益 TVL，按 `(trade_pnl + trade_spot_pnl) - (inflow - outflow)` 还原累计净利
 */
export function computeLighterPnlSeriesMetrics(
  pnlPoints: unknown,
  role: 'main' | 'subaccount' | 'public_pool',
): LighterPnlCalculationResult {
  if (!Array.isArray(pnlPoints)) {
    return { ok: false, reason: 'Lighter /pnl 返回缺少数组' };
  }
  if (pnlPoints.length === 0) {
    if (role === 'public_pool') {
      return { ok: true, role: 'public_pool', restoredNetPnlUsd: 0, rawEndTvlUsd: 0 };
    }
    return { ok: true, role, tradePnlUsd: 0, stakingPnlUsd: 0 };
  }

  const parsedRows: Array<{
    ts: number;
    tradePnl: number;
    tradeSpotPnl: number;
    stakingPnl: number;
    inflow: number;
    outflow: number;
    spotInflow: number;
    spotOutflow: number;
  }> = [];

  const optNum = (val: unknown): number | null => {
    if (val === undefined || val === null || val === '') return 0;
    return parseDecimalNum(val);
  };

  for (const item of pnlPoints) {
    if (!isObj(item)) return { ok: false, reason: 'Lighter /pnl 含非法条目' };
    const ts = finiteNum(item.timestamp) ?? parseDecimalNum(item.timestamp);
    const tradePnl = parseDecimalNum(item.trade_pnl);
    const tradeSpotPnl = optNum(item.trade_spot_pnl);
    const stakingPnl = optNum(item.staking_pnl);
    const inflow = optNum(item.inflow);
    const outflow = optNum(item.outflow);
    const spotInflow = optNum(item.spot_inflow);
    const spotOutflow = optNum(item.spot_outflow);
    if (
      ts === null || tradePnl === null || tradeSpotPnl === null || stakingPnl === null
      || inflow === null || outflow === null || spotInflow === null || spotOutflow === null
    ) {
      return { ok: false, reason: 'Lighter /pnl 条目字段无法解析（L093）' };
    }
    parsedRows.push({
      ts,
      tradePnl,
      tradeSpotPnl,
      stakingPnl,
      inflow,
      outflow,
      spotInflow,
      spotOutflow,
    });
  }

  parsedRows.sort((a, b) => a.ts - b.ts);
  const last = parsedRows[parsedRows.length - 1]!;

  if (role === 'public_pool') {
    const endTvl = last.tradePnl + last.tradeSpotPnl;
    const netCapital = (last.inflow - last.outflow) + (last.spotInflow - last.spotOutflow);
    return {
      ok: true,
      role: 'public_pool',
      restoredNetPnlUsd: round2(endTvl - netCapital),
      rawEndTvlUsd: round2(endTvl),
    };
  }

  return {
    ok: true,
    role,
    tradePnlUsd: round2(last.tradePnl + last.tradeSpotPnl),
    stakingPnlUsd: round2(last.stakingPnl),
  };
}

const mainnetCooldowns = new WeakMap<typeof fetch, number>();

function classifyLighterSymbol(symbol: string): ExternalArbStrategy | null {
  const upper = symbol.trim().toUpperCase();
  if (!upper) return null;
  if (upper === 'STRC' || upper.endsWith(':STRC')) return 'apyx-onchain-arb';
  if (upper === 'ANT' || upper === 'ANTH' || upper === 'ANTHROPIC' || upper.endsWith(':ANT') || upper.endsWith(':ANTH')) {
    return 'ant-arb';
  }
  return null;
}

function getCooldownUntil(venue: LighterVenue, fetcher: typeof fetch, nowMs: number): number {
  if (venue === 'rh-lighter') {
    return rhLighterCooldown(fetcher).blocked(nowMs) ? nowMs + RH_LIGHTER_COOLDOWN_MS : 0;
  }
  return mainnetCooldowns.get(fetcher) ?? 0;
}

function tripCooldown(venue: LighterVenue, fetcher: typeof fetch, nowMs: number): number {
  const until = nowMs + RH_LIGHTER_COOLDOWN_MS;
  if (venue === 'rh-lighter') {
    rhLighterCooldown(fetcher).trigger(nowMs);
  } else {
    mainnetCooldowns.set(fetcher, until);
  }
  return until;
}

export interface LighterSyncOptions {
  store: ExternalArbStore;
  address: string;
  venues?: readonly LighterVenue[];
  now: () => number;
  fetcher: typeof fetch;
  signal?: AbortSignal;
  lookbackStartMs?: number;
  rhBudget?: { remaining: number };
  spacingMs?: number;
  /** 为 true 时忽略 30 分钟刷新门槛，强制重算全树 /pnl 校准。 */
  includeCalibration?: boolean;
}

async function readPublic(
  opts: LighterSyncOptions,
  venue: LighterVenue,
  path: 'account' | 'trades' | 'positionFunding' | 'pnl',
  params: URLSearchParams,
): Promise<JsonObj> {
  const { now, fetcher, signal } = opts;
  const at = now();
  if (getCooldownUntil(venue, fetcher, at) > at) throw new LighterRateLimit();
  const done = new AbortController();
  const limit = anySignal([signal, done.signal], REQUEST_TIMEOUT_MS);
  try {
    const response = await fetcher(`${ENDPOINTS[venue]}/${path}?${params}`, {
      method: 'GET', redirect: 'manual', cache: 'no-store', signal: limit,
    });
    if (response.redirected || (!response.ok && response.status !== 400)) {
      void response.body?.cancel().catch(() => {});
      if (response.status === 429 || response.status === 405) throw new LighterRateLimit();
      throw new Error('http_error');
    }
    const payload = await readJsonResponse(response, {
      maxBytes: MAX_BYTES, signal: limit,
      reviver: (key, value, ctx) => (key === 'trade_id' || key === 'funding_id') && typeof value === 'number'
        ? ctx?.source ?? value : value,
    });
    if (!isObj(payload)) throw new Error('invalid_payload');
    if (payload.code === RATE_LIMIT_CODE) throw new LighterRateLimit();
    if (path === 'account' && payload.code === ACCOUNT_NOT_FOUND_CODE) return payload;
    if (!response.ok || payload.code !== 200) throw new Error('invalid_response');
    return payload;
  } catch (error) {
    if (error instanceof LighterRateLimit) tripCooldown(venue, fetcher, now());
    throw error;
  } finally {
    done.abort();
  }
}

interface DiscoveredLighterTreeAccount {
  account: number;
  role: 'main' | 'subaccount' | 'public_pool';
  equityUsd: number;
}

async function loadAccounts(opts: LighterSyncOptions, venue: LighterVenue, normalizedAddress: string) {
  // active_only=true 会漏掉平仓后仍有历史成交或巨亏的子账户（包括 2^48 - k 分片子号与旧 ANTHROPIC）。
  const params = new URLSearchParams({ by: 'l1_address', value: normalizedAddress, active_only: 'false' });
  const accounts = new Set<number>(), cursors = new Set<string>();
  const snapshots: VenueAccountSnapshotRow[] = [], markets: RhMarket[] = [];
  const treeAccounts: DiscoveredLighterTreeAccount[] = [];
  const walletHash = addressHash(normalizedAddress);
  const observedAt = opts.now();
  let total: number | undefined;
  let excludedZeroAddressCount = 0;
  let liveLongUsd = 0;
  let liveShortUsd = 0;
  let totalEquityUsd = 0;
  let publicPoolTvlUsd = 0;

  for (let page = 0; page < MAX_ACCOUNT_PAGES; page++) {
    const payload = await readPublic(opts, venue, 'account', params);
    if (page === 0 && payload.code === ACCOUNT_NOT_FOUND_CODE) {
      return {
        notFound: true,
        snapshots,
        markets,
        treeAccounts,
        excludedZeroAddressCount,
        totalEquityUsd: 0,
        publicPoolTvlUsd: 0,
        liveLongUsd: 0,
        liveShortUsd: 0,
      };
    }
    if (!Array.isArray(payload.accounts) || !payload.accounts.length || payload.accounts.length > 200
        || !Number.isSafeInteger(payload.total) || (total !== undefined && total !== payload.total)) {
      throw new Error('invalid_accounts');
    }
    total = payload.total as number;
    for (const acct of payload.accounts) {
      if (!isObj(acct)) throw new Error('wrong_wallet');
      const rawL1 = strOrNull(acct.l1_address)?.trim().toLowerCase();
      // 防污染铁律：硬编码剔除零地址 0x0000000000000000000000000000000000000000（如系统池 LLP #281474976710654）
      if (rawL1 === ZERO_EVM_ADDRESS) {
        excludedZeroAddressCount += 1;
        continue;
      }
      if (rawL1 !== normalizedAddress || !Array.isArray(acct.positions)) throw new Error('wrong_wallet');
      const account = acct.index ?? acct.account_index;
      if (typeof account !== 'number' || !Number.isSafeInteger(account) || account < 0 || accounts.has(account)
          || (acct.account_index !== undefined && acct.account_index !== account)) throw new Error('invalid_account');
      accounts.add(account);

      const role = classifyLighterAccountRole(account, acct.account_type);
      const acctEquity = parseDecimalNum(acct.total_asset_value ?? acct.collateral) ?? 0;
      if (role === 'public_pool') {
        publicPoolTvlUsd += acctEquity;
        treeAccounts.push({ account, role, equityUsd: acctEquity });
      } else if (role === 'main' || role === 'subaccount') {
        totalEquityUsd += acctEquity;
        treeAccounts.push({ account, role, equityUsd: acctEquity });
      }

      const ids = new Set<number>();
      for (const pos of acct.positions) {
        if (!isObj(pos)) throw new Error('invalid_position');
        const symbol = strOrNull(pos.symbol)?.toUpperCase();
        if (!symbol) throw new Error('missing_symbol');
        const market = pos.market_id;
        if (typeof market !== 'number' || !Number.isSafeInteger(market) || market < 0 || ids.has(market)) {
          throw new Error('invalid_market');
        }
        ids.add(market);

        const qtyRaw = strOrNull(pos.position);
        const qtyNum = parseDecimalNum(qtyRaw);
        if (role !== 'public_pool' && role !== 'staking_pool' && qtyNum !== null && Math.abs(qtyNum) > 0) {
          const posVal = parseDecimalNum(pos.position_value);
          const entryPx = parseDecimalNum(pos.avg_entry_price ?? pos.mark_price);
          const notional = posVal !== null
            ? Math.abs(posVal)
            : (entryPx !== null ? Math.abs(qtyNum * entryPx) : 0);
          if (pos.sign === -1 || qtyNum < 0) liveShortUsd += notional;
          else liveLongUsd += notional;
        }

        const strategy = classifyLighterSymbol(symbol);
        if (!strategy) continue;
        const positionQty = qtyRaw && qtyNum !== null && (pos.sign === 1 || pos.sign === -1 || qtyNum === 0)
          ? (pos.sign === -1 && qtyNum > 0 ? `-${qtyRaw}` : qtyRaw) : null;
        const snapshot: VenueAccountSnapshotRow = {
          snapshotKey: `${venue}:${walletHash}:${account}:${market}:${symbol}`,
          strategy, venue, accountRef: maskEvmAddress(normalizedAddress), walletHash, symbol, positionQty,
          realizedPnlUsd: parseDecimalNum(pos.realized_pnl), unrealizedPnlUsd: parseDecimalNum(pos.unrealized_pnl),
          note: 'Lighter 账户快照，仅供对照，不计入区间盈亏', observedAt,
        };
        snapshots.push(snapshot);
        if (venue === 'rh-lighter' && strategy === 'ant-arb') markets.push({ account, market, snapshot });
      }
    }
    const next = payload.next_cursor;
    if (next === undefined || next === null || next === '') {
      if (accounts.size + excludedZeroAddressCount !== total) throw new Error('incomplete_accounts');
      return {
        notFound: false,
        snapshots,
        markets,
        treeAccounts,
        excludedZeroAddressCount,
        totalEquityUsd: round2(totalEquityUsd),
        publicPoolTvlUsd: round2(publicPoolTvlUsd),
        liveLongUsd: round2(liveLongUsd),
        liveShortUsd: round2(liveShortUsd),
      };
    }
    if (typeof next !== 'string' || next.length > 512 || cursors.has(next)) throw new Error('invalid_cursor');
    cursors.add(next);
    params.set('cursor', next);
  }
  throw new Error('incomplete_accounts');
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

function isTimeoutReason(reason: unknown): boolean {
  if (!reason || typeof reason !== 'object') return false;
  return (reason as { name?: unknown }).name === 'TimeoutError';
}

function isTimeoutAbort(signal?: AbortSignal, err?: unknown): boolean {
  return isTimeoutReason(err) || Boolean(signal?.aborted && isTimeoutReason(signal.reason));
}

export async function syncLighterAddress(opts: LighterSyncOptions): Promise<void> {
  const normalizedAddress = normalizeEvmAddress(opts.address);
  // 硬编码剔除零地址 0x0000000000000000000000000000000000000000 与非法地址
  if (!normalizedAddress) return;

  const { store, now, signal, lookbackStartMs } = opts;
  const walletHash = addressHash(normalizedAddress);
  const accountRef = maskEvmAddress(normalizedAddress);
  const budget = opts.rhBudget ?? { remaining: 44 };
  const pacingMs = Math.max(0, opts.spacingMs ?? PNL_DEFAULT_SPACING_MS);
  const pnlStreamKey = `lighter:pnl:${walletHash}`;
  const isLighterCalibrationDue = () => {
    if (opts.includeCalibration === false) return false;
    if (opts.includeCalibration === true) return true;
    const prevPnl = store.getCursor(pnlStreamKey);
    const at = now();
    const fresh = Boolean(prevPnl && prevPnl.lastAttemptAt <= at && at - prevPnl.lastAttemptAt < PNL_REFRESH_MS);
    return !fresh;
  };
  const downgradeStaleLighterCalibrationIfDue = (reason: string) => {
    if (!isLighterCalibrationDue()) return;
    store.markLighterCalibrationIncomplete(walletHash, reason);
  };

  for (const venue of opts.venues ?? ['lighter']) {
    if (signal?.aborted) {
      if (venue === 'lighter' && isTimeoutAbort(signal)) {
        downgradeStaleLighterCalibrationIfDue('Lighter 同步总预算超时中断，本轮校准未重算，以下为上次快照（L093）');
      }
      return;
    }
    const streamKey = `${venue}:account:${walletHash}`;
    const prev = store.getCursor(streamKey);
    const attemptAt = now();
    if (prev && prev.cooldownUntil > attemptAt) {
      if (venue === 'lighter') {
        downgradeStaleLighterCalibrationIfDue('Lighter 账户处于限流冷却，本轮校准未重算，以下为上次快照（L093）');
      }
      continue;
    }
    const state: SyncCursorRecord = {
      streamKey, strategy: 'shared', venue, accountRef, walletHash,
      cursorMs: prev?.cursorMs ?? 0, cursorBlock: 0, lastAttemptAt: attemptAt, lastSuccessAt: prev?.lastSuccessAt ?? null,
      cooldownUntil: 0, status: 'error', truncated: false, recordCount: prev?.recordCount ?? 0,
      errorSummary: 'Lighter 账户读取失败或账户列表不完整，已保留上次快照',
    };
    let loaded: Awaited<ReturnType<typeof loadAccounts>>;
    store.upsertCursor(state);
    try {
      loaded = await loadAccounts(opts, venue, normalizedAddress);
      if (signal?.aborted) {
        if (venue === 'lighter' && isTimeoutAbort(signal)) {
          downgradeStaleLighterCalibrationIfDue('Lighter 账户读取超时中断，本轮校准未重算，以下为上次快照（L093）');
        }
        return;
      }
      store.replaceVenueSnapshots(venue, walletHash, loaded.snapshots);
      store.upsertCursor({
        ...state, status: 'ok', cursorMs: now(), lastSuccessAt: now(), recordCount: loaded.snapshots.length, errorSummary: null,
      });
    } catch (error) {
      if (signal?.aborted && !isTimeoutAbort(signal, error)) return;
      if (error instanceof LighterRateLimit) {
        state.status = 'rate_limited';
        state.cooldownUntil = now() + RH_LIGHTER_COOLDOWN_MS;
        state.errorSummary = 'Lighter 触发限流，60 秒后可重试';
      } else if (isTimeoutAbort(signal, error)) {
        state.errorSummary = 'Lighter 账户读取超时，已保留上次快照';
      }
      store.upsertCursor(state);
      if (venue === 'lighter') {
        store.markLighterCalibrationIncomplete(walletHash, 'Lighter 账户树本轮读取失败，以下为上次快照（L093）');
      }
      if (signal?.aborted) return;
      continue;
    }

    // Lighter 主网：展开主号 + 全部 2^48 - k 子账户 + 公开池拉取 /api/v1/pnl，剥离 trade_pnl vs staking_pnl 并还原池净利
    if (venue === 'lighter') {
      const prevPnl = store.getCursor(pnlStreamKey);
      const pnlAt = now();
      const pnlFresh = Boolean(prevPnl && prevPnl.lastAttemptAt <= pnlAt && pnlAt - prevPnl.lastAttemptAt < PNL_REFRESH_MS);
      const pnlCooling = Boolean(prevPnl && prevPnl.cooldownUntil > pnlAt);
      if (loaded.notFound) {
        store.deleteLighterCalibration(walletHash);
      } else if (loaded.treeAccounts.length > 0 && pnlCooling && (opts.includeCalibration === true || !pnlFresh)) {
        store.markLighterCalibrationIncomplete(walletHash, 'Lighter /pnl 处于限流冷却，本轮校准未重算，以下为上次快照（L093）');
      } else if (loaded.treeAccounts.length > 0 && !pnlCooling && (opts.includeCalibration === true || !pnlFresh)) {
        const mainAccountCount = loaded.treeAccounts.filter(a => a.role === 'main').length;
        const subaccountCount = loaded.treeAccounts.filter(a => a.role === 'subaccount').length;
        const publicPoolCount = loaded.treeAccounts.filter(a => a.role === 'public_pool').length;

        const orderedAccounts = [...loaded.treeAccounts].sort((a, b) => a.account - b.account);
        const cappedAccounts = orderedAccounts.slice(0, MAX_PNL_ACCOUNTS);
        let incomplete = orderedAccounts.length > MAX_PNL_ACCOUNTS;
        const reasons: string[] = [];
        if (incomplete) {
          reasons.push(`子账户树数量(${orderedAccounts.length})超出单轮有界上限(${MAX_PNL_ACCOUNTS})`);
        }

        let failedPnlAccountCount = 0;
        let mainTradeSum = 0;
        let hasMainPnl = false;
        let subTradeSum = 0;
        let hasSubPnl = false;
        let stakingSum = 0;
        let hasStakingPnl = false;
        let poolRestoredSum = 0;
        let poolEndTvlSum = 0;
        let hasPoolPnl = false;
        let pnlEndpointSupported = true;
        let hitRateLimit = false;
        let timedOutMidway = false;

        // lighter_wallet_calibrations 按 wallet_hash 单行存储全生命周期校准值，并与 HL portfolio.allTime 及全历史 Variational 池结算对账；
        // 严禁随 7d/30d 展示窗口传入截断 lookbackStartMs，否则窗口前已爆仓停用的 2^48-k 子号会返回空序列把历史巨亏洗白为 0。
        const pnlStartMs = 0;
        const pnlStarted = performance.now();
        for (let i = 0; i < cappedAccounts.length; i++) {
          if (signal?.aborted) {
            if (isTimeoutAbort(signal)) {
              const rest = cappedAccounts.length - i;
              timedOutMidway = true;
              failedPnlAccountCount += rest;
              incomplete = true;
              reasons.push(`Lighter /pnl 同步总预算超时中断，剩余 ${rest} 户未读取（L093）`);
            }
            break;
          }
          if (performance.now() - pnlStarted > PNL_BUDGET_MS) {
            const rest = cappedAccounts.length - i;
            failedPnlAccountCount += rest;
            incomplete = true;
            reasons.push(`单轮 /pnl 预算耗尽，剩余 ${rest} 户下轮重读（L093）`);
            break;
          }
          const item = cappedAccounts[i]!;
          try {
            if (i > 0 && pacingMs > 0) await sleep(pacingMs, signal);
            const pnlPayload = await readPublic(opts, 'lighter', 'pnl', new URLSearchParams({
              by: 'index',
              value: String(item.account),
              resolution: '1d',
              start_timestamp: '0',
              end_timestamp: String(now()),
              count_back: '0',
              ignore_transfers: 'true',
            }));
            // 兼容仅对 /account 建模的旧版极简测试桩（返回 accounts 而非 pnl）
            if (!('pnl' in pnlPayload) && Array.isArray(pnlPayload.accounts)) {
              pnlEndpointSupported = false;
              break;
            }
            const calc = computeLighterPnlSeriesMetrics(pnlPayload.pnl, item.role);
            if (!calc.ok) {
              failedPnlAccountCount += 1;
              incomplete = true;
              reasons.push(calc.reason);
              continue;
            }
            if (calc.role === 'public_pool') {
              poolRestoredSum += calc.restoredNetPnlUsd;
              poolEndTvlSum += calc.rawEndTvlUsd;
              hasPoolPnl = true;
            } else if (calc.role === 'main') {
              mainTradeSum += calc.tradePnlUsd;
              stakingSum += calc.stakingPnlUsd;
              hasMainPnl = true;
              hasStakingPnl = true;
            } else {
              subTradeSum += calc.tradePnlUsd;
              stakingSum += calc.stakingPnlUsd;
              hasSubPnl = true;
              hasStakingPnl = true;
            }
          } catch (error) {
            if (signal?.aborted && !isTimeoutAbort(signal, error)) {
              break;
            }
            if (signal?.aborted && isTimeoutAbort(signal, error)) {
              const rest = cappedAccounts.length - i;
              timedOutMidway = true;
              failedPnlAccountCount += rest;
              incomplete = true;
              reasons.push(`Lighter /pnl 同步总预算超时中断（${errorSummary(error)}），剩余 ${rest} 户未读取（L093）`);
              break;
            }
            failedPnlAccountCount += 1;
            incomplete = true;
            if (error instanceof LighterRateLimit) {
              hitRateLimit = true;
              failedPnlAccountCount += cappedAccounts.length - i - 1;
              reasons.push('Lighter /pnl 触发限流，部分子账户尚未读取（L093）');
              break;
            }
            reasons.push(`子账户 #${item.account} /pnl 读取失败(${errorSummary(error)})`);
          }
        }

        if (signal?.aborted && !isTimeoutAbort(signal)) return;
        if (timedOutMidway || (signal?.aborted && isTimeoutAbort(signal))) {
          const timeoutReason = reasons.length > 0
            ? [...new Set(reasons)].join('；')
            : 'Lighter /pnl 同步总预算超时中断，以下为上次快照（L093）';
          store.markLighterCalibrationIncomplete(walletHash, timeoutReason);
          const hasPriorCalibration = store.listLighterCalibrations().some(r => r.walletHash === walletHash);
          if (hasPriorCalibration || !pnlEndpointSupported) {
            store.upsertCursor({
              streamKey: pnlStreamKey,
              strategy: 'shared',
              venue: 'lighter',
              accountRef,
              walletHash,
              cursorMs: 0,
              coveredFromMs: pnlStartMs,
              cursorBlock: 0,
              lastAttemptAt: pnlAt,
              lastSuccessAt: prevPnl?.lastSuccessAt ?? null,
              cooldownUntil: 0,
              status: 'error',
              truncated: true,
              recordCount: Math.max(0, cappedAccounts.length - failedPnlAccountCount),
              errorSummary: timeoutReason,
              credentialRev: null,
            });
            return;
          }
        }
        if (pnlEndpointSupported) {
          const mainTradePnlUsd = hasMainPnl ? round2(mainTradeSum) : (mainAccountCount === 0 ? 0 : null);
          const subaccountTradePnlUsd = hasSubPnl ? round2(subTradeSum) : (subaccountCount === 0 ? 0 : null);
          const hasPersonalAccounts = mainAccountCount + subaccountCount > 0;
          const mergedTradePnlUsd = hasPersonalAccounts && (hasMainPnl || hasSubPnl)
            ? round2((hasMainPnl ? mainTradeSum : 0) + (hasSubPnl ? subTradeSum : 0))
            : null;
          const mergedStakingPnlUsd = hasPersonalAccounts && hasStakingPnl ? round2(stakingSum) : null;
          const restoredPublicPoolNetPnlUsd = publicPoolCount > 0 && hasPoolPnl ? round2(poolRestoredSum) : null;
          const rawPublicPoolEndTvlUsd = publicPoolCount > 0 && hasPoolPnl ? round2(poolEndTvlSum) : null;

          const subaccountLossConcealment = Boolean(
            subaccountCount > 0
            && hasSubPnl
            && subTradeSum < -100
            && (mainTradeSum >= 0 || (mergedTradePnlUsd !== null && mergedTradePnlUsd < 0)),
          );
          const completeness: CalibrationCompleteness = incomplete ? 'incomplete' : 'complete';

          store.upsertLighterCalibration({
            walletHash,
            accountRef,
            completeness,
            incompleteReason: reasons.length > 0 ? [...new Set(reasons)].join('；') : null,
            mainAccountCount,
            subaccountCount,
            publicPoolCount,
            excludedZeroAddressCount: loaded.excludedZeroAddressCount,
            failedPnlAccountCount,
            totalEquityUsd: loaded.totalEquityUsd,
            publicPoolTvlUsd: loaded.publicPoolTvlUsd,
            liveLongUsd: loaded.liveLongUsd,
            liveShortUsd: loaded.liveShortUsd,
            liveGrossPositionUsd: round2(loaded.liveLongUsd + loaded.liveShortUsd),
            mainTradePnlUsd,
            subaccountTradePnlUsd,
            mergedTradePnlUsd,
            mergedStakingPnlUsd,
            restoredPublicPoolNetPnlUsd,
            rawPublicPoolEndTvlUsd,
            subaccountLossConcealment,
            observedAt: now(),
          });

          store.upsertCursor({
            streamKey: pnlStreamKey,
            strategy: 'shared',
            venue: 'lighter',
            accountRef,
            walletHash,
            cursorMs: incomplete ? 0 : now(),
            coveredFromMs: pnlStartMs,
            cursorBlock: 0,
            lastAttemptAt: pnlAt,
            lastSuccessAt: hitRateLimit ? null : now(),
            cooldownUntil: hitRateLimit ? now() + RH_LIGHTER_COOLDOWN_MS : 0,
            status: hitRateLimit ? 'rate_limited' : (incomplete ? 'partial' : 'ok'),
            truncated: incomplete,
            recordCount: cappedAccounts.length - failedPnlAccountCount,
            errorSummary: reasons.length > 0 ? [...new Set(reasons)].join('；') : null,
            credentialRev: null,
          });
        }
      }
    }

    if (venue !== 'rh-lighter' || lookbackStartMs === undefined) continue;
    const queued = store.historyResume(streamKey);
    const from = Math.min(lookbackStartMs, queued?.fromMs ?? lookbackStartMs);
    // 未分到分页预算的子账户保留原尝试时间，下一轮优先。
    const ordered = loaded.markets.map(market => ({
      market, at: Math.min(...RH_HISTORY.map(kind =>
        store.getCursor(rhStreamKey(market.snapshot, kind))?.lastAttemptAt ?? 0)),
    })).sort((a, b) => a.at - b.at);
    for (const { market } of ordered) {
      if (signal?.aborted) return;
      await syncRhMarket(market, {
        store, lookbackStartMs: from, budget, now, signal, spacingMs: opts.spacingMs,
        read: (kind, params) => readPublic(opts, 'rh-lighter', kind, params),
      });
    }
    if (queued && !signal?.aborted) store.saveHistoryResume(streamKey, null);
  }
}
