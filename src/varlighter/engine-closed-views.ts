import { summarizeArbTelemetry, type ArbTelemetry } from './arb-adaptive.ts';
import { dayStart } from './engine-shared.ts';
import type { LivePosition } from './live.ts';
import type { VarLighterStore } from './store.ts';

type ClosedStore = Pick<VarLighterStore, 'liveClosed' | 'liveNetSince'>
  & Partial<Pick<VarLighterStore, 'liveClosedVersion' | 'liveArbClosedForSymbolSince' | 'liveArbTotals'>>;

/** 每个引擎单独缓存平仓统计。无版本号时每次重读，显式传入的平仓明细只用于本次计算。 */
export function createClosedViews(store: ClosedStore) {
  let closedViewCache: {
    version: string;
    closed: LivePosition[];
    arbClosed: LivePosition[];
    arbByPair: Map<string, LivePosition[]>;
  } | null = null;
  let todayNetViewCache: { version: string; day: number; net: number } | null = null;
  let arbTotalsViewCache: {
    version: string;
    day: number;
    todayNetUsd: number;
    totalNetUsd: number;
    trades: number;
    wins: number;
  } | null = null;
  const arbTelemetryCache = new Map<string, {
    version: string;
    day: number;
    validAfterExclusive: number;
    validUntilInclusive: number;
    telemetry: ArbTelemetry;
  }>();

  function closedCacheSnapshot(): {
    version: string | null;
    closed: LivePosition[];
    arbClosed: LivePosition[];
    arbByPair: Map<string, LivePosition[]>;
  } {
    const version = store.liveClosedVersion?.() ?? null;
    if (version !== null && closedViewCache && closedViewCache.version === version) {
      return closedViewCache;
    }
    const closed = store.liveClosed(400);
    const arbClosed: LivePosition[] = [];
    const arbByPair = new Map<string, LivePosition[]>();
    for (const item of closed) {
      if (item.strategy?.arb !== true) continue;
      arbClosed.push(item);
      let list = arbByPair.get(item.symbol);
      if (!list) { list = []; arbByPair.set(item.symbol, list); }
      list.push(item);
    }
    if (version !== null) {
      closedViewCache = { version, closed, arbClosed, arbByPair };
    }
    return { version, closed, arbClosed, arbByPair };
  }

  function viewTodayNetUsd(time: number): number {
    const day = dayStart(time);
    const version = store.liveClosedVersion?.() ?? null;
    if (version !== null && todayNetViewCache && todayNetViewCache.version === version && todayNetViewCache.day === day) {
      return todayNetViewCache.net;
    }
    const net = store.liveNetSince(day);
    if (version !== null) todayNetViewCache = { version, day, net };
    return net;
  }

  function viewArbTelemetry(pairKey: string, time: number, explicitClosed?: readonly LivePosition[]): ArbTelemetry {
    if (explicitClosed !== undefined) {
      return summarizeArbTelemetry(explicitClosed, pairKey, time - 86_400_000, time);
    }
    const version = store.liveClosedVersion?.() ?? null;
    const day = dayStart(time);
    if (version !== null) {
      const hit = arbTelemetryCache.get(pairKey);
      if (hit && hit.version === version && hit.day === day && time > hit.validAfterExclusive && time <= hit.validUntilInclusive) {
        return hit.telemetry;
      }
    }
    const sinceMs = time - 86_400_000;
    const pairPositions = store.liveArbClosedForSymbolSince
      ? store.liveArbClosedForSymbolSince(pairKey, sinceMs)
      : (closedCacheSnapshot().arbByPair.get(pairKey) ?? []);
    const telemetry = summarizeArbTelemetry(pairPositions, pairKey, sinceMs, time);
    if (version !== null) {
      let minIncluded = Infinity;
      for (const pos of pairPositions) {
        if (pos.closedAt === null) continue;
        const closedAt = pos.closedAt ?? pos.updatedAt;
        if (closedAt >= sinceMs && closedAt < minIncluded) minIncluded = closedAt;
      }
      arbTelemetryCache.set(pairKey, {
        version,
        day,
        validAfterExclusive: time - 1,
        validUntilInclusive: Number.isFinite(minIncluded) ? minIncluded + 86_400_000 : Infinity,
        telemetry,
      });
    }
    return telemetry;
  }

  function viewArbTotals(time: number): { todayNetUsd: number; totalNetUsd: number; trades: number; wins: number } {
    const version = store.liveClosedVersion?.() ?? null;
    const day = dayStart(time);
    if (version !== null && arbTotalsViewCache && arbTotalsViewCache.version === version && arbTotalsViewCache.day === day) {
      return {
        todayNetUsd: arbTotalsViewCache.todayNetUsd,
        totalNetUsd: arbTotalsViewCache.totalNetUsd,
        trades: arbTotalsViewCache.trades,
        wins: arbTotalsViewCache.wins,
      };
    }
    let todayNetUsd = 0, totalNetUsd = 0, trades = 0, wins = 0;
    if (store.liveArbTotals) {
      ({ todayNetUsd, totalNetUsd, trades, wins } = store.liveArbTotals(day));
    } else {
      const snap = closedCacheSnapshot();
      for (const pos of snap.arbClosed) {
        if (pos.closedAt === null) continue;
        const hasOpenFill = pos.a.qty > 0 || pos.b.qty > 0;
        if (!hasOpenFill || pos.netUsd === null || !Number.isFinite(pos.netUsd)) continue;
        totalNetUsd += pos.netUsd;
        if ((pos.closedAt ?? pos.updatedAt) >= day) todayNetUsd += pos.netUsd;
        if (pos.a.qty > 0 && pos.b.qty > 0 && pos.a.exitQty > 0 && pos.b.exitQty > 0) {
          trades++;
          if (pos.netUsd > 0) wins++;
        }
      }
    }
    if (version !== null) {
      arbTotalsViewCache = { version, day, todayNetUsd, totalNetUsd, trades, wins };
    }
    return { todayNetUsd, totalNetUsd, trades, wins };
  }

  return { closedCacheSnapshot, viewTodayNetUsd, viewArbTelemetry, viewArbTotals };
}
