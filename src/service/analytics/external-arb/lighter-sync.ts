// Lighter 主网与 RH 公开只读账户快照及 RH ANT 历史同步器（docs/analytics.md）：
// - 严守零私钥边界：仅通过公开 GET 读取账户、成交与资金费
// - 复用仓库 rhLighterCooldown 防止与资产模块共享 IP 触发 60 秒防火墙限流
import { anySignal } from '../../../any-signal.mjs';
import { RH_LIGHTER_COOLDOWN_MS, rhLighterCooldown } from '../../../asset/sources/rh-lighter.ts';
import { readJsonResponse } from '../../../vendor/response.mjs';
import { isObj, parseDecimalNum, strOrNull, type JsonObj } from '../types.ts';
import { LighterRateLimit, RH_HISTORY, rhStreamKey, syncRhMarket, type RhMarket } from './rh-history.ts';
import { addressHash, type ExternalArbStore } from './store.ts';
import {
  maskEvmAddress,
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
}

async function readPublic(
  opts: LighterSyncOptions, venue: LighterVenue, path: 'account' | 'trades' | 'positionFunding', params: URLSearchParams,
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

async function loadAccounts(opts: LighterSyncOptions, venue: LighterVenue) {
  const { address } = opts;
  // active_only=true 会漏掉平仓后仍有历史成交的合约（包括旧 ANTHROPIC）。
  const params = new URLSearchParams({ by: 'l1_address', value: address, active_only: 'false' });
  const accounts = new Set<number>(), cursors = new Set<string>();
  const snapshots: VenueAccountSnapshotRow[] = [], markets: RhMarket[] = [];
  const walletHash = addressHash(address);
  const observedAt = opts.now();
  let total: number | undefined;
  for (let page = 0; page < 3; page++) {
    const payload = await readPublic(opts, venue, 'account', params);
    if (page === 0 && payload.code === ACCOUNT_NOT_FOUND_CODE) return { snapshots, markets };
    if (!Array.isArray(payload.accounts) || !payload.accounts.length || payload.accounts.length > 200
        || !Number.isSafeInteger(payload.total) || (total !== undefined && total !== payload.total)) {
      throw new Error('invalid_accounts');
    }
    total = payload.total as number;
    for (const acct of payload.accounts) {
      if (!isObj(acct) || strOrNull(acct.l1_address)?.toLowerCase() !== address.toLowerCase()
          || !Array.isArray(acct.positions)) throw new Error('wrong_wallet');
      const account = acct.index ?? acct.account_index;
      if (typeof account !== 'number' || !Number.isSafeInteger(account) || account < 0 || accounts.has(account)
          || (acct.account_index !== undefined && acct.account_index !== account)) throw new Error('invalid_account');
      accounts.add(account);
      const ids = new Set<number>();
      for (const pos of acct.positions) {
        if (!isObj(pos)) throw new Error('invalid_position');
        const symbol = strOrNull(pos.symbol)?.toUpperCase();
        if (!symbol) throw new Error('missing_symbol');
        const strategy = classifyLighterSymbol(symbol);
        if (!strategy) continue;
        const market = pos.market_id;
        if (typeof market !== 'number' || !Number.isSafeInteger(market) || market < 0 || ids.has(market)) {
          throw new Error('invalid_market');
        }
        ids.add(market);
        const qty = strOrNull(pos.position);
        const positionQty = qty && parseDecimalNum(qty) !== null && (pos.sign === 1 || pos.sign === -1 || Number(qty) === 0)
          ? (pos.sign === -1 && Number(qty) > 0 ? `-${qty}` : qty) : null;
        const snapshot: VenueAccountSnapshotRow = {
          snapshotKey: `${venue}:${walletHash}:${account}:${market}:${symbol}`,
          strategy, venue, accountRef: maskEvmAddress(address), walletHash, symbol, positionQty,
          realizedPnlUsd: parseDecimalNum(pos.realized_pnl), unrealizedPnlUsd: parseDecimalNum(pos.unrealized_pnl),
          note: 'Lighter 账户快照，仅供对照，不计入区间盈亏', observedAt,
        };
        snapshots.push(snapshot);
        if (venue === 'rh-lighter' && strategy === 'ant-arb') markets.push({ account, market, snapshot });
      }
    }
    const next = payload.next_cursor;
    if (next === undefined || next === null || next === '') {
      if (accounts.size !== total) throw new Error('incomplete_accounts');
      return { snapshots, markets };
    }
    if (typeof next !== 'string' || next.length > 512 || cursors.has(next)) throw new Error('invalid_cursor');
    cursors.add(next);
    params.set('cursor', next);
  }
  throw new Error('incomplete_accounts');
}

export async function syncLighterAddress(opts: LighterSyncOptions): Promise<void> {
  const { store, address, now, fetcher, signal, lookbackStartMs } = opts;
  const walletHash = addressHash(address);
  const budget = opts.rhBudget ?? { remaining: 44 };
  for (const venue of opts.venues ?? ['lighter']) {
    if (signal?.aborted) return;
    const streamKey = `${venue}:account:${walletHash}`;
    const prev = store.getCursor(streamKey);
    const attemptAt = now();
    if (prev && prev.cooldownUntil > attemptAt) continue;
    const state: SyncCursorRecord = {
      streamKey, strategy: 'shared', venue, accountRef: maskEvmAddress(address), walletHash,
      cursorMs: prev?.cursorMs ?? 0, cursorBlock: 0, lastAttemptAt: attemptAt, lastSuccessAt: prev?.lastSuccessAt ?? null,
      cooldownUntil: 0, status: 'error', truncated: false, recordCount: prev?.recordCount ?? 0,
      errorSummary: 'Lighter 账户读取失败或账户列表不完整，已保留上次快照',
    };
    let markets: RhMarket[];
    store.upsertCursor(state);
    try {
      const result = await loadAccounts(opts, venue);
      if (signal?.aborted) return;
      store.replaceVenueSnapshots(venue, walletHash, result.snapshots);
      store.upsertCursor({
        ...state, status: 'ok', cursorMs: now(), lastSuccessAt: now(), recordCount: result.snapshots.length, errorSummary: null,
      });
      markets = result.markets;
    } catch (error) {
      if (signal?.aborted) return;
      if (error instanceof LighterRateLimit) {
        state.status = 'rate_limited';
        state.cooldownUntil = now() + RH_LIGHTER_COOLDOWN_MS;
        state.errorSummary = 'Lighter 触发限流，60 秒后可重试';
      }
      store.upsertCursor(state);
      continue;
    }
    if (lookbackStartMs === undefined) continue;
    const queued = venue === 'rh-lighter' ? store.historyResume(streamKey) : undefined;
    const from = Math.min(lookbackStartMs, queued?.fromMs ?? lookbackStartMs);
    // 未分到分页预算的子账户保留原尝试时间，下一轮优先。
    const ordered = markets.map(market => ({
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
