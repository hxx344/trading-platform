// 两腿 24h 成交量与持仓量（docs/funding-arb.md《读数时效、告警可靠性与流动性》）。
// 复用合约价差的指标服务：它按合约逐个请求公开接口，并与合约价差页共用最多 500 个合约的缓存，
// 所以这里只登记当页前列、自选和详情的少量合约，不做全市场筛选。
import { anySignal } from '../any-signal.mjs';
import { untilAborted } from '../until-aborted.ts';
import { DOLLAR_METRIC_CURRENCIES } from '../vendor/perpetual-curated.ts';
import { PERPETUAL_MARKET_METRICS_STALE_MS, type PerpetualMarketMetric, type PerpetualMarketMetricsReport } from '../vendor/perpetual-market-metrics.ts';
import { isSyntheticSpotVenue } from './strategies.ts';
import { legIdentity } from './tracking.ts';
import type { FundingArbPairLiquidity, FundingArbVenueLeg as Leg } from './types.ts';

export interface LiquidityReader {
  running(): boolean;
  marketMetrics?(input: unknown): Promise<PerpetualMarketMetricsReport>;
}

/** 每次登记的合约腿上限，给合约价差页留出共享缓存。 */
export const LIQUIDITY_MAX_LEGS = 80;
const CHUNK_PAIRS = 6;
const CHUNK_LEGS = 6;
const REFRESH_GAP_MS = 10_000;
const READ_TIMEOUT_MS = 4_000;
// 稳定币计价的金额按美元量级展示（含 rh-Lighter 的 USDG 及 USD1），其他计价（如按币数）不换算。
const DOLLAR = DOLLAR_METRIC_CURRENCIES;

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
  let rev = 0;

  /** Variational 与 HyperCore 现货合成腿用自带的数字，其他场所读指标缓存。合约换代或过期时留空。 */
  function leg(l: Leg): { volume24hUsd: number | null; openInterestUsd: number | null } {
    if (l.venue === 'variational' || isSyntheticSpotVenue(l.venue)) {
      return { volume24hUsd: l.volume24hUsd, openInterestUsd: l.openInterestUsd };
    }
    const hit = cache.get(keyOf(l));
    if (!hit || hit.identity !== legIdentity(l)) return { volume24hUsd: null, openInterestUsd: null };
    // 按指标自己的观测时刻判断时效，读取时刻不能把旧读数续成新的；同时拒绝未来超前时间。
    const ts = now();
    const live = (r: Reading | null) =>
      r !== null && r.at <= ts + 5_000 && ts - r.at <= PERPETUAL_MARKET_METRICS_STALE_MS ? r.value : null;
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

  function storeReportLegs(report: PerpetualMarketMetricsReport, batchLegs: readonly Leg[]) {
    const ts = now();
    for (const l of batchLegs) {
      const row = report.legs[keyOf(l)];
      if (!row || row.exchange !== l.venue || row.symbol !== l.contractSymbol) continue;
      cache.delete(keyOf(l));
      cache.set(keyOf(l), {
        identity: legIdentity(l), volume: dollars(row.volume24h, ts), openInterest: dollars(row.openInterest, ts),
      });
      rev++;
    }
  }

  async function read(reader: LiquidityReader, pairs: [Leg, Leg][], soloLegs: Leg[]) {
    for (let i = 0; i < pairs.length && !stop.aborted; i += CHUNK_PAIRS) {
      const chunk = pairs.slice(i, i + CHUNK_PAIRS);
      try {
        // 一组里任何一对被拒都会整组失败，所以分小组请求，互不牵连。
        const report = await untilAborted(reader.marketMetrics!({
          pairs: chunk.map(([a, b]) => ({ base: a.monitorBase, longKey: keyOf(a), shortKey: keyOf(b) })),
        }), anySignal([stop], READ_TIMEOUT_MS));
        storeReportLegs(report, chunk.flat());
      } catch { /* 本组留空，下次请求再试 */ }
    }
    for (let i = 0; i < soloLegs.length && !stop.aborted; i += CHUNK_LEGS) {
      const chunk = soloLegs.slice(i, i + CHUNK_LEGS);
      try {
        // Var 对手腿或同组仅有一条受支持的非 Var 合约时，走受约束的单腿批量接口登记。
        const report = await untilAborted(reader.marketMetrics!({
          legs: chunk.map(l => ({ base: l.monitorBase, key: keyOf(l) })),
        }), anySignal([stop], READ_TIMEOUT_MS));
        storeReportLegs(report, chunk);
      } catch { /* 本组留空，下次请求再试 */ }
    }
    if (cache.size > LIQUIDITY_MAX_LEGS * 4) {
      for (const key of [...cache.keys()].slice(0, cache.size - LIQUIDITY_MAX_LEGS * 4)) cache.delete(key);
    }
  }

  /** 按给定顺序登记：同 base 多所优先成对读取，仅剩单条有效非 Var 腿（如 Var 双所组合的唯一对手腿）走单腿分批读取。 */
  function request(legs: readonly Leg[]): Promise<void> | null {
    const reader = source();
    const ts = now();
    if (stop.aborted || inflight || !reader?.running() || !reader.marketMetrics || ts - lastRequestAt < REFRESH_GAP_MS) return null;
    const seen = new Set<string>();
    const groups = new Map<string, Leg[]>();
    for (const l of legs) {
      if (seen.size >= LIQUIDITY_MAX_LEGS) break;
      if (l.venue === 'variational' || isSyntheticSpotVenue(l.venue) || !l.monitorBase || l.historyIdentity === null || l.marketStatus !== 'open') continue;
      const k = keyOf(l);
      if (seen.has(k)) continue;
      seen.add(k);
      const group = groups.get(l.monitorBase) ?? [];
      group.push(l);
      groups.set(l.monitorBase, group);
    }
    const pairs: [Leg, Leg][] = [];
    const soloLegs: Leg[] = [];
    for (const group of groups.values()) {
      const paired = new Set<Leg>();
      if (group.length >= 2) {
        for (let i = 0; i < group.length; i += 2) {
          const a = group[i]!;
          const b = group[i + 1] ?? group.find(other => other.venue !== a.venue);
          if (b && a.venue !== b.venue) {
            pairs.push([a, b]);
            paired.add(a);
            paired.add(b);
          }
        }
      }
      for (const l of group) {
        if (!paired.has(l)) soloLegs.push(l);
      }
    }
    if (!pairs.length && !soloLegs.length) return null;
    lastRequestAt = ts;
    inflight = read(reader, pairs, soloLegs).finally(() => { inflight = null; });
    return inflight;
  }

  function earliestExpiryAt(ts: number): number {
    let until = Infinity;
    for (const item of cache.values()) {
      for (const r of [item.volume, item.openInterest]) {
        if (!r) continue;
        if (r.at <= ts + 5_000 && ts - r.at <= PERPETUAL_MARKET_METRICS_STALE_MS) {
          const edge = r.at + PERPETUAL_MARKET_METRICS_STALE_MS;
          if (edge >= ts && edge < until) until = edge;
        }
      }
    }
    return until;
  }

  return { leg, pair, request, revision: () => rev, earliestExpiryAt };
}
