// Lighter 主网与 RH 公开只读账户快照同步器（docs/analytics.md）：
// - 严守零私钥边界：仅调用公开免鉴权 GET /api/v1/account?by=l1_address&value=<addr>
// - 复用仓库 rhLighterCooldown 防止与资产模块共享 IP 触发 60 秒防火墙限流
import { anySignal } from '../../../any-signal.mjs';
import { RH_LIGHTER_COOLDOWN_MS, rhLighterCooldown } from '../../../asset/sources/rh-lighter.ts';
import { readJsonResponse } from '../../../vendor/response.mjs';
import { errorSummary, isObj, parseDecimalNum, strOrNull } from '../types.ts';
import { addressHash, type ExternalArbStore } from './store.ts';
import {
  maskEvmAddress,
  type ExternalArbStrategy,
  type VenueAccountSnapshotRow,
} from './types.ts';

const ENDPOINTS = {
  lighter: 'https://mainnet.zklighter.elliot.ai/api/v1/account',
  'rh-lighter': 'https://api.rh.lighter.xyz/api/v1/account',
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
}

export async function syncLighterAddress(opts: LighterSyncOptions): Promise<void> {
  const { store, address, now, fetcher, signal } = opts;
  const venues: readonly LighterVenue[] = opts.venues ?? ['lighter'];
  const wHash = addressHash(address);
  const accountRef = maskEvmAddress(address);

  for (const venue of venues) {
    if (signal?.aborted) return;
    const streamKey = `${venue}:account:${wHash}`;
    const prev = store.getCursor(streamKey);
    const attemptAt = now();
    if ((prev && prev.cooldownUntil > attemptAt) || getCooldownUntil(venue, fetcher, attemptAt) > attemptAt) {
      continue;
    }

    const done = new AbortController();
    const limit = anySignal([signal, done.signal], REQUEST_TIMEOUT_MS);
    try {
      const url = `${ENDPOINTS[venue]}?by=l1_address&value=${encodeURIComponent(address)}`;
      const response = await fetcher(url, {
        method: 'GET',
        redirect: 'manual',
        cache: 'no-store',
        signal: limit,
      });

      if (response.status === 429 || response.status === 405) {
        void response.body?.cancel().catch(() => {});
        const until = tripCooldown(venue, fetcher, now());
        store.upsertCursor({
          streamKey,
          strategy: 'shared',
          venue,
          accountRef,
          walletHash: wHash,
          cursorMs: prev?.cursorMs ?? 0,
          cursorBlock: 0,
          lastAttemptAt: attemptAt,
          lastSuccessAt: prev?.lastSuccessAt ?? null,
          cooldownUntil: until,
          status: 'rate_limited',
          truncated: false,
          recordCount: prev?.recordCount ?? 0,
          errorSummary: `${venue} 触发限流，60 秒内暂停拉取`,
          credentialRev: null,
        });
        continue;
      }

      if (response.redirected || (!response.ok && response.status !== 400)) {
        void response.body?.cancel().catch(() => {});
        throw new Error(`${venue} 读取失败（HTTP ${response.status}）`);
      }

      const payload = await readJsonResponse(response, { maxBytes: MAX_BYTES, signal: limit });
      if (!isObj(payload)) throw new Error(`${venue} 返回数据格式异常`);

      const code = typeof payload.code === 'number' ? payload.code : null;
      if (code === RATE_LIMIT_CODE) {
        const until = tripCooldown(venue, fetcher, now());
        store.upsertCursor({
          streamKey,
          strategy: 'shared',
          venue,
          accountRef,
          walletHash: wHash,
          cursorMs: prev?.cursorMs ?? 0,
          cursorBlock: 0,
          lastAttemptAt: attemptAt,
          lastSuccessAt: prev?.lastSuccessAt ?? null,
          cooldownUntil: until,
          status: 'rate_limited',
          truncated: false,
          recordCount: prev?.recordCount ?? 0,
          errorSummary: `${venue} 限流码 ${RATE_LIMIT_CODE}，60 秒冷却`,
          credentialRev: null,
        });
        continue;
      }

      if (code === ACCOUNT_NOT_FOUND_CODE) {
        store.replaceVenueSnapshots(venue, wHash, []);
        store.upsertCursor({
          streamKey,
          strategy: 'shared',
          venue,
          accountRef,
          walletHash: wHash,
          cursorMs: now(),
          cursorBlock: 0,
          lastAttemptAt: attemptAt,
          lastSuccessAt: now(),
          cooldownUntil: 0,
          status: 'ok',
          truncated: false,
          recordCount: 0,
          errorSummary: null,
          credentialRev: null,
        });
        continue;
      }

      if (!response.ok) {
        throw new Error(`${venue} 读取失败（HTTP ${response.status}）`);
      }

      const accounts = Array.isArray(payload.accounts) ? payload.accounts.filter(isObj) : [];
      const observedAt = now();
      const snapshots: VenueAccountSnapshotRow[] = [];

      for (const acct of accounts) {
        const idx = typeof acct.index === 'number' ? acct.index : (typeof acct.account_index === 'number' ? acct.account_index : 0);
        const positions = Array.isArray(acct.positions) ? acct.positions.filter(isObj) : [];
        for (const pos of positions) {
          const symbol = strOrNull(pos.symbol);
          if (!symbol) continue;
          const strategy = classifyLighterSymbol(symbol);
          if (!strategy) continue;
          const posQty = strOrNull(pos.position) ?? '0';
          const realized = parseDecimalNum(pos.realized_pnl);
          const unrealized = parseDecimalNum(pos.unrealized_pnl);
          snapshots.push({
            snapshotKey: `${venue}:${wHash}:${idx}:${symbol.toUpperCase()}`,
            strategy,
            venue,
            accountRef,
            walletHash: wHash,
            symbol: symbol.toUpperCase(),
            positionQty: posQty,
            realizedPnlUsd: realized,
            unrealizedPnlUsd: unrealized,
            note: 'Lighter 免鉴权只读账户快照（累计口径，非按窗口切片逐笔历史）',
            observedAt,
          });
        }
      }

      store.replaceVenueSnapshots(venue, wHash, snapshots);

      store.upsertCursor({
        streamKey,
        strategy: 'shared',
        venue,
        accountRef,
        walletHash: wHash,
        cursorMs: observedAt,
        cursorBlock: 0,
        lastAttemptAt: attemptAt,
        lastSuccessAt: observedAt,
        cooldownUntil: 0,
        status: 'ok',
        truncated: false,
        recordCount: snapshots.length,
        errorSummary: null,
        credentialRev: null,
      });
    } catch (error) {
      if (signal?.aborted) return;
      store.upsertCursor({
        streamKey,
        strategy: 'shared',
        venue,
        accountRef,
        walletHash: wHash,
        cursorMs: prev?.cursorMs ?? 0,
        cursorBlock: 0,
        lastAttemptAt: attemptAt,
        lastSuccessAt: prev?.lastSuccessAt ?? null,
        cooldownUntil: 0,
        status: 'error',
        truncated: false,
        recordCount: prev?.recordCount ?? 0,
        errorSummary: errorSummary(error),
        credentialRev: null,
      });
    } finally {
      done.abort();
    }
  }
}
