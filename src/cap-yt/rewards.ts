import { CAP_YT_CAMPAIGN } from './contracts.ts';

/** 已经扩容后不因 TVL 回落缩池。合格 YT 不参与判定。 */
export function capPoolAtTvl(pool: number, tvlUsd: number | null, thresholdUsd: number, expandedPool: number) {
  return tvlUsd !== null && Number.isFinite(tvlUsd) && tvlUsd >= thresholdUsd ? Math.max(pool, expandedPool) : pool;
}

export function remainingRate(remaining: number, duration: number) {
  return duration > 0 ? Math.max(0, remaining) / duration : 0;
}

/** 从全网已分配量锚点分段推到 now。首次观测只改变此后的斜率，下一次官方累计重新校准。 */
export function capRewardSchedule(input: {
  startAt: number; maturityAt: number; now: number; asOf: number;
  allocated: number | null; officialPool: number; expandedAt: number | null;
}) {
  const { startAt, maturityAt, now, asOf, allocated, officialPool, expandedAt } = input;
  const { baseCapPool, expandedCapPool } = CAP_YT_CAMPAIGN;
  const end = Math.min(now, maturityAt);
  const expanded = officialPool >= expandedCapPool || expandedAt !== null;
  const pool = expanded ? Math.max(expandedCapPool, officialPool) : officialPool;
  if (allocated === null || !Number.isFinite(asOf) || asOf < startAt || asOf > now || allocated > pool) {
    return { pool, allocated, added: 0, daily: now >= maturityAt ? 0 : null, valid: false };
  }
  if (asOf >= maturityAt) return { pool, allocated, added: 0, daily: 0, valid: true };

  const oldRate = (expanded ? baseCapPool : officialPool) / (maturityAt - startAt);
  const change = officialPool >= expandedCapPool ? asOf : expandedAt !== null ? Math.max(asOf, expandedAt) : end;
  const before = Math.min(Math.max(0, (expanded ? baseCapPool : pool) - allocated), oldRate * (change - asOf));
  const left = Math.max(0, pool - allocated - before);
  const rate = expanded ? remainingRate(left, maturityAt - change) : oldRate;
  const added = before + Math.min(left, rate * (end - change));
  const total = Math.min(pool, allocated + added);
  return {
    pool, allocated: total, added: total - allocated, valid: true,
    daily: end >= maturityAt || total >= pool ? 0 : rate * 86_400_000,
  };
}
