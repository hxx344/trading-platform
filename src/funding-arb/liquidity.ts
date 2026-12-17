// 两腿 24h 成交量与持仓量（docs/funding-arb.md《读数时效、告警可靠性与流动性》）。
// 复用合约价差的指标服务：它按合约逐个请求公开接口，并与合约价差页共用最多 500 个合约的缓存，
// 所以这里只登记当页前列、自选和详情的少量合约，不做全市场筛选。
import { anySignal } from '../any-signal.mjs';
import { untilAborted } from '../until-aborted.ts';
import { PERPETUAL_MARKET_METRICS_STALE_MS, type PerpetualMarketMetric, type PerpetualMarketMetricsReport } from '../vendor/perpetual-market-metrics.ts';
import { legIdentity } from './tracking.ts';
import type { FundingArbPairLiquidity, FundingArbVenueLeg as Leg } from './types.ts';

export interface LiquidityReader {
  running(): boolean;
  marketMetrics?(input: unknown): Promise<PerpetualMarketMetricsReport>;
}

/** 每次登记的合约腿上限，给合约价差页留出共享缓存。 */
export const LIQUIDITY_MAX_LEGS = 80;
const CHUNK_PAIRS = 6;
const REFRESH_GAP_MS = 10_000;
const READ_TIMEOUT_MS = 4_000;
// 稳定币计价的金额按美元量级展示，其他计价（如按币数）不换算。
const DOLLAR = new Set(['USDT', 'USDC', 'USD']);

interface Reading { value: number; at: number }
interface Cached { identity: string; volume: Reading | null; openInterest: Reading | null }

const keyOf = (leg: Leg) => `${leg.venue}:${leg.contractSymbol}`;

function dollars(metric: PerpetualMarketMetric | undefined, now: number): Reading | null {
  if (!metric || metric.value === null || !Number.isFinite(metric.value) || metric.value < 0) return null;
  if (!metric.currency || !DOLLAR.has(metric.currency.toUpperCase())) return null;
  const at = metric.observedAt;
  if (at === null || !Number.isFinite(at) || at > now + 5_000 || now - at > PERPETUAL_MARKET_METRICS_STALE_MS) return null;
  return { value: metric.value, at };
}

export function createArbLiquidity(source: () => LiquidityReader | null | undefined, now: () => number, stop: AbortSignal) {
  const cache = new Map<string, Cached>();
  let inflight: Promise<void> | null = null;
  let lastRequestAt = 0;

  /** Variational 用目录自带的数字，其他场所读指标缓存。合约换代或过期时留空。 */
  function leg(l: Leg): { volume24hUsd: number | null; openInterestUsd: number | null } {
    if (l.venue === 'variational') return { volume24hUsd: l.volume24hUsd, openInterestUsd: l.openInterestUsd };
    const hit = cache.get(keyOf(l));
    if (!hit || hit.identity !== legIdentity(l)) return { volume24hUsd: null, openInterestUsd: null };
    // 按指标自己的观测时刻判断时效，读取时刻不能把旧读数续成新的。
    const ts = now();
    const live = (r: Reading | null) => r !== null && ts - r.at <= PERPETUAL_MARKET_METRICS_STALE_MS ? r.value : null;
    return { volume24hUsd: live(hit.volume), openInterestUsd: live(hit.openInterest) };
  }

  function pair(long: Leg, short: Leg, notional: number): FundingArbPairLiquidity {
    const a = leg(long), b = leg(short);
    const minVolume = a.volume24hUsd === null || b.volume24hUsd === null ? null : Math.min(a.volume24hUsd, b.volume24hUsd);
    return {
      longVolume24hUsd: a.volume24hUsd, shortVolume24hUsd: b.volume24hUsd,
      longOpenInterestUsd: a.openInterestUsd, shortOpenInterestUsd: b.openInterestUsd,
      notionalPctOfVolume: minVolume !== null && minVolume > 0 ? Math.round(notional / minVolume * 10_000) / 100 : null,
    };
  }

  async function read(reader: LiquidityReader, pairs: [Leg, Leg][]) {
    for (let i = 0; i < pairs.length && !stop.aborted; i += CHUNK_PAIRS) {
      const chunk = pairs.slice(i, i + CHUNK_PAIRS);
      try {
        // 一组里任何一对被拒都会整组失败，所以分小组请求，互不牵连。
        const report = await untilAborted(reader.marketMetrics!({
          pairs: chunk.map(([a, b]) => ({ base: a.monitorBase, longKey: keyOf(a), shortKey: keyOf(b) })),
        }), anySignal([stop], READ_TIMEOUT_MS));
        const ts = now();
        for (const legPair of chunk) for (const l of legPair) {
          const row = report.legs[keyOf(l)];
          if (!row || row.exchange !== l.venue || row.symbol !== l.contractSymbol) continue;
          cache.delete(keyOf(l));
          cache.set(keyOf(l), {
            identity: legIdentity(l), volume: dollars(row.volume24h, ts), openInterest: dollars(row.openInterest, ts),
          });
        }
      } catch { /* 本组留空，下次请求再试 */ }
    }
    if (cache.size > LIQUIDITY_MAX_LEGS * 4) {
      for (const key of [...cache.keys()].slice(0, cache.size - LIQUIDITY_MAX_LEGS * 4)) cache.delete(key);
    }
  }

  /** 按给定顺序登记，同 base 的腿两两配对；不足一对的腿与同组第一条腿配对。 */
  function request(legs: readonly Leg[]): Promise<void> | null {
    const reader = source();
    const ts = now();
    if (stop.aborted || inflight || !reader?.running() || !reader.marketMetrics || ts - lastRequestAt < REFRESH_GAP_MS) return null;
    const seen = new Set<string>();
    const groups = new Map<string, Leg[]>();
    for (const l of legs) {
      if (seen.size >= LIQUIDITY_MAX_LEGS) break;
      if (l.venue === 'variational' || !l.monitorBase || l.historyIdentity === null || l.marketStatus !== 'open') continue;
      const k = keyOf(l);
      if (seen.has(k)) continue;
      seen.add(k);
      const group = groups.get(l.monitorBase) ?? [];
      group.push(l);
      groups.set(l.monitorBase, group);
    }
    const pairs: [Leg, Leg][] = [];
    for (const group of groups.values()) {
      if (group.length < 2) continue;
      for (let i = 0; i < group.length; i += 2) {
        const a = group[i]!, b = group[i + 1] ?? group[0]!;
        if (a.venue !== b.venue) pairs.push([a, b]);
      }
    }
    if (!pairs.length) return null;
    lastRequestAt = ts;
    inflight = read(reader, pairs).finally(() => { inflight = null; });
    return inflight;
  }

  return { leg, pair, request };
}
